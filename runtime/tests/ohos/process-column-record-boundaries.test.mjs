import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// EOF ends each file's last record, even when that file has no trailing LF.
const cases = [
  ['keeps file records separate in table mode', 'column -t a.txt b.txt',
    { 'a.txt': 'a b', 'b.txt': 'c d\n' }, 'a  b\nc  d\n'],
  ['keeps fields separate in fill mode', 'column a.txt b.txt',
    { 'a.txt': 'a b', 'b.txt': 'c d\n' }, 'a  b  c  d\n'],
  ['keeps files with existing record terminators', 'column -t a.txt b.txt',
    { 'a.txt': 'a b\n', 'b.txt': 'c d\n' }, 'a  b\nc  d\n'],
  ['keeps empty files around an unterminated record', 'column -t empty.txt a.txt empty.txt',
    { 'empty.txt': '', 'a.txt': 'a b' }, 'a  b\n'],
];

for (const [name, command, files, expectedOut] of cases) {
  test('column file record boundaries: ' + name, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-column-record-boundaries-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const inputs = Object.entries(files).map(([filename, content]) => [filename, Buffer.from(content)]);
    for (const [filename, bytes] of inputs) await writeFile(join(work, filename), bytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort(), inputUnchanged = {};
    for (const [filename, bytes] of inputs) inputUnchanged[filename] = (await readFile(join(work, filename))).equals(bytes);
    // Preserve actual terminal and collector results before the output assertion.
    t.diagnostic(JSON.stringify({ command, exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, inputs.map(([filename]) => filename).sort());
    assert.deepEqual(inputUnchanged, Object.fromEntries(inputs.map(([filename]) => [filename, true])));
    assert.equal(result.exitCode, 0); assert.equal(result.signal, null);
    assert.deepEqual(stderr.bytes, Buffer.alloc(0));
    assert.deepEqual(stdout.bytes, Buffer.from(expectedOut));
  });
}
