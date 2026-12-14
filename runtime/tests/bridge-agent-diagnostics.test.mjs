// Backend debug, warn and stderr lines reach the host log without credentials.
//   node --test runtime/tests/bridge-agent-diagnostics.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

test('all backend diagnostic sinks remove credentials but keep useful errors', async t => {
  const secrets = ['example-bearer-token', 'sk-example-key', 'example-basic-token', 'example-api-key', 'example-url-password', 'example-query-token'];
  const raw = '\u001b[31mrequest failed\u001b[0m: Bearer example-bearer-token; key=sk-example-key; Authorization: Basic example-basic-token; api_key="example-api-key"; https://user:example-url-password@example.invalid/path?token=example-query-token';
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-diagnostics-'));
  const logged = [];
  const backend = id => ({
    id, descriptor: { label: id },
    async detect(host) {
      if (id === 'codex') { host.debug(raw); host.warn(raw); host.stderr(raw); }
      return { installed: true };
    },
  });
  const hub = new AgentHub({
    dataRoot,
    logger: { debug: line => logged.push(['debug', line]), warn: line => logged.push(['warn', line]) },
    load: async () => ({ claudeBackend: backend('claude'), codexBackend: backend('codex'), ACP_PRESETS: [] }),
  });
  t.after(async () => { await hub.dispose(); rmSync(dataRoot, { recursive: true, force: true }); });
  await hub.list();
  assert.deepEqual(logged.map(([level]) => level), ['debug', 'warn', 'debug']);
  for (const [, line] of logged) {
    for (const secret of secrets) assert.equal(line.includes(secret), false, `diagnostic exposed ${secret}`);
    assert.match(line, /request failed/);
    assert.match(line, /https:\/\/example\.invalid/);
    assert.equal(line.includes('\u001b'), false);
  }
});
