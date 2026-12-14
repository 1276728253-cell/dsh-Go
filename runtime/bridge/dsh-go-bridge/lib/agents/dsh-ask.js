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
  const id = sessionId ?? (await controller.create({ cwd })).sessionId;
  const { cursor } = await controller.state({ sessionId: id }, signal);
  let requestId;
  try {
    if (prompt) {
      signal.throwIfAborted();
      requestId = randomUUID();
      await controller.prompt({ requestId, sessionId: id, mode: 'queue', content: [{ type: 'text', text: prompt }] }, signal);
    }
    for (;;) {
      const { reason, output } = await controller.wait({ sessionId: id, afterSeq: cursor, timeoutMs: WAIT_SLICE_MS }, signal);
      if (reason === 'timeout') continue;
      const message = output.records[0]?.event.data.message;
      const text = (message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
      if (reason === 'idle' && prompt && !text) {
        const ended = await turnEnd(controller, id, cursor, signal);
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

/** The reason of the last turn that ended after `cursor`. */
async function turnEnd(controller, sessionId, cursor, signal) {
  const page = await controller.events({ address: { kind: 'session', sessionId } }, signal);
  return page.records.map(record => record.event).findLast(event => event.type === 'turn/end' && event.seq > cursor)?.data.reason;
}

/** The loopback endpoint, started on first use, and the MCP server entry that reaches it. */
export function createDshAsk(getController) {
  const token = randomBytes(24).toString('hex');
  const server = createServer((req, res) => void handle(req, res));
  let listening;

  async function handle(req, res) {
    const reply = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const offered = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${token}`);
    if (req.method !== 'POST' || req.url !== '/ask' || offered.length !== expected.length || !timingSafeEqual(offered, expected)) {
      return reply(404, { error: { code: 'not-found' } });
    }
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_BODY) return reply(413, { error: { code: 'too-large' } });
      }
      const { prompt, sessionId, cwd } = JSON.parse(body);
      if (typeof prompt !== 'string' || (!prompt.trim() && typeof sessionId !== 'string')) {
        return reply(400, { error: { code: 'bad-request', message: 'prompt is required' } });
      }
      const controller = getController();
      if (controller === undefined) return reply(503, { error: { code: 'unavailable', message: 'DSH sessions are not available' } });
      reply(200, await askDsh(controller, { prompt: prompt.trim(), sessionId, cwd }, abort.signal));
    } catch (error) {
      if (!abort.signal.aborted) reply(500, { error: { code: error?.code ?? 'failed', message: String(error?.message ?? error) } });
    }
  }

  return {
    /** The stdio MCP server a session opened in `cwd` gets. */
    async server(cwd) {
      listening ??= new Promise((resolve, reject) => {
        server.once('error', reject).listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/ask`));
      });
      return {
        name: 'dsh',
        command: process.execPath,
        args: [MCP_SCRIPT],
        env: { DSH_ASK_URL: await listening, DSH_ASK_TOKEN: token, DSH_ASK_CWD: cwd },
      };
    },
    close() {
      server.close();
      server.closeAllConnections?.();
    },
  };
}
