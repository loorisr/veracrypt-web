import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openFileSystem } from '../src/core/fs/index.ts';
import { decompressLznt1 } from '../src/core/fs/lznt1.ts';
import { manifest, MemorySource, rawImage, readAll, sha256 } from './helpers.ts';

// L'image est créée par mkntfs et ntfs-3g : voir scripts/make-fixtures.sh.
const original = rawImage('ntfs');
const boot = new DataView(original.buffer);
const CLUSTER = boot.getUint16(11, true) * boot.getUint8(13);
const RECORD = 1024;
const mft = Number(boot.getBigUint64(48, true)) * CLUSTER;
const mftMirror = Number(boot.getBigUint64(56, true)) * CLUSTER;

const open = (bytes: Uint8Array) => openFileSystem(new MemorySource(bytes));

test('LZNT1 : exemple de la spécification [MS-XCA]', () => {
  const compressed = Buffer.from(
    '38b08846232000204720410010a24701a045204400084501507900c045200524138805b4024a44ef0358028c091601484500be009e000401189000',
    'hex',
  );
  const text = 'F# F# G A A G F# E D D E F# F# E E F# F# G A A G F# E D D E F# E D D E E F# D E F# G F# D E F# G F# E D E A F# F# G A A G F# E D D E F# E D D\0';
  const result = decompressLznt1(compressed, 65536);
  assert.equal(Buffer.from(result.subarray(0, text.length)).toString('latin1'), text);
  assert.ok(result.subarray(text.length).every((byte) => byte === 0));
});

test('LZNT1 : des données invalides sont refusées', () => {
  for (const hex of ['38b088', '02b0010000', '03b00241ff0f']) {
    assert.throws(() => decompressLznt1(Buffer.from(hex, 'hex'), 4096), { code: 'corrupt-fs' }, hex);
  }
});

test('liens, jonctions, CompactOS et EFS sont signalés, jamais lus', async () => {
  const bytes = original.slice();
  // Marque « court.txt » comme chiffré par Windows, ce que les outils Linux ne savent pas faire.
  patchRecord(bytes, await findRecord('court.txt'), (record) => {
    const attribute = findAttribute(record, 0x80);
    record.setUint16(attribute + 12, 0x4000, true);
  });
  const fs = (await open(bytes))!;
  const problems = new Map((await fs.list(fs.root)).filter((node) => node.problem).map((node) => [node.name, node]));
  assert.deepEqual([...problems].map(([name, { problem }]) => [name, problem]).sort(), [
    ['compact.exe', 'Compressé par Windows avec CompactOS, un format non pris en charge'],
    ['court.txt', 'Chiffré par Windows (EFS) : la clé n’est pas dans le conteneur'],
    ['jonction', 'Jonction vers C:\\Données'],
    ['lien.txt', 'Lien symbolique vers documents\\notice.pdf'],
  ]);
  for (const node of problems.values()) {
    assert.equal(node.isDirectory, false);
    await assert.rejects(fs.read(node, 0, 1), { code: 'unsupported-file' });
  }
});

test('un nom court « DOS » ne fait pas apparaître le fichier deux fois', async () => {
  const fs = (await open(original))!;
  const names = (await fs.list(fs.root)).map(({ name }) => name);
  assert.equal(names.filter((name) => /^lisez/i.test(name)).length, 1);
  assert.equal(new Set(names).size, names.length);
});

test('table des fichiers elle-même éclatée en plusieurs enregistrements', async () => {
  const fs = (await open(splitMft(original)))!;
  assert.deepEqual(sorted(await readAll(fs)), sorted(manifest('ntfs.json')));
});

test('volume mal démonté : un avertissement, mais une lecture normale', async () => {
  assert.equal((await open(original))!.warning, null);

  const dirty = original.slice();
  patchRecord(dirty, 3, (record) => {
    const attribute = findAttribute(record, 0x70);
    record.setUint16(attribute + record.getUint16(attribute + 20, true) + 10, 1, true);
  });
  assert.match((await open(dirty))!.warning!, /pas été démonté correctement/);

  // Journal comme Windows l'écrit : la page de redémarrage la plus récente fait foi.
  const log = Number(BigInt(firstRun(original, 2)) * BigInt(CLUSTER));
  for (const [flags, clients, expected] of [[2, 0, false], [0, 0xffff, false], [0, 0, true]] as const) {
    const bytes = original.slice();
    [[5, 2, 0xffff], [6, flags, clients]].forEach(([sequence, pageFlags, inUse], page) => {
      const view = new DataView(bytes.buffer, log + page * 4096, 4096);
      Buffer.from('RSTR').copy(bytes, log + page * 4096);
      view.setUint32(16, 4096, true);
      view.setUint16(24, 48, true);
      view.setBigUint64(48, BigInt(sequence!), true);
      view.setUint16(48 + 12, inUse!, true);
      view.setUint16(48 + 14, pageFlags!, true);
    });
    const fs = (await open(bytes))!;
    assert.equal(fs.warning !== null, expected, `drapeaux ${flags}`);
    const file = (await fs.list(fs.root)).find(({ name }) => name === 'gros.bin')!;
    assert.equal(sha256(await fs.read(file, 0, file.size)), manifest('ntfs.json')['gros.bin']!.sha256);
  }
});

