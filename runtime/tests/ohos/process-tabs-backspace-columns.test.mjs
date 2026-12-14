import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// Each input has both a positive-column BS and a zero-column BS after LF.
// Returning to column zero must not re-enter the leading-blanks mode.
const withTabs = '414208095a0a08095a0a';
const withSpaces = '414208202020202020205a0a0820202020202020205a0a';
const cases = [
  ['expands from the decremented column', 'expand input.txt', withTabs, withSpaces],
  ['unexpands from the decremented column', 'unexpand -a input.txt', withSpaces, withTabs],
  ['keeps default leading-only conversion', 'unexpand input.txt', withSpaces, withSpaces],
];

for (const [name, command, inputHex, expectedHex] of cases) {
  test(`tabs backspace columns: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-tabs-backspace-columns-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const input = Buffer.from(inputHex, 'hex');
    await writeFile(join(work, 'input.txt'), input);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    const inputUnchanged = (await readFile(join(work, 'input.txt'))).equals(input);
    // Complete output, input and resource checks precede the semantic comparison.
    t.diagnostic(JSON.stringify({ command, inputHex: input.toString('hex'), stdin: 'ignore',
      exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, ['input.txt']); assert.equal(inputUnchanged, true);
    assert.deepEqual({ exitCode: result.exitCode, signal: result.signal, stderr: stderr.bytes },
      { exitCode: 0, signal: null, stderr: Buffer.alloc(0) });
    assert.deepEqual(stdout.bytes, Buffer.from(expectedHex, 'hex'));
  });
}
