import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, unlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFilesystem } from '../../ohos/process/filesystem.mjs';
import { executeRg } from '../../ohos/process/rg.mjs';

const names = ['a-good.txt', 'b-vanished.txt', 'c-good.txt'];
const files = ['--no-ignore', '--files', '--null', '--sort=path'];

// Remove only our own child after real enumeration, before any child lstat.
// The error is real and its timing is fixed; all other FS operations stay real.
async function run(t, args, { unknown = false, maxGlobOperations = 100 } = {}) {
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
  root = await mkdtemp(join(tmpdir(), 'ohos-rg-child-stat-'));
  const work = join(root, 'work');
  await mkdir(work);
  for (const [index, name] of names.entries()) {
    await writeFile(join(work, name), `needle ${'abc'[index]}\n`);
  }
  filesystem = createFilesystem([work], { mode: 'read-only' });
  filesystem.seal();
  assert.equal(filesystem.fs.readdirWithFileTypes, undefined);
  const bad = join(work, names[1]);
  const unexpected = Object.assign(new Error('unexpected child lstat failure'), { code: 'ERR_TEST_LSTAT' });
  let enumerations = 0, removed = false, childError;
  const fs = new Proxy(filesystem.fs, { get(target, key) {
    if (key === 'readdir') return async path => {
      const listed = await target.readdir(path);
      if (path === work) {
        enumerations++;
        assert.deepEqual([...listed].sort(), names);
        if (!unknown) { await unlink(bad); removed = true; }
      }
      return listed;
    };
    if (key === 'lstat') return async path => {
      try {
        if (unknown && path === bad) throw unexpected;
        return await target.lstat(path);
      } catch (error) {
        if (path === bad) childError = error;
        throw error;
      }
    };
    return target[key];
  } });
  const result = await executeRg(args, { fs, cwd: work,
    limits: { maxGlobOperations, maxArrayElements: 100, maxOutputSize: 4096 },
    origCommand() { throw new Error('unexpected delegated command'); } });
  assert.equal(enumerations, 1);
  assert.equal(removed, !unknown);
  if (unknown) assert.equal(childError, unexpected);
  else assert.match(childError?.message ?? '', /^ENOENT:.*lstat/);
  t.diagnostic(JSON.stringify({ args, maxGlobOperations, unknown, exitCode: result.exitCode,
    stdoutHex: Buffer.from(result.stdout).toString('hex'), stderr: result.stderr }));
  return result;
}

test('files retains healthy siblings after a child vanishes', async t => {
  const result = await run(t, files);
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /^rg: ENOENT:.*b-vanished\.txt.*\n$/);
  assert.equal(result.stdout, 'a-good.txt\0c-good.txt\0');
});

test('JSON search retains healthy matches after a child vanishes', async t => {
  const result = await run(t, ['--no-ignore', '--json', '--regexp=needle']);
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /^rg: ENOENT:.*b-vanished\.txt.*\n$/);
  const records = result.stdout.split('\n').filter(Boolean).map(JSON.parse)
    .sort((a, b) => a.data.path.text.localeCompare(b.data.path.text));
  assert.deepEqual(records, [['a-good.txt', 'needle a\n'], ['c-good.txt', 'needle c\n']].map(([path, line]) => ({
    type: 'match', data: { path: { text: path }, lines: { text: line }, line_number: 1,
      absolute_offset: 0, submatches: [{ match: { text: 'needle' }, start: 0, end: 6 }] },
  })));
});

test('an unknown child lstat failure remains fatal', async t => {
  const result = await run(t, files, { unknown: true });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, 'rg: unexpected child lstat failure\n');
});

test('a failed child still consumes its traversal checkpoint', async t => {
  const result = await run(t, files, { maxGlobOperations: 3 });
  assert.equal(result.exitCode, 2);
  assert.equal(result.stdout, 'a-good.txt\0');
  assert.match(result.stderr, /^rg: ENOENT:.*b-vanished\.txt.*\nrg: .*上限（3）.*结果不完整\n$/);
});
