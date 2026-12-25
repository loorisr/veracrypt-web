import { ContainerError } from '../errors.ts';
import { type ByteSource, CachedSource } from '../source.ts';
import { corrupt } from './clusters.ts';
import { decompressLznt1 } from './lznt1.ts';
import { decodeUtf16, type FileSystem, type FsNode, safeName } from './types.ts';

// Types d'attributs
const STANDARD_INFORMATION = 0x10;
const ATTRIBUTE_LIST = 0x20;
const VOLUME_NAME = 0x60;
const VOLUME_INFORMATION = 0x70;
const DATA = 0x80;
const INDEX_ROOT = 0x90;
const INDEX_ALLOCATION = 0xa0;
const REPARSE_POINT = 0xc0;
const END_OF_ATTRIBUTES = 0xffffffff;

// Enregistrements réservés de la MFT ; les fichiers de l'utilisateur viennent après.
const MFT_RECORD = 0;
const LOG_FILE_RECORD = 2;
const VOLUME_RECORD = 3;
const ROOT_RECORD = 5;
const FIRST_USER_RECORD = 16;

const RECORD_IN_USE = 1;
const RECORD_IS_DIRECTORY = 2;
const FLAG_COMPRESSION_MASK = 0x00ff;
/** Une unité de compression fait au plus 2^4 clusters. */
const MAX_COMPRESSION_SHIFT = 4;
const FLAG_LZNT1 = 0x0001;
const FLAG_ENCRYPTED = 0x4000;
const FILE_HIDDEN_OR_SYSTEM = 0x02 | 0x04;
const NAMESPACE_DOS = 2;

const DIRECTORY_INDEX = '$I30';
/** Les corrections d'intégrité portent toujours sur des blocs de 512 octets. */
const FIXUP_STRIDE = 512;
const MAX_ATTRIBUTE_LIST_SIZE = 1024 * 1024;
const LIST_BATCH = 256;

interface NtfsNode extends FsNode {
  readonly reference: Reference;
}

/** Désigne un enregistrement de la MFT ; `sequence` change quand il est réutilisé. */
interface Reference {
  record: number;
  sequence: number;
}

/** Suite de clusters ; `lcn` est `null` pour un trou. */
interface Run {
  vcn: number;
  lcn: number | null;
  length: number;
}

interface Attribute {
  type: number;
  name: string;
  flags: number;
  /** Contenu, s'il est stocké dans l'enregistrement même. */
  resident: Uint8Array<ArrayBuffer> | null;
  firstVcn: number;
  runs: Run[];
  size: number;
  /** Au-delà, le contenu n'a jamais été écrit et vaut zéro. */
  initializedSize: number;
  /** Taille d'une unité de compression, en clusters ; 0 si le contenu n'est pas compressé. */
  compressionUnit: number;
}

interface MftRecord {
  sequence: number;
  isDirectory: boolean;
  baseRecord: number;
  attributes: Attribute[];
}

/** NTFS 3.x en lecture, y compris fichiers fragmentés, à trous et compressés (LZNT1). */
export class NtfsFileSystem implements FileSystem {
  readonly type = 'NTFS';
  label = '';
  warning: string | null = null;
  readonly root: NtfsNode = {
    name: '',
    isDirectory: true,
    size: 0,
    modified: null,
    hidden: false,
    problem: null,
    reference: { record: ROOT_RECORD, sequence: 0 },
  };
  readonly #source: ByteSource;
  /** Lectures en cache, pour la MFT et les répertoires. */
  readonly #metadata: CachedSource;
  readonly #clusterSize: number;
  readonly #recordSize: number;
  readonly #clusterCount: number;
  readonly #contents = new WeakMap<FsNode, Promise<Attribute | null>>();
  #mft: Attribute | null = null;

  private constructor(source: ByteSource, clusterSize: number, recordSize: number, clusterCount: number) {
    this.#source = source;
    this.#metadata = new CachedSource(source);
    this.#clusterSize = clusterSize;
    this.#recordSize = recordSize;
    this.#clusterCount = clusterCount;
  }

