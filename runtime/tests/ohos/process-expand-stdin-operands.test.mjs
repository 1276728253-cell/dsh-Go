import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const stdin = 'a\tb\n';
const files = {
  '-': Buffer.from('f\tg\n'), 'left.txt': Buffer.from('L\n'), 'right.txt': Buffer.from('R\n'),
};
const cases = [
  ['reads stdin at a single marker', 'expand -', 'a       b\n'],
  ['keeps stdin between ordinary files', 'expand left.txt - right.txt', 'L\na       b\nR\n'],
  ['consumes repeated stdin only once', 'expand - -', 'a       b\n'],
  ['keeps repeated ordinary dash paths', 'expand ./- ./-', 'f       g\nf       g\n'],
  ['keeps implicit stdin', 'expand', 'a       b\n'],
];

for (const [name, command, expectedOut] of cases) {
  test(`expand stdin operands: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-expand-stdin-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [path, bytes] of Object.entries(files)) await writeFile(join(work, path), bytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: { data: stdin }, stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    let inputUnchanged = true;
    for (const [path, bytes] of Object.entries(files)) inputUnchanged &&= (await readFile(join(work, path))).equals(bytes);
    // Capture streams and resource state before comparing the selected input's output.
    t.diagnostic(JSON.stringify({ command, stdinHex: Buffer.from(stdin).toString('hex'),
      exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, Object.keys(files).sort()); assert.equal(inputUnchanged, true);
    assert.deepEqual({ exitCode: result.exitCode, signal: result.signal, stderr: stderr.bytes },
      { exitCode: 0, signal: null, stderr: Buffer.alloc(0) });
    assert.deepEqual(stdout.bytes, Buffer.from(expectedOut));
  });
}
