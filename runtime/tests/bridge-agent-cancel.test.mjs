// Bridge-entry cancellation fences; adapter timers and internal queues remain
// outside this test's claim. No real agent process or network.
//   node --test runtime/tests/bridge-agent-cancel.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agent-cancel-'));
  const sessions = [];
  const backend = {
    id: 'codex', descriptor: { label: 'Fake' },
    async open() {
      const listeners = new Set();
      const session = {
        ref: { backendId: 'codex', sessionId: 's1' }, cwd: '/w', status: 'idle', capabilities: {},
        calls: [], submitted: [], reply: undefined,
        history: async () => [],
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        emit(events) { for (const listener of listeners) listener(events, { replay: false }); },
        cancel(cause) { session.calls.push(cause); return session.reply?.promise ?? Promise.resolve({ outcome: 'confirmed', stillQueued: [] }); },
        async submit(input) { session.submitted.push(input); return { accepted: true }; },
        async dispose() { session.status = 'disposed'; },
      };
      sessions.push(session);
      return session;
    },
  };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({ claudeBackend: { ...backend, id: 'claude' }, codexBackend: backend, ACP_PRESETS: [], useClaudeSdkModule() {} }) });
  let key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
  const snapshot = () => { const view = hub.attach(key, () => {}); view.detach(); return view; };
  const f = {
    hub, get key() { return key; }, get session() { return sessions.at(-1); }, snapshot,
    begin(turn = 1) {
      f.session.status = 'running';
      f.session.emit([{ type: 'turn.start', turn, origin: 'user', time: 1 }]);
      const view = snapshot();
      return { instanceId: view.instanceId, turnToken: view.activeTurn?.turnToken };
    },
    end(turn = 1) {
      f.session.status = 'idle';
      f.session.emit([{ type: 'turn.end', turn, reason: { kind: 'completed' }, time: 2 }]);
    },
    hold() { return f.session.reply = deferred(); },
    async replace() {
      await hub.close(key);
      key = await hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 's1', cwd: '/w' } });
    },
    submit() { return hub.submit(key, { text: 'next', clientMessageId: 'next' }); },
    async cleanup() { await hub.dispose(); rmSync(root, { recursive: true, force: true }); },
  };
  return f;
}

test('active cancellation requires a target; idle cancellation records a skipped request', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.hub.cancel(f.key)).outcome, 'skipped');
    assert.equal(f.session.calls.length, 0);
    const target = f.begin();
    assert.equal(typeof target.instanceId, 'string');
    assert.ok(Number.isSafeInteger(target.turnToken));
    assert.throws(() => f.hub.cancel(f.key), error => error.code === 'cancel-target-required');
    assert.equal(f.session.calls.length, 0);
    assert.deepEqual(f.snapshot().events.filter(event => event.type.startsWith('turn.cancel.')).map(event => event.type), ['turn.cancel.request', 'turn.cancel.receipt']);
  } finally { await f.cleanup(); }
});

test('reservation blocks submit synchronously and confirmed waits for the real target end', async () => {
  const f = await fixture();
  try {
    const target = f.begin(), reply = f.hold();
    const cancelled = f.hub.cancel(f.key, 'user', target);
    assert.equal((await f.submit()).dropped, true);
    assert.equal(f.session.submitted.length, 0);
    await tick();
    assert.deepEqual(f.session.calls, ['user']);
    reply.resolve({ outcome: 'confirmed', stillQueued: [] });
    const receipt = await cancelled;
    assert.deepEqual(receipt.target, target);
    assert.equal(receipt.outcome, 'confirmed');
    assert.equal((await f.submit()).dropped, true);
    assert.equal(f.snapshot().events.some(event => event.type === 'turn.end'), false);
    f.end();
    assert.equal((await f.submit()).accepted, true);
    assert.equal(f.session.submitted.length, 1);
  } finally { await f.cleanup(); }
});

test('a turn ending before the backend call produces skipped with zero cancel calls', async () => {
  const f = await fixture();
  try {
    const target = f.begin();
    const cancelled = f.hub.cancel(f.key, 'user', target);
    f.end();
    const receipt = await cancelled;
    assert.equal(receipt.outcome, 'skipped');
    assert.deepEqual(receipt.target, target);
    assert.equal(f.session.calls.length, 0);
    assert.deepEqual(f.snapshot().events.map(event => event.type), ['turn.start', 'turn.cancel.request', 'turn.end', 'turn.cancel.receipt']);
    assert.equal((await f.submit()).accepted, true);
  } finally { await f.cleanup(); }
});

