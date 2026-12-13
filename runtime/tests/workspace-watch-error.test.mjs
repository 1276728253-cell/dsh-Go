// Real rc1 filesystem/service with controlled watcher failure and metadata boundary.
// DSH_PREFIX=/path/to/patched-rc1 node --test runtime/tests/workspace-watch-error.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = name => import(pathToFileURL(join(resolve(process.env.DSH_PREFIX), 'node_modules/@deepseek-ai', name, 'lib/index.js')));
const { Context } = await load('cordis');
const { LocalFileSystem } = await load('dsh-fs-local');
const { WorkspaceFiles } = await load('dsh-api-workspace-files');
async function fixture(t, { uncancellableStat = false, setupError } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-watch-error-'));
  const ctx = new Context();
  const control = new AbortController(), entered = Promise.withResolvers(), release = Promise.withResolvers(), stopped = Promise.withResolvers();
  let iterator, emit, held = false, unwatches = 0;
  t.after(async () => { release.resolve(); control.abort(); await iterator?.return().catch(() => {}); await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); });
  await writeFile(join(root, 'file.txt'), 'synthetic');
  await ctx.plugin(LocalFileSystem, { cwd: root });
  const watch = ctx.fs.watch.bind(ctx.fs), stat = ctx.fs.stat.bind(ctx.fs);
  t.mock.method(ctx.fs, 'watch', async (target, callback, signal) => {
    emit = callback;
    signal.addEventListener('abort', () => stopped.resolve(), { once: true });
    const unwatch = await watch(target, callback, signal);
    if (setupError) callback(setupError);
    return async () => { unwatches++; await unwatch(); };
  });
  t.mock.method(ctx.fs, 'stat', async (target, signal) => {
    if (held) { entered.resolve(); await release.promise; }
    return stat(target, uncancellableStat ? new AbortController().signal : signal);
  });
  const files = new WorkspaceFiles(ctx, WorkspaceFiles.Config({}));
  iterator = files.changes({ workspaceRoot: root }, 'file.txt', control.signal);
  return { iterator, control, ctx, entered, release, stopped,
    hold: () => { held = true; }, emit: error => emit(error), unwatches: () => unwatches };
}
for (const uncancellableStat of [false, true]) {
  test(`watch failure during metadata read is propagated (stat completes=${uncancellableStat})`, async t => {
    const f = await fixture(t, { uncancellableStat });
    assert.equal((await f.iterator.next()).value.kind, 'ready');
    f.hold(); f.emit();
    const outcome = f.iterator.next().then(value => ({ value }), error => ({ error }));
    await f.entered.promise;
    const error = Object.assign(new Error('synthetic watcher EIO'), { code: 'EIO' });
    f.emit(error);
    f.emit(new Error('second callback cannot replace the first failure'));
    f.release.resolve();
    assert.equal((await outcome).error, error);
    assert.equal(f.unwatches(), 1);
  });
}
for (const dispose of [false, true]) {
  test(`${dispose ? 'service disposal' : 'caller cancellation'} during metadata read ends normally`, async t => {
    const f = await fixture(t);
    assert.equal((await f.iterator.next()).value.kind, 'ready');
    f.hold(); f.emit();
    const outcome = f.iterator.next();
    await f.entered.promise;
    const disposal = dispose ? f.ctx.fiber.dispose() : undefined;
    if (!dispose) f.control.abort();
    await f.stopped.promise;
    f.emit(new Error('late watcher callback after subscription closed'));
    f.release.resolve();
    assert.deepEqual(await outcome, { done: true, value: undefined });
    await disposal;
    assert.equal(f.unwatches(), 1);
  });
}
test('idle watcher failure retains the same error and releases its watcher', async t => {
  const f = await fixture(t);
  assert.equal((await f.iterator.next()).value.kind, 'ready');
  const error = new Error('synthetic idle failure');
  const outcome = f.iterator.next();
  f.emit(error);
  await assert.rejects(outcome, caught => caught === error);
  assert.equal(f.unwatches(), 1);
});
test('setup watcher failure retains the existing remote error contract', async t => {
  const f = await fixture(t, { setupError: new Error('synthetic setup failure') });
  await assert.rejects(f.iterator.next(), error => error.code === 'workspace-file/watch-unsupported');
  assert.equal(f.unwatches(), 1);
});

