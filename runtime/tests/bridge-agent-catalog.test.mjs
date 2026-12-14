import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-catalog-'));
  const calls = [];
  const backend = id => ({
    id, descriptor: { label: id },
    async detect() { calls.push(['detect', id]); return { installed: true }; },
    async open() { calls.push(['open', id]); throw new Error('catalog must not open a session'); },
  });
  const claude = backend('claude');
  const codex = backend('codex');
  const plain = backend('acp:plain');
  const saved = backend('acp:saved');
  for (const item of [claude, codex, saved]) item.catalog = {
    async list(options) {
      calls.push(['list', item.id, options]);
      return [{ id: 's1', title: { text: 'Project' }, cwd: '/work', createdAt: 1, updatedAt: 2, model: 'm1' }];
    },
  };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({ claudeBackend: claude, codexBackend: codex, ACP_PRESETS: [plain, saved], createAcpBackend: spec => spec }) });
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  return { hub, calls };
}

test('the resume directory flag comes only from the public backend catalog', async t => {
  const { hub } = fixture(t);
  assert.deepEqual((await hub.list()).map(row => [row.id, row.resumable]), [
    ['claude', true], ['codex', true], ['acp:plain', false], ['acp:saved', true],
  ]);
});

test('a backend without a catalog returns an empty directory without probing or opening', async t => {
  const { hub, calls } = fixture(t);
  assert.deepEqual(await hub.sessions('acp:plain', { cwd: '/work' }), []);
  assert.deepEqual(calls, []);
});

test('native and ACP directory entries use the same public catalog projection', async t => {
  const { hub, calls } = fixture(t);
  const expected = [{ id: 's1', title: 'Project', cwd: '/work', createdAt: 1, updatedAt: 2, model: 'm1' }];
  assert.deepEqual(await hub.sessions('claude', { cwd: '/work' }), expected);
  assert.deepEqual(await hub.sessions('codex'), expected);
  assert.deepEqual(await hub.sessions('acp:saved'), expected);
  assert.deepEqual(calls, [
    ['list', 'claude', { cwd: '/work' }],
    ['list', 'codex', { allProjects: true }],
    ['list', 'acp:saved', { allProjects: true }],
  ]);
});
