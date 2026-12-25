import type { ByteSource } from '../source.ts';
import { ExFatFileSystem } from './exfat.ts';
import { FatFileSystem } from './fat.ts';
import { NtfsFileSystem } from './ntfs.ts';
import type { FileSystem } from './types.ts';

export type { FileSystem, FsNode } from './types.ts';

/** Ouvre le système de fichiers du volume, ou renvoie `null` s'il n'est pas pris en charge. */
export async function openFileSystem(source: ByteSource): Promise<FileSystem | null> {
  if (source.size < 4096) return null;
  const boot = await source.read(0, 512);
  return (
    (await ExFatFileSystem.open(source, boot)) ??
    (await NtfsFileSystem.open(source, boot)) ??
    (await FatFileSystem.open(source, boot))
  );
}

/** Nomme les formats courants que la page ne sait pas lire, pour orienter l'utilisateur. */
export async function identifyUnsupported(source: ByteSource): Promise<string | null> {
  const head = await source.read(0, Math.min(source.size, 0x10100));
  const text = (offset: number, length: number) => new TextDecoder('latin1').decode(head.subarray(offset, offset + length));
  if (text(3, 8) === 'ReFS\0\0\0\0') return 'ReFS';
  if (head[0x438] === 0x53 && head[0x439] === 0xef) return 'ext2/ext3/ext4';
  if (text(32, 4) === 'NXSB') return 'APFS';
  if (['H+', 'HX'].includes(text(1024, 2))) return 'HFS+';
  if (text(0, 4) === 'XFSB') return 'XFS';
  if (text(0x10040, 8) === '_BHRfS_M') return 'Btrfs';
  return null;
}
