// Host login with isolated fake CLIs only: no network, model request or real credential.
// The Codex prompt fixture follows rust-v0.177.4 login/src/device_code_auth.rs.
//   node --test runtime/tests/bridge-agent-login.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { createAgentCommands } from '../bridge/dsh-go-bridge/lib/agents/commands.js';

const delay = setTimeout;
const waitFor = async predicate => {
  const until = process.hrtime.bigint() + 5_000_000_000n;
  for (;;) {
    const result = await predicate();
    if (result) return result;
    assert.ok(process.hrtime.bigint() < until, 'fake CLI did not reach the expected state');
    await new Promise(resolve => delay(resolve, 5));
  }
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };

async function fixture(options, body) {
  const root = mkdtempSync(join(tmpdir(), 'agent-login-'));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const calls = join(root, 'calls.jsonl');
  writeFileSync(calls, '');
  const rawSecret = 'FAKE-ACCESS-TOKEN-DO-NOT-FORWARD';
  const script = `
const fs = require('node:fs');
const root = ${JSON.stringify(root)};
const options = ${JSON.stringify(options)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args.join(' ') === 'login status') {
  if (options.statusWait) {
    fs.writeFileSync(root + '/pid', String(process.pid));
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    return;
  }
  if (options.status === 'ok') { console.error('API key configured - ${rawSecret}'); process.exit(0); }
  if (options.status === 'unknown') { console.error('Error checking login status: Bearer ${rawSecret}'); process.exit(1); }
  console.error('Not logged in'); process.exit(1);
}
if (args.join(' ') !== 'login --device-auth') process.exit(94);
fs.writeFileSync(root + '/pid', String(process.pid));
if (options.stubborn) process.on('SIGTERM', () => {});
console.error('unrelated diagnostic ${rawSecret} https://example.test/private?token=secret');
const url = options.badUrl ? 'https://auth.openai.com.attacker.invalid/codex/device' : 'https://auth.openai.com/codex/device';
const prompt = '\\n1. Open this link in your browser and sign in to your account\\n   \\x1b[94m' + url + '\\x1b[0m\\n\\n2. Enter this one-time code \\x1b[90m(expires in 15 minutes)\\x1b[0m\\n   \\x1b[94mTEST-1234\\x1b[0m\\n';
let offset = 0;
function emit() {
  const size = options.chunks ? 3 : prompt.length;
  process.stdout.write(prompt.slice(offset, offset += size));
  if (offset < prompt.length) setImmediate(emit);
}
emit();
setInterval(() => { if (fs.existsSync(root + '/finish')) process.exit(options.exitCode ?? 0); }, 5);
`;
  if (options.installed !== false) {
    if (process.platform === 'win32') {
      const directory = join(bin, 'node_modules', '@openai', 'codex', 'bin');
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'codex.js'), script);
      writeFileSync(join(bin, 'codex.cmd'), '@exit /b 95\r\n');
    } else writeFileSync(join(bin, 'codex'), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  }
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const previousPath = process.env[pathKey];
  const saved = new Map(['CODEX_EXECUTABLE', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'].map(key => [key, process.env[key]]));
  for (const key of saved.keys()) delete process.env[key];
  if (options.envKey) process.env.CODEX_API_KEY = 'FAKE-ENVIRONMENT-CREDENTIAL';
  process.env[pathKey] = bin;
  const logs = [];
  const backend = id => ({ id, descriptor: { label: id }, detect: async () => ({ installed: true }) });
  const hub = new AgentHub({ dataRoot: root, logger: { debug: line => logs.push(line), warn: line => logs.push(line) }, load: async () => ({
    CLAUDE_SDK_VERSION: '0.3.287', claudeBackend: backend('claude'), codexBackend: backend('codex'), ACP_PRESETS: [], useClaudeSdkModule() {},
  }) });
  const ops = createAgentCommands(hub);
  const request = (action, extra = {}) => ops.auth({ backend: 'codex', action, ...extra });
  const view = loginId => request('status', { loginId });
  const records = () => readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  try {
    await body({ root, hub, ops, request, view, records, logs, rawSecret, finish: () => writeFileSync(join(root, 'finish'), '') });
  } finally {
    await hub.dispose();
    if (previousPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = previousPath;
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test('key auth stays compatible and cannot be mixed with a backend selector', async () => {
  const calls = [];
  const ops = createAgentCommands({ auth: async (...args) => { calls.push(args); return { login: true }; } });
  assert.deepEqual(await ops.auth({ key: 'live-key', action: 'status' }), { login: true });
  await assert.rejects(ops.auth({ key: 'live-key', backend: 'codex', action: 'login' }), { code: 'bad-request' });
  assert.deepEqual(calls, [['live-key', 'status']]);
});

test('backend status reports missing without starting a login', async () => {
  await fixture({}, async ({ request, records }) => {
    const result = await request('status');
    assert.equal(result.auth, 'missing');
    assert.equal(result.method, 'device-code');
    assert.equal(result.command, 'codex login --device-auth');
    assert.deepEqual(records(), [['login', 'status']]);
  });
});

test('Codex login starts before open and polling preserves only the native challenge', async () => {
  await fixture({ chunks: true }, async ({ request, view, records, logs, rawSecret }) => {
    const started = await request('login');
    assert.equal(started.state, 'starting');
    assert.equal(typeof started.loginId, 'string');
    const waiting = await waitFor(async () => { const state = await view(started.loginId); return state.state === 'waiting' && state; });
    assert.equal(waiting.method, 'device-code');
    assert.equal(waiting.url, 'https://auth.openai.com/codex/device');
    assert.equal(waiting.code, 'TEST-1234');
    assert.ok(!JSON.stringify(waiting).includes(rawSecret));
    assert.deepEqual(await view(started.loginId), waiting);
    assert.deepEqual(records(), [['login', 'status'], ['login', '--device-auth']]);
    assert.deepEqual(logs, []);
  });
});

for (const status of ['ok', 'unknown']) test(`${status} auth never starts a device login or clears credentials`, async () => {
  await fixture({ status }, async ({ request, records, rawSecret }) => {
    const state = await request('status');
    assert.equal(state.auth, status);
    assert.ok(!JSON.stringify(state).includes(rawSecret));
    await assert.rejects(request('login'), { code: status === 'ok' ? 'auth-already-signed-in' : 'auth-state-unknown' });
    assert.deepEqual(records(), [['login', 'status'], ['login', 'status']]);
  });
});

test('an environment credential is not replaced when CLI status excludes environment keys', async () => {
  await fixture({ envKey: true }, async ({ request, records }) => {
    assert.equal((await request('status')).auth, 'ok');
    await assert.rejects(request('login'), { code: 'auth-already-signed-in' });
    assert.deepEqual(records(), [['login', 'status'], ['login', 'status']]);
  });
});

test('an absent CLI stays not-installed and does not invoke another login path', async () => {
  await fixture({ installed: false }, async ({ request, records }) => {
    await assert.rejects(request('login'), { code: 'not-installed' });
    assert.deepEqual(records(), []);
  });
});

test('concurrent login requests reserve one process before asynchronous status checks', async () => {
  await fixture({}, async ({ request, view, records }) => {
    const results = await Promise.allSettled([request('login'), request('login')]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.code, 'auth-busy');
    const { loginId } = results.find(result => result.status === 'fulfilled').value;
    await waitFor(async () => (await view(loginId)).state === 'waiting');
    assert.deepEqual(records(), [['login', 'status'], ['login', '--device-auth']]);
  });
});

test('cancel and answer require the exact loginId; Codex never consumes a pasted code', async () => {
  await fixture({}, async ({ request, view }) => {
    const { loginId } = await request('login');
    await waitFor(async () => (await view(loginId)).state === 'waiting');
    for (const action of ['cancel', 'answer']) {
      await assert.rejects(request(action), { code: 'bad-request' });
      await assert.rejects(request(action, { loginId: 'stale', code: 'FAKE-CODE' }), { code: 'auth-flow-not-found' });
    }
    await assert.rejects(request('answer', { loginId, code: 'FAKE-CODE' }), { code: 'unsupported' });
    assert.equal((await view(loginId)).state, 'waiting');
  });
});

for (const exitCode of [0, 1]) test(`native exit ${exitCode} settles once, clears the challenge and never retries`, async () => {
  await fixture({ exitCode }, async ({ request, view, finish, records }) => {
    const { loginId } = await request('login');
    await waitFor(async () => (await view(loginId)).state === 'waiting');
    finish();
    const state = await waitFor(async () => { const state = await view(loginId); return state.state === (exitCode === 0 ? 'completed' : 'failed') && state; });
    assert.equal(state.exitCode, exitCode);
    assert.equal(state.url, undefined);
    assert.equal(state.code, undefined);
    assert.deepEqual(await view(loginId), state);
    assert.deepEqual(records(), [['login', 'status'], ['login', '--device-auth']]);
  });
});

test('a cancelled login cannot later cancel a replacement login', async () => {
  await fixture({}, async ({ root, request, view }) => {
    const first = await request('login');
    await waitFor(async () => (await view(first.loginId)).state === 'waiting');
    const firstPid = Number(readFileSync(join(root, 'pid'), 'utf8'));
    assert.equal((await request('cancel', { loginId: first.loginId })).state, 'cancelled');
    assert.equal(alive(firstPid), false);
    const second = await request('login');
    assert.notEqual(second.loginId, first.loginId);
    await waitFor(async () => (await view(second.loginId)).state === 'waiting');
    await assert.rejects(request('cancel', { loginId: first.loginId }), { code: 'auth-flow-not-found' });
    assert.equal((await view(second.loginId)).state, 'waiting');
  });
});

test('hub disposal waits for a login child that ignores SIGTERM', async () => {
  await fixture({ stubborn: true }, async ({ root, hub, request, view }) => {
    const { loginId } = await request('login');
    await waitFor(async () => (await view(loginId)).state === 'waiting');
    const pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
    await hub.dispose();
    assert.equal(alive(pid), false, 'dispose must await child close, not merely send an abort');
    await assert.rejects(request('login'), { code: 'disposed' });
  });
});

test('disposal during the status check settles the request and never dispatches login', async () => {
  await fixture({ statusWait: true }, async ({ root, hub, request, records }) => {
    let settled = false;
    const pending = request('login').then(value => { settled = true; return value; }, failure => { settled = true; return failure; });
    await waitFor(() => existsSync(join(root, 'pid')));
    const pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
    await hub.dispose();
    assert.equal(settled, true);
    assert.equal((await pending).code, 'disposed');
    assert.equal(alive(pid), false);
    assert.deepEqual(records(), [['login', 'status']]);
  });
});

test('device URLs outside the official flow are not forwarded', async () => {
  await fixture({ badUrl: true }, async ({ request, view }) => {
    const { loginId } = await request('login');
    const state = await waitFor(async () => { const state = await view(loginId); return state.state === 'failed' && state; });
    assert.equal(state.url, undefined);
    assert.equal(state.code, undefined);
    assert.equal(state.error, 'auth-output-unsupported');
  });
});

test('login expiry stops the owned process without another attempt', async t => {
  await fixture({}, async ({ root, request, view, records }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { loginId } = await request('login');
    await waitFor(async () => (await view(loginId)).state === 'waiting');
    const pid = Number(readFileSync(join(root, 'pid'), 'utf8'));
    t.mock.timers.tick(15 * 60_000);
    await waitFor(async () => (await view(loginId)).state === 'timed-out');
    assert.equal(alive(pid), false);
    assert.deepEqual(records(), [['login', 'status'], ['login', '--device-auth']]);
    t.mock.timers.reset();
  });
});

test('agy honestly reports a host paste-code command without inventing a device challenge', async () => {
  await fixture({}, async ({ ops, records }) => {
    const status = await ops.auth({ backend: 'acp:agy', action: 'status' });
    assert.equal(status.command, 'agy acp --login');
    assert.equal(status.method, 'paste-code');
    assert.equal(status.requiresTerminal, true);
    assert.equal(status.login, false);
    assert.equal(status.code, undefined);
    await assert.rejects(ops.auth({ backend: 'acp:agy', action: 'login' }), { code: 'auth-interactive-required' });
    assert.deepEqual(records(), []);
  });
});
