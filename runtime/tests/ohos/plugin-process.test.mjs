import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getEventListeners, once } from 'node:events';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { CommandRouter, bindPluginCommands } from '../../ohos/process/command-router.mjs';
import { createChildProcessFacade } from '../../ohos/process/plugin-process.mjs';
import { LinuxCommandBackend } from '../../ohos/process/linux-backend.mjs';
import { LinuxControl } from '../../ohos/linux/control.mjs';
import { installPluginResolution } from '../../ohos/plugins/resolution.mjs';
import { profileDirectories } from '../../ohos/plugins/store.mjs';

async function setup(t, backends) {
  const base = await mkdtemp(join(tmpdir(), 'ohos-plugin-cp-'));
  const work = join(base, 'work'), tmp = join(base, 'tmp'); await mkdir(work); await mkdir(tmp);
  const router = new CommandRouter({ workspaceRoots: [work], temporaryRoot: tmp }, backends);
  t.after(async () => { await router.dispose(); await rm(base, { recursive: true, force: true }); });
  return { base, work, router, cp: createChildProcessFacade(spec => router.spawnPlugin(spec)) };
}
const closed = child => new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));

test('plugin facade uses actual Node Worker with full duplex stdio and ordered lifecycle', { timeout: 10000 }, async t => {
  const f = await setup(t), child = f.cp.spawn('node', ['-e', 'process.stdin.on("data",b=>process.stdout.write(b));'], { cwd: f.work });
  const order = []; for (const name of ['spawn', 'exit', 'close']) child.on(name, () => order.push(name));
  child.on('error', error => assert.fail(error)); child.stderr.resume(); const done = closed(child);
  for (const message of ['first\n', '第二轮\n']) {
    const data = once(child.stdout, 'data'); child.stdin.write(message);
    assert.equal((await data)[0].toString(), message);
  }
  child.stdin.end(); assert.deepEqual(await done, { code: 0, signal: null });
  assert.deepEqual(order, ['spawn', 'exit', 'close']); assert.equal(child.pid, undefined);
});

test('execFile callback and promisify preserve stdout/stderr, arguments, errors and maxBuffer', { timeout: 10000 }, async t => {
  const f = await setup(t), exec = promisify(f.cp.execFile);
  const success = await exec('node', ['-e', 'console.log(process.argv[1]);console.error("error-output")', 'a b'], { cwd: f.work });
  assert.deepEqual(success, { stdout: 'a b\n', stderr: 'error-output\n' });
  await assert.rejects(exec('node', ['-e', 'console.log("before");process.exitCode=23'], { cwd: f.work }), error => error.code === 23 && error.stdout === 'before\n');
  await assert.rejects(exec('node', ['-e', 'process.stdout.write("0123456789")'], { cwd: f.work, maxBuffer: 4 }), error => error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.stdout === '0123');
  assert.throws(() => f.cp.spawnSync('node'), { code: 'ERR_OHOS_SYNC_PROCESS_UNAVAILABLE' });
  assert.throws(() => f.cp.fork('server.js'), { code: 'ERR_OHOS_PROCESS_OPTION' });
});

test('non-Node commands fail clearly without Linux and failed spawn emits no spawn/exit', async t => {
  const f = await setup(t), child = f.cp.spawn('gh', ['--version'], { cwd: f.work }), order = [];
  let error; child.on('error', e => { error = e; order.push('error'); });
  for (const name of ['spawn', 'exit', 'close']) child.on(name, () => order.push(name));
  await closed(child); assert.equal(error.code, 'ERR_OHOS_NO_SPAWN'); assert.deepEqual(order, ['error', 'close']);
});

test('consumed prepare policy never enters native Python without confinement', async t => {
  let calls = 0;
  const backend = { capabilities: { confinement: 'none', trustedOnly: true }, spawn() { calls++; throw Error('must not call'); }, dispose() {} };
  const f = await setup(t, { nativePython: backend });
  for (const mode of ['read-only', 'workspace-write']) {
    const argv = f.router.prepare(['python3', '-c', 'print(1)'], { mode, workspaceRoot: f.work });
    assert.throws(() => f.router.spawn({ argv, cwd: f.work, graceMs: 1000, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } }), { code: 'ERR_OHOS_BACKEND_CONFINEMENT' });
  }
  assert.equal(calls, 0);
});

