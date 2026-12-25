// Argon2id version 0x13 (RFC 9106), restreint à ce qu'utilise VeraCrypt :
// une seule voie (p = 1), sans secret ni données associées.
//
// La mémoire est fournie par JavaScript, déjà dimensionnée : la matrice commence
// à MATRIX. Le remplissage se fait tranche par tranche pour que l'appelant
// puisse afficher la progression.

const MATRIX: usize = 65536;
const BLOCK: usize = 1024;
const SLICES: u32 = 4;
const ADDRESSES: u32 = 128;

const IO = memory.data(1024); // mot de passe || sel en entrée, clé dérivée en sortie
const BLAKE_H = memory.data(64, 16);
const BLAKE_M = memory.data(128, 16);
const BLAKE_V = memory.data(128, 16);
const BLAKE_IN = memory.data(2048, 16);
const HASH = memory.data(64, 16);
const H0 = memory.data(72, 16);
const R = memory.data(1024, 16);
const Z = memory.data(1024, 16);
const ZERO = memory.data(1024, 16);
const INPUT = memory.data(1024, 16);
const ADDRESS = memory.data(1024, 16);

const BLAKE_IV = memory.data<u64>([
  0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1,
  0x510e527fade682d1, 0x9b05688c2b3e6c1f, 0x1f83d9abfb41bd6b, 0x5be0cd19137e2179,
]);

const BLAKE_SIGMA = memory.data<u8>([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
  7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
  2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
  13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
  10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
]);

let laneLength: u32 = 0;
let segmentLength: u32 = 0;
let iterations: u32 = 0;

export function ioPointer(): usize {
  return IO;
}

// ---------------------------------------------------------------- BLAKE2b

function blakeG(a: usize, b: usize, c: usize, d: usize, x: u64, y: u64): void {
  let va = load<u64>(BLAKE_V + a);
  let vb = load<u64>(BLAKE_V + b);
  let vc = load<u64>(BLAKE_V + c);
  let vd = load<u64>(BLAKE_V + d);
  va = va + vb + x;
  vd = rotr<u64>(vd ^ va, 32);
  vc = vc + vd;
  vb = rotr<u64>(vb ^ vc, 24);
  va = va + vb + y;
  vd = rotr<u64>(vd ^ va, 16);
  vc = vc + vd;
  vb = rotr<u64>(vb ^ vc, 63);
  store<u64>(BLAKE_V + a, va);
  store<u64>(BLAKE_V + b, vb);
  store<u64>(BLAKE_V + c, vc);
  store<u64>(BLAKE_V + d, vd);
}

// @ts-ignore: décorateur AssemblyScript
@inline
function message(sigma: usize, i: usize): u64 {
  return load<u64>(BLAKE_M + (<usize>load<u8>(sigma + i) << 3));
}

function blakeCompress(counter: u64, last: bool): void {
  memory.copy(BLAKE_V, BLAKE_H, 64);
  memory.copy(BLAKE_V + 64, BLAKE_IV, 64);
  store<u64>(BLAKE_V + 96, load<u64>(BLAKE_V + 96) ^ counter);
  if (last) store<u64>(BLAKE_V + 112, ~load<u64>(BLAKE_V + 112));
  for (let round = 0; round < 12; round++) {
    const s = BLAKE_SIGMA + <usize>((round % 10) * 16);
    blakeG(0, 32, 64, 96, message(s, 0), message(s, 1));
    blakeG(8, 40, 72, 104, message(s, 2), message(s, 3));
    blakeG(16, 48, 80, 112, message(s, 4), message(s, 5));
    blakeG(24, 56, 88, 120, message(s, 6), message(s, 7));
    blakeG(0, 40, 80, 120, message(s, 8), message(s, 9));
    blakeG(8, 48, 88, 96, message(s, 10), message(s, 11));
    blakeG(16, 56, 64, 104, message(s, 12), message(s, 13));
    blakeG(24, 32, 72, 112, message(s, 14), message(s, 15));
  }
  for (let i: usize = 0; i < 64; i += 8) {
    store<u64>(BLAKE_H + i, load<u64>(BLAKE_H + i) ^ load<u64>(BLAKE_V + i) ^ load<u64>(BLAKE_V + 64 + i));
  }
}