test('reused adapter turn numbers and a replacement instance cannot reuse a cancel target', async () => {
  const f = await fixture();
  try {
    const first = f.begin(1);
    f.end(1);
    const second = f.begin(1);
    assert.notEqual(first.turnToken, second.turnToken);
    assert.equal((await f.hub.cancel(f.key, 'user', first)).outcome, 'skipped');
    assert.equal(f.session.calls.length, 0);
    await f.replace();
    const replacement = f.begin(1);
    assert.notEqual(first.instanceId, replacement.instanceId);
    const receipt = await f.hub.cancel(f.key, 'user', second);
    assert.equal(receipt.outcome, 'skipped');
    assert.deepEqual(receipt.target, second);
    assert.equal(f.session.calls.length, 0);
  } finally { await f.cleanup(); }
});

test('same-target concurrent cancellation shares one call and rejects a conflicting cause', async () => {
  const f = await fixture();
  try {
    const target = f.begin(), reply = f.hold();
    const first = f.hub.cancel(f.key, 'user', target);
    const second = f.hub.cancel(f.key, 'user', target);
    assert.equal(first, second);
    assert.throws(() => f.hub.cancel(f.key, 'interrupt', target), error => error.code === 'cancel-conflict');
    await tick();
    assert.equal(f.session.calls.length, 1);
    reply.resolve({ outcome: 'confirmed', stillQueued: [] });
    await first;
    assert.deepEqual(f.snapshot().events.filter(event => event.type.startsWith('turn.cancel.')).map(event => event.type), ['turn.cancel.request', 'turn.cancel.receipt']);
  } finally { await f.cleanup(); }
});

test('unknown or thrown cancellation remains fenced even after a real end', async () => {
  for (const throws of [false, true]) {
    const f = await fixture();
    try {
      const target = f.begin(), reply = f.hold();
      const cancelled = f.hub.cancel(f.key, 'interrupt', target);
      await tick();
      if (throws) reply.reject(new Error('transport lost'));
      else reply.resolve({ outcome: 'unknown', stillQueued: ['queued-input'] });
      assert.equal((await cancelled).outcome, 'unknown');
      f.end();
      const refused = await f.submit();
      assert.equal(refused.accepted, false);
      assert.equal(refused.dropped, true);
      assert.equal(f.session.submitted.length, 0);
      assert.equal(f.snapshot().events.filter(event => event.type === 'turn.end').length, 1);
    } finally { await f.cleanup(); }
  }
});

test('late receipts retain their original target after an adapter starts another turn', async () => {
  const f = await fixture();
  try {
    const first = f.begin(1), reply = f.hold();
    const cancelled = f.hub.cancel(f.key, 'user', first);
    await tick();
    f.end(1);
    const second = f.begin(2);
    reply.resolve({ outcome: 'confirmed', stillQueued: ['internal-followup'] });
    assert.deepEqual((await cancelled).target, first);
    const view = f.snapshot();
    assert.equal(view.activeTurn.turnToken, second.turnToken);
    assert.deepEqual(view.events.find(event => event.type === 'turn.cancel.receipt').target, first);
    assert.equal((await f.hub.cancel(f.key, 'user', first)).outcome, 'skipped');
    assert.equal(f.session.calls.length, 1);
  } finally { await f.cleanup(); }
});

test('a receipt from a closed instance never appends to or removes its replacement', async () => {
  const f = await fixture();
  try {
    const target = f.begin(), reply = f.hold();
    const cancelled = f.hub.cancel(f.key, 'user', target);
    await tick();
    await f.replace();
    const current = f.begin();
    reply.resolve({ outcome: 'confirmed', stillQueued: [] });
    assert.deepEqual((await cancelled).target, target);
    assert.equal(f.snapshot().instanceId, current.instanceId);
    assert.equal(f.snapshot().events.some(event => event.type === 'turn.cancel.receipt'), false);
    assert.equal(f.session.calls.length, 0);
  } finally { await f.cleanup(); }
});
