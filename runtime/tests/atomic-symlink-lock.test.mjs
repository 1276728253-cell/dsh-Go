import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// App writers publish complete PID files through sibling symlinks. Reclaim
// only a demonstrably dead/missing owner, and preserve both snapshot identities.
const { withFileLock } = await import(pathToFileURL(join(resolve(process.env.DSH_PREFIX),
  'node_modules/@deepseek-ai/dsh-atomic-write/lib/index.js')));
const supported = { skip: process.platform === 'win32' ? 'App symlink fixtures require POSIX file flags' : false };
const deadPid = 2147483647;
const names = {
  lkg: '.dsh-lkg-lock-123456789.pid',
  helper: '.dsh-helper-lock-11111111-2222-4333-8444-555555555555.pid',
};

async function fixture(t, name = names.lkg, record = `${deadPid}\n`) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'atomic-symlink-lock-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'package.json'), lock = `${filename}.lock`, owner = join(directory, name);
  if (record !== null) await fs.writeFile(owner, record, { mode: 0o600 });
  await fs.symlink(name, lock);
  return { directory, filename, lock, owner, name };
}

async function age({ lock, owner }) {
  const old = new Date(Date.now() - 61_000);
  await fs.utimes(owner, old, old);
  await fs.lutimes(lock, old, old);
}

async function waits(filename) {
  let operations = 0;
  await assert.rejects(withFileLock(filename, () => { operations++; }, { waitMs: 0 }),
    error => error.code === 'FILE_LOCK_TIMEOUT');
  assert.equal(operations, 0);
}

async function preservedLink({ lock, name }) {
  assert.equal((await fs.lstat(lock)).isSymbolicLink(), true);
  assert.equal(await fs.readlink(lock), name);
}