/** BLAKE2b sans clé ; l'empreinte complète (64 octets) est écrite dans `out`, tronquée à `outLength`. */
function blake2b(out: usize, outLength: u32, input: usize, inputLength: u32): void {
  memory.copy(BLAKE_H, BLAKE_IV, 64);
  store<u64>(BLAKE_H, load<u64>(BLAKE_H) ^ 0x01010000 ^ <u64>outLength);
  let done: u32 = 0;
  while (inputLength - done > 128) {
    memory.copy(BLAKE_M, input + done, 128);
    done += 128;
    blakeCompress(done, false);
  }
  const rest = inputLength - done;
  memory.fill(BLAKE_M, 0, 128);
  memory.copy(BLAKE_M, input + done, rest);
  blakeCompress(inputLength, true);
  memory.copy(out, BLAKE_H, outLength);
}

/** Fonction H' de la RFC 9106 (§3.3). Seules des sorties de plus de 64 octets sont utilisées. */
function hashPrime(out: usize, outLength: u32, input: usize, inputLength: u32): void {
  store<u32>(BLAKE_IN, outLength);
  memory.copy(BLAKE_IN + 4, input, inputLength);
  if (outLength <= 64) {
    blake2b(out, outLength, BLAKE_IN, inputLength + 4);
    return;
  }
  blake2b(HASH, 64, BLAKE_IN, inputLength + 4);
  while (true) {
    memory.copy(out, HASH, 32);
    out += 32;
    outLength -= 32;
    memory.copy(BLAKE_IN, HASH, 64);
    if (outLength <= 64) break;
    blake2b(HASH, 64, BLAKE_IN, 64);
  }
  blake2b(out, outLength, BLAKE_IN, 64);
}

// ---------------------------------------------------------------- Fonction de compression G

// @ts-ignore: décorateur AssemblyScript
@inline
function blamka(x: v128, y: v128): v128 {
  const product = i64x2.extmul_low_i32x4_u(
    i32x4.shuffle(x, x, 0, 2, 0, 2),
    i32x4.shuffle(y, y, 0, 2, 0, 2),
  );
  return i64x2.add(i64x2.add(x, y), i64x2.add(product, product));
}

// @ts-ignore: décorateur AssemblyScript
@inline
function rotr32(x: v128): v128 {
  return i32x4.shuffle(x, x, 1, 0, 3, 2);
}

// @ts-ignore: décorateur AssemblyScript
@inline
function rotr24(x: v128): v128 {
  return i8x16.shuffle(x, x, 3, 4, 5, 6, 7, 0, 1, 2, 11, 12, 13, 14, 15, 8, 9, 10);
}

// @ts-ignore: décorateur AssemblyScript
@inline
function rotr16(x: v128): v128 {
  return i8x16.shuffle(x, x, 2, 3, 4, 5, 6, 7, 0, 1, 10, 11, 12, 13, 14, 15, 8, 9);
}

// @ts-ignore: décorateur AssemblyScript
@inline
function rotr63(x: v128): v128 {
  return v128.xor(i64x2.add(x, x), i64x2.shr_u(x, 63));
}

