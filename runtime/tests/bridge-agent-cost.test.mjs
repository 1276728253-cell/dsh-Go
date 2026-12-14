// Session cost is the latest public CostReport, not a sum of cumulative reports.
// These use the real hub/channel with scripted public AgentSessions, no agent CLI.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { serve } from '../bridge/dsh-go-bridge/lib/agents/routes.js';

const report = (amount, currency = 'credits', source = 'backend') => ({ amount, currency, source });
const end = (turn, cost, time = turn) => ({
  type: 'turn.end', turn, reason: { kind: 'completed' }, time,
  ...(cost === undefined ? {} : { cost }),
});
const turn = (id, cost, time = id) => [
  { type: 'turn.start', turn: id, origin: 'user', time }, end(id, cost, time),
];
function snapshot(hub, key) {
  const { detach, ...view } = hub.attach(key, () => {});
  detach();
  return view;
}

function fixture(t, { seeds = [], duringHistory = [], sameKey = false } = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-cost-'));
  const sessions = [];
  const backend = {
    id: 'codex', descriptor: { label: 'Codex' }, detect: async () => ({ installed: true }),
    async open() {
      const seed = seeds[sessions.length] ?? [];
      const sessionId = sameKey ? 'same' : `s${sessions.length + 1}`;
      const listeners = new Set();
      const session = {
        ref: { backendId: 'codex', sessionId }, cwd: '/w', status: 'idle', capabilities: {},
        async history() {
          session.emit(duringHistory);
          return [{ type: 'session.ready', sessionId, cwd: '/w', model: 'test' }, ...seed];
        },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        emit(batch) { for (const listener of listeners) listener(batch, { replay: false }); },
        queued(batch) {
          const recipients = [...listeners];
          return () => { for (const listener of recipients) listener(batch, { replay: false }); };
        },
        async dispose() { session.status = 'disposed'; },
      };
      sessions.push(session);
      return session;
    },
  };
  const hub = new AgentHub({ dataRoot, load: async () => ({
    claudeBackend: { id: 'claude', descriptor: { label: 'Claude' }, detect: async () => ({ installed: false }) },
    codexBackend: backend, ACP_PRESETS: [],
  }) });
  t.after(async () => { await hub.dispose(); rmSync(dataRoot, { recursive: true, force: true }); });
  const start = () => hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
  return { hub, sessions, start };
}

test('unknown cost stays null: tokens and context occupancy do not supply a price', async t => {
  const { hub, sessions, start } = fixture(t);
  const key = await start();
  assert.equal(snapshot(hub, key).cost, null);
  const batch = [
    { type: 'turn.start', turn: 1, origin: 'user', time: 1 },
    { type: 'step.start', turn: 1, step: 1 },
    { type: 'assistant.message', seq: 1, anchor: 'a', turn: 1, step: 1, attemptId: 'a', time: 2,
      blocks: [{ type: 'text', text: 'answer' }], canonical: true, usage: { input: 2, output: 3 } },
    { type: 'usage', seq: 2, turn: 1, step: 1, time: 3, usage: { cacheRead: 4 } },
    { type: 'context.usage', used: 9, max: 100 },
    { type: 'step.end', turn: 1, step: 1 },
    { ...end(1), usage: { input: 2, output: 3, cacheRead: 4 } },
  ];
  sessions[0].emit(batch);
  assert.equal(hub.liveSessions()[0].cost, null);
  assert.deepEqual(snapshot(hub, key).events.slice(1), batch, 'reports remain ordinary events');
});

test('history and live replace complete reports, retaining zero, negative, currency and source', async t => {
  const initial = report(9, 'EUR');
  const { hub, sessions, start } = fixture(t, { seeds: [turn(10, initial)] });
  const key = await start();
  const frames = [];
  const first = hub.attach(key, frame => frames.push(frame));
  assert.deepEqual(first.cost, initial);
  for (const [id, cost] of [[11, report(0, 'EUR')], [12, report(-0.5)], [13, report(1.25, 'JPY', 'estimate')]]) {
    sessions[0].emit(turn(id, cost));
    assert.deepEqual(frames.at(-1).cost, cost);
    assert.deepEqual(hub.liveSessions()[0].cost, cost);
    assert.deepEqual(snapshot(hub, key).cost, cost);
  }
  sessions[0].emit(turn(14));
  assert.deepEqual(frames.at(-1).cost, report(1.25, 'JPY', 'estimate'), 'a missing report leaves the latest known value');
  assert.deepEqual(first.cost, initial, 'later reports do not mutate an earlier snapshot');
});

test('public turn identity makes replay idempotent without sorting turn, time or amount', async t => {
  const old = report(9);
  const latest = report(2, 'EUR', 'estimate');
  const history = turn(90, old, 900);
  const { hub, sessions, start } = fixture(t, { seeds: [history] });
  const key = await start();
  const seen = [];
  hub.attach(key, frame => seen.push(frame));
  sessions[0].emit(turn(3, latest, 1));
  assert.deepEqual(seen.at(-1).cost, latest, 'later distinct reports may have a lower turn, clock and amount');
  sessions[0].emit([history[1], end(3, latest, 1), history[1]]);
  assert.deepEqual(snapshot(hub, key).cost, latest, 'an already accepted terminal cannot restore its older report');
  assert.deepEqual(seen.at(-1).cost, latest);
});

