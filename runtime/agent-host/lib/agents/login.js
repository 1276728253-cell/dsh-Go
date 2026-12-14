// Signing an agent CLI in from DSH Go before any session exists. Codex has a
// device-code flow: the hub runs `codex login --device-auth` and hands the App
// the link and one-time code it prints; the code never enters a session log.
// agy borrows the vendor pre-session authentication handle (agy-login.js).
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { AgentError } from './errors.js';
import { cleanAgentDiagnostic } from './diagnostics.js';
import { agyAuth } from './agy-login.js';

const DEVICE_URL = 'https://auth.openai.com/codex/device';
const LOGIN_TIMEOUT_MS = 15 * 60_000; // how long Codex 0.177.4's device code lives
const MAX_OUTPUT = 64 * 1024;
const CODEX = { backend: 'codex', method: 'device-code', command: 'codex login --device-auth', login: true };
const CLAUDE = { backend: 'claude', method: 'host', command: 'claude login', login: false };
const AGY = { backend: 'acp:agy', method: 'acp', command: 'agy acp', login: true, methods: [] };
const outputTail = output => output.split(/\r?\n/).map(cleanAgentDiagnostic)
  .filter(line => line.trim()).slice(-20);

/** Codex's executable; npm's Windows shim runs through its JS entry, never a shell. */
function codexCommand() {
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = join(directory, name);
      try {
        if (!statSync(file).isFile()) continue;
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

async function codexStatus([file, ...args], signal, job) {
  // `login status` leaves out keys in the environment, which Codex uses too.
  if (['OPENAI_API_KEY', 'CODEX_API_KEY'].some(name => process.env[name]?.trim())) return 'ok';
  return new Promise(resolve => {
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

const view = job => ({ ...(job.info ?? CODEX), loginId: job.id, state: job.state, ...job.challenge,
  ...(job.error ? { error: job.error } : {}), ...(job.tail ? { tail: job.tail } : {}) });
const unfinished = job => job?.state === 'starting' || job?.state === 'waiting';

export class AgentLogin {
  #jobs = new Map(); // backend -> its latest login
  #checks = new Set();
  #onComplete;
  #agy;
  #stop = new AbortController();

  constructor({ onComplete, agy } = {}) { this.#onComplete = onComplete; this.#agy = agy; }

  async auth(backend, action, loginId, force = false, methodId) {
    if (backend === 'claude' && action === 'status') return { ...CLAUDE, auth: 'unknown' };
    if (backend !== 'codex' && backend !== 'acp:agy') throw new AgentError('unsupported', 'this backend has no host login');
    if (loginId !== undefined || action === 'cancel') {
      const job = this.#jobs.get(backend);
      if (job === undefined || job.id !== loginId) throw new AgentError('auth-flow-not-found', 'this login is no longer current');
      if (action === 'cancel' && unfinished(job)) {
        job.cancelled = true;
        job.stop?.();
        job.child?.kill();
        await job.checking;
        await job.done;
      }
      return view(job);
    }
    const current = this.#jobs.get(backend);
    if (backend === 'acp:agy') return this.#agyLogin(action, current, force, methodId);
    if (action === 'status') {
      let auth = 'unknown';
      if (!unfinished(current)) {
        const check = codexStatus(codexCommand(), this.#stop.signal);
        this.#checks.add(check);
        auth = await check;
        this.#checks.delete(check);
      }
      // A login may start while a standalone status check is still running.
      const active = this.#jobs.get(backend);
      return unfinished(active) ? { ...view(active), auth: 'unknown' } : { ...CODEX, auth };
    }
    const command = codexCommand();
    if (unfinished(current)) throw new AgentError('auth-busy', 'Codex is already signing in');
    const job = { id: randomUUID(), state: 'starting' };
    this.#jobs.set(backend, job);
    // A device login drops Codex's current sign-in first.
    job.checking = codexStatus(command, this.#stop.signal, job);
    const auth = await job.checking;
    if (this.#stop.signal.aborted) throw new AgentError('disposed', 'agent login is closed');
    if (job.cancelled) { job.state = 'cancelled'; return view(job); }
    if (auth === 'ok') {
      if (!force) {
        this.#jobs.delete(backend);
        throw new AgentError('auth-already-signed-in', 'Codex is already signed in on this host');
      }
      job.checking = this.#logout(job, command);
      const result = await job.checking;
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

  async #agyLogin(action, current, force, methodId) {
    if (action === 'status') {
      let result;
      if (!unfinished(current)) {
        const check = agyAuth({ action, signal: this.#stop.signal, prepare: this.#agy });
        const done = check.catch(error => { if (error.closeFailure) throw error; });
        done.catch(() => {});
        this.#checks.add(done);
        try { result = await check; }
        finally { this.#checks.delete(done); }
      }
      const active = this.#jobs.get('acp:agy');
      return unfinished(active) ? { ...view(active), auth: 'unknown' } : { ...AGY, ...result };
    }
    if (methodId !== undefined && methodId !== 'oauth-personal') throw new AgentError('auth-method-unsupported', 'use API key settings or the host for this authentication method');
    if (unfinished(current)) throw new AgentError('auth-busy', 'agy is already signing in');
    const stop = new AbortController();
    const job = { id: randomUUID(), state: 'starting', info: { ...AGY, methodId: 'oauth-personal' }, stop: () => stop.abort() };
    this.#jobs.set('acp:agy', job);
    job.done = agyAuth({ action, force, prepare: this.#agy,
      signal: AbortSignal.any([this.#stop.signal, stop.signal]),
      onMethods: info => { job.info = { ...AGY, ...info }; },
      onEvents: events => {
        if (job.cancelled) return;
        for (const event of events) {
          if (event.type === 'question.request') {
            const link = event.request.questions.find(question => question.link)?.link;
            job.questionId = event.request.requestId;
            job.challenge = link ? { url: link } : undefined;
            job.state = link ? 'waiting' : 'starting';
          } else if (event.type === 'question.settled' && event.requestId === job.questionId) {
            delete job.challenge;
            delete job.questionId;
            job.state = 'starting';
          }
        }
      },
    }).then(result => {
      job.state = job.cancelled || !result.completed ? 'cancelled' : 'completed';
      if (job.state === 'completed') this.#onComplete?.('acp:agy');
    }, error => {
      job.state = error.closeFailure ? 'failed' : job.cancelled ? 'cancelled'
        : error.code === 'auth-timeout' ? 'timed-out' : 'failed';
      if (job.state === 'failed') { job.error = error.code; job.tail = outputTail(error.message); }
      // A stopped process is not proven closed when the vendor's close rejects.
      if (error.closeFailure) throw error;
    }).finally(() => { delete job.challenge; delete job.questionId; });
    job.done.catch(() => {});
    return view(job);
  }

  #logout(job, [file, ...args]) {
    const child = spawn(file, [...args, 'logout'], { signal: this.#stop.signal, timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    job.child = child;
    let output = '';
    const read = text => { output = (output + text).slice(-MAX_OUTPUT); };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', read);
    return new Promise(resolve => {
      child.on('error', error => read(`\n${error.message}`));
      child.on('close', code => { delete job.child; resolve({ code, tail: outputTail(output) }); });
    });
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
      job.stop?.();
      job.child?.kill();
    }
    await Promise.all([
      ...this.#checks,
      ...jobs.map(async job => { await job.checking; await job.done; }),
    ]);
  }
}