  /** Renvoie `null` si le secteur d'amorçage n'est pas celui d'un volume NTFS. */
  static async open(source: ByteSource, boot: Uint8Array<ArrayBuffer>): Promise<NtfsFileSystem | null> {
    if (new TextDecoder('latin1').decode(boot.subarray(3, 11)) !== 'NTFS    ') return null;
    const view = viewOf(boot);
    const sectorSize = view.getUint16(11, true);
    const sectorsPerCluster = view.getUint8(13) > 128 ? 2 ** -view.getInt8(13) : view.getUint8(13);
    const clusterSize = sectorSize * sectorsPerCluster;
    const recordUnits = view.getInt8(64); // positif : en clusters ; négatif : puissance de deux
    const recordSize = recordUnits > 0 ? recordUnits * clusterSize : 2 ** -recordUnits;
    const volumeSize = uint64(view, 40) * sectorSize;
    if (![512, 1024, 2048, 4096].includes(sectorSize) || !isPowerOfTwo(clusterSize) || clusterSize > 2 ** 21) throw corrupt('géométrie NTFS invalide');
    if (!isPowerOfTwo(recordSize) || recordSize < 512 || recordSize > 65536) throw corrupt('taille d’enregistrement invalide');
    if (volumeSize > source.size) throw corrupt('le système de fichiers dépasse la taille du volume');

    const fs = new NtfsFileSystem(source, clusterSize, recordSize, Math.floor(volumeSize / clusterSize));
    await fs.#loadMft(uint64(view, 48) * clusterSize);
    const volume = await fs.#attributes({ record: VOLUME_RECORD, sequence: 0 });
    fs.label = decodeUtf16(find(volume.attributes, VOLUME_NAME)?.resident ?? new Uint8Array(0));
    if (await fs.#isUnclean(volume.attributes)) {
      fs.warning = 'Ce volume n’a pas été démonté correctement : les toutes dernières modifications peuvent manquer. Pour les retrouver, montez-le une fois avec VeraCrypt sous Windows.';
    }
    return fs;
  }

