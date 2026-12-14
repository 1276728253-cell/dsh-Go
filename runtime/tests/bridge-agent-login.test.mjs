// Host login runs against a fake Codex CLI: no network and no real credentials.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentLogin } from '../bridge/dsh-go-bridge/lib/agents/login.js';

// `login status` reads `signed-in`; `login --device-auth` prints the device prompt
// (with colour codes, as Codex does), waits for `finish`, then signs in.
const FAKE = `
const fs = require('node:fs'), path = require('node:path');
const root = process.env.FAKE_CODEX_ROOT, signedIn = path.join(root, 'signed-in');
const [, , command, flag] = process.argv;
if (command === 'login' && flag === 'status') {
  if (fs.existsSync(signedIn)) { console.log('Logged in using ChatGPT'); process.exit(0); }
  console.log('Not logged in'); process.exit(1);
}
if (command === 'login' && flag === '--device-auth') {
  const url = process.env.FAKE_CODEX_URL || 'https://auth.openai.com/codex/device';
  process.stdout.write('\\nFollow these steps to sign in with ChatGPT using device code authorization:\\n\\n');
  process.stdout.write('1. Open this link in your browser and sign in to your account\\n   \\x1b[94m' + url + '\\x1b[0m\\n\\n');
  process.stdout.write('2. Enter this one-time code \\x1b[90m(expires in 15 minutes)\\x1b[0m\\n   \\x1b[94mABCD-1234\\x1b[0m\\n');
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(root, 'finish'))) return;
    fs.writeFileSync(signedIn, '');
    clearInterval(timer);
  }, 20);
}
`;

function fixture(t, { url } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-login-'));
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
  const login = new AgentLogin({ onComplete: id => completed.push(id) });
  t.after(async () => {
    await login.dispose();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, login, completed, finish: () => writeFileSync(join(root, 'finish'), '') };
}

async function until(read, done) {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await delay(20);
  }
  assert.fail('the fake CLI did not get there');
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
