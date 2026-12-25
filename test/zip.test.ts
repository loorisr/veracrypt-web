import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type ZipEntry, zipStream } from '../src/core/zip.ts';

process.env.TZ = 'UTC';

async function* chunks(...parts: string[]): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  for (const part of parts) yield new TextEncoder().encode(part);
}

test('archive ZIP lisible par unzip', async () => {
  async function* entries(): AsyncGenerator<ZipEntry> {
    const modified = Date.UTC(2026, 2, 14, 15, 9, 26);
    yield { path: 'été/', size: 0, modified, data: chunks() };
    yield { path: 'été/plage 🏖.txt', size: 11, modified, data: chunks('bonjour ', 'ici') };
    yield { path: 'vide', size: 0, modified: null, data: chunks() };
  }
  const directory = mkdtempSync(join(tmpdir(), 'zip-'));
  try {
    const parts: Uint8Array[] = [];
    for await (const part of zipStream(entries())) parts.push(part);
    writeFileSync(join(directory, 'a.zip'), Buffer.concat(parts));
    execFileSync('unzip', ['-q', 'a.zip'], { cwd: directory, env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    assert.equal(readFileSync(join(directory, 'été/plage 🏖.txt'), 'utf8'), 'bonjour ici');
    assert.equal(readFileSync(join(directory, 'vide')).length, 0);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('archive ZIP : une taille qui ne correspond pas est une erreur', async () => {
  async function* entries(): AsyncGenerator<ZipEntry> {
    yield { path: 'a', size: 5, modified: null, data: chunks('abc') };
  }
  await assert.rejects(async () => {
    for await (const _ of zipStream(entries()));
  }, /Taille inattendue/);
});
