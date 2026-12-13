import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './git-owned-fixture.mjs';

// Native Git recorded byte outputs, independent of the OH formatting helper.
const oracle = JSON.parse(await readFile(new URL('./git-path-output-oracle.json', import.meta.url), 'utf8'));
for (const sample of oracle.cases) {
  test(`Git path fields preserve native quoting and NUL bytes: core.quotePath=${JSON.stringify(sample.quotePath)}`, async t => {
    const f = await fixture(t);
    await f.run(['init']);
    for (const name of oracle.names) await writeFile(join(f.dir, name), 'content\n');
    await f.run(['add', '--all']);
    if (sample.quotePath === '-1') {
      // The existing OH setter rejects dash-prefixed values. A repository may
      // nevertheless already contain Git's valid signed boolean integer.
      const config = join(f.dir, '.git/config');
      await writeFile(config, await readFile(config, 'utf8') + '\n[core]\n\tquotePath = -1\n');
    } else if (sample.quotePath !== null) await f.run(['config', 'core.quotePath', sample.quotePath]);
    for (const expected of sample.results) {
      const actual = await f.run(expected.args);
      assert.equal(actual.exitCode, expected.exitCode, expected.args.join(' '));
      assert.equal(actual.stderr, expected.stderr, expected.args.join(' '));
      assert.deepEqual(Buffer.from(actual.stdout), Buffer.from(expected.stdout), expected.args.join(' '));
    }
  });
}

// Native patch path headers, not hunk/index formatting, define this comparison.
const patchOracle = JSON.parse(await readFile(new URL('./git-patch-output-oracle.json', import.meta.url), 'utf8'));
for (const sample of patchOracle.cases) for (const cached of [false, true]) {
  test(`Git text patch path: ${JSON.stringify(sample.name)} cached=${cached} quotePath=${sample.quotePath}`, async t => {
    const f = await fixture(t);
    await f.run(['init']);
    await writeFile(join(f.dir, sample.name), patchOracle.old);
    await f.run(['add', '--all']); await f.run(['commit', '-m', 'base']);
    if (sample.quotePath !== null) await f.run(['config', 'core.quotePath', sample.quotePath]);
    await writeFile(join(f.dir, sample.name), patchOracle.new);
    if (cached) await f.run(['add', '--all']);
    const result = await f.run(['diff', ...(cached ? ['--cached'] : []), '--', sample.name]);
    const headers = result.stdout.split('\n').filter(line => /^(diff --git |--- |\+\+\+ )/.test(line));
    assert.equal(headers.length, 3);
    for (let index = 0; index < headers.length; index++) {
      // jsdiff permits an empty tab-delimited timestamp after a file header.
      assert(headers[index] === sample.headers[index] || (index > 0 && headers[index] === sample.headers[index] + '\t'),
        JSON.stringify({ actual: headers[index], expected: sample.headers[index] }));
    }
  });
}

