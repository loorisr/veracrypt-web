import type { OpenOptions, OpenProgress } from '../core/volume.ts';
import type { Entry, RequestType, Requests, Response, VolumeInfo } from '../protocol.ts';

const CHUNK_SIZE = 4 * 1024 * 1024;
const PARALLEL_READS = 3;

interface Pending {
  resolve(value: unknown): void;
  reject(reason: Error): void;
}

/**
 * Dialogue avec le worker qui détient les clés. Fermer le client termine le worker,
 * et avec lui toute sa mémoire (clés, matrice Argon2id, cache).
 */
export class VolumeClient {
  readonly #worker: Worker;
  readonly #pending = new Map<number, Pending>();
  readonly #onProgress: (progress: OpenProgress) => void;
  #seq = 0;

  constructor(onProgress: (progress: OpenProgress) => void) {
    this.#onProgress = onProgress;
    // Le code du worker est un bloc de données de la page (voir scripts/build.ts).
    const source = document.getElementById('worker-source')!.textContent!;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    this.#worker = new Worker(url);
    this.#worker.onmessage = ({ data }: MessageEvent<Response>) => this.#receive(data);
    this.#worker.onerror = (event) => this.#fail(new Error(event.message || 'Le module de déchiffrement n’a pas pu démarrer.'));
    // Révoquer l'URL trop tôt empêcherait certains navigateurs de charger le worker.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  open(container: File, options: OpenOptions): Promise<VolumeInfo> {
    return this.#call('open', { container, options });
  }

  list(id: number): Promise<Entry[]> {
    return this.#call('list', { id });
  }

  async read(id: number | null, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await this.#call('read', { id, offset, length }));
  }

  /** Lit un fichier (ou le volume brut) dans l'ordre, avec quelques lectures d'avance. */
  async *stream(id: number | null, size: number): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    const queue: Promise<Uint8Array<ArrayBuffer>>[] = [];
    let offset = 0;
    try {
      while (offset < size || queue.length > 0) {
        while (offset < size && queue.length < PARALLEL_READS) {
          const length = Math.min(CHUNK_SIZE, size - offset);
          queue.push(this.read(id, offset, length));
          offset += length;
        }
        yield await queue.shift()!;
      }
    } finally {
      for (const read of queue) read.catch(() => {}); // abandon : les erreurs restantes n'importent plus
    }
  }

  close(): void {
    this.#worker.terminate();
    this.#fail(new DOMException('Volume verrouillé', 'AbortError'));
  }

  #call<T extends RequestType>(type: T, params: Requests[T]['params']): Promise<Requests[T]['result']> {
    const seq = this.#seq++;
    return new Promise<unknown>((resolve, reject) => {
      this.#pending.set(seq, { resolve, reject });
      this.#worker.postMessage({ seq, type, params });
    }) as Promise<Requests[T]['result']>;
  }

  #receive(message: Response): void {
    if ('progress' in message) {
      this.#onProgress(message.progress);
      return;
    }
    const pending = this.#pending.get(message.seq);
    this.#pending.delete(message.seq);
    if (message.ok) pending?.resolve(message.result);
    else pending?.reject(new Error(message.message));
  }

  #fail(reason: Error): void {
    for (const { reject } of this.#pending.values()) reject(reason);
    this.#pending.clear();
  }
}
