import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHttpDispatcher } from '../../ohos/net/dispatcher.mjs';

const body = Buffer.from('final\n');
const hintLink = index => '</hint-' + index + '.css>; rel=preload; as=style';

async function fixture(t, hints) {
  const sockets = new Set(), closures = [], requests = [], serverErrors = [];
  const closed = Promise.withResolvers();
  let connections = 0, closedConnections = 0, dispatcher;
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, path: request.url });
    for (let index = 0; index < hints; index++) {
      response.writeEarlyHints({ link: hintLink(index), 'x-fixture': 'hint-' + index });
    }
    response.writeHead(200, {
      'Connection': 'close', 'Content-Length': String(body.length), 'X-Fixture': 'final',
    });
    response.end(body);
  });
  server.on('connection', socket => {
    connections++;
    sockets.add(socket);
    socket.on('error', error => serverErrors.push(error));
    closures.push(new Promise(resolve => socket.once('close', () => {
      closedConnections++;
      sockets.delete(socket);
      closed.resolve();
      resolve();
    })));
  });
  t.after(async () => {
    const errors = [];
    for (const cleanup of [
      async () => { await dispatcher?.destroy(); },
      async () => { server.closeAllConnections(); },
      async () => { for (const socket of sockets) socket.destroy(); },
      async () => {
        await new Promise((resolve, reject) => server.close(error => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        }));
      },
      async () => { await Promise.all(closures); },
      async () => { assert.equal(sockets.size, 0); assert.equal(server.listening, false); },
    ]) {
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
    requests, serverErrors, closed: closed.promise,
    state: () => ({ connections, closedConnections, sockets: sockets.size }),
  };
}

const cases = [
  { title: 'multiple Early Hints precede the final response', hints: 2, mode: 'normal' },
  { title: 'an Early Hints callback exception terminates the request once', hints: 2, mode: 'throw' },
  { title: 'cancellation during Early Hints suppresses later responses', hints: 2, mode: 'abort' },
  { title: 'pause and resume during Early Hints preserve the final response', hints: 1, mode: 'resume' },
  { title: 'a response without Early Hints retains normal delivery', hints: 0, mode: 'normal' },
];

for (const query of cases) test(query.title, { timeout: 5000 }, async t => {
  const peer = await fixture(t, query.hints);
  const terminal = Promise.withResolvers();
  const fault = new Error('fixture: informational ' + query.mode);
  const starts = [], callbackControllers = [], headers = [], headerEvents = [];
  const chunks = [], dataStatuses = [], errors = [], pauseStates = [];
  let ends = 0;
  peer.dispatcher.dispatch({ origin: peer.origin, path: '/', method: 'GET' }, {
    onRequestStart(controller) { starts.push(controller); },
    onResponseStarted() { headerEvents.push('started'); },
    onResponseStart(controller, status, fields, statusText) {
      callbackControllers.push(controller);
      headerEvents.push('headers:' + status);
      headers.push({ status, fields, statusText, raw: controller.rawHeaders.slice() });
      if (status === 103) {
        if (query.mode === 'throw') throw fault;
        if (query.mode === 'abort') controller.abort(fault);
        if (query.mode === 'resume') {
          controller.pause();
          pauseStates.push(controller.paused);
          controller.resume();
          pauseStates.push(controller.paused);
        }
      }
    },
    onResponseData(controller, chunk) {
      callbackControllers.push(controller);
      dataStatuses.push(headers.at(-1)?.status);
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
  await terminal.promise;
  await peer.closed;
  assert.deepEqual(peer.requests, [{ method: 'GET', path: '/' }]);
  assert.deepEqual(peer.state(), { connections: 1, closedConnections: 1, sockets: 0 });
  assert.equal(starts.length, 1);
  const failed = query.mode === 'throw' || query.mode === 'abort';
  const statuses = failed ? [103] : [...Array(query.hints).fill(103), 200];
  assert.deepEqual({
    headerEvents, statuses: headers.map(row => row.status), ends,
    errorNames: errors.map(error => error.name),
  }, {
    headerEvents: statuses.flatMap(status => ['started', 'headers:' + status]),
    statuses, ends: failed ? 0 : 1, errorNames: failed ? ['Error'] : [],
  });
  assert.ok(callbackControllers.every(controller => controller === starts[0]));
  for (let index = 0; index < headers.length; index++) {
    const row = headers[index];
    const tag = row.status === 103 ? 'hint-' + index : 'final';
    assert.equal(row.fields['x-fixture'], tag);
    assert.equal(row.statusText, row.status === 103 ? 'Early Hints' : 'OK');
    assert.ok(row.raw.some((name, i) => i % 2 === 0
      && name.toLowerCase() === 'x-fixture' && row.raw[i + 1] === tag));
    if (row.status === 103) assert.equal(row.fields.link, hintLink(index));
  }
  assert.deepEqual(Buffer.concat(chunks), failed ? Buffer.alloc(0) : body);
  assert.ok(dataStatuses.every(status => status === 200));
  if (failed) assert.equal(errors[0], fault);
  else assert.deepEqual(peer.serverErrors, []);
  if (query.mode === 'abort') {
    assert.equal(starts[0].aborted, true);
    assert.equal(starts[0].reason, fault);
  }
  assert.deepEqual(pauseStates, query.mode === 'resume' ? [true, false] : []);
  await peer.dispatcher.close();
  assert.deepEqual(peer.state(), { connections: 1, closedConnections: 1, sockets: 0 });
});
