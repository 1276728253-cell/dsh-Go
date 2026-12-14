import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// A soft break changes the origin of the retained suffix. Backspace cannot
// move left of column zero, and the pending character may still need a break.
const cases = [
  ['recomputes the retained suffix after a space break',
    ' \babc\n', '-s -w 2', ' \n\bab\nc\n'],
  ['keeps a leading backspace at column zero',
    '\babc\n', '-w 2', '\bab\nc\n'],
  ['keeps backspace from column one without space breaking',
    ' \babc\n', '-w 2', ' \bab\nc\n'],
  ['counts backspace as one byte in byte mode',
    ' \babc\n', '-b -s -w 2', ' \n\ba\nbc\n'],
  ['preserves an ordinary space break and its exact-width suffix',
    'a bc\n', '-s -w 2', 'a \nbc\n'],
];

for (const [name, input, options, expected] of cases) {
  test(`fold ${name}`, async t => {
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert.ok(process.execArgv.includes('--jitless'));
    }
    const root = await mkdtemp(join(tmpdir(), 'ohos-fold-columns-'));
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
