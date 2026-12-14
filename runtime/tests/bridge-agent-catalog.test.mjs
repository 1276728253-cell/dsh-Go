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
    async detect() { return { installed: true }; },
    async open() { calls.push(['open', id]); throw new Error('catalog must not open a session'); },
  });
  const [claude, codex, plain, saved] = ['claude', 'codex', 'acp:plain', 'acp:saved'].map(backend);
  for (const item of [claude, codex, saved]) item.catalog = { async list() { return []; } };
  const hub = new AgentHub({ dataRoot: root, load: async () => ({ claudeBackend: claude, codexBackend: codex, ACP_PRESETS: [plain, saved], createAcpBackend: spec => spec }) });
  t.after(async () => { await hub.dispose(); rmSync(root, { recursive: true, force: true }); });
  return { hub, calls };
}

test('only a backend with a session catalog is resumable', async t => {
  const { hub, calls } = fixture(t);
  assert.deepEqual((await hub.list()).map(row => [row.id, row.resumable]), [
    ['claude', true], ['codex', true], ['acp:plain', false], ['acp:saved', true],
  ]);
  assert.deepEqual(await hub.sessions('acp:plain', { cwd: '/work' }), []);
  assert.deepEqual(calls, []);
});
