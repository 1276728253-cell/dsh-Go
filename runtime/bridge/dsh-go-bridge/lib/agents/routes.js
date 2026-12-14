// /dsh-go/v1/agent-backends: external agent backends on this host (docs/architecture.md,
// docs/design/bridge-contract.md).
//
//   GET  /dsh-go/v1/agent-backends        backends with detection (?lang=en|zh, ?refresh=1)
//   GET  /dsh-go/v1/agent-backends/sessions  a backend's saved sessions (?backend=, ?cwd=)
//   GET  /dsh-go/v1/agent-backends/image     the bytes of an image an event described (?key=, ?id=)
//   WS   /dsh-go/v1/agent-backends/channel   open/attach sessions, their events, input and decisions
//
// Channel frames are JSON. Client requests carry an `id` and get one reply
// `{id, ok, result | error}`; the host pushes `{op: 'events' | 'closed', key, ...}`,
// and `{op: 'install-progress', requestId, stage, ...}` while an install it asked for runs.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acceptUpgrade } from '../native/ws.js';
import { AgentError, AgentHub } from './hub.js';

export const AGENTS_ROOT = '/dsh-go/v1/agent-backends';
export const AGENTS_CHANNEL_PATH = `${AGENTS_ROOT}/channel`;
const SESSIONS_PATH = `${AGENTS_ROOT}/sessions`;
const IMAGE_PATH = `${AGENTS_ROOT}/image`;
const MAX_MESSAGE = 4 * 1024 * 1024;
const MAX_IMAGE = 25 * 1024 * 1024;
const STATUS = new Map([['unknown-backend', 404], ['not-live', 404], ['not-found', 404], ['too-large', 413]]);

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

/** Agents start as plain processes: no shell expands `~`, so the bridge does. */
const folderOf = cwd => (cwd === '~' ? homedir() : cwd?.startsWith('~/') ? join(homedir(), cwd.slice(2)) : cwd);

function targetOf(raw) {
  if (!raw || !TARGET_KINDS.has(raw.kind)) throw bad('target.kind must be create or resume');
  if (raw.kind === 'create') return { kind: 'create', cwd: folderOf(str(raw.cwd)) || homedir() };
  const sessionId = str(raw.sessionId, 512);
  if (!sessionId) throw bad('target.sessionId is required');
  const cwd = folderOf(str(raw.cwd));
  return { kind: 'resume', sessionId, ...(cwd ? { cwd } : {}) };
}

function decisionOf(raw) {
  if (!raw || !DECISIONS.has(raw.kind)) throw bad('decision.kind must be allow-once, allow-always or reject');
  if (raw.kind === 'reject') return { kind: 'reject', ...(str(raw.message) ? { message: raw.message } : {}) };
  if (raw.kind === 'allow-always') return { kind: 'allow-always', ...(str(raw.optionId, 512) ? { optionId: raw.optionId } : {}) };
  return { kind: 'allow-once' };
}

function taskIdOf(message) {
  const taskId = str(message.taskId, 512);
  if (!taskId) throw bad('taskId is required');
  return taskId;
}

function cancelTargetOf(raw) {
  if (raw === undefined || raw === null) return undefined;
  const instanceId = str(raw.instanceId, 128);
  if (!instanceId || !Number.isSafeInteger(raw.turnToken) || raw.turnToken < 1) throw bad('target needs instanceId and a positive integer turnToken');
  return { instanceId, turnToken: raw.turnToken };
}

