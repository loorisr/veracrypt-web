import type { ByteSource } from '../source.ts';
import { type ClusterNode, ClusterReader, corrupt } from './clusters.ts';
import { type FileSystem, safeName } from './types.ts';

const ENTRY_SIZE = 32;
const ATTR_HIDDEN = 0x02;
const ATTR_SYSTEM = 0x04;
const ATTR_VOLUME_LABEL = 0x08;
const ATTR_DIRECTORY = 0x10;
const ATTR_LONG_NAME = 0x0f;

/** Moitié haute de la page de codes 850, utilisée pour les noms courts en Europe de l'Ouest. */
const CP850 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0';

/** FAT12, FAT16 et FAT32, avec noms longs. */
export class FatFileSystem implements FileSystem {
  readonly type: string;
  readonly label: string;
  readonly root: ClusterNode;
  readonly warning = null;
  readonly #clusters: ClusterReader;
  /** FAT12/16 : la racine est une zone fixe, hors des clusters. */
  readonly #fixedRoot: { offset: number; size: number } | null;

  private constructor(type: string, label: string, root: ClusterNode, clusters: ClusterReader, fixedRoot: { offset: number; size: number } | null) {
    this.type = type;
    this.label = label;
    this.root = root;
    this.#clusters = clusters;
    this.#fixedRoot = fixedRoot;
  }

  /** Renvoie `null` si le secteur d'amorçage n'est pas celui d'un volume FAT. */
  static async open(source: ByteSource, boot: Uint8Array<ArrayBuffer>): Promise<FatFileSystem | null> {
    const view = new DataView(boot.buffer, boot.byteOffset, boot.byteLength);
    const sectorSize = view.getUint16(11, true);
    const sectorsPerCluster = view.getUint8(13);
    const reserved = view.getUint16(14, true);
    const fatCount = view.getUint8(16);
    const rootEntries = view.getUint16(17, true);
    const totalSectors = view.getUint16(19, true) || view.getUint32(32, true);
    const fatSize16 = view.getUint16(22, true);
    const isFat32 = fatSize16 === 0;
    const fatSize = fatSize16 || view.getUint32(36, true);
    if (
      view.getUint16(510) !== 0x55aa ||
      ![512, 1024, 2048, 4096].includes(sectorSize) ||
      sectorsPerCluster === 0 ||
      (sectorsPerCluster & (sectorsPerCluster - 1)) !== 0 ||
      reserved === 0 ||
      fatCount === 0 ||
      fatSize === 0 ||
      (rootEntries === 0) !== isFat32
    ) {
      return null;
    }

    const rootSectors = Math.ceil((rootEntries * ENTRY_SIZE) / sectorSize);
    const rootSector = reserved + fatCount * fatSize;
    const heapSector = rootSector + rootSectors;
    const clusterCount = Math.floor((totalSectors - heapSector) / sectorsPerCluster);
    if (clusterCount < 1) return null;
    const fatBits = isFat32 ? 32 : clusterCount < 4085 ? 12 : 16;
    if (fatSize * sectorSize * 8 < (clusterCount + 2) * fatBits) throw corrupt('table d’allocation trop courte');

    // FAT32 : le bit 7 désactive la copie automatique, les bits 0 à 3 désignent la FAT active.
    const extendedFlags = isFat32 ? view.getUint16(40, true) : 0;
    const activeFat = extendedFlags & 0x80 ? extendedFlags & 0x0f : 0;
    if (activeFat >= fatCount) throw corrupt('table d’allocation active inexistante');

    const clusters = new ClusterReader(source, {
      fatOffset: (reserved + activeFat * fatSize) * sectorSize,
      fatBits,
      fatMask: isFat32 ? 0x0fffffff : (1 << fatBits) - 1,
      heapOffset: heapSector * sectorSize,
      clusterSize: sectorsPerCluster * sectorSize,
      clusterCount,
    });
    const root = directoryNode('', isFat32 ? view.getUint32(44, true) : 0);
    const fixedRoot = isFat32 ? null : { offset: rootSector * sectorSize, size: rootEntries * ENTRY_SIZE };
    const unlabelled = new FatFileSystem(`FAT${fatBits}`, '', root, clusters, fixedRoot);
    const label = await unlabelled.#readLabel();
    return new FatFileSystem(`FAT${fatBits}`, label, root, clusters, fixedRoot);
  }

