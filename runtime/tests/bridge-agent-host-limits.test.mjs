// Native launch markers describe the host running the hub, never its observers.
// Fake sessions and Node's clock exercise capacity and retirement without a CLI.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

const MINUTE = 60_000;
const markers = ['DSH_GO_RUNTIME_ROOT', 'DSH_GO_OHOS_NATIVE_LIBRARY_DIR'];
const create = { backendId: 'codex', target: { kind: 'create', cwd: '/isolated' } };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { env = {}, options = {}, status = 'idle', dispose } = {}) {
  const saved = markers.map(name => [name, process.env[name]]);
  for (const name of markers) delete process.env[name];
  Object.assign(process.env, env);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 0 });
  const root = mkdtempSync(join(tmpdir(), 'agent-host-limits-'));
  const sessions = [], operations = [];
  const backend = { id: 'codex', async open() {
    const id = `s${sessions.length + 1}`;
    operations.push(`open:${id}`);
    const session = {
      ref: { backendId: 'codex', sessionId: id }, cwd: '/isolated', status, capabilities: {},
      history: async () => [{ type: 'session.ready', sessionId: id, cwd: '/isolated' }],
      subscribe: () => () => {},
      async dispose() {
        operations.push(`dispose:${id}:start`);
        await dispose?.(session);
        session.status = 'disposed';
        operations.push(`dispose:${id}:end`);
      },
    };
    sessions.push(session);
    return session;
  } };
  const hub = new AgentHub({ dataRoot: root,
    load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: backend, ACP_PRESETS: [] }), ...options });
  t.after(async () => {
    try { await hub.dispose(); }
    finally {
      rmSync(root, { recursive: true, force: true });
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
  return { hub, sessions, operations };
}

for (const marker of markers) {
  for (const state of ['running', 'requires-action', 'attached-idle']) {
    test(`${marker}: a ${state} phone session cannot be evicted or reaped`, async t => {
      const { hub, sessions } = fixture(t, { env: { [marker]: '/host/runtime' }, status: state === 'attached-idle' ? 'idle' : state });
      const key = await hub.start(create);
      if (state === 'attached-idle') hub.attach(key, () => {});
      await assert.rejects(hub.start(create), { code: 'too-many-sessions' });
      assert.equal(sessions.length, 1, 'a second backend must not open');
      t.mock.timers.tick(31 * MINUTE);
      assert.equal(hub.liveSessions()[0]?.key, key);
      assert.notEqual(sessions[0].status, 'disposed');
    });
  }

  test(`${marker}: idle retirement waits past five minutes and the next reaper tick`, async t => {
    const { hub, sessions } = fixture(t, { env: { [marker]: ' /host/runtime ' } });
    const key = await hub.start(create);
    t.mock.timers.tick(5 * MINUTE);
    assert.equal(hub.liveSessions()[0]?.key, key, 'equality with the idle threshold does not retire');
    t.mock.timers.tick(MINUTE - 1);
    assert.equal(hub.liveSessions()[0]?.key, key, 'no reaper runs between minute ticks');
    t.mock.timers.tick(1);
    await tick();
    assert.deepEqual(hub.liveSessions(), []);
    assert.equal(sessions[0].status, 'disposed');
  });
}

for (const [label, env] of [
  ['absent', {}],
  ['empty', Object.fromEntries(markers.map(name => [name, '']))],
  ['whitespace', Object.fromEntries(markers.map(name => [name, ' \t\n ']))],
]) test(`${label} native markers keep the computer capacity of four`, async t => {
  const { hub, sessions } = fixture(t, { env, status: 'running' });
  for (let i = 0; i < 4; i++) await hub.start(create);
  await assert.rejects(hub.start(create), { code: 'too-many-sessions' });
  assert.equal(sessions.length, 4);
});

test('a computer keeps its idle session through thirty minutes', async t => {
  const { hub } = fixture(t);
  const key = await hub.start(create);
  t.mock.timers.tick(30 * MINUTE);
  assert.equal(hub.liveSessions()[0]?.key, key);
  t.mock.timers.tick(MINUTE - 1);
  assert.equal(hub.liveSessions()[0]?.key, key);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(hub.liveSessions(), []);
});

test('phone idle eviction waits for the old backend disposal before opening its replacement', async t => {
  const gate = Promise.withResolvers();
  const { hub, sessions, operations } = fixture(t, {
    env: { [markers[0]]: '/host/runtime' },
    dispose: session => session.ref.sessionId === 's1' ? gate.promise : undefined,
  });
  await hub.start(create);
  const replacement = hub.start(create);
  await tick();
  try {
    assert.equal(sessions.length, 1);
    assert.deepEqual(operations, ['open:s1', 'dispose:s1:start']);
  } finally {
    gate.resolve();
    await replacement;
  }
  assert.deepEqual(operations, ['open:s1', 'dispose:s1:start', 'dispose:s1:end', 'open:s2']);
});

test('detaching an observed phone session starts a fresh idle interval', async t => {
  const { hub } = fixture(t, { env: { [markers[1]]: '/host/native' } });
  const key = await hub.start(create);
  const attachment = hub.attach(key, () => {});
  t.mock.timers.tick(31 * MINUTE);
  assert.equal(hub.liveSessions()[0]?.key, key);
  attachment.detach();
  t.mock.timers.tick(5 * MINUTE);
  assert.equal(hub.liveSessions()[0]?.key, key, 'detach resets the last activity time');
  t.mock.timers.tick(MINUTE - 1);
  assert.equal(hub.liveSessions()[0]?.key, key);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(hub.liveSessions(), []);
});

for (const [label, env] of [['phone', { [markers[0]]: '/host/runtime' }], ['computer', {}]]) {
  test(`explicit internal limits override ${label} defaults`, async t => {
    const { hub } = fixture(t, { env, options: { maxLive: 2, idleMs: 2 * MINUTE } });
    const attachments = [];
    for (let i = 0; i < 2; i++) attachments.push(hub.attach(await hub.start(create), () => {}));
    await assert.rejects(hub.start(create), { code: 'too-many-sessions' });
    for (const attachment of attachments) attachment.detach();
    t.mock.timers.tick(2 * MINUTE);
    assert.equal(hub.liveSessions().length, 2);
    t.mock.timers.tick(MINUTE);
    await tick();
    assert.deepEqual(hub.liveSessions(), []);
  });

  test(`${label} defaults are captured when the hub is constructed`, async t => {
    const { hub, sessions } = fixture(t, { env, status: 'running' });
    if (label === 'phone') delete process.env[markers[0]];
    else process.env[markers[0]] = '/later/runtime';
    const capacity = label === 'phone' ? 1 : 4;
    for (let i = 0; i < capacity; i++) await hub.start(create);
    await assert.rejects(hub.start(create), { code: 'too-many-sessions' });
    assert.equal(sessions.length, capacity);
  });
}
