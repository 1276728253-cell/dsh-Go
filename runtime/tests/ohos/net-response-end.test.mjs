import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHttpDispatcher } from '../../ohos/net/dispatcher.mjs';

async function fixture(t, onEscape) {
  const sockets = new Set();
  const socketClosures = [];
  const requests = [];
  let connections = 0;
  let closedConnections = 0;
  let dispatcher;
  let capturing = false;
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
      async () => {
        if (capturing) {
          process.setUncaughtExceptionCaptureCallback(null);
          capturing = false;
        }
      },
    ];
    for (const cleanup of cleanups) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    for (const error of errors) t.diagnostic(String(error?.stack ?? error));
    if (errors.length) throw errors[0];
  });
  assert.equal(process.hasUncaughtExceptionCaptureCallback(), false);
  // Observe an escaped callback error without waiting for the test timeout.
  process.setUncaughtExceptionCaptureCallback(onEscape);
  capturing = true;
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

async function response(t, throwAtEnd) {
  const terminal = Promise.withResolvers();
  const escaped = [];
  const { dispatcher, origin, drained } = await fixture(t, error => {
    escaped.push(error);
    terminal.resolve();
  });
  const reason = new Error('response-end callback failed');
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
    onResponseStart(value, statusCode) {
      events.push('headers');
      callbackControllers.push(value);
      headers.push(statusCode);
    },
    onResponseData(value, chunk) {
      events.push('data');
      callbackControllers.push(value);
      chunks.push(Buffer.from(chunk));
    },
    onResponseEnd(value) {
      events.push('end');
      callbackControllers.push(value);
      if (throwAtEnd) throw reason;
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
  return { events, headers, chunks, errors, escaped, callbackControllers, controller, reason, transport };
}

function assertResponse(result) {
  assert.deepEqual(result.transport.requests, [{ method: 'GET', path: '/' }]);
  assert.equal(result.transport.connections, 1);
  assert.equal(result.transport.closedConnections, 1);
  assert.equal(result.transport.remainingSockets, 0);
  assert.deepEqual(result.headers, [200]);
  assert.deepEqual(Buffer.concat(result.chunks), Buffer.from('ok'));
  assert.ok(result.callbackControllers.every(value => value === result.controller));
  assert.equal(result.controller.aborted, false);
  assert.equal(result.events.filter(event => event === 'end').length, 1);
}

test('response-end callback exceptions reach the response-error callback', { timeout: 5000 }, async t => {
  const result = await response(t, true);
  assertResponse(result);
  assert.deepEqual({ errors: result.errors, escaped: result.escaped }, { errors: [result.reason], escaped: [] });
  assert.equal(result.errors[0], result.reason);
  assert.deepEqual(result.events.slice(0, 2), ['request', 'headers']);
  assert.deepEqual(result.events.slice(-2), ['end', 'error']);
  assert.ok(result.events.slice(2, -2).every(event => event === 'data'));
});

test('normal response-end delivery does not report an error', { timeout: 5000 }, async t => {
  const result = await response(t, false);
  assertResponse(result);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.escaped, []);
  assert.deepEqual(result.events.slice(0, 2), ['request', 'headers']);
  assert.equal(result.events.at(-1), 'end');
  assert.ok(result.events.slice(2, -1).every(event => event === 'data'));
});
