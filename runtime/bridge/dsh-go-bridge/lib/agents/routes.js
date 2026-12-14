// /dsh-go/v1/agent-backends: external agent backends on this host (docs/design/multi-backend-agents.md).
//
//   GET  /dsh-go/v1/agent-backends        backends with detection (?lang=en|zh, ?refresh=1)
//   GET  /dsh-go/v1/agent-backends/sessions  a backend's saved sessions (?backend=, ?cwd=)
//   WS   /dsh-go/v1/agent-backends/channel   open/attach sessions, their events, input and decisions
//
// Channel frames are JSON. Client requests carry an `id` and get one reply
// `{id, ok, result | error}`; the host pushes `{op: 'events' | 'closed', key, ...}`.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acceptUpgrade } from '../native/ws.js';
import { AgentError, AgentHub } from './hub.js';

export const AGENTS_ROOT = '/dsh-go/v1/agent-backends';
export const AGENTS_CHANNEL_PATH = `${AGENTS_ROOT}/channel`;
const MAX_MESSAGE = 4 * 1024 * 1024;

const TARGET_KINDS = new Set(['create', 'resume']);
const PLACEMENTS = new Set(['turn', 'steer', 'followup', 'now']);
const DECISIONS = new Set(['allow-once', 'allow-always', 'reject']);
const SNAPSHOT = Symbol('snapshot');

function dataRoot() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(home, 'dsh-go', 'agents');
}

const str = (value, max = 4096) => (typeof value === 'string' && value.length <= max ? value : undefined);
const bad = message => new AgentError('bad-request', message);

function targetOf(raw) {
  if (!raw || !TARGET_KINDS.has(raw.kind)) throw bad('target.kind must be create or resume');
  if (raw.kind === 'create') {
    const cwd = str(raw.cwd);
    if (!cwd) throw bad('target.cwd is required');
    return { kind: 'create', cwd };
  }
  const sessionId = str(raw.sessionId, 512);
  if (!sessionId) throw bad('target.sessionId is required');
  const cwd = str(raw.cwd);
  return { kind: 'resume', sessionId, ...(cwd ? { cwd } : {}) };
}

function decisionOf(raw) {
  if (!raw || !DECISIONS.has(raw.kind)) throw bad('decision.kind must be allow-once, allow-always or reject');
  if (raw.kind === 'reject') return { kind: 'reject', ...(str(raw.message) ? { message: raw.message } : {}) };
  if (raw.kind === 'allow-always') return { kind: 'allow-always', ...(str(raw.optionId, 512) ? { optionId: raw.optionId } : {}) };
  return { kind: 'allow-once' };
}

export function createAgentRoutes(ctx, { send, hub: injected } = {}) {
  let hub = injected;
  const getHub = () => hub ??= new AgentHub({ dataRoot: dataRoot(), logger: ctx.logger });
  let disposed = false;

  async function handle(req, res, path, url) {
    if (path !== AGENTS_ROOT && path !== `${AGENTS_ROOT}/sessions`) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { error: { code: 'method-not-allowed', message: 'method not allowed' } });
      return true;
    }
    const locale = url.searchParams.get('lang') === 'en' ? 'en' : 'zh';
    try {
      if (path === AGENTS_ROOT) {
        const backends = await getHub().list({ locale, refresh: url.searchParams.get('refresh') === '1' });
        send(res, 200, { v: 1, backends, live: getHub().liveSessions() });
      } else {
        const backend = url.searchParams.get('backend') ?? '';
        const sessions = await getHub().sessions(backend, { cwd: url.searchParams.get('cwd') || undefined, locale });
        send(res, 200, { v: 1, sessions });
      }
    } catch (error) {
      send(res, error instanceof AgentError && error.code === 'unknown-backend' ? 404 : 500, {
        error: { code: error instanceof AgentError ? error.code : 'agents-unavailable', message: String(error?.message ?? error) },
      });
    }
    return true;
  }

  function upgrade(req, socket, head, peer) {
    if (disposed || peer?.signal?.aborted) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const connection = acceptUpgrade(req, socket, head, { maxMessage: MAX_MESSAGE });
    if (!connection) return;
    const revoked = () => connection.close(1008, 'owner connection closed');
    peer?.signal?.addEventListener('abort', revoked, { once: true });
    serve(connection, getHub());
    connection.once('close', () => peer?.signal?.removeEventListener('abort', revoked));
  }

  return {
    handle,
    upgrade,
    async dispose() {
      disposed = true;
      await hub?.dispose();
    },
  };
}

