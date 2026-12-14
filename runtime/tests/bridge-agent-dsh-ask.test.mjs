// ask_dsh: an agent the hub runs reaches DSH through the lent stdio MCP server.
// A scripted session controller stands in for DSH.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { askDsh, createDshAsk } from '../bridge/dsh-go-bridge/lib/agents/dsh-ask.js';

const reply = text => ({ type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'thinking', text: 'hmm' }, { type: 'text', text }] } } } });

function controller(waits, ends = []) {
  const calls = [];
  let cursor = 4;
  return {
    calls,
    async events() { return { records: ends.filter(event => event.seq <= cursor).map(event => ({ type: 'event', event })) }; },
    async create(request) { calls.push(['create', request]); return { sessionId: 's1' }; },
    async state() { return { cursor: 4 }; },
    async prompt(request) { calls.push(['prompt', request.sessionId, request.content[0].text]); return { accepted: true }; },
    async wait(request) { calls.push(['wait', request.afterSeq]); const result = waits.shift(); cursor = result.state.cursor; return result; },
    async cancel(request) { calls.push(['cancel', request.sessionId]); },
  };
}

test('askDsh runs one turn in a new session and returns the final reply', async () => {
  const dsh = controller([
    { reason: 'timeout', state: { cursor: 4 }, output: { records: [] } },
    { reason: 'idle', state: { cursor: 5 }, output: { records: [] } }, // queued, no turn yet
    { reason: 'idle', state: { cursor: 9 }, output: { records: [reply('42'), reply('earlier')] } },
  ], [2, 8].map(seq => ({ type: 'turn/end', seq, data: { reason: { kind: 'completed' } } })));
  const answer = await askDsh(dsh, { prompt: 'six times seven?', cwd: '/w' }, new AbortController().signal);
  assert.deepEqual(answer, { sessionId: 's1', reason: 'idle', text: '42' });
  assert.deepEqual(dsh.calls, [['create', { cwd: '/w' }], ['prompt', 's1', 'six times seven?'], ['wait', 4], ['wait', 4], ['wait', 4]]);
});

test('a turn that ends in an error is reported as failed with its message', async () => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 8 }, output: { records: [] } }],
    [{ type: 'turn/end', seq: 7, data: { reason: { kind: 'error', error: { message: 'no model' } } } }]);
  assert.deepEqual(await askDsh(dsh, { prompt: 'hi', cwd: '/w' }, new AbortController().signal),
    { sessionId: 's1', reason: 'failed', text: 'no model' });
});

test('a committed partial reply does not hide a later turn error', async () => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 8 }, output: { records: [reply('partial answer')] } }],
    [{ type: 'turn/end', seq: 7, data: { reason: { kind: 'error', error: { message: 'tool failed after partial response' } } } }]);
  assert.deepEqual(await askDsh(dsh, { prompt: 'finish the task', cwd: '/w' }, new AbortController().signal),
    { sessionId: 's1', reason: 'failed', text: 'tool failed after partial response' });
});

test('a completed turn keeps its committed reply', async () => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 8 }, output: { records: [reply('finished answer')] } }],
    [{ type: 'turn/end', seq: 7, data: { reason: { kind: 'completed' } } }]);
  assert.deepEqual(await askDsh(dsh, { prompt: 'finish the task', cwd: '/w' }, new AbortController().signal),
    { sessionId: 's1', reason: 'idle', text: 'finished answer' });
});

test('an empty prompt only waits on the named session; a cancelled ask stops its turn', async () => {
  const waiting = controller([{ reason: 'input-required', state: { cursor: 5 }, output: { records: [] } }]);
  assert.deepEqual(await askDsh(waiting, { prompt: '', sessionId: 's7' }, new AbortController().signal),
    { sessionId: 's7', reason: 'input-required', text: '' });
  assert.deepEqual(waiting.calls, [['wait', 4]]);

  const abort = new AbortController();
  const stuck = controller([]);
  stuck.wait = async (_request, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const asking = askDsh(stuck, { prompt: 'long job', cwd: '/w' }, abort.signal);
  setImmediate(() => abort.abort());
  await assert.rejects(asking);
  assert.deepEqual(stuck.calls.at(-1), ['cancel', 's1']);
});

test('the lent MCP server answers ask_dsh through the loopback endpoint, which wants its token', async t => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 6 }, output: { records: [reply('done')] } }],
    [{ type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } }]);
  const ask = createDshAsk(() => dsh);
  t.after(() => ask.close());
  const entry = await ask.server('/project');
  assert.equal(entry.name, 'dsh');
  assert.equal(entry.env.DSH_ASK_CWD, '/project');
  assert.equal((await fetch(entry.env.DSH_ASK_URL, { method: 'POST', body: '{}' })).status, 404);

  const child = spawn(entry.command, entry.args, { env: { ...process.env, ...entry.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const replies = new Map();
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); replies.get(m.id)?.(m); });
  const call = (id, method, params) => new Promise(resolve => {
    replies.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  assert.equal((await call(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })).result.serverInfo.name, 'dsh');
  assert.deepEqual((await call(2, 'tools/list', {})).result.tools.map(tool => tool.name), ['ask_dsh']);
  const result = (await call(3, 'tools/call', { name: 'ask_dsh', arguments: { prompt: 'finish it' } })).result;
  assert.equal(result.content[0].text, 'done\n\n(DSH session_id: s1)');
  assert.deepEqual(dsh.calls[0], ['create', { cwd: '/project' }]);
  assert.equal((await call(4, 'server/discover', {})).error.code, -32601);
});
