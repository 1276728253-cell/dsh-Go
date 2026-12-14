// Host login runs against a fake Codex CLI: no network and no real credentials.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentLogin } from '../agent-host/lib/agents/login.js';
import { AgentHub } from '../agent-host/lib/agents/hub.js';
import { createAgentCommands } from '../agent-host/lib/agents/commands.js';

// `login status` reads `signed-in`; `login --device-auth` prints the device prompt
// (with colour codes, as Codex does), waits for `finish`, then signs in.
const FAKE = `
const fs = require('node:fs'), path = require('node:path');
const root = process.env.FAKE_CODEX_ROOT, signedIn = path.join(root, 'signed-in');
const [, , command, flag] = process.argv;
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify([command, flag]) + '\\n');
if (command === 'login' && flag === 'status') {
  const answer = () => {
    if (fs.existsSync(signedIn)) { console.log('Logged in using ChatGPT'); process.exit(0); }
    console.log('Not logged in'); process.exit(1);
  };
  if (fs.existsSync(path.join(root, 'hold-status')) ||
      (fs.existsSync(path.join(root, 'hold-first-status')) && !fs.existsSync(path.join(root, 'status-ready')))) {
    const release = () => { if (fs.existsSync(path.join(root, 'release-status'))) answer(); };
    fs.watch(root, release);
    fs.writeFileSync(path.join(root, 'status-ready'), String(process.pid));
    release();
  } else answer();
}
if (command === 'logout') {
  const logout = () => {
    const failure = path.join(root, 'fail-logout');
    if (fs.existsSync(failure)) {
      process.stderr.write(fs.readFileSync(failure), () => process.exit(17));
      return;
    }
    fs.rmSync(signedIn, {force:true});
    process.exit(0);
  };
  if (fs.existsSync(path.join(root, 'hold-logout'))) {
    const release = () => { if (fs.existsSync(path.join(root, 'release-logout'))) logout(); };
    fs.watch(root, release);
    fs.writeFileSync(path.join(root, 'logout-ready'), String(process.pid));
    release();
  } else logout();
}
if (command === 'login' && flag === '--device-auth') {
  fs.writeFileSync(path.join(root, 'device-started'), '');
  const url = process.env.FAKE_CODEX_URL || 'https://auth.openai.com/codex/device';
  process.stdout.write('\\nFollow these steps to sign in with ChatGPT using device code authorization:\\n\\n');
  process.stdout.write('1. Open this link in your browser and sign in to your account\\n   \\x1b[94m' + url + '\\x1b[0m\\n\\n');
  process.stdout.write('2. Enter this one-time code \\x1b[90m(expires in 15 minutes)\\x1b[0m\\n   \\x1b[94mABCD-1234\\x1b[0m\\n');
  const timer = setInterval(() => {
    const failure = path.join(root, 'fail-device');
    if (fs.existsSync(failure)) {
      clearInterval(timer);
      process.stderr.write(fs.readFileSync(failure), () => process.exit(23));
      return;
    }
    if (!fs.existsSync(path.join(root, 'finish'))) return;
    fs.writeFileSync(signedIn, '');
    clearInterval(timer);
  }, 20);
}
`;

function fixture(t, { url, holdStatus = false, holdFirstStatus = false, withHub = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-login-'));
  if (holdStatus) writeFileSync(join(root, 'hold-status'), '');
  if (holdFirstStatus) writeFileSync(join(root, 'hold-first-status'), '');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  if (process.platform === 'win32') {
    const entry = join(bin, 'node_modules', '@openai', 'codex', 'bin');
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'codex.js'), FAKE);
    writeFileSync(join(bin, 'codex.cmd'), '@exit /b 95\r\n');
  } else writeFileSync(join(bin, 'codex'), `#!${process.execPath}\n${FAKE}`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, FAKE_CODEX_ROOT: process.env.FAKE_CODEX_ROOT, FAKE_CODEX_URL: process.env.FAKE_CODEX_URL, OPENAI_API_KEY: process.env.OPENAI_API_KEY, CODEX_API_KEY: process.env.CODEX_API_KEY };
  Object.assign(process.env, { PATH: bin, FAKE_CODEX_ROOT: root });
  if (url) process.env.FAKE_CODEX_URL = url;
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  const completed = [];
  const login = withHub
    ? new AgentHub({ dataRoot: join(root, 'host'), load: async () => { throw new Error('host login must not load an agent'); } })
    : new AgentLogin({ onComplete: id => completed.push(id) });
  t.after(async () => {
    await login.dispose();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, login, completed, auth: withHub ? createAgentCommands(login).auth : undefined,
    finish: () => writeFileSync(join(root, 'finish'), '') };
}

