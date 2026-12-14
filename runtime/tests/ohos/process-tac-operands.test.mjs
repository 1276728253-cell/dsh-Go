import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const files = {
  'a.txt': Buffer.from('a\nb'),
  'b.txt': Buffer.from('c\nd\n'),
  'first.txt': Buffer.from('甲\n乙'),
  'last.txt': Buffer.from('丙\n丁\n'),
  'stdin.bin': Buffer.from('ff0afe', 'hex'),
};
// Each operand keeps its own record terminators. File text and pipe bytes
// have different carriers; the second '-' sees the already consumed pipe.
const cases = [
  ['reverses each file in operand order', 'tac a.txt b.txt',
    Buffer.from('ba\nd\nc\n'), 0, '', 'ignore'],
  ['combines Unicode files and pipe bytes once', 'cat stdin.bin | tac first.txt - last.txt -',
    Buffer.concat([Buffer.from('乙甲\n'), Buffer.from('feff0a', 'hex'), Buffer.from('丁\n丙\n')]),
    0, '', 'ignore'],
  ['continues after a missing file', 'tac missing.txt b.txt',
    Buffer.from('d\nc\n'), 1, 'tac: missing.txt: No such file or directory\n', 'ignore'],
  ['keeps the single-file path', 'tac a.txt', Buffer.from('ba\n'), 0, '', 'ignore'],
  ['keeps implicit stdin unterminated', 'tac', Buffer.from('a'), 0, '', { data: 'a' }],
];

for (const [name, command, expected, exitCode, error, stdin] of cases) {
  test(`tac operands: ${name}`, { timeout: 10000 }, async t => {
    let root, runtime;
    t.after(async () => {
      try { await runtime?.dispose(); }
      finally { if (root) await rm(root, { recursive: true, force: true }); }
    });
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert(process.execArgv.includes('--jitless'));
    }
    root = await mkdtemp(join(tmpdir(), 'ohos-tac-operands-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [path, bytes] of Object.entries(files)) await writeFile(join(work, path), bytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin, stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done;
    assert.equal(result.exitCode, exitCode); assert.equal(result.signal, null);
    assert.equal(await handle.waitForExit(t.signal), true);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    assert.equal(stdout.totalBytes, stdout.bytes.length);
    assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(handle.collected.stdout.readFrom(0).lossy, false);
    assert.equal(handle.collected.stderr.readFrom(0).lossy, false);
    assert.deepEqual(stderr.bytes, Buffer.from(error));
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual((await readdir(work)).sort(), Object.keys(files).sort());
    for (const [path, bytes] of Object.entries(files)) assert.deepEqual(await readFile(join(work, path)), bytes);
    t.diagnostic(JSON.stringify({ command, stdoutHex: stdout.bytes.toString('hex'),
      expectedHex: expected.toString('hex'), node: process.version,
      platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.deepEqual(stdout.bytes, expected);
  });
}