// Later pages still scan earlier lines, but need no substrings for their contents.
async function textPageFixture(t, text) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-text-page-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const path = join(root, 'page.txt');
  await writeFile(path, text);
  await ctx.plugin(LocalFileSystem, { cwd: root });
  const files = new WorkspaceFiles(ctx, WorkspaceFiles.Config({}));
  const scope = { sessionId: 'workspace-page-fixture', workspaceRoot: root };
  const signal = new AbortController().signal;
  return {
    ctx, path,
    read: (offset, limit) => files.read(scope, 'page.txt', { offset, limit }, signal),
  };
}

test('workspace text page skips earlier line slices at the normal sixth page', async t => {
  const rows = Array.from({ length: 3001 }, (_, index) =>
    `${index < 2500 ? 'skip' : 'keep'} ${String(index).padStart(4, '0')}`);
  const text = rows.join('\n');
  const expected = rows.slice(2500, 3000).join('\n');
  const f = await textPageFixture(t, text);
  const slice = String.prototype.slice;
  let skippedLineSliceCalls = 0;
  t.mock.method(String.prototype, 'slice', function (...args) {
    const value = Reflect.apply(slice, this, args);
    if (typeof this === 'string' && this.includes('\n') &&
        value.startsWith('skip ') && !value.includes('\n')) skippedLineSliceCalls++;
    return value;
  });
  let page;
  try { page = await f.read(2501, 500); }
  finally { t.mock.restoreAll(); }
  assert.equal(page.text, expected);
  assert.equal(page.offset, 2501);
  assert.equal(page.lines, 500);
  assert.equal(page.eof, false);
  assert.equal(page.absolutePath, f.path);
  assert.equal(page.bytes, Buffer.byteLength(text));
  assert.ok(page.version.length > 0);
  t.diagnostic(JSON.stringify({
    offset: page.offset, lines: page.lines, eof: page.eof, skippedLineSliceCalls,
    textSha256: createHash('sha256').update(page.text).digest('hex'),
  }));
  assert.equal(skippedLineSliceCalls, 0);
});

test('workspace text page preserves first and adjacent pages including empty lines', async t => {
  const rows = Array.from({ length: 1002 }, (_, index) => index % 113 === 0 ? '' : `row ${index}`);
  const f = await textPageFixture(t, rows.join('\n') + '\n');
  const pages = [];
  for (const offset of [1, 501, 1001]) pages.push(await f.read(offset, 500));
  assert.deepEqual(pages.map(page => [page.offset, page.lines, page.eof]),
    [[1, 500, false], [501, 500, false], [1001, 2, true]]);
  assert.equal(pages.map(page => page.text).join('\n'), rows.join('\n'));
  assert.ok(pages.every(page => page.version === pages[0].version && page.absolutePath === f.path));
});

test('workspace text page preserves Unicode and CRLF across actual file chunks', async t => {
  const rows = Array.from({ length: 603 }, (_, index) => `行${index}🙂${'界'.repeat(80)}`);
  const text = rows.join('\r\n') + '\r\n';
  const f = await textPageFixture(t, text);
  const streamText = f.ctx.fs.streamText.bind(f.ctx.fs);
  let chunks = 0;
  t.mock.method(f.ctx.fs, 'streamText', async (...args) => {
    const source = await streamText(...args);
    return (async function* () {
      for await (const chunk of source) { chunks++; yield chunk; }
    })();
  });
  const page = await f.read(501, 100);
  assert.equal(page.text, rows.slice(500, 600).map(row => row + '\r').join('\n'));
  assert.deepEqual([page.offset, page.lines, page.eof], [501, 100, false]);
  assert.equal(page.bytes, Buffer.byteLength(text));
  assert.ok(chunks > 1, 'the real filesystem produced multiple decoded chunks');
  t.diagnostic(JSON.stringify({
    chunks, lines: page.lines, eof: page.eof,
    textSha256: createHash('sha256').update(page.text).digest('hex'),
  }));
});

test('workspace text page preserves final lines, past EOF and empty files', async t => {
  const f = await textPageFixture(t, 'one\ntwo\nlast');
  const last = await f.read(3, 500);
  assert.deepEqual([last.offset, last.text, last.lines, last.eof], [3, 'last', 1, true]);
  const past = await f.read(4, 500);
  assert.deepEqual([past.offset, past.text, past.lines, past.eof], [4, '', 0, true]);
  const empty = await textPageFixture(t, '');
  const page = await empty.read(1, 500);
  assert.deepEqual([page.offset, page.text, page.lines, page.eof, page.bytes], [1, '', 0, true, 0]);
});
