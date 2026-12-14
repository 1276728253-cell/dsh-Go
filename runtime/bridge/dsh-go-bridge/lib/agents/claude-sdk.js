// The Claude Agent SDK is not bundled (it ships the Claude Code runtime and
// weighs far more than everything else here): it is installed on the host the
// first time someone picks Claude Code, into the bridge's own data directory,
// and the bundled backend is pointed at it.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGE = '@anthropic-ai/claude-agent-sdk';

export function claudeSdkDir(dataRoot) {
  return join(dataRoot, 'claude-sdk');
}

function installedVersion(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'node_modules', PACKAGE, 'package.json'), 'utf8')).version;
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

/** npm next to the running node (a runtime without one on PATH), else PATH's. */
function npmCommand() {
  const bundled = join(dirname(process.execPath), process.platform === 'win32' ? '' : '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const besideWin = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  for (const cli of [bundled, besideWin]) if (existsSync(cli)) return { file: process.execPath, args: [cli] };
  return process.platform === 'win32' ? { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', 'npm'] } : { file: 'npm', args: [] };
}

/** Install the validated SDK into the bridge's prefix. Resolves with the tail of npm's output on failure. */
export function installClaudeSdk(dataRoot, version, { signal } = {}) {
  const dir = claudeSdkDir(dataRoot);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, 'package.json'))) writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
  const npm = npmCommand();
  const args = [...npm.args, 'install', '--prefix', dir, '--no-audit', '--no-fund', '--omit=dev', `${PACKAGE}@${version}`];
  return new Promise(resolve => {
    const tail = [];
    const child = spawn(npm.file, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
    const keep = chunk => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim() !== '') tail.push(line);
      tail.splice(0, Math.max(0, tail.length - 20));
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', error => resolve({ ok: false, tail: [...tail, error.message] }));
    child.on('close', code => resolve(code === 0 && installedVersion(dir) !== undefined ? { ok: true } : { ok: false, tail }));
  });
}