export function createAgentRoutes(ctx, { send, hub: injected } = {}) {
  let hub = injected;
  const getHub = () => hub ??= new AgentHub({ dataRoot: dataRoot(), logger: ctx.logger });
  let disposed = false;

  async function handle(req, res, path, url) {
    if (path !== AGENTS_ROOT && path !== SESSIONS_PATH && path !== IMAGE_PATH) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { error: { code: 'method-not-allowed', message: 'method not allowed' } });
      return true;
    }
    const locale = url.searchParams.get('lang') === 'en' ? 'en' : 'zh';
    try {
      if (path === AGENTS_ROOT) {
        const backends = await getHub().list({ locale, refresh: url.searchParams.get('refresh') === '1' });
        send(res, 200, { v: 1, backends, live: getHub().liveSessions() });
      } else if (path === SESSIONS_PATH) {
        const backend = url.searchParams.get('backend') ?? '';
        const sessions = await getHub().sessions(backend, { cwd: url.searchParams.get('cwd') || undefined, locale });
        send(res, 200, { v: 1, sessions });
      } else {
        const ref = getHub().image(url.searchParams.get('key') ?? '', url.searchParams.get('id') ?? '');
        const bytes = await ref.read();
        if (bytes.byteLength > MAX_IMAGE) throw new AgentError('too-large', `the image is over ${MAX_IMAGE} bytes`);
        res.writeHead(200, {
          'content-type': ref.mediaType ?? 'application/octet-stream',
          'content-length': bytes.byteLength,
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
        });
        res.end(req.method === 'HEAD' ? undefined : bytes);
      }
    } catch (error) {
      send(res, (error instanceof AgentError && STATUS.get(error.code)) || 500, {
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
  // Per key, the newest attach still waiting for capabilities: a later
  // attach, detach or close supersedes it.
  const attaching = new Map();
  let closed = false;
  const push = message => { if (!closed) connection.send(JSON.stringify(message)); };
  const cancelled = () => new AgentError('attachment-cancelled', 'the attachment was cancelled or replaced');
  const attach = async key => {
    const pending = {};
    attaching.set(key, pending);
    try {
      const capabilities = await hub.capabilities(key);
      if (closed || attaching.get(key) !== pending) throw cancelled();
      // This attachment's own listener holds events until the reply carrying
      // the log so far has gone out (see the message handler).
      let held = [];
      let attachment;
      const current = () => !closed && attached.get(key) === attachment;
      attached.get(key)?.detach();
      attachment = hub.attach(key, message => {
        if (!current()) return;
        if (held === null) push(message);
        else held.push(message);
      });
      attached.set(key, attachment);
      const { detach, ...view } = attachment;
      // Iterating the array itself: an event held during the flush is flushed too.
      const release = () => { for (const message of held) push(message); held = null; };
      return { ...view, capabilities, [SNAPSHOT]: { current, release } };
    } finally {
      if (attaching.get(key) === pending) attaching.delete(key);
    }
  };

  const ops = {
    async 'custom-agents'() {
      return { agents: await hub.customAgents() };
    },
    async 'custom-agent-add'(message) {
      return hub.addCustomAgent(message.agent);
    },
    async 'custom-agent-remove'(message) {
      await hub.removeCustomAgent(str(message.backend, 128) ?? '');
      return {};
    },
    async list(message) {
      return { backends: await hub.list({ locale: message.lang, refresh: message.refresh === true }), live: hub.liveSessions() };
    },
    async install(message) {
      const backend = str(message.backend, 128) ?? '';
      return hub.install(backend, progress => push({ op: 'install-progress', backend, requestId: message.id, ...progress }));
    },
    async auth(message) {
      if (message.action !== 'status' && message.action !== 'login') throw bad('action must be status or login');
      return hub.auth(str(message.key, 1024) ?? '', message.action);
    },
    async open(message) {
      const backendId = str(message.backend, 128);
      if (!backendId) throw bad('backend is required');
      const key = await hub.start({ backendId, target: targetOf(message.target), locale: message.lang });
      return attach(key);
    },
    async attach(message) {
      return attach(str(message.key, 1024) ?? '');
    },
    detach(message) {
      const key = str(message.key, 1024) ?? '';
      attaching.delete(key);
      attached.get(key)?.detach();
      attached.delete(key);
      return {};
    },
    async close(message) {
      const key = str(message.key, 1024) ?? '';
      attaching.delete(key);
      attached.delete(key);
      await hub.close(key);
      return {};
    },
    async capabilities(message) {
      return hub.capabilities(str(message.key, 1024) ?? '');
    },
    handoff(message) {
      const packet = hub.handoff(str(message.key, 1024) ?? '');
      if (Buffer.byteLength(JSON.stringify({ id: message.id, ok: true, result: packet })) > MAX_MESSAGE) {
        throw new AgentError('handoff-too-large', 'handoff exceeds the channel message limit');
      }
      return packet;
    },
    async submit(message) {
      const text = str(message.input?.text, 1024 * 1024);
      const clientMessageId = str(message.input?.clientMessageId, 256);
      if (text === undefined || !clientMessageId) throw bad('input.text and input.clientMessageId are required');
      const placement = PLACEMENTS.has(message.placement) ? message.placement : 'turn';
      const images = message.input.images;
      return hub.submit(str(message.key, 1024) ?? '', { text, clientMessageId, ...(images === undefined ? {} : { images }) }, placement);
    },
    async cancel(message) {
      return hub.cancel(str(message.key, 1024) ?? '', message.cause === 'interrupt' ? 'interrupt' : 'user', cancelTargetOf(message.target));
    },
    submission(message) {
      const clientMessageId = str(message.clientMessageId, 256);
      if (!clientMessageId) throw bad('clientMessageId is required');
      return hub.submission(str(message.key, 1024) ?? '', clientMessageId);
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
    async effort(message) {
      const effort = message.effort === null ? null : str(message.effort, 256);
      if (effort === undefined || effort === '') throw bad('effort must be a level id or null');
      return (await hub.setEffort(str(message.key, 1024) ?? '', effort)) ?? {};
    },
    async compact(message) {
      await hub.compact(str(message.key, 1024) ?? '');
      return {};
    },
    async init(message) {
      await hub.init(str(message.key, 1024) ?? '');
      return {};
    },
    async context(message) {
      return hub.contextUsage(str(message.key, 1024) ?? '');
    },
    async 'task-stop'(message) {
      return { stopped: await hub.stopTask(str(message.key, 1024) ?? '', taskIdOf(message)) };
    },
    async 'task-output'(message) {
      return { text: await hub.taskOutput(str(message.key, 1024) ?? '', taskIdOf(message)) };
    },
    async account(message) {
      return hub.account(str(message.key, 1024) ?? '');
    },
    async commands(message) {
      return { commands: await hub.commands(str(message.key, 1024) ?? '') };
    },
  };

  connection.on('message', async text => {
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
      if (snapshot && !snapshot.current()) throw cancelled();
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