/** Permutation P appliquée à 8 vecteurs de 128 bits espacés de `step` octets. */
// @ts-ignore: décorateur AssemblyScript
@inline
function permute(p: usize, step: usize): void {
  let a0 = v128.load(p);
  let a1 = v128.load(p + step);
  let b0 = v128.load(p + step * 2);
  let b1 = v128.load(p + step * 3);
  let c0 = v128.load(p + step * 4);
  let c1 = v128.load(p + step * 5);
  let d0 = v128.load(p + step * 6);
  let d1 = v128.load(p + step * 7);

  // Colonnes
  a0 = blamka(a0, b0);
  a1 = blamka(a1, b1);
  d0 = rotr32(v128.xor(d0, a0));
  d1 = rotr32(v128.xor(d1, a1));
  c0 = blamka(c0, d0);
  c1 = blamka(c1, d1);
  b0 = rotr24(v128.xor(b0, c0));
  b1 = rotr24(v128.xor(b1, c1));
  a0 = blamka(a0, b0);
  a1 = blamka(a1, b1);
  d0 = rotr16(v128.xor(d0, a0));
  d1 = rotr16(v128.xor(d1, a1));
  c0 = blamka(c0, d0);
  c1 = blamka(c1, d1);
  b0 = rotr63(v128.xor(b0, c0));
  b1 = rotr63(v128.xor(b1, c1));

  // Mise en diagonale (c0 et c1 sont échangés dans les opérations suivantes)
  let t0 = i64x2.shuffle(b0, b1, 1, 2);
  let t1 = i64x2.shuffle(b1, b0, 1, 2);
  b0 = t0;
  b1 = t1;
  t0 = i64x2.shuffle(d1, d0, 1, 2);
  t1 = i64x2.shuffle(d0, d1, 1, 2);
  d0 = t0;
  d1 = t1;

  a0 = blamka(a0, b0);
  a1 = blamka(a1, b1);
  d0 = rotr32(v128.xor(d0, a0));
  d1 = rotr32(v128.xor(d1, a1));
  c1 = blamka(c1, d0);
  c0 = blamka(c0, d1);
  b0 = rotr24(v128.xor(b0, c1));
  b1 = rotr24(v128.xor(b1, c0));
  a0 = blamka(a0, b0);
  a1 = blamka(a1, b1);
  d0 = rotr16(v128.xor(d0, a0));
  d1 = rotr16(v128.xor(d1, a1));
  c1 = blamka(c1, d0);
  c0 = blamka(c0, d1);
  b0 = rotr63(v128.xor(b0, c1));
  b1 = rotr63(v128.xor(b1, c0));

  // Retour en colonnes
  t0 = i64x2.shuffle(b1, b0, 1, 2);
  t1 = i64x2.shuffle(b0, b1, 1, 2);
  b0 = t0;
  b1 = t1;
  t0 = i64x2.shuffle(d0, d1, 1, 2);
  t1 = i64x2.shuffle(d1, d0, 1, 2);
  d0 = t0;
  d1 = t1;

  v128.store(p, a0);
  v128.store(p + step, a1);
  v128.store(p + step * 2, b0);
  v128.store(p + step * 3, b1);
  v128.store(p + step * 4, c0);
  v128.store(p + step * 5, c1);
  v128.store(p + step * 6, d0);
  v128.store(p + step * 7, d1);
}

/** next = G(prev, ref), combiné par XOR avec l'ancien contenu si `withXor`. */
function compress(prev: usize, ref: usize, next: usize, withXor: bool): void {
  for (let i: usize = 0; i < BLOCK; i += 16) {
    const x = v128.xor(v128.load(prev + i), v128.load(ref + i));
    v128.store(Z + i, x);
    v128.store(R + i, withXor ? v128.xor(x, v128.load(next + i)) : x);
  }
  for (let i: usize = 0; i < BLOCK; i += 128) permute(Z + i, 16);
  for (let i: usize = 0; i < 128; i += 16) permute(Z + i, 128);
  for (let i: usize = 0; i < BLOCK; i += 16) {
    v128.store(next + i, v128.xor(v128.load(Z + i), v128.load(R + i)));
  }
}

// ---------------------------------------------------------------- Interface

