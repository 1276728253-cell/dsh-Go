import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

const files = {
  'a.txt': 'left\tA',
  'b.txt': 'right\tB\n',
  'terminated.txt': 'left\tA\n',
  'empty.txt': '',
};

// EOF closes a file's last record; an empty file contributes no record.
// Only ordinary file operands are used: stdin consumption is a separate contract.
const cases = [
  ['fields keep records separate across mixed file endings',
    'cut -f2 empty.txt a.txt empty.txt b.txt a.txt empty.txt', 'A\nB\nA\n'],
  ['ASCII characters keep records separate across mixed file endings',
    'cut -c 1 empty.txt a.txt empty.txt b.txt a.txt empty.txt', 'l\nr\nl\n'],
  ['repeated ordinary files retain their unterminated records',
    'cut -f2 a.txt a.txt', 'A\nA\n'],
  ['empty files contribute no output records',
    'cut -f2 empty.txt empty.txt', ''],
  ['existing line endings and empty files add no extra records',
    'cut -f2 terminated.txt empty.txt terminated.txt', 'A\nA\n'],
];

for (const [name, command, expected] of cases) {
  test(`cut ${name}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'ohos-cut-records-'));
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
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.signal, null);
    const stdout = handle.collected.stdout.snapshot(), stderr = handle.collected.stderr.snapshot();
    assert.equal(stdout.bytes.length, stdout.totalBytes, 'complete stdout retained');
    assert.equal(stderr.bytes.length, stderr.totalBytes, 'complete stderr retained');
    assert.deepEqual(Buffer.from(stderr.bytes), Buffer.alloc(0));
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
