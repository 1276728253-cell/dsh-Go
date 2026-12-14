// The phone launch markers pick smaller limits for the hub on that phone.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../agent-host/lib/agents/hub.js';

const MINUTE = 60_000;
const create = { backendId: 'codex', target: { kind: 'create', cwd: '/isolated' } };

function fixture(t, { phone = false, marker = phone ? 'DSH_GO_RUNTIME_ROOT' : undefined, status = 'idle', options = {} } = {}) {
  const markers = ['DSH_GO_RUNTIME_ROOT', 'DSH_GO_OHOS_NATIVE_LIBRARY_DIR'];
  const saved = Object.fromEntries(markers.map(name => [name, process.env[name]]));
  for (const name of markers) {
    if (name === marker) process.env[name] = '/host/phone';
    else delete process.env[name];
  }
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
  const root = mkdtempSync(join(tmpdir(), 'agent-host-limits-'));
  const sessions = [];
  const hosts = [];
  const backend = { id: 'codex', async open(target, host) {
    hosts.push(host);
    const id = target.kind === 'resume' ? target.sessionId : `s${sessions.length + 1}`;
    const session = {
      ref: { backendId: 'codex', sessionId: id }, cwd: '/isolated', status, capabilities: {},
      history: async () => [{ type: 'session.ready', sessionId: id, cwd: '/isolated' }],
      subscribe: () => () => {},
      async dispose() { session.status = 'disposed'; },
    };
    sessions.push(session);
    return session;
  } };
  const hub = new AgentHub({ dataRoot: root,
    load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: backend, ACP_PRESETS: [] }), ...options });
  t.after(async () => {
    await hub.dispose();
    rmSync(root, { recursive: true, force: true });
    for (const name of markers) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
  return { hub, sessions, hosts };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a phone runs two busy sessions and refuses a third', async t => {
  const { hub, sessions } = fixture(t, { phone: true, status: 'running' });
  await hub.start(create);
  await hub.start(create);
  await assert.rejects(hub.start(create), { code: 'too-many-sessions' });
  assert.equal(sessions.length, 2);
});

test('each phone launch marker keeps the standalone hub at two sessions and ten idle minutes', async t => {
  for (const marker of ['DSH_GO_RUNTIME_ROOT', 'DSH_GO_OHOS_NATIVE_LIBRARY_DIR']) {
    await t.test(marker, async t => {
      const { hub, sessions } = fixture(t, { marker, status: 'running' });
      await hub.start(create);
      await hub.start(create);
      await assert.rejects(hub.start(create), { code: 'too-many-sessions' });
      assert.equal(sessions.length, 2);
      for (const session of sessions) session.status = 'idle';
      t.mock.timers.tick(9 * MINUTE);
      await settle();
      assert.deepEqual(sessions.map(session => session.status), ['idle', 'idle']);
      t.mock.timers.tick(2 * MINUTE);
      await settle();
      assert.deepEqual(sessions.map(session => session.status), ['disposed', 'disposed']);
    });
  }
});

test('a phone retires an unobserved idle session after ten minutes, a computer after thirty', async t => {
  for (const [phone, minutes] of [[true, 10], [false, 30]]) {
    await t.test(phone ? 'phone' : 'computer', async t => {
      const { hub, sessions } = fixture(t, { phone });
      await hub.start(create);
      t.mock.timers.tick((minutes - 1) * MINUTE);
      await settle();
      assert.equal(sessions[0].status, 'idle');
      t.mock.timers.tick(2 * MINUTE);
      await settle();
      assert.equal(sessions[0].status, 'disposed');
    });
  }
});

test('a phone tells the backend its command sandbox is unavailable, a computer leaves it unknown', async t => {
  for (const phone of [true, false]) {
    await t.test(phone ? 'phone' : 'computer', async t => {
      const { hub, hosts } = fixture(t, { phone });
      await hub.start(create);
      assert.equal(hosts[0].sandboxAvailable, phone ? false : undefined);
    });
  }
});

test('explicit limits override the phone defaults', async t => {
  const { hub, sessions } = fixture(t, { phone: true, status: 'running', options: { maxLive: 3 } });
  for (let i = 0; i < 3; i++) await hub.start(create);
  assert.equal(sessions.length, 3);
});

test('MCP keys survive session reopens while each process gets its own lifetime', async t => {
  const contexts = [];
  const { hub } = fixture(t, { options: { mcpServers: async (_cwd, context) => {
    assert.equal(typeof context.key, 'string');
    assert.ok(context.key);
    contexts.push({ context, key: context.key });
    return [];
  } } });
  const key = await hub.start(create);
  assert.equal(contexts[0].context.key, contexts[0].key);
  assert.equal(contexts[0].context.signal.aborted, false);
  await hub.close(key);
  assert.equal(contexts[0].context.signal.aborted, true);
  await hub.start(create);
  assert.notEqual(contexts[1].key, contexts[0].key);
  assert.equal(await hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 's1' } }), key);
  assert.equal(contexts[2].key, contexts[0].key);
  assert.notEqual(contexts[2].context.signal, contexts[0].context.signal);
  assert.equal(contexts[2].context.signal.aborted, false);
});
