// Real temporary files and the host logger; no agent, package download or credentials.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createDiagnosticLog } from '../agent-host/lib/diagnostic-log.js';

const LIMIT = 2 * 1024 * 1024;

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'agent-host-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const silent = { debug() {}, warn() {} };

test('close flushes cleaned diagnostics to a private UTF-8 log and preserves stderr', async t => {
  const root = await directory(t);
  const stderr = [];
  const log = createDiagnosticLog(root, { debug: line => stderr.push(line), warn: line => stderr.push(line) });
  const raw = '\u001b[31m安装失败\u001b[0m Bearer synthetic-token; api_key="synthetic-key"; npm_synthetic_key; https://user:synthetic-password@example.invalid/private?token=synthetic-query';
  log.debug(raw);
  log.warn('last diagnostic');
  await log.close();
  await log.close();
  const text = await readFile(join(root, 'logs', 'agent-host.log'), 'utf8');
  for (const output of [text, ...stderr]) {
    for (const secret of ['synthetic-token', 'synthetic-key', 'npm_synthetic_key', 'synthetic-password', 'synthetic-query', '/private', '\u001b']) {
      assert.equal(output.includes(secret), false);
    }
  }
  assert.match(text, /安装失败/);
  assert.match(text, /https:\/\/example\.invalid/);
  assert.match(text, /last diagnostic\n$/);
  assert.equal(stderr.length, 2);
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(root, 'logs'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(root, 'logs', 'agent-host.log'))).mode & 0o777, 0o600);
  }
});

test('rotation across sequential lifetimes keeps only the current file and one complete backup', async t => {
  const root = await directory(t);
  const body = '界'.repeat(400_000);
  for (const label of ['first', 'second', 'third']) {
    const log = createDiagnosticLog(root, silent);
    log.debug(`${label}:${body}`);
    await log.close();
  }
  const names = (await readdir(join(root, 'logs'))).sort();
  assert.deepEqual(names, ['agent-host.log', 'agent-host.log.1']);
  const current = await readFile(join(root, 'logs', names[0]));
  const previous = await readFile(join(root, 'logs', names[1]));
  assert.match(new TextDecoder('utf-8', { fatal: true }).decode(current), /third:/);
  assert.match(new TextDecoder('utf-8', { fatal: true }).decode(previous), /second:/);
  assert.ok(current.toString().endsWith(body + '\n'));
  assert.ok(previous.toString().endsWith(body + '\n'));
  assert.ok(current.length <= LIMIT && previous.length <= LIMIT);
  if (process.platform !== 'win32') {
    for (const name of names) assert.equal((await stat(join(root, 'logs', name))).mode & 0o777, 0o600);
  }
});

test('a synchronous burst has a bounded queue and counts whole oversized UTF-8 records as dropped', async t => {
  const root = await directory(t);
  const log = createDiagnosticLog(root, silent);
  const body = 'é'.repeat(256 * 1024);
  for (let index = 0; index < 8; index += 1) log.debug(`burst-${index}:${body}`);
  log.warn('oversized-record:' + '界'.repeat(800_000));
  await log.close();
  const files = await readdir(join(root, 'logs'));
  const parts = await Promise.all(files.map(name => readFile(join(root, 'logs', name))));
  assert.ok(parts.every(part => part.length <= LIMIT));
  const text = parts.map(part => new TextDecoder('utf-8', { fatal: true }).decode(part)).join('');
  const retained = [...text.matchAll(/burst-\d+:/g)].length;
  const dropped = [...text.matchAll(/dropped (\d+) diagnostic records/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  assert.ok(retained > 0 && retained < 8);
  assert.equal(dropped, 9 - retained);
  assert.equal(text.includes('oversized-record:'), false);
});

test('file failure preserves stderr, reports only one error code and never rejects close', async t => {
  const root = await directory(t);
  await writeFile(join(root, 'logs'), 'a file prevents creating the log directory');
  const stderr = [];
  const log = createDiagnosticLog(root, { debug: line => stderr.push(line), warn: line => stderr.push(line) });
  log.debug('first Bearer synthetic-token');
  log.warn('second diagnostic');
  await log.close();
  log.debug('after file failure');
  await log.close();
  const failures = stderr.filter(line => line.includes('diagnostic log disabled'));
  assert.equal(failures.length, 1);
  assert.match(failures[0], /^agent-host: diagnostic log disabled \([A-Z0-9_]+\)$/);
  assert.equal(stderr.join('\n').includes(root), false);
  assert.equal(stderr.join('\n').includes('synthetic-token'), false);
  assert.ok(stderr.some(line => line.includes('first')));
  assert.ok(stderr.includes('second diagnostic'));
  assert.ok(stderr.includes('after file failure'));
  assert.equal(await readFile(join(root, 'logs'), 'utf8'), 'a file prevents creating the log directory');
});

test('close waits for diagnostics accepted by a synchronous stderr callback', async t => {
  const root = await directory(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const accepted = Promise.withResolvers(), written = [];
  let opened = 0, nested = false;
  // Hold the first filesystem operation at a barrier; all later operations finish.
  t.mock.method(fs, 'mkdir', async () => {});
  t.mock.method(fs, 'open', async () => {
    const first = ++opened === 1;
    return {
      async stat() { if (first) { entered.resolve(); await release.promise; } return { size: 0 }; },
      async writeFile(bytes) { written.push(bytes.toString('utf8')); },
      async close() {},
    };
  });
  syncBuiltinESMExports();
  t.after(async () => {
    release.resolve();
    await tick();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const log = createDiagnosticLog(root, {
    debug() {},
    warn(line) {
      if (line.includes('dropped ') && !nested) {
        nested = true;
        log.debug('accepted from stderr');
        accepted.resolve();
      }
    },
  });
  log.debug('界'.repeat(800_000));
  await accepted.promise;
  await entered.promise;
  let closed = false;
  const closing = log.close().then(() => { closed = true; });
  await tick();
  const closedBeforeRelease = closed;
  release.resolve();
  await closing;
  await tick();
  assert.equal(closedBeforeRelease, false, 'close must wait for the already accepted record');
  assert.match(written.join(''), /accepted from stderr/);
});