async function duringClaim(change, operation) {
  const open = fs.open;
  let changed = false;
  fs.open = async (...args) => {
    const handle = await open(...args);
    if (!changed && String(args[0]).includes('.takeover-') && args[1] === 'wx') {
      changed = true;
      await change();
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await operation(); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.equal(changed, true, 'the real exclusive takeover claim reached the replacement gate');
}

for (const [kind, name] of Object.entries(names)) test(`a ${kind} symlink with an exited holder is recovered without deleting its PID file`, supported, async t => {
  assert.throws(() => process.kill(deadPid, 0), { code: 'ESRCH' });
  const f = await fixture(t, name), record = await fs.readFile(f.owner, 'utf8');
  let operations = 0;
  assert.equal(await withFileLock(f.filename, async () => {
    operations++;
    assert.equal((await fs.lstat(f.lock)).isFile(), true);
    assert.equal((await fs.readFile(f.lock, 'utf8')).split('\n')[0], String(process.pid));
    return 42;
  }, { waitMs: 0 }), 42);
  assert.equal(operations, 1);
  assert.equal(await fs.readFile(f.owner, 'utf8'), record);
  assert.deepEqual(await fs.readdir(f.directory), [name]);
});

test('a dangling App lock is recovered while its missing owner stays absent', supported, async t => {
  const f = await fixture(t, names.helper, null);
  assert.equal(await withFileLock(f.filename, () => 42, { waitMs: 0 }), 42);
  assert.deepEqual(await fs.readdir(f.directory), []);
});

test('a live App PID remains protected beyond the ordinary legacy recovery age', supported, async t => {
  const f = await fixture(t, names.lkg, `${process.pid}\n`);
  await age(f);
  const link = await fs.lstat(f.lock), owner = await fs.lstat(f.owner);
  await waits(f.filename);
  await preservedLink(f);
  assert.equal((await fs.lstat(f.lock)).ino, link.ino);
  assert.equal((await fs.lstat(f.owner)).ino, owner.ino);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${process.pid}\n`);
});

test('an old App PID with an uncertain permission probe remains protected', supported, async t => {
  const f = await fixture(t);
  await age(f);
  const kill = process.kill;
  let probes = 0;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === deadPid) {
      probes++;
      throw Object.assign(new Error('synthetic owner probe denial'), { code: 'EPERM' });
    }
    return kill.call(process, pid, signal);
  });
  await waits(f.filename);
  await preservedLink(f);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${deadPid}\n`);
  t.diagnostic(`owner EPERM probes: ${probes}`);
});

test('an unreadable App owner is not classified as a missing target', supported, async t => {
  const f = await fixture(t), open = fs.open;
  let denied = 0;
  fs.open = async (...args) => {
    if (String(args[0]) === f.owner) {
      denied++;
      throw Object.assign(new Error('synthetic owner read denial'), { code: 'EACCES' });
    }
    return open(...args);
  };
  syncBuiltinESMExports();
  try { await waits(f.filename); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  await preservedLink(f);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${deadPid}\n`);
  t.diagnostic(`owner read denials: ${denied}`);
});

for (const [kind, record] of [['empty', ''], ['malformed', 'incomplete-pid']]) test(`an old ${kind} App owner is preserved without an age lease`, supported, async t => {
  const f = await fixture(t, names.lkg, record);
  await age(f);
  await waits(f.filename);
  await preservedLink(f);
  assert.equal(await fs.readFile(f.owner, 'utf8'), record);
});

test('a lock pointing outside the App owner basename contract is left alone', supported, async t => {
  const f = await fixture(t, 'other-owner.pid');
  await waits(f.filename);
  await preservedLink(f);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${deadPid}\n`);
});

test('an App owner that is itself a symlink is not followed or reclaimed', supported, async t => {
  const f = await fixture(t, names.lkg, null), other = join(f.directory, 'other-owner.pid');
  await fs.writeFile(other, `${deadPid}\n`);
  await fs.symlink(basename(other), f.owner);
  await waits(f.filename);
  await preservedLink(f);
  assert.equal((await fs.lstat(f.owner)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(other, 'utf8'), `${deadPid}\n`);
});

test('an App owner that is a directory is preserved', supported, async t => {
  const f = await fixture(t, names.lkg, null);
  await fs.mkdir(f.owner);
  await waits(f.filename);
  await preservedLink(f);
  assert.equal((await fs.lstat(f.owner)).isDirectory(), true);
});

test('a replacement lock link with the same target and record invalidates takeover', supported, async t => {
  const f = await fixture(t), before = await fs.lstat(f.lock);
  await duringClaim(async () => {
    await fs.rename(f.lock, `${f.lock}.old`);
    await fs.symlink(f.name, f.lock);
  }, () => waits(f.filename));
  await preservedLink(f);
  assert.notEqual((await fs.lstat(f.lock)).ino, before.ino);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${deadPid}\n`);
});

test('a replacement owner inode with the same dead record invalidates takeover', supported, async t => {
  const f = await fixture(t), before = await fs.lstat(f.owner);
  await duringClaim(async () => {
    await fs.rename(f.owner, `${f.owner}.old`);
    await fs.writeFile(f.owner, `${deadPid}\n`);
  }, () => waits(f.filename));
  await preservedLink(f);
  assert.notEqual((await fs.lstat(f.owner)).ino, before.ino);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${deadPid}\n`);
});

test('an owner rewritten in place before claim validation stays protected', supported, async t => {
  const f = await fixture(t), before = await fs.lstat(f.owner);
  await duringClaim(() => fs.writeFile(f.owner, `${process.pid}\n`), () => waits(f.filename));
  await preservedLink(f);
  assert.equal((await fs.lstat(f.owner)).ino, before.ino);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${process.pid}\n`);
});

test('a missing owner that appears before claim validation stays protected', supported, async t => {
  const f = await fixture(t, names.lkg, null);
  await duringClaim(() => fs.writeFile(f.owner, `${process.pid}\n`), () => waits(f.filename));
  await preservedLink(f);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${process.pid}\n`);
});

test('an owner replaced during the claim reread is checked against its current path', supported, async t => {
  const f = await fixture(t), open = fs.open;
  let replaced = false, ownerOpens = 0;
  fs.open = async (...args) => {
    const handle = await open(...args);
    if (String(args[0]) === f.owner && ++ownerOpens === 2) {
      replaced = true;
      const read = handle.readFile.bind(handle);
      handle.readFile = async (...values) => {
        const record = await read(...values);
        await fs.rename(f.owner, `${f.owner}.old`);
        await fs.writeFile(f.owner, `${process.pid}\n`);
        return record;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  try { await waits(f.filename); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  assert.equal(replaced, true, 'the real opened owner was replaced after its record read');
  await preservedLink(f);
  assert.equal(await fs.readFile(f.owner, 'utf8'), `${process.pid}\n`);
});
