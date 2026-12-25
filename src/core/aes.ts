// AES-256, chiffrement seul. WebCrypto n'expose pas AES-ECB : cette version sert
// uniquement à calculer les « tweaks » XTS (un bloc de 16 octets par secteur de 512).
// Le déchiffrement des données passe par WebCrypto.
//
// Les colonnes de l'état sont des mots de 32 bits petit-boutistes.

const SBOX = new Uint8Array(256);
const TABLE = new Uint32Array(256);

for (let p = 1, q = 1, first = true; first || p !== 1; first = false) {
  p = (p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0)) & 0xff; // p × 3
  q ^= q << 1; // q ÷ 3
  q ^= q << 2;
  q ^= q << 4;
  q &= 0xff;
  if (q & 0x80) q ^= 0x09;
  SBOX[p] = (q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4) ^ 0x63) & 0xff;
}
SBOX[0] = 0x63;
for (let i = 0; i < 256; i++) {
  const s = SBOX[i]!;
  const s2 = (s << 1) ^ (s & 0x80 ? 0x11b : 0);
  TABLE[i] = s2 | (s << 8) | (s << 16) | ((s2 ^ s) << 24);
}

function rotl8(x: number, n: number): number {
  return ((x << n) | (x >>> (8 - n))) & 0xff;
}

function rotl(x: number, n: number): number {
  return (x << n) | (x >>> (32 - n));
}

function substitute(w: number): number {
  return SBOX[w & 0xff]! | (SBOX[(w >>> 8) & 0xff]! << 8) | (SBOX[(w >>> 16) & 0xff]! << 16) | (SBOX[w >>> 24]! << 24);
}

const ROUNDS = 14;

export class Aes256Encryptor {
  readonly #keys = new Uint32Array(4 * (ROUNDS + 1));

  constructor(key: Uint8Array) {
    if (key.length !== 32) throw new RangeError('Clé AES-256 attendue');
    const k = this.#keys;
    const view = new DataView(key.buffer, key.byteOffset, 32);
    for (let i = 0; i < 8; i++) k[i] = view.getUint32(i * 4, true);
    let rcon = 1;
    for (let i = 8; i < k.length; i++) {
      let t = k[i - 1]!;
      if (i % 8 === 0) {
        t = substitute(rotl(t, 24)) ^ rcon;
        rcon <<= 1;
      } else if (i % 8 === 4) {
        t = substitute(t);
      }
      k[i] = k[i - 8]! ^ t;
    }
  }

  /** Chiffre sur place le bloc `block[0..3]`. */
  encrypt(block: Uint32Array): void {
    const k = this.#keys;
    let a = block[0]! ^ k[0]!;
    let b = block[1]! ^ k[1]!;
    let c = block[2]! ^ k[2]!;
    let d = block[3]! ^ k[3]!;
    let i = 4;
    for (let round = 1; round < ROUNDS; round++, i += 4) {
      const a2 = mix(a, b, c, d) ^ k[i]!;
      const b2 = mix(b, c, d, a) ^ k[i + 1]!;
      const c2 = mix(c, d, a, b) ^ k[i + 2]!;
      d = mix(d, a, b, c) ^ k[i + 3]!;
      a = a2;
      b = b2;
      c = c2;
    }
    block[0] = last(a, b, c, d) ^ k[i]!;
    block[1] = last(b, c, d, a) ^ k[i + 1]!;
    block[2] = last(c, d, a, b) ^ k[i + 2]!;
    block[3] = last(d, a, b, c) ^ k[i + 3]!;
  }

  wipe(): void {
    this.#keys.fill(0);
  }
}

/** SubBytes, ShiftRows et MixColumns pour une colonne. */
function mix(a: number, b: number, c: number, d: number): number {
  return (
    TABLE[a & 0xff]! ^
    rotl(TABLE[(b >>> 8) & 0xff]!, 8) ^
    rotl(TABLE[(c >>> 16) & 0xff]!, 16) ^
    rotl(TABLE[d >>> 24]!, 24)
  );
}

function last(a: number, b: number, c: number, d: number): number {
  return SBOX[a & 0xff]! | (SBOX[(b >>> 8) & 0xff]! << 8) | (SBOX[(c >>> 16) & 0xff]! << 16) | (SBOX[d >>> 24]! << 24);
}