test('only managed CJS/ESM plugin imports receive the facade; builtin guard stays unchanged', { timeout: 10000 }, async t => {
  const f = await setup(t), unbind = bindPluginCommands(f.router); t.after(unbind);
  profileDirectories.add(f.work); t.after(() => profileDirectories.delete(f.work));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'openharmony' }); t.after(() => Object.defineProperty(process, 'platform', platform));
  await import('../../ohos/process/child-process.mjs');
  const original = process.getBuiltinModule('child_process').spawn;
  installPluginResolution();
  await writeFile(join(f.work, 'plugin.cjs'), 'module.exports=require("node:child_process");');
  await writeFile(join(f.work, 'plugin.mjs'), 'export {default} from "child_process";');
  const require = createRequire(import.meta.url);
  for (const facade of [require(join(f.work, 'plugin.cjs')), (await import(pathToFileURL(join(f.work, 'plugin.mjs')))).default]) {
    const value = await promisify(facade.execFile)('node', ['-p', 'require("node:worker_threads").isMainThread'], { cwd: f.work });
    assert.equal(value.stdout, 'false\n');
  }
  assert.equal(process.getBuiltinModule('child_process').spawn, original);
  assert.equal(require('node:child_process').spawn, original);
  assert.throws(() => original('node'), { code: 'ERR_OHOS_NO_SPAWN' });
});

test('Node command failures keep spawn and close ordering, including unread output', async t => {
  const f = await setup(t);
  for (const args of [['missing.js'], ['-e', 'process.stdout.write("tail");']]) {
    const child = f.cp.spawn('node', args, { cwd: f.work }), order = [];
    child.on('error', error => assert.fail(error));
    for (const name of ['spawn', 'exit', 'close']) child.on(name, () => order.push(name));
    child.stdout.on('end', () => order.push('stdout:end'));
    const result = await closed(child);
    assert.equal(result.code, args[0] === 'missing.js' ? 1 : 0);
    assert(order.indexOf('spawn') < order.indexOf('exit'));
    assert(order.indexOf('stdout:end') < order.indexOf('close'));
  }
});

test('same-stack cancellation needs no hidden startup-error listener and executes no script', async t => {
  const f = await setup(t);
  const child = f.cp.spawn('node', ['-e', 'throw Error("must not start")'], { cwd: f.work });
  const done = closed(child); assert.equal(child.kill('SIGKILL'), true);
  assert.deepEqual(await done, { code: null, signal: 'SIGKILL' });
  assert.equal(f.router.pluginNode.live.size, 0);
});

test('long-lived plugin Node commands start concurrently and one failure leaves its peer alive', { timeout: 10000 }, async t => {
  const f = await setup(t);
  const a = f.cp.spawn('node', ['-e', 'setInterval(()=>{},1000);'], { cwd: f.work });
  const b = f.cp.spawn('node', ['-e', 'process.stdin.on("data",b=>process.stdout.write(b));'], { cwd: f.work });
  const aDone = closed(a), bDone = closed(b);
  a.on('error', error => assert.fail(error)); b.on('error', error => assert.fail(error));
  await Promise.all([once(a, 'spawn'), once(b, 'spawn')]);
  a.kill('SIGKILL'); assert.deepEqual(await aDone, { code: null, signal: 'SIGKILL' });
  const failed = await promisify(f.cp.execFile)('node', ['-e', 'throw Error("one worker only")'], { cwd: f.work }).catch(error => error);
  assert.equal(failed.code, 1);
  const data = once(b.stdout, 'data'); b.stdin.write('peer-alive'); assert.equal((await data)[0].toString(), 'peer-alive');
  b.stdin.end(); assert.deepEqual(await bDone, { code: 0, signal: null });
});

test('dispose closes all admissions synchronously while a provider still owns resources', async t => {
  const closing = Promise.withResolvers();
  const f = await setup(t, { linux: { dispose: () => closing.promise } });
  const done = f.router.dispose();
  assert.throws(() => f.router.prepare(['node', '-e', '1'], { mode: 'read-only', workspaceRoot: f.work }), { code: 'ERR_OHOS_PROCESS_CLOSED' });
  assert.throws(() => f.router.spawn({}), { code: 'ERR_OHOS_PROCESS_CLOSED' });
  assert.throws(() => f.router.spawnPlugin({ argv: ['node'] }), { code: 'ERR_OHOS_PROCESS_CLOSED' });
  assert.throws(() => f.router.spawnTerminal(), { code: 'ERR_OHOS_PROCESS_CLOSED' });
  closing.resolve(); await done;
  assert.equal(f.router.virtual.live.size + f.router.pluginNode.live.size, 0);
});

