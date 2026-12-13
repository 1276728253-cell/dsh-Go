import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-tac-'));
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
    "name": "input-multi.txt",
    "data": "a\nb"
  },
  {
    "name": "input-single.txt",
    "data": "a"
  },
  {
    "name": "input-terminated.txt",
    "data": "a\nb\n"
  },
  {
    "name": "input-empty.txt",
    "data": ""
  }
];

const cases = [
  {
    "title": "tac preserves an unterminated final file record",
    "command": "tac input-multi.txt",
    "stdout": "ba\n"
  },
  {
    "title": "tac preserves an unterminated final stdin record",
    "command": "tac",
    "stdin": "a\nb",
    "stdout": "ba\n"
  },
  {
    "title": "tac preserves a single unterminated file record",
    "command": "tac input-single.txt",
    "stdout": "a"
  },
  {
    "title": "tac preserves a single unterminated stdin record",
    "command": "tac",
    "stdin": "a",
    "stdout": "a"
  },
  {
    "title": "tac reverses terminated file records",
    "command": "tac input-terminated.txt",
    "stdout": "b\na\n"
  },
  {
    "title": "tac reverses terminated stdin records",
    "command": "tac",
    "stdin": "a\nb\n",
    "stdout": "b\na\n"
  },
  {
    "title": "tac preserves an empty file",
    "command": "tac input-empty.txt",
    "stdout": ""
  },
  {
    "title": "tac preserves empty batch stdin",
    "command": "tac",
    "stdin": "",
    "stdout": ""
  }
];

for (const query of cases) test(query.title, async t => {
  const { work, runtime } = await fixture(t);
  for (const input of inputs) await fs.writeFile(join(work, input.name), input.data, 'utf8');
  const expectedEntries = inputs.map(input => input.name).sort();
  assert.deepEqual((await fs.readdir(work)).sort(), expectedEntries);
  for (const input of inputs) assert.deepEqual(await fs.readFile(join(work, input.name)), Buffer.from(input.data));
  assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
  const options = { cwd: work };
  if (Object.hasOwn(query, 'stdin')) options.stdio = {
    stdin: { data: query.stdin }, stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 },
  };
  await assertCommand(runtime, ['bash', '-c', query.command], {
    stdout: Buffer.from(query.stdout), stderr: Buffer.from(query.stderr ?? ''), exitCode: query.exitCode ?? 0,
  }, options);
  assert.deepEqual((await fs.readdir(work)).sort(), expectedEntries);
  for (const input of inputs) assert.deepEqual(await fs.readFile(join(work, input.name)), Buffer.from(input.data), query.command);
  assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
});
