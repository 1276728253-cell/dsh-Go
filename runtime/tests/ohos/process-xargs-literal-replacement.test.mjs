import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// Four two-byte ASCII items: dollar+ampersand, dollars, dollar+backtick,
// dollar+apostrophe. They are ordinary printf arguments, never shell source.
const specialInput = '242600242400246000242700';
const cases = [
  ['preserves literal replacement characters', "xargs -0 -I '{}' printf '%s\\n' 'L{}R'",
    specialInput, '4c2426520a4c2424520a4c2460520a4c2427520a'],
  ['keeps ordinary repeated placeholders', "xargs -0 -I '{}' printf '%s\\n' '{}-{}'",
    '616200', '61622d61620a'],
  ['keeps arguments without replacement mode', "xargs -0 printf '%s\\n'",
    specialInput, '24260a24240a24600a24270a'],
];

for (const [name, command, inputHex, expectedHex] of cases) {
  test(`xargs literal replacement: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-xargs-literal-replacement-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const input = Buffer.from(inputHex, 'hex'), script = `${command} < input.txt`;
    await writeFile(join(work, 'input.txt'), input);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', script], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    const inputUnchanged = (await readFile(join(work, 'input.txt'))).equals(input);
    // Complete output, input and resource checks precede the semantic comparison.
    t.diagnostic(JSON.stringify({ command: script, inputHex: input.toString('hex'),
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
