import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

async function fixture(t, history = []) {
  const root = mkdtempSync(join(tmpdir(), 'agent-metadata-'));
  const listeners = new Set();
  const session = {
    ref: { backendId: 'codex', sessionId: 's1' }, cwd: '/work', status: 'idle', capabilities: {},
    async history() { return history; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(events) { for (const listener of listeners) listener(events); },
    async dispose() { session.status = 'disposed'; },
  };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({
    claudeBackend: { id: 'claude' }, codexBackend: { id: 'codex', open: async () => session }, ACP_PRESETS: [],
  }) });
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/work' } });
  const snapshot = () => {
    const view = hub.attach(key, () => {});
    view.detach();
    return view;
  };
  return { hub, session, key, snapshot };
}

const ready = model => ({ type: 'session.ready', sessionId: 's1', cwd: '/work', model });
const changed = model => ({ type: 'model.changed', model, source: 'settings' });
const title = value => ({ type: 'session.title', title: value, source: 'user' });
const metadata = view => ({ model: view.model, title: view.title });

test('a resumed session reports its latest confirmed model from history', async t => {
  const { hub, snapshot } = await fixture(t, [ready('original'), changed('current'), title('Project')]);
  assert.deepEqual(metadata(snapshot()), { model: 'current', title: 'Project' });
  assert.deepEqual(metadata(hub.liveSessions()[0]), { model: 'current', title: 'Project' });
});

test('live model changes agree with metadata queried during delivery and after reattach', async t => {
  const { hub, session, key, snapshot } = await fixture(t, [ready('original')]);
  const seen = [];
  const attachment = hub.attach(key, () => seen.push(metadata(hub.liveSessions()[0])));
  session.emit([changed('fallback'), title('Renamed')]);
  attachment.detach();
  assert.deepEqual(seen, [{ model: 'fallback', title: 'Renamed' }]);
  assert.deepEqual(metadata(snapshot()), { model: 'fallback', title: 'Renamed' });
});

test('a later ready event replaces the previous model after a session reset', async t => {
  const { session, snapshot } = await fixture(t, [ready('original')]);
  session.emit([{ type: 'session.reset', trigger: 'clear-context' }, ready('reset-model')]);
  assert.equal(snapshot().model, 'reset-model');
});

test('metadata remains available after a long conversation trims its source events', async t => {
  const { hub, session, snapshot } = await fixture(t, [ready('original'), title('Long project')]);
  session.emit(Array.from({ length: 20_001 }, (_, index) => ({ type: 'notice', level: 'info', text: `entry ${index}` })));
  const view = snapshot();
  assert.equal(view.events.some(event => event.type === 'session.ready' || event.type === 'session.title'), false);
  assert.deepEqual(metadata(view), { model: 'original', title: 'Long project' });
  assert.deepEqual(metadata(hub.liveSessions()[0]), { model: 'original', title: 'Long project' });
});

test('a session with no metadata reports null values', async t => {
  const { snapshot } = await fixture(t);
  assert.deepEqual(metadata(snapshot()), { model: null, title: null });
});

test('explicit empty metadata is kept instead of reviving an older value', async t => {
  const { session, snapshot } = await fixture(t, [ready(''), title('Old title')]);
  session.emit([title('')]);
  assert.deepEqual(metadata(snapshot()), { model: '', title: '' });
});

test('a ready event supplies the saved title and a later omitted title does not erase it', async t => {
  const { session, snapshot } = await fixture(t, [{ ...ready('initial'), title: 'Saved project' }]);
  assert.equal(snapshot().title, 'Saved project');
  session.emit([ready('next')]);
  assert.deepEqual(metadata(snapshot()), { model: 'next', title: 'Saved project' });
});

test('an explicitly empty ready title clears the previous title', async t => {
  const { session, snapshot } = await fixture(t, [ready('initial'), title('Old project')]);
  session.emit([{ ...ready('next'), title: '' }]);
  assert.deepEqual(metadata(snapshot()), { model: 'next', title: '' });
});
