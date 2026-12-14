import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// A tab that starts the next line must use that line's column origin.
// Its width computed on the preceding line cannot be reused.
const cases = [
  ['recomputes tab width at a hard break',
    'abcdefghij\tABCD\n', '-w 10', 'abcdefghij\n\tAB\nCD\n'],
  ['recomputes tab width at a hard break with space breaking',
    'ab\tX\n', '-s -w 7', 'ab\n\t\nX\n'],
  ['counts a wrapped tab as one byte in byte mode',
    'abcdefghij\tABCD\n', '-b -w 10', 'abcdefghij\n\tABCD\n'],
  ['preserves a tab when the line fits the selected width',
    'abcdefghij\tABCD\n', '-w 20', 'abcdefghij\tABCD\n'],
  ['preserves hard wrapping of ordinary characters',
    'abcdefghijABCD\n', '-w 10', 'abcdefghij\nABCD\n'],
];

for (const [name, input, options, expected] of cases) {
  test(`fold ${name}`, async t => {
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert.ok(process.execArgv.includes('--jitless'));
    }
    const root = await mkdtemp(join(tmpdir(), 'ohos-fold-hardwrap-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
    let runtime;
    t.after(async () => {
      try { await runtime?.dispose(); }
      finally { await rm(root, { recursive: true, force: true }); }
    });
    await mkdir(work); await mkdir(temporaryRoot);
    const filename = join(work, 'input.txt');
    await writeFile(filename, input);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const command = `fold ${options} input.txt`;
    const handle = runtime.spawn({
      argv: ['bash', '-c', command], cwd: work, env: { LC_ALL: 'C', LANG: 'C' }, graceMs: 200,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; handle.terminate(); }, 10000);
    let outcome;
    try {
      outcome = await handle.done;
      assert.equal(await handle.waitForExit(), true, 'worker exited');
    } finally { clearTimeout(timer); }
    assert.equal(timedOut, false, 'command completed before timeout');
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.signal, null);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    assert.equal(stdout.bytes.length, stdout.totalBytes, 'complete stdout retained');
    assert.equal(stderr.bytes.length, stderr.totalBytes, 'complete stderr retained');
    assert.deepEqual(Buffer.from(stderr.bytes), Buffer.alloc(0));
    assert.equal(runtime.live.size, 0);
    assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(await readdir(work), ['input.txt']);
    assert.deepEqual(await readFile(filename), Buffer.from(input), 'input unchanged');
    t.diagnostic(JSON.stringify({ command, inputHex: Buffer.from(input).toString('hex'),
      stdoutHex: Buffer.from(stdout.bytes).toString('hex'), node: process.version,
      platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.deepEqual(Buffer.from(stdout.bytes), Buffer.from(expected));
  });
}
