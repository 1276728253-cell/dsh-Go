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
  return {
    calls,
    async events() { return { records: ends.map(event => ({ type: 'event', event })) }; },
    async create(request) { calls.push(['create', request]); return { sessionId: 's1' }; },
    async state() { return { cursor: 4 }; },
    async prompt(request) { calls.push(['prompt', request.sessionId, request.content[0].text]); return { accepted: true }; },
    async wait(request) { calls.push(['wait', request.afterSeq]); return waits.shift(); },
    async cancel(request) { calls.push(['cancel', request.sessionId]); },
  };
}

test('askDsh runs one turn in a new session and returns the final reply', async () => {
  const dsh = controller([
    { reason: 'timeout', state: { cursor: 4 }, output: { records: [] } },
    { reason: 'idle', state: { cursor: 5 }, output: { records: [] } }, // queued, no turn yet
    { reason: 'idle', state: { cursor: 9 }, output: { records: [reply('42'), reply('earlier')] } },
  ], [{ type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } }]);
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

test('an empty prompt only waits on the named session', async () => {
  const waiting = controller([{ reason: 'input-required', state: { cursor: 5 }, output: { records: [] } }]);
  assert.deepEqual(await askDsh(waiting, { prompt: '', sessionId: 's7' }, new AbortController().signal),
    { sessionId: 's7', reason: 'input-required', text: '' });
  assert.deepEqual(waiting.calls, [['wait', 4]]);
});

for (const timing of ['pending', 'already claimed', 'claimed before removal', 'accepted before prompt abort', 'accepted before prompt response failure']) {
  test(`an interrupted ask with its input ${timing} preserves other work`, async () => {
    const entered = Promise.withResolvers(), abort = new AbortController();
    const failure = new Error(timing === 'accepted before prompt response failure' ? 'prompt receipt unavailable' : 'caller cancelled');
    const content = [{ type: 'text', text: 'same text' }];
    const queue = [{ id: 'other-before', rpcId: 'other-request-before', placement: 'queued', content }];
    let promptCalls = 0, activeTurn = 'other-turn';
    const waitForAbort = signal => {
      const waiting = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      entered.resolve();
      return waiting;
    };
    const dsh = {
      async state(_request, signal) {
        signal.throwIfAborted();
        // Other work can arrive between the initial snapshot and our prompt.
        return { cursor: 4, active: true, running: promptCalls > 0, pendingInput: [], queue: promptCalls ? structuredClone(queue) : [] };
      },
      async prompt(request, signal) {
        promptCalls++;
        queue.push({ id: 'own-item', rpcId: request.requestId, placement: 'queued', content: request.content });
        queue.push({ id: 'other-after', rpcId: 'other-request-after', placement: 'queued', content });
        if (timing === 'accepted before prompt abort') return waitForAbort(signal);
        if (timing === 'accepted before prompt response failure') { entered.resolve(); throw failure; }
        return { accepted: true };
      },
      async wait(_request, signal) {
        if (timing === 'already claimed') queue.splice(1, 1);
        return waitForAbort(signal);
      },
      async updateQueue(request) {
        assert.equal(request.sessionId, 's1');
        assert.deepEqual(request.action, { kind: 'remove' });
        if (timing === 'claimed before removal') queue.splice(1, 1);
        const index = queue.findIndex(row => row.id === request.itemId);
        if (index < 0) throw Object.assign(new Error('queued item is no longer pending'), { code: 'session/queue-item-not-found' });
        queue.splice(index, 1);
        return { accepted: true };
      },
      cancel() { activeTurn = null; return { accepted: true }; },
    };
    const asking = askDsh(dsh, { prompt: 'same text', sessionId: 's1' }, abort.signal);
    const rejected = assert.rejects(asking, error => error === failure);
    await entered.promise;
    if (timing !== 'accepted before prompt response failure') abort.abort(failure);
    await rejected;
    assert.deepEqual(queue.map(row => row.id), ['other-before', 'other-after']);
    assert.equal(activeTurn, 'other-turn');
    assert.equal(promptCalls, 1);
  });
}

test('an abort before prompt dispatch does not clean up another input', async () => {
  const abort = new AbortController(), failure = new Error('cancelled before dispatch');
  let reads = 0, prompts = 0, removals = 0, cancels = 0;
  const dsh = {
    async state() { reads++; abort.abort(failure); return { cursor: 4 }; },
    async prompt() { prompts++; return { accepted: true }; },
    async wait(_request, signal) { signal.throwIfAborted(); },
    async updateQueue() { removals++; return { accepted: true }; },
    cancel() { cancels++; return { accepted: true }; },
  };
  await assert.rejects(askDsh(dsh, { prompt: 'never dispatched', sessionId: 's1' }, abort.signal), error => error === failure);
  assert.deepEqual({ reads, prompts, removals, cancels }, { reads: 1, prompts: 0, removals: 0, cancels: 0 });
});

test('the lent MCP server answers ask_dsh through the loopback endpoint, which wants its token', async t => {
  const dsh = controller([{ reason: 'idle', state: { cursor: 6 }, output: { records: [reply('done')] } }]);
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
