// The Claude Agent SDK is not bundled (it ships the Claude Code runtime and
// weighs far more than everything else here): it is installed on the host the
// first time someone picks Claude Code, into the bridge's own data directory,
// and the bundled backend is pointed at it.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGE = '@anthropic-ai/claude-agent-sdk';
const NPMJS = 'https://registry.npmjs.org/';
const MIRROR = 'https://registry.npmmirror.com/';
const NETWORK_ERRORS = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH']);
const DOWNLOAD_ERRORS = new Set([...NETWORK_ERRORS, 'E502', 'E503', 'E504', 'ERR_PNPM_FETCH_502', 'ERR_PNPM_FETCH_503', 'ERR_PNPM_FETCH_504']);
const STOP_GRACE_MS = 1000;

export function claudeSdkDir(dataRoot) {
  return join(dataRoot, 'claude-sdk');
}

function installedVersion(dir) {
  try {
    const { version } = JSON.parse(readFileSync(join(dir, 'node_modules', PACKAGE, 'package.json'), 'utf8'));
    return typeof version === 'string' ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Point the bundled backend at an installed SDK; false when none is installed. */
export function useInstalledClaudeSdk(module, dataRoot) {
  const dir = claudeSdkDir(dataRoot);
  const version = installedVersion(dir);
  if (version === undefined) return false;
  // Resolution starts next to the importing module: a shim inside the prefix
  // finds the prefix's node_modules.
  const shim = join(dir, 'claude-agent-sdk.mjs');
  if (!existsSync(shim)) writeFileSync(shim, `export * from '${PACKAGE}';\n`);
  module.useClaudeSdkModule(pathToFileURL(shim).href, version);
  return true;
}

/** Prefer JS entry points so Windows paths never pass through cmd.exe. */
function managerCommand(name) {
  const entries = name === 'npm' ? ['npm-cli.js'] : ['pnpm.mjs', 'pnpm.cjs'];
  const bin = dirname(process.execPath);
  const entryAt = directory => entries.map(entry => join(directory, 'node_modules', name, 'bin', entry)).find(existsSync);
  const bundled = entryAt(join(bin, '..', 'lib')) ?? entryAt(bin);
  if (bundled) return { name, file: process.execPath, args: [bundled] };
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    for (const suffix of process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']) {
      const file = join(directory, `${name}${suffix}`);
      try {
        accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        const target = realpathSync(file);
        if (/\.[cm]?js$/.test(target)) return { name, file: process.execPath, args: [target] };
        if (suffix === '.cmd' || suffix === '.bat') {
          const cli = entryAt(directory) ?? (name === 'pnpm' && join(directory, 'node_modules', 'corepack', 'dist', 'pnpm.js'));
          if (cli && existsSync(cli)) return { name, file: process.execPath, args: [cli] };
          continue;
        }
        return { name, file, args: [] };
      } catch { /* Another PATH entry may contain the command. */ }
    }
  }
  return undefined;
}

function cleanLine(line) {
  return line.replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/https?:\/\/\S+/gi, value => { try { return new URL(value).origin; } catch { return '[url]'; } })
    .replace(/\bBearer\s+[^\s,;"'<>]+/gi, 'Bearer [redacted]')
    .replace(/((?:_auth(?:Token)?|authorization|api[_-]?key|access[_-]?token)["']?\s*[=:]\s*["']?)[^\s,;"'<>]+/gi, '$1[redacted]')
    .replace(/\b(?:sk-|npm_)[A-Za-z0-9_-]+/g, '[redacted]');
}

function runManager(manager, args, { cwd, signal, onLine } = {}) {
  return new Promise(resolve => {
    const tail = [];
    let stdout = '', failureCode, lifecycle = false, child, killTimer;
    const keep = raw => {
      const line = cleanLine(raw);
      if (!line.trim()) return;
      failureCode = /^npm (?:ERR!|error) code ([A-Z0-9_]+)/.exec(line)?.[1]
        ?? /\b(ERR_PNPM_[A-Z0-9_]+)\b/.exec(line)?.[1] ?? failureCode;
      if (line.includes('ERR_PNPM_META_FETCH_FAIL')) {
        // This wrapper also covers non-network failures; only an explicit
        // network reason on the same error line permits a mirror attempt.
        failureCode = line.match(/\bE[A-Z_]+\b/g)?.find(code => NETWORK_ERRORS.has(code)) ?? failureCode;
      }
      lifecycle ||= /^npm (?:ERR!|error) command\b/.test(line) || /\b(?:ELIFECYCLE|ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL)\b/.test(line);
      tail.push(line);
      if (tail.length > 20) tail.shift();
      onLine?.(line);
    };
    if (signal?.aborted) { resolve({ code: null, tail }); return; }
    const grouped = process.platform !== 'win32';
    try {
      child = spawn(manager.file, [...manager.args, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: grouped });
    } catch (error) {
      keep(error.message);
      resolve({ code: null, tail });
      return;
    }
    const terminate = name => {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, name);
        else child.kill(name);
      } catch (error) { if (error.code !== 'ESRCH') keep(error.message); }
    };
    const abort = () => {
      terminate('SIGTERM');
      // Await close, even when the package manager ignores graceful shutdown.
      killTimer = setTimeout(() => terminate('SIGKILL'), STOP_GRACE_MS);
      killTimer.unref?.();
    };
    signal?.addEventListener('abort', abort, { once: true });
    for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
      let pending = '';
      const flush = () => { if (name === 'stdout' && pending.trim()) stdout = pending.trim(); keep(pending); pending = ''; };
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        const lines = chunk.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          pending = (pending + lines[i]).slice(0, 4096);
          if (i < lines.length - 1) flush();
        }
      });
      stream.on('end', () => { if (pending) flush(); });
    }
    child.on('error', error => keep(error.message));
    child.on('close', code => {
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      resolve({ code, tail, failureCode, lifecycle, stdout });
    });
  });
}

