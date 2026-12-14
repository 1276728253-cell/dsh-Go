import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// Repeated "-" operands share the same finite stdin batch.
// An explicit "./-" path keeps ordinary file semantics.
const stdin = 'abcdef\n';
const files = { '-': 'file\n', 'left.txt': 'L\n', 'right.txt': 'R\n' };
const cases = [
  ['reads an explicit stdin operand',
    'fold -w 3 -', 'abc\ndef\n'],
  ['keeps stdin between ordinary file operands',
    'fold -w 3 left.txt - right.txt', 'L\nabc\ndef\nR\n'],
  ['consumes repeated stdin operands once',
    'fold -w 3 - -', 'abc\ndef\n'],
  ['reads repeated explicit file paths separately',
    'fold -w 3 ./- ./-', 'fil\ne\nfil\ne\n'],
  ['preserves implicit stdin',
    'fold -w 3', 'abc\ndef\n'],
];

for (const [name, command, expected] of cases) {
  test(`fold ${name}`, async t => {
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert.ok(process.execArgv.includes('--jitless'));
    }
    const root = await mkdtemp(join(tmpdir(), 'ohos-fold-stdin-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
    let runtime;
    t.after(async () => {
      try { await runtime?.dispose(); }
      finally { await rm(root, { recursive: true, force: true }); }
    });
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [filename, text] of Object.entries(files)) await writeFile(join(work, filename), text);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({
      argv: ['bash', '-c', command], cwd: work, env: { LC_ALL: 'C', LANG: 'C' }, graceMs: 200,
      stdio: { stdin: { data: stdin }, stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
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
    assert.deepEqual((await readdir(work)).sort(), ['-', 'left.txt', 'right.txt']);
    for (const [filename, text] of Object.entries(files)) {
      assert.deepEqual(await readFile(join(work, filename)), Buffer.from(text), `${filename} unchanged`);
    }
    t.diagnostic(JSON.stringify({ command, stdinHex: Buffer.from(stdin).toString('hex'),
      stdoutHex: Buffer.from(stdout.bytes).toString('hex'), node: process.version,
      platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.deepEqual(Buffer.from(stdout.bytes), Buffer.from(expected));
  });
}
