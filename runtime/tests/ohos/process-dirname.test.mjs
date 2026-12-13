import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-dirname-'));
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

const cases = [
  {
    "title": "dirname preserves the root operand",
    "command": "dirname /",
    "stdout": "/\n"
  },
  {
    "title": "dirname preserves an operand consisting of separators",
    "command": "dirname ///",
    "stdout": "/\n"
  },
  {
    "title": "dirname keeps the parent of an ordinary path with trailing separators",
    "command": "dirname /work/file.txt/",
    "stdout": "/work\n"
  },
  {
    "title": "dirname preserves the empty operand result",
    "command": "dirname ''",
    "stdout": ".\n"
  }
];

for (const query of cases) test(query.title, async t => {
  const { work, runtime } = await fixture(t);
  assert.deepEqual(await fs.readdir(work), []);
  assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
  await assertCommand(runtime, ['bash', '-c', query.command], {
    stdout: Buffer.from(query.stdout), stderr: Buffer.from(query.stderr ?? ''), exitCode: query.exitCode ?? 0,
  }, { cwd: work });
  assert.deepEqual(await fs.readdir(work), [], query.command);
  assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
});
