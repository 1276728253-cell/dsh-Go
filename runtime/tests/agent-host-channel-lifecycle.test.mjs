// Attachment replacement and channel closure must not lose or retain listeners.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../agent-host/lib/agents/hub.js';
import { serve } from '../agent-host/lib/agents/routes.js';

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

function fixture(t, { Hub = AgentHub, channel = serve, maxLive = 1 } = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-channel-'));
  const sessions = [];
  const backend = {
    id: 'codex',
    async open(target) {
      const listeners = new Set();
      const generation = sessions.length + 1;
      const sessionId = target.kind === 'resume' ? target.sessionId : `s${generation}`;
      const session = {
        ref: { backendId: 'codex', sessionId },
        cwd: target.cwd,
        status: 'idle',
        capabilities: {
          models: { current: () => ({ model: `m${generation}` }), list: async () => [] },
          commands: { list: async () => [{ name: `command-${generation}` }] },
        },
        history: async () => [{ type: 'session.ready', sessionId, cwd: target.cwd, model: `m${generation}` }],
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        emit(event) { for (const listener of listeners) listener([event]); },
        async dispose() { session.status = 'disposed'; },
      };
      sessions.push(session);
      return session;
    },
  };
  const hub = new Hub({
    dataRoot,
    maxLive,
    load: async () => ({ claudeBackend: { id: 'claude' }, codexBackend: backend, ACP_PRESETS: [] }),
  });
  t.after(async () => { await hub.dispose(); rmSync(dataRoot, { recursive: true, force: true }); });
  const socket = new Socket();
  channel(socket, hub);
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

function pauseCapabilities({ hub, sessions }, phase) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  if (phase === 'during discovery') {
    sessions[0].capabilities.commands.list = () => {
      entered.resolve();
      return release.promise.then(() => [{ name: 'command-1' }]);
    };
  } else {
    // Hold the caller after the real capability read has completed. A check
    // inside that read alone cannot fence the later synchronous attachment.
    const read = hub.capabilities.bind(hub);
    let first = true;
    hub.capabilities = async key => {
      const value = await read(key);
      if (first) { first = false; entered.resolve(); await release.promise; }
      return value;
    };
  }
  return { entered: entered.promise, release: () => release.resolve() };
}

function observe(t, { hub, socket }, { watchAgent, createAgentCommands }, carrier, key) {
  let pending, stream;
  if (carrier === 'watch') {
    stream = watchAgent(hub, key);
    pending = stream.next().then(frame => frame.value);
    t.after(() => stream.return());
  } else if (carrier === 'channel') {
    pending = socket.request({ id: 1, op: 'attach', key }).then(reply => {
      if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
      return reply.result;
    });
  } else pending = createAgentCommands(hub).attach({ key });
  return { result: pending.then(view => ({ view }), error => ({ error })), stream };
}

for (const [name, path] of [['host', '../agent-host/lib/agents/'], ['bridge', '../bridge/dsh-go-bridge/lib/agents/']]) {
  const [{ AgentHub: Hub }, { serve: channel }, { watchAgent }, { createAgentCommands }] = await Promise.all(
    ['hub.js', 'routes.js', 'watch.js', 'commands.js'].map(file => import(new URL(path + file, import.meta.url))),
  );
  const implementation = { Hub, channel, watchAgent, createAgentCommands };
  for (const carrier of ['watch', 'channel', 'unary']) {
    for (const phase of ['during discovery', 'after discovery']) {
      test(`${name} ${carrier} rejects an attachment whose instance was replaced ${phase}`, async t => {
        const f = fixture(t, { ...implementation, maxLive: 2 });
        const key = await f.hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
        // Another session can keep the vendor's shared RPC alive while this
        // session closes; its pending commands query need not be cancelled.
        await f.hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/anchor' } });
        const before = f.hub.attach(key, () => {}); before.detach();
        const gate = pauseCapabilities(f, phase);
        const observation = observe(t, f, implementation, carrier, key);
        await gate.entered;
        await f.hub.close(key);
        assert.equal(await f.hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 's1', cwd: '/w' } }), key);
        const after = f.hub.attach(key, () => {}); after.detach();
        assert.notEqual(after.instanceId, before.instanceId);
        gate.release();
        const { error } = await observation.result;
        assert.equal(error?.code, 'not-live', 'a retired instance must not lend its capabilities to the replacement snapshot');
        assert.equal(f.sessions.length, 3, 'the observer does not reopen or retry the session');
      });
    }

    test(`${name} ${carrier} keeps delayed capabilities and events on the same live instance`, async t => {
      const f = fixture(t, implementation);
      const key = await f.hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
      const before = f.hub.attach(key, () => {}); before.detach();
      const gate = pauseCapabilities(f, 'during discovery');
      const observation = observe(t, f, implementation, carrier, key);
      await gate.entered;
      f.sessions[0].emit({ type: 'notice', text: 'during capabilities' });
      gate.release();
      const { view, error } = await observation.result;
      assert.equal(error, undefined);
      assert.equal(view.instanceId, before.instanceId);
      assert.deepEqual(view.events.map(event => event.type), ['session.ready', 'notice']);
      assert.deepEqual(view.capabilities.commands, [{ name: 'command-1' }]);
      if (carrier !== 'unary') {
        f.sessions[0].emit({ type: 'notice', text: 'after attachment' });
        const delta = carrier === 'watch' ? (await observation.stream.next()).value : f.socket.sent.find(frame => frame.op === 'events');
        assert.equal(delta.instanceId, before.instanceId);
        assert.equal(delta.events[0].text, 'after attachment');
      }
      assert.equal(f.sessions.length, 1);
      assert.equal(f.sessions[0].status, 'idle');
    });
  }

  test(`${name} standalone capability commands remain reads of the queried instance`, async t => {
    const f = fixture(t, implementation);
    const key = await f.hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
    const gate = pauseCapabilities(f, 'during discovery');
    const reading = createAgentCommands(f.hub).capabilities({ key });
    await gate.entered;
    await f.hub.close(key);
    await f.hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 's1', cwd: '/w' } });
    gate.release();
    const capabilities = await reading;
    assert.equal(capabilities.models.current, 'm1');
    assert.deepEqual(capabilities.commands, [{ name: 'command-1' }]);
  });

  test(`${name} a prepared attachment checks its instance when the caller finally attaches`, async t => {
    const f = fixture(t, implementation);
    const key = await f.hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/w' } });
    const attach = await f.hub.prepareAttachment(key);
    await f.hub.close(key);
    assert.equal(await f.hub.start({ backendId: 'codex', target: { kind: 'resume', sessionId: 's1', cwd: '/w' } }), key);
    assert.throws(() => attach(() => {}), { code: 'not-live' });
    await f.hub.start({ backendId: 'codex', target: { kind: 'create', cwd: '/other' } });
    assert.equal(f.sessions[1].status, 'disposed', 'a rejected attachment leaves no listener on the replacement');
  });
}
