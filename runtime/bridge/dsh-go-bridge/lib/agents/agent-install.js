// Installs a backend's command on the host: the Claude SDK into the bridge's
// data directory, Codex and Pi with `npm install --global` (on a phone that is
// /usr/local, kept across engine upgrades), agy with its official script. No
// login, session or input here.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installClaudeSdk } from './claude-sdk.js';
import { cleanAgentDiagnostic } from './diagnostics.js';
import { installPackages, runManager } from './package-install.js';

const CODEX_VERSION = '0.177.4';
const PI_VERSION = '1.10.0';
const PI_ACP_VERSION = '0.0.36';
const AGY_INSTALL_URL = 'https://antigravity.google/cli/install.sh';
const AGY_INSTALL_DIR = '/usr/local/bin';

/** What installing `id` puts on this host, when the bridge can install it. */
export function installationOf(id, module) {
  if (id === 'claude') return { kind: 'claude-sdk', version: module.CLAUDE_SDK_VERSION };
  if (id === 'codex') return { kind: 'npm-global', version: CODEX_VERSION, packages: [{ name: '@openai/codex', version: CODEX_VERSION }] };
  if (id === 'acp:pi') {
    return { kind: 'npm-global', version: PI_VERSION,
      packages: [{ name: '@earendil-works/pi-coding-agent', version: PI_VERSION }, { name: 'pi-acp', version: PI_ACP_VERSION }] };
  }
  // The official script picks the release, so there is no version to pin.
  if (id === 'acp:agy' && process.platform === 'linux') return { kind: 'agy-script', version: 'latest' };
  return undefined;
}

async function installAgy({ signal, onProgress }) {
  onProgress?.({ stage: 'starting', manager: 'bash' });
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-install-'));
  const file = join(dir, 'install.sh');
  const options = { signal, onLine: text => onProgress?.({ stage: 'output', manager: 'bash', text }) };
  try {
    const downloaded = await runManager({ file: 'curl', args: [] }, ['-fsSL', AGY_INSTALL_URL, '-o', file], options);
    if (downloaded.code !== 0) return downloaded;
    return await runManager({ file: 'bash', args: [] }, [file, '-d', AGY_INSTALL_DIR], options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `verify()` detects the backend again; an install only counts once detection finds it. */
export async function installAgent(id, module, dataRoot, { signal, onProgress, verify }) {
  const spec = installationOf(id, module);
  if (id === 'claude') return installClaudeSdk(dataRoot, spec.version, { signal, onProgress });
  const manager = spec.kind === 'agy-script' ? 'bash' : 'npm';
  try {
    const result = spec.kind === 'agy-script'
      ? await installAgy({ signal, onProgress })
      : await installPackages(spec.packages, { global: true, signal, onProgress });
    let ok = result.code === 0 && !signal?.aborted;
    if (ok) {
      const detected = await verify();
      ok = detected.installed;
      if (!ok) result.tail.push(cleanAgentDiagnostic(detected.hint ?? 'The installed command was not found on this host.'));
    }
    if (signal?.aborted) {
      ok = false;
      result.tail.push('Agent installation was cancelled.');
    }
    onProgress?.({ stage: ok ? 'complete' : 'failed', manager });
    return ok ? { ok: true } : { ok: false, tail: result.tail.slice(-20) };
  } catch (error) {
    onProgress?.({ stage: 'failed', manager });
    return { ok: false, tail: [cleanAgentDiagnostic(error.message)] };
  }
}
