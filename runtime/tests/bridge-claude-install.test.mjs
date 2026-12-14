// Host-only SDK installation with fake package managers; no network or real agent.
//   node --test runtime/tests/bridge-claude-install.test.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';
import { serve } from '../bridge/dsh-go-bridge/lib/agents/routes.js';

const run = promisify(execFile);
const installer = new URL('../bridge/dsh-go-bridge/lib/agents/claude-sdk.js', import.meta.url).href;
const VERSION = '0.3.287';

const managerSource = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const name = process.env.FAKE_MANAGER || path.basename(process.argv[1]).split('.')[0];
fs.appendFileSync(process.env.CALLS, JSON.stringify({name, args}) + '\\n');
if (args[0] === 'config') {
  console.log(args.at(-1) === 'registry' ? process.env.REGISTRY || 'https://registry.npmjs.org/' : 'undefined');
  process.exit(0);
}
console.log('downloading SDK');
const failure = process.env.FAILURE;
if (failure && !args.some(arg => arg.includes('registry.npmmirror.com'))) {
  console.error('npm error code ' + failure);
  console.error('request to https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk failed');
  process.exit(1);
}
const root = process.cwd();
const target = path.join(root, 'node_modules/@anthropic-ai/claude-agent-sdk');
fs.mkdirSync(target, {recursive:true});
fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({name:'@anthropic-ai/claude-agent-sdk', version:process.env.INSTALLED_VERSION || '${VERSION}'}));
`;

async function installFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'claude-install-'));
  try {
    writeFileSync(join(root, 'calls.jsonl'), '');
    const bin = join(root, 'node', 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(process.execPath, join(bin, 'node'));
    if (options.npm !== false) {
      const cli = join(root, 'node', 'lib', 'node_modules', 'npm', 'bin');
      mkdirSync(cli, { recursive: true });
      writeFileSync(join(cli, 'npm-cli.js'), managerSource);
    }
    if (options.pnpm) writeFileSync(join(bin, 'pnpm'), `#!${process.execPath}\n${managerSource}`, { mode: 0o755 });
    const script = `
      process.execPath = ${JSON.stringify(join(bin, 'node'))};
      const {installClaudeSdk} = await import(${JSON.stringify(installer)});
      const progress = [];
      const result = await installClaudeSdk(${JSON.stringify(root)}, ${JSON.stringify(VERSION)}, {onProgress: value => progress.push(value)});
      console.log(JSON.stringify({result, progress}));
    `;
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, PATH: bin, CALLS: join(root, 'calls.jsonl'), REGISTRY: options.registry ?? '', FAILURE: options.failure ?? '', INSTALLED_VERSION: options.version ?? '' },
    });
    const calls = readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { ...JSON.parse(stdout.trim()), calls: calls.filter(call => call.args[0] !== 'config') };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('SDK install finds bundled npm without PATH npm and publishes real progress', async () => {
  const { result, progress, calls } = await installFixture();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(progress[0].stage, 'starting');
  assert.ok(progress.some(event => event.stage === 'output' && event.text.includes('downloading')));
  assert.equal(progress.at(-1).stage, 'complete');
});

test('SDK install uses pnpm only when npm is absent', async () => {
  const { result, calls } = await installFixture({ npm: false, pnpm: true });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[0], 'add');
  assert.ok(calls[0].args.includes('--prod'));
  assert.ok(!calls[0].args.includes('--omit=dev'));
});

test('a public registry download failure gets one mirror attempt', async () => {
  const { result, progress, calls } = await installFixture({ failure: 'ETIMEDOUT' });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.some(arg => arg.includes('registry.npmmirror.com')));
  assert.equal(progress.filter(event => event.stage === 'retrying').length, 1);
});

test('auth errors, private registries and an existing mirror do not trigger fallback', async () => {
  for (const options of [
    { failure: 'E401', pnpm: true },
    { failure: 'ETIMEDOUT', registry: 'https://packages.example.test/' },
    { failure: 'ETIMEDOUT', registry: 'https://registry.npmmirror.com/' },
  ]) {
    const { result, calls } = await installFixture(options);
    assert.equal(result.ok, false);
    assert.equal(calls.length, 1);
  }
});

test('SDK install does not report a different installed version as success', async () => {
  const { result } = await installFixture({ version: '0.0.1' });
  assert.equal(result.ok, false);
});

class Socket extends EventEmitter {
  sent = [];
  send(value) { this.sent.push(JSON.parse(value)); this.emit('sent'); }
  close() { this.emit('close'); }
  request(message) {
    return new Promise(resolve => {
      const check = () => {
        const reply = this.sent.find(value => value.id === message.id && typeof value.ok === 'boolean');
        if (reply) { this.off('sent', check); resolve(reply); }
      };
      this.on('sent', check);
      this.emit('message', JSON.stringify(message));
      check();
    });
  }
}

test('install progress is correlated separately from the final response and stops on disconnect', async () => {
  let report, finish;
  const installing = new Promise(resolve => { finish = resolve; });
  const hub = { install: (_backend, options) => { report = options.onProgress; return installing; } };
  const socket = new Socket();
  serve(socket, hub);
  const pending = socket.request({ id: 'install-1', op: 'install', backend: 'claude' });
  report({ stage: 'starting', manager: 'npm' });
  const progress = socket.sent.at(-1);
  assert.equal(progress.op, 'install-progress');
  assert.equal(progress.requestId, 'install-1');
  assert.equal(progress.id, undefined);
  socket.close();
  const sent = socket.sent.length;
  report({ stage: 'output', text: 'still installing on host' });
  finish({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(socket.sent.length, sent);
  void pending;
});

test('Claude auth reports the host login requirement instead of advertising a missing login flow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claude-auth-'));
  const session = {
    ref: { backendId: 'claude', sessionId: 's1' }, cwd: '/w', status: 'idle',
    capabilities: { auth: { status: async () => ({ lines: ['not logged in'] }), reconnect: async () => {} } },
    history: async () => [], subscribe: () => () => {}, dispose: async () => {},
  };
  const backend = { id: 'claude', descriptor: { label: 'Claude' }, detect: async () => ({ installed: true, auth: 'missing', loginInSession: true }), open: async () => session };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({ claudeBackend: backend, codexBackend: { ...backend, id: 'codex' }, ACP_PRESETS: [], useClaudeSdkModule() {} }) });
  try {
    assert.equal((await hub.list())[0].loginInSession, false);
    const key = await hub.start({ backendId: 'claude', target: { kind: 'create', cwd: '/w' } });
    const socket = new Socket();
    serve(socket, hub);
    const status = await socket.request({ id: 1, op: 'auth', key, action: 'status' });
    assert.equal(status.ok, true);
    assert.deepEqual(status.result.lines, ['not logged in']);
    assert.equal(status.result.command, 'claude login');
    const login = await socket.request({ id: 2, op: 'auth', key, action: 'login' });
    assert.equal(login.ok, false);
    assert.equal(login.error.code, 'login-required');
    assert.match(login.error.message, /claude login/);
    socket.close();
  } finally { await hub.dispose(); rmSync(root, { recursive: true, force: true }); }
});
