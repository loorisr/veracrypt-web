// Messages échangés entre la page et le worker qui détient les clés.
import type { KdfName } from './core/kdf.ts';
import type { OpenOptions, OpenProgress } from './core/volume.ts';

export interface Entry {
  id: number;
  name: string;
  isDirectory: boolean;
  size: number;
  modified: number | null;
  hidden: boolean;
  /** Pourquoi le contenu ne peut pas être lu, ou `null`. */
  problem: string | null;
}

export interface VolumeInfo {
  size: number;
  hidden: boolean;
  kdf: KdfName;
  truncated: boolean;
  /** `null` : système de fichiers non pris en charge, seul l'export brut est possible. */
  fileSystem: { type: string; label: string; rootId: number; warning: string | null } | null;
  /** Pourquoi le contenu ne peut pas être parcouru, quand `fileSystem` est `null`. */
  problem: string | null;
}

export interface Requests {
  open: { params: { container: File; options: OpenOptions }; result: VolumeInfo };
  list: { params: { id: number }; result: Entry[] };
  /** Lit dans un fichier, ou dans le volume brut si `id` est `null`. */
  read: { params: { id: number | null; offset: number; length: number }; result: ArrayBuffer };
}

export type RequestType = keyof Requests;

export type Request = { [T in RequestType]: { seq: number; type: T; params: Requests[T]['params'] } }[RequestType];

export type Response =
  | { seq: number; ok: true; result: unknown }
  | { seq: number; ok: false; code: string; message: string }
  | { progress: OpenProgress };
