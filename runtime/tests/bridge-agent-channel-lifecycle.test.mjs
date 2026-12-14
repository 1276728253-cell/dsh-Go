// Attachment replacement and channel closure must not lose or retain listeners.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { serve } from '../bridge/dsh-go-bridge/lib/agents/routes.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

class Socket extends EventEmitter {
  sent = [];
  pending = new Map();
  send(text) {
    const message = JSON.parse(text);
    this.sent.push(message);
    this.pending.get(message.id)?.(message);
    this.pending.delete(message.id);
  }
  request(message) {
    const reply = new Promise(resolve => this.pending.set(message.id, resolve));
    this.emit('message', JSON.stringify(message));
    return reply;
  }
  close() { this.emit('close'); }
}

function fixture(t) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-channel-'));
  const sessions = [];
  const backend = {
    id: 'codex',
    async open(target) {
      const listeners = new Set();
      const session = {
        ref: { backendId: 'codex', sessionId: `s${sessions.length + 1}` },
        cwd: target.cwd,
        status: 'idle',
        capabilities: { models: { current: () => ({ model: 'm1' }), list: async () => [] } },
        history: async () => [],
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        emit(event) { for (const listener of listeners) listener([event]); },
        async dispose() { session.status = 'disposed'; },
      };
      sessions.push(session);
      return session;
    },
  };
  const hub = new AgentHub({
    dataRoot,
    maxLive: 1,
    load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: backend, ACP_PRESETS: [] }),
  });
  t.after(async () => { await hub.dispose(); rmSync(dataRoot, { recursive: true, force: true }); });
  const socket = new Socket();
  serve(socket, hub);
  return { hub, socket, sessions };
}

test('repeated attach and live resume keep exactly one event subscription', async t => {
  const { socket, sessions } = fixture(t);
  const opened = await socket.request({ id: 1, op: 'open', backend: 'codex', target: { kind: 'create', cwd: '/w' } });
  const { key, sessionId } = opened.result;
  await socket.request({ id: 2, op: 'attach', key });
  sessions[0].emit({ type: 'turn.start', turn: 1 });
  await socket.request({ id: 3, op: 'open', backend: 'codex', target: { kind: 'resume', sessionId } });
  sessions[0].emit({ type: 'turn.end', turn: 1 });
  assert.deepEqual(socket.sent.filter(m => m.op === 'events').flatMap(m => m.events).map(e => e.type), ['turn.start', 'turn.end']);
  assert.equal(sessions.length, 1);
});

test('closing while capabilities are pending leaves the live session detached', async t => {
  const { hub, socket, sessions } = fixture(t);
  const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  sessions[0].capabilities.models.list = () => { entered.resolve(); return release.promise; };
  socket.emit('message', JSON.stringify({ id: 1, op: 'attach', key }));
  await entered.promise;
  socket.close();
  const before = socket.sent.length;
  release.resolve([]);
  await tick();
  sessions[0].emit({ type: 'turn.start', turn: 1 });
  assert.equal(socket.sent.length, before, 'neither a late reply nor an event reaches the closed channel');
  await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/other' } });
  assert.equal(sessions[0].status, 'disposed', 'the idle session has no leaked attachment preventing eviction');
});

test('detach cancels an attachment still waiting for capabilities', async t => {
  const { hub, socket, sessions } = fixture(t);
  const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  sessions[0].capabilities.models.list = () => { entered.resolve(); return release.promise; };
  const pending = socket.request({ id: 1, op: 'attach', key });
  await entered.promise;
  assert.equal((await socket.request({ id: 2, op: 'detach', key })).ok, true);
  release.resolve([]);
  assert.equal((await pending).error?.code, 'attachment-cancelled');
  sessions[0].emit({ type: 'turn.start', turn: 1 });
  assert.equal(socket.sent.filter(m => m.op === 'events').length, 0);
});

test('a newer attach supersedes a pending attach without losing its listener', async t => {
  const { hub, socket, sessions } = fixture(t);
  const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  sessions[0].capabilities.models.list = () => { entered.resolve(); return release.promise; };
  const older = socket.request({ id: 1, op: 'attach', key });
  await entered.promise;
  sessions[0].capabilities.models.list = async () => [];
  assert.equal((await socket.request({ id: 2, op: 'attach', key })).ok, true);
  release.resolve([]);
  assert.equal((await older).error?.code, 'attachment-cancelled');
  sessions[0].emit({ type: 'turn.start', turn: 1 });
  assert.equal(socket.sent.filter(m => m.op === 'events').length, 1);
});
