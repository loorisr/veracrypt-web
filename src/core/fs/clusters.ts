import { ContainerError } from '../errors.ts';
import { type ByteSource, CachedSource } from '../source.ts';
import type { FsNode } from './types.ts';

/** Fichier ou dossier FAT ou exFAT. */
export interface ClusterNode extends FsNode {
  readonly firstCluster: number;
  /** exFAT : clusters contigus, sans chaîne dans la FAT. */
  readonly contiguous: boolean;
  /** exFAT : au-delà de cette longueur, le contenu n'a jamais été écrit et vaut zéro. */
  readonly validSize: number;
}

export interface ClusterLayout {
  fatOffset: number;
  /** Nombre de bits d'une entrée de la FAT. */
  fatBits: 12 | 16 | 32;
  /** Bits significatifs d'une entrée (28 pour FAT32). */
  fatMask: number;
  /** Position du cluster 2. */
  heapOffset: number;
  clusterSize: number;
  clusterCount: number;
}

/** Suite de clusters contigus. */
interface Extent {
  fileOffset: number;
  volumeOffset: number;
  length: number;
}

const FAT_WINDOW = 65536;
const MAX_DIRECTORY_SIZE = 256 * 1024 * 1024; // limite d'exFAT

/** Lecture des chaînes de clusters, commune à FAT12/16/32 et exFAT. */
export class ClusterReader {
  /** Lectures en cache, pour les structures du système de fichiers. */
  readonly metadata: CachedSource;
  readonly #source: ByteSource;
  readonly #layout: ClusterLayout;
  readonly #extents = new WeakMap<ClusterNode, Promise<Extent[]>>();

  constructor(source: ByteSource, layout: ClusterLayout) {
    this.#source = source;
    this.#layout = layout;
    this.metadata = new CachedSource(source);
    const heapEnd = layout.heapOffset + layout.clusterCount * layout.clusterSize;
    if (heapEnd > source.size || layout.fatOffset + fatTableSize(layout) > source.size) {
      throw corrupt('le système de fichiers dépasse la taille du volume');
    }
  }

  async readFile(file: ClusterNode, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    if (offset < 0 || length < 0 || offset + length > file.size) throw new RangeError('Lecture hors du fichier');
    const out = new Uint8Array(length);
    const end = Math.min(offset + length, file.validSize);
    if (end <= offset) return out;

    let extents = this.#extents.get(file);
    if (!extents) {
      extents = this.#resolve(file, file.validSize);
      this.#extents.set(file, extents);
    }
    const list = await extents;
    let index = findExtent(list, offset);
    for (let position = offset; position < end; index++) {
      const extent = list[index]!;
      const skip = position - extent.fileOffset;
      const count = Math.min(extent.length - skip, end - position);
      const data = await this.#source.read(extent.volumeOffset + skip, count);
      if (count === length) return data;
      out.set(data, position - offset);
      position += count;
    }
    return out;
  }

  /** Parcourt un répertoire cluster par cluster ; `size` est `null` quand elle n'est pas connue (FAT). */
  async *readDirectory(directory: ClusterNode, size: number | null): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    for (const extent of await this.#resolve(directory, size)) {
      for (let done = 0; done < extent.length; done += this.#layout.clusterSize) {
        yield this.metadata.read(extent.volumeOffset + done, this.#layout.clusterSize);
      }
    }
  }

  async #resolve(node: ClusterNode, size: number | null): Promise<Extent[]> {
    const { clusterSize, clusterCount, heapOffset } = this.#layout;
    const maximum = size ?? Math.min(MAX_DIRECTORY_SIZE, clusterCount * clusterSize);
    const needed = Math.ceil(maximum / clusterSize);
    const extents: Extent[] = [];
    if (needed === 0) return extents;
    if (needed > clusterCount) throw corrupt(`« ${node.name} » dépasse la taille du volume`);

    const nextCluster = node.contiguous ? null : this.#fatReader();
    let cluster = node.firstCluster;
    for (let i = 0; i < needed; i++) {
      if (cluster < 2 || cluster >= clusterCount + 2) throw corrupt(`« ${node.name} » pointe hors du volume`);
      const volumeOffset = heapOffset + (cluster - 2) * clusterSize;
      const previous = extents.at(-1);
      if (previous && previous.volumeOffset + previous.length === volumeOffset) {
        previous.length += clusterSize;
      } else {
        extents.push({ fileOffset: i * clusterSize, volumeOffset, length: clusterSize });
      }
      if (i === needed - 1) {
        // Pour un répertoire FAT, on ne connaît pas la taille : aller jusqu'à la limite trahit une boucle.
        if (size === null && nextCluster && (await nextCluster(cluster)) !== null) throw corrupt(`chaîne sans fin pour « ${node.name} »`);
        break;
      }
      if (!nextCluster) {
        cluster++;
        continue;
      }
      const following = await nextCluster(cluster);
      if (following === null) {
        if (size !== null) throw corrupt(`« ${node.name} » est incomplet`);
        break;
      }
      cluster = following;
    }
    return extents;
  }

  /** Lecteur séquentiel de la FAT, par fenêtres, pour ne pas faire un appel par cluster. */
  #fatReader(): (cluster: number) => Promise<number | null> {
    const { fatOffset, fatBits, fatMask } = this.#layout;
    const fatSize = fatTableSize(this.#layout);
    const endOfChain = (fatMask & ~7) >>> 0; // …F8 à …FF
    const bad = (endOfChain - 1) >>> 0; // …F7
    let windowStart = -1;
    let view = new DataView(new ArrayBuffer(0));

    return async (cluster) => {
      // Une entrée FAT12 peut chevaucher deux octets, mais toute la table tient dans une fenêtre.
      const position = Math.floor((cluster * fatBits) / 8);
      const start = Math.floor(position / FAT_WINDOW) * FAT_WINDOW;
      if (start !== windowStart) {
        const data = await this.metadata.read(fatOffset + start, Math.min(FAT_WINDOW, fatSize - start));
        view = new DataView(data.buffer);
        windowStart = start;
      }
      const local = position - start;
      let value: number;
      if (fatBits === 32) value = view.getUint32(local, true) & fatMask;
      else if (fatBits === 16) value = view.getUint16(local, true);
      else value = (cluster & 1 ? view.getUint16(local, true) >>> 4 : view.getUint16(local, true)) & 0xfff;
      value >>>= 0;
      if (value >= endOfChain) return null;
      if (value < 2 || value === bad) throw corrupt('chaîne de clusters invalide');
      return value;
    };
  }
}

/** Octets utiles de la table d'allocation (les clusters sont numérotés à partir de 2). */
function fatTableSize({ clusterCount, fatBits }: ClusterLayout): number {
  return Math.ceil(((clusterCount + 2) * fatBits) / 8);
}

function findExtent(extents: Extent[], offset: number): number {
  let low = 0;
  let high = extents.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (extents[middle]!.fileOffset <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

export function corrupt(detail: string): ContainerError {
  return new ContainerError('corrupt-fs', `Système de fichiers endommagé : ${detail}.`);
}
