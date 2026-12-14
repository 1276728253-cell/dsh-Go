import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const fixtures = [
  ['a.txt', '410a610a'], ['b.txt', '420a620a'], ['c.txt', '430a630a'],
  ['d.txt', '440a640a'], ['e.txt', '450a650a'], ['f.txt', '460a660a'],
  ['g.txt', '470a670a'],
];
// Empty separators keep their cyclic slot; each output record restarts the list.
const cases = [
  ['decodes supported pairs once and cycles empty separators', '5c745c6e5c5c5c302c',
    '4109420a435c44452c4609470a6109620a635c64652c6609670a'],
  ['keeps ordinary cyclic delimiters', '2c3a',
    '412c423a432c443a452c463a470a612c623a632c643a652c663a670a'],
  ['keeps an empty delimiter list', '',
    '414243444546470a616263646566670a'],
];

for (const [name, delimiterHex, expectedHex] of cases) {
  test('paste delimiter escapes: ' + name, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-paste-delimiter-escapes-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [file, hex] of fixtures) await writeFile(join(work, file), Buffer.from(hex, 'hex'));
    const delimiter = Buffer.from(delimiterHex, 'hex').toString('ascii');
    const command = "paste -d '" + delimiter + "' " + fixtures.map(([file]) => file).join(' ');
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    const inputHex = Object.fromEntries(await Promise.all(fixtures.map(async ([file]) =>
      [file, (await readFile(join(work, file))).toString('hex')])));
    const inputsUnchanged = fixtures.every(([file, hex]) => inputHex[file] === hex);
    // Complete stream, input and resource assertions precede stdout semantics.
    t.diagnostic(JSON.stringify({ command, delimiterHex, inputHex, stdin: 'ignore',
      exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, inputsUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, fixtures.map(([file]) => file)); assert.equal(inputsUnchanged, true);
    assert.deepEqual({ exitCode: result.exitCode, signal: result.signal, stderr: stderr.bytes },
      { exitCode: 0, signal: null, stderr: Buffer.alloc(0) });
    assert.deepEqual(stdout.bytes, Buffer.from(expectedHex, 'hex'));
  });
}