async function until(read, done) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await delay(20);
  }
  assert.fail('the fake CLI did not get there');
}

async function appeared(root, name) {
  const changes = watch(root);
  const signal = AbortSignal.timeout(5000);
  try {
    while (!existsSync(join(root, name))) await once(changes, 'change', { signal });
  } finally { changes.close(); }
}

test('Codex signs in with a device code before any session', async t => {
  const { root, login, completed, finish } = fixture(t);
  assert.equal((await login.auth('codex', 'status')).auth, 'missing');
  const started = await login.auth('codex', 'login');
  assert.equal(started.state, 'starting');
  await assert.rejects(login.auth('codex', 'login'), { code: 'auth-busy' });
  const waiting = await until(() => login.auth('codex', 'status', started.loginId), view => view.state !== 'starting');
  assert.deepEqual([waiting.state, waiting.url, waiting.code], ['waiting', 'https://auth.openai.com/codex/device', 'ABCD-1234']);
  finish();
  const done = await until(() => login.auth('codex', 'status', started.loginId), view => view.state !== 'waiting');
  assert.equal(done.state, 'completed');
  assert.equal(done.code, undefined);
  assert.deepEqual(completed, ['codex']);
  assert.ok(existsSync(join(root, 'signed-in')));
  assert.equal((await login.auth('codex', 'status')).auth, 'ok');
  await assert.rejects(login.auth('codex', 'login'), { code: 'auth-already-signed-in' });
});

test('a login is cancelled only by its own id', async t => {
  const { login } = fixture(t);
  const started = await login.auth('codex', 'login');
  await assert.rejects(login.auth('codex', 'cancel', 'someone-else'), { code: 'auth-flow-not-found' });
  assert.equal((await login.auth('codex', 'cancel', started.loginId)).state, 'cancelled');
  const again = await login.auth('codex', 'login');
  assert.notEqual(again.loginId, started.loginId);
});

test('dispose settles a blocked login check before a device flow can start', async t => {
  const { root, login, completed } = fixture(t, { holdStatus: true });
  let outcome;
  const starting = login.auth('codex', 'login').then(
    value => { outcome = { value }; }, error => { outcome = { error }; },
  );
  try {
    await appeared(root, 'status-ready');
    const pid = Number(readFileSync(join(root, 'status-ready'), 'utf8'));
    await assert.rejects(login.auth('codex', 'login'), { code: 'auth-busy' });
    await login.dispose();
    const settledAtDispose = outcome !== undefined;
    let statusAliveAtDispose = true;
    try { process.kill(pid, 0); }
    catch (error) { if (error.code !== 'ESRCH') throw error; statusAliveAtDispose = false; }

    // The baseline returns from dispose too early. Release its check and wait
    // for the observed device process, so the failure cannot be a timing guess.
    writeFileSync(join(root, 'release-status'), '');
    await starting;
    if (outcome.value) await appeared(root, 'device-started');
    assert.deepEqual({
      settledAtDispose, statusAliveAtDispose, error: outcome.error?.code ?? null,
      deviceStarted: existsSync(join(root, 'device-started')), completed,
    }, {
      settledAtDispose: true, statusAliveAtDispose: false, error: 'disposed',
      deviceStarted: false, completed: [],
    });
    await assert.rejects(login.auth('codex', 'login'), { code: 'disposed' });
  } finally {
    writeFileSync(join(root, 'release-status'), '');
    await starting;
    await login.dispose();
  }
});

test('disposing the hub settles an independent status check after its child closes', async t => {
  const { root, login, auth } = fixture(t, { withHub: true, holdStatus: true });
  let outcome;
  const checking = auth({ backend: 'codex', action: 'status' }).then(
    value => { outcome = { value }; }, error => { outcome = { error }; },
  );
  try {
    await appeared(root, 'status-ready');
    const pid = Number(readFileSync(join(root, 'status-ready'), 'utf8'));
    await login.dispose();
    const settledAtDispose = outcome !== undefined;
    let statusAliveAtDispose = true;
    try { process.kill(pid, 0); }
    catch (error) { if (error.code !== 'ESRCH') throw error; statusAliveAtDispose = false; }
    assert.deepEqual({ settledAtDispose, statusAliveAtDispose }, {
      settledAtDispose: true, statusAliveAtDispose: false,
    });
  } finally {
    writeFileSync(join(root, 'release-status'), '');
    await checking;
    await login.dispose();
  }
});

