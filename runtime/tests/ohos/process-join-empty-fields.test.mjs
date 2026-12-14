import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const cases = [
  ['fills empty fields in default output', '-t , -e NA', '1,,left\n', '1,right,\n', '1,NA,left,right,NA\n'],
  ['fills empty selected fields', '-t , -e NA -o 1.2,2.2', '1,\n', '1,\n', 'NA,NA\n'],
  ['fills a missing join field', '-1 2 -2 2 -e NA', 'left\n', 'right\n', 'NA left right\n'],
  ['fills the existing field-zero selectors', '-t , -e NA -o 1.0,1.2,2.0,2.2', ',left\n', ',right\n', 'NA,left,NA,right\n'],
  ['keeps empty fields without a filler', '-t ,', '1,,left\n', '1,right,\n', '1,,left,right,\n'],
  ['keeps absent fields on an unpaired line', '-t , -a 1 -e NA -o 1.1,1.2,2.2', '1,left\n', '', '1,left,NA\n'],
  ['keeps nonempty source key spelling', '-t , -i -e NA', 'Key,left\n', 'key,right\n', 'Key,left,right\n'],
];

for (const [name, options, left, right, expectedOut] of cases) {
  test(`join empty fields: ${name}`, { timeout: 10000 }, async t => {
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
    root = await mkdtemp(join(tmpdir(), 'ohos-join-empty-fields-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temp');
    await mkdir(work); await mkdir(temporaryRoot);
    const leftBytes = Buffer.from(left), rightBytes = Buffer.from(right);
    await writeFile(join(work, 'left.txt'), leftBytes);
    await writeFile(join(work, 'right.txt'), rightBytes);
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const command = `join ${options} left.txt right.txt`;
    const handle = runtime.spawn({ argv: ['bash', '-c', command], cwd: work,
      env: { LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, signal: t.signal, graceMs: 100,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256 }, stderr: { maxBytes: 256 } } });
    const result = await handle.done, exited = await handle.waitForExit(t.signal);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    const stdoutLossy = handle.collected.stdout.readFrom(0).lossy;
    const stderrLossy = handle.collected.stderr.readFrom(0).lossy;
    const names = (await readdir(work)).sort();
    const leftUnchanged = (await readFile(join(work, 'left.txt'))).equals(leftBytes);
    const rightUnchanged = (await readFile(join(work, 'right.txt'))).equals(rightBytes);
    t.diagnostic(JSON.stringify({ command, exitCode: result.exitCode, signal: result.signal,
      stdoutHex: stdout.bytes.toString('hex'), stderrHex: stderr.bytes.toString('hex'),
      stdoutTotal: stdout.totalBytes, stderrTotal: stderr.totalBytes, stdoutLossy, stderrLossy,
      exited, live: runtime.live.size, prepared: runtime.prepared.size, names, leftUnchanged, rightUnchanged,
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.equal(exited, true);
    assert.equal(stdout.totalBytes, stdout.bytes.length); assert.equal(stderr.totalBytes, stderr.bytes.length);
    assert.equal(stdoutLossy, false); assert.equal(stderrLossy, false);
    assert.equal(runtime.live.size, 0); assert.equal(runtime.prepared.size, 0);
    assert.deepEqual(names, ['left.txt', 'right.txt']);
    assert.equal(leftUnchanged, true); assert.equal(rightUnchanged, true);
    assert.deepEqual({ exitCode: result.exitCode, signal: result.signal, stdout: stdout.bytes, stderr: stderr.bytes },
      { exitCode: 0, signal: null, stdout: Buffer.from(expectedOut), stderr: Buffer.alloc(0) });
  });
}