/** One client's channel: its attachments end with the socket, the sessions do not. */
export function serve(connection, hub) {
  const attached = new Map();
  let closed = false;
  const push = message => { if (!closed) connection.send(JSON.stringify(message)); };
  const snapshot = (key, capabilities) => {
    if (closed) throw new AgentError('attachment-cancelled', 'the channel is closed');
    const pending = [];
    let released = false;
    let attachment;
    const current = () => !closed && attached.get(key) === attachment;
    const listener = message => {
      if (!current()) return;
      if (released) push(message);
      else pending.push(message);
    };
    attached.get(key)?.detach();
    attachment = hub.attach(key, listener);
    attached.set(key, attachment);
    const { detach, ...view } = attachment;
    return {
      ...view, capabilities,
      [SNAPSHOT]: {
        current,
        release() {
          // Keep buffering through the flush so reentrant events cannot overtake it.
          for (const message of pending) if (current()) push(message);
          pending.length = 0;
          released = true;
        },
      },
    };
  };

  const ops = {
    async list(message) {
      return { backends: await hub.list({ locale: message.lang, refresh: message.refresh === true }), live: hub.liveSessions() };
    },
    async install(message) {
      return hub.install(str(message.backend, 128) ?? '');
    },
    async open(message) {
      const backendId = str(message.backend, 128);
      if (!backendId) throw bad('backend is required');
      const key = await hub.start({ backendId, target: targetOf(message.target), locale: message.lang });
      const capabilities = await hub.capabilities(key);
      return snapshot(key, capabilities);
    },
    async attach(message) {
      const key = str(message.key, 1024) ?? '';
      const capabilities = await hub.capabilities(key);
      return snapshot(key, capabilities);
    },
    detach(message) {
      const key = str(message.key, 1024) ?? '';
      attached.get(key)?.detach();
      attached.delete(key);
      return {};
    },
    async close(message) {
      const key = str(message.key, 1024) ?? '';
      attached.delete(key);
      await hub.close(key);
      return {};
    },
    async capabilities(message) {
      return hub.capabilities(str(message.key, 1024) ?? '');
    },
    async submit(message) {
      const text = str(message.input?.text, 1024 * 1024);
      const clientMessageId = str(message.input?.clientMessageId, 256);
      if (text === undefined || !clientMessageId) throw bad('input.text and input.clientMessageId are required');
      const placement = PLACEMENTS.has(message.placement) ? message.placement : 'turn';
      return hub.submit(str(message.key, 1024) ?? '', { text, clientMessageId }, placement);
    },
    async cancel(message) {
      return hub.cancel(str(message.key, 1024) ?? '', message.cause === 'interrupt' ? 'interrupt' : 'user');
    },
    permission(message) {
      hub.respondPermission(str(message.key, 1024) ?? '', str(message.requestId, 512) ?? '', decisionOf(message.decision));
      return {};
    },
    question(message) {
      const answers = message.answers === null ? null : Array.isArray(message.answers?.answers) ? message.answers : undefined;
      if (answers === undefined) throw bad('answers must be { answers: [...] } or null');
      hub.answerQuestion(str(message.key, 1024) ?? '', str(message.requestId, 512) ?? '', answers);
      return {};
    },
    async model(message) {
      const model = str(message.model, 256);
      if (!model) throw bad('model is required');
      return hub.setModel(str(message.key, 1024) ?? '', model);
    },
    async mode(message) {
      const mode = str(message.mode, 256);
      if (!mode) throw bad('mode is required');
      await hub.setMode(str(message.key, 1024) ?? '', mode);
      return {};
    },
  };

  connection.on('message', async text => {
    if (closed) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      connection.close(1002, 'invalid agents channel message');
      return;
    }
    const id = message?.id;
    const op = Object.hasOwn(ops, message?.op) ? ops[message.op] : undefined;
    if (op === undefined) {
      push({ id, ok: false, error: { code: 'unknown-op', message: `unknown op ${String(message?.op)}` } });
      return;
    }
    try {
      const result = await op(message);
      const snapshot = result?.[SNAPSHOT];
      if (snapshot && !snapshot.current()) throw new AgentError('attachment-cancelled', 'the attachment was cancelled or replaced');
      push({ id, ok: true, result });
      snapshot?.release();
    } catch (error) {
      push({ id, ok: false, error: { code: error instanceof AgentError ? error.code : 'failed', message: String(error?.message ?? error) } });
    }
  });
  connection.once('close', () => {
    closed = true;
    for (const attachment of attached.values()) attachment.detach();
    attached.clear();
  });
  push({ op: 'ready', v: 1 });
}
