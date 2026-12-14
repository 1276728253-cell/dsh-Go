import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentError } from './errors.js';
import { decodeImages } from './image-input.js';

/** Own accepted input files until the backend finishes; output refs stay in the hub. */
export class SessionImageInputs {
  #inputs = new Map();
  #directories = new Set();
  #staging = new Set();
  #closed = false;
  #disposal;

  async stage(raw, limits) {
    if (this.#closed) throw new AgentError('not-live', 'this session is no longer running on the host');
    const decoded = decodeImages(raw, limits);
    if (decoded.length === 0) return undefined;
    const job = this.#write(decoded);
    this.#staging.add(job);
    try { return await job; } finally { this.#staging.delete(job); }
  }

  async #write(decoded) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-agent-images-'));
    this.#directories.add(directory);
    const release = async () => {
      await rm(directory, { recursive: true, force: true });
      this.#directories.delete(directory);
    };
    try {
      const images = [];
      for (const image of decoded) {
        const id = randomUUID();
        const path = join(directory, id);
        await writeFile(path, image.bytes, { flag: 'wx', mode: 0o600 });
        images.push({ id, width: image.width, height: image.height, mediaType: image.mediaType,
          ...(image.name === undefined ? {} : { name: image.name }), bytes: image.bytes.length, path,
          read: signal => readFile(path, { signal }) });
      }
      if (this.#closed) throw new AgentError('not-live', 'this session is no longer running on the host');
      return { images, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  rememberInput(id, images) { this.#inputs.set(id, images); }
  forgetInput(id) { this.#inputs.delete(id); }

  withInputImages(event) {
    if (event.type !== 'user.message') return event;
    // Only a matching canonical echo can bind an input's staged references.
    // The hub's existing output projection then owns the public descriptors.
    const staged = this.#inputs.get(event.id);
    if (staged === undefined) return event;
    const images = event.images?.length ? event.images : staged;
    this.#inputs.delete(event.id);
    const strip = blocks => blocks.map(block => block.type === 'image'
      ? { type: 'image', ...(typeof block.text === 'string' ? { text: block.text } : {}) } : block);
    return {
      ...event,
      images,
      ...(event.blocks === undefined ? {} : { blocks: strip(event.blocks) }),
      ...(event.content === undefined ? {} : { content: strip(event.content) }),
    };
  }

  dispose() {
    this.#closed = true;
    this.#disposal ??= (async () => {
      await Promise.allSettled([...this.#staging]);
      await Promise.all([...this.#directories].map(directory => rm(directory, { recursive: true, force: true })));
      this.#directories.clear();
      this.#inputs.clear();
    })();
    return this.#disposal;
  }
}