// A default tree listing is shallow; explicit recursion and nested lookup remain available.
test('Git ls-tree preserves default depth and explicit nested lookup', async t => {
  const { createHash } = await import('node:crypto');
  const { mkdir, chmod, lstat } = await import('node:fs/promises');
  const { executeGit } = await import('./git-owned-fixture.mjs');
  const inputs = [
    { name: 'a.txt', content: Buffer.from('root\n', 'ascii') },
    { name: 'a/child.txt', content: Buffer.from('child\n', 'ascii') },
  ];
  // Independent Git object encoding of this fixed two-file tree, not a runtime tree helper.
  const objectId = (type, bytes) => createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
  const rootBlob = objectId('blob', inputs[0].content);
  const childBlob = objectId('blob', inputs[1].content);
  const childTreeBytes = Buffer.concat([Buffer.from('100644 child.txt\0', 'ascii'), Buffer.from(childBlob, 'hex')]);
  const childTree = objectId('tree', childTreeBytes);
  // Git orders a.txt before directory a because the directory compares as a/.
  const rootTreeBytes = Buffer.concat([
    Buffer.from('100644 a.txt\0', 'ascii'), Buffer.from(rootBlob, 'hex'),
    Buffer.from('40000 a\0', 'ascii'), Buffer.from(childTree, 'hex'),
  ]);
  const rootTree = objectId('tree', rootTreeBytes);
  const rootLine = `100644 blob ${rootBlob}       5\ta.txt\0`;
  const treeLine = `040000 tree ${childTree}       -\ta\0`;
  const childLine = `100644 blob ${childBlob}       6\ta/child.txt\0`;
  const queries = [
    { id: 'A', args: ['ls-tree', '-z', '-l', rootTree], expected: Buffer.from(rootLine + treeLine, 'ascii') },
    { id: 'B', args: ['ls-tree', '-r', '-z', '-l', rootTree], expected: Buffer.from(rootLine + childLine, 'ascii') },
    { id: 'C', args: ['ls-tree', '-z', '-l', rootTree, '--', 'a/child.txt'],
      environmentExtra: { GIT_LITERAL_PATHSPECS: '1' }, expected: Buffer.from(childLine, 'ascii') },
  ];
  const pack = bytes => ({
    bytes: bytes.length, hex: bytes.toString('hex'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  const metadata = stat => ({
    mode: stat.mode, size: stat.size, dev: stat.dev, ino: stat.ino,
    nlink: stat.nlink, uid: stat.uid, gid: stat.gid,
    mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
  });
  const f = await fixture(t);
  const userFile = async name => {
    const file = join(f.dir, name), stat = await lstat(file);
    return { regular: stat.isFile(), ...metadata(stat), content: pack(await readFile(file)) };
  };
  const snapshot = async () => {
    const directory = await lstat(join(f.dir, 'a'));
    return {
      userFiles: Object.fromEntries(await Promise.all(inputs.map(async input =>
        [input.name, await userFile(input.name)]))),
      directory: { isDirectory: directory.isDirectory(), ...metadata(directory) },
      index: pack(await readFile(join(f.dir, '.git', 'index'))),
      ownedRecords: await f.records(),
    };
  };
  const setups = [];
  const setup = async args => {
    const result = await f.run(args);
    setups.push({ args, result });
  };
  await setup(['init']);
  await mkdir(join(f.dir, 'a'));
  const stagedFiles = {};
  for (const input of inputs) {
    const file = join(f.dir, input.name);
    await writeFile(file, input.content, { mode: 0o644 });
    await chmod(file, 0o644);
    stagedFiles[input.name] = await userFile(input.name);
  }
  await setup(['add', '--all']);
  await setup(['commit', '-m', 'base']);
  const initial = await snapshot();
  const observations = [];
  for (const query of queries) {
    const ctx = query.environmentExtra
      ? { ...f.ctx, env: { ...f.ctx.env, ...query.environmentExtra } } : { ...f.ctx };
    const result = await executeGit(query.args, ctx);
    const stdout = Buffer.from(result.stdout, 'utf8');
    observations.push({ id: query.id, args: query.args, environmentExtra: query.environmentExtra ?? {},
      result: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
      stdout: pack(stdout), expected: pack(query.expected), files: await snapshot() });
  }
  t.diagnostic(JSON.stringify({
    kind: 'ls-tree-depth', inputs: inputs.map(input => ({ name: input.name, content: pack(input.content) })),
    objects: { rootBlob, childBlob, childTree, rootTree,
      childTreeBytes: pack(childTreeBytes), rootTreeBytes: pack(rootTreeBytes) },
    setups, stagedFiles, initial, observations,
  }));

  // Both preservation controls precede every target assertion.
  for (const id of ['B', 'C']) {
    const observed = observations.find(item => item.id === id), query = queries.find(item => item.id === id);
    assert.equal(observed.result.exitCode, 0, id + ': control exit');
    assert.equal(observed.result.stderr, '', id + ': control stderr');
    assert.deepEqual(Buffer.from(observed.result.stdout, 'utf8'), query.expected, id + ': complete control output');
  }
  assert.equal(setups.length, 3);
  assert.equal(observations.length, 3);
  for (const input of inputs) {
    const staged = stagedFiles[input.name], current = initial.userFiles[input.name];
    assert.equal(staged.regular, true, input.name + ': SETUP_ERROR: ordinary staged file');
    assert.equal(staged.mode & 0o7777, 0o644, input.name + ': SETUP_ERROR: staged mode');
    assert.deepEqual(staged.content, pack(input.content), input.name + ': SETUP_ERROR: staged bytes');
    assert.equal(current.regular, true, input.name + ': ordinary query input');
    assert.equal(current.mode & 0o7777, 0o644, input.name + ': query mode');
    assert.deepEqual(current.content, pack(input.content), input.name + ': query bytes');
  }
  assert.equal(initial.directory.isDirectory, true, 'ordinary nested directory');
  assert.deepEqual(initial.ownedRecords, [], 'ownership initially empty');
  for (const observed of observations) {
    assert.deepEqual(observed.files.ownedRecords, [], observed.id + ': ownership remains empty');
    assert.deepEqual(observed.files, initial, observed.id + ': files/directory/index/ledger unchanged');
  }
  const target = observations[0];
  assert.equal(target.result.exitCode, 0, 'default listing exit');
  assert.equal(target.result.stderr, '', 'default listing stderr');
  assert.deepEqual(Buffer.from(target.result.stdout, 'utf8'), queries[0].expected,
    'default listing contains only direct entries in Git tree order');
});
