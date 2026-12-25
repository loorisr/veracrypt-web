/// <reference lib="webworker" />
import argon2Wasm from '../build/argon2id.wasm';
import { Argon2id } from './core/argon2.ts';
import { ContainerError } from './core/errors.ts';
import { type FileSystem, type FsNode, identifyUnsupported, openFileSystem } from './core/fs/index.ts';
import { VeraCryptVolume } from './core/volume.ts';
import type { Entry, Request, RequestType, Requests, Response, VolumeInfo } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;

let volume: VeraCryptVolume | null = null;
let fileSystem: FileSystem | null = null;
const nodes: FsNode[] = [];

type Handlers = { [T in RequestType]: (params: Requests[T]['params']) => Promise<Requests[T]['result']> };

const handlers: Handlers = {
  async open({ container, options }): Promise<VolumeInfo> {
    volume = await VeraCryptVolume.open(container, options, new Argon2id(argon2Wasm), (progress) => post({ progress }));
    // Le mot de passe est bon : un contenu illisible ne doit pas empêcher l'export de l'image.
    let problem: string | null = null;
    try {
      fileSystem = await openFileSystem(volume);
      if (!fileSystem) problem = await describeUnsupported(volume);
    } catch (error) {
      if (!(error instanceof ContainerError)) throw error;
      problem = error.message;
    }
    return {
      size: volume.size,
      hidden: volume.hidden,
      kdf: volume.kdf,
      truncated: volume.truncated,
      fileSystem: fileSystem && {
        type: fileSystem.type,
        label: fileSystem.label,
        rootId: nodes.push(fileSystem.root) - 1,
        warning: fileSystem.warning,
      },
      problem,
    };
  },

  async list({ id }): Promise<Entry[]> {
    const children = await fileSystem!.list(nodes[id]!);
    return children.map((node) => ({
      id: nodes.push(node) - 1,
      name: node.name,
      isDirectory: node.isDirectory,
      size: node.size,
      modified: node.modified,
      hidden: node.hidden,
      problem: node.problem,
    }));
  },

  async read({ id, offset, length }): Promise<ArrayBuffer> {
    const data = id === null ? await volume!.read(offset, length) : await fileSystem!.read(nodes[id]!, offset, length);
    return data.buffer;
  },
};

async function describeUnsupported(source: VeraCryptVolume): Promise<string> {
  const name = await identifyUnsupported(source);
  return name
    ? `Ce volume est formaté en ${name}. Seuls FAT, exFAT et NTFS peuvent être parcourus ici.`
    : 'Le système de fichiers de ce volume n’est pas reconnu. Seuls FAT, exFAT et NTFS peuvent être parcourus ici.';
}

function post(message: Response, transfer: Transferable[] = []): void {
  self.postMessage(message, transfer);
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const { seq, type, params } = data;
  try {
    const result = await (handlers[type] as (params: unknown) => Promise<unknown>)(params);
    post({ seq, ok: true, result }, result instanceof ArrayBuffer ? [result] : []);
  } catch (error) {
    post({
      seq,
      ok: false,
      code: error instanceof ContainerError ? error.code : 'internal',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
