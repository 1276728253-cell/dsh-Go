// The bridge's external agent backends (lib/agents/): the session hub, the WS
// channel protocol, and the vendored dsh-TUI bundle driving a fake ACP agent.
// No real agent CLI, network or credentials.
//   node --test runtime/tests/bridge-agent-backends.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { serve } from '../bridge/dsh-go-bridge/lib/agents/routes.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

/** A scriptable backend session. */
function fakeSession(sessionId, cwd) {
  const listeners = new Set();
  const decisions = [];
  const session = {
    ref: { backendId: 'fake', sessionId },
    cwd,
    status: 'idle',
    submitted: [],
    cancelled: 0,
    disposed: false,
    capabilities: {
      native: {},
      permissions: { respond: (id, decision) => decisions.push([id, decision]), pending: () => [] },
      models: { list: async () => [{ id: 'm1', label: 'One' }], current: () => ({ model: 'm1' }), set: async () => ({ kind: 'switched' }) },
    },
    decisions,
    history: async () => [{ type: 'session.ready', sessionId, cwd, model: 'm1' }],
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async submit(input) { session.submitted.push(input); return { accepted: true }; },
    async cancel() { session.cancelled += 1; return { stillQueued: [], outcome: 'confirmed' }; },
    async dispose() { session.disposed = true; session.status = 'disposed'; },
    emit(events) { for (const listener of listeners) listener(events, { replay: false }); },
  };
  return session;
}

function fakeModule() {
  const opened = [];
  let next = 0;
  const backend = (id, label) => ({
    id,
    descriptor: { label },
    detect: async () => (id === 'claude' ? { installed: false, hint: 'sdk missing' } : { installed: true, auth: 'ok', version: '1.0.0' }),
    async open(target) {
      const session = fakeSession(target.kind === 'resume' ? target.sessionId : `s${++next}`, target.cwd ?? '/w');
      session.ref.backendId = id;
      opened.push(session);
      return session;
    },
  });
  return {
    opened,
    module: {
      CLAUDE_SDK_VERSION: '0.3.287',
      claudeBackend: backend('claude', 'Claude Code'),
      codexBackend: backend('codex', 'Codex'),
      ACP_PRESETS: [{ key: 'agy', label: 'Antigravity' }],
      createAcpBackend: spec => backend(`acp:${spec.key}`, spec.label),
      useClaudeSdkModule() {},
      closeAllCodexHubs() {},
    },
  };
}

function hubWith(fake, options = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-hub-'));
  const hub = new AgentHub({ dataRoot, load: async () => fake.module, ...options });
  return { hub, cleanup: async () => { await hub.dispose(); rmSync(dataRoot, { recursive: true, force: true }); } };
}

test('list reports every backend with its detection and the Claude SDK install offer', async () => {
  const { hub, cleanup } = hubWith(fakeModule());
  try {
    const rows = await hub.list({ locale: 'zh' });
    assert.deepEqual(rows.map(r => [r.id, r.kind, r.installed]), [['claude', 'native', false], ['codex', 'native', true], ['acp:agy', 'acp', true]]);
    assert.deepEqual(rows[0].install, { kind: 'claude-sdk', version: '0.3.287' });
    assert.equal(rows[1].install, undefined);
  } finally { await cleanup(); }
});

test('a session outlives its client: detach keeps it running, attach replays the settled log', async () => {
  const fake = fakeModule();
  const { hub, cleanup } = hubWith(fake);
  try {
    const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
    assert.equal(key, 'codex/s1');
    const seen = [];
    const first = hub.attach(key, message => seen.push(message));
    assert.deepEqual(first.events.map(e => e.type), ['session.ready']);
    const session = fake.opened[0];
    session.emit([
      { type: 'assistant.attempt.start', attemptId: 'a1', turn: 1, step: 1 },
      { type: 'assistant.delta', attemptId: 'a1', index: 0, time: 1, delta: { kind: 'text', text: 'hi' } },
    ]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].op, 'events');
    first.detach();
    session.emit([
      { type: 'assistant.message', seq: 1, anchor: 'a1', attemptId: 'a1', time: 2, blocks: [{ type: 'text', text: 'hi' }], canonical: true },
      { type: 'assistant.attempt.end', attemptId: 'a1', outcome: 'committed' },
    ]);
    assert.equal(seen.length, 1, 'a detached client receives nothing');
    assert.equal(session.disposed, false, 'detaching never ends the session');
    const again = hub.attach(key, () => {});
    assert.deepEqual(again.events.map(e => e.type), ['session.ready', 'assistant.attempt.start', 'assistant.message', 'assistant.attempt.end'],
      'settled deltas are dropped from the log');
    assert.equal(hub.liveSessions()[0].key, key);
  } finally { await cleanup(); }
});

