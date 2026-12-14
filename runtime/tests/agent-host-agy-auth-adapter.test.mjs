// Host auth borrows the public vendor lifetime. No real agy or account is used.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { AgentHub } from '../agent-host/lib/agents/hub.js';
import { createAgentCommands, runAgentCommand } from '../agent-host/lib/agents/commands.js';
import { AgentHub as BridgeHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { createAgentCommands as bridgeCommands, runAgentCommand as bridgeRun } from '../bridge/dsh-go-bridge/lib/agents/commands.js';

const implementations = [
  ['host', AgentHub, createAgentCommands, runAgentCommand, await import('../agent-host/lib/vendor/agent-backends/agent-backends.mjs')],
  ['bridge', BridgeHub, bridgeCommands, bridgeRun, await import('../bridge/dsh-go-bridge/lib/vendor/agent-backends/agent-backends.mjs')],
];
const METHODS = [
  { id: 'oauth-personal', name: 'Google source', label: 'Google', requiresKey: false, providesLink: false },
  { id: 'gemini-api-key', name: 'Gemini source', label: 'Gemini Key', requiresKey: true, providesLink: false },
  { id: 'agent-platform', name: 'ADC source', label: 'Agent platform', requiresKey: false, providesLink: false },
];
const LINK = 'https://example.invalid/only-a-fixture';
const pending = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function until(read, predicate) {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(10);
  }
  assert.fail('the controlled authentication lifetime did not reach its barrier');
}

