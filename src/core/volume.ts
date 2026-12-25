import type { Argon2id } from './argon2.ts';
import { buildSecret, type Keyfile } from './credentials.ts';
import { ContainerError } from './errors.ts';
import {
  decryptHeader,
  HEADER_GROUP_SIZE,
  HEADER_SIZE,
  HIDDEN_HEADER_OFFSET,
  SALT_SIZE,
  type VolumeHeader,
} from './header.ts';
import { ALL_KDFS, deriveHeaderKey, type KdfName, MAX_PIM } from './kdf.ts';
import { type ByteSource, checkRange } from './source.ts';
import { XTS_UNIT, XtsDecryptor } from './xts.ts';

export interface OpenOptions {
  password: string;
  keyfiles: readonly Keyfile[];
  /** 0 : valeur par défaut de VeraCrypt. */
  pim: number;
  /** `null` : essayer tous les algorithmes pris en charge. */
  kdf: KdfName | null;
  useBackupHeaders: boolean;
}

export interface OpenProgress {
  kdf: 'PBKDF2' | 'Argon2id';
  hidden: boolean;
  /** Entre 0 et 1, ou `null` si inconnu. */
  fraction: number | null;
}

/**
 * Au-delà de ce PIM, Argon2id demande 1 Gio et des dizaines de passes, soit plusieurs
 * minutes. Un tel PIM vise presque toujours PBKDF2 (minimum 485 pour un mot de passe
 * court) : en mode automatique, on n'essaie donc pas Argon2id.
 */
const AUTO_ARGON2_MAX_PIM = 64;

/** Volume VeraCrypt ouvert : expose les données déchiffrées. */
export class VeraCryptVolume implements ByteSource {
  readonly size: number;
  readonly hidden: boolean;
  readonly sectorSize: number;
  readonly kdf: KdfName;
  readonly #container: Blob;
  readonly #dataOffset: number;
  readonly #xts: XtsDecryptor;

  private constructor(container: Blob, header: VolumeHeader, kdf: KdfName, xts: XtsDecryptor) {
    this.#container = container;
    this.#dataOffset = header.dataOffset;
    this.#xts = xts;
    this.size = header.dataSize;
    this.hidden = header.hidden;
    this.sectorSize = header.sectorSize;
    this.kdf = kdf;
  }

  static async open(
    container: Blob,
    options: OpenOptions,
    argon2: Argon2id,
    onProgress?: (progress: OpenProgress) => void,
  ): Promise<VeraCryptVolume> {
    if (container.size < 2 * HEADER_GROUP_SIZE) {
      throw new ContainerError('too-small', 'Ce fichier est trop petit pour être un conteneur VeraCrypt.');
    }
    if (!Number.isInteger(options.pim) || options.pim < 0 || options.pim > MAX_PIM) {
      throw new ContainerError('invalid-option', `Le PIM doit être un nombre entier entre 1 et ${MAX_PIM}.`);
    }

    const base = options.useBackupHeaders ? container.size - HEADER_GROUP_SIZE : 0;
    const headers = await Promise.all(
      [0, HIDDEN_HEADER_OFFSET].map((offset) => readBlob(container, base + offset, HEADER_SIZE)),
    );
    const secret = await buildSecret(options.password, options.keyfiles);

    const attempt = async (kdf: KdfName, index: number, progress?: (fraction: number) => void) => {
      const raw = headers[index]!;
      const key = await deriveHeaderKey(kdf, secret, raw.slice(0, SALT_SIZE), options.pim, argon2, progress);
      const header = await decryptHeader(raw, key);
      key.fill(0);
      return header && { header, kdf };
    };

    const kdfs = options.kdf ? [options.kdf] : ALL_KDFS;
    let found: { header: VolumeHeader; kdf: KdfName } | null = null;
    let argon2Skipped = false;
    try {
      const pbkdf2 = kdfs.filter((kdf) => kdf !== 'Argon2id');
      if (pbkdf2.length > 0) {
        // WebCrypto répartit ces dérivations sur plusieurs cœurs.
        onProgress?.({ kdf: 'PBKDF2', hidden: false, fraction: null });
        const results = await Promise.all(pbkdf2.flatMap((kdf) => [attempt(kdf, 0), attempt(kdf, 1)]));
        found = results.find((result) => result !== null) ?? null;
      }
      if (!found && kdfs.includes('Argon2id')) {
        argon2Skipped = options.kdf === null && options.pim > AUTO_ARGON2_MAX_PIM;
        for (let index = 0; index < headers.length && !found && !argon2Skipped; index++) {
          const hidden = index === 1;
          onProgress?.({ kdf: 'Argon2id', hidden, fraction: 0 });
          found = await attempt('Argon2id', index, (fraction) => onProgress?.({ kdf: 'Argon2id', hidden, fraction }));
        }
      }
    } finally {
      secret.fill(0);
      argon2.release();
    }
    if (!found) throw new ContainerError('bad-credentials', badCredentialsMessage(options, argon2Skipped));

    const { header, kdf } = found;
    const xts = await XtsDecryptor.create(header.masterKey);
    header.masterKey.fill(0);
    return new VeraCryptVolume(container, header, kdf, xts);
  }

  /** Vrai si le fichier est plus court que ce qu'annonce l'en-tête (copie incomplète). */
  get truncated(): boolean {
    return this.#dataOffset + this.size > this.#container.size;
  }

  async read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    checkRange(this, offset, length);
    if (length === 0) return new Uint8Array(0);
    const start = Math.floor(offset / XTS_UNIT) * XTS_UNIT;
    const end = Math.ceil((offset + length) / XTS_UNIT) * XTS_UNIT;
    const position = this.#dataOffset + start;
    const encrypted = await readBlob(this.#container, position, end - start);
    // Le numéro d'unité se compte depuis le début du conteneur, pas du volume.
    const plain = await this.#xts.decrypt(encrypted, position / XTS_UNIT);
    return offset === start && length === plain.length ? plain : plain.slice(offset - start, offset - start + length);
  }
}

async function readBlob(blob: Blob, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  let buffer: ArrayBuffer;
  try {
    buffer = await blob.slice(offset, offset + length).arrayBuffer();
  } catch (cause) {
    throw new Error('Lecture du conteneur impossible. Le fichier a peut-être été modifié ou déplacé : sélectionnez-le à nouveau.', { cause });
  }
  if (buffer.byteLength !== length) {
    throw new ContainerError('truncated', 'Le conteneur est incomplet : le fichier est plus court que le volume qu’il annonce.');
  }
  return new Uint8Array(buffer);
}

function badCredentialsMessage(options: OpenOptions, argon2Skipped: boolean): string {
  let message = 'Impossible d’ouvrir le conteneur. Vérifiez le mot de passe';
  message += options.keyfiles.length > 0 ? ', les fichiers-clés et le PIM.' : ' et le PIM.';
  message += options.kdf
    ? ` Avec ces options, seule la combinaison AES et ${options.kdf} est essayée.`
    : ' Cette page ne gère que le chiffrement AES seul, avec SHA-512, SHA-256 ou Argon2id.';
  if (argon2Skipped) {
    message += ` Argon2id n’a pas été essayé, car un PIM de ${options.pim} prendrait plusieurs minutes : choisissez-le dans les options si nécessaire.`;
  }
  return message;
}
