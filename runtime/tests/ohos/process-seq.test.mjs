import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-seq-'));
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
    "title": "seq returns no items when an ascending range starts above its end",
    "command": "seq 1.00000000001 1",
    "stdout": ""
  },
  {
    "title": "seq returns no items when a descending range starts below its end",
    "command": "seq 1 -1 1.00000000001",
    "stdout": ""
  },
  {
    "title": "seq preserves a fractional ascending range",
    "command": "seq 1 0.5 2",
    "stdout": "1.0\n1.5\n2.0\n"
  },
  {
    "title": "seq preserves a descending range",
    "command": "seq 2 -1 0",
    "stdout": "2\n1\n0\n"
  },
  {
    "title": "seq preserves decimal precision from scientific Number notation",
    "command": "seq 0.000000125 0.000000125 0.000000375",
    "stdout": "0.000000125\n0.000000250\n0.000000375\n"
  },
  {
    "title": "seq precision formatting preserves an ordinary decimal range",
    "command": "seq 1 0.5 2",
    "stdout": "1.0\n1.5\n2.0\n"
  },
  {
    "title": "seq retains a nonzero single item beyond toFixed precision",
    "command": "seq -1e-101 -1 -1e-101",
    "stdout": "-1e-101\n"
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
