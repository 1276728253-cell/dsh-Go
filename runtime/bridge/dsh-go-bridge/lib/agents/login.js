// CLI-owned authentication before a session exists. Challenges stay in this
// hub's memory: neither process output nor credentials enter the session log.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { AgentError } from './errors.js';

const DEVICE_URL = 'https://auth.openai.com/codex/device';
const MAX_OUTPUT = 64 * 1024;
const FINISHED = new Set(['completed', 'failed', 'cancelled', 'timed-out']);
const error = (code, message) => new AgentError(code, message);
const description = backend => backend === 'codex'
  ? { backend, method: 'device-code', command: 'codex login --device-auth', login: true }
  : { backend, method: 'paste-code', command: 'agy acp --login', login: false, requiresTerminal: true };

/** npm's Windows shim has a fixed JS entry; never send it through a shell. */
function codexCommand() {
  const override = process.env.CODEX_EXECUTABLE?.trim();
  const path = Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex'];
  const candidates = override ? [override] : path.split(delimiter).filter(Boolean).flatMap(directory => names.map(name => join(directory, name)));
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      if (/\.(?:cmd|bat)$/i.test(file)) {
        const entry = join(dirname(file), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
        if (existsSync(entry)) return { file: process.execPath, args: [entry] };
        continue;
      }
      const target = realpathSync(file);
      return /\.[cm]?js$/i.test(target) ? { file: process.execPath, args: [target] } : { file, args: [] };
    } catch { /* The next PATH entry may contain the executable. */ }
  }
  throw error('not-installed', 'install Codex on this host before signing in');
}

/** The English device prompt is emitted by Codex 0.177.4, not inferred from an arbitrary URL. */
function challenge(output) {
  const text = stripVTControlCharacters(output);
  const url = /(?:^|\n)1\. Open this link in your browser and sign in to your account\r?\n[ \t]+([^\r\n]+)\r?\n/.exec(text)?.[1]?.trim();
  const code = /(?:^|\n)2\. Enter this one-time code[^\r\n]*\r?\n[ \t]+([^\r\n]+)\r?\n/.exec(text)?.[1]?.trim();
  if (url === undefined || code === undefined) return undefined;
  if (url !== DEVICE_URL || !/^[A-Za-z0-9-]{1,128}$/.test(code)) throw error('auth-output-unsupported', 'the CLI returned an unsupported login challenge');
  return { url, code };
}

export class AgentLogin {
  #jobs = new Map();
  #starting = new Set();
  #children = new Set();
  #disposed = false;
  #onComplete;

  constructor({ onComplete } = {}) { this.#onComplete = onComplete; }

  #run(command, args, onOutput, timeoutMs) {
    if (this.#disposed) throw error('disposed', 'agent hub is closed');
    const grouped = process.platform !== 'win32';
    let child;
    try {
      child = spawn(command.file, [...command.args, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: grouped });
    } catch { throw error('auth-command-failed', 'could not start the login command'); }
    let closed = false, killTimer, deadline, stopped, failed;
    const terminate = signal => {
      if (!child.pid || closed) return;
      try { if (grouped) process.kill(-child.pid, signal); else child.kill(signal); }
      catch (cause) { if (cause.code !== 'ESRCH') failed = 'auth-cleanup-failed'; }
    };
    const run = {
      stop(outcome) {
        if (closed || stopped) return;
        stopped = outcome;
        terminate('SIGTERM');
        // Local cleanup budget; the promise still waits for child close.
        killTimer = setTimeout(() => terminate('SIGKILL'), 1000);
        killTimer.unref?.();
      },
      done: new Promise(resolve => {
        child.on('error', () => { failed = 'auth-command-failed'; });
        child.on('close', exitCode => {
          closed = true;
          clearTimeout(deadline);
          clearTimeout(killTimer);
          this.#children.delete(run);
          resolve({ exitCode, ...stopped, ...(failed ? { error: failed } : {}) });
        });
      }),
    };
    this.#children.add(run);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', text => onOutput(text, run));
    }
    deadline = setTimeout(() => run.stop({ state: 'timed-out' }), timeoutMs);
    deadline.unref?.();
    return run;
  }

