import { symlinkFixture } from './host-link-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-rm-entry-'));
  let runtime;
  t.after(async () => {
    const errors = [];
    try { await runtime?.dispose(); } catch (error) { errors.push(error); }
    try {
      if (runtime) {
        assert.equal(runtime.live.size, 0);
        assert.equal(runtime.prepared.size, 0);
      }
    } catch (error) { errors.push(error); }
    try { await fs.rm(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    try { await assert.rejects(fs.lstat(root), { code: 'ENOENT' }); }
    catch (error) { errors.push(error); }
    for (const error of errors) t.diagnostic(String(error?.stack ?? error));
    if (errors.length) throw errors[0];
  });
  const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
  await fs.mkdir(work);
  await fs.mkdir(temporaryRoot);
  await fs.chmod(work, 0o755);
  await fs.mkdir(join(work, 'dir'));
  await fs.chmod(join(work, 'dir'), 0o755);
  await fs.writeFile(join(work, 'dir', 'keep.txt'), 'keep\n');
  await fs.chmod(join(work, 'dir', 'keep.txt'), 0o644);
  await fs.writeFile(join(work, 'file.txt'), 'file\n');
  await fs.chmod(join(work, 'file.txt'), 0o644);
  await symlinkFixture('dir', join(work, 'link'));
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
  return { work, runtime };
}

async function entry(path) {
  let stat;
  try { stat = await fs.lstat(path, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const { mode, size, dev, ino, nlink, mtimeNs, ctimeNs } = stat;
  const result = {
    regular: stat.isFile(), directory: stat.isDirectory(), symbolicLink: stat.isSymbolicLink(),
    mode, size, dev, ino, nlink, mtimeNs, ctimeNs,
  };
  if (result.regular) result.content = await fs.readFile(path);
  if (result.directory) result.entries = (await fs.readdir(path)).sort();
  if (result.symbolicLink) result.target = await fs.readlink(path);
  return result;
}

async function snapshot(work) {
  return {
    work: await entry(work),
    dir: await entry(join(work, 'dir')),
    keep: await entry(join(work, 'dir', 'keep.txt')),
    file: await entry(join(work, 'file.txt')),
    link: await entry(join(work, 'link')),
  };
}

function parentIdentity(value) {
  const result = { ...value };
  for (const key of ['size', 'mtimeNs', 'ctimeNs', 'entries']) delete result[key];
  return result;
}

const cases = [
  {
    title: 'rm removes a directory symlink without changing its target',
    command: 'rm link', removed: 'link',
    entries: ['dir', 'file.txt'], exitCode: 0, stderr: '',
  },
  {
    title: 'rm refuses a real directory without recursive mode',
    command: 'rm dir', removed: null,
    entries: ['dir', 'file.txt', 'link'], exitCode: 1,
    stderr: "rm: cannot remove 'dir': Is a directory\n",
  },
  {
    title: 'rm removes an ordinary file without changing a directory symlink',
    command: 'rm file.txt', removed: 'file',
    entries: ['dir', 'link'], exitCode: 0, stderr: '',
  },
];

for (const query of cases) test(query.title, async t => {
  const { work, runtime } = await fixture(t);
  const before = await snapshot(work);
  assert.equal(before.work.directory, true);
  assert.equal(before.dir.directory, true);
  assert.equal(before.dir.symbolicLink, false);
  assert.equal(before.dir.mode & 0o7777n, 0o755n);
  assert.deepEqual(before.work.entries, ['dir', 'file.txt', 'link']);
  assert.deepEqual(before.dir.entries, ['keep.txt']);
  for (const [key, text] of [['keep', 'keep\n'], ['file', 'file\n']]) {
    assert.equal(before[key].regular, true);
    assert.equal(before[key].symbolicLink, false);
    assert.equal(before[key].mode & 0o7777n, 0o644n);
    assert.deepEqual(before[key].content, Buffer.from(text));
  }
  assert.equal(before.link.symbolicLink, true);
  assert.equal(before.link.directory, false);
  assert.equal(before.link.target, 'dir');
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
  await assertCommand(runtime, ['bash', '-c', query.command], {
    exitCode: query.exitCode, stdout: Buffer.alloc(0), stderr: Buffer.from(query.stderr),
  }, { cwd: work, env: { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' } });
  const after = await snapshot(work);
  assert.deepEqual(after.dir, before.dir, 'target directory remains unchanged');
  assert.deepEqual(after.keep, before.keep, 'sentinel remains unchanged');
  for (const key of ['file', 'link']) {
    assert.deepEqual(after[key], query.removed === key ? null : before[key], key);
  }
  assert.deepEqual(after.work.entries, query.entries);
  if (query.removed) {
    // Unlink changes the parent directory's size and timestamps, not its identity.
    assert.deepEqual(parentIdentity(after.work), parentIdentity(before.work));
  } else {
    assert.deepEqual(after.work, before.work);
  }
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
});
