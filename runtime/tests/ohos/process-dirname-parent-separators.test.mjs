import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { VirtualSubprocessRuntime } from '../../ohos/process/runtime.mjs';
import { assertCommand } from './process-command-test-utils.mjs';

let base, work, runtime;
before(async () => {
  base = await fs.mkdtemp(join(tmpdir(), 'ohos-process-test-'));
  work = join(base, '工作区');
  const temp = join(base, '临时');
  await fs.mkdir(work);
  await fs.mkdir(temp);
  runtime = new VirtualSubprocessRuntime({ workspaceRoots: [work], temporaryRoot: temp });
});
after(async () => {
  try { await runtime?.dispose(); }
  finally { if (base) await fs.rm(base, { recursive: true, force: true }); }
});

// Removing the final component must not leave separators after its parent.
for (const [name, command, stdout] of [
  ['relative parent', 'dirname a//b', 'a\n'],
  ['absolute parent', 'dirname /work//sub//file', '/work//sub\n'],
  ['leading separators', 'dirname ///a///b', '///a\n'],
  ['single separator', 'dirname a/b', 'a\n'],
  ['internal separators', 'dirname /work//sub/file', '/work//sub\n'],
  ['single component', 'dirname single', '.\n'],
]) {
  test(`dirname parent separators: ${name}`, async t => {
    t.after(async () => {
      assert.deepEqual(await fs.readdir(work), [], `${command}: empty workspace`);
      assert.equal(runtime.live.size, 0);
      assert.equal(runtime.prepared.size, 0);
    });
    await assertCommand(runtime, ['bash', '-c', command], { stdout }, { cwd: work });
  });
}
