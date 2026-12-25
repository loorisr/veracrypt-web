import type { Argon2id, Argon2Params } from './argon2.ts';

export type KdfName = 'SHA-512' | 'SHA-256' | 'Argon2id';

export const ALL_KDFS: readonly KdfName[] = ['SHA-512', 'SHA-256', 'Argon2id'];

/** Limite imposée par VeraCrypt (les itérations PBKDF2 doivent tenir sur 31 bits). */
export const MAX_PIM = 2147468;

/** Longueur de la clé d'en-tête pour AES-XTS : clé de données + clé de tweak. */
const HEADER_KEY_SIZE = 64;

/**
 * VeraCrypt demande toujours 192 octets à Argon2id. La longueur demandée change toute la
 * sortie : il faut donc dériver 192 octets, même si AES n'en utilise que 64.
 */
const ARGON2_OUTPUT_SIZE = 192;

export function pbkdf2Iterations(pim: number): number {
  return pim === 0 ? 500_000 : 15_000 + pim * 1000;
}

export function argon2Params(pim: number): Argon2Params {
  const p = pim === 0 ? 12 : pim;
  const mebibytes = Math.min(64 + (p - 1) * 32, 1024);
  return {
    memoryKiB: mebibytes * 1024,
    iterations: p <= 31 ? 3 + Math.floor((p - 1) / 3) : 13 + (p - 31),
  };
}

export async function deriveHeaderKey(
  kdf: KdfName,
  password: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  pim: number,
  argon2: Argon2id,
  onProgress?: (fraction: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  if (kdf === 'Argon2id') {
    const output = await argon2.derive(password, salt, argon2Params(pim), ARGON2_OUTPUT_SIZE, onProgress);
    const key = output.slice(0, HEADER_KEY_SIZE);
    output.fill(0);
    return key;
  }
  const material = await crypto.subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: kdf, salt, iterations: pbkdf2Iterations(pim) },
    material,
    HEADER_KEY_SIZE * 8,
  );
  return new Uint8Array(bits);
}