  async #status(command) {
    let output = '', overflow = false;
    let result;
    try {
      const run = this.#run(command, ['login', 'status'], (text, running) => {
        if (Buffer.byteLength(output) + Buffer.byteLength(text) > MAX_OUTPUT) {
          overflow = true;
          running.stop({ state: 'failed' });
        } else output += text;
      }, 10_000);
      result = await run.done;
    } catch { return 'unknown'; }
    // login status excludes environment API keys. A visible key still means
    // signing in could replace an existing authentication choice.
    const inherited = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'].some(name => Boolean(process.env[name]?.trim()));
    if (result.state || result.error || overflow) return 'unknown';
    if (result.exitCode === 0 || inherited) return 'ok';
    return result.exitCode === 1 && stripVTControlCharacters(output).trim() === 'Not logged in' ? 'missing' : 'unknown';
  }

  #view(job) {
    return { ...description(job.backend), loginId: job.id, state: job.state,
      ...(job.challenge ?? {}), ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }), ...(job.error ? { error: job.error } : {}) };
  }

  async auth(backend, action, { loginId } = {}) {
    if (this.#disposed) throw error('disposed', 'agent hub is closed');
    if (backend !== 'codex' && backend !== 'acp:agy') throw error('unsupported', 'this backend has no host login flow');
    if (loginId !== undefined) {
      const job = this.#jobs.get(backend);
      if (!job || job.id !== loginId) throw error('auth-flow-not-found', 'this login is no longer current');
      if (action === 'status') return this.#view(job);
      if (action === 'cancel') {
        job.run.stop({ state: 'cancelled' });
        await job.done;
        return this.#view(job);
      }
      throw error('unsupported', 'this login does not accept a pasted authorization code');
    }
    if (backend === 'acp:agy') {
      // The official command is interactive paste-code. Its non-TTY output
      // and input contract is not established; do not guess a device flow.
      if (action === 'login') throw error('auth-interactive-required', 'run agy acp --login on the host, then start or resume a session');
      return { ...description(backend), auth: 'unknown' };
    }
    if (action === 'status') return { ...description(backend), auth: await this.#status(codexCommand()) };
    if (action !== 'login') throw error('bad-request', 'loginId is required');
    const existing = this.#jobs.get(backend);
    if (this.#starting.has(backend) || (existing && !FINISHED.has(existing.state))) throw error('auth-busy', 'a login is already in progress for this backend');
    this.#starting.add(backend);
    try {
      const command = codexCommand();
      const auth = await this.#status(command);
      if (this.#disposed) throw error('disposed', 'agent hub is closed');
      if (auth !== 'missing') throw error(auth === 'ok' ? 'auth-already-signed-in' : 'auth-state-unknown', 'existing authentication must not be replaced by this flow');
      const job = { id: randomUUID(), backend, state: 'starting' };
      let output = '';
      job.run = this.#run(command, ['login', '--device-auth'], (text, running) => {
        if (job.state !== 'starting') return;
        if (Buffer.byteLength(output) + Buffer.byteLength(text) > MAX_OUTPUT) {
          running.stop({ state: 'failed', error: 'auth-output-too-large' });
          return;
        }
        output += text;
        try {
          const next = challenge(output);
          if (next) { job.challenge = next; job.state = 'waiting'; output = ''; }
        } catch { output = ''; running.stop({ state: 'failed', error: 'auth-output-unsupported' }); }
      }, 15 * 60_000);
      job.done = job.run.done.then(result => {
        output = '';
        delete job.challenge;
        job.exitCode = result.exitCode;
        job.error = result.error;
        job.state = result.state ?? (result.exitCode === 0 && !result.error ? 'completed' : 'failed');
        if (job.state === 'completed') this.#onComplete?.(backend);
      });
      this.#jobs.set(backend, job);
      return this.#view(job);
    } finally { this.#starting.delete(backend); }
  }

  async dispose() {
    this.#disposed = true;
    const runs = [...this.#children];
    for (const run of runs) run.stop({ state: 'cancelled' });
    await Promise.all([...runs.map(run => run.done), ...[...this.#jobs.values()].map(job => job.done)]);
  }
}