test('resuming a live session attaches to it instead of starting a second process', async () => {
  const fake = fakeModule();
  const { hub, cleanup } = hubWith(fake);
  try {
    const key = await hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 'old', cwd: '/w' } });
    const same = await hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 'old' } });
    assert.equal(same, key);
    assert.equal(fake.opened.length, 1);
  } finally { await cleanup(); }
});

test('the live limit closes the longest-idle unattached session, and refuses when all are busy', async () => {
  const fake = fakeModule();
  const { hub, cleanup } = hubWith(fake, { maxLive: 2 });
  try {
    const a = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/a' } });
    const b = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/b' } });
    hub.attach(b, () => {});
    await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/c' } });
    await tick();
    assert.equal(fake.opened[0].disposed, true, `${a} was idle and unattached`);
    assert.equal(fake.opened[1].disposed, false, `${b} is attached`);
    fake.opened[2].status = 'running';
    await assert.rejects(hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/d' } }), { code: 'too-many-sessions' });
  } finally { await cleanup(); }
});

test('a backend that ends its session closes it for attached clients', async () => {
  const fake = fakeModule();
  const { hub, cleanup } = hubWith(fake);
  try {
    const key = await hub.start({ backendId: 'acp:agy', target: { kind: 'create', cwd: '/w' } });
    const seen = [];
    hub.attach(key, message => seen.push(message));
    fake.opened[0].status = 'disposed';
    fake.opened[0].emit([{ type: 'session.status', status: 'disposed' }]);
    assert.deepEqual(seen.map(m => m.op), ['events', 'closed']);
    assert.throws(() => hub.attach(key, () => {}), { code: 'not-live' });
  } finally { await cleanup(); }
});

class FakeSocket extends EventEmitter {
  sent = [];
  closed;
  send(text) { this.sent.push(JSON.parse(text)); return true; }
  close(code, reason) { this.closed = [code, reason]; this.emit('close', code); }
  request(message) {
    this.emit('message', JSON.stringify(message));
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const poll = () => {
        const reply = this.sent.find(m => m.id === message.id);
        if (reply) return resolve(reply);
        if (Date.now() > deadline) return reject(new Error(`no reply to ${message.op}`));
        setImmediate(poll);
      };
      poll();
    });
  }
}