test('un fichier abîmé n’empêche pas de lister les autres', async () => {
  const bytes = original.slice();
  bytes.fill(0xff, mft + (await findRecord('court.txt')) * RECORD, mft + (await findRecord('court.txt')) * RECORD + 4);
  const fs = (await open(bytes))!;
  const nodes = await fs.list(fs.root);
  assert.match(nodes.find(({ name }) => name === 'court.txt')!.problem!, /structure NTFS illisible/);
  assert.equal(nodes.length, (await (await open(original))!.list((await open(original))!.root)).length);
});

// ---------------------------------------------------------------- Modification de l'image

function sorted<T>(value: Record<string, T>): [string, T][] {
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Numéro d'enregistrement d'un fichier de la racine, retrouvé par son nom dans la MFT. */
async function findRecord(name: string): Promise<number> {
  const needle = Buffer.from(name, 'utf16le');
  for (let record = 24; record < 1000; record++) {
    const start = mft + record * RECORD;
    if (Buffer.from(original.subarray(start, start + RECORD)).includes(needle)) return record;
  }
  throw new Error(`${name} introuvable`);
}

/** Modifie un enregistrement en levant, puis en reposant, son contrôle d'intégrité. */
function patchRecord(bytes: Uint8Array<ArrayBuffer>, record: number, change: (view: DataView) => void): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset + mft + record * RECORD, RECORD);
  const fixups = view.getUint16(4, true);
  for (const [i, end] of [510, 1022].entries()) view.setUint16(end, view.getUint16(fixups + 2 + i * 2, true), true);
  change(view);
  for (const [i, end] of [510, 1022].entries()) {
    view.setUint16(fixups + 2 + i * 2, view.getUint16(end, true), true);
    view.setUint16(end, view.getUint16(fixups, true), true);
  }
}

function findAttribute(record: DataView, type: number): number {
  let position = record.getUint16(20, true);
  while (record.getUint32(position, true) !== type) position += record.getUint32(position + 4, true);
  return position;
}

function firstRun(bytes: Uint8Array<ArrayBuffer>, record: number): number {
  const view = new DataView(bytes.buffer, mft + record * RECORD, RECORD);
  const attribute = findAttribute(view, 0x80);
  const run = attribute + view.getUint16(attribute + 32, true);
  const sizes = view.getUint8(run);
  let value = 0;
  for (let i = sizes >> 4; i > 0; i--) value = value * 256 + view.getUint8(run + (sizes & 15) + i);
  return value;
}

/**
 * Déplace la fin de la MFT vers un enregistrement d'extension, comme le fait Windows quand elle
 * est très fragmentée. ntfs-3g ne sait pas produire ce cas, mais lit bien l'image obtenue.
 */
