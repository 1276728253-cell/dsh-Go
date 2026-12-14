// Lets an agent the hub runs ask DSH on this host. The hub lends every session
// it opens a stdio MCP server (dsh-ask-mcp.js) with one tool, ask_dsh; the
// server forwards each call to a loopback endpoint here, which runs one turn
// of an ordinary DSH session in-process and answers with DSH's reply. The
// session is a normal one: it shows in DSH Go's list, and anything it needs
// approved is approved there.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const MCP_SCRIPT = fileURLToPath(new URL('./dsh-ask-mcp.js', import.meta.url));
const WAIT_SLICE_MS = 30_000;
const MAX_BODY = 256 * 1024;

/**
 * Runs one DSH turn and returns its final reply; with no prompt it only waits on `sessionId`.
 * `reason` is the wait's (`idle`, `input-required`), or `failed` when the turn ended in an error.
 */
export async function askDsh(controller, { prompt, sessionId, cwd }, signal) {
  signal.throwIfAborted();
  const id = sessionId ?? (await controller.create({ cwd })).sessionId;
  signal.throwIfAborted();
  const state = await controller.state({ sessionId: id }, signal);
  signal.throwIfAborted();
  const { cursor } = state;
  if (prompt && (state.running || state.queue?.length || state.pendingInput.length)) {
    throw Object.assign(new Error('DSH has unfinished work; wait with an empty prompt before asking another question.'), { code: 'dsh-session-busy' });
  }
  let requestId;
  try {
    if (prompt) {
      signal.throwIfAborted();
      requestId = randomUUID();
      await controller.prompt({ requestId, sessionId: id, mode: 'queue', content: [{ type: 'text', text: prompt }] }, signal);
    }
    for (;;) {
      signal.throwIfAborted();
      const { reason, state, output } = await controller.wait({ sessionId: id, afterSeq: cursor, timeoutMs: WAIT_SLICE_MS }, signal);
      signal.throwIfAborted();
      if (reason === 'timeout') continue;
      const message = output.records[0]?.event.data.message;
      const text = (message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
      if (reason === 'idle' && prompt) {
        const ended = await turnEnd(controller, id, cursor, state.cursor, signal);
        // The queued prompt has not started a turn yet.
        if (ended === undefined) {
          await delay(250, undefined, { signal });
          continue;
        }
        if (ended.kind !== 'completed') return { sessionId: id, reason: 'failed', text: ended.error?.message ?? ended.kind };
      }
      return { sessionId: id, reason, text };
    }
  } catch (error) {
    // Session-wide cancellation could stop another input's turn. Only remove our pending input.
    if (requestId !== undefined) {
      try {
        const { queue } = await controller.state({ sessionId: id }, new AbortController().signal);
        const item = queue?.find(row => row.rpcId === requestId);
        if (item) await controller.updateQueue({ sessionId: id, itemId: item.id, action: { kind: 'remove' } });
      } catch {}
    }
    throw error;
  }
}

/** The reason of the last turn that ended in the wait's observed interval. */
async function turnEnd(controller, sessionId, cursor, throughSeq, signal) {
  const page = await controller.events({ address: { kind: 'session', sessionId }, throughSeq }, signal);
  return page.records.map(record => record.event).findLast(event => event.type === 'turn/end' && event.seq > cursor)?.data.reason;
}

/** The loopback endpoint, started on first use, and the MCP server entry that reaches it. */
export function createDshAsk(getController) {
  const token = randomBytes(24).toString('hex');
  const server = createServer((req, res) => void handle(req, res));
  const contexts = new Map(), sessions = new Map(), queues = new Map(), busy = new Set();
  let listening;
  let closed = false;

  async function serial(key, operation) {
    const pending = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
    queues.set(key, pending);
    try { return await pending; }
    finally { if (queues.get(key) === pending) queues.delete(key); }
  }

  async function handle(req, res) {
    const reply = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const offered = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${token}`);
    if (req.method !== 'POST' || req.url !== '/ask' || offered.length !== expected.length || !timingSafeEqual(offered, expected)) {
      return reply(404, { error: { code: 'not-found' } });
    }
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    let signal = abort.signal;
    const disconnect = () => res.destroy();
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_BODY) return reply(413, { error: { code: 'too-large' } });
      }
      const { prompt, sessionId, contextId } = JSON.parse(body);
      if (typeof prompt !== 'string' || (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim()))) {
        return reply(400, { error: { code: 'bad-request', message: 'prompt and an optional nonempty sessionId must be strings' } });
      }
      const entry = contexts.get(contextId);
      if (!entry || entry.context.signal.aborted) return reply(410, { error: { code: 'agent-session-ended' } });
      const { key } = entry.context;
      if (!key) return reply(503, { error: { code: 'agent-session-not-ready' } });
      signal = AbortSignal.any([abort.signal, entry.context.signal]);
      signal.addEventListener('abort', disconnect, { once: true });
      const result = await serial(key, async () => {
        signal.throwIfAborted();
        const controller = getController();
        if (controller === undefined) throw Object.assign(new Error('DSH sessions are not available'), { code: 'unavailable' });
        const text = prompt.trim();
        let id = sessionId ?? sessions.get(key);
        if (!id && !text) throw Object.assign(new Error('prompt is required before a DSH session exists'), { code: 'bad-request' });
        if (!id) id = (await controller.create({ cwd: entry.cwd })).sessionId;
        sessions.set(key, id);
        signal.throwIfAborted();
        // Two agents may explicitly name the same DSH session. Do not overlap their waits or cancellation.
        if (busy.has(id)) throw Object.assign(new Error('DSH is already answering another agent call.'), { code: 'dsh-session-busy' });
        busy.add(id);
        try { return await askDsh(controller, { prompt: text, sessionId: id, cwd: entry.cwd }, signal); }
        finally { busy.delete(id); }
      });
      reply(200, result);
    } catch (error) {
      const status = error?.code === 'dsh-session-busy' ? 409 : error?.code === 'bad-request' ? 400 : error?.code === 'unavailable' ? 503 : 500;
      if (!signal.aborted) reply(status, { error: { code: error?.code ?? 'failed', message: String(error?.message ?? error) } });
    } finally {
      signal.removeEventListener('abort', disconnect);
    }
  }

  return {
    /** The stdio MCP server a session opened in `cwd` gets. */
    async server(cwd, context) {
      if (closed) throw new Error('DSH ask service is closed');
      context.signal.throwIfAborted();
      listening ??= new Promise((resolve, reject) => {
        server.once('error', reject).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/ask`));
      });
      const url = await listening;
      if (closed) throw new Error('DSH ask service is closed');
      context.signal.throwIfAborted();
      const contextId = randomUUID();
      contexts.set(contextId, { context, cwd });
      context.signal.addEventListener('abort', () => contexts.delete(contextId), { once: true });
      return {
        name: 'dsh',
        command: process.execPath,
        args: [MCP_SCRIPT],
        env: { DSH_ASK_URL: url, DSH_ASK_TOKEN: token, DSH_ASK_CWD: cwd, DSH_ASK_CONTEXT: contextId },
      };
    },
    async close() {
      closed = true;
      if (!listening) return;
      await listening.catch(() => {});
      const stopped = new Promise(resolve => server.close(resolve));
      server.closeAllConnections?.();
      await Promise.allSettled([...queues.values()]);
      await stopped;
      contexts.clear();
      sessions.clear();
    },
  };
}