test('a cost reported while history loads follows the seed without replaying its old cost', async t => {
  const old = report(9);
  const latest = report(2, 'EUR');
  const { hub, start } = fixture(t, {
    seeds: [turn(1, old)],
    duringHistory: [...turn(2, latest), end(1, old)],
  });
  const key = await start();
  assert.deepEqual(snapshot(hub, key).cost, latest);
  assert.deepEqual(hub.liveSessions()[0].cost, latest);
});

test('log eviction does not forget the latest report or accepted terminal identities', async t => {
  const old = report(4);
  const { hub, sessions, start } = fixture(t, { seeds: [turn(1, old)] });
  const key = await start();
  // More than the retained-log budget: the old terminal is actually gone.
  sessions[0].emit(Array.from({ length: 20_001 }, (_, index) => ({ type: 'notice', level: 'info', text: String(index) })));
  const clipped = snapshot(hub, key);
  assert.equal(clipped.events.some(event => event.type === 'turn.end'), false);
  assert.deepEqual(clipped.cost, old);
  sessions[0].emit(turn(2, report(1)));
  sessions[0].emit([end(1, old)]);
  assert.deepEqual(hub.liveSessions()[0].cost, report(1));
});

test('attach and detach only observe cost, and separate sessions keep separate snapshots', async t => {
  const { hub, sessions, start } = fixture(t, { seeds: [turn(1, report(5)), turn(1, report(7, 'EUR'))] });
  const a = await start();
  const b = await start();
  const one = [], two = [];
  const first = hub.attach(a, frame => one.push(frame));
  const second = hub.attach(a, frame => two.push(frame));
  assert.deepEqual(first.cost, second.cost);
  first.detach();
  sessions[0].emit(turn(2, report(6)));
  assert.equal(one.length, 0);
  assert.deepEqual(two[0].cost, report(6));
  assert.deepEqual(snapshot(hub, a).cost, report(6));
  assert.deepEqual(snapshot(hub, b).cost, report(7, 'EUR'));
  second.detach();
  sessions[0].emit(turn(3, report(8)));
  assert.deepEqual(snapshot(hub, a).cost, report(8), 'cost advances while observers are detached');
});

test('conversation reset does not erase a live instance cost or admit an old terminal again', async t => {
  const { hub, sessions, start } = fixture(t, { seeds: [turn(1, report(4))] });
  const key = await start();
  sessions[0].emit([{ type: 'session.reset', trigger: 'backend' }]);
  assert.deepEqual(snapshot(hub, key).cost, report(4));
  sessions[0].emit(turn(2, report(2)));
  sessions[0].emit([end(1, report(4))]);
  assert.deepEqual(snapshot(hub, key).cost, report(2));
});

test('a replacement with the same key starts fresh and ignores a closed process callback', async t => {
  const { hub, sessions, start } = fixture(t, { seeds: [turn(1, report(5))], sameKey: true });
  const key = await start();
  const before = snapshot(hub, key);
  const stale = sessions[0].queued(turn(2, report(99)));
  await hub.close(key);
  assert.equal(await start(), key);
  const after = snapshot(hub, key);
  assert.notEqual(after.instanceId, before.instanceId);
  stale();
  assert.equal(snapshot(hub, key).cost, null);
  sessions[1].emit(turn(1, report(1)));
  assert.deepEqual(snapshot(hub, key).cost, report(1), 'turn identities belong to their live instance');
});

class Socket extends EventEmitter {
  sent = [];
  send(text) { this.sent.push(JSON.parse(text)); return true; }
  async request(frame) {
    this.emit('message', JSON.stringify(frame));
    await new Promise(resolve => setImmediate(resolve));
    const reply = this.sent.find(message => message.id === frame.id);
    assert.equal(reply?.ok, true);
    return reply.result;
  }
}

test('channel snapshots, live pushes and listing expose the same report without changing raw events', async t => {
  const initial = report(0, 'EUR');
  const { hub, sessions } = fixture(t, { seeds: [turn(1, initial)] });
  const socket = new Socket();
  serve(socket, hub);
  t.after(() => socket.emit('close'));
  const opened = await socket.request({ id: 1, op: 'open', backend: 'codex', target: { kind: 'create', cwd: '/w' } });
  assert.deepEqual(opened.cost, initial);
  const batch = turn(2, report(-0.5, 'credits', 'estimate'));
  sessions[0].emit(batch);
  assert.deepEqual(socket.sent.at(-1).cost, batch[1].cost);
  assert.deepEqual(socket.sent.at(-1).events, batch);
  const again = await socket.request({ id: 2, op: 'attach', key: opened.key });
  const listing = await socket.request({ id: 3, op: 'list' });
  assert.deepEqual(again.cost, batch[1].cost);
  assert.deepEqual(listing.live[0].cost, batch[1].cost);
});
