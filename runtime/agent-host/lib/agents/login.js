// Signing an agent CLI in from DSH Go before any session exists. Codex has a
// device-code flow: the hub runs `codex login --device-auth` and hands the App
// the link and one-time code it prints; the code never enters a session log.
// agy only signs in interactively (`agy acp --login`, pasting a code back), so
// the App can only point at the host terminal.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { AgentError } from './errors.js';
import { cleanAgentDiagnostic } from './diagnostics.js';

const DEVICE_URL = 'https://auth.openai.com/codex/device';
const LOGIN_TIMEOUT_MS = 15 * 60_000; // how long Codex 0.177.4's device code lives
const MAX_OUTPUT = 64 * 1024;
const CODEX = { backend: 'codex', method: 'device-code', command: 'codex login --device-auth', login: true };
const CLAUDE = { backend: 'claude', method: 'host', command: 'claude login', login: false };
const AGY = { backend: 'acp:agy', method: 'paste-code', command: 'agy acp --login', login: false, requiresTerminal: true };
const outputTail = output => output.split(/\r?\n/).map(cleanAgentDiagnostic)
  .filter(line => line.trim()).slice(-20);

/** Codex's executable; npm's Windows shim runs through its JS entry, never a shell. */
function codexCommand() {
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = join(directory, name);
      try {
        accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        if (name === 'codex.cmd') {
          const entry = join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
          if (existsSync(entry)) return [process.execPath, entry];
          continue;
        }
        const target = realpathSync(file);
        return /\.[cm]?js$/.test(target) ? [process.execPath, target] : [file];
      } catch { /* Another PATH entry may contain the executable. */ }
    }
  }
  throw new AgentError('not-installed', 'install Codex on this host before signing in');
}

function codexStatus([file, ...args], signal, job) {
  // `login status` leaves out keys in the environment, which Codex uses too.
  if (['OPENAI_API_KEY', 'CODEX_API_KEY'].some(name => process.env[name]?.trim())) return 'ok';
  const done = new Promise(resolve => {
    let auth = 'unknown';
    const child = execFile(file, [...args, 'login', 'status'], { signal, timeout: 10_000, maxBuffer: MAX_OUTPUT, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) { auth = 'ok'; return; }
      const notSignedIn = error.code === 1 && stripVTControlCharacters(`${stdout}${stderr}`).trim() === 'Not logged in';
      if (notSignedIn) auth = 'missing';
    });
    if (job) job.child = child;
    // Abort can report an error before the check's process has closed.
    child.once('close', () => { if (job) delete job.child; resolve(auth); });
  });
  if (job) job.done = done;
  return done;
}

/** The link and code from Codex's device prompt, once both lines are complete. */
function challenge(output) {
  const text = stripVTControlCharacters(output);
  const url = /Open this link in your browser[^\n]*\n[ \t]+(\S+)[ \t]*\r?\n/.exec(text)?.[1];
  const code = /Enter this one-time code[^\n]*\n[ \t]+(\S+)[ \t]*\r?\n/.exec(text)?.[1];
  if (url === undefined || code === undefined) return undefined;
  // Only the official device page is ever shown to the user.
  return url === DEVICE_URL && /^[A-Za-z0-9-]{1,128}$/.test(code) ? { url, code } : null;
}

const view = job => ({ ...CODEX, loginId: job.id, state: job.state, ...job.challenge,
  ...(job.error ? { error: job.error } : {}), ...(job.tail ? { tail: job.tail } : {}) });
const unfinished = job => job?.state === 'starting' || job?.state === 'waiting';

export class AgentLogin {
  #jobs = new Map(); // backend -> its latest login
  #checks = new Set();
  #onComplete;
  #stop = new AbortController();