  async list(directory: NtfsNode): Promise<FsNode[]> {
    const { attributes } = await this.#attributes(directory.reference);
    const entries: { name: string; reference: Reference }[] = [];
    for await (const { reference, key } of this.#indexEntries(attributes)) {
      if (key.length < 66 || key.length < 66 + key[64]! * 2) throw corrupt('nom de fichier invalide');
      // Un nom long est accompagné d'un nom court « DOS » : on ne garde que le premier.
      if (key[65] === NAMESPACE_DOS || reference.record < FIRST_USER_RECORD) continue;
      entries.push({ name: safeName(decodeUtf16(key.subarray(66, 66 + key[64]! * 2))), reference });
    }
    // La MFT est lue dans l'ordre, par lots, pour profiter du cache.
    entries.sort((a, b) => a.reference.record - b.reference.record);
    const nodes: FsNode[] = [];
    for (let i = 0; i < entries.length; i += LIST_BATCH) {
      const batch = entries.slice(i, i + LIST_BATCH);
      nodes.push(...(await Promise.all(batch.map(({ name, reference }) => this.#node(name, reference)))));
    }
    return nodes;
  }

  async read(file: NtfsNode, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    if (file.problem) throw new ContainerError('unsupported-file', `« ${file.name} » ne peut pas être lu. ${file.problem}.`);
    if (offset < 0 || length < 0 || offset + length > file.size) throw new RangeError('Lecture hors du fichier');
    let content = this.#contents.get(file);
    if (!content) {
      content = this.#attributes(file.reference).then(({ attributes }) => assemble(attributes, DATA, ''));
      this.#contents.set(file, content);
    }
    const data = await content;
    return data ? this.#readContent(this.#source, data, offset, length) : new Uint8Array(length);
  }

  /**
   * Décrit un fichier d'après son enregistrement : la taille et la date recopiées dans le
   * répertoire peuvent être périmées. Une entrée illisible n'empêche pas de lister les autres.
   */
  async #node(name: string, reference: Reference): Promise<NtfsNode> {
    try {
      const { isDirectory, attributes } = await this.#attributes(reference);
      const information = find(attributes, STANDARD_INFORMATION)?.resident;
      const view = information && information.length >= 36 ? viewOf(information) : null;
      const data = assemble(attributes, DATA, '');
      const reparse = assemble(attributes, REPARSE_POINT, '');
      const target = reparse && (await this.#readContent(this.#metadata, reparse, 0, Math.min(reparse.size, 16384)));
      const link = target && describeLink(target);
      const readable = link || isDirectory ? null : describeUnreadable(data, target);
      return {
        name,
        isDirectory: isDirectory && !link,
        size: isDirectory || link || !data ? 0 : data.size,
        modified: view && fileTime(view, 8),
        hidden: view !== null && (view.getUint32(32, true) & FILE_HIDDEN_OR_SYSTEM) !== 0,
        problem: link ?? readable,
        reference,
      };
    } catch (error) {
      if (!(error instanceof ContainerError)) throw error;
      return { name, isDirectory: false, size: 0, modified: null, hidden: false, problem: error.message.replace(/\.$/, ''), reference };
    }
  }

  // -------------------------------------------------------------- MFT

  /** La MFT est elle-même un fichier, décrit par son premier enregistrement. */
  async #loadMft(position: number): Promise<void> {
    if (position + this.#recordSize > this.#source.size) throw corrupt('table des fichiers hors du volume');
    const { attributes } = parseRecord(await this.#source.read(position, this.#recordSize));
    const segments = attributes.filter(({ type, name }) => type === DATA && name === '');
    this.#mft = assemble(segments, DATA, '');
    if (!this.#mft || this.#mft.resident) throw corrupt('table des fichiers introuvable');
    // Très fragmentée, elle est décrite par d'autres enregistrements, qui se trouvent dans la partie déjà connue.
    const list = assemble(attributes, ATTRIBUTE_LIST, '');
    if (!list) return;
    const extensions = new Set((await this.#attributeList(list)).filter(({ type }) => type === DATA).map(({ record }) => record));
    extensions.delete(MFT_RECORD);
    for (const number of extensions) {
      const extension = await this.#record(number);
      segments.push(...extension.attributes.filter((attribute) => attribute.type === DATA && attribute.name === ''));
      this.#mft = assemble(segments, DATA, '');
    }
  }

  async #record(record: number): Promise<MftRecord> {
    const offset = record * this.#recordSize;
    if (offset + this.#recordSize > this.#mft!.initializedSize) throw corrupt('fichier absent de la table');
    return parseRecord(await this.#readContent(this.#metadata, this.#mft!, offset, this.#recordSize));
  }

  /** Attributs d'un fichier, y compris ceux rangés dans des enregistrements d'extension. */
  async #attributes({ record, sequence }: Reference): Promise<MftRecord> {
    const base = await this.#record(record);
    if (sequence !== 0 && base.sequence !== sequence) throw corrupt('référence périmée vers un fichier supprimé');
    const list = assemble(base.attributes, ATTRIBUTE_LIST, '');
    if (!list) return base;
    const attributes = [...base.attributes];
    const extensions = new Set((await this.#attributeList(list)).map((entry) => entry.record));
    extensions.delete(record);
    for (const number of extensions) {
      const extension = await this.#record(number);
      if (extension.baseRecord !== record) throw corrupt('enregistrement d’extension incohérent');
      attributes.push(...extension.attributes);
    }
    return { ...base, attributes };
  }

  async #attributeList(list: Attribute): Promise<{ type: number; record: number }[]> {
    if (list.size > MAX_ATTRIBUTE_LIST_SIZE) throw corrupt('liste d’attributs trop longue');
    const bytes = await this.#readContent(this.#metadata, list, 0, list.size);
    const view = viewOf(bytes);
    const entries: { type: number; record: number }[] = [];
    for (let position = 0; position + 26 <= bytes.length; ) {
      const length = view.getUint16(position + 4, true);
      if (length < 26) throw corrupt('liste d’attributs invalide');
      entries.push({ type: view.getUint32(position, true), record: referenceAt(view, position + 16).record });
      position += length;
    }
    return entries;
  }

  // -------------------------------------------------------------- Répertoires

  /** Parcourt l'arbre d'un répertoire. L'ordre n'est pas celui des noms. */
  async *#indexEntries(attributes: Attribute[]): AsyncGenerator<{ reference: Reference; key: Uint8Array }> {
    const root = find(attributes, INDEX_ROOT, DIRECTORY_INDEX)?.resident;
    if (!root || root.length < 32) throw corrupt('répertoire sans index');
    const blockSize = viewOf(root).getUint32(8, true);
    if (!isPowerOfTwo(blockSize) || blockSize < 512 || blockSize > 2 ** 21) throw corrupt('index de répertoire invalide');
    const allocation = assemble(attributes, INDEX_ALLOCATION, DIRECTORY_INDEX);
    const unit = blockSize >= this.#clusterSize ? this.#clusterSize : 512;

    const pending: number[] = [];
    const visited = new Set<number>();
    yield* parseIndexNode(root.subarray(16), pending);
    while (pending.length > 0) {
      const vcn = pending.pop()!;
      if (visited.has(vcn)) throw corrupt('boucle dans l’index d’un répertoire');
      visited.add(vcn);
      if (!allocation || vcn * unit + blockSize > allocation.size) throw corrupt('index de répertoire incomplet');
      const block = await this.#readContent(this.#metadata, allocation, vcn * unit, blockSize);
      applyFixups(block, 'INDX');
      yield* parseIndexNode(block.subarray(24), pending);
    }
  }

  // -------------------------------------------------------------- Contenu

  async #readContent(source: ByteSource, content: Attribute, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    const end = Math.min(offset + length, content.initializedSize);
    if (content.resident) {
      const out = new Uint8Array(length);
      out.set(content.resident.subarray(offset, offset + length));
      return out;
    }
    if (end <= offset) return new Uint8Array(length);
    if (content.compressionUnit === 0) {
      const data = await this.#readRuns(source, content.runs, offset, end - offset);
      if (data.length === length) return data;
      const out = new Uint8Array(length);
      out.set(data);
      return out;
    }

    const out = new Uint8Array(length);
    const unitSize = content.compressionUnit * this.#clusterSize;
    const copyUnit = async (unit: number): Promise<void> => {
      const data = await this.#readUnit(source, content, unit);
      if (!data) return;
      const start = unit * unitSize;
      const from = Math.max(offset, start);
      out.set(data.subarray(from - start, Math.min(end, start + unitSize) - start), from - offset);
    };
    const units: Promise<void>[] = [];
    for (let unit = Math.floor(offset / unitSize); unit * unitSize < end; unit++) units.push(copyUnit(unit));
    await Promise.all(units);
    return out;
  }

  /**
   * Lit une unité de compression : entièrement allouée, elle n'est pas compressée ; suivie d'un
   * trou, elle l'est ; entièrement vide, elle vaut zéro (`null`).
   */
  async #readUnit(source: ByteSource, content: Attribute, unit: number): Promise<Uint8Array | null> {
    const first = unit * content.compressionUnit;
    const last = first + content.compressionUnit;
    let allocated = first;
    for (let i = findRun(content.runs, first); allocated < last && i < content.runs.length; i++) {
      const run = content.runs[i]!;
      if (run.lcn === null) break;
      allocated = Math.min(last, run.vcn + run.length);
    }
    if (allocated === first) return null;
    const data = await this.#readRuns(source, content.runs, first * this.#clusterSize, (allocated - first) * this.#clusterSize);
    return allocated === last ? data : decompressLznt1(data, content.compressionUnit * this.#clusterSize);
  }

  async #readRuns(source: ByteSource, runs: Run[], offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    const size = this.#clusterSize;
    const end = offset + length;
    let out: Uint8Array<ArrayBuffer> | null = null;
    for (let position = offset, i = findRun(runs, Math.floor(offset / size)); position < end; i++) {
      const run = runs[i];
      if (!run) throw corrupt('fichier incomplet');
      const skip = position - run.vcn * size;
      const count = Math.min(run.length * size - skip, end - position);
      if (run.lcn !== null) {
        if (run.lcn + run.length > this.#clusterCount) throw corrupt('fichier situé hors du volume');
        const data = await source.read(run.lcn * size + skip, count);
        if (count === length) return data;
        out ??= new Uint8Array(length);
        out.set(data, position - offset);
      }
      position += count;
    }
    return out ?? new Uint8Array(length);
  }

  // -------------------------------------------------------------- État du volume

  /** Vrai si le journal contient des opérations que Windows devrait rejouer, ou si une vérification est demandée. */
  async #isUnclean(volume: Attribute[]): Promise<boolean> {
    const information = find(volume, VOLUME_INFORMATION)?.resident;
    if (information && information.length >= 12 && viewOf(information).getUint16(10, true) & 1) return true;

    const log = assemble((await this.#attributes({ record: LOG_FILE_RECORD, sequence: 0 })).attributes, DATA, '');
    if (!log || log.size < 8192) return false;
    let latest = -1;
    let clean = true; // un journal vierge (outils Linux) n'a rien à rejouer
    for (let position = 0, page = 0; page < 2; page++) {
      const bytes = await this.#readContent(this.#metadata, log, position, 512);
      const view = viewOf(bytes);
      const isRestartPage = view.getUint32(0) === 0x52535452; // « RSTR »
      const area = view.getUint16(24, true);
      if (isRestartPage && area + 16 <= 510) {
        const sequence = uint64(view, area);
        if (sequence > latest) {
          latest = sequence;
          clean = (view.getUint16(area + 14, true) & 2) !== 0 || view.getUint16(area + 12, true) === 0xffff;
        }
      }
      position = isRestartPage ? view.getUint32(16, true) : 4096;
      if (position + 512 > log.size) break;
    }
    return !clean;
  }
}

// ---------------------------------------------------------------- Analyse des structures

/**
 * NTFS remplace les deux derniers octets de chaque bloc de 512 par un numéro de contrôle, et
 * garde les originaux dans un tableau : on vérifie le numéro et on remet les octets en place.
 */
function applyFixups(record: Uint8Array, signature: 'FILE' | 'INDX'): void {
  const view = viewOf(record);
  for (let i = 0; i < 4; i++) if (record[i] !== signature.charCodeAt(i)) throw corrupt('structure NTFS illisible');
  const offset = view.getUint16(4, true);
  const count = view.getUint16(6, true);
  if (count !== record.length / FIXUP_STRIDE + 1 || offset + count * 2 > FIXUP_STRIDE - 2) throw corrupt('structure NTFS invalide');
  const check = view.getUint16(offset, true);
  for (let i = 1; i < count; i++) {
    const position = i * FIXUP_STRIDE - 2;
    if (view.getUint16(position, true) !== check) throw corrupt('structure NTFS écrite incomplètement');
    view.setUint16(position, view.getUint16(offset + i * 2, true), true);
  }
}

function parseRecord(bytes: Uint8Array<ArrayBuffer>): MftRecord {
  applyFixups(bytes, 'FILE');
  const view = viewOf(bytes);
  const flags = view.getUint16(22, true);
  if (!(flags & RECORD_IN_USE)) throw corrupt('entrée vers un fichier supprimé');
  const attributes: Attribute[] = [];
  const end = Math.min(view.getUint32(24, true), bytes.length);
  for (let position = view.getUint16(20, true); position + 8 <= end; ) {
    if (view.getUint32(position, true) === END_OF_ATTRIBUTES) break;
    const length = view.getUint32(position + 4, true);
    if (length < 24 || position + length > end) throw corrupt('attribut NTFS invalide');
    attributes.push(parseAttribute(bytes.subarray(position, position + length)));
    position += length;
  }
  return {
    sequence: view.getUint16(16, true),
    isDirectory: (flags & RECORD_IS_DIRECTORY) !== 0,
    baseRecord: referenceAt(view, 32).record,
    attributes,
  };
}

function parseAttribute(bytes: Uint8Array<ArrayBuffer>): Attribute {
  const view = viewOf(bytes);
  const nameOffset = view.getUint16(10, true);
  const common = {
    type: view.getUint32(0, true),
    name: decodeUtf16(bytes.subarray(nameOffset, nameOffset + view.getUint8(9) * 2)),
    flags: view.getUint16(12, true),
  };
  if (view.getUint8(8) === 0) {
    const size = view.getUint32(16, true);
    const offset = view.getUint16(20, true);
    if (offset + size > bytes.length) throw corrupt('attribut NTFS invalide');
    const resident = bytes.subarray(offset, offset + size);
    return { ...common, resident, firstVcn: 0, runs: [], size, initializedSize: size, compressionUnit: 0 };
  }
  if (bytes.length < 64) throw corrupt('attribut NTFS invalide');
  const firstVcn = uint64(view, 16);
  const size = firstVcn === 0 ? uint64(view, 48) : 0; // les morceaux suivants ne la répètent pas
  const compressionShift = view.getUint16(34, true);
  if (compressionShift > MAX_COMPRESSION_SHIFT) throw corrupt('unité de compression invalide');
  return {
    ...common,
    resident: null,
    firstVcn,
    runs: parseRuns(bytes.subarray(view.getUint16(32, true)), firstVcn),
    size,
    initializedSize: firstVcn === 0 ? Math.min(size, uint64(view, 56)) : 0,
    // Un fichier à trous a aussi une unité, sans être compressé pour autant.
    compressionUnit: common.flags & FLAG_COMPRESSION_MASK && compressionShift > 0 ? 2 ** compressionShift : 0,
  };
}

/** Décode la liste compacte des clusters : longueur, puis écart signé avec la suite précédente. */
function parseRuns(bytes: Uint8Array, firstVcn: number): Run[] {
  const runs: Run[] = [];
  let vcn = firstVcn;
  let lcn = 0;
  for (let position = 0; position < bytes.length && bytes[position] !== 0; ) {
    const lengthBytes = bytes[position]! & 15;
    const offsetBytes = bytes[position]! >> 4;
    position++;
    if (lengthBytes === 0 || lengthBytes > 8 || offsetBytes > 8 || position + lengthBytes + offsetBytes > bytes.length) {
      throw corrupt('liste de clusters invalide');
    }
    const length = signedInteger(bytes.subarray(position, position + lengthBytes));
    position += lengthBytes;
    if (offsetBytes > 0) lcn += signedInteger(bytes.subarray(position, position + offsetBytes));
    position += offsetBytes;
    if (length <= 0 || lcn < 0 || !Number.isSafeInteger(vcn + length)) throw corrupt('liste de clusters invalide');
    runs.push({ vcn, lcn: offsetBytes > 0 ? lcn : null, length });
    vcn += length;
  }
  return runs;
}

function* parseIndexNode(node: Uint8Array, children: number[]): Generator<{ reference: Reference; key: Uint8Array }> {
  const view = viewOf(node);
  const end = view.getUint32(4, true);
  if (end > node.length) throw corrupt('index de répertoire invalide');
  for (let position = view.getUint32(0, true); position + 16 <= end; ) {
    const length = view.getUint16(position + 8, true);
    const keyLength = view.getUint16(position + 10, true);
    const flags = view.getUint16(position + 12, true);
    const hasChild = (flags & 1) !== 0;
    if (length < (hasChild ? 24 : 16) || position + length > end || 16 + keyLength > length) throw corrupt('index de répertoire invalide');
    if (hasChild) children.push(uint64(view, position + length - 8));
    if (flags & 2) return;
    yield { reference: referenceAt(view, position), key: node.subarray(position + 16, position + 16 + keyLength) };
    position += length;
  }
}

function find(attributes: Attribute[], type: number, name = ''): Attribute | undefined {
  return attributes.find((attribute) => attribute.type === type && attribute.name === name);
}

/** Réunit les morceaux d'un même attribut ; seul le premier indique la taille. */
function assemble(attributes: Attribute[], type: number, name: string): Attribute | null {
  const parts = attributes.filter((attribute) => attribute.type === type && attribute.name === name).sort((a, b) => a.firstVcn - b.firstVcn);
  const first = parts[0];
  if (!first) return null;
  if (first.resident || parts.length === 1) {
    if (parts.length > 1 || first.firstVcn !== 0) throw corrupt('morceaux de fichier incohérents');
    return first;
  }
  const runs: Run[] = [];
  let expected = 0;
  for (const part of parts) {
    if (part.resident || part.firstVcn !== expected) throw corrupt('morceaux de fichier incohérents');
    for (const run of part.runs) {
      runs.push(run);
      expected += run.length;
    }
  }
  return { ...first, runs };
}

/** Indice de la suite qui contient `vcn` (ou de la dernière avant lui). */
function findRun(runs: Run[], vcn: number): number {
  let low = 0;
  let high = runs.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (runs[middle]!.vcn <= vcn) low = middle;
    else high = middle - 1;
  }
  const run = runs[low];
  return run && vcn < run.vcn + run.length ? low : runs.length;
}

// ---------------------------------------------------------------- Contenus non pris en charge

const TAG_NAME_SURROGATE = 0x20000000; // l'entrée en désigne une autre
const TAG_JUNCTION = 0xa0000003;
const TAG_SYMLINK = 0xa000000c;
const TAG_WOF = 0x80000017;

/** Décrit un lien symbolique ou une jonction, ou renvoie `null` si ce n'en est pas un. */
function describeLink(reparse: Uint8Array): string | null {
  if (reparse.length < 8) return 'Lien illisible';
  const view = viewOf(reparse);
  const tag = view.getUint32(0, true);
  if ((tag & TAG_NAME_SURROGATE) === 0) return null;
  const label = tag === TAG_JUNCTION ? 'Jonction' : 'Lien symbolique';
  if ((tag !== TAG_JUNCTION && tag !== TAG_SYMLINK) || reparse.length < 20) return label;
  const names = tag === TAG_SYMLINK ? 20 : 16;
  const read = (offset: number) => {
    const start = names + view.getUint16(offset, true);
    return decodeUtf16(reparse.subarray(start, start + view.getUint16(offset + 2, true)));
  };
  const target = read(12) || read(8); // nom affiché, ou à défaut nom interne
  return target ? `${label} vers ${target}` : label;
}

/** Explique pourquoi le contenu d'un fichier ne peut pas être rendu fidèlement. */
function describeUnreadable(data: Attribute | null, reparse: Uint8Array | null): string | null {
  if (reparse) {
    const tag = viewOf(reparse).getUint32(0, true);
    if (tag === TAG_WOF) return 'Compressé par Windows avec CompactOS, un format non pris en charge';
    return `Géré par une fonction de Windows non prise en charge (0x${tag.toString(16)})`;
  }
  if (!data) return null;
  if (data.flags & FLAG_ENCRYPTED) return 'Chiffré par Windows (EFS) : la clé n’est pas dans le conteneur';
  const compression = data.flags & FLAG_COMPRESSION_MASK;
  if (!data.resident && compression !== 0 && (compression !== FLAG_LZNT1 || data.compressionUnit === 0)) return 'Compressé dans un format inconnu';
  return null;
}

// ---------------------------------------------------------------- Lecture de valeurs

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function uint64(view: DataView, offset: number): number {
  const value = Number(view.getBigUint64(offset, true));
  if (!Number.isSafeInteger(value)) throw corrupt('valeur NTFS hors limites');
  return value;
}

/** Numéro d'enregistrement sur 48 bits, puis numéro de séquence sur 16. */
function referenceAt(view: DataView, offset: number): Reference {
  return { record: view.getUint32(offset, true) + view.getUint16(offset + 4, true) * 2 ** 32, sequence: view.getUint16(offset + 6, true) };
}

function signedInteger(bytes: Uint8Array): number {
  let value = bytes.at(-1)! << 24 >> 24;
  for (let i = bytes.length - 2; i >= 0; i--) value = value * 256 + bytes[i]!;
  return value;
}

/** Date en centaines de nanosecondes depuis 1601. */
function fileTime(view: DataView, offset: number): number | null {
  const value = view.getBigUint64(offset, true);
  return value === 0n ? null : Number(value / 10_000n) - 11_644_473_600_000;
}

function isPowerOfTwo(value: number): boolean {
  return Number.isInteger(value) && value > 0 && Number.isInteger(Math.log2(value));
}
