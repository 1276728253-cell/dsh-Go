// Backend stderr also reaches debug on native adapters. Every host log sink
// must redact credentials at the boundary without rewriting session events.
//   node --test runtime/tests/bridge-agent-diagnostics.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentHub } from '../bridge/dsh-go-bridge/lib/agents/hub.js';

function fixture(report) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'agent-diagnostics-'));
  const logged = [];
  const session = {
    ref: { backendId: 'codex', sessionId: 'test' },
    cwd: dataRoot, status: 'idle', capabilities: {},
    history: async () => [{ type: 'user.message', id: 'input-1', seq: 1, time: 1, text: 'sk-example-transcript' }],
    subscribe: () => () => {},
    dispose: async () => {},
  };
  const backend = id => ({
    id, descriptor: { label: id },
    async detect(host) { if (id === 'codex') report(host); return { installed: true }; },
    async open(target, host) { report(host); return session; },
  });
  const hub = new AgentHub({
    dataRoot,
    logger: { debug: line => logged.push(['debug', line]), warn: line => logged.push(['warn', line]) },
    load: async () => ({
      claudeBackend: backend('claude'), codexBackend: backend('codex'), ACP_PRESETS: [],
      useClaudeSdkModule() {}, closeAllCodexHubs() {},
    }),
  });
  return { hub, logged, cleanup: async () => { await hub.dispose(); rmSync(dataRoot, { recursive: true, force: true }); } };
}

test('all backend diagnostic sinks remove credentials but keep useful errors', async () => {
  const secrets = ['example-bearer-token', 'sk-example-key', 'example-basic-token', 'example-api-key', 'example-url-password', 'example-query-token'];
  const raw = '\u001b[31mrequest failed\u001b[0m: Bearer example-bearer-token; key=sk-example-key; Authorization: Basic example-basic-token; api_key="example-api-key"; https://user:example-url-password@example.invalid/path?token=example-query-token';
  const { hub, logged, cleanup } = fixture(host => { host.debug(raw); host.warn(raw); host.stderr(raw); });
  try {
    await hub.list();
    assert.deepEqual(logged.map(([level]) => level), ['debug', 'warn', 'debug']);
    for (const [, line] of logged) {
      for (const secret of secrets) assert.equal(line.includes(secret), false, `diagnostic exposed ${secret}`);
      assert.match(line, /request failed/);
      assert.match(line, /https:\/\/example\.invalid/);
      assert.equal(line.includes('\u001b'), false);
    }
  } finally { await cleanup(); }
});

test('log cleanup also applies during open and leaves transcript text untouched', async () => {
  const { hub, logged, cleanup } = fixture(host => host.stderr('connection refused; Bearer example-open-token'));
  try {
    const key = await hub.start({ backendId: 'codex', target: { kind: 'create', cwd: tmpdir() } });
    assert.equal(logged.length, 1);
    assert.match(logged[0][1], /connection refused/);
    assert.equal(logged[0][1].includes('example-open-token'), false);
    assert.equal(hub.attach(key, () => {}).events[0].text, 'sk-example-transcript');
  } finally { await cleanup(); }
});