  constructor({ onComplete } = {}) { this.#onComplete = onComplete; }

  async auth(backend, action, loginId, force = false) {
    if (this.#stop.signal.aborted) throw new AgentError('disposed', 'agent login is closed');
    if (backend === 'claude' && action === 'status') return { ...CLAUDE, auth: 'unknown' };
    if (backend === 'acp:agy') {
      if (action === 'login') throw new AgentError('auth-interactive-required', 'run agy acp --login on the host, then start a session');
      return { ...AGY, auth: 'unknown' };
    }
    if (backend !== 'codex') throw new AgentError('unsupported', 'this backend has no host login');
    if (loginId !== undefined || action === 'cancel') {
      const job = this.#jobs.get(backend);
      if (job === undefined || job.id !== loginId) throw new AgentError('auth-flow-not-found', 'this login is no longer current');
      if (action === 'cancel' && unfinished(job)) {
        job.cancelled = true;
        job.child?.kill();
        await job.starting.catch(() => {});
        await job.done;
      }
      return view(job);
    }
    const current = this.#jobs.get(backend);
    if (action === 'status') {
      let auth = 'unknown';
      if (!unfinished(current)) {
        const check = Promise.resolve(codexStatus(codexCommand(), this.#stop.signal));
        this.#checks.add(check);
        try { auth = await check; }
        finally { this.#checks.delete(check); }
      }
      // A login may start while a standalone status probe is still running.
      const active = this.#jobs.get(backend);
      return unfinished(active) ? { ...view(active), auth: 'unknown' } : { ...CODEX, auth };
    }
    const command = codexCommand();
    if (unfinished(current)) throw new AgentError('auth-busy', 'Codex is already signing in');
    const job = { id: randomUUID(), state: 'starting' };
    this.#jobs.set(backend, job);
    job.starting = this.#prepare(job, command, force);
    return job.starting;
  }

  async #prepare(job, command, force) {
    // A device login drops Codex's current sign-in first.
    const auth = await codexStatus(command, this.#stop.signal, job);
    if (this.#stop.signal.aborted) throw new AgentError('disposed', 'agent login is closed');
    if (job.cancelled) { job.state = 'cancelled'; return view(job); }
    if (auth === 'ok') {
      if (force !== true) {
        this.#jobs.delete('codex');
        throw new AgentError('auth-already-signed-in', 'Codex is already signed in on this host');
      }
      const result = await this.#logout(job, command);
      if (this.#stop.signal.aborted) throw new AgentError('disposed', 'agent login is closed');
      if (job.cancelled) { job.state = 'cancelled'; return view(job); }
      if (result.code !== 0) {
        job.state = 'failed';
        job.error = 'auth-command-failed';
        job.tail = result.tail;
        return view(job);
      }
    }
    this.#start(job, command);
    return view(job);
  }

  #logout(job, [file, ...args]) {
    const child = spawn(file, [...args, 'logout'], { signal: this.#stop.signal, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    job.child = child;
    let output = '';
    const read = text => { output = (output + text).slice(-MAX_OUTPUT); };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', read);
    job.done = new Promise(resolve => {
      child.on('error', error => read(`\n${error.message}`));
      child.on('close', code => { delete job.child; resolve({ code, tail: outputTail(output) }); });
    });
    return job.done;
  }

  #start(job, [file, ...args]) {
    const child = spawn(file, [...args, 'login', '--device-auth'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: LOGIN_TIMEOUT_MS });
    job.child = child;
    let output = '';
    const read = text => {
      output = (output + text).slice(-MAX_OUTPUT);
      if (job.state !== 'starting') return;
      const found = challenge(output);
      if (found === null) {
        job.error = 'auth-output-unsupported';
        child.kill();
      } else if (found) {
        job.challenge = found;
        job.state = 'waiting';
      }
    };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', read);
    job.done = new Promise(resolve => {
      child.on('error', error => { job.error ??= 'auth-command-failed'; output = `${output}\n${error.message}`.slice(-MAX_OUTPUT); });
      child.on('close', (exitCode, signal) => {
        delete job.child;
        delete job.challenge;
        job.state = job.cancelled ? 'cancelled'
          : exitCode === 0 ? 'completed'
          : signal && !job.error ? 'timed-out'
          : 'failed';
        if (job.state === 'failed') {
          job.error ??= 'auth-command-failed';
          job.tail = outputTail(output);
        }
        if (job.state === 'completed') this.#onComplete?.('codex');
        resolve();
      });
    });
  }

  async dispose() {
    this.#stop.abort();
    const jobs = [...this.#jobs.values()];
    for (const job of jobs) {
      job.cancelled = true;
      job.child?.kill();
    }
    await Promise.all([
      ...this.#checks,
      ...jobs.map(async job => {
        await job.starting.catch(() => {});
        await job.done;
      }),
    ]);
  }
}