export function splitMft(source: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const bytes = source.slice();
  const EXTENSION = 15; // réservé, inutilisé, et situé dans la partie qui reste décrite par l'enregistrement 0
  const FIRST_CLUSTERS = (16 * RECORD) / CLUSTER;
  let tail: Uint8Array<ArrayBuffer> = new Uint8Array(0);

  patchRecord(bytes, 0, (record) => {
    const raw = new Uint8Array(record.buffer, record.byteOffset, RECORD);
    const list = findAttribute(record, 0x80);
    const attributes: Uint8Array[] = [];
    const position = record.getUint16(20, true);
    for (let at = position; record.getUint32(at, true) !== 0xffffffff; at += record.getUint32(at + 4, true)) {
      attributes.push(raw.slice(at, at + record.getUint32(at + 4, true)));
    }
    const lcn = mft / CLUSTER;
    const runs = parseSimpleRuns(raw.subarray(list + record.getUint16(list + 32, true)));
    const total = runs.reduce((sum, [length]) => sum + length, 0);
    assert.ok(runs[0]![0] > FIRST_CLUSTERS && runs[0]![1] === lcn);
    const rest: [number, number][] = [[runs[0]![0] - FIRST_CLUSTERS, lcn + FIRST_CLUSTERS], ...runs.slice(1)];

    const data = attributes.find((attribute) => new DataView(attribute.buffer).getUint32(0, true) === 0x80)!;
    const head = nonResident(data, 0, FIRST_CLUSTERS - 1, [[FIRST_CLUSTERS, lcn]]);
    tail = nonResident(data, FIRST_CLUSTERS, total - 1, rest);
    new DataView(tail.buffer).setBigUint64(40, 0n, true);
    new DataView(tail.buffer).setBigUint64(48, 0n, true);
    new DataView(tail.buffer).setBigUint64(56, 0n, true);

    const rebuilt = attributes.map((attribute) => (attribute === data ? head : attribute));
    const typeOf = (attribute: Uint8Array) => new DataView(attribute.buffer).getUint32(0, true);
    const entries = rebuilt.map((attribute) => listEntry(typeOf(attribute), 0, 0, 1, new DataView(attribute.buffer).getUint16(14, true)));
    entries.splice(rebuilt.indexOf(head) + 1, 0, listEntry(0x80, FIRST_CLUSTERS, EXTENSION, EXTENSION, 0));
    rebuilt.splice(1, 0, resident(0x20, Buffer.concat(entries), 40));
    writeAttributes(record, rebuilt);
  });

  patchRecord(bytes, EXTENSION, (record) => {
    record.setUint16(16, EXTENSION, true);
    record.setUint16(22, 1, true);
    record.setBigUint64(32, 1n << 48n, true); // enregistrement 0, séquence 1
    writeAttributes(record, [tail]);
  });
  bytes.copyWithin(mftMirror, mft, mft + RECORD);
  return bytes;
}

function parseSimpleRuns(bytes: Uint8Array): [number, number][] {
  const runs: [number, number][] = [];
  let lcn = 0;
  for (let at = 0; bytes[at] !== 0; ) {
    const lengthBytes = bytes[at]! & 15;
    const offsetBytes = bytes[at]! >> 4;
    const buffer = Buffer.from(bytes.subarray(at + 1, at + 1 + lengthBytes + offsetBytes));
    lcn += buffer.readIntLE(lengthBytes, offsetBytes);
    runs.push([buffer.readIntLE(0, lengthBytes), lcn]);
    at += 1 + lengthBytes + offsetBytes;
  }
  return runs;
}

function nonResident(model: Uint8Array, firstVcn: number, lastVcn: number, runs: [number, number][]): Uint8Array<ArrayBuffer> {
  const list = Buffer.alloc(runs.length * 7 + 1);
  let previous = 0;
  runs.forEach(([length, lcn], i) => {
    list[i * 7] = 0x33;
    list.writeIntLE(length, i * 7 + 1, 3);
    list.writeIntLE(lcn - previous, i * 7 + 4, 3);
    previous = lcn;
  });
  const out = new Uint8Array(Math.ceil((64 + list.length) / 8) * 8);
  out.set(model.subarray(0, 64));
  out.set(list, 64);
  const view = new DataView(out.buffer);
  view.setUint32(4, out.length, true);
  view.setUint16(32, 64, true);
  if (firstVcn > 0) view.setUint16(14, 0, true);
  view.setBigUint64(16, BigInt(firstVcn), true);
  view.setBigUint64(24, BigInt(lastVcn), true);
  return out;
}

function resident(type: number, content: Uint8Array, instance: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(Math.ceil((24 + content.length) / 8) * 8);
  const view = new DataView(out.buffer);
  view.setUint32(0, type, true);
  view.setUint32(4, out.length, true);
  view.setUint16(14, instance, true);
  view.setUint32(16, content.length, true);
  view.setUint16(20, 24, true);
  out.set(content, 24);
  return out;
}

function listEntry(type: number, firstVcn: number, record: number, sequence: number, instance: number): Uint8Array {
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  view.setUint32(0, type, true);
  view.setUint16(4, 32, true);
  view.setUint8(7, 26);
  view.setBigUint64(8, BigInt(firstVcn), true);
  view.setBigUint64(16, BigInt(record) | (BigInt(sequence) << 48n), true);
  view.setUint16(24, instance, true);
  return out;
}

function writeAttributes(record: DataView, attributes: Uint8Array[]): void {
  const start = record.getUint16(20, true);
  const body = Buffer.concat([...attributes, Buffer.from('ffffffff00000000', 'hex')]);
  assert.ok(start + body.length <= RECORD - 2, 'enregistrement trop petit');
  const raw = new Uint8Array(record.buffer, record.byteOffset, RECORD);
  raw.fill(0, start);
  raw.set(body, start);
  record.setUint32(24, start + body.length, true);
  record.setUint16(40, 50, true); // prochain numéro d'attribut
}
