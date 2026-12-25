/** Suite d'octets lisible à n'importe quelle position. */
export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
}

const PAGE_SIZE = 65536;
const MAX_PAGES = 256;

/**
 * Cache de pages pour les petites lectures répétées (tables d'allocation, répertoires).
 * Le contenu des fichiers doit être lu directement depuis la source.
 */
export class CachedSource implements ByteSource {
  readonly size: number;
  readonly #source: ByteSource;
  readonly #pages = new Map<number, Promise<Uint8Array<ArrayBuffer>>>();

  constructor(source: ByteSource) {
    this.#source = source;
    this.size = source.size;
  }

  async read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    checkRange(this, offset, length);
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const position = offset + done;
      const index = Math.floor(position / PAGE_SIZE);
      const page = await this.#page(index);
      const start = position - index * PAGE_SIZE;
      const part = page.subarray(start, start + length - done);
      out.set(part, done);
      done += part.length;
    }
    return out;
  }

  #page(index: number): Promise<Uint8Array<ArrayBuffer>> {
    let page = this.#pages.get(index);
    if (page) {
      this.#pages.delete(index); // replacé en dernier : le plus ancien sort en premier
    } else {
      const start = index * PAGE_SIZE;
      page = this.#source.read(start, Math.min(PAGE_SIZE, this.size - start));
      page.catch(() => this.#pages.delete(index));
      if (this.#pages.size >= MAX_PAGES) this.#pages.delete(this.#pages.keys().next().value!);
    }
    this.#pages.set(index, page);
    return page;
  }
}

export function checkRange(source: ByteSource, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > source.size) {
    throw new RangeError(`Lecture hors limites : ${offset} + ${length} > ${source.size}`);
  }
}