  async list(directory: ClusterNode): Promise<ClusterNode[]> {
    const nodes: ClusterNode[] = [];
    const longName = new LongNameCollector();
    for await (const entry of this.#entries(directory)) {
      const attributes = entry[11]!;
      if ((attributes & 0x3f) === ATTR_LONG_NAME) {
        longName.add(entry);
        continue;
      }
      const long = longName.take(entry);
      if (attributes & ATTR_VOLUME_LABEL) continue;
      const short = shortName(entry);
      if (short === '.' || short === '..') continue;

      const view = new DataView(entry.buffer, entry.byteOffset, ENTRY_SIZE);
      const isDirectory = (attributes & ATTR_DIRECTORY) !== 0;
      const high = this.type === 'FAT32' ? view.getUint16(20, true) : 0;
      const size = isDirectory ? 0 : view.getUint32(28, true);
      nodes.push({
        name: safeName(long ?? short),
        isDirectory,
        size,
        modified: dosDate(view.getUint16(24, true), view.getUint16(22, true)),
        hidden: (attributes & (ATTR_HIDDEN | ATTR_SYSTEM)) !== 0,
        problem: null,
        firstCluster: high * 65536 + view.getUint16(26, true),
        contiguous: false,
        validSize: size,
      });
    }
    return nodes;
  }

  read(file: ClusterNode, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    return this.#clusters.readFile(file, offset, length);
  }

  async #readLabel(): Promise<string> {
    for await (const entry of this.#entries(this.root)) {
      const attributes = entry[11]!;
      if (attributes & ATTR_VOLUME_LABEL && (attributes & 0x3f) !== ATTR_LONG_NAME) {
        return decodeOem(entry.subarray(0, 11)).trimEnd();
      }
    }
    return '';
  }

  /** Entrées utilisées d'un répertoire, noms longs compris. */
  async *#entries(directory: ClusterNode): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    const blocks =
      this.#fixedRoot && directory.firstCluster === 0
        ? [await this.#clusters.metadata.read(this.#fixedRoot.offset, this.#fixedRoot.size)]
        : this.#clusters.readDirectory(directory.firstCluster === 0 ? this.root : directory, null);
    for await (const block of blocks) {
      for (let i = 0; i < block.length; i += ENTRY_SIZE) {
        if (block[i] === 0) return;
        if (block[i] !== 0xe5) yield block.subarray(i, i + ENTRY_SIZE);
      }
    }
  }
}

/** Assemble les entrées de nom long, stockées de la dernière à la première avant l'entrée courte. */
class LongNameCollector {
  #parts: string[] = [];
  #expected = 0;
  #checksum = -1;

  add(entry: Uint8Array): void {
    const order = entry[0]!;
    if (order & 0x40) {
      this.#parts = [];
      this.#expected = order & 0x3f;
      this.#checksum = entry[13]!;
    } else if (order !== this.#expected || entry[13] !== this.#checksum) {
      this.#reset();
      return;
    }
    let part = '';
    for (const [start, end] of [[1, 11], [14, 26], [28, 32]] as const) {
      for (let i = start; i < end; i += 2) part += String.fromCharCode(entry[i]! | (entry[i + 1]! << 8));
    }
    this.#parts.unshift(part);
    this.#expected--;
  }

  /** Renvoie le nom long s'il est complet et correspond à l'entrée courte. */
  take(shortEntry: Uint8Array): string | null {
    const complete = this.#parts.length > 0 && this.#expected === 0;
    let sum = 0;
    for (let i = 0; i < 11; i++) sum = (((sum & 1) << 7) + (sum >> 1) + shortEntry[i]!) & 0xff;
    const name = complete && sum === this.#checksum ? this.#parts.join('').split('\0', 1)[0]! : null;
    this.#reset();
    return name || null;
  }

  #reset(): void {
    this.#parts = [];
    this.#expected = 0;
    this.#checksum = -1;
  }
}

function directoryNode(name: string, firstCluster: number): ClusterNode {
  return { name, isDirectory: true, size: 0, modified: null, hidden: false, problem: null, firstCluster, contiguous: false, validSize: 0 };
}

function shortName(entry: Uint8Array): string {
  const raw = entry.slice(0, 11);
  if (raw[0] === 0x05) raw[0] = 0xe5;
  // Windows NT note ici qu'un nom sans version longue est en minuscules.
  const flags = entry[12]!;
  let base = decodeOem(raw.subarray(0, 8)).trimEnd();
  let extension = decodeOem(raw.subarray(8, 11)).trimEnd();
  if (flags & 0x08) base = base.toLowerCase();
  if (flags & 0x10) extension = extension.toLowerCase();
  return extension ? `${base}.${extension}` : base;
}

function decodeOem(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += byte < 0x80 ? String.fromCharCode(byte) : CP850[byte - 0x80]!;
  return text;
}

/** Date FAT, exprimée en heure locale sans fuseau. */
function dosDate(date: number, time: number): number | null {
  if (date === 0) return null;
  return new Date(
    1980 + (date >> 9),
    ((date >> 5) & 15) - 1,
    date & 31,
    time >> 11,
    (time >> 5) & 63,
    (time & 31) * 2,
  ).getTime();
}