test('a device link other than the official page is never shown', async t => {
  const { login } = fixture(t, { url: 'https://example.com/codex/device' });
  const started = await login.auth('codex', 'login');
  const done = await until(() => login.auth('codex', 'status', started.loginId), view => view.state !== 'starting');
  assert.deepEqual([done.state, done.error, done.url], ['failed', 'auth-output-unsupported', undefined]);
});

test('a key in the environment counts as signed in; no CLI is not installed', async t => {
  const { login } = fixture(t);
  process.env.OPENAI_API_KEY = 'sk-test';
  assert.equal((await login.auth('codex', 'status')).auth, 'ok');
  process.env.PATH = '';
  await assert.rejects(login.auth('codex', 'status'), { code: 'not-installed' });
});

test('agy points at the host terminal', async () => {
  const login = new AgentLogin();
  assert.deepEqual(await login.auth('acp:agy', 'status'),
    { backend: 'acp:agy', method: 'paste-code', command: 'agy acp --login', login: false, requiresTerminal: true, auth: 'unknown' });
  await assert.rejects(login.auth('acp:agy', 'login'), { code: 'auth-interactive-required' });
  await assert.rejects(login.auth('claude', 'login'), { code: 'unsupported' });
});

test('Claude status reports its host login command without starting a CLI', async t => {
  const { root, auth } = fixture(t, { withHub: true });
  assert.deepEqual(await auth({ backend: 'claude', action: 'status' }),
    { backend: 'claude', auth: 'unknown', method: 'host', command: 'claude login', login: false });
  assert.equal(existsSync(join(root, 'calls')), false);
});

test('status without a login id recovers the device code and lets a reopened panel cancel', async t => {
  const { root, auth } = fixture(t, { withHub: true });
  const started = await auth({ backend: 'codex', action: 'login' });
  await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state === 'waiting');
  const recovered = await auth({ backend: 'codex', action: 'status' });
  assert.deepEqual([recovered.loginId, recovered.state, recovered.url, recovered.code],
    [started.loginId, 'waiting', 'https://auth.openai.com/codex/device', 'ABCD-1234']);
  assert.equal((await auth({ backend: 'codex', action: 'cancel', loginId: recovered.loginId })).state, 'cancelled');
  assert.equal((await auth({ backend: 'codex', action: 'status' })).loginId, undefined);
  const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(([command, flag]) => command === 'login' && flag === '--device-auth').length, 1);
});

test('a recovered login can cancel its still-blocked preflight and wait for that child', async t => {
  const { root, login, auth } = fixture(t, { withHub: true, holdStatus: true });
  const starting = auth({ backend: 'codex', action: 'login' });
  starting.catch(() => {});
  await appeared(root, 'status-ready');
  const pid = Number(readFileSync(join(root, 'status-ready'), 'utf8'));
  const status = auth({ backend: 'codex', action: 'status' });
  let timer;
  try {
    const recovered = await Promise.race([status, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('recovering a login waited for its held CLI check')), 5000);
    })]);
    assert.equal(recovered.state, 'starting');
    assert.equal((await auth({ backend: 'codex', action: 'cancel', loginId: recovered.loginId })).state, 'cancelled');
    assert.equal((await starting).state, 'cancelled');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(existsSync(join(root, 'device-started')), false);
  } finally {
    clearTimeout(timer);
    writeFileSync(join(root, 'release-status'), '');
    await Promise.allSettled([starting, status]);
    await login.dispose();
  }
});

test('a status probe already in flight still returns the current unfinished login', async t => {
  const { root, auth } = fixture(t, { withHub: true, holdFirstStatus: true });
  const status = auth({ backend: 'codex', action: 'status' });
  try {
    await appeared(root, 'status-ready');
    const started = await auth({ backend: 'codex', action: 'login' });
    await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state === 'waiting');
    writeFileSync(join(root, 'release-status'), '');
    const recovered = await status;
    assert.deepEqual([recovered.loginId, recovered.state, recovered.code], [started.loginId, 'waiting', 'ABCD-1234']);
    assert.equal((await auth({ backend: 'codex', action: 'cancel', loginId: recovered.loginId })).state, 'cancelled');
  } finally {
    writeFileSync(join(root, 'release-status'), '');
    await status;
  }
});

