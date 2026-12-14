// A short-lived agy ACP connection for host sign-in, without opening a session.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { AgentError } from './errors.js';
import { cleanAgentDiagnostic } from './diagnostics.js';

const QUERY_MS = 10_000;
const LOGIN_MS = 15 * 60_000; // Host interaction budget, not an agy credential lifetime.
const MAX_OUTPUT = 64 * 1024;
const advertised = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const agentMethod = method => (method.type === undefined || method.type === 'agent')
  && !(advertised(method._meta) && Object.hasOwn(method._meta, 'terminal-auth'));
const failed = message => new AgentError('auth-command-failed', cleanAgentDiagnostic(String(message)));

/** Only one request is outstanding; agent-to-client requests have no host tools. */
export async function agyAuth({ action, methodId, force, signal, env, onMethods }) {
  let child, lines, pending, closed, childClosed = false, output = '', nextId = 0, stopped;
  let rejectStop;
  const stop = new Promise((_, reject) => { rejectStop = reject; });
  stop.catch(() => {});
  const abort = error => { if (!stopped) { stopped = error; rejectStop(error); } };
  const cancel = () => abort(new AgentError('auth-cancelled', 'agy sign-in was cancelled'));
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const timeout = () => abort(new AgentError('auth-timeout', 'agy sign-in timed out'));
  const deadline = setTimeout(timeout, action === 'status' ? QUERY_MS : LOGIN_MS);
  const initializeDeadline = action === 'status' ? undefined : setTimeout(timeout, QUERY_MS);

  const fail = error => {
    pending?.reject(error);
    pending = undefined;
    abort(error);
  };
  const send = message => {
    try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
    catch (error) { fail(failed(error.message)); }
  };
  const request = (method, params) => {
    if (stopped) return Promise.reject(stopped);
    return Promise.race([new Promise((resolve, reject) => {
      const id = ++nextId;
      pending = { id, resolve, reject };
      send({ id, method, params });
    }), stop]);
  };
  const receive = line => {
    let message;
    try { message = JSON.parse(line); }
    catch { fail(failed('agy returned an invalid ACP message')); return; }
    if (!advertised(message)) { fail(failed('agy returned an invalid ACP message')); return; }
    if (message.method !== undefined) {
      if (Object.hasOwn(message, 'id')) send({ id: message.id, error: { code: -32601, message: 'this sign-in client has no tools' } });
      return;
    }
    if (!pending || pending.id !== message.id) return;
    const current = pending;
    pending = undefined;
    if (message.error) current.reject(failed(message.error.message ?? 'agy rejected the authentication request'));
    else if (Object.hasOwn(message, 'result')) current.resolve(message.result);
    else current.reject(failed('agy returned an invalid ACP response'));
  };

  try {
    if (stopped) throw stopped;
    // Cancellation settles even if a deferred environment provider has not returned.
    const additions = env ? await Promise.race([Promise.resolve().then(env), stop]) : undefined;
    if (stopped) throw stopped;
    child = spawn(process.platform === 'win32' ? 'agy.exe' : 'agy', ['acp'], {
      env: { ...process.env, ...additions }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    closed = new Promise(resolve => child.once('close', () => {
      childClosed = true;
      pending?.reject(failed('agy closed before answering the authentication request'));
      pending = undefined;
      resolve();
    }));
    child.on('error', error => fail(error.code === 'ENOENT'
      ? new AgentError('not-installed', 'install agy on this host before signing in') : failed(error.message)));
    child.stdin.on('error', error => fail(failed(error.message)));
    child.stderr.setEncoding('utf8').on('data', text => { output = (output + text).slice(-MAX_OUTPUT); });
    lines = createInterface({ input: child.stdout });
    lines.on('line', receive);

    const init = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'dsh-go-agents', version: '1' },
    });
    clearTimeout(initializeDeadline);
    if (init?.protocolVersion !== 1) throw failed('agy did not negotiate ACP version 1');
    const methods = [];
    for (const method of Array.isArray(init.authMethods) ? init.authMethods : []) {
      if (method && typeof method.id === 'string' && method.id && typeof method.name === 'string'
          && method.name && !methods.some(existing => existing.id === method.id)) methods.push(method);
    }
    const choices = methods.map(method => ({ id: method.id, label: method.name,
      // This is a Host UI category; ADC and unknown methods need host configuration.
      kind: !agentMethod(method) ? 'terminal' : method.id === 'oauth-personal' ? 'oauth'
        : method.id === 'gemini-api-key' ? 'api-key' : 'terminal',
    }));
    if (action === 'status') {
      const status = advertised(init.agentCapabilities?.auth?.status) ? await request('auth/status', {}) : undefined;
      const auth = status?.state === 'authenticated' || status?.state === 'not_required' ? 'ok'
        : status?.state === 'unauthenticated' ? 'missing' : 'unknown';
      return { auth, methods: choices, login: methods.some(agentMethod) };
    }
    const selected = methods.find(method => method.id === (methodId ?? 'oauth-personal'));
    onMethods?.({ methodId: methodId ?? 'oauth-personal', methods: choices });
    if (!selected || !agentMethod(selected)) throw new AgentError('auth-method-unsupported', 'choose an advertised agent authentication method');
    if (force) {
      if (!advertised(init.agentCapabilities?.auth?.logout)) throw new AgentError('auth-logout-unsupported', 'agy did not advertise logout support');
      await request('logout', {});
    }
    await request('authenticate', { methodId: selected.id });
    return { methodId: selected.id, methods: choices };
  } catch (error) {
    const result = error instanceof AgentError ? error : failed(String(error?.message ?? error));
    result.tail = output.split(/\r?\n/).map(cleanAgentDiagnostic).filter(line => line.trim()).slice(-20);
    throw result;
  } finally {
    clearTimeout(deadline);
    clearTimeout(initializeDeadline);
    signal?.removeEventListener('abort', cancel);
    lines?.close();
    if (child) {
      let terminate;
      if (!childClosed) {
        child.stdin.end();
        child.kill();
        terminate = setTimeout(() => child.kill('SIGKILL'), 2000);
      }
      try { await closed; }
      finally { clearTimeout(terminate); }
    }
  }
}
