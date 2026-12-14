import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const input = Buffer.from('a\nA\nb\nB\n(?i)\n');
const cases = [
  ['keeps inline ignore-case above a trailing sensitive flag', ['-e', '(?i)a', '-s'], 'a\nA\n'],
  ['keeps inline sensitive above a trailing ignore-case flag', ['-e', '(?-i)a', '-i'], 'a\n'],
  ['keeps CLI precedence for multiple ordinary patterns', ['-i', '-e', 'a', '-e', 'B', '-s'], 'a\nB\n'],
  ['keeps fixed inline-looking text literal', ['-F', '-e', '(?i)', '-s'], '(?i)\n'],
  ['keeps a single inline flag without a conflict', ['-e', '(?i)a'], 'a\nA\n'],
];

for (const [name, args, expectedOut] of cases) {
  test(`rg inline case: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-rg-inline-case-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    await writeFile(join(work, 'input.txt'), input);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const argv = ['rg', ...args, 'input.txt'];
    const handle = runtime.spawn({ argv, cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    const inputUnchanged = (await readFile(join(work, 'input.txt'))).equals(input);
    // Capture complete streams and resource state before the behavior assertion.
    t.diagnostic(JSON.stringify({ argv, exitCode: result.exitCode, signal: result.signal,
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