/** Prépare la matrice. Le mot de passe et le sel sont lus à la suite dans le tampon d'E/S. */
export function init(passwordLength: u32, saltLength: u32, memoryKiB: u32, passes: u32, tagLength: u32): void {
  segmentLength = memoryKiB / SLICES;
  laneLength = segmentLength * SLICES;
  iterations = passes;

  // H0 est calculé sur BLAKE_IN : 10 champs de 32 bits + mot de passe + sel < 2048 octets.
  let p = BLAKE_IN;
  store<u32>(p, 1); // voies
  store<u32>(p + 4, tagLength);
  store<u32>(p + 8, memoryKiB);
  store<u32>(p + 12, passes);
  store<u32>(p + 16, 0x13); // version
  store<u32>(p + 20, 2); // Argon2id
  store<u32>(p + 24, passwordLength);
  p += 28;
  memory.copy(p, IO, passwordLength);
  p += passwordLength;
  store<u32>(p, saltLength);
  memory.copy(p + 4, IO + passwordLength, saltLength);
  p += 4 + saltLength;
  store<u64>(p, 0); // ni secret, ni données associées
  p += 8;
  blake2b(H0, 64, BLAKE_IN, <u32>(p - BLAKE_IN));

  store<u32>(H0 + 64, 0);
  store<u32>(H0 + 68, 0);
  hashPrime(MATRIX, <u32>BLOCK, H0, 72);
  store<u32>(H0 + 64, 1);
  hashPrime(MATRIX + BLOCK, <u32>BLOCK, H0, 72);

  memory.fill(IO, 0, 1024);
  memory.fill(BLAKE_IN, 0, 2048);
  memory.fill(BLAKE_M, 0, 128);
}

function nextAddresses(): void {
  store<u64>(INPUT + 48, load<u64>(INPUT + 48) + 1);
  compress(ZERO, INPUT, ADDRESS, false);
  compress(ZERO, ADDRESS, ADDRESS, false);
}

/** Remplit une tranche (0 à 3) d'une passe. */
export function fillSlice(pass: u32, slice: u32): void {
  const independent = pass == 0 && slice < 2;
  if (independent) {
    memory.fill(INPUT, 0, BLOCK);
    store<u64>(INPUT, pass);
    store<u64>(INPUT + 16, slice);
    store<u64>(INPUT + 24, laneLength);
    store<u64>(INPUT + 32, iterations);
    store<u64>(INPUT + 40, 2);
  }

  let index: u32 = 0;
  if (pass == 0 && slice == 0) {
    index = 2; // les deux premiers blocs viennent de H0
    nextAddresses();
  }

  const first = slice * segmentLength;
  const areaBase = pass == 0 ? first : laneLength - segmentLength;
  const areaStart: u32 = pass == 0 || slice == SLICES - 1 ? 0 : first + segmentLength;
  let current = first + index;
  let previous = current == 0 ? laneLength - 1 : current - 1;

  for (; index < segmentLength; index++) {
    let random: u64;
    if (independent) {
      if (index % ADDRESSES == 0) nextAddresses();
      random = load<u64>(ADDRESS + (<usize>(index % ADDRESSES) << 3));
    } else {
      random = load<u64>(MATRIX + <usize>previous * BLOCK);
    }

    const area: u64 = areaBase + index - 1;
    let x: u64 = random & 0xffffffff;
    x = (x * x) >> 32;
    let reference: u32 = areaStart + <u32>(area - 1 - ((area * x) >> 32));
    if (reference >= laneLength) reference -= laneLength;

    compress(
      MATRIX + <usize>previous * BLOCK,
      MATRIX + <usize>reference * BLOCK,
      MATRIX + <usize>current * BLOCK,
      pass != 0,
    );
    previous = current;
    current++;
  }
}

/** Écrit la clé dérivée dans le tampon d'E/S. */
export function finalize(tagLength: u32): void {
  hashPrime(IO, tagLength, MATRIX + <usize>(laneLength - 1) * BLOCK, <u32>BLOCK);
  memory.fill(H0, 0, 72);
  memory.fill(HASH, 0, 64);
  memory.fill(BLAKE_IN, 0, 2048);
}
