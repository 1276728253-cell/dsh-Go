import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHttpDispatcher } from '../../ohos/net/dispatcher.mjs';

async function fixture(t, query, payload) {
  const sockets = new Set(), clients = new Set();
  const socketClosures = [], clientClosures = [];
  const firstClosed = Promise.withResolvers();
  const requests = [], serverErrors = [];
  let connections = 0, closedConnections = 0, dispatcher;
  const capture = (event, request) => requests.push({
    event, method: request.method, path: request.url,
    upgrade: request.headers.upgrade ?? null,
  });
  const handoff = socket => {
    const headers = [
      'HTTP/1.1 ' + query.status + ' ' + query.statusText,
      'X-Fixture: ' + query.tag,
    ];
    if (query.status === 101) headers.push('Connection: Upgrade', 'Upgrade: fixture');
    socket.end(Buffer.concat([Buffer.from(headers.join('\r\n') + '\r\n\r\n'), payload]));
  };
  const server = http.createServer((request, response) => {
    capture('request', request);
    if (query.kind === 'response') {
      response.writeHead(query.status, { 'Connection': 'close', 'X-Fixture': query.tag });
      response.end(payload);
    } else {
      handoff(request.socket);
    }
  });
  server.on('connect', (request, socket) => { capture('connect', request); handoff(socket); });
  server.on('upgrade', (request, socket) => { capture('upgrade', request); handoff(socket); });
  server.on('connection', socket => {
    connections++;
    sockets.add(socket);
    socket.on('error', error => serverErrors.push(error));
    socketClosures.push(new Promise(resolve => socket.once('close', () => {
      closedConnections++;
      sockets.delete(socket);
      firstClosed.resolve();
      resolve();
    })));
  });
  t.after(async () => {
    const errors = [];
    const cleanups = [
      async () => { await dispatcher?.destroy(); },
      async () => { for (const socket of clients) socket.destroy(); },
      async () => { server.closeAllConnections(); },
      async () => { for (const socket of sockets) socket.destroy(); },
      async () => {
        await new Promise((resolve, reject) => server.close(error => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        }));
      },
      async () => { await Promise.all([...socketClosures, ...clientClosures]); },
      async () => { assert.equal(sockets.size, 0); assert.equal(clients.size, 0); },
      async () => { assert.equal(server.listening, false); },
    ];
    for (const cleanup of cleanups) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    for (const error of errors) t.diagnostic(String(error?.stack ?? error));
    if (errors.length) throw errors[0];
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  dispatcher = createHttpDispatcher({ proxyEnv: {} });
  return {
    dispatcher, origin: 'http://127.0.0.1:' + server.address().port,
    requests, serverErrors,
    track(socket) {
      clients.add(socket);
      clientClosures.push(new Promise(resolve => socket.once('close', () => {
        clients.delete(socket);
        resolve();
      })));
    },
    async observedClose() {
      // The peer has finished even when no handoff callback was delivered.
      await firstClosed.promise;
      await Promise.all(clientClosures);
    },
    state() { return { connections, closedConnections, sockets: sockets.size, clients: clients.size }; },
  };
}

const cases = [
  {
    "title": "CONNECT hands off a successful response without an upgrade option",
    "kind": "handoff",
    "requestEvent": "connect",
    "method": "CONNECT",
    "path": "127.0.0.1:443",
    "status": 200,
    "statusText": "Connection Established",
    "tag": "connect-ok",
    "payloadHex": "0001feff0a"
  },
  {
    "title": "CONNECT hands off a non-success final status without treating it as tunnel success",
    "kind": "handoff",
    "requestEvent": "connect",
    "method": "CONNECT",
    "path": "127.0.0.1:443",
    "status": 407,
    "statusText": "Proxy Authentication Required",
    "tag": "connect-denied",
    "payloadHex": "70726f78792d64656e6965640a"
  },
  {
    "title": "explicit HTTP upgrade retains socket and payload delivery",
    "kind": "handoff",
    "requestEvent": "upgrade",
    "method": "GET",
    "path": "/",
    "upgrade": "fixture",
    "status": 101,
    "statusText": "Switching Protocols",
    "tag": "upgrade",
    "payloadHex": "757067726164650a"
  },
  {
    "title": "ordinary GET retains response delivery",
    "kind": "response",
    "requestEvent": "request",
    "method": "GET",
    "path": "/",
    "status": 200,
    "statusText": "OK",
    "tag": "ordinary",
    "payloadHex": "6e6f726d616c0a"
  },
  {
    "title": "unsolicited GET upgrade is still rejected",
    "kind": "reject",
    "requestEvent": "request",
    "method": "GET",
    "path": "/",
    "status": 101,
    "statusText": "Switching Protocols",
    "tag": "unsolicited",
    "payloadHex": "756e736f6c6963697465640a"
  }
];

for (const query of cases) test(query.title, { timeout: 5000 }, async t => {
  const payload = Buffer.from(query.payloadHex, 'hex');
  const peer = await fixture(t, query, payload);
  const terminal = Promise.withResolvers();
  const controllers = [], upgrades = [], headers = [], chunks = [], errors = [];
  const callbackControllers = [];
  let ends = 0;
  const options = { origin: peer.origin, path: query.path, method: query.method };
  if (query.upgrade) options.upgrade = query.upgrade;
  peer.dispatcher.dispatch(options, {
    onRequestStart(controller) { controllers.push(controller); },
    onRequestUpgrade(controller, status, fields, socket) {
      callbackControllers.push(controller);
      const row = { status, fields, chunks: [], errors: [], ends: 0, closes: 0 };
      upgrades.push(row);
      peer.track(socket);
      socket.on('data', chunk => row.chunks.push(Buffer.from(chunk)));
      socket.once('end', () => { row.ends++; });
      socket.once('close', () => { row.closes++; });
      socket.on('error', error => row.errors.push(error));
    },
    onResponseStart(controller, status, fields) {
      callbackControllers.push(controller);
      headers.push({ status, fields });
    },
    onResponseData(controller, chunk) {
      callbackControllers.push(controller);
      chunks.push(Buffer.from(chunk));
    },
    onResponseEnd(controller) {
      callbackControllers.push(controller);
      ends++;
      terminal.resolve();
    },
    onResponseError(controller, error) {
      callbackControllers.push(controller);
      errors.push(error);
      terminal.resolve();
    },
  });
  await peer.observedClose();
  if (query.kind !== 'handoff') await terminal.promise;
  assert.deepEqual(peer.requests, [{
    event: query.requestEvent, method: query.method, path: query.path,
    upgrade: query.upgrade ?? null,
  }]);
  assert.deepEqual(peer.state(), { connections: 1, closedConnections: 1, sockets: 0, clients: 0 });
  assert.equal(controllers.length, 1);
  assert.deepEqual({
    upgrades: upgrades.length, headers: headers.length, ends,
    errorNames: errors.map(error => error.name),
  }, {
    upgrades: query.kind === 'handoff' ? 1 : 0,
    headers: query.kind === 'response' ? 1 : 0,
    ends: query.kind === 'response' ? 1 : 0,
    errorNames: query.kind === 'reject' ? ['TypeError'] : [],
  });
  assert.ok(callbackControllers.every(value => value === controllers[0]));
  if (query.kind === 'handoff') {
    const row = upgrades[0];
    assert.equal(row.status, query.status);
    assert.equal(row.fields['x-fixture'], query.tag);
    assert.deepEqual(Buffer.concat(row.chunks), payload);
    assert.deepEqual(row.errors, []);
    assert.equal(row.ends, 1);
    assert.equal(row.closes, 1);
    assert.deepEqual(Buffer.concat(chunks), Buffer.alloc(0));
  } else if (query.kind === 'response') {
    assert.equal(headers[0].status, query.status);
    assert.equal(headers[0].fields['x-fixture'], query.tag);
    assert.deepEqual(Buffer.concat(chunks), payload);
  } else {
    assert.equal(errors[0].message, 'Unexpected HTTP upgrade');
    assert.deepEqual(Buffer.concat(chunks), Buffer.alloc(0));
  }
  if (query.kind !== 'reject') assert.deepEqual(peer.serverErrors, []);
  await peer.dispatcher.close();
  assert.deepEqual(peer.state(), { connections: 1, closedConnections: 1, sockets: 0, clients: 0 });
});
