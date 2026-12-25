import { crc32 } from './crc32.ts';
import { ContainerError } from './errors.ts';
import { XtsDecryptor } from './xts.ts';

export const HEADER_SIZE = 512;
export const SALT_SIZE = 64;

/** Zone réservée aux en-têtes au début (et à la fin) d'un conteneur. */
export const HEADER_GROUP_SIZE = 131072;
export const HIDDEN_HEADER_OFFSET = 65536;

const MAGIC = 0x56455241; // « VERA »
const FLAG_SYSTEM_ENCRYPTION = 1;
const MASTER_KEY_SIZE = 64; // AES-256-XTS

export interface VolumeHeader {
  hidden: boolean;
  /** Début des données chiffrées dans le conteneur, en octets. */
  dataOffset: number;
  dataSize: number;
  sectorSize: number;
  masterKey: Uint8Array<ArrayBuffer>;
}

/**
 * Tente de déchiffrer un en-tête. Renvoie `null` si la clé ne convient pas.
 * Les positions suivent « VeraCrypt Volume Format Specification » (moins les 64 octets de sel).
 */
export async function decryptHeader(raw: Uint8Array, headerKey: Uint8Array<ArrayBuffer>): Promise<VolumeHeader | null> {
  const xts = await XtsDecryptor.create(headerKey);
  const header = await xts.decrypt(raw.subarray(SALT_SIZE, HEADER_SIZE), 0);
  xts.wipe();
  try {
    return parseHeader(header);
  } finally {
    header.fill(0);
  }
}

function parseHeader(header: Uint8Array<ArrayBuffer>): VolumeHeader | null {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint32(0) !== MAGIC) return null;
  if (view.getUint32(188) !== crc32(header.subarray(0, 188))) return null;
  const keyArea = header.subarray(192, 448);
  if (view.getUint32(8) !== crc32(keyArea)) return null;

  const volumeSize = Number(view.getBigUint64(36));
  const dataOffset = Number(view.getBigUint64(44));
  const encryptedSize = Number(view.getBigUint64(52));
  const flags = view.getUint32(60);
  const sectorSize = view.getUint32(64);

  if (flags & FLAG_SYSTEM_ENCRYPTION) {
    throw new ContainerError('unsupported-volume', 'Les partitions et disques système chiffrés ne sont pas pris en charge.');
  }
  if (encryptedSize < volumeSize) {
    throw new ContainerError('unsupported-volume', 'Le chiffrement de ce volume n’est pas terminé. Terminez-le d’abord avec VeraCrypt.');
  }
  if (sectorSize < 512 || sectorSize > 4096 || sectorSize % 512 !== 0 || dataOffset % 512 !== 0 || !Number.isSafeInteger(dataOffset + volumeSize)) {
    throw new ContainerError('unsupported-volume', 'L’en-tête du volume contient des valeurs inattendues.');
  }

  return {
    hidden: view.getBigUint64(28) !== 0n,
    dataOffset,
    dataSize: volumeSize,
    sectorSize,
    masterKey: keyArea.slice(0, MASTER_KEY_SIZE),
  };
}
