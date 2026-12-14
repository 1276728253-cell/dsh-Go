// /dsh-go/v1/agent-backends: external agent backends on this host (docs/design/bridge-contract.md).
//
//   GET  /dsh-go/v1/agent-backends        backends with detection (?lang=en|zh, ?refresh=1)
//   GET  /dsh-go/v1/agent-backends/sessions  a backend's saved sessions (?backend=, ?cwd=)
//   GET  /dsh-go/v1/agent-backends/image     image bytes (?key=, ?id=)
//   WS   /dsh-go/v1/agent-backends/channel   open/attach sessions, their events, input and decisions
//
// Channel frames are JSON. Client requests carry an `id` and get one reply
// `{id, ok, result | error}`; the host pushes `{op: 'events' | 'closed', key, ...}`.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acceptUpgrade } from '../native/ws.js';
import { AgentError, AgentHub } from './hub.js';
import { agentString as str, createAgentCommands } from './commands.js';
import { readAgentImage } from './image-bytes.js';

export const AGENTS_ROOT = '/dsh-go/v1/agent-backends';
export const AGENTS_CHANNEL_PATH = `${AGENTS_ROOT}/channel`;
const SESSIONS_PATH = `${AGENTS_ROOT}/sessions`;
const IMAGE_PATH = `${AGENTS_ROOT}/image`;
const MAX_MESSAGE = 4 * 1024 * 1024;
const STATUS = new Map([['unknown-backend', 404], ['not-live', 404], ['not-found', 404], ['too-large', 413]]);

function dataRoot() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  return join(home, 'dsh-go', 'agents');
}

export function createAgentRoutes(ctx, { send, hub: injected, getHub: shared } = {}) {
  let hub = injected;
  const getHub = shared ?? (() => hub ??= new AgentHub({ dataRoot: dataRoot(), logger: ctx.logger }));
  const connections = new Set();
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
        const { ref, bytes } = await readAgentImage(getHub(), url.searchParams.get('key') ?? '', url.searchParams.get('id') ?? '');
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
    connections.add(connection);
    connection.once('close', () => connections.delete(connection));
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
      for (const connection of connections) connection.close(1001, 'agent routes closed');
      connections.clear();
      if (!shared) await hub?.dispose();
    },
  };
}

/** One client's channel: its attachments end with the socket, the sessions do not. */
export function serve(connection, hub) {
  const attached = new Map();
  const push = message => { connection.send(JSON.stringify(message)); };
  const listener = message => push(message);
  const remember = attachment => {
    attached.get(attachment.key)?.detach();
    attached.set(attachment.key, attachment);
    const { detach, ...view } = attachment;
    return view;
  };

  const commands = createAgentCommands(hub, {
    attach: (key, capabilities) => ({ ...remember(hub.attach(key, listener)), capabilities }),
  });
  const ops = {
    ...commands,
    detach(message) {
      const key = str(message.key, 1024) ?? '';
      attached.get(key)?.detach();
      attached.delete(key);
      return {};
    },
    close(message) {
      attached.delete(str(message.key, 1024) ?? '');
      return commands.close(message);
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
      push({ id, ok: true, result: await op(message) });
    } catch (error) {
      push({ id, ok: false, error: { code: error instanceof AgentError ? error.code : 'failed', message: String(error?.message ?? error) } });
    }
  });
  connection.once('close', () => {
    for (const attachment of attached.values()) attachment.detach();
    attached.clear();
  });
  push({ op: 'ready', v: 1 });
}
