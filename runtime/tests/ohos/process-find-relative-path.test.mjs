import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-find-relative-path-'));
  let runtime;
  t.after(async () => {
    const errors = [];
    const cleanups = [
      async () => { await runtime?.dispose(); },
      async () => { if (runtime) assert.equal(runtime.live.size, 0); },
      async () => { if (runtime) assert.equal(runtime.prepared.size, 0); },
      async () => { await fs.rm(root, { recursive: true, force: true }); },
      async () => { await assert.rejects(fs.lstat(root), { code: 'ENOENT' }); },
    ];
    for (const cleanup of cleanups) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    for (const error of errors) t.diagnostic(String(error?.stack ?? error));
    if (errors.length) throw errors[0];
  });
  const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
  await fs.mkdir(work);
  await fs.mkdir(temporaryRoot);
  await fs.chmod(work, 0o755);
  await fs.mkdir(join(work, 'tree'));
  await fs.chmod(join(work, 'tree'), 0o755);
  await fs.writeFile(join(work, 'tree', 'file.txt'), Buffer.from('x', 'ascii'));
  await fs.chmod(join(work, 'tree', 'file.txt'), 0o644);
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
  return { work, runtime };
}

async function entry(path) {
  const stat = await fs.lstat(path, { bigint: true });
  const { mode, size, dev, ino, nlink, mtimeNs, ctimeNs } = stat;
  const result = {
    regular: stat.isFile(), directory: stat.isDirectory(), symbolicLink: stat.isSymbolicLink(),
    mode, size, dev, ino, nlink, mtimeNs, ctimeNs,
  };
  if (result.regular) result.content = await fs.readFile(path);
  if (result.directory) result.entries = (await fs.readdir(path)).sort();
  return result;
}

async function snapshot(work) {
  return {
    work: await entry(work),
    tree: await entry(join(work, 'tree')),
    file: await entry(join(work, 'tree', 'file.txt')),
  };
}

const cases = [
  {
    title: 'find path matches a bare relative starting directory',
    command: "find tree -path 'tree/*'", stdout: 'tree/file.txt\n',
  },
  {
    title: 'find ipath matches a bare relative starting directory',
    command: "find tree -ipath 'TREE/*'", stdout: 'tree/file.txt\n',
  },
  {
    title: 'find path matches a bare relative path with a size predicate',
    command: "find tree -path 'tree/*' -size 1c", stdout: 'tree/file.txt\n',
  },
  {
    title: 'find ipath matches a bare relative path with a size predicate',
    command: "find tree -ipath 'TREE/*' -size 1c", stdout: 'tree/file.txt\n',
  },
  {
    title: 'find path retains a dot-prefixed relative path',
    command: "find . -path './tree/*'", stdout: './tree/file.txt\n',
  },
  {
    title: 'find path rejects a nonmatching basename after its directory component',
    command: "find tree -path 'tree/missing*'", stdout: '',
  },
];

for (const query of cases) test(query.title, async t => {
  const { work, runtime } = await fixture(t);
  const before = await snapshot(work);
  assert.equal(before.work.directory, true);
  assert.equal(before.work.symbolicLink, false);
  assert.equal(before.work.mode & 0o7777n, 0o755n);
  assert.deepEqual(before.work.entries, ['tree']);
  assert.equal(before.tree.directory, true);
  assert.equal(before.tree.symbolicLink, false);
  assert.equal(before.tree.mode & 0o7777n, 0o755n);
  assert.deepEqual(before.tree.entries, ['file.txt']);
  assert.equal(before.file.regular, true);
  assert.equal(before.file.symbolicLink, false);
  assert.equal(before.file.mode & 0o7777n, 0o644n);
  assert.equal(before.file.size, 1n);
  assert.deepEqual(before.file.content, Buffer.from('x', 'ascii'));
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
  await assertCommand(runtime, ['bash', '-c', query.command], {
    exitCode: 0,
    stdout: Buffer.from(query.stdout, 'ascii'),
    stderr: Buffer.alloc(0),
  }, { cwd: work, env: { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' } });
  assert.deepEqual(await snapshot(work), before, 'work, tree, and input remain unchanged');
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
});
