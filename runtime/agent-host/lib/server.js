import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AgentHub } from './agents/hub.js';
import { dshMcpServers } from './agents/dsh-ask.js';
import { AGENTS_CHANNEL_PATH, createAgentRoutes } from './agents/routes.js';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const COOKIE = 'dsh-go-agents-auth';

function send(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': bytes.length,
    'cache-control': 'no-store',
  });
  res.end(bytes);
}

function error(res, status, code, message) { send(res, status, { error: { code, message } }); }

export async function startAgentHost({ host = '127.0.0.1', port = 0, dataRoot = join(homedir(), '.dsh-go', 'agents'), logger } = {}) {
  await mkdir(dataRoot, { recursive: true });
  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(token);
  const matches = value => {
    const actual = Buffer.from(value ?? '');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const authenticated = req => matches(req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1])
    || (req.headers.cookie ?? '').split(';').some(part => {
      const cookie = part.trim();
      return cookie.startsWith(`${COOKIE}=`) && matches(cookie.slice(COOKIE.length + 1));
    });
  const hub = new AgentHub({ dataRoot, logger, appVersion: VERSION, mcpServers: dshMcpServers });
  const routes = createAgentRoutes({ send, getHub: () => hub });
  let closing;

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) error(res, 500, 'failed', 'agent host request failed');
      else res.destroy();
    });
  });

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { return error(res, 400, 'bad-request', 'invalid request URL'); }
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
      if (!matches(url.searchParams.get('token'))) return error(res, 401, 'unauthorized', 'authentication required');
      res.writeHead(303, {
        location: '/',
        'set-cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      return;
    }
    if (!authenticated(req)) return error(res, 401, 'unauthorized', 'authentication required');
    if (closing) return error(res, 503, 'disposed', 'agent host is closing');
    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      send(res, 200, { name: 'dsh-go-agent-host', version: VERSION });
      return;
    }
    if (!await routes.handle(req, res, url.pathname, url)) error(res, 404, 'not-found', 'no such route');
  }

  server.on('upgrade', (req, socket, head) => {
    const reject = status => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { return reject('400 Bad Request'); }
    if (closing) return reject('503 Service Unavailable');
    if (!authenticated(req)) return reject('401 Unauthorized');
    if (req.headers.origin !== undefined && req.headers.origin !== `http://${req.headers.host}`) return reject('403 Forbidden');
    if (url.pathname !== AGENTS_CHANNEL_PATH) return reject('404 Not Found');
    routes.upgrade(req, socket, head);
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
    });
  } catch (failure) {
    routes.dispose();
    await hub.dispose();
    throw failure;
  }

  const address = server.address();
  const hostname = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return {
    url: `http://${hostname}:${address.port}/?token=${token}`,
    close() {
      return closing ??= (async () => {
        routes.dispose();
        const stopped = new Promise((resolve, reject) => server.close(failure => failure ? reject(failure) : resolve()));
        await Promise.all([hub.dispose(), stopped]);
      })();
    },
  };
}
