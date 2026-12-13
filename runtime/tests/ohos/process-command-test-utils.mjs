import assert from 'node:assert/strict';

export async function assertCommand(runtime, argv, expected, options) {
  const label = JSON.stringify(argv);
  const handle = runtime.spawn({
    argv,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 65536 }, stderr: { maxBytes: 65536 } },
    graceMs: 200,
    ...options,
  });
  const outcome = await handle.done;
  assert.equal(await handle.waitForExit(), true, `${label}: worker exit`);
  assert.equal(outcome.signal, null, `${label}: signal`);
  const stdout = handle.collected.stdout.snapshot();
  const stderr = handle.collected.stderr.snapshot();
  assert.equal(stdout.bytes.length, stdout.totalBytes, `${label}: complete stdout`);
  assert.equal(stderr.bytes.length, stderr.totalBytes, `${label}: complete stderr`);
  const actual = {
    exitCode: outcome.exitCode,
    stdout: Buffer.from(stdout.bytes),
    stderr: Buffer.from(stderr.bytes),
  };
  assert.deepEqual(actual, {
    exitCode: expected.exitCode ?? 0,
    stdout: Buffer.from(expected.stdout ?? ''),
    stderr: Buffer.from(expected.stderr ?? ''),
  }, label);
  return actual;
}
