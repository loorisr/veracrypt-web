import { ContainerError } from './errors.ts';

export interface Argon2Params {
  memoryKiB: number;
  iterations: number;
}

interface Argon2Exports {
  ioPointer(): number;
  init(passwordLength: number, saltLength: number, memoryKiB: number, passes: number, tagLength: number): void;
  fillSlice(pass: number, slice: number): void;
  finalize(tagLength: number): void;
}

const PAGE = 65536;
const SLICES = 4;

interface Instance {
  memory: WebAssembly.Memory;
  exports: Argon2Exports;
}

/**
 * Argon2id (p = 1). La mémoire réservée est réutilisée d'un appel à l'autre, pour ne pas
 * occuper deux fois 416 Mio quand on teste plusieurs en-têtes ; `release()` l'abandonne.
 */
export class Argon2id {
  readonly #wasm: Uint8Array<ArrayBuffer>;
  #instance: Instance | null = null;

  constructor(wasm: Uint8Array<ArrayBuffer>) {
    this.#wasm = wasm;
  }

  async derive(
    password: Uint8Array,
    salt: Uint8Array,
    params: Argon2Params,
    tagLength: number,
    onProgress?: (fraction: number) => void,
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (password.length + salt.length > 1024 || tagLength > 1024 || params.memoryKiB < 8) {
      throw new RangeError('Paramètres Argon2id hors limites');
    }

    // Une page pour les tampons, puis la matrice (64 blocs de 1 Kio par page).
    const { memory, exports: argon2 } = await this.#prepare(1 + Math.ceil(params.memoryKiB / 64));
    const io = argon2.ioPointer();
    const bytes = new Uint8Array(memory.buffer, 0, PAGE);
    bytes.set(password, io);
    bytes.set(salt, io + password.length);
    argon2.init(password.length, salt.length, params.memoryKiB, params.iterations, tagLength);
    for (let pass = 0; pass < params.iterations; pass++) {
      for (let slice = 0; slice < SLICES; slice++) {
        argon2.fillSlice(pass, slice);
        onProgress?.((pass * SLICES + slice + 1) / (params.iterations * SLICES));
      }
    }
    argon2.finalize(tagLength);
    return bytes.slice(io, io + tagLength);
  }

  release(): void {
    this.#instance = null;
  }

  async #prepare(pages: number): Promise<Instance> {
    if (this.#instance && this.#instance.memory.buffer.byteLength >= pages * PAGE) return this.#instance;
    this.#instance = null;
    let memory: WebAssembly.Memory;
    try {
      memory = new WebAssembly.Memory({ initial: pages });
    } catch {
      throw new ContainerError(
        'invalid-option',
        `Argon2id demande ${Math.round(pages / 16)} Mio de mémoire, que ce navigateur refuse d’allouer. ` +
          'Fermez des onglets ou essayez sur un ordinateur.',
      );
    }
    const { instance } = await WebAssembly.instantiate(this.#wasm, { env: { memory } });
    this.#instance = { memory, exports: instance.exports as unknown as Argon2Exports };
    return this.#instance;
  }
}
