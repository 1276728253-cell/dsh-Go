import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// A finite list converts spaces only through its last explicit tab stop.
const cases = [
  ['keeps the remainder of a run crossing the last stop', '-a -t 4,8', '            Z\n', '\t\t    Z\n'],
  ['keeps spaces after an existing tab at the last stop', '-a -t 3,7', 'ABCDEFG\t    Z\n', 'ABCDEFG\t    Z\n'],
  ['keeps conversion within an irregular list', '-a -t 3,7', '   A   Z\n', '\tA\tZ\n'],
  ['keeps a single repeating width', '-a -t 4', '            Z\n', '\t\t\tZ\n'],
  ['keeps conversion after an existing tab before the last stop', '-a -t 4,8', '\t    Z\n', '\t\tZ\n'],
];

for (const [name, options, input, expectedOut] of cases) {
  test(`unexpand list terminal stop: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-unexpand-list-terminal-stop-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const inputBytes = Buffer.from(input);
    await writeFile(join(work, 'input.txt'), inputBytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const command = `unexpand ${options} input.txt`;
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    const inputUnchanged = (await readFile(join(work, 'input.txt'))).equals(inputBytes);
    // Record complete results before checking the terminal-stop bytes.
    t.diagnostic(JSON.stringify({ command, exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, ['input.txt']); assert.equal(inputUnchanged, true);
    assert.deepEqual({ exitCode: result.exitCode, signal: result.signal, stdout: stdout.bytes, stderr: stderr.bytes },
      { exitCode: 0, signal: null, stdout: Buffer.from(expectedOut), stderr: Buffer.alloc(0) });
  });
}
