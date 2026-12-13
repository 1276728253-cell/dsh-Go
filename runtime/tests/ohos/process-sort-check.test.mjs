import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-sort-check-'));
  let runtime;
  t.after(async () => {
    const errors = [];
    try { await runtime?.dispose(); } catch (error) { errors.push(error); }
    try { await fs.rm(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    for (const error of errors) t.diagnostic(String(error?.stack ?? error));
    if (errors.length) throw errors[0];
    await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
    if (runtime) {
      assert.equal(runtime.live.size, 0);
      assert.equal(runtime.prepared.size, 0);
    }
  });
  const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
  await fs.mkdir(work);
  await fs.mkdir(temporaryRoot);
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
  return { work, runtime };
}

async function snapshot(path) {
  const stat = await fs.lstat(path, { bigint: true });
  const { mode, size, dev, ino, mtimeNs, ctimeNs } = stat;
  return { regular: stat.isFile(), mode, size, dev, ino, mtimeNs, ctimeNs,
    content: await fs.readFile(path) };
}

const cases = [
  {
    title: 'sort -c -u rejects equal adjacent lines',
    command: 'sort -c -u input.txt',
    input: 'a\na\n',
    exitCode: 1,
    stderr: 'sort: input.txt:2: disorder: a\n',
  },
  {
    title: 'sort -c -u accepts distinct ascending lines',
    command: 'sort -c -u input.txt',
    input: 'a\nb\n',
    exitCode: 0,
    stderr: '',
  },
  {
    title: 'sort -c permits equal adjacent lines',
    command: 'sort -c input.txt',
    input: 'a\na\n',
    exitCode: 0,
    stderr: '',
  },
];

for (const query of cases) test(query.title, async t => {
  const { work, runtime } = await fixture(t);
  const path = join(work, 'input.txt');
  await fs.writeFile(path, Buffer.from(query.input));
  await fs.chmod(path, 0o644);
  const before = await snapshot(path);
  assert.equal(before.regular, true);
  assert.equal(before.mode & 0o7777n, 0o644n);
  assert.deepEqual(before.content, Buffer.from(query.input));
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
  await assertCommand(runtime, ['bash', '-c', query.command], {
    exitCode: query.exitCode, stdout: Buffer.alloc(0), stderr: Buffer.from(query.stderr),
  }, { cwd: work, env: { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' } });
  assert.deepEqual(await snapshot(path), before);
  assert.deepEqual(await fs.readdir(work), ['input.txt']);
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
});
