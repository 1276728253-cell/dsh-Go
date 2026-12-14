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

for (const scenario of [
  { name: 'rebound options retain the original abort signal and reason', rebind: true, abort: true },
  { name: 'rebound signal is detached from the original after natural close', rebind: true, abort: false },
  { name: 'unchanged options retain the selected abort signal and reason', rebind: false, abort: true },
  { name: 'unchanged signal is detached after natural close', rebind: false, abort: false },
]) test(`spawn options snapshot: ${scenario.name}`, { timeout: 10000 }, async t => {
  const f = await setup(t), original = new AbortController(), replacement = new AbortController();
  const reason = new Error('snapshot request cancelled');
  t.after(() => {
    for (const signal of [original.signal, replacement.signal]) {
      for (const listener of getEventListeners(signal, 'abort')) signal.removeEventListener('abort', listener);
    }
  });
  const script = 'process.stdout.write("ready\\n");\n' + (scenario.abort ? 'setInterval(()=>{},1000);\n' : '');
  const input = join(f.work, 'worker.cjs');
  await writeFile(input, script);
  const filesBefore = (await readdir(f.work)).sort();
  const options = { cwd: f.work, signal: original.signal, killSignal: 'SIGKILL' };
  const child = f.cp.spawn('node', ['worker.cjs'], options);
  if (scenario.rebind) {
    options.signal = replacement.signal;
    if (scenario.abort) options.killSignal = 'SIGTERM';
  }
  const errors = [], order = [], exitEvents = [], closeEvents = [];
  child.on('error', error => { errors.push(error); order.push('error'); });
  child.on('spawn', () => order.push('spawn'));
  child.on('exit', (code, signal) => { exitEvents.push({ code, signal }); order.push('exit'); });
  child.on('close', (code, signal) => { closeEvents.push({ code, signal }); order.push('close'); });
  const done = closed(child), ready = Promise.withResolvers();
  const buffers = { stdout: [], stderr: [] }, ends = { stdout: 0, stderr: 0 };
  let readySeen = false;
  for (const label of ['stdout', 'stderr']) {
    child[label]?.on('data', chunk => {
      buffers[label].push(Buffer.from(chunk));
      if (label === 'stdout' && Buffer.concat(buffers.stdout).includes(Buffer.from('ready\n'))) {
        readySeen = true; ready.resolve(true);
      }
    });
    child[label]?.on('end', () => ends[label]++);
  }
  child.stdin?.end();
  if (scenario.abort && await Promise.race([ready.promise, done.then(() => false)])) original.abort(reason);
  const termination = await done, jobOutcome = await child._job.done;
  const streams = Object.fromEntries(['stdout', 'stderr'].map(label => {
    const bytes = Buffer.concat(buffers[label]);
    return [label, { text: bytes.toString('utf8'), hex: bytes.toString('hex'), bytes: bytes.length,
      ended: child[label].readableEnded, endEvents: ends[label] }];
  }));
  const listeners = { original: getEventListeners(original.signal, 'abort').length,
    replacement: getEventListeners(replacement.signal, 'abort').length };
  const resources = { live: f.router.live.size, virtualPrepared: f.router.virtual.prepared.size,
    nodePrepared: f.router.pluginNode.prepared.size, exitBarrier: await child._job.waitForExit(),
    collectedKeys: Object.keys(child._job.collected) };
  const filesAfter = (await readdir(f.work)).sort(), inputAfter = await readFile(input);
  const temporaryEntries = (await readdir(f.router.temporaryRoot)).sort();
  const observedErrors = errors.map(error => ({ name: error.name, code: error.code,
    message: error.message, causeIsOriginal: error.cause === reason, causeMessage: error.cause?.message ?? null }));
  t.diagnostic(JSON.stringify({ scenario, termination, jobOutcome, streams, order, exitEvents, closeEvents,
    errors: observedErrors, listeners, readySeen, resources, filesBefore, filesAfter,
    inputHex: inputAfter.toString('hex'), inputUnchanged: inputAfter.equals(Buffer.from(script)),
    temporaryEntries, originalAborted: original.signal.aborted, replacementAborted: replacement.signal.aborted }));
  assert.deepEqual({ streams, readySeen, resources, filesBefore, filesAfter,
    inputUnchanged: inputAfter.equals(Buffer.from(script)), temporaryEntries }, {
    streams: { stdout: { text: 'ready\n', hex: '72656164790a', bytes: 6, ended: true, endEvents: 1 },
      stderr: { text: '', hex: '', bytes: 0, ended: true, endEvents: 1 } },
    readySeen: true, resources: { live: 0, virtualPrepared: 0, nodePrepared: 0, exitBarrier: true, collectedKeys: [] },
    filesBefore: ['worker.cjs'], filesAfter: ['worker.cjs'], inputUnchanged: true, temporaryEntries: [],
  });
  const expectedClose = scenario.abort ? { code: null, signal: 'SIGKILL' } : { code: 0, signal: null };
  assert.deepEqual({ termination, jobOutcome, exitEvents, closeEvents, order, listeners,
    child: { exitCode: child.exitCode, signalCode: child.signalCode, killed: child.killed },
    errors: observedErrors.map(({ name, code, causeIsOriginal }) => ({ name, code, causeIsOriginal })),
    originalAborted: original.signal.aborted, replacementAborted: replacement.signal.aborted }, {
    termination: expectedClose, jobOutcome: { exitCode: expectedClose.code, signal: expectedClose.signal },
    exitEvents: [expectedClose], closeEvents: [expectedClose],
    order: scenario.abort ? ['spawn', 'error', 'exit', 'close'] : ['spawn', 'exit', 'close'],
    listeners: { original: 0, replacement: 0 },
    child: { exitCode: expectedClose.code, signalCode: expectedClose.signal, killed: scenario.abort },
    errors: scenario.abort ? [{ name: 'AbortError', code: 'ABORT_ERR', causeIsOriginal: true }] : [],
    originalAborted: scenario.abort, replacementAborted: false,
  });
});
