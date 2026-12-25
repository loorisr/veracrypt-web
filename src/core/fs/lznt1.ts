import { corrupt } from './clusters.ts';

const CHUNK_SIZE = 4096;

/**
 * Décompresse une unité NTFS (LZNT1, voir [MS-XCA] §2.5). Elle est découpée en blocs qui
 * produisent chacun 4096 octets ; ce qui n'est pas décrit vaut zéro.
 */
export function decompressLznt1(input: Uint8Array, outputSize: number): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(outputSize);
  let position = 0;
  for (let start = 0; start < outputSize && position + 2 <= input.length; start += CHUNK_SIZE) {
    const header = input[position]! | (input[position + 1]! << 8);
    if (header === 0) break;
    position += 2;
    const end = position + (header & 0xfff) + 1;
    const limit = Math.min(start + CHUNK_SIZE, outputSize);
    if (end > input.length) throw corrupt('données compressées incomplètes');
    if (header & 0x8000) {
      decompressChunk(input.subarray(position, end), output, start, limit);
    } else {
      if (end - position > limit - start) throw corrupt('données compressées invalides');
      output.set(input.subarray(position, end), start);
    }
    position = end;
  }
  return output;
}

function decompressChunk(input: Uint8Array, output: Uint8Array, start: number, limit: number): void {
  let position = 0;
  let out = start;
  while (position < input.length) {
    let tags = input[position++]!;
    for (let bit = 0; bit < 8 && position < input.length; bit++, tags >>= 1) {
      if (!(tags & 1)) {
        if (out >= limit) throw corrupt('données compressées invalides');
        output[out++] = input[position++]!;
        continue;
      }
      // Répétition : plus on avance dans le bloc, plus la distance occupe de bits.
      if (position + 2 > input.length) throw corrupt('données compressées incomplètes');
      const token = input[position]! | (input[position + 1]! << 8);
      position += 2;
      let lengthBits = 12;
      for (let i = out - start - 1; i >= 16; i >>= 1) lengthBits--;
      const distance = (token >> lengthBits) + 1;
      const length = (token & ((1 << lengthBits) - 1)) + 3;
      if (distance > out - start || out + length > limit) throw corrupt('données compressées invalides');
      for (const stop = out + length; out < stop; out++) output[out] = output[out - distance]!;
    }
  }
}
