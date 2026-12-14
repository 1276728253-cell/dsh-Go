// The host owns these registrations. Serial atomic writes publish a new list
// only after it is saved; live sessions keep the backend they already opened.
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AgentError } from './errors.js';

const text = value => typeof value === 'string' && !value.includes('\0');
const copy = spec => ({ ...spec, args: [...spec.args] });
export const customAgentRow = ({ key, ...spec }) => ({ id: `acp:${key}`, ...spec, args: [...spec.args] });

function agentSpec(raw) {
  if (!raw || !text(raw.label) || !raw.label.trim() || raw.label.length > 128
    || !text(raw.command) || !raw.command.trim() || raw.command.length > 4096
    || !Array.isArray(raw.args) || !raw.args.every(text)) {
    throw new AgentError('bad-request', 'agent needs a label, a command and an array of arguments without NUL characters');
  }
  // Only the command's argv is configurable here, not host credentials or MCP.
  return { label: raw.label, command: raw.command, args: [...raw.args] };
}

export class CustomAcpAgents {
  #file;
  #entries;
  #pending = Promise.resolve();

  constructor(dataRoot) { this.#file = join(dataRoot, 'custom-acp.json'); }

  async #read() {
    if (this.#entries !== undefined) return this.#entries;
    let data;
    try { data = await readFile(this.#file, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return this.#entries = [];
      throw new AgentError('custom-agents-unavailable', 'custom agent settings could not be read');
    }
    try {
      const rows = JSON.parse(data);
      const keys = new Set();
      if (!Array.isArray(rows)) throw new Error('expected array');
      this.#entries = rows.map(raw => {
        if (typeof raw?.key !== 'string' || !/^custom-[A-Za-z0-9_-]+$/.test(raw.key) || keys.has(raw.key)) throw new Error('invalid key');
        keys.add(raw.key);
        return { key: raw.key, ...agentSpec(raw) };
      });
    } catch {
      throw new AgentError('custom-agents-invalid', 'custom agent settings are invalid');
    }
    return this.#entries;
  }

  list() {
    return this.#run(async () => (await this.#read()).map(copy));
  }

  async add(raw) {
    const spec = { key: `custom-${randomUUID()}`, ...agentSpec(raw) };
    await this.#change(entries => [...entries, spec]);
    return copy(spec);
  }

  remove(id) {
    return this.#change(entries => {
      const next = entries.filter(spec => `acp:${spec.key}` !== id);
      if (next.length === entries.length) throw new AgentError('unknown-custom-agent', 'no such custom agent');
      return next;
    });
  }

  #change(update) {
    return this.#run(async () => {
      const next = update(await this.#read());
      await this.#write(next);
      this.#entries = next;
    });
  }

  #run(operation) {
    const pending = this.#pending.then(operation);
    this.#pending = pending.catch(() => {});
    return pending;
  }

  async #write(entries) {
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    let handle;
    try {
      await mkdir(dirname(this.#file), { recursive: true, mode: 0o700 });
      handle = await open(temporary, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(entries) + '\n', 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, this.#file);
    } catch {
      throw new AgentError('custom-agents-unavailable', 'custom agent settings could not be saved');
    } finally {
      await handle?.close().catch(() => {});
      await unlink(temporary).catch(() => {});
    }
  }
}