test('running execFile abort preserves the cancellation error and selected signal', { timeout: 10000 }, async t => {
  const f = await setup(t), controller = new AbortController(), reason = new Error('request cancelled');
  const pending = promisify(f.cp.execFile)('node', ['-e', 'process.stdout.write("ready\\n");setInterval(()=>{},1000);'],
    { cwd: f.work, signal: controller.signal, killSignal: 'SIGKILL' });
  const result = pending.catch(error => error), child = pending.child, errors = [], order = [];
  child.on('error', error => { errors.push(error); order.push('error'); });
  child.on('close', () => order.push('close'));
  const done = closed(child);
  assert.equal((await once(child.stdout, 'data'))[0].toString(), 'ready\n');
  controller.abort(reason);
  const error = await result;
  assert.deepEqual(await done, { code: null, signal: 'SIGKILL' });
  assert.equal(error.name, 'AbortError');
  assert.equal(error.code, 'ABORT_ERR');
  assert.equal(error.cause, reason);
  assert.equal(error.stdout, 'ready\n');
  assert.equal(errors.length, 1);
  assert.equal(errors[0], error);
  assert.deepEqual(order, ['error', 'close']);
  assert.equal(child.killed, true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(f.router.pluginNode.live.size, 0);
});

test('abort after natural exit cannot replace success while output still awaits draining', { timeout: 10000 }, async t => {
  const f = await setup(t), controller = new AbortController(), errors = [];
  const child = f.cp.spawn('node', ['-e', 'process.stdout.write("complete");'], { cwd: f.work, signal: controller.signal });
  const hold = () => {};
  child.stdout.on('readable', hold); child.stderr.resume();
  child.on('error', error => errors.push(error));
  const done = closed(child);
  try {
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    controller.abort();
    assert.equal(child.kill(), false);
  } finally { child.stdout.off('readable', hold); child.stdout.resume(); }
  assert.deepEqual(await done, { code: 0, signal: null });
  assert.deepEqual(errors, []);
  assert.equal(f.router.pluginNode.live.size, 0);
});

test('manual plugin kill retains its exit signal without a cancellation error', { timeout: 10000 }, async t => {
  const f = await setup(t), controller = new AbortController(), errors = [];
  const child = f.cp.spawn('node', ['-e', 'process.stdout.write("ready\\n");setInterval(()=>{},1000);'],
    { cwd: f.work, signal: controller.signal });
  child.on('error', error => errors.push(error)); child.stderr.resume();
  const done = closed(child);
  await once(child.stdout, 'data');
  assert.equal(child.kill('SIGKILL'), true);
  assert.deepEqual(await done, { code: null, signal: 'SIGKILL' });
  controller.abort();
  assert.deepEqual(errors, []);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(f.router.pluginNode.live.size, 0);
});

const disabledLinuxStderr = 'ERR_OHOS_LINUX_DISABLED: Linux 环境未开启：请在 设置 · 能力 · Linux 环境 中打开后重试。\n';
for (const [api, environment] of [
  ['spawn', null], ['execFile', null], ['spawn', undefined], ['execFile', undefined],
]) {
  test(`plugin null environment: ${api} env=${environment === null ? 'null' : 'undefined'}`, { timeout: 10000 }, async t => {
    const control = new LinuxControl();
    const f = await setup(t, { linux: roots => new LinuxCommandBackend({ control, ...roots }) });
    t.after(() => control.shutdown());
    const status = () => {
      const { state, enabled, attemptId, admission, guestOpened, ownerRetained } = control.status();
      return { state, enabled, attemptId, admission, guestOpened, ownerRetained };
    };
    const disabled = { state: 'disabled', enabled: false, attemptId: null,
      admission: false, guestOpened: false, ownerRetained: false };
    const beforeControl = status();
    assert.deepEqual(beforeControl, disabled);
    await writeFile(join(f.work, 'sentinel.txt'), 'unchanged\n');
    const directories = async () => ({ base: (await readdir(f.base)).sort(),
      work: (await readdir(f.work)).sort(), tmp: (await readdir(f.router.temporaryRoot)).sort() });
    const beforeDirectories = await directories();
    const options = { cwd: f.work, env: environment };
    let callbackCount = 0, callbackValue;
    const callback = (error, stdout, stderr) => { callbackCount++; callbackValue = { error, stdout, stderr }; };
    const child = api === 'spawn' ? f.cp.spawn('python3', ['-c', 'pass'], options)
      : f.cp.execFile('python3', ['-c', 'pass'], options, callback);
    assert(child instanceof f.cp.ChildProcess);
    const errors = [], exits = [], closes = [], order = [], chunks = { stdout: [], stderr: [] };
    let spawnEvents = 0;
    child.on('error', error => { errors.push(error); order.push('error'); });
    child.on('spawn', () => { spawnEvents++; order.push('spawn'); });
    child.on('exit', (code, signal) => { exits.push({ code, signal }); order.push('exit'); });
    child.on('close', (code, signal) => { closes.push({ code, signal }); order.push('close'); });
    for (const label of ['stdout', 'stderr']) {
      child[label].on('data', bytes => chunks[label].push(Buffer.from(bytes)));
      child[label].on('end', () => order.push(label + ':end'));
    }
    const outcome = await closed(child), waitConfirmed = await child._job.waitForExit();
    const stdout = Buffer.concat(chunks.stdout), stderr = Buffer.concat(chunks.stderr);
    const afterControl = status(), afterDirectories = await directories();
    const input = await readFile(join(f.work, 'sentinel.txt'));
    const resources = { live: f.router.live.size, prepared: f.router.prepared.size,
      nodeLive: f.router.pluginNode.live.size, nodePrepared: f.router.pluginNode.prepared.size,
      linuxLive: f.router.linux.live.size, stdoutEnded: child.stdout.readableEnded,
      stderrEnded: child.stderr.readableEnded, stdinDestroyed: child.stdin.destroyed, waitConfirmed };
    const callbackResult = api === 'execFile' ? { count: callbackCount,
      sameError: callbackValue?.error === errors[0], code: callbackValue?.error?.code,
      stdout: callbackValue?.stdout, stderr: callbackValue?.stderr } : null;
    t.diagnostic(JSON.stringify({ api, environment: environment === null ? 'null' : 'undefined',
      argv: child.spawnargs, cwd: f.work, root: f.base, beforeControl, afterControl,
      beforeDirectories, afterDirectories, resources, order, outcome,
      stdout: { bytes: stdout.length, hex: stdout.toString('hex'), text: stdout.toString() },
      stderr: { bytes: stderr.length, hex: stderr.toString('hex'), text: stderr.toString() },
      errors: errors.map(({ name, code, message }) => ({ name, code, message })),
      exits, closes, spawnEvents, childExitCode: child.exitCode, childSignalCode: child.signalCode,
      callback: callbackResult, sentinelHex: input.toString('hex'),
      runtime: { platform: process.platform, jitless: process.execArgv.includes('--jitless'),
        webAssembly: typeof WebAssembly } }));
    assert.deepEqual(resources, { live: 0, prepared: 0, nodeLive: 0, nodePrepared: 0, linuxLive: 0,
      stdoutEnded: true, stderrEnded: true, stdinDestroyed: true, waitConfirmed: true });
    assert.deepEqual(afterControl, disabled);
    assert.deepEqual(afterDirectories, beforeDirectories);
    assert.deepEqual(beforeDirectories, { base: ['tmp', 'work'], work: ['sentinel.txt'], tmp: [] });
    assert.deepEqual(input, Buffer.from('unchanged\n'));
    assert.deepEqual(child.spawnargs, ['python3', '-c', 'pass']);
    assert.equal(options.env, environment);
    // A disabled backend must report its normal admission failure for either default-env spelling.
    assert.deepEqual({ stdout: stdout.toString(), stderr: stderr.toString(), outcome,
      exitCode: child.exitCode, signalCode: child.signalCode, spawnEvents,
      errors: errors.map(error => error.code), exits, closes, callback: callbackResult },
    { stdout: '', stderr: disabledLinuxStderr, outcome: { code: 127, signal: null },
      exitCode: 127, signalCode: null, spawnEvents: 0, errors: ['ERR_OHOS_NOT_STARTED'],
      exits: [{ code: 127, signal: null }], closes: [{ code: 127, signal: null }],
      callback: api === 'execFile' ? { count: 1, sameError: true, code: 'ERR_OHOS_NOT_STARTED',
        stdout: '', stderr: disabledLinuxStderr } : null });
  });
}
