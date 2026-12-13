import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createHttpDispatcher } from '../../ohos/net/dispatcher.mjs';

async function fixture(t) {
  const accepted = new Set(), clients = new Set(), closures = [];
  const requests = [], socketErrors = [];
  let connections = 0, closedConnections = 0, dispatcher;
  const track = (socket, set) => {
    set.add(socket);
    socket.on('error', error => socketErrors.push(error.code ?? error.message));
    closures.push(new Promise(resolve => socket.once('close', () => {
      set.delete(socket);
      if (set === accepted) closedConnections++;
      resolve();
    })));
  };
  const server = http.createServer((_request, response) => {
    response.writeHead(400); response.end();
  });
  server.on('connection', socket => { connections++; track(socket, accepted); });
  server.on('upgrade', (request, socket) => {
    requests.push({ method: request.method, path: request.url, upgrade: request.headers.upgrade });
    socket.on('end', () => socket.end());
    let input = '';
    socket.on('data', chunk => {
      input += chunk;
      if (input === 'finish\n') socket.end('end\n');
    });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: fixture\r\nX-Fixture: cancel\r\n\r\nprefix-');
  });
  t.after(async () => {
    const errors = [];
    for (const cleanup of [
      async () => { await dispatcher?.destroy(); },
      async () => { for (const socket of clients) socket.destroy(); },
      async () => { server.closeAllConnections(); },
      async () => { for (const socket of accepted) socket.destroy(); },
      async () => {
        await new Promise((resolve, reject) => server.close(error => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        }));
      },
      async () => { await Promise.all(closures); },
      async () => { assert.equal(accepted.size, 0); assert.equal(clients.size, 0); },
      async () => { assert.equal(server.listening, false); },
    ]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors[0];
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  dispatcher = createHttpDispatcher({ proxyEnv: {} });
  return {
    dispatcher, requests, socketErrors,
    origin: 'http://127.0.0.1:' + server.address().port,
    track(socket) { track(socket, clients); },
    async closed() { await Promise.all(closures); },
    state() { return { connections, closedConnections, accepted: accepted.size, clients: clients.size }; },
  };
}

for (const action of ['abort', 'destroy', 'throw', 'accept']) {
  test('upgrade callback keeps socket ownership through ' + action, { timeout: 5000 }, async t => {
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM) {
      assert.equal(process.platform, 'openharmony');
      assert.equal(globalThis.WebAssembly, undefined);
      assert.ok(process.execArgv.includes('--jitless'));
    }
    const f = await fixture(t);
    const ready = Promise.withResolvers();
    const reason = new Error('upgrade rejected by callback');
    const events = [], failures = [], chunks = [];
    let controller, socket, status, headers, destroyResult, sameController;
    f.dispatcher.dispatch({ origin: f.origin, path: '/', method: 'GET', upgrade: 'fixture' }, {
      onRequestStart(value) { controller = value; events.push('start'); },
      onRequestUpgrade(value, code, fields, stream) {
        events.push('upgrade');
        socket = stream; status = code; headers = fields; sameController = value === controller;
        f.track(stream);
        try {
          if (action === 'abort') value.abort(reason);
          else if (action === 'destroy') destroyResult = f.dispatcher.destroy(reason);
          else if (action === 'throw') throw reason;
          else stream.on('data', chunk => chunks.push(chunk));
        } finally {
          ready.resolve();
        }
      },
      onResponseStart() { events.push('response'); },
      onResponseEnd() { events.push('end'); },
      onResponseError(_value, error) { events.push('error'); failures.push(error); ready.resolve(); },
    });
    await ready.promise;
    await destroyResult;
    await f.dispatcher.close();
    const failed = action !== 'accept';
    const observed = {
      action, status, events, errors: failures.map(error => error.message),
      originalReason: failures.length === 1 && failures[0] === reason,
      aborted: controller?.aborted, reasonMatches: controller?.reason === reason,
      destroyed: socket?.destroyed ?? null, resources: f.state(),
    };
    t.diagnostic(JSON.stringify(observed));
    assert.deepEqual(f.requests, [{ method: 'GET', path: '/', upgrade: 'fixture' }]);
    assert.equal(status, 101);
    assert.equal(sameController, true);
    assert.equal(headers['x-fixture'], 'cancel');
    assert.deepEqual(events, failed ? ['start', 'upgrade', 'error'] : ['start', 'upgrade']);
    assert.deepEqual(failures, failed ? [reason] : []);
    assert.equal(controller.aborted, action === 'abort');
    assert.equal(controller.reason, action === 'abort' ? reason : null);
    // Inspect before fixture cleanup; a closed dispatcher must not hide an orphaned socket.
    assert.equal(observed.destroyed, failed);
    if (!failed) socket.write('finish\n');
    await f.closed();
    assert.deepEqual(f.state(), { connections: 1, closedConnections: 1, accepted: 0, clients: 0 });
    if (!failed) assert.deepEqual(Buffer.concat(chunks), Buffer.from('prefix-end\n'));
    t.diagnostic(JSON.stringify({ action, closed: f.state(), socketErrors: f.socketErrors }));
  });
}
