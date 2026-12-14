import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const files = {
  'a.txt': 'z',
  'b.txt': 'a\n',
  'terminated.txt': 'z\n',
  'empty.txt': '',
  'ten.txt': '10',
  'two.txt': '2\n',
};

// Each ordinary file contributes complete records, including its final nonempty
// record at EOF. Empty files and existing line endings add no extra records.
const cases = [
  ['keeps records separate across mixed file endings',
    'sort empty.txt a.txt empty.txt b.txt a.txt empty.txt', 'a\nz\nz\n'],
  ['compares numeric records after file boundaries are preserved',
    'sort -n ten.txt two.txt', '2\n10\n'],
  ['deduplicates whole records from repeated ordinary files',
    'sort -u a.txt b.txt a.txt', 'a\nz\n'],
  ['retains existing line endings without adding empty records',
    'sort terminated.txt empty.txt b.txt', 'a\nz\n'],
  ['empty files contribute no records',
    'sort empty.txt empty.txt', ''],
  ['read failure retains the diagnostic and emits no partial output',
    'sort a.txt missing.txt b.txt', '', 'sort: missing.txt: No such file or directory\n', 1],
];

for (const [name, command, expected, expectedStderr = '', exitCode = 0] of cases) {
  test(`sort ${name}`, async t => {
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert.ok(process.execArgv.includes('--jitless'));
    }
    const root = await mkdtemp(join(tmpdir(), 'ohos-sort-records-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
    let runtime;
    t.after(async () => {
      try { await runtime?.dispose(); }
      finally { await rm(root, { recursive: true, force: true }); }
    });
    await mkdir(work); await mkdir(temporaryRoot);
    for (const [filename, contents] of Object.entries(files)) {
      await writeFile(join(work, filename), contents);
    }
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
    const handle = runtime.spawn({
      argv: ['bash', '-c', command], cwd: work, env: { LC_ALL: 'C', LANG: 'C' }, graceMs: 200,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } },
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; handle.terminate(); }, 10000);
    let outcome;
    try {
      outcome = await handle.done;
      assert.equal(await handle.waitForExit(), true, 'worker exited');
    } finally { clearTimeout(timer); }
    assert.equal(timedOut, false, 'command completed before timeout');
    assert.equal(outcome.exitCode, exitCode);
    assert.equal(outcome.signal, null);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    assert.equal(stdout.bytes.length, stdout.totalBytes, 'complete stdout retained');
    assert.equal(stderr.bytes.length, stderr.totalBytes, 'complete stderr retained');
    assert.deepEqual(Buffer.from(stderr.bytes), Buffer.from(expectedStderr));
    assert.equal(runtime.live.size, 0);
    assert.equal(runtime.prepared.size, 0);
    assert.deepEqual((await readdir(work)).sort(), Object.keys(files).sort());
    for (const [filename, contents] of Object.entries(files)) {
      assert.deepEqual(await readFile(join(work, filename)), Buffer.from(contents), `${filename} unchanged`);
    }
    t.diagnostic(JSON.stringify({ command, stdoutHex: Buffer.from(stdout.bytes).toString('hex'),
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.deepEqual(Buffer.from(stdout.bytes), Buffer.from(expected));
  });
}
