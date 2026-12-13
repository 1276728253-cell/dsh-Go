import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ohos-head-byte-suffix-'));
  let runtime;
  t.after(async () => {
    const errors = [];
    const cleanups = [
      async () => { await runtime?.dispose(); },
      async () => { if (runtime) assert.equal(runtime.live.size, 0); },
      async () => { if (runtime) assert.equal(runtime.prepared.size, 0); },
      async () => { await fs.rm(root, { recursive: true, force: true }); },
      async () => { await assert.rejects(fs.lstat(root), { code: 'ENOENT' }); },
    ];
    for (const cleanup of cleanups) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    for (const error of errors) t.diagnostic(String(error?.stack ?? error));
    if (errors.length) throw errors[0];
  });
  const work = join(root, 'work'), temporaryRoot = join(root, 'temporary');
  await fs.mkdir(work);
  await fs.mkdir(temporaryRoot);
  await fs.chmod(work, 0o755);
  await fs.writeFile(join(work, 'input.bin'), Buffer.from('0061c3a9ff0a', 'hex'));
  await fs.chmod(join(work, 'input.bin'), 0o644);
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot });
  return { work, runtime };
}

async function entry(path) {
  const stat = await fs.lstat(path, { bigint: true });
  const { mode, size, dev, ino, nlink, mtimeNs, ctimeNs } = stat;
  const result = {
    regular: stat.isFile(), directory: stat.isDirectory(), symbolicLink: stat.isSymbolicLink(),
    mode, size, dev, ino, nlink, mtimeNs, ctimeNs,
  };
  if (result.regular) result.content = await fs.readFile(path);
  if (result.directory) result.entries = (await fs.readdir(path)).sort();
  return result;
}

async function snapshot(work) {
  return {
    work: await entry(work),
    file: await entry(join(work, 'input.bin')),
  };
}

const cases = [
  {
    "title": "head long negative byte count removes a suffix by bytes",
    "command": "head --bytes=-3 input.bin",
    "stdoutHex": "0061c3"
  },
  {
    "title": "head compact negative byte count removes a suffix",
    "command": "head -c-2 input.bin",
    "stdoutHex": "0061c3a9"
  },
  {
    "title": "head negative zero byte count retains the whole input",
    "command": "head -c -0 input.bin",
    "stdoutHex": "0061c3a9ff0a"
  },
  {
    "title": "head negative byte count larger than input yields no bytes",
    "command": "head -c -99 input.bin",
    "stdoutHex": ""
  },
  {
    "title": "head positive byte count retains the prefix",
    "command": "head --bytes=+3 input.bin",
    "stdoutHex": "0061c3"
  },
  {
    "title": "head positive zero byte count still yields no bytes",
    "command": "head -c0 input.bin",
    "stdoutHex": ""
  },
  {
    "title": "tail positive byte count retains the suffix",
    "command": "tail -c2 input.bin",
    "stdoutHex": "ff0a"
  },
  {
    "title": "head rejects a whitespace-prefixed negative byte token with junk",
    "command": "head -c ' -2junk' input.bin",
    "stdoutHex": "",
    "exitCode": 1,
    "stderr": "head: invalid number of bytes\n"
  }
];

for (const query of cases) test(query.title, async t => {
  const { work, runtime } = await fixture(t);
  const before = await snapshot(work);
  assert.equal(before.work.directory, true);
  assert.equal(before.work.symbolicLink, false);
  assert.equal(before.work.mode & 0o7777n, 0o755n);
  assert.deepEqual(before.work.entries, ['input.bin']);
  assert.equal(before.file.regular, true);
  assert.equal(before.file.symbolicLink, false);
  assert.equal(before.file.mode & 0o7777n, 0o644n);
  assert.equal(before.file.size, 6n);
  assert.deepEqual(before.file.content, Buffer.from('0061c3a9ff0a', 'hex'));
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
  await assertCommand(runtime, ['bash', '-c', query.command], {
    exitCode: query.exitCode ?? 0,
    stdout: Buffer.from(query.stdoutHex, 'hex'),
    stderr: Buffer.from(query.stderr ?? '', 'utf8'),
  }, {
    cwd: work,
    env: { LC_ALL: 'C.UTF-8', LANG: 'C.UTF-8' },
  });
  assert.deepEqual(await snapshot(work), before, 'work and input remain unchanged');
  assert.equal(runtime.live.size, 0);
  assert.equal(runtime.prepared.size, 0);
});
