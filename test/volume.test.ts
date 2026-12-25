import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { openFileSystem } from '../src/core/fs/index.ts';
import { type OpenOptions, VeraCryptVolume } from '../src/core/volume.ts';
import { fixture, manifest, newArgon2, readAll } from './helpers.ts';

// Conteneurs créés par VeraCrypt 1.26.29 : voir scripts/make-fixtures.sh.

const defaults: OpenOptions = { password: '', keyfiles: [], pim: 0, kdf: null, useBackupHeaders: false };
const keyfiles = ['cle-1.key', 'cle-2.key'].map((name) => ({ name, blob: new Blob([fixture(name)]) }));

function open(bytes: Uint8Array<ArrayBuffer>, options: Partial<OpenOptions>) {
  return VeraCryptVolume.open(new Blob([bytes]), { ...defaults, ...options }, newArgon2());
}

async function check(volume: VeraCryptVolume, type: RegExp, label: string): Promise<void> {
  const fs = await openFileSystem(volume);
  assert.ok(fs);
  assert.match(fs.type, type);
  assert.equal(fs.label, label);
  assert.deepEqual(sorted(await readAll(fs)), sorted(manifest('small.json')));
}

function sorted<T>(value: Record<string, T>): [string, T][] {
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
}

suite('conteneurs VeraCrypt', { concurrency: 4 }, () => {
  test('SHA-512 et FAT, détection automatique', async () => {
    const volume = await open(fixture('sha512-fat.hc'), { password: 'motdepasse' });
    assert.equal(volume.kdf, 'SHA-512');
    assert.equal(volume.hidden, false);
    await check(volume, /^FAT/, 'COFFRE');
  });

  test('Argon2id par défaut et exFAT, détection automatique', async () => {
    const volume = await open(fixture('argon2id-exfat.hc'), { password: 'pässwörd €' });
    assert.equal(volume.kdf, 'Argon2id');
    await check(volume, /^exFAT$/, 'Coffre');
  });

  test('SHA-512 et NTFS, détection automatique', async () => {
    await check(await open(fixture('sha512-ntfs.hc'), { password: 'motdepasse' }), /^NTFS$/, 'Coffre');
  });

  test('SHA-256, fichiers-clés et PIM', async () => {
    const options = { password: 'avec fichiers-clés', pim: 490, keyfiles };
    const volume = await open(fixture('sha256-keyfiles.hc'), options);
    assert.equal(volume.kdf, 'SHA-256');
    await check(volume, /^FAT/, 'COFFRE');
    await assert.rejects(open(fixture('sha256-keyfiles.hc'), { ...options, keyfiles: [] }), { code: 'bad-credentials' });
  });

  test('fichier-clé sans mot de passe', async () => {
    const volume = await open(fixture('keyfile-only.hc'), { keyfiles: keyfiles.slice(0, 1) });
    assert.deepEqual(await readAll((await openFileSystem(volume))!).then(sorted), sorted(manifest('web.json')));
  });

  test('fichier-clé de plus de 1 Mio et mot de passe de plus de 64 octets', async () => {
    const blob = new Blob([Array.from({ length: 300_000 }, (_, i) => `${i + 1}\n`).join('')]);
    const options = { password: 'é'.repeat(50), kdf: 'SHA-512' as const };
    assert.equal((await open(fixture('long-password.hc'), { ...options, keyfiles: [{ name: 'gros.key', blob }] })).size, 300 * 1024 - 2 * 131072);
  });

  test('l’ordre des fichiers-clés n’a pas d’importance', async () => {
    const options = { password: 'avec fichiers-clés', pim: 490, kdf: 'SHA-256' as const, keyfiles: keyfiles.toReversed() };
    assert.equal((await open(fixture('sha256-keyfiles.hc'), options)).kdf, 'SHA-256');
  });

  test('volume caché : chaque mot de passe ouvre le sien', async () => {
    const outer = await open(fixture('hidden.hc'), { password: 'volume extérieur' });
    assert.equal(outer.hidden, false);
    await check(outer, /^FAT/, 'COFFRE');
    const hidden = await open(fixture('hidden.hc'), { password: 'phrase secrète du volume caché', pim: 1 });
    assert.equal(hidden.hidden, true);
    assert.equal(hidden.kdf, 'Argon2id');
    await check(hidden, /^FAT/, 'COFFRE');
  });

  test('en-tête principal détruit : l’en-tête de secours suffit', async () => {
    const bytes = fixture('sha512-fat.hc');
    bytes.fill(0, 0, 512);
    const options = { password: 'motdepasse', kdf: 'SHA-512' as const };
    await assert.rejects(open(bytes, options), { code: 'bad-credentials' });
    await check(await open(bytes, { ...options, useBackupHeaders: true }), /^FAT/, 'COFFRE');
  });

  test('mauvais mot de passe', async () => {
    await assert.rejects(open(fixture('sha512-fat.hc'), { password: 'mauvais', kdf: 'SHA-512' }), { code: 'bad-credentials' });
  });

  test('PIM élevé en automatique : Argon2id est ignoré, et le message le dit', async () => {
    await assert.rejects(open(fixture('sha512-fat.hc'), { password: 'x', pim: 485 }), /Argon2id n’a pas été essayé/);
  });

  test('conteneur tronqué', async () => {
    const volume = await open(fixture('sha512-fat.hc').slice(0, 700_000), { password: 'motdepasse', kdf: 'SHA-512' });
    assert.equal(volume.truncated, true);
    await assert.rejects(volume.read(volume.size - 512, 512), { code: 'truncated' });
  });

  test('options invalides', async () => {
    await assert.rejects(open(fixture('sha512-fat.hc'), {}), { code: 'invalid-option' });
    await assert.rejects(open(fixture('sha512-fat.hc'), { password: 'x'.repeat(129) }), { code: 'invalid-option' });
    await assert.rejects(open(fixture('sha512-fat.hc'), { password: 'x', pim: -1 }), { code: 'invalid-option' });
    const empty = { name: 'vide.key', blob: new Blob([]) };
    await assert.rejects(open(fixture('sha512-fat.hc'), { password: 'x', keyfiles: [empty] }), /« vide.key » est vide/);
    await assert.rejects(open(new Uint8Array(1000), { password: 'x' }), { code: 'too-small' });
  });
});