function fixture(t, implementation, options = {}) {
  const [, Hub, commandsOf, runCommand, vendor] = implementation;
  const root = mkdtempSync(join(tmpdir(), 'agy-auth-adapter-'));
  const saved = Object.fromEntries(['HOME', 'USERPROFILE', 'DSH_HOME', 'GEMINI_API_KEY'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: root, USERPROFILE: root, DSH_HOME: join(root, 'dsh'), GEMINI_API_KEY: 'synthetic-parent-key' });
  const dataRoot = join(root, 'agents');
  const calls = [], opens = [], handles = [];
  const loaded = pending(), loadRelease = pending();
  const entered = pending(), secondEntered = pending();
  if (!options.holdLoad) loadRelease.resolve();
  const spec = { key: 'agy', label: 'Fixture agy', command: 'not-a-real-command', args: ['auth-fixture'] };
  const module = {
    ...vendor, ACP_PRESETS: [spec],
    async openAgyAuthentication(received, host, signal) {
      const index = opens.length;
      const opened = { spec: received, host, signal, released: pending(), aborted: pending() };
      opens.push(opened); calls.push([index, 'open']);
      const closeRelease = pending(), closing = pending(), started = pending(), result = pending();
      if (!options.holdClose) closeRelease.resolve();
      if (!options.holdOpen) opened.released.resolve();
      const listeners = new Set();
      let disposal;
      const emit = events => { for (const listener of listeners) listener(events); };
      const auth = {
        async status() { calls.push([index, 'status']); return { lines: ['Already authenticated — display text, not machine state'] }; },
        ...(options.noLogout ? {} : { async logout() {
          calls.push([index, 'logout']);
          if (options.logoutError) throw new Error('fixture logout failed');
        } }),
      };
      const handle = {
        methods: options.methods ?? METHODS,
        capabilities: options.noAuth ? {} : { auth, questions: { cancel: requestId => calls.push([index, 'cancel-question', requestId]) } },
        subscribe(listener) { calls.push([index, 'subscribe']); listeners.add(listener); return () => listeners.delete(listener); },
        login(methodId) {
          calls.push([index, 'login', methodId]);
          assert.ok(listeners.size, 'subscribe must precede even a synchronous login question');
          started.resolve(); options.onLogin?.(emit);
          return result.promise;
        },
        dispose() {
          if (!disposal) {
            calls.push([index, 'dispose']); closing.resolve(); result.resolve(false);
            disposal = closeRelease.promise.then(() => { if (options.closeError) throw new Error('fixture close failed'); });
          }
          return disposal;
        },
      };
      handles.push({ handle, emit, result, started, closing, closeRelease });
      (handles.length === 1 ? entered : secondEntered).resolve();
      signal.addEventListener('abort', () => { opened.aborted.resolve(); }, { once: true });
      await opened.released.promise;
      if (signal.aborted && !options.lateHandle) { await handle.dispose(); throw new Error('fixture initialize cancelled after close'); }
      return handle;
    },
  };
  const hub = new Hub({ dataRoot, load: async () => { loaded.resolve(); await loadRelease.promise; return options.realModule?.(module, spec) ?? module; } });
  const commands = commandsOf(hub);
  const run = message => runCommand(commands, { op: 'auth', backend: 'acp:agy', action: 'status', ...message });
  t.after(async () => {
    loadRelease.resolve();
    for (const open of opens) open.released.resolve();
    for (const handle of handles) { handle.result.resolve(false); handle.closeRelease.resolve(); }
    try { await hub.dispose(); }
    catch (error) {
      if (!options.closeError) throw error;
      assert.equal(error.code, 'auth-command-failed');
      assert.equal(error.message, 'fixture close failed');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, dataRoot, hub, run, calls, opens, handles, loaded, loadRelease, entered, secondEntered, vendor, spec };
}
const job = async (f, extra = {}) => {
  const answer = await f.run({ action: 'login', ...extra });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.result.state, 'starting');
  assert.ok(answer.result.loginId);
  return answer.result;
};
const view = async (f, loginId) => (await f.run({ loginId })).result;

for (const implementation of implementations) {
  const [name] = implementation;
  test(`${name}: status borrows the exported handle and waits for its close`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { holdClose: true });
    let settled = false;
    const answer = f.run({}).finally(() => { settled = true; });
    await Promise.race([f.entered.promise, answer.then(() => assert.equal(f.opens.length, 1))]);
    assert.equal(f.opens.length, 1);
    await f.handles[0].closing.promise;
    assert.equal(settled, false);
    assert.equal(f.opens[0].spec.command, f.spec.command);
    assert.deepEqual(f.opens[0].spec.args, f.spec.args);
    assert.equal(f.opens[0].host.dataDir, undefined);
    assert.equal(f.opens[0].host.tokenStore, undefined);
    assert.equal(typeof f.opens[0].host.cwd, 'string');
    assert.ok(f.opens[0].signal instanceof AbortSignal);
    f.handles[0].closeRelease.resolve();
    const result = (await answer).result;
    assert.equal(result.auth, 'unknown');
    assert.equal(result.login, true);
    assert.deepEqual(result.methods, [
      { id: 'oauth-personal', label: 'Google', kind: 'oauth' },
      { id: 'gemini-api-key', label: 'Gemini Key', kind: 'api-key' },
      { id: 'agent-platform', label: 'Agent platform', kind: 'terminal' },
    ]);
    assert.deepEqual(f.calls.filter(row => ['status', 'login', 'logout'].includes(row[1])), [[0, 'status']]);
  });

  test(`${name}: absent auth capabilities stay unknown and dispose the handle`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { noAuth: true, methods: [] });
    const result = (await f.run({})).result;
    assert.deepEqual([result.auth, result.login, result.methods], ['unknown', false, []]);
    assert.deepEqual(f.calls, [[0, 'open'], [0, 'dispose']]);
  });
  test(`${name}: OAuth subscribes before a synchronous link and awaits close`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { holdClose: true, onLogin: emit => emit([
      { type: 'question.request', request: { requestId: 'auth-1', questions: [{ question: 'Continue', purpose: 'auth', link: LINK, options: [] }] } },
    ]) });
    const started = await job(f);
    await f.entered.promise;
    await f.handles[0].started.promise;
    const waiting = await view(f);
    assert.deepEqual([waiting.loginId, waiting.state, waiting.url, waiting.code], [started.loginId, 'waiting', LINK, undefined]);
    assert.deepEqual(waiting.methods.map(method => method.id), METHODS.map(method => method.id));
    assert.equal((await f.run({ action: 'login' })).error.code, 'auth-busy');
    f.handles[0].emit([{ type: 'question.settled', requestId: 'auth-1' }]);
    assert.deepEqual([(await view(f)).state, (await view(f)).url], ['starting', undefined]);
    f.handles[0].result.resolve(true);
    await f.handles[0].closing.promise;
    assert.equal((await view(f, started.loginId)).state, 'starting');
    f.handles[0].closeRelease.resolve();
    const done = await until(() => view(f, started.loginId), result => result.state === 'completed');
    assert.equal(done.url, undefined);
    assert.deepEqual(f.calls.filter(row => row[1] === 'login'), [[0, 'login', 'oauth-personal']]);
  });

  test(`${name}: a waiting question without a link never fabricates a challenge`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { onLogin: emit => emit([
      { type: 'question.request', request: { requestId: 'auth-1', questions: [{ question: 'Browser on host', purpose: 'auth', options: [] }] } },
    ]) });
    const started = await job(f, { methodId: 'oauth-personal' });
    await f.entered.promise;
    await f.handles[0].started.promise;
    const current = await view(f);
    assert.deepEqual([current.loginId, current.state, current.url, current.code], [started.loginId, 'starting', undefined, undefined]);
    f.handles[0].result.resolve(false);
    assert.equal((await until(() => view(f, started.loginId), value => value.state !== 'starting')).state, 'cancelled');
  });
  test(`${name}: Key and terminal choices never reach vendor login or forced logout`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation);
    for (const methodId of ['gemini-api-key', 'agent-platform', 'not-advertised']) {
      const response = await f.run({ action: 'login', methodId, force: true });
      const code = response.ok
        ? (await until(() => view(f, response.result.loginId), value => value.state === 'failed')).error
        : response.error.code;
      assert.equal(code, 'auth-method-unsupported');
    }
    assert.deepEqual(f.calls.filter(row => ['login', 'logout'].includes(row[1])), []);
  });

  test(`${name}: malformed method ids are rejected at the command boundary`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation);
    for (const methodId of ['', 7, 'x'.repeat(129)]) {
      assert.equal((await f.run({ action: 'login', methodId })).error.code, 'bad-request');
    }
    assert.equal(f.opens.length, 0);
  });

  for (const force of [undefined, true]) {
    test(`${name}: ${force ? 'forced' : 'ordinary'} OAuth uses only its declared logout policy`, { timeout: 5000 }, async t => {
      const f = fixture(t, implementation);
      const started = await job(f, { force });
      await f.entered.promise;
      await f.handles[0].started.promise;
      assert.deepEqual(f.calls.filter(row => ['login', 'logout'].includes(row[1])),
        force ? [[0, 'logout'], [0, 'login', 'oauth-personal']] : [[0, 'login', 'oauth-personal']]);
      assert.ok(f.calls.findIndex(row => row[1] === 'subscribe') < f.calls.findIndex(row => row[1] === (force ? 'logout' : 'login')));
      f.handles[0].result.resolve(true);
      await until(() => view(f, started.loginId), value => value.state === 'completed');
    });
  }

  for (const [reason, options, error] of [
    ['absent', { noLogout: true }, 'auth-logout-unsupported'],
    ['failed', { logoutError: true }, 'auth-command-failed'],
    ['unadvertised OAuth', { methods: METHODS.slice(1) }, 'auth-method-unsupported'],
  ]) {
    test(`${name}: ${reason} logout prerequisite prevents authentication`, { timeout: 5000 }, async t => {
      const f = fixture(t, implementation, options);
      const started = await job(f, { force: true });
      const done = await until(() => view(f, started.loginId), value => value.state === 'failed');
      assert.equal(done.error, error);
      assert.equal(f.calls.some(row => row[1] === 'login'), false);
      if (reason !== 'failed') assert.equal(f.calls.some(row => row[1] === 'logout'), false);
      assert.equal(f.calls.filter(row => row[1] === 'dispose').length, 1);
    });
  }
  test(`${name}: cancellation during initialization waits for that open to close`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { holdOpen: true, holdClose: true });
    const started = await job(f);
    await f.entered.promise;
    assert.equal(f.opens.length, 1);
    assert.deepEqual((await view(f)).methods, []);
    let settled = false;
    const cancelled = f.run({ action: 'cancel', loginId: started.loginId }).finally(() => { settled = true; });
    await turn();
    assert.equal(f.opens[0].signal.aborted, true);
    assert.equal(settled, false);
    f.opens[0].released.resolve();
    await f.handles[0].closing.promise;
    assert.equal(settled, false);
    f.handles[0].closeRelease.resolve();
    assert.equal((await cancelled).result.state, 'cancelled');
    assert.equal(f.calls.some(row => row[1] === 'login'), false);
  });

  test(`${name}: cancellation disposes a late initialized handle before answering`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { holdOpen: true, holdClose: true, lateHandle: true });
    const started = await job(f);
    await f.entered.promise;
    assert.equal(f.opens.length, 1);
    assert.deepEqual((await view(f)).methods, []);
    let settled = false;
    const cancelled = f.run({ action: 'cancel', loginId: started.loginId }).finally(() => { settled = true; });
    await turn();
    assert.equal(f.opens[0].signal.aborted, true);
    assert.equal(settled, false);
    f.opens[0].released.resolve();
    await f.handles[0].closing.promise;
    assert.equal(settled, false);
    f.handles[0].closeRelease.resolve();
    assert.equal((await cancelled).result.state, 'cancelled');
    assert.equal(f.calls.some(row => row[1] === 'login'), false);
  });

  test(`${name}: cancellation after open disposes the handle and waits for close`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { holdClose: true });
    const started = await job(f);
    await f.entered.promise;
    await f.handles[0].started.promise;
    let settled = false;
    const cancelled = f.run({ action: 'cancel', loginId: started.loginId }).finally(() => { settled = true; });
    await f.handles[0].closing.promise;
    assert.equal(settled, false);
    f.handles[0].closeRelease.resolve();
    assert.equal((await cancelled).result.state, 'cancelled');
  });

  test(`${name}: cancel answers before vendor load releases and cannot open late`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { holdLoad: true });
    const started = await job(f);
    await f.loaded.promise;
    assert.deepEqual((await view(f)).methods, []);
    let answer;
    const cancelled = f.run({ action: 'cancel', loginId: started.loginId }).then(value => { answer = value; });
    await turn();
    assert.equal(answer?.result?.state, 'cancelled');
    assert.equal(f.opens.length, 0);
    f.loadRelease.resolve();
    await f.hub.apiKeys('acp:agy');
    await cancelled; await turn();
    assert.equal(f.opens.length, 0);
  });
  test(`${name}: Hub disposal waits for both independent status lifetimes`, { timeout: 5000 }, async t => {
    const f = fixture(t, implementation, { holdOpen: true, holdClose: true });
    let queriesDone = 0, closed = false;
    const queries = [f.run({}), f.run({})].map(query => query.finally(() => { queriesDone++; }));
    await Promise.race([f.secondEntered.promise, Promise.all(queries).then(() => assert.equal(f.opens.length, 2))]);
    assert.equal(f.opens.length, 2);
    const disposal = f.hub.dispose().then(() => { closed = true; });
    await turn();
    assert.ok(f.opens.every(open => open.signal.aborted));
    assert.equal(closed, false);
    for (const open of f.opens) open.released.resolve();
    await Promise.all(f.handles.map(handle => handle.closing.promise));
    f.handles[0].closeRelease.resolve();
    await turn();
    assert.equal(closed, false);
    f.handles[1].closeRelease.resolve();
    await disposal; await Promise.all(queries);
    assert.equal(queriesDone, 2);
    assert.equal((await f.run({})).error.code, 'disposed');
    assert.equal(f.opens.length, 2);
  });

  test(`${name}: the host login budget closes the handle before timed-out`, { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = fixture(t, implementation, { holdClose: true });
    const started = await job(f);
    await f.entered.promise;
    await f.handles[0].started.promise;
    t.mock.timers.tick(15 * 60_000);
    await f.handles[0].closing.promise;
    assert.notEqual((await view(f, started.loginId)).state, 'timed-out');
    f.handles[0].closeRelease.resolve();
    await turn();
    assert.equal((await view(f, started.loginId)).state, 'timed-out');
  });

  for (const closeError of [false, true]) {
    test(`${name}: ${closeError ? 'close rejection' : 'login rejection'} cannot become completed`, { timeout: 5000 }, async t => {
      const f = fixture(t, implementation, { closeError, holdClose: true });
      const started = await job(f);
      await f.entered.promise;
      await f.handles[0].started.promise;
      if (closeError) f.handles[0].result.resolve(true);
      else f.handles[0].result.reject(new Error('fixture login failed'));
      await f.handles[0].closing.promise;
      assert.equal((await view(f, started.loginId)).state, 'starting');
      f.handles[0].closeRelease.resolve();
      const failed = await until(() => view(f, started.loginId), value => value.state === 'failed');
      assert.equal(failed.error, 'auth-command-failed');
      assert.ok(failed.tail.some(line => line.includes(closeError ? 'close failed' : 'login failed')));
      if (closeError) await assert.rejects(f.hub.dispose(), { code: 'auth-command-failed', message: 'fixture close failed' });
    });
  }
  test(`${name}: the real export keeps OAuth preferences and TUI keys out of S22`, { timeout: 15_000 }, async t => {
    const vendor = implementation[4], authHosts = [], sessionHosts = [];
    let records;
    const f = fixture(t, implementation, { realModule: (module, spec) => ({
      ...module,
      ACP_PRESETS: [{ ...spec, command: process.execPath,
        args: [fileURLToPath(new URL('./fixtures/agent-host-agy-adapter.cjs', import.meta.url)), records] }],
      openAgyAuthentication: (preset, host, signal) => {
        authHosts.push(host);
        return vendor.openAgyAuthentication(preset, host, signal);
      },
      createAcpBackend: preset => {
        const backend = vendor.createAcpBackend(preset), open = backend.open;
        backend.open = (target, host) => { sessionHosts.push(host); return open(target, host); };
        return backend;
      },
    }) });
    records = join(f.root, 'records'); mkdirSync(records);
    const key = 'synthetic-managed-gemini-aaaa';
    assert.equal((await f.run({ op: 'api-key-save', name: 'Gemini A', key })).ok, true);
    const directory = join(f.dataRoot, 'backends', 'acp-agy');
    const metadataFile = join(directory, 'api-keys.json');
    const before = readFileSync(metadataFile, 'utf8');
    const tokens = vendor.fileChannelTokens();
    const ref = vendor.channelTokenRef('dsh-go-acp-agy-gemini-a');
    tokens.write('CHANNEL_AGY_GEMINI_API_KEY_TOKEN', 'synthetic-existing-tui-key');
    tokens.erase(ref);
    assert.equal((await f.run({})).result.method, 'acp');
    tokens.write(ref, key);
    const started = await job(f, { force: true });
    const completed = await until(() => view(f, started.loginId), value => !['starting', 'waiting'].includes(value.state));
    assert.equal(completed.state, 'completed');
    assert.equal(readFileSync(metadataFile, 'utf8'), before);
    assert.equal(tokens.read(ref), key);
    assert.equal(tokens.read('CHANNEL_AGY_GEMINI_API_KEY_TOKEN'), 'synthetic-existing-tui-key');
    assert.equal(existsSync(join(directory, 'agy-auth.json')), false);
    await f.hub.start({ backendId: 'acp:agy', target: { kind: 'create', cwd: f.root } });
    assert.ok(authHosts.length >= 2);
    for (const host of authHosts) {
      assert.equal(host.dataDir, undefined);
      assert.equal(host.tokenStore, undefined);
      assert.ok(sessionHosts.every(sessionHost => sessionHost !== host));
    }
    assert.equal(sessionHosts[0].dataDir, directory);
    const snapshots = () => readdirSync(records).filter(file => file.endsWith('.json')).map(file => JSON.parse(readFileSync(join(records, file), 'utf8')));
    assert.equal(snapshots().find(row => row.calls.includes('session/new')).keyHash, createHash('sha256').update(key).digest('hex'));
    await f.hub.dispose();
    for (const row of snapshots()) {
      assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0);
      assert.throws(() => process.kill(row.pid, 0), { code: 'ESRCH' });
    }
  });
}
