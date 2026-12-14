// Signing an agent CLI in from DSH Go before any session exists. Codex has a
// device-code flow: the hub runs `codex login --device-auth` and hands the App
// the link and one-time code it prints; the code never enters a session log.
// agy only signs in interactively (`agy acp --login`, pasting a code back), so
// the App can only point at the host terminal.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { AgentError } from './errors.js';

const DEVICE_URL = 'https://auth.openai.com/codex/device';
const LOGIN_TIMEOUT_MS = 15 * 60_000; // how long Codex 0.177.4's device code lives
const MAX_OUTPUT = 64 * 1024;
const CODEX = { backend: 'codex', method: 'device-code', command: 'codex login --device-auth', login: true };
const AGY = { backend: 'acp:agy', method: 'paste-code', command: 'agy acp --login', login: false, requiresTerminal: true };

/** Codex's executable; npm's Windows shim runs through its JS entry, never a shell. */
function codexCommand() {
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = join(directory, name);
      if (!existsSync(file)) continue;
      if (name === 'codex.cmd') {
        const entry = join(directory, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
        if (existsSync(entry)) return [process.execPath, entry];
        continue;
      }
      const target = realpathSync(file);
      return /\.[cm]?js$/.test(target) ? [process.execPath, target] : [file];
    }
  }
  throw new AgentError('not-installed', 'install Codex on this host before signing in');
}

function codexStatus([file, ...args], signal) {
  // `login status` leaves out keys in the environment, which Codex uses too.
  if (['OPENAI_API_KEY', 'CODEX_API_KEY'].some(name => process.env[name]?.trim())) return 'ok';
  return new Promise(resolve => {
    let auth = 'unknown';
    const child = execFile(file, [...args, 'login', 'status'], { signal, timeout: 10_000, maxBuffer: MAX_OUTPUT, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) { auth = 'ok'; return; }
      const notSignedIn = error.code === 1 && stripVTControlCharacters(`${stdout}${stderr}`).trim() === 'Not logged in';
      if (notSignedIn) auth = 'missing';
    });
    // An aborted execFile callback can run before the process has closed.
    child.once('close', () => resolve(auth));
  });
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

const view = job => ({ ...CODEX, loginId: job.id, state: job.state, ...job.challenge, ...(job.error ? { error: job.error } : {}) });

export class AgentLogin {
  #jobs = new Map(); // backend -> its latest login
  #onComplete;
  #disposed = false;

  constructor({ onComplete } = {}) { this.#onComplete = onComplete; }

  async auth(backend, action, loginId) {
    if (this.#disposed) throw new AgentError('disposed', 'agent login is closed');
    if (backend === 'acp:agy') {
      if (action === 'login') throw new AgentError('auth-interactive-required', 'run agy acp --login on the host, then start a session');
      return { ...AGY, auth: 'unknown' };
    }
    if (backend !== 'codex') throw new AgentError('unsupported', 'this backend has no host login');
    if (loginId !== undefined || action === 'cancel') {
      const job = this.#jobs.get(backend);
      if (job === undefined || job.id !== loginId) throw new AgentError('auth-flow-not-found', 'this login is no longer current');
      if (action === 'cancel' && job.child) {
        job.cancelled = true;
        job.child.kill();
        await job.done;
      }
      return view(job);
    }
    const command = codexCommand();
    if (action === 'status') return { ...CODEX, auth: await codexStatus(command) };
    const current = this.#jobs.get(backend);
    if (current && (current.state === 'starting' || current.state === 'waiting')) throw new AgentError('auth-busy', 'Codex is already signing in');
    const job = { id: randomUUID(), state: 'starting', stop: new AbortController() };
    this.#jobs.set(backend, job);
    job.starting = this.#prepare(job, command);
    return job.starting;
  }

  async #prepare(job, command) {
    // A device login drops Codex's current sign-in first.
    const auth = await codexStatus(command, job.stop.signal);
    if (this.#disposed) throw new AgentError('disposed', 'agent login is closed');
    if (auth === 'ok') {
      this.#jobs.delete('codex');
      throw new AgentError('auth-already-signed-in', 'Codex is already signed in on this host');
    }
    this.#start(job, command);
    return view(job);
  }

  #start(job, [file, ...args]) {
    const child = spawn(file, [...args, 'login', '--device-auth'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: LOGIN_TIMEOUT_MS });
    job.child = child;
    let output = '';
    const read = text => {
      if (job.state !== 'starting') return;
      output = (output + text).slice(-MAX_OUTPUT);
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
      child.on('error', () => { job.error ??= 'auth-command-failed'; });
      child.on('close', (exitCode, signal) => {
        delete job.child;
        delete job.challenge;
        job.state = job.cancelled ? 'cancelled'
          : exitCode === 0 ? 'completed'
          : signal && !job.error ? 'timed-out'
          : 'failed';
        if (job.state === 'completed') this.#onComplete?.('codex');
        resolve();
      });
    });
  }

  async dispose() {
    this.#disposed = true;
    const jobs = [...this.#jobs.values()];
    for (const job of jobs) {
      job.cancelled = true;
      job.stop.abort();
      job.child?.kill();
    }
    await Promise.all(jobs.map(async job => {
      await job.starting.catch(() => {});
      await job.done;
    }));
  }
}
