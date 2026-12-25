import type { ByteSource } from '../source.ts';
import { ClusterReader, corrupt } from './clusters.ts';
import { type FileSystem, type FsNode, safeName } from './types.ts';

const ENTRY_SIZE = 32;
const TYPE_LABEL = 0x83;
const TYPE_FILE = 0x85;
const TYPE_STREAM = 0xc0;
const TYPE_NAME = 0xc1;
const ATTR_HIDDEN = 0x02;
const ATTR_SYSTEM = 0x04;
const ATTR_DIRECTORY = 0x10;
const FLAG_NO_FAT_CHAIN = 0x02;

export class ExFatFileSystem implements FileSystem {
  readonly type = 'exFAT';
  readonly label: string;
  readonly root: FsNode;
  readonly #clusters: ClusterReader;

  private constructor(label: string, root: FsNode, clusters: ClusterReader) {
    this.label = label;
    this.root = root;
    this.#clusters = clusters;
  }

  /** Renvoie `null` si le secteur d'amorçage n'est pas celui d'un volume exFAT. */
  static async open(source: ByteSource, boot: Uint8Array<ArrayBuffer>): Promise<ExFatFileSystem | null> {
    if (new TextDecoder('latin1').decode(boot.subarray(3, 11)) !== 'EXFAT   ') return null;
    const view = new DataView(boot.buffer, boot.byteOffset, boot.byteLength);
    const sectorShift = view.getUint8(108);
    const clusterShift = view.getUint8(109);
    if (sectorShift < 9 || sectorShift > 12 || clusterShift > 25 - sectorShift) throw corrupt('géométrie exFAT invalide');
    const sectorSize = 2 ** sectorShift;
    const fatSectors = view.getUint32(84, true);
    const clusterCount = view.getUint32(92, true);
    if (fatSectors * sectorSize < (clusterCount + 2) * 4) throw corrupt('table d’allocation trop courte');
    const secondFat = (view.getUint16(106, true) & 1) !== 0 && view.getUint8(110) === 2;

    const clusters = new ClusterReader(source, {
      fatOffset: (view.getUint32(80, true) + (secondFat ? fatSectors : 0)) * sectorSize,
      fatBits: 32,
      fatMask: 0xffffffff,
      heapOffset: view.getUint32(88, true) * sectorSize,
      clusterSize: sectorSize * 2 ** clusterShift,
      clusterCount,
    });
    const root: FsNode = {
      name: '',
      isDirectory: true,
      size: 0,
      modified: null,
      hidden: false,
      firstCluster: view.getUint32(96, true),
      contiguous: false,
      validSize: 0,
    };
    const label = await new ExFatFileSystem('', root, clusters).#readLabel();
    return new ExFatFileSystem(label, root, clusters);
  }

  async list(directory: FsNode): Promise<FsNode[]> {
    const nodes: FsNode[] = [];
    let set: Uint8Array[] = [];
    let expected = 0;
    for await (const entry of this.#entries(directory)) {
      if (entry[0] === TYPE_FILE) {
        set = [entry];
        expected = entry[1]! + 1;
      } else if (set.length > 0 && set.length < expected && entry[0]! >= 0xc0) {
        set.push(entry);
      } else {
        set = []; // carte d'allocation, table de majuscules, nom du volume, ou série interrompue
        continue;
      }
      if (set.length === expected) {
        const node = parseEntrySet(set);
        if (node) nodes.push(node);
        set = [];
      }
    }
    return nodes;
  }

  read(file: FsNode, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.#clusters.readFile(file, offset, length);
  }

  async #readLabel(): Promise<string> {
    for await (const entry of this.#entries(this.root)) {
      if (entry[0] === TYPE_LABEL) return decodeUtf16(entry.subarray(2, 2 + 2 * Math.min(entry[1]!, 11)));
    }
    return '';
  }

  async *#entries(directory: FsNode): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    // Seule la racine n'indique pas sa taille.
    const size = directory === this.root ? null : directory.size;
    for await (const block of this.#clusters.readDirectory(directory, size)) {
      for (let i = 0; i < block.length; i += ENTRY_SIZE) {
        if (block[i] === 0) return;
        yield block.subarray(i, i + ENTRY_SIZE);
      }
    }
  }
}

/** Un fichier exFAT est décrit par une entrée principale, une entrée de flux et ses entrées de nom. */
function parseEntrySet(set: Uint8Array[]): FsNode | null {
  const file = set[0]!;
  const stream = set[1];
  if (!stream || stream[0] !== TYPE_STREAM) return null;
  const fileView = new DataView(file.buffer, file.byteOffset, ENTRY_SIZE);
  if (fileView.getUint16(2, true) !== checksum(set)) return null;

  const nameLength = stream[3]!;
  let name = '';
  for (const entry of set.slice(2)) {
    if (entry[0] === TYPE_NAME) name += decodeUtf16(entry.subarray(2, 32));
  }
  const streamView = new DataView(stream.buffer, stream.byteOffset, ENTRY_SIZE);
  const attributes = fileView.getUint16(4, true);
  const size = Number(streamView.getBigUint64(24, true));
  return {
    name: safeName(name.slice(0, nameLength)),
    isDirectory: (attributes & ATTR_DIRECTORY) !== 0,
    size,
    modified: exFatDate(fileView.getUint32(12, true), file[21]!, file[23]!),
    hidden: (attributes & (ATTR_HIDDEN | ATTR_SYSTEM)) !== 0,
    firstCluster: streamView.getUint32(20, true),
    contiguous: (stream[1]! & FLAG_NO_FAT_CHAIN) !== 0,
    validSize: Math.min(size, Number(streamView.getBigUint64(8, true))),
  };
}

function checksum(set: Uint8Array[]): number {
  let sum = 0;
  set.forEach((entry, index) => {
    for (let i = 0; i < ENTRY_SIZE; i++) {
      if (index === 0 && (i === 2 || i === 3)) continue;
      sum = (((sum & 1) << 15) + (sum >> 1) + entry[i]!) & 0xffff;
    }
  });
  return sum;
}

function decodeUtf16(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) text += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
  return text;
}

/** `offset` : décalage UTC par quarts d'heure sur 7 bits signés, valable si le bit 7 est à 1. */
function exFatDate(timestamp: number, centiseconds: number, offset: number): number | null {
  if (timestamp === 0) return null;
  const parts = [
    1980 + (timestamp >>> 25),
    ((timestamp >>> 21) & 15) - 1,
    (timestamp >>> 16) & 31,
    (timestamp >>> 11) & 31,
    (timestamp >>> 5) & 63,
    (timestamp & 31) * 2,
    centiseconds * 10,
  ] as const;
  if (!(offset & 0x80)) return new Date(...parts).getTime();
  const quarters = ((offset & 0x7f) << 25) >> 25;
  return Date.UTC(...parts) - quarters * 15 * 60_000;
}
