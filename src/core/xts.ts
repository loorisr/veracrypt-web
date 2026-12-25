import { Aes256Encryptor } from './aes.ts';

/** Taille d'une unité de données XTS dans VeraCrypt, quel que soit le secteur du volume. */
export const XTS_UNIT = 512;

const WORDS_PER_UNIT = XTS_UNIT / 4;

/**
 * Déchiffrement AES-256-XTS au-dessus de WebCrypto, qui ne propose que AES-CBC.
 *
 * XTS :  P[i] = D(C[i] ^ T[i]) ^ T[i]
 * CBC :  S[i] = D(X[i]) ^ X[i-1]
 *
 * En passant X[i] = C[i] ^ T[i] à CBC, on obtient P[i] = S[i] ^ X[i-1] ^ T[i] : tous les
 * blocs sont déchiffrés en un seul appel natif. CBC impose un bourrage PKCS#7 : on ajoute
 * donc un bloc qui se déchiffre en bourrage valide, obtenu en chiffrant un message vide
 * avec X[dernier] comme vecteur d'initialisation.
 */
export class XtsDecryptor {
  readonly #dataKey: CryptoKey;
  readonly #tweakCipher: Aes256Encryptor;

  private constructor(dataKey: CryptoKey, tweakCipher: Aes256Encryptor) {
    this.#dataKey = dataKey;
    this.#tweakCipher = tweakCipher;
  }

  /** `key` : 32 octets de clé de données puis 32 octets de clé de tweak. */
  static async create(key: Uint8Array<ArrayBuffer>): Promise<XtsDecryptor> {
    if (key.length !== 64) throw new RangeError('Clé AES-256-XTS de 64 octets attendue');
    const dataKey = await crypto.subtle.importKey('raw', key.subarray(0, 32), 'AES-CBC', false, ['encrypt', 'decrypt']);
    return new XtsDecryptor(dataKey, new Aes256Encryptor(key.subarray(32, 64)));
  }

  /** Déchiffre `data` (multiple de 16 octets), qui commence au début de l'unité `firstUnit`. */
  async decrypt(data: Uint8Array, firstUnit: number): Promise<Uint8Array<ArrayBuffer>> {
    const length = data.length;
    if (length === 0) return new Uint8Array(0);
    if (length % 16 !== 0) throw new RangeError('Longueur XTS non multiple de 16');

    const input = new Uint8Array(length + 16);
    input.set(data);
    const x = new Uint32Array(input.buffer);
    const mask = new Uint32Array(length / 4); // T[i] ^ X[i-1]
    this.#applyTweaks(x, mask, firstUnit);

    const lastBlock = input.slice(length - 16, length);
    const padding = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: lastBlock }, this.#dataKey, new Uint8Array(0));
    input.set(new Uint8Array(padding), length);

    const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, this.#dataKey, input);
    const words = new Uint32Array(plain);
    for (let i = 0; i < words.length; i++) words[i]! ^= mask[i]!;
    return new Uint8Array(plain);
  }

  wipe(): void {
    this.#tweakCipher.wipe();
  }

  #applyTweaks(x: Uint32Array, mask: Uint32Array, firstUnit: number): void {
    const count = mask.length;
    const tweak = new Uint32Array(4);
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    let p3 = 0;
    for (let start = 0, unit = firstUnit; start < count; start += WORDS_PER_UNIT, unit++) {
      tweak[0] = unit;
      tweak[1] = Math.floor(unit / 2 ** 32);
      tweak[2] = 0;
      tweak[3] = 0;
      this.#tweakCipher.encrypt(tweak);
      let t0 = tweak[0]!;
      let t1 = tweak[1]!;
      let t2 = tweak[2]!;
      let t3 = tweak[3]!;
      const end = Math.min(start + WORDS_PER_UNIT, count);
      for (let i = start; i < end; i += 4) {
        mask[i] = t0 ^ p0;
        mask[i + 1] = t1 ^ p1;
        mask[i + 2] = t2 ^ p2;
        mask[i + 3] = t3 ^ p3;
        x[i] = p0 = x[i]! ^ t0;
        x[i + 1] = p1 = x[i + 1]! ^ t1;
        x[i + 2] = p2 = x[i + 2]! ^ t2;
        x[i + 3] = p3 = x[i + 3]! ^ t3;
        // Tweak suivant : multiplication par x dans GF(2^128)
        const carry = t3 >>> 31;
        t3 = (t3 << 1) | (t2 >>> 31);
        t2 = (t2 << 1) | (t1 >>> 31);
        t1 = (t1 << 1) | (t0 >>> 31);
        t0 = (t0 << 1) ^ (carry * 0x87);
      }
    }
  }
}