test('the channel opens a session, relays input and decisions, and detaches on close', async () => {
  const fake = fakeModule();
  const { hub, cleanup } = hubWith(fake);
  try {
    const socket = new FakeSocket();
    serve(socket, hub);
    assert.deepEqual(socket.sent[0], { op: 'ready', v: 1 });
    const opened = await socket.request({ id: 1, op: 'open', backend: 'codex', target: { kind: 'create', cwd: '/w' }, lang: 'en' });
    assert.equal(opened.ok, true);
    const { key, events, capabilities } = opened.result;
    assert.equal(key, 'codex/s1');
    assert.deepEqual(events.map(e => e.type), ['session.ready']);
    assert.deepEqual(capabilities.models, { current: 'm1', options: [{ id: 'm1', label: 'One' }] });
    assert.equal(capabilities.permissions, true);
    assert.equal(capabilities.questions, false);

    const session = fake.opened[0];
    session.emit([{ type: 'turn.start', turn: 1, origin: 'user', time: 1 }]);
    const started = socket.sent.at(-1);
    const cancelTarget = { instanceId: opened.result.instanceId, turnToken: started.activeTurn.turnToken };
    assert.ok(Number.isSafeInteger(cancelTarget.turnToken) && cancelTarget.turnToken > 0);
    assert.deepEqual(started, { op: 'events', key, instanceId: cancelTarget.instanceId,
      activeTurn: { turn: 1, turnToken: cancelTarget.turnToken }, events: [{ type: 'turn.start', turn: 1, origin: 'user', time: 1 }] });

    const submitted = await socket.request({ id: 2, op: 'submit', key, input: { text: 'hi', clientMessageId: 'c1' } });
    assert.deepEqual(submitted.result, { accepted: true });
    assert.deepEqual(session.submitted, [{ text: 'hi', clientMessageId: 'c1' }]);

    await socket.request({ id: 3, op: 'permission', key, requestId: 'p1', decision: { kind: 'allow-always', optionId: 'o2' } });
    assert.deepEqual(session.decisions, [['p1', { kind: 'allow-always', optionId: 'o2' }]]);
    const badDecision = await socket.request({ id: 4, op: 'permission', key, requestId: 'p1', decision: { kind: 'yes' } });
    assert.equal(badDecision.error.code, 'bad-request');

    await socket.request({ id: 5, op: 'cancel', key, target: cancelTarget });
    assert.equal(session.cancelled, 1);
    const unknown = await socket.request({ id: 6, op: 'exec', command: 'rm -rf /' });
    assert.equal(unknown.error.code, 'unknown-op');
    const noQuestions = await socket.request({ id: 7, op: 'question', key, requestId: 'q', answers: { answers: [] } });
    assert.equal(noQuestions.error.code, 'unsupported');

    socket.emit('close', 1000);
    const before = socket.sent.length;
    session.emit([{ type: 'turn.end', turn: 1, reason: { kind: 'completed' }, time: 2 }]);
    assert.equal(socket.sent.length, before, 'a closed channel is detached');
    assert.equal(session.disposed, false, 'closing the channel leaves the session running');
  } finally { await cleanup(); }
});

test('the vendored dsh-TUI bundle drives an ACP agent end to end through the hub', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-acp-'));
  const agent = join(dir, 'agent.cjs');
  writeFileSync(agent, String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'acp-1' } })
  if (m.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pong: ' + m.params.prompt[0].text } } } })
    return send({ id: m.id, result: { stopReason: 'end_turn' } })
  }
})
`);
  const real = await import('../bridge/dsh-go-bridge/lib/vendor/agent-backends/agent-backends.mjs');
  const stub = id => ({ id, descriptor: { label: id }, detect: async () => ({ installed: false }), open: async () => { throw new Error('not here'); } });
  const hub = new AgentHub({
    dataRoot: dir,
    load: async () => ({ ...real, claudeBackend: stub('claude'), codexBackend: stub('codex'), ACP_PRESETS: [{ key: 'echo', label: 'Echo', command: process.execPath, args: [agent] }] }),
  });
  try {
    const rows = await hub.list({});
    assert.equal(rows.find(r => r.id === 'acp:echo')?.installed, true);
    const socket = new FakeSocket();
    serve(socket, hub);
    const opened = await socket.request({ id: 1, op: 'open', backend: 'acp:echo', target: { kind: 'create', cwd: dir } });
    assert.equal(opened.ok, true, JSON.stringify(opened.error));
    const { key } = opened.result;
    assert.equal(key, 'acp:echo/acp-1');
    await socket.request({ id: 2, op: 'submit', key, input: { text: 'ping', clientMessageId: 'c1' } });
    const deadline = Date.now() + 5000;
    let message;
    while (Date.now() < deadline) {
      const events = socket.sent.filter(m => m.op === 'events').flatMap(m => m.events);
      message = events.find(e => e.type === 'assistant.message');
      if (events.some(e => e.type === 'turn.end')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(message?.blocks, [{ type: 'text', text: 'pong: ping' }]);
  } finally {
    await hub.dispose();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* the agent may still hold its cwd on Windows */ }
  }
});
