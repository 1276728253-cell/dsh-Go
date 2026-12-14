import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// LIST selects source positions once, in source order; equal character values
// at different positions remain distinct. Character positions stay code points.
const cases = [
  ['sorts reversed character positions', '-c 3,1', 'abcd\n', 'ac\n'],
  ['unites overlapping character ranges', '-c 2-4,1-3', 'abcd\n', 'abcd\n'],
  ['deduplicates positions rather than values', '-c 2,1,2', 'aab\n', 'aa\n'],
  ['keeps ascending Unicode code-point ranges', '-c 2-3', 'A🙂BC\n', '🙂B\n'],
  ['preserves ordinary field selection', '-d : -f 1,3', 'a:b:c\n', 'a:c\n'],
];

for (const [name, options, text, expected] of cases) {
  test(`cut ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-cut-order-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const input = Buffer.from(text), path = join(work, 'input.txt');
    await writeFile(path, input);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const command = `cut ${options} input.txt`;
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done;
    assert.equal(result.exitCode, 0); assert.equal(result.signal, null);
    assert.equal(await handle.waitForExit(t.signal), true);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    assert.equal(stdout.totalBytes, stdout.bytes.length);
    assert.equal(handle.collected.stdout.readFrom(0).lossy, false);
    assert.equal(stderr.totalBytes, 0); assert.equal(stderr.bytes.length, 0);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(await readdir(work), ['input.txt']);
    assert.deepEqual(await readFile(path), input);
    t.diagnostic(JSON.stringify({ command, inputHex: input.toString('hex'),
      stdoutHex: stdout.bytes.toString('hex'), node: process.version,
      platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.deepEqual(stdout.bytes, Buffer.from(expected));
  });
}
