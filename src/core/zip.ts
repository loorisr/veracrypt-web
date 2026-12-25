import { CRC32_INIT, crc32Final, crc32Update } from './crc32.ts';

export interface ZipEntry {
  /** Chemin avec « / » ; se termine par « / » pour un répertoire. */
  path: string;
  size: number;
  modified: number | null;
  data: AsyncIterable<Uint8Array<ArrayBuffer>>;
}

const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const FLAGS = 0x0808; // tailles et CRC après les données ; noms en UTF-8

/**
 * Archive ZIP produite à la volée, sans compression, pour ne jamais garder un fichier entier
 * en mémoire. Utilise ZIP64 au-delà de 4 Gio ou de 65 535 entrées.
 */
export async function* zipStream(entries: AsyncIterable<ZipEntry>): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let count = 0;

  for await (const entry of entries) {
    const name = new TextEncoder().encode(entry.path);
    const { date, time } = dosDateTime(entry.modified);
    const zip64 = entry.size >= MAX32;
    const start = offset;

    const local = new Writer(30 + name.length + (zip64 ? 20 : 0));
    local.u32(0x04034b50).u16(zip64 ? 45 : 20).u16(FLAGS).u16(0).u16(time).u16(date);
    local.u32(0).u32(zip64 ? MAX32 : 0).u32(zip64 ? MAX32 : 0).u16(name.length).u16(zip64 ? 20 : 0).bytes(name);
    if (zip64) local.u16(1).u16(16).u64(0).u64(0);
    yield local.data;
    offset += local.data.length;

    let crc = CRC32_INIT;
    let size = 0;
    for await (const chunk of entry.data) {
      crc = crc32Update(crc, chunk);
      size += chunk.length;
      yield chunk;
    }
    if (size !== entry.size) throw new Error(`Taille inattendue pour « ${entry.path} »`);
    offset += size;
    crc = crc32Final(crc);

    const descriptor = new Writer(zip64 ? 24 : 16);
    descriptor.u32(0x08074b50).u32(crc);
    if (zip64) descriptor.u64(size).u64(size);
    else descriptor.u32(size).u32(size);
    yield descriptor.data;
    offset += descriptor.data.length;

    const farStart = start >= MAX32;
    const extra = (zip64 ? 16 : 0) + (farStart ? 8 : 0);
    const needs64 = extra > 0;
    const header = new Writer(46 + name.length + (needs64 ? 4 + extra : 0));
    header.u32(0x02014b50).u16(needs64 ? 45 : 20).u16(needs64 ? 45 : 20).u16(FLAGS).u16(0).u16(time).u16(date);
    header.u32(crc).u32(zip64 ? MAX32 : size).u32(zip64 ? MAX32 : size);
    header.u16(name.length).u16(needs64 ? 4 + extra : 0).u16(0).u16(0).u16(0);
    header.u32(entry.path.endsWith('/') ? 0x10 : 0).u32(farStart ? MAX32 : start).bytes(name);
    if (needs64) header.u16(1).u16(extra);
    if (zip64) header.u64(size).u64(size);
    if (farStart) header.u64(start);
    central.push(header.data);
    count++;
  }

  const centralStart = offset;
  let centralSize = 0;
  for (const header of central) {
    yield header;
    centralSize += header.length;
  }

  if (count >= MAX16 || centralStart >= MAX32 || centralSize >= MAX32) {
    const end64 = new Writer(76);
    end64.u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(count).u64(count).u64(centralSize).u64(centralStart);
    end64.u32(0x07064b50).u32(0).u64(centralStart + centralSize).u32(1);
    yield end64.data;
  }
  const end = new Writer(22);
  end.u32(0x06054b50).u16(0).u16(0).u16(Math.min(count, MAX16)).u16(Math.min(count, MAX16));
  end.u32(Math.min(centralSize, MAX32)).u32(Math.min(centralStart, MAX32)).u16(0);
  yield end.data;
}

class Writer {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly #view: DataView;
  #position = 0;

  constructor(size: number) {
    this.data = new Uint8Array(size);
    this.#view = new DataView(this.data.buffer);
  }

  u16(value: number): this {
    this.#view.setUint16(this.#position, value, true);
    this.#position += 2;
    return this;
  }

  u32(value: number): this {
    this.#view.setUint32(this.#position, value, true);
    this.#position += 4;
    return this;
  }

  u64(value: number): this {
    this.#view.setBigUint64(this.#position, BigInt(value), true);
    this.#position += 8;
    return this;
  }

  bytes(value: Uint8Array): this {
    this.data.set(value, this.#position);
    this.#position += value.length;
    return this;
  }
}

function dosDateTime(modified: number | null): { date: number; time: number } {
  const d = new Date(modified ?? 0);
  const year = d.getFullYear();
  if (modified === null || year < 1980 || year > 2107) return { date: 0x21, time: 0 }; // 1er janvier 1980
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}
