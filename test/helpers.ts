import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Argon2id } from '../src/core/argon2.ts';
import type { FileSystem, FsNode } from '../src/core/fs/index.ts';
import type { ByteSource } from '../src/core/source.ts';

export type Manifest = Record<string, { size: number; sha256: string }>;

const fixtures = new URL('./fixtures/', import.meta.url);

export function fixture(name: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(new URL(name, fixtures)));
}

export function rawImage(name: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(gunzipSync(fixture(`${name}.img.gz`)));
}

export function manifest(name: string): Manifest {
  return JSON.parse(readFileSync(new URL(name, fixtures), 'utf8')) as Manifest;
}

export function newArgon2(): Argon2id {
  return new Argon2id(new Uint8Array(readFileSync(new URL('../build/argon2id.wasm', import.meta.url))));
}

export class MemorySource implements ByteSource {
  readonly size: number;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.size = bytes.length;
  }

  read(offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
    if (offset < 0 || offset + length > this.size) throw new RangeError('hors limites');
    return Promise.resolve(new Uint8Array(this.bytes.slice(offset, offset + length)));
  }
}

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Parcourt tout le volume : chemin → nœud (fichiers lisibles seulement). */
export async function walk(fs: FileSystem, directory: FsNode = fs.root, prefix = ''): Promise<Map<string, FsNode>> {
  const files = new Map<string, FsNode>();
  for (const node of await fs.list(directory)) {
    if (node.problem) continue;
    const path = prefix + node.name;
    if (node.isDirectory) for (const [key, value] of await walk(fs, node, `${path}/`)) files.set(key, value);
    else files.set(path, node);
  }
  return files;
}

/** Lit tous les fichiers et renvoie un manifeste comparable à celui des fixtures. */
export async function readAll(fs: FileSystem): Promise<Manifest> {
  const result: Manifest = {};
  for (const [path, node] of await walk(fs)) {
    result[path] = { size: node.size, sha256: sha256(await fs.read(node, 0, node.size)) };
  }
  return result;
}
