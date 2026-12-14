import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, unlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFilesystem } from '../../ohos/process/filesystem.mjs';
import { executeRg } from '../../ohos/process/rg.mjs';

const names = ['a-good.txt', 'b-changed.txt', 'c-good.txt'];
const expected = [['a-good.txt', 'needle a\n'], ['c-good.txt', 'needle c\n']]
  .map(([path, line]) => JSON.stringify({ type: 'match', data: {
    path: { text: path }, lines: { text: line }, line_number: 1, absolute_offset: 0,
    submatches: [{ match: { text: 'needle' }, start: 0, end: 6 }],
  } }) + '\n').join('');

async function run(t, kind) {
  let root, filesystem;
  t.after(async () => {
    try { filesystem?.close(); }
    finally { if (root) await rm(root, { recursive: true, force: true }); }
  });
  if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
    assert.equal(process.platform, 'openharmony');
    assert.equal(typeof WebAssembly, 'undefined');
    assert(process.execArgv.includes('--jitless'));
  }
  root = await mkdtemp(join(tmpdir(), 'ohos-rg-read-directory-'));
  const work = join(root, 'work');
  await mkdir(work);
  for (const [index, name] of names.entries()) {
    await writeFile(join(work, name), `needle ${'abc'[index]}\n`);
  }
  filesystem = createFilesystem([work], { mode: 'read-only' });
  filesystem.seal();
  const bad = join(work, names[1]), reads = [];
  const unexpected = Object.assign(new Error('unexpected file read failure'), { code: 'ERR_TEST_READ' });
  let sourceWasFile = false, replaced = false, readError;
  const fs = new Proxy(filesystem.fs, { get(target, key) {
    if (key === 'stat') return async path => {
      const stat = await target.stat(path);
      if (path === bad) sourceWasFile = stat.isFile;
      return stat;
    };
    if (key === 'readFileBuffer') return async path => {
      reads.push(path.slice(work.length + 1));
      try {
        if (path === bad && kind === 'directory') {
          // Change only our own fixture after selection, before the real read.
          await unlink(bad); await mkdir(bad); replaced = true;
        }
        if (path === bad && kind === 'unknown') throw unexpected;
        return await target.readFileBuffer(path);
      } catch (error) {
        if (path === bad) readError = error;
        throw error;
      }
    };
    return target[key];
  } });
  const paths = kind === 'budget' ? [names[0], names[2]] : names;
  const maxOutputSize = kind === 'budget' ? 363 : 4096;
  const args = ['--no-ignore', '--json', '--regexp=needle', '--', ...paths];
  const result = await executeRg(args, { fs, cwd: work,
    limits: { maxGlobOperations: 100, maxArrayElements: 100, maxOutputSize },
    origCommand() { throw new Error('unexpected delegated command'); } });
  t.diagnostic(JSON.stringify({ kind, args, maxOutputSize, sourceWasFile, replaced, reads,
    readError: readError && { code: readError.code ?? null, message: readError.message },
    exitCode: result.exitCode, stdout: result.stdout,
    stdoutHex: Buffer.from(result.stdout).toString('hex'), stderr: result.stderr }));
  if (kind !== 'budget') {
    assert.equal(sourceWasFile, true);
    assert.equal(replaced, kind === 'directory');
    if (kind === 'directory') assert.match(readError?.message ?? '', /^EISDIR:.*read/);
    else assert.equal(readError, unexpected);
  }
  return { ...result, reads };
}

test('JSON search retains healthy files when a selected file becomes a directory', async t => {
  const result = await run(t, 'directory');
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /^rg: EISDIR:.*b-changed\.txt.*\n$/);
  assert.equal(result.stdout, expected);
  assert.deepEqual(result.reads, names);
});

test('an unknown content read error remains fatal', async t => {
  const result = await run(t, 'unknown');
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'rg: unexpected file read failure\n');
  assert.deepEqual(result.reads, names.slice(0, 2));
});

test('the JSON output budget still rejects the whole search', async t => {
  assert.equal(Buffer.byteLength(expected), 364);
  const result = await run(t, 'budget');
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'rg: rg: JSON 输出超过解释器上限\n');
  assert.deepEqual(result.reads, [names[0], names[2]]);
});