test('only force true switches accounts through an available Codex command', async t => {
  await t.test('the auth command logs out before starting a replacement device login', async t => {
    const { root, auth } = fixture(t, { withHub: true });
    writeFileSync(join(root, 'signed-in'), 'existing account');
    for (const force of [undefined, false, 'true']) {
      await assert.rejects(auth({ backend: 'codex', action: 'login', force }), { code: 'auth-already-signed-in' });
    }
    const started = await auth({ backend: 'codex', action: 'login', force: true });
    const waiting = await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state !== 'starting');
    assert.equal(waiting.state, 'waiting');
    assert.equal(existsSync(join(root, 'signed-in')), false);
    const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls.filter(([command, flag]) => command === 'logout' || flag === '--device-auth'),
      [['logout', null], ['login', '--device-auth']]);
  });
  await t.test('missing or non-executable commands cannot begin a forced login', async t => {
    const { root, auth } = fixture(t, { withHub: true });
    writeFileSync(join(root, 'signed-in'), 'existing account');
    process.env.OPENAI_API_KEY = 'sk-fixture-key';
    const bin = process.env.PATH;
    process.env.PATH = '';
    await assert.rejects(auth({ backend: 'codex', action: 'login', force: true }), { code: 'not-installed' });
    if (process.platform !== 'win32') {
      process.env.PATH = bin;
      chmodSync(join(bin, 'codex'), 0o644);
      await assert.rejects(auth({ backend: 'codex', action: 'login', force: true }), { code: 'not-installed' });
    }
    assert.equal(existsSync(join(root, 'calls')), false);
  });
  await t.test('dispose also waits for a forced logout and prevents its device flow', async t => {
    const { root, login, auth } = fixture(t, { withHub: true });
    writeFileSync(join(root, 'signed-in'), 'existing account');
    writeFileSync(join(root, 'hold-logout'), '');
    let outcome;
    const starting = auth({ backend: 'codex', action: 'login', force: true }).then(
      value => { outcome = { value }; }, error => { outcome = { error }; },
    );
    try {
      await Promise.race([
        appeared(root, 'logout-ready'),
        starting.then(() => { throw outcome.error ?? new Error('login settled before the held logout'); }),
      ]);
      const pid = Number(readFileSync(join(root, 'logout-ready'), 'utf8'));
      await login.dispose();
      assert.equal(outcome?.error.code, 'disposed');
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal(existsSync(join(root, 'device-started')), false);
    } finally {
      writeFileSync(join(root, 'release-logout'), '');
      await starting;
      await login.dispose();
    }
  });
});

test('failed login commands report a redacted bounded output tail and an error code', async t => {
  await t.test('device output after the challenge survives a nonzero exit', async t => {
    const { root, auth } = fixture(t, { withHub: true });
    const started = await auth({ backend: 'codex', action: 'login' });
    await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state === 'waiting');
    const lines = Array.from({ length: 25 }, (_, i) => `earlier line ${i}`);
    lines.push('api_key=sk-fixture-secret', 'Authorization: Bearer fixture-bearer',
      'https://example.invalid/login?token=fixture-query', 'x'.repeat(5000), 'final failure detail');
    writeFileSync(join(root, 'fail-device'), lines.join('\n') + '\n');
    const failed = await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state !== 'waiting');
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error, 'auth-command-failed');
    assert.equal(failed.tail.length, 20);
    assert.equal(failed.tail[0], 'earlier line 10');
    assert.equal(failed.tail.at(-1), 'final failure detail');
    assert.equal(failed.tail.at(-2), 'x'.repeat(5000));
    assert.doesNotMatch(failed.tail.join('\n'), /fixture-secret|fixture-bearer|fixture-query/);
    assert.ok(failed.tail.some(line => line.includes('[redacted]')));
  });
  await t.test('a failed logout reports its reason without starting a new device flow', async t => {
    const { root, auth } = fixture(t, { withHub: true });
    writeFileSync(join(root, 'signed-in'), 'existing account');
    writeFileSync(join(root, 'fail-logout'), 'api_key=sk-fixture-secret\nlogout storage is unavailable\n');
    const failed = await auth({ backend: 'codex', action: 'login', force: true });
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error, 'auth-command-failed');
    assert.deepEqual(failed.tail, ['api_key=[redacted]', 'logout storage is unavailable']);
    assert.equal(existsSync(join(root, 'device-started')), false);
  });
});
