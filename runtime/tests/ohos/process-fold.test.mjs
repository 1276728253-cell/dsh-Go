import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

const input = Buffer.from('abc\rde\n');
let base, work, runtime, initial;

async function fileState() {
  const path = join(work, 'input.txt');
  const stat = await fs.lstat(path, { bigint: true });
  return {
    data: await fs.readFile(path), regular: stat.isFile(), mode: stat.mode,
    dev: stat.dev, ino: stat.ino, size: stat.size,
    mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
  };
}

before(async () => {
  base = await fs.mkdtemp(join(tmpdir(), 'ohos-process-test-'));
  work = join(base, '工作区');
  const temp = join(base, '临时');
  await fs.mkdir(work);
  await fs.mkdir(temp);
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot: temp });
  await fs.writeFile(join(work, 'input.txt'), input, { flag: 'wx', mode: 0o644 });
  await fs.chmod(join(work, 'input.txt'), 0o644);
  initial = await fileState();
  assert.equal(initial.regular, true);
  assert.equal(initial.mode & 0o7777n, 0o644n);
  assert.deepEqual(initial.data, input);
});

after(async () => {
  try { await runtime?.dispose(); }
  finally { if (base) await fs.rm(base, { recursive: true, force: true }); }
});

// CR resets the display column; byte mode continues counting the CR byte.
for (const [name, command, stdout] of [
  ['column width 4', 'fold -w 4 input.txt', 'abc\rde\n'],
  ['column width 3', 'fold -w 3 input.txt', 'abc\rde\n'],
  ['column width 2', 'fold -w 2 input.txt', 'ab\nc\rde\n'],
  ['byte width 4', 'fold -b -w 4 input.txt', 'abc\r\nde\n'],
  ['byte width 3', 'fold -b -w 3 input.txt', 'abc\n\rde\n'],
  ['wide column', 'fold -w 8 input.txt', 'abc\rde\n'],
]) {
  test(`fold carriage return: ${name}`, async t => {
    t.after(async () => {
      assert.deepEqual(await fileState(), initial, `${command}: input unchanged`);
      assert.deepEqual(await fs.readdir(work), ['input.txt']);
      assert.equal(runtime.live.size, 0);
      assert.equal(runtime.prepared.size, 0);
    });
    await assertCommand(runtime, ['bash', '-c', command], { stdout }, { cwd: work });
  });
}
