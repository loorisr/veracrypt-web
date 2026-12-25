import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifyUnsupported, openFileSystem } from '../src/core/fs/index.ts';
import { manifest, MemorySource, rawImage, readAll, walk } from './helpers.ts';

process.env.TZ = 'UTC';

for (const [image, type, label] of [
  ['fat12', 'FAT12', 'DOUZE'],
  ['fat16', 'FAT16', 'SEIZE'],
  ['fat32', 'FAT32', 'TRENTE-DEUX'],
  ['exfat', 'exFAT', 'Été exFAT'],
  ['ntfs', 'NTFS', 'Été NTFS'],
] as const) {
  test(`${type} : arborescence, contenu et dates`, async () => {
    const fs = await openFileSystem(new MemorySource(rawImage(image)));
    assert.ok(fs);
    assert.equal(fs.type, type);
    assert.equal(fs.label, label);
    const expected = manifest(type === 'NTFS' ? 'ntfs.json' : 'full.json');
    if (type.startsWith('FAT')) {
      // mtools, qui remplit les images FAT, tronque les caractères au-delà de U+FFFF : 🏖 (U+1F3D6) y est écrit U+F3D6.
      for (const path of Object.keys(expected).filter((name) => name.includes('🏖'))) {
        expected[path.replace('🏖', '\uf3d6')] = expected[path]!;
        delete expected[path];
      }
    }
    assert.deepEqual(sorted(await readAll(fs)), sorted(expected));
    for (const [path, node] of await walk(fs)) {
      assert.equal(new Date(node.modified!).toISOString(), '2026-03-14T15:09:26.000Z', path);
    }
  });

  test(`${type} : lectures partielles d’un fichier fragmenté`, async () => {
    const fs = (await openFileSystem(new MemorySource(rawImage(image))))!;
    const file = (await walk(fs)).get('gros.bin')!;
    const whole = await fs.read(file, 0, file.size);
    for (const [offset, length] of [[0, 1], [511, 2], [4095, 70_000], [123_456, 300_000], [file.size - 1, 1], [file.size, 0]] as const) {
      assert.deepEqual(await fs.read(file, offset, length), whole.slice(offset, offset + length));
    }
    await assert.rejects(fs.read(file, file.size, 1), RangeError);
  });
}

test('un système de fichiers inconnu est refusé, et nommé si possible', async () => {
  const bytes = new Uint8Array(1 << 20);
  assert.equal(await openFileSystem(new MemorySource(bytes)), null);
  assert.equal(await identifyUnsupported(new MemorySource(bytes)), null);
  bytes.set(new TextEncoder().encode('XFSB'), 0);
  assert.equal(await openFileSystem(new MemorySource(bytes)), null);
  assert.equal(await identifyUnsupported(new MemorySource(bytes)), 'XFS');
});

test('une image altérée produit une erreur, jamais une boucle infinie', async () => {
  // Générateur pseudo-aléatoire fixe : les cas sont reproductibles.
  let seed = 1;
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  for (const image of ['fat12', 'exfat', 'ntfs']) {
    const original = rawImage(image);
    let failures = 0;
    for (let i = 0; i < 60; i++) {
      const bytes = original.slice();
      for (let k = 0; k < 40; k++) bytes[random(k < 5 ? 512 : 65536)] = random(256);
      try {
        const fs = await openFileSystem(new MemorySource(bytes));
        if (!fs) failures++;
        else for (const node of await fs.list(fs.root)) if (!node.isDirectory && !node.problem && node.size < 1e7) await fs.read(node, 0, node.size);
      } catch (error) {
        assert.equal((error as { code?: string }).code, 'corrupt-fs', String((error as Error).stack));
        failures++;
      }
    }
    assert.ok(failures > 0);
  }
});

function sorted<T>(value: Record<string, T>): [string, T][] {
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
}
