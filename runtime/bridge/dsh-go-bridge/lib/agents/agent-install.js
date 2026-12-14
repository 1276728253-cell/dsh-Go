// Host-owned CLI installation. No login, session creation or input submission.
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { installClaudeSdk } from './claude-sdk.js';
import { cleanAgentDiagnostic } from './diagnostics.js';
import { installPackages, runManager } from './package-install.js';

const CODEX_VERSION = '0.177.4';
const PI_VERSION = '1.10.0';
const PI_ACP_VERSION = '0.0.36';
const AGY_INSTALL_URL = 'https://antigravity.google/cli/install.sh';
const AGY_INSTALL_DIR = '/usr/local/bin';

export function installationOf(id, module) {
  if (id === 'claude') return { kind: 'claude-sdk', version: module.CLAUDE_SDK_VERSION };
  if (id === 'codex') return { kind: 'npm-global', version: CODEX_VERSION,
    packages: [{ name: '@openai/codex', version: CODEX_VERSION }], commands: ['codex'] };
  if (id === 'acp:pi') return { kind: 'npm-global', version: PI_VERSION,
    packages: [{ name: '@earendil-works/pi-coding-agent', version: PI_VERSION }, { name: 'pi-acp', version: PI_ACP_VERSION }], commands: ['pi', 'pi-acp'] };
  if (id === 'acp:agy' && process.platform === 'linux' && ['arm64', 'x64'].includes(process.arch)) {
    // The official script selects its release; this is not a pinned binary version.
    return { kind: 'agy-script', version: 'latest', commands: ['agy'] };
  }
  return undefined;
}

function commandOnPath(name, cwd = process.cwd()) {
  const candidates = isAbsolute(name) || name.includes('/') || name.includes('\\')
    ? [resolve(cwd, name)]
    : (process.env.PATH ?? '').split(delimiter).flatMap(dir =>
      (process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']).map(suffix => resolve(dir || cwd, name + suffix)));
  return candidates.find(file => {
    try {
      accessSync(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  });
}

/** pi-acp launches a separate Pi command; the adapter alone is not an installation. */
export function completeAgentDetection(id, detection, cwd) {
  if (id === 'acp:pi' && detection.installed && !commandOnPath(process.env.PI_ACP_PI_COMMAND || 'pi', cwd)) {
    return { ...detection, installed: false, hint: 'pi-acp is present, but its Pi command is unavailable.' };
  }
  return detection;
}

async function installAgy({ signal, onProgress }) {
  onProgress?.({ stage: 'starting', manager: 'bash' });
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-install-'));
  const file = join(dir, 'install.sh');
  const options = { signal, onLine: text => onProgress?.({ stage: 'output', manager: 'bash', text }) };
  try {
    const downloaded = await runManager({ file: 'curl', args: [] }, ['-fsSL', AGY_INSTALL_URL, '-o', file], options);
    if (downloaded.code !== 0 || signal?.aborted) return downloaded;
    return await runManager({ file: 'bash', args: [] }, [file, '-d', AGY_INSTALL_DIR], options);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function installAgent(id, module, dataRoot, { signal, onProgress, verify } = {}) {
  const spec = installationOf(id, module);
  if (id === 'claude') return installClaudeSdk(dataRoot, spec.version, { signal, onProgress });
  let result;
  try {
    result = spec.kind === 'agy-script'
      ? await installAgy({ signal, onProgress })
      : await installPackages(spec.packages, { global: true, signal, onProgress });
    let ok = result.code === 0 && !signal?.aborted;
    if (ok && spec.packages) {
      const root = await runManager(result.manager, ['root', '--global'], { signal });
      ok = root.code === 0 && !signal?.aborted && spec.packages.every(pkg => {
        try { return JSON.parse(readFileSync(join(root.stdout, pkg.name, 'package.json'), 'utf8')).version === pkg.version; }
        catch { return false; }
      });
      if (!ok) result.tail.push('The requested global package versions were not found after installation.');
    }
    if (ok && spec.commands.some(name => !commandOnPath(name))) {
      ok = false;
      result.tail.push('An installed agent command is not visible on this host PATH.');
    }
    if (ok) {
      const detected = await verify();
      ok = detected.installed && (id !== 'codex' || detected.version === spec.version);
      if (!ok) result.tail.push(cleanAgentDiagnostic(detected.hint ?? 'The selected agent command could not confirm the installed version.'));
    }
    ok &&= !signal?.aborted;
    if (signal?.aborted) result.tail.push('Agent installation was cancelled.');
    onProgress?.({ stage: ok ? 'complete' : 'failed', manager: spec.kind === 'agy-script' ? 'bash' : result.manager?.name });
    return ok ? { ok: true } : { ok: false, tail: result.tail.slice(-20) };
  } catch (error) {
    onProgress?.({ stage: 'failed' });
    return { ok: false, tail: [cleanAgentDiagnostic(error.message)] };
  }
}
