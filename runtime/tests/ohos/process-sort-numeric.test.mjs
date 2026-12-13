import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-sort-'));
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
  await fs.mkdir(work); await fs.mkdir(temporaryRoot);
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
  return { work, runtime };
}

const inputs = [
  {
    "name": "large.txt",
    "hex": "2d393030373139393235343734303939330a2d393030373139393235343734303939320a"
  },
  {
    "name": "small.txt",
    "hex": "320a2d310a300a2d312e350a"
  }
];

async function snapshot(directory) {
  return Promise.all(inputs.map(async ({ name }) => {
    const path = join(directory, name), stat = await fs.lstat(path, { bigint: true });
    const { mode, size, dev, ino, nlink, uid, gid, mtimeNs, ctimeNs } = stat;
    return { name, regular: stat.isFile(), mode, size, dev, ino, nlink, uid, gid,
      mtimeNs, ctimeNs, content: await fs.readFile(path) };
  }));
}

const cases = [
  {
    "title": "sort -n preserves adjacent large negative integers",
    "command": "sort -n large.txt",
    "stdout": "-9007199254740993\n-9007199254740992\n"
  },
  {
    "title": "sort -n preserves ordinary signed numeric order",
    "command": "sort -n small.txt",
    "stdout": "-1.5\n-1\n0\n2\n"
  },
  {
    "title": "sort without -n preserves the text comparison route",
    "command": "sort large.txt",
    "stdout": "-9007199254740992\n-9007199254740993\n"
  }
];

for (const query of cases) test(query.title, async t => {
  const { work, runtime } = await fixture(t);
  for (const input of inputs) {
    const path = join(work, input.name);
    await fs.writeFile(path, Buffer.from(input.hex, 'hex'));
    await fs.chmod(path, 0o644);
  }
  const before = await snapshot(work);
  for (const [i, file] of before.entries()) {
    assert.equal(file.regular, true);
    assert.equal(file.mode & 0o7777n, 0o644n);
    assert.deepEqual(file.content, Buffer.from(inputs[i].hex, 'hex'));
  }
  assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
  await assertCommand(runtime, ['bash', '-c', query.command], {
    stdout: Buffer.from(query.stdout), stderr: Buffer.from(query.stderr ?? ''), exitCode: query.exitCode ?? 0,
  }, { cwd: work, env: { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' } });
  assert.deepEqual(await snapshot(work), before, query.command);
  assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
});