/** Only the public default registry may fall back; scoped/private registries stay authoritative. */
async function canUseMirror(manager, options) {
  const scope = await runManager(manager, ['config', 'get', '@anthropic-ai:registry'], options);
  if (scope.code !== 0 || !['', 'undefined', 'null'].includes(scope.stdout)) return false;
  const registry = await runManager(manager, ['config', 'get', 'registry'], options);
  return registry.code === 0 && registry.stdout.replace(/\/?$/, '/') === NPMJS;
}

/** A download retry changes only the package source, never an agent submission. */
export async function installClaudeSdk(dataRoot, version, { signal, onProgress } = {}) {
  const dir = claudeSdkDir(dataRoot);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, 'package.json'))) writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
  const manager = managerCommand('npm') ?? managerCommand('pnpm');
  if (!manager) {
    onProgress?.({ stage: 'failed' });
    return { ok: false, tail: ['Neither npm nor pnpm was found on this host.'] };
  }
  const progress = (stage, details = {}) => onProgress?.({ stage, manager: manager.name, ...details });
  progress('starting');
  const options = { cwd: dir, signal };
  const mirror = await canUseMirror(manager, options);
  if (signal?.aborted) {
    progress('failed');
    return { ok: false, tail: ['SDK installation was cancelled.'] };
  }
  const args = manager.name === 'npm'
    ? ['install', '--prefix', dir, '--no-audit', '--no-fund', '--omit=dev', '--save-exact', `${PACKAGE}@${version}`]
    : ['add', '--dir', dir, '--prod', '--save-exact', '--reporter=append-only', `${PACKAGE}@${version}`];
  const run = extra => runManager(manager, [...args, ...extra], { ...options, onLine: text => progress('output', { text }) });
  let result = await run([]);
  if (result.code !== 0 && mirror && !signal?.aborted && !result.lifecycle && DOWNLOAD_ERRORS.has(result.failureCode)) {
    progress('retrying', { registry: MIRROR });
    result = await run([`--registry=${MIRROR}`]);
  }
  const ok = result.code === 0 && !signal?.aborted && installedVersion(dir) === version;
  if (signal?.aborted) result.tail.push('SDK installation was cancelled.');
  else if (result.code === 0 && !ok) result.tail.push(`Expected ${PACKAGE}@${version} was not installed.`);
  progress(ok ? 'complete' : 'failed');
  return ok ? { ok: true } : { ok: false, tail: result.tail.slice(-20) };
}
