import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../agent-host/lib/agents/hub.js';

const ready = (model, title) => ({ type: 'session.ready', sessionId: 's1', cwd: '/w', model, title });
const changed = model => ({ type: 'model.changed', model, source: 'settings' });
const renamed = title => ({ type: 'session.title', title, source: 'auto' });

function view(hub, key) {
  const { model, title, events, detach } = hub.attach(key, () => {});
  detach();
  return { model, title, events };
}

function fixture(t, seed = () => []) {
  const root = mkdtempSync(join(tmpdir(), 'agent-metadata-'));
  const sessions = [];
  const backend = {
    id: 'codex',
    async open() {
      const listeners = new Set();
      const session = {
        ref: { backendId: 'codex', sessionId: 's1' }, cwd: '/w', status: 'idle', capabilities: {},
        history: () => Promise.resolve(seed(session)),
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        emit(batch) { for (const listener of listeners) listener(batch); },
        queued(batch) {
          const recipients = [...listeners];
          return () => { for (const listener of recipients) listener(batch); };
        },
        async dispose() { session.status = 'disposed'; },
      };
      sessions.push(session);
      return session;
    },
  };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({
    claudeBackend: { id: 'claude' }, codexBackend: backend, ACP_PRESETS: [],
  }) });
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  const start = () => hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
  return { hub, sessions, start };
}

test('history metadata follows accepted event order, including the ready title', async t => {
  const seed = [ready('initial', 'saved title'), changed('resumed')];
  const { hub, start } = fixture(t, () => seed);
  const key = await start();
  assert.deepEqual(view(hub, key), { model: 'resumed', title: 'saved title', events: seed });
  assert.equal(hub.liveSessions()[0].model, 'resumed');
  assert.equal(hub.liveSessions()[0].title, 'saved title');
});

test('live metadata is current before observers run and a later ready updates the model', async t => {
  const { hub, sessions, start } = fixture(t, () => [ready('initial', 'saved title')]);
  const key = await start();
  const observations = [];
  const first = hub.attach(key, frame => {
    if (frame.op === 'events') observations.push({ view: view(hub, key), row: hub.liveSessions()[0], events: frame.events });
  });
  const batch = [changed('next'), renamed('new title')];
  sessions[0].emit(batch);
  assert.equal(observations[0].view.model, 'next');
  assert.equal(observations[0].view.title, 'new title');
  assert.equal(observations[0].row.model, 'next');
  assert.deepEqual(observations[0].events, batch);
  sessions[0].emit([{ type: 'session.reset', trigger: 'clear-context' }, ready('after reset')]);
  assert.equal(view(hub, key).model, 'after reset');
  assert.equal(view(hub, key).title, 'new title', 'a missing title is not an explicit empty title');
  assert.equal(first.model, 'initial', 'a previous snapshot remains a value at its own time');
  first.detach();
});

test('metadata survives clipping the events that originally established it', async t => {
  const { hub, sessions, start } = fixture(t, () => [ready('initial', 'saved title'), changed('current'), renamed('current title')]);
  const key = await start();
  sessions[0].emit(Array.from({ length: 20_001 }, (_, i) => ({ type: 'notice', level: 'info', text: String(i) })));
  const snapshot = view(hub, key);
  assert.equal(snapshot.events.length, 20_000);
  assert.ok(snapshot.events.every(event => event.type === 'notice'));
  assert.equal(snapshot.model, 'current');
  assert.equal(snapshot.title, 'current title');
  assert.equal(hub.liveSessions()[0].model, 'current');
  assert.equal(hub.liveSessions()[0].title, 'current title');
});

test('buffered metadata obeys the history watermark and preserves fresh batch order', async t => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const { hub, sessions, start } = fixture(t, () => { entered.resolve(); return gate.promise; });
  const opening = start();
  await entered.promise;
  sessions[0].emit([{ ...changed('stale'), seq: 2 }, { ...changed('fresh'), seq: 8 }]);
  sessions[0].emit([{ ...renamed('stale title'), seq: 4 }, renamed('fresh title')]);
  gate.resolve([{ ...ready('seed', 'seed title'), seq: 4 }, { ...changed('captured'), seq: 7 }]);
  const key = await opening;
  assert.equal(view(hub, key).model, 'fresh');
  assert.equal(view(hub, key).title, 'fresh title');
  assert.equal(view(hub, key).events.length, 4);
});

test('unknown values remain null and empty strings remain known values', async t => {
  const { hub, sessions, start } = fixture(t);
  const key = await start();
  assert.deepEqual(view(hub, key), { model: null, title: null, events: [] });
  sessions[0].emit([ready('first', 'title'), changed(''), renamed(''), ready('')]);
  assert.equal(view(hub, key).model, '');
  assert.equal(view(hub, key).title, '');
});

test('late metadata from a retired process cannot change a replacement with the same key', async t => {
  const { hub, sessions, start } = fixture(t, () => [ready('current', 'current title')]);
  const key = await start();
  const late = sessions[0].queued([changed('old process'), renamed('old title')]);
  await hub.close(key);
  assert.equal(await start(), key);
  late();
  assert.equal(view(hub, key).model, 'current');
  assert.equal(view(hub, key).title, 'current title');
});
