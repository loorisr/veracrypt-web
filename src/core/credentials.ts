import { CRC32_INIT, crc32Update } from './crc32.ts';
import { ContainerError } from './errors.ts';

const MAX_PASSWORD_BYTES = 128;
const LEGACY_POOL_SIZE = 64;
const KEYFILE_MAX_BYTES = 1024 * 1024;

export interface Keyfile {
  name: string;
  blob: Blob;
}

/** Combine mot de passe et fichiers-clés comme VeraCrypt (« keyfile pool »). */
export async function buildSecret(password: string, keyfiles: readonly Keyfile[]): Promise<Uint8Array<ArrayBuffer>> {
  const encoded = new TextEncoder().encode(password);
  if (encoded.length > MAX_PASSWORD_BYTES) {
    throw new ContainerError('invalid-option', `Le mot de passe dépasse la limite de VeraCrypt (${MAX_PASSWORD_BYTES} octets).`);
  }
  if (keyfiles.length === 0) {
    if (encoded.length === 0) throw new ContainerError('invalid-option', 'Saisissez un mot de passe ou ajoutez un fichier-clé.');
    return encoded;
  }

  const pool = new Uint8Array(encoded.length <= LEGACY_POOL_SIZE ? LEGACY_POOL_SIZE : MAX_PASSWORD_BYTES);
  pool.set(encoded);
  encoded.fill(0);
  for (const { name, blob } of keyfiles) {
    if (blob.size === 0) throw new ContainerError('invalid-option', `Le fichier-clé « ${name} » est vide.`);
    let data: ArrayBuffer;
    try {
      data = await blob.slice(0, KEYFILE_MAX_BYTES).arrayBuffer();
    } catch {
      throw new ContainerError('invalid-option', `Lecture du fichier-clé « ${name} » impossible : ajoutez-le à nouveau.`);
    }
    mixKeyfile(pool, new Uint8Array(data));
  }
  return pool;
}

function mixKeyfile(pool: Uint8Array, data: Uint8Array): void {
  let crc = CRC32_INIT;
  let position = 0;
  for (let i = 0; i < data.length; i++) {
    crc = crc32Update(crc, data.subarray(i, i + 1));
    pool[position]! += crc >>> 24;
    pool[position + 1]! += crc >>> 16;
    pool[position + 2]! += crc >>> 8;
    pool[position + 3]! += crc;
    position = (position + 4) % pool.length;
  }
}
