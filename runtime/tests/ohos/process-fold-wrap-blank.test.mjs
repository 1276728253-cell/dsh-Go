import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// A blank carried to the next line remains available for a later space break.
// Byte mode isolates tab tracking from display-column calculations.
const cases = [
  ['tracks a blank carried through a hard break',
    'abc def\n', '-s -w 3', 'abc\n \ndef\n'],
  ['tracks a blank carried through a soft break',
    'a bc de\n', '-s -w 4', 'a \nbc \nde\n'],
  ['tracks a wrapped tab in byte mode',
    'abc\tdef\n', '-s -b -w 3', 'abc\n\t\ndef\n'],
  ['keeps hard breaks without space mode',
    'abc def\n', '-w 3', 'abc\n de\nf\n'],
  ['preserves a normally tracked blank',
    'ab cde\n', '-s -w 4', 'ab \ncde\n'],
  ['preserves a carried tab in column mode',
    'abc\tdef\n', '-s -w 3', 'abc\n\t\ndef\n'],
];

for (const [name, input, options, expected] of cases) {
  test(`fold ${name}`, async t => {
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert.ok(process.execArgv.includes('--jitless'));
    }
    const root = await mkdtemp(join(tmpdir(), 'ohos-fold-blank-'));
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
