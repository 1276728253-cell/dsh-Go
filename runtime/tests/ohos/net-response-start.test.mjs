import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHttpDispatcher } from '../../ohos/net/dispatcher.mjs';

async function fixture(t) {
  const sockets = new Set();
  const socketClosures = [];
  const requests = [];
  let connections = 0;
  let closedConnections = 0;
  let dispatcher;
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, path: request.url });
    response.end('ok');
  });
  server.on('connection', socket => {
    connections++;
    sockets.add(socket);
    socketClosures.push(new Promise(resolve => socket.once('close', () => {
      closedConnections++;
      sockets.delete(socket);
      resolve();
    })));
  });
  t.after(async () => {
    const errors = [];
    const cleanups = [
      async () => { await dispatcher?.destroy(); },
      async () => { server.closeAllConnections(); },
      async () => { for (const socket of sockets) socket.destroy(); },
      async () => {
        await new Promise((resolve, reject) => server.close(error => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        }));
      },
      async () => { await Promise.all(socketClosures); },
      async () => { assert.equal(sockets.size, 0); },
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
    dispatcher,
    origin: `http://127.0.0.1:${server.address().port}`,
    async drained() {
      await dispatcher.close();
      await Promise.all(socketClosures);
      return { requests, connections, closedConnections, remainingSockets: sockets.size };
    },
  };
}

async function response(t, cancelAtStart) {
  const { dispatcher, origin, drained } = await fixture(t);
  const terminal = Promise.withResolvers();
  const reason = new Error('cancel at response start');
  const events = [];
  const headers = [];
  const chunks = [];
  const errors = [];
  const callbackControllers = [];
  let controller;
  dispatcher.dispatch({ origin, path: '/', method: 'GET' }, {
    onRequestStart(value) {
      controller = value;
      events.push('request');
    },
    onResponseStarted() {
      events.push('response-started');
      if (cancelAtStart) controller.abort(reason);
    },
    onResponseStart(value, statusCode, fields) {
      events.push('headers');
      callbackControllers.push(value);
      headers.push({ statusCode, fields });
    },
    onResponseData(value, chunk) {
      events.push('data');
      callbackControllers.push(value);
      chunks.push(Buffer.from(chunk));
    },
    onResponseEnd(value) {
      events.push('end');
      callbackControllers.push(value);
      terminal.resolve();
    },
    onResponseError(value, error) {
      events.push('error');
      callbackControllers.push(value);
      errors.push(error);
      terminal.resolve();
    },
  });
  await terminal.promise;
  const transport = await drained();
  return { events, headers, chunks, errors, callbackControllers, controller, reason, transport };
}

function assertTransport(transport) {
  assert.deepEqual(transport.requests, [{ method: 'GET', path: '/' }]);
  assert.equal(transport.connections, 1);
  assert.equal(transport.closedConnections, 1);
  assert.equal(transport.remainingSockets, 0);
}

test('abort in response-start callback prevents later response callbacks', { timeout: 5000 }, async t => {
  const result = await response(t, true);
  assertTransport(result.transport);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0], result.reason);
  assert.equal(result.controller.aborted, true);
  assert.equal(result.controller.reason, result.reason);
  assert.ok(result.callbackControllers.every(value => value === result.controller));
  assert.deepEqual(result.events, ['request', 'response-started', 'error']);
  assert.deepEqual(result.headers, []);
  assert.deepEqual(Buffer.concat(result.chunks), Buffer.alloc(0));
});

test('response-start callback preserves normal response delivery', { timeout: 5000 }, async t => {
  const result = await response(t, false);
  assertTransport(result.transport);
  assert.deepEqual(result.errors, []);
  assert.equal(result.controller.aborted, false);
  assert.ok(result.callbackControllers.every(value => value === result.controller));
  assert.deepEqual(result.events.slice(0, 3), ['request', 'response-started', 'headers']);
  assert.equal(result.events.at(-1), 'end');
  assert.ok(result.events.length >= 5);
  assert.ok(result.events.slice(3, -1).every(event => event === 'data'));
  assert.equal(result.headers.length, 1);
  assert.equal(result.headers[0].statusCode, 200);
  assert.deepEqual(Buffer.concat(result.chunks), Buffer.from('ok'));
});
