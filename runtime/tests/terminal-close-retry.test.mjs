import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

assert.ok(process.env.DSH_PREFIX, 'DSH_PREFIX must name the runtime prefix');
const prefix = resolve(process.env.DSH_PREFIX);
const load = name => import(pathToFileURL(join(prefix, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
const { Context } = await load('cordis');
const { TerminalController } = await load('dsh-api-terminal-controller');

// The provider's first cleanup fails while the shell and output remain live.
// subprocess-local can report this after descendants survive its TERM/KILL
// ladder, before stopShell. The next cleanup reaches quiescence.
async function fixture(t) {
  const ctx = new Context();
  const commands = [];
  let pending;
  let ended = false;
  const input = {
    [Symbol.asyncIterator]() { return this; },
    next() {
      if (commands.length) return Promise.resolve({ value: commands.shift(), done: false });
      if (ended) return Promise.resolve({ done: true });
      return new Promise(resolve => { pending = resolve; });
    },
    return() {
      ended = true;
      pending?.({ done: true });
      pending = undefined;
      return Promise.resolve({ done: true });
    },
    push(command) {
      if (ended) throw new Error('input already ended');
      if (pending) {
        const resolve = pending;
        pending = undefined;
        resolve({ value: command, done: false });
      } else commands.push(command);
    },
  };
  ctx.accessor('invocation', { get: () => ({ uplink: () => input, uplinkWindow: 8 }) });
  const output = new PassThrough();
  const outcome = Promise.withResolvers();
  const writes = [];
  const resizes = [];
  let attempts = 0;
  let finishOnClose = false;
  const handle = {
    pid: 100,
    output,
    done: outcome.promise,
    async write(data) { writes.push(data); },
    async resize(cols, rows) { resizes.push([cols, rows]); },
    async inspectActivity() { return { state: 'unknown', revision: 0 }; },
    async terminate() {
      attempts++;
      if (!finishOnClose) throw new Error('terminal cleanup failed; surviving pids: 101');
      output.end();
      outcome.resolve({ exitCode: 0, signal: null });
    },
  };
  ctx.provide('subprocess', {
    async resolveExecutable(path) { return path; },
    async spawnTerminal() { return handle; },
  });
  ctx.provide('sandboxPolicy', {});
  ctx.provide('workingDirectory', { async ensure() { return '/fixture'; } });
  const config = {
    shell: { path: '/fixture/shell', name: 'fixture', args: [] },
    shellCandidates: [], maxTerminals: 8, maxAgentTerminals: 4,
    maxCols: 200, maxRows: 100, scrollback: 100,
    maxBufferedBytes: 4096, maxInputBytes: 256, disposeGraceMs: 1,
    unattendedTimeoutMs: 0, activityPollIntervalMs: 30000,
    cleanupRetryMs: 3600000,
  };
  const controller = new TerminalController(ctx, config);
  const owner = { id: 'owner', ctx, session: {} };
  const id = 'close-retry';
  const signal = new AbortController();
  let stream;
  t.after(async () => {
    finishOnClose = true;
    await controller.close(owner, id);
    signal.abort();
    await input.return();
    await stream?.return();
    await ctx.fiber.dispose();
  });
  await controller.create(owner, { id, cols: 80, rows: 24 }, signal.signal);
  stream = controller.attach(owner, id, signal.signal)[Symbol.asyncIterator]();
  const initial = await stream.next();
  assert.equal(initial.value.type, 'snapshot');
  assert.equal(initial.value.writable, true);
  let sequence = 0;
  async function command(value) {
    const nextSequence = ++sequence;
    input.push({ ...value, sequence: nextSequence });
    for (;;) {
      const next = await stream.next();
      assert.equal(next.done, false, 'attachment must acknowledge the command');
      if (next.value.type === 'ack' && next.value.sequence === nextSequence) return next.value;
    }
  }
  return {
    controller, owner, id, command, writes, resizes,
    attempts: () => attempts,
    failClose: () => assert.rejects(controller.close(owner, id), /terminal cleanup failed/),
    allowClose: () => { finishOnClose = true; },
    stream,
  };
}

test('failed terminal close keeps an existing attachment from writing', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.command({ type: 'write', data: 'before' }), { type: 'ack', sequence: 1 });
  await f.failClose();
  assert.throws(() => f.controller.attach(f.owner, f.id, new AbortController().signal),
    error => error.code === 'terminal/unavailable');
  const ack = await f.command({ type: 'write', data: 'after' });
  t.diagnostic(JSON.stringify({ ack, writes: f.writes }));
  assert.deepEqual(f.writes, ['before']);
  assert.deepEqual(ack, { type: 'ack', sequence: 2, refusal: 'not-running' });
});

test('failed terminal close keeps an existing attachment from resizing', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.command({ type: 'resize', cols: 90, rows: 25 }), { type: 'ack', sequence: 1 });
  await f.failClose();
  const ack = await f.command({ type: 'resize', cols: 100, rows: 30 });
  t.diagnostic(JSON.stringify({ ack, resizes: f.resizes }));
  assert.deepEqual(f.resizes, [[90, 25]]);
  assert.deepEqual(ack, { type: 'ack', sequence: 2, refusal: 'not-running' });
});

test('failed terminal close can be retried and finishes the existing attachment', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  await f.failClose();
  assert.equal(f.attempts(), 1);
  f.allowClose();
  await Promise.all([f.controller.close(f.owner, f.id), f.controller.close(f.owner, f.id)]);
  assert.equal(f.attempts(), 2);
  const frames = [];
  for await (const frame of f.stream) frames.push(frame);
  assert.ok(frames.some(frame => frame.type === 'state' && frame.info.state === 'exited'));
  assert.deepEqual(f.controller.list(f.owner.id), []);
});
