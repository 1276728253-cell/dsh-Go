import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-tool-lanes-'));
  const listeners = new Set();
  const session = {
    ref: { backendId: 'codex', sessionId: 's1' }, cwd: '/work', status: 'running', capabilities: {},
    async history() { return []; },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(events) { for (const listener of listeners) listener(events); },
    async dispose() { session.status = 'disposed'; },
  };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: { id: 'codex', open: async () => session }, ACP_PRESETS: [] }) });
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  return { hub, session };
}

for (const [settled, running] of [['child', undefined], [undefined, 'child'], ['child-a', 'child-b']]) {
  test(`settling ${settled ?? 'main'} keeps live output in ${running ?? 'main'}`, async t => {
    const { hub, session } = fixture(t);
    const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/work' } });
    const online = [];
    const first = hub.attach(key, frame => online.push(...frame.events ?? []));
    const lane = parentCallId => parentCallId === undefined ? {} : { parentCallId };
    const events = [
      { type: 'tool.call', seq: 1, turn: 1, step: 1, callId: 'same', name: 'run', argsJson: '{}', time: 1, ...lane(settled) },
      { type: 'tool.call', seq: 2, turn: 1, step: 1, callId: 'same', name: 'run', argsJson: '{}', time: 2, ...lane(running) },
      { type: 'tool.output', callId: 'same', text: 'done soon', time: 3, ...lane(settled) },
      { type: 'tool.output', callId: 'same', text: 'still running', time: 4, ...lane(running) },
    ];
    session.emit(events);
    first.detach();
    const result = { type: 'tool.result', seq: 3, turn: 1, step: 1, callId: 'same', isError: false, time: 5, content: [], text: 'done', ...lane(settled) };
    session.emit([result]);
    const replay = hub.attach(key, () => {}).events;
    assert.equal(online.filter(event => event.type === 'tool.output' && event.parentCallId === running).length, 1);
    assert.deepEqual(replay.filter(event => event.type === 'tool.output'), [events[3]]);
    assert.deepEqual(replay.filter(event => event.type === 'tool.result'), [result]);
    session.emit([{ ...result, seq: 4, time: 6, ...lane(running), parentCallId: running }]);
    assert.equal(hub.attach(key, () => {}).events.some(event => event.type === 'tool.output'), false);
  });
}
