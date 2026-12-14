// The stdio MCP server the agent hub lends its sessions (dsh-ask.js): one
// tool, ask_dsh, forwarded to the hub's loopback endpoint. Newline-delimited
// JSON-RPC, no dependencies.
import { createInterface } from 'node:readline';

const { DSH_ASK_URL: url, DSH_ASK_TOKEN: token, DSH_ASK_CWD: cwd } = process.env;
const calls = new Map();

const TOOL = {
  name: 'ask_dsh',
  title: 'Ask DSH',
  description: 'Ask DSH, the DeepSeek coding agent on this device, to answer a question or carry out a task in this '
    + 'project, and get its final reply. DSH works in its own session; pass the returned session_id to continue '
    + 'that conversation. With a session_id and an empty prompt, waits for that session to finish its current work.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'What to ask DSH.' },
      session_id: { type: 'string', description: 'A DSH session to continue, from an earlier reply.' },
    },
    required: ['prompt'],
  },
};

const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

async function ask(id, { prompt = '', session_id: sessionId } = {}) {
  const abort = new AbortController();
  calls.set(id, abort);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt, sessionId, cwd }),
      signal: abort.signal,
    });
    const body = await response.json();
    if (!response.ok) return { content: [{ type: 'text', text: `DSH failed: ${body.error?.message ?? body.error?.code}` }], isError: true };
    if (body.reason === 'failed') return { content: [{ type: 'text', text: `DSH could not finish (session_id ${body.sessionId}): ${body.text}` }], isError: true };
    const note = body.reason === 'input-required'
      ? `DSH is waiting for the user to approve or answer something in DSH Go. Call ask_dsh again with session_id ${body.sessionId} and an empty prompt to wait for it to finish.`
      : `(DSH session_id: ${body.sessionId})`;
    return { content: [{ type: 'text', text: body.text ? `${body.text}\n\n${note}` : note }] };
  } catch (error) {
    // A cancelled call gets no reply.
    return abort.signal.aborted ? undefined : { content: [{ type: 'text', text: `DSH failed: ${error.message}` }], isError: true };
  } finally {
    calls.delete(id);
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'dsh', version: '1.0.0' } } });
  } else if (method === 'tools/list') {
    send({ id, result: { tools: [TOOL] } });
  } else if (method === 'tools/call') {
    if (params.name !== TOOL.name) return send({ id, error: { code: -32602, message: `unknown tool ${params.name}` } });
    void ask(id, params.arguments).then(result => result && send({ id, result }));
  } else if (method === 'notifications/cancelled') {
    calls.get(params.requestId)?.abort();
  } else if (method === 'ping') {
    send({ id, result: {} });
  } else if (id !== undefined) {
    send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  }
});
