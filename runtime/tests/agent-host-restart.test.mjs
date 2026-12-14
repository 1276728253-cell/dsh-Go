// Restart the real host; Codex is a local credential-file fixture, never a real login.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../agent-host/bin/dsh-go-agents.js', import.meta.url));

async function start(t, processes, dataRoot, env) {
  const child = spawn(process.execPath, [cli, 'serve', '--data', dataRoot], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const stop = async signal => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    await closed;
    lines.close();
  };
  processes.push({ stop, stderr: () => stderr });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: t.signal }),
    closed.then(() => { throw new Error('host exited before listening'); }),
  ]);
  return { url: new URL(line), stop };
}

// Small masked requests and unmasked replies over the real WS endpoint.
async function connect(t, url) {
  const token = url.searchParams.get('token');
  let socket, buffered = Buffer.alloc(0), nextId = 0;
  const pending = new Map(), ready = Promise.withResolvers();
  const fail = error => {
    ready.reject(error);
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  };
  const req = request(new URL('/dsh-go/v1/agent-backends/channel', url), {
    headers: {
      connection: 'Upgrade', upgrade: 'websocket', authorization: `Bearer ${token}`,
      'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64'),
    },
  });
  t.after(() => { req.destroy(); socket?.destroy(); });
  req.once('error', fail);
  req.once('response', res => { res.resume(); fail(new Error(`upgrade returned ${res.statusCode}`)); });
  req.once('upgrade', (res, connected, head) => {
    assert.equal(res.statusCode, 101);
    socket = connected;
    socket.once('error', fail);
    socket.once('close', () => fail(new Error('channel closed')));
    const receive = chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        assert.equal(buffered[1] & 0x80, 0);
        let length = buffered[1] & 0x7f, offset = 2;
        assert.notEqual(length, 127, 'fixture replies fit in a 16-bit frame');
        if (length === 126) {
          if (buffered.length < 4) return;
          length = buffered.readUInt16BE(2); offset = 4;
        }
        if (buffered.length < offset + length) return;
        const opcode = buffered[0] & 0x0f;
        const payload = buffered.subarray(offset, offset + length);
        buffered = buffered.subarray(offset + length);
        if (opcode === 8) { socket.end(); return; }
        assert.equal(opcode, 1);
        const message = JSON.parse(payload.toString('utf8'));
        if (message.op === 'ready') { assert.equal(message.v, 1); ready.resolve(); }
        else if (pending.has(message.id)) {
          pending.get(message.id).resolve(message);
          pending.delete(message.id);
        }
      }
    };
    socket.on('data', receive);
    receive(head);
  });
  req.end();
  await ready.promise;
  return async message => {
    const id = ++nextId;
    const payload = Buffer.from(JSON.stringify({ id, ...message }));
    assert.ok(payload.length < 65536);
    const mask = randomBytes(4), header = Buffer.alloc(payload.length < 126 ? 2 : 4);
    header[0] = 0x81;
    header[1] = 0x80 | (payload.length < 126 ? payload.length : 126);
    if (header.length === 4) header.writeUInt16BE(payload.length, 2);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    const reply = Promise.withResolvers();
    pending.set(id, reply);
    socket.write(Buffer.concat([header, mask, payload]));
    const result = await reply.promise;
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.result;
  };
}

test('custom registrations and CLI-owned login survive a forced host restart', { timeout: 15_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-restart-')), processes = [];
  t.after(async () => {
    try { await Promise.all(processes.map(child => child.stop('SIGKILL'))); }
    finally { await rm(root, { recursive: true, force: true }); }
    for (const child of processes) assert.equal(child.stderr(), '');
  });
  const dataRoot = join(root, 'host-data'), credentialRoot = join(root, 'cli-data'), bin = join(root, 'bin');
  await Promise.all([mkdir(credentialRoot), mkdir(bin)]);
  const fake = `
const fs = require('node:fs'), path = require('node:path');
const root = process.env.FAKE_CODEX_ROOT;
const auth = path.join(root, 'signed-in');
const flag = process.argv.at(-1);
fs.appendFileSync(path.join(root, 'calls'), flag + '\\n');
if (flag === 'status') {
  if (fs.existsSync(auth)) { console.log('Logged in using ChatGPT'); process.exit(0); }
  console.log('Not logged in'); process.exit(1);
}
if (flag !== '--device-auth') process.exit(2);
console.log('Open this link in your browser\\n   https://auth.openai.com/codex/device\\nEnter this one-time code\\n   ABCD-1234');
fs.writeFileSync(auth, 'fixture credential\\n');
`;
  if (process.platform === 'win32') {
    const entry = join(bin, 'node_modules', '@openai', 'codex', 'bin');
    await mkdir(entry, { recursive: true });
    await writeFile(join(entry, 'codex.js'), fake);
    await writeFile(join(bin, 'codex.cmd'), '@exit /b 95\r\n');
  } else await writeFile(join(bin, 'codex'), `#!${process.execPath}\n${fake}`, { mode: 0o755 });
  const env = { ...process.env, PATH: bin, FAKE_CODEX_ROOT: credentialRoot, DSH_HOME: join(root, 'absent-dsh') };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  const first = await start(t, processes, dataRoot, env);
  const call = await connect(t, first.url);
  const agent = { label: 'Saved ACP', command: join(root, 'agent with spaces'), args: ['acp', 'literal & argument'] };
  const saved = await call({ op: 'custom-agent-add', agent });
  assert.equal((await call({ op: 'auth', backend: 'codex', action: 'status' })).auth, 'missing');
  const login = await call({ op: 'auth', backend: 'codex', action: 'login' });
  let result;
  for (let i = 0; i < 100; i++) {
    result = await call({ op: 'auth', backend: 'codex', action: 'status', loginId: login.loginId });
    if (result.state === 'completed') break;
    await delay(20, undefined, { signal: t.signal });
  }
  assert.equal(result.state, 'completed');
  const credential = await readFile(join(credentialRoot, 'signed-in'));
  await first.stop('SIGKILL');

  const second = await start(t, processes, dataRoot, env);
  const again = await connect(t, second.url);
  assert.notEqual(second.url.searchParams.get('token'), first.url.searchParams.get('token'));
  assert.deepEqual(await again({ op: 'custom-agents' }), { agents: [saved] });
  assert.deepEqual(saved, { id: saved.id, ...agent });
  assert.equal((await again({ op: 'auth', backend: 'codex', action: 'status' })).auth, 'ok');
  assert.deepEqual(await readFile(join(credentialRoot, 'signed-in')), credential);
  const calls = (await readFile(join(credentialRoot, 'calls'), 'utf8')).trim().split('\n');
  assert.equal(calls.filter(flag => flag === '--device-auth').length, 1, 'restart must not perform another login');
  const rejected = await fetch(new URL('/', second.url), {
    headers: { authorization: `Bearer ${first.url.searchParams.get('token')}` }, signal: t.signal,
  });
  assert.equal(rejected.status, 401);
  await rejected.arrayBuffer();
  await second.stop('SIGTERM');
});
