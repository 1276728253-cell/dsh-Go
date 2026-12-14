// Detection belongs to the hub until the vendor Promise settles, even after a timeout or disconnect.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub as HostHub } from '../agent-host/lib/agents/hub.js';
import { createAgentRoutes as hostRoutes } from '../agent-host/lib/agents/routes.js';
import { AgentHub as BridgeHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { createAgentRoutes as bridgeRoutes } from '../bridge/dsh-go-bridge/lib/agents/routes.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const entries = [['host', HostHub, hostRoutes], ['bridge', BridgeHub, bridgeRoutes]];

function fixture(t, Hub, hooks = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-detection-lifecycle-'));
  const calls = [];
  const backend = id => ({
    id, descriptor: { label: id },
    detect(host) {
      calls.push(id);
      return id === 'codex' && hooks.detect ? hooks.detect(host) : Promise.resolve({ installed: true });
    },
  });
  const module = { claudeBackend: backend('claude'), codexBackend: backend('codex'), ACP_PRESETS: [] };
  const hub = new Hub({ dataRoot: root, load: async () => { await hooks.load?.(); return module; } });
  t.after(async () => {
    hooks.release?.();
    await hub.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  return { hub, calls };
}

for (const [name, Hub, createRoutes] of entries) {
  test(`${name} dispose waits for raw detection after the list timeout result`, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const { hub } = fixture(t, Hub, {
      detect: () => { entered.resolve(); return release.promise; },
      release: () => release.resolve({ installed: true }),
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const listing = hub.list();
    await entered.promise;
    await tick();
    t.mock.timers.runAll();
    const rows = await listing;
    assert.equal(rows.find(row => row.id === 'codex').hint, 'detection timed out');
    let settled = false;
    const stopping = hub.dispose().then(() => { settled = true; });
    await tick();
    const stoppedBeforeVendor = settled;
    release.resolve({ installed: true });
    await stopping;
    assert.equal(stoppedBeforeVendor, false, 'a timeout result does not finish the vendor detection');
  });

  test(`${name} a list waiting for its module cannot start detection after disposal`, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const { hub, calls } = fixture(t, Hub, {
      load: () => { entered.resolve(); return release.promise; },
      release: () => release.resolve(),
    });
    const listing = hub.list().then(rows => ({ rows }), error => ({ error }));
    await entered.promise;
    const stopping = hub.dispose();
    release.resolve();
    const result = await listing;
    await stopping;
    assert.deepEqual(calls, [], 'shutdown must not launch detections when module loading completes');
    assert.equal(result.error?.code, 'disposed');
  });

  test(`${name} a disconnected HTTP list cannot release the hub's detection ownership`, { timeout: 10_000 }, async t => {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const { hub } = fixture(t, Hub, {
      detect: () => { entered.resolve(); return release.promise; },
      release: () => release.resolve({ installed: true }),
    });
    const disconnected = Promise.withResolvers();
    const routes = createRoutes({
      getHub: () => hub,
      send(res, status, body) { res.writeHead(status); res.end(JSON.stringify(body)); },
    });
    const server = createServer((req, res) => {
      res.once('close', disconnected.resolve);
      const url = new URL(req.url, 'http://localhost');
      void routes.handle(req, res, url.pathname, url).catch(error => res.destroy(error));
    });
    let req;
    t.after(async () => {
      req?.destroy();
      routes.dispose();
      await new Promise(resolve => server.close(resolve));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    req = request(`http://127.0.0.1:${server.address().port}/dsh-go/v1/agent-backends`, { agent: false });
    req.on('error', () => {});
    req.end();
    await entered.promise;
    req.destroy();
    await disconnected.promise;
    // The socket no longer keeps Node's server.close pending. The hub still owns the probe.
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    let settled = false;
    const stopping = hub.dispose().then(() => { settled = true; });
    await tick();
    const stoppedBeforeVendor = settled;
    release.resolve({ installed: true });
    await stopping;
    assert.equal(stoppedBeforeVendor, false, 'disconnecting the observer must not finish the vendor detection');
  });
}
