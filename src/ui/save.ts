// Enregistrement d'un flux sur le disque de l'utilisateur.

/** Au-delà, les navigateurs sans accès direct au disque risquent de manquer de mémoire. */
export const MEMORY_WARNING_SIZE = 1024 ** 3;

const BLOB_PART_SIZE = 64 * 1024 * 1024;

export interface Destination {
  /** Vrai si tout passe par la mémoire avant l'enregistrement. */
  readonly buffered: boolean;
  write(chunk: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface SavePickerWindow {
  showSaveFilePicker?(options: { suggestedName: string }): Promise<FileSystemFileHandle>;
}

/**
 * Choisit où enregistrer. À appeler directement depuis un clic, avant toute attente.
 * Renvoie `null` si l'utilisateur annule.
 */
export async function chooseDestination(name: string): Promise<Destination | null> {
  const picker = (window as SavePickerWindow).showSaveFilePicker;
  if (picker) {
    try {
      const handle = await picker.call(window, { suggestedName: name });
      return new DiskDestination(await handle.createWritable());
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return null;
      // Refusé (page intégrée, nom jugé dangereux…) : téléchargement ordinaire.
    }
  }
  return new DownloadDestination(name);
}

/** Écriture directe (Chrome, Edge). */
class DiskDestination implements Destination {
  readonly buffered = false;
  readonly #stream: FileSystemWritableFileStream;

  constructor(stream: FileSystemWritableFileStream) {
    this.#stream = stream;
  }

  write(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
    return this.#stream.write(chunk);
  }

  close(): Promise<void> {
    return this.#stream.close();
  }

  abort(): Promise<void> {
    return this.#stream.abort();
  }
}

/** Téléchargement classique (Firefox, Safari) : le contenu est assemblé dans un Blob. */
class DownloadDestination implements Destination {
  readonly buffered = true;
  readonly #name: string;
  #parts: Blob[] = [];
  #chunks: Uint8Array<ArrayBuffer>[] = [];
  #chunksSize = 0;

  constructor(name: string) {
    this.#name = name;
  }

  async write(chunk: Uint8Array<ArrayBuffer>): Promise<void> {
    this.#chunks.push(chunk);
    this.#chunksSize += chunk.length;
    // Un Blob peut être mis sur disque par le navigateur, contrairement aux tableaux d'octets.
    if (this.#chunksSize >= BLOB_PART_SIZE) this.#flush();
  }

  async close(): Promise<void> {
    this.#flush();
    const url = URL.createObjectURL(new Blob(this.#parts, { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = this.#name;
    link.click();
    this.#parts = [];
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async abort(): Promise<void> {
    this.#parts = [];
    this.#chunks = [];
  }

  #flush(): void {
    if (this.#chunks.length > 0) this.#parts.push(new Blob(this.#chunks));
    this.#chunks = [];
    this.#chunksSize = 0;
  }
}
