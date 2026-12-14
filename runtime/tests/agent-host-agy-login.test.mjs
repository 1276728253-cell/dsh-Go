// A local ACP peer exercises both host auth entry points; no agent or account is used.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentHub as HostHub } from '../agent-host/lib/agents/hub.js';
import { createAgentCommands as hostCommands } from '../agent-host/lib/agents/commands.js';
import { AgentHub as BridgeHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { createAgentCommands as bridgeCommands } from '../bridge/dsh-go-bridge/lib/agents/commands.js';

const options = { skip: process.platform === 'win32' && 'POSIX fake executable; Windows launcher is not measured', timeout: 15_000 };
const source = readFileSync(new URL('./fixtures/agent-host-agy.cjs', import.meta.url), 'utf8');
const terminal = state => ['completed', 'cancelled', 'failed', 'timed-out'].includes(state);

function fixture(t, Hub, commands, config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agy-login-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(join(root, 'home'));
  mkdirSync(join(root, 'dsh'));
  writeFileSync(join(root, 'config.json'), JSON.stringify(config));
  writeFileSync(join(bin, 'agy'), `#!${process.execPath}\n${source}`, { mode: 0o755 });
  const saved = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'DSH_HOME', 'FAKE_AGY_ROOT', 'GEMINI_API_KEY'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { PATH: bin, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), DSH_HOME: join(root, 'dsh'), FAKE_AGY_ROOT: root });
  delete process.env.GEMINI_API_KEY;
  const hub = new Hub({ dataRoot: join(root, 'host') });
  const command = commands(hub).auth;
  const pending = [];
  const track = promise => { pending.push(promise); promise.catch(() => {}); return promise; };
  const auth = message => track(command({ backend: 'acp:agy', ...message }));
  const calls = () => existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  const release = name => writeFileSync(join(root, name), '');
  t.after(async () => {
    // Hygiene only: close assertions run before this fallback stops our own peers.
    for (const row of calls().filter(row => row.event === 'spawn')) {
      try { process.kill(row.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await Promise.allSettled([...pending, hub.dispose()]);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, hub, auth, calls, release, track,
    configure: next => writeFileSync(join(root, 'config.json'), JSON.stringify(next)),
    methods: () => calls().filter(row => row.method).map(row => row.method),
    marked: (name, pid) => existsSync(join(root, `${name}-${pid}`)),
  };
}

async function reached(read, pending) {
  let settled = false;
  pending?.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 500; i++) {
    const value = await read();
    if (value) return value;
    assert.equal(settled, false, 'operation settled before its fake child reached the barrier');
    await delay(10);
  }
  assert.fail('the fake ACP peer did not reach its barrier');
}

async function settledJob(f, started) {
  if (terminal(started.state)) return started;
  return reached(async () => {
    const view = await f.auth({ action: 'status', loginId: started.loginId });
    return terminal(view.state) && view;
  });
}

async function exited(rows) {
  for (const { pid } of rows.filter(row => row.event === 'spawn')) {
    // A closed pipe is not the OS process-exit observation; wait for this owned PID.
    await reached(() => {
      try { process.kill(pid, 0); return false; }
      catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    });
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
}

async function changedUntil(root, read) {
  const changes = watch(root);
  const signal = AbortSignal.timeout(5000);
  try {
    for (;;) {
      const value = read();
      if (value) return value;
      await once(changes, 'change', { signal });
    }
  } finally { changes.close(); }
}

for (const [name, Hub, commands] of [['host', HostHub, hostCommands], ['bridge', BridgeHub, bridgeCommands]]) {
  test(`${name}: agy status discovers methods without authenticating when status is not declared`, options, async t => {
    const f = fixture(t, Hub, commands);
    const view = await f.auth({ action: 'status' });
    assert.equal(view.method, 'acp');
    assert.equal(view.auth, 'unknown');
    assert.deepEqual(view.authMethods.map(method => method.id), ['oauth-personal', 'gemini-api-key', 'agent-platform']);
    assert.deepEqual(f.methods(), ['initialize']);
    assert.deepEqual(f.calls().find(row => row.event === 'spawn').argv, ['acp']);
    assert.equal(f.calls().find(row => row.method === 'initialize').params.protocolVersion, 1);
    await exited(f.calls());
  });

  test(`${name}: agy status uses only the declared read-only capability`, options, async t => {
    const f = fixture(t, Hub, commands);
    for (const [state, expected] of [['authenticated', 'ok'], ['not_required', 'ok'], ['unauthenticated', 'missing'], ['unknown', 'unknown'], ['future-state', 'unknown']]) {
      f.configure({ status: true, state });
      const view = await f.auth({ action: 'status' });
      assert.equal(view.method, 'acp');
      assert.equal(view.auth, expected);
    }
    assert.deepEqual(f.methods(), Array.from({ length: 5 }, () => ['initialize', 'auth/status']).flat());
    await exited(f.calls());
  });

  test(`${name}: agy login recovers its default method and waits for close after authentication`, options, async t => {
    const f = fixture(t, Hub, commands, { holdAuth: true, holdClose: true });
    const started = await f.auth({ action: 'login' });
    const request = await reached(() => f.calls().find(row => row.method === 'authenticate'));
    assert.equal(request.params.methodId, 'oauth-personal');
    const recovered = await f.auth({ action: 'status' });
    assert.equal(recovered.loginId, started.loginId);
    assert.equal(recovered.methodId, 'oauth-personal');
    assert.equal(recovered.state, 'starting');
    assert.equal(recovered.url, undefined);
    assert.equal(recovered.code, undefined);
    assert.deepEqual(f.methods(), ['initialize', 'authenticate']);
    f.release('finish');
    await reached(() => f.marked('stopping', request.pid));
    assert.equal((await f.auth({ action: 'status', loginId: started.loginId })).state, 'starting');
    f.release('release-close');
    assert.equal((await settledJob(f, started)).state, 'completed');
    await exited(f.calls());
  });

  test(`${name}: agy accepts an advertised explicit method through commands and Hub`, options, async t => {
    const f = fixture(t, Hub, commands);
    const started = await f.auth({ action: 'login', methodId: 'gemini-api-key' });
    assert.equal((await settledJob(f, started)).state, 'completed');
    assert.equal(f.calls().find(row => row.method === 'authenticate').params.methodId, 'gemini-api-key');
    await exited(f.calls());
  });

  test(`${name}: only explicit force true performs declared logout before agy authentication`, options, async t => {
    const f = fixture(t, Hub, commands);
    for (const force of [false, 'true', true]) {
      const before = f.methods().length;
      const started = await f.auth({ action: 'login', force });
      assert.equal((await settledJob(f, started)).state, 'completed');
      assert.deepEqual(f.methods().slice(before), force === true ? ['initialize', 'logout', 'authenticate'] : ['initialize', 'authenticate']);
    }
    await exited(f.calls());
  });

  test(`${name}: agy rejects unadvertised and terminal methods before forced logout`, options, async t => {
    const f = fixture(t, Hub, commands);
    for (const [method, methodId] of [[undefined, undefined], [undefined, 'chosen'], [{ id: 'chosen', name: 'Terminal', type: 'terminal' }, 'chosen'], [{ id: 'chosen', name: 'Legacy terminal', _meta: { 'terminal-auth': {} } }, 'chosen']]) {
      f.configure({ methods: method ? [method] : [{ id: 'other', name: 'Other' }] });
      const before = f.methods().length;
      const started = await f.auth({ action: 'login', methodId, force: true });
      const view = await settledJob(f, started);
      assert.equal(view.state, 'failed');
      assert.equal(view.error, 'auth-method-unsupported');
      assert.deepEqual(f.methods().slice(before), ['initialize']);
    }
    await exited(f.calls());
  });

  test(`${name}: agy never authenticates after missing or failed forced logout`, options, async t => {
    const f = fixture(t, Hub, commands);
    for (const config of [{ logout: false }, { failLogout: true }]) {
      f.configure(config);
      const before = f.methods().length;
      const started = await f.auth({ action: 'login', force: true });
      const view = await settledJob(f, started);
      assert.equal(view.state, 'failed');
      assert.equal(view.error, config.logout === false ? 'auth-logout-unsupported' : 'auth-command-failed');
      assert.deepEqual(f.methods().slice(before), config.logout === false ? ['initialize'] : ['initialize', 'logout']);
    }
    await exited(f.calls());
  });

  test(`${name}: agy rejects malformed explicit method ids before starting a process`, options, async t => {
    const f = fixture(t, Hub, commands);
    for (const methodId of ['', 3]) await assert.rejects(f.auth({ action: 'login', methodId }), { code: 'bad-request' });
    assert.deepEqual(f.calls(), []);
  });

  for (const phase of ['initialize', 'authenticate']) {
    test(`${name}: agy cancellation recovers the ${phase} job and waits for its child close`, options, async t => {
      const f = fixture(t, Hub, commands, { holdInitialize: phase === 'initialize', holdAuth: phase === 'authenticate', holdClose: true });
      const started = await f.auth({ action: 'login' });
      const request = await reached(() => f.calls().find(row => row.method === phase));
      const recovered = await f.auth({ action: 'status' });
      assert.equal(recovered.loginId, started.loginId);
      assert.equal(recovered.state, 'starting');
      await assert.rejects(f.auth({ action: 'login' }), { code: 'auth-busy' });
      let cancelled = false;
      const cancelling = f.auth({ action: 'cancel', loginId: recovered.loginId }).then(view => { cancelled = true; return view; });
      await reached(() => f.marked('stopping', request.pid), cancelling);
      assert.equal(cancelled, false);
      f.release('release-close');
      assert.equal((await cancelling).state, 'cancelled');
      await exited(f.calls());
      f.release(phase === 'initialize' ? 'release-initialize' : 'finish');
      assert.equal((await f.auth({ action: 'status', loginId: recovered.loginId })).state, 'cancelled');
      assert.deepEqual(f.methods(), phase === 'initialize' ? ['initialize'] : ['initialize', 'authenticate']);
    });
  }

  test(`${name}: agy dispose waits for two independent status processes and prevents new checks`, options, async t => {
    const f = fixture(t, Hub, commands, { status: true, holdStatus: true, holdClose: true });
    const checking = Promise.allSettled([f.auth({ action: 'status' }), f.auth({ action: 'status' })]);
    const requests = await reached(() => {
      const rows = f.calls().filter(row => row.method === 'auth/status');
      return rows.length === 2 && rows;
    }, checking);
    let disposed = false;
    const closing = f.track(f.hub.dispose().then(() => { disposed = true; }));
    await reached(() => requests.every(row => f.marked('stopping', row.pid)), closing);
    assert.equal(disposed, false);
    f.release('release-close');
    await closing;
    await checking;
    await exited(f.calls());
    await assert.rejects(f.auth({ action: 'status' }), { code: 'disposed' });
    assert.equal(f.calls().filter(row => row.event === 'spawn').length, 2);
    assert.equal(f.methods().includes('authenticate'), false);
  });

  test(`${name}: agy rejects client tool requests without running a tool`, options, async t => {
    const f = fixture(t, Hub, commands, { clientRequest: true });
    const started = await f.auth({ action: 'login' });
    assert.equal((await settledJob(f, started)).state, 'completed');
    const response = f.calls().find(row => row.response?.id === 'client-request').response;
    assert.equal(response.error.code, -32601);
    assert.deepEqual(f.methods(), ['initialize', 'authenticate']);
    await exited(f.calls());
  });

  test(`${name}: agy exit zero without an authenticate response is a failed login`, options, async t => {
    const f = fixture(t, Hub, commands, { exitAt: 'authenticate' });
    const started = await f.auth({ action: 'login' });
    const view = await settledJob(f, started);
    assert.equal(view.state, 'failed');
    assert.equal(view.error, 'auth-command-failed');
    await exited(f.calls());
  });

  test(`${name}: agy authentication timeout closes its owned child before settling`, options, async t => {
    const f = fixture(t, Hub, commands, { holdAuth: true, holdClose: true });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let started;
    try {
      started = await f.auth({ action: 'login' });
      const request = await changedUntil(f.root, () => f.calls().find(row => row.method === 'authenticate'));
      t.mock.timers.tick(15 * 60_000);
      await changedUntil(f.root, () => f.marked('stopping', request.pid));
      assert.equal((await f.auth({ action: 'status', loginId: started.loginId })).state, 'starting');
    } finally { t.mock.timers.reset(); }
    f.release('release-close');
    assert.equal((await settledJob(f, started)).state, 'timed-out');
    await exited(f.calls());
  });
}
