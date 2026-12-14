import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentError } from './errors.js';
import { decodeImages, MAX_IMAGE_BYTES } from './image-input.js';

/** A live session owns staging files and lazy refs; its log owns metadata. */
export class SessionImages {
  #refs = new Map();
  #ids = new WeakMap();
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

  events(batch) {
    return batch.map(event => {
      let refs = event.images;
      if (event.type === 'user.message') {
        // ACP's canonical echo carries native image blocks but no ImageRef.
        // Only a matching confirmed input may acquire its staged metadata.
        refs ??= this.#inputs.get(event.id);
        this.#inputs.delete(event.id);
      }
      const strip = blocks => blocks.map(block => block.type === 'image'
        ? { type: 'image', ...(typeof block.text === 'string' ? { text: block.text } : {}) } : block);
      return {
        ...event,
        ...(refs === undefined ? {} : { images: refs.map(ref => this.#metadata(ref)) }),
        ...(event.blocks === undefined ? {} : { blocks: strip(event.blocks) }),
        ...(event.content === undefined ? {} : { content: strip(event.content) }),
      };
    });
  }

  #metadata(ref) {
    let metadata = this.#ids.get(ref);
    if (metadata === undefined) {
      // Native ids are not required to distinguish different backing refs.
      // Give each ref an immutable host identity, scoped to this session.
      metadata = { id: randomUUID(), width: ref.width, height: ref.height,
        ...(ref.name === undefined ? {} : { name: ref.name }),
        ...(ref.mediaType === undefined ? {} : { mediaType: ref.mediaType }),
        ...(ref.bytes === undefined ? {} : { bytes: ref.bytes }) };
      this.#ids.set(ref, metadata);
      this.#refs.set(metadata.id, { ref, metadata });
    }
    return metadata;
  }

  async read(id) {
    const image = this.#refs.get(id);
    if (image === undefined) throw new AgentError('image-not-found', 'image is not available in this session');
    if (image.metadata.bytes > MAX_IMAGE_BYTES) throw new AgentError('image-too-large', 'image exceeds the channel read limit');
    let bytes;
    try { bytes = await image.ref.read(); } catch {
      throw new AgentError('image-unavailable', 'image bytes are no longer available');
    }
    if (this.#closed) throw new AgentError('not-live', 'this session is no longer running on the host');
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw new AgentError('image-too-large', 'image exceeds the channel read limit');
    return { ...image.metadata, bytes: bytes.byteLength, base64: Buffer.from(bytes).toString('base64') };
  }

  dispose() {
    this.#closed = true;
    this.#disposal ??= (async () => {
      await Promise.allSettled([...this.#staging]);
      await Promise.all([...this.#directories].map(directory => rm(directory, { recursive: true, force: true })));
      this.#directories.clear();
      this.#inputs.clear();
      this.#refs.clear();
    })();
    return this.#disposal;
  }
}
