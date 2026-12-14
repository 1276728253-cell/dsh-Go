import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';

// Early pruning must obey the same OR short circuit as normal evaluation.
// A prune already reached on the left remains effective even if it later fails.
const cases = [
  ['does not prune an unreachable branch after a print action',
    'find tree -print -o -name skip -prune',
    'tree\ntree/skip\ntree/skip/keep.txt\n'],
  ['does not prune an unreachable branch after a true predicate',
    'find tree -name skip -o \\( -name skip -prune -o -print \\)',
    'tree\ntree/skip/keep.txt\n'],
  ['keeps ordinary directory exclusion and printing',
    'find tree -name skip -prune -o -print', 'tree\n'],
  ['allows right-branch pruning after a false predicate',
    'find tree -name other -o \\( -name skip -prune -o -print \\)', 'tree\n'],
  ['retains pruning when a later left predicate is false',
    'find tree \\( -name skip -prune -name other \\) -o -print', 'tree\ntree/skip\n'],
];

for (const [name, command, expected] of cases) {
  test(`find ${name}`, async t => {
    if (process.env.DSH_GO_OHOS_SIM_PLATFORM === 'openharmony') {
      assert.equal(process.platform, 'openharmony');
      assert.equal(typeof globalThis.WebAssembly, 'undefined');
      assert.ok(process.execArgv.includes('--jitless'));
    }
    const root = await mkdtemp(join(tmpdir(), 'ohos-find-prune-'));
    const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
    let runtime;
    t.after(async () => {
      try { await runtime?.dispose(); }
      finally { await rm(root, { recursive: true, force: true }); }
    });
    const tree = join(work, 'tree'), skip = join(tree, 'skip'), leaf = join(skip, 'keep.txt');
    await mkdir(skip, { recursive: true }); await mkdir(temporaryRoot);
    await writeFile(leaf, 'leaf\n');
    runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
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
    assert.deepEqual(await readdir(work), ['tree']);
    assert.deepEqual(await readdir(tree), ['skip']);
    assert.deepEqual(await readdir(skip), ['keep.txt']);
    assert.deepEqual(await readFile(leaf), Buffer.from('leaf\n'), 'file unchanged');
    t.diagnostic(JSON.stringify({ command, stdoutHex: Buffer.from(stdout.bytes).toString('hex'),
      node: process.version, platform: process.platform, webAssembly: typeof globalThis.WebAssembly }));
    assert.deepEqual(Buffer.from(stdout.bytes), Buffer.from(expected));
  });
}
