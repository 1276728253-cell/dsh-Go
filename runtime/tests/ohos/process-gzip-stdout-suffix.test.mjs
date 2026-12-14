import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync, gunzipSync } from 'node:zlib';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const payload = Buffer.from([0, 1, 127, 128, 255, 10, 65, 0]);
const files = {
  payload: gzipSync(payload), 'plain.gz': payload, plain: payload,
  'invalid.gz': Buffer.from('not gzip\n'),
};
const cases = [
  ['zcat reads gzip bytes without a suffix', 'zcat payload'],
  ['gunzip stdout reads gzip bytes without a suffix', 'gunzip -c payload'],
  ['gzip stdout compresses a suffixed input', 'gzip -c plain.gz', true],
  ['keeps ordinary gzip stdout', 'gzip -c plain', true],
  ['keeps inplace compression suffix rejection', 'gzip plain.gz', false, 1,
    'gzip: plain.gz already has .gz suffix -- unchanged\n'],
  ['keeps inplace decompression suffix rejection', 'gunzip payload', false, 1,
    'gunzip: payload: unknown suffix -- ignored\n'],
  ['keeps stdout format rejection', 'zcat invalid.gz', false, 1,
    'zcat: invalid.gz: not in gzip format\n'],
];

for (const [name, command, compressed = false, code = 0, error = ''] of cases) {
  test(`gzip stdout suffix: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-gzip-stdout-suffix-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [path, bytes] of Object.entries(files)) await writeFile(join(work, path), bytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    let inputUnchanged = true;
    for (const [path, bytes] of Object.entries(files)) inputUnchanged &&= (await readFile(join(work, path))).equals(bytes);
    // Capture complete binary streams and resource state before behavior assertions.
    t.diagnostic(JSON.stringify({ command, exitCode: result.exitCode, signal: result.signal,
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
      { exitCode: code, signal: null, stderr: Buffer.from(error) });
    const output = compressed ? gunzipSync(stdout.bytes) : stdout.bytes;
    assert.deepEqual(output, code === 0 ? payload : Buffer.alloc(0));
  });
}
