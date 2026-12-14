// Host login runs against a fake Codex CLI: no network and no real credentials.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentLogin } from '../agent-host/lib/agents/login.js';
import { AgentHub as HostHub } from '../agent-host/lib/agents/hub.js';
import { createAgentCommands as hostCommands } from '../agent-host/lib/agents/commands.js';
import { AgentHub as BridgeHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { createAgentCommands as bridgeCommands } from '../bridge/dsh-go-bridge/lib/agents/commands.js';

// `login status` reads `signed-in`; `login --device-auth` prints the device prompt
// (with colour codes, as Codex does), waits for `finish`, then signs in.
const FAKE = `
const fs = require('node:fs'), path = require('node:path');
const root = process.env.FAKE_CODEX_ROOT, signedIn = path.join(root, 'signed-in');
const [, , command, flag] = process.argv;
fs.appendFileSync(path.join(root, 'calls'), JSON.stringify([command, flag]) + '\\n');
// A watcher sees a written file before its contents; renaming shows the pid whole.
const ready = name => {
  const file = path.join(root, name), partial = file + '.' + process.pid;
  fs.writeFileSync(partial, String(process.pid));
  fs.renameSync(partial, file);
};
if (command === 'login' && flag === 'status') {
  const answer = () => {
    if (fs.existsSync(signedIn)) { console.log('Logged in using ChatGPT'); process.exit(0); }
    console.log('Not logged in'); process.exit(1);
  };
  if (fs.existsSync(path.join(root, 'hold-status')) ||
      (fs.existsSync(path.join(root, 'hold-first-status')) && !fs.existsSync(path.join(root, 'status-ready')))) {
    const release = () => { if (fs.existsSync(path.join(root, 'release-status'))) answer(); };
    fs.watch(root, release);
    ready('status-ready');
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
    ready('logout-ready');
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

function fixture(t, { url, holdStatus = false, holdFirstStatus = false, impl } = {}) {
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
  const login = impl
    ? new impl.Hub({ dataRoot: join(root, 'host'), load: async () => { throw new Error('host login must not load an agent'); } })
    : new AgentLogin({ onComplete: id => completed.push(id) });
  t.after(async () => {
    await login.dispose();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, login, completed, auth: impl?.commands(login).auth,
    calls: () => existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(JSON.parse) : [],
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

test('dispose waits out a pending sign-in check, and no device login starts after it', async t => {
  const { root, login, completed } = fixture(t, { holdStatus: true });
  let settled = false;
  const outcome = login.auth('codex', 'login').then(() => 'started', error => error.code).finally(() => { settled = true; });
  try {
    await appeared(root, 'status-ready');
    const pid = Number(readFileSync(join(root, 'status-ready'), 'utf8'));
    await login.dispose();
    assert.equal(settled, true);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    writeFileSync(join(root, 'release-status'), '');
  }
  assert.equal(await outcome, 'disposed');
  assert.equal(existsSync(join(root, 'device-started')), false);
  assert.deepEqual(completed, []);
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

// Both transport command entry points exercise their own Hub and login copy.
for (const [name, Hub, commands] of [['host', HostHub, hostCommands], ['bridge', BridgeHub, bridgeCommands]]) {
  const impl = { Hub, commands };

  test(`${name}: dispose waits for an independent status CLI to close`, async t => {
    const { root, login, auth } = fixture(t, { impl, holdStatus: true });
    let settled = false;
    const checking = auth({ backend: 'codex', action: 'status' }).finally(() => { settled = true; });
    try {
      await appeared(root, 'status-ready');
      const pid = Number(readFileSync(join(root, 'status-ready'), 'utf8'));
      await login.dispose();
      assert.equal(settled, true);
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      writeFileSync(join(root, 'release-status'), '');
      await checking;
    }
  });

  test(`${name}: Claude status gives its host command without a credential check`, async t => {
    const { auth, calls } = fixture(t, { impl });
    assert.deepEqual(await auth({ backend: 'claude', action: 'status' }),
      { backend: 'claude', auth: 'unknown', method: 'host', command: 'claude login', login: false });
    assert.deepEqual(calls(), []);
  });

  test(`${name}: a reopened panel recovers and cancels its waiting login without another status CLI`, async t => {
    const { auth, calls } = fixture(t, { impl });
    const started = await auth({ backend: 'codex', action: 'login' });
    await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state === 'waiting');
    const recovered = await auth({ backend: 'codex', action: 'status' });
    assert.deepEqual([recovered.loginId, recovered.state, recovered.url, recovered.code],
      [started.loginId, 'waiting', 'https://auth.openai.com/codex/device', 'ABCD-1234']);
    assert.equal(calls().filter(([, flag]) => flag === 'status').length, 1);
    assert.equal((await auth({ backend: 'codex', action: 'cancel', loginId: recovered.loginId })).state, 'cancelled');
  });

  test(`${name}: a recovered starting login can cancel and wait for its held check`, async t => {
    const { root, login, auth } = fixture(t, { impl, holdStatus: true });
    const starting = auth({ backend: 'codex', action: 'login' });
    starting.catch(() => {});
    await appeared(root, 'status-ready');
    const pid = Number(readFileSync(join(root, 'status-ready'), 'utf8'));
    const status = auth({ backend: 'codex', action: 'status' });
    let timer;
    try {
      const recovered = await Promise.race([status, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('recovery waited for a new held CLI check')), 5000);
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

  test(`${name}: an earlier status check still recovers a login started while it waited`, async t => {
    const { root, auth } = fixture(t, { impl, holdFirstStatus: true });
    const status = auth({ backend: 'codex', action: 'status' });
    try {
      await appeared(root, 'status-ready');
      const started = await auth({ backend: 'codex', action: 'login' });
      await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state === 'waiting');
      writeFileSync(join(root, 'release-status'), '');
      const recovered = await status;
      assert.deepEqual([recovered.loginId, recovered.state, recovered.code], [started.loginId, 'waiting', 'ABCD-1234']);
      await auth({ backend: 'codex', action: 'cancel', loginId: recovered.loginId });
    } finally {
      writeFileSync(join(root, 'release-status'), '');
      await status;
    }
  });

  test(`${name}: only force true logs out before starting a replacement device login`, async t => {
    const { root, auth, calls } = fixture(t, { impl });
    writeFileSync(join(root, 'signed-in'), 'existing account');
    for (const force of [undefined, false, 'true']) {
      await assert.rejects(auth({ backend: 'codex', action: 'login', force }), { code: 'auth-already-signed-in' });
    }
    const started = await auth({ backend: 'codex', action: 'login', force: true });
    await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state === 'waiting');
    assert.equal(existsSync(join(root, 'signed-in')), false);
    assert.deepEqual(calls().filter(([command, flag]) => command === 'logout' || flag === '--device-auth'),
      [['logout', null], ['login', '--device-auth']]);
  });

  test(`${name}: a forced login checks for an available command before changing credentials`, async t => {
    const { root, auth, calls } = fixture(t, { impl });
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
    assert.deepEqual(calls(), []);
  });

  for (const stop of ['cancel', 'dispose']) test(`${name}: ${stop} waits for a forced logout and prevents its device flow`, async t => {
    const { root, login, auth } = fixture(t, { impl });
    writeFileSync(join(root, 'signed-in'), 'existing account');
    writeFileSync(join(root, 'hold-logout'), '');
    let outcome;
    const starting = auth({ backend: 'codex', action: 'login', force: true }).then(
      value => { outcome = { value }; }, error => { outcome = { error }; },
    );
    try {
      await until(() => existsSync(join(root, 'logout-ready')) || outcome, Boolean);
      if (outcome) throw outcome.error ?? new Error('login finished before the held logout');
      const pid = Number(readFileSync(join(root, 'logout-ready'), 'utf8'));
      if (stop === 'cancel') {
        const current = await auth({ backend: 'codex', action: 'status' });
        assert.equal((await auth({ backend: 'codex', action: 'cancel', loginId: current.loginId })).state, 'cancelled');
        await starting;
        assert.equal(outcome.value.state, 'cancelled');
      } else {
        await login.dispose();
        assert.equal(outcome?.error.code, 'disposed');
      }
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal(existsSync(join(root, 'device-started')), false);
    } finally {
      writeFileSync(join(root, 'release-logout'), '');
      await starting;
      await login.dispose();
    }
  });

  test(`${name}: a nonzero device exit reports its last lines, including output after its challenge`, async t => {
    const { root, auth } = fixture(t, { impl });
    const started = await auth({ backend: 'codex', action: 'login' });
    await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state === 'waiting');
    const lines = Array.from({ length: 25 }, (_, i) => `earlier line ${i}`);
    lines.push('x'.repeat(5000), 'final failure detail');
    writeFileSync(join(root, 'fail-device'), lines.join('\n') + '\n');
    const failed = await until(() => auth({ backend: 'codex', action: 'status', loginId: started.loginId }), value => value.state !== 'waiting');
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error, 'auth-command-failed');
    assert.equal(failed.tail.length, 20);
    assert.equal(failed.tail[0], 'earlier line 7');
    assert.equal(failed.tail.at(-1), 'final failure detail');
    assert.equal(failed.tail.at(-2), 'x'.repeat(5000));
  });

  test(`${name}: a failed logout reports its cleaned reason without starting a device flow`, async t => {
    const { root, auth } = fixture(t, { impl });
    writeFileSync(join(root, 'signed-in'), 'existing account');
    writeFileSync(join(root, 'fail-logout'), 'api_key=sk-fixture-secret\nlogout storage is unavailable\n');
    const failed = await auth({ backend: 'codex', action: 'login', force: true });
    assert.deepEqual([failed.state, failed.error, failed.tail],
      ['failed', 'auth-command-failed', ['api_key=[redacted]', 'logout storage is unavailable']]);
    assert.equal(existsSync(join(root, 'device-started')), false);
  });

  test(`${name}: a directory in PATH does not hide a later Codex command`, async t => {
    const { root, auth } = fixture(t, { impl });
    const first = join(root, 'first');
    mkdirSync(join(first, process.platform === 'win32' ? 'codex.exe' : 'codex'), { recursive: true });
    process.env.PATH = `${first}${delimiter}${process.env.PATH}`;
    assert.equal((await auth({ backend: 'codex', action: 'status' })).auth, 'missing');
  });

  test(`${name}: a JavaScript symlink still runs through Node`, { skip: process.platform === 'win32' }, async t => {
    const { root, auth } = fixture(t, { impl });
    const entry = join(root, 'codex.cjs'), command = join(root, 'bin', 'codex');
    writeFileSync(entry, FAKE, { mode: 0o755 });
    rmSync(command);
    symlinkSync(entry, command);
    assert.equal((await auth({ backend: 'codex', action: 'status' })).auth, 'missing');
  });
}
