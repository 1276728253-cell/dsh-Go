import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

let root, work, runtime;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'ohos-sort-stdin-'));
  work = join(root, 'work');
  const temp = join(root, 'temp');
  await mkdir(work);
  await mkdir(temp);
  await writeFile(join(work, 'stdin.txt'), 'c\na\n');
  await writeFile(join(work, 'file.txt'), 'b\n');
  await writeFile(join(work, '-'), 'd\n');
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot: temp });
});
after(async () => {
  try { await runtime?.dispose(); }
  finally { if (root) await rm(root, { recursive: true, force: true }); }
});

const cases = [
  ['sort includes explicit stdin before a file', 'sort - file.txt < stdin.txt', 'a\nb\nc\n'],
  ['sort includes stdin once after a file', 'sort file.txt - - < stdin.txt', 'a\nb\nc\n'],
  ['sort consumes repeated stdin operands once', 'sort - - < stdin.txt', 'a\nc\n'],
  ['sort file operands do not imply stdin', 'sort file.txt < stdin.txt', 'b\n'],
  ['sort keeps repeated ordinary dash-named files', 'sort ./- ./- < stdin.txt', 'd\nd\n'],
];

for (const [name, command, expected] of cases) {
  test(name, async t => {
    const handle = runtime.spawn({
      argv: ['bash', '-c', command], cwd: work,
      env: { LC_ALL: 'C', LANG: 'C' }, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } },
    });
    const result = await handle.done;
    assert.equal(await handle.waitForExit(), true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.signal, null);
    const stdout = handle.collected.stdout.snapshot();
    const stderr = handle.collected.stderr.snapshot();
    assert.equal(stdout.bytes.length, stdout.totalBytes);
    assert.equal(stderr.bytes.length, stderr.totalBytes);
    assert.deepEqual(stderr.bytes, Buffer.alloc(0));
    assert.equal(runtime.live.size, 0);
    assert.equal(runtime.prepared.size, 0);
    t.diagnostic(JSON.stringify({ command, stdoutHex: stdout.bytes.toString('hex') }));
    assert.deepEqual(stdout.bytes, Buffer.from(expected));
  });
}
