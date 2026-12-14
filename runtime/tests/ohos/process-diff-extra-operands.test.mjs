import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const files = { 'a.txt': Buffer.from('x\n'), 'same.txt': Buffer.from('x\n'), 'other.txt': Buffer.from('y\n') };
const cases = [
  ['rejects a third operand after equal files', 'diff -q a.txt same.txt other.txt',
    '', "diff: extra operand 'other.txt'\n", 2],
  ['rejects a third operand after different files', 'diff -q a.txt other.txt same.txt',
    '', "diff: extra operand 'same.txt'\n", 2],
  ['keeps two equal files successful', 'diff -q a.txt same.txt', '', '', 0],
  ['keeps the two-file difference result', 'diff -q a.txt other.txt',
    'Files a.txt and other.txt differ\n', '', 1],
  ['keeps a missing-file error', 'diff -q missing.txt other.txt',
    '', 'diff: missing.txt: No such file or directory\n', 2],
];

for (const [name, command, expectedOut, expectedErr, exitCode] of cases) {
  test(`diff extra operands: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-diff-operands-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [path, bytes] of Object.entries(files)) await writeFile(join(work, path), bytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    let inputUnchanged = true;
    for (const [path, bytes] of Object.entries(files)) inputUnchanged &&= (await readFile(join(work, path))).equals(bytes);
    // Record the actual exit and both byte streams before any expected-result assertion.
    t.diagnostic(JSON.stringify({ command, exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, Object.keys(files).sort()); assert.equal(inputUnchanged, true);
    assert.deepEqual({ exitCode: result.exitCode, signal: result.signal, stdout: stdout.bytes, stderr: stderr.bytes },
      { exitCode, signal: null, stdout: Buffer.from(expectedOut), stderr: Buffer.from(expectedErr) });
  });
}
