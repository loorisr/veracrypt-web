/** Entrée de répertoire. Chaque système de fichiers y ajoute de quoi localiser les données. */
export interface FsNode {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly size: number;
  /** Date de modification (ms depuis 1970), ou `null` si absente. */
  readonly modified: number | null;
  /** Attribut « caché » ou « système ». */
  readonly hidden: boolean;
  /** Pourquoi le contenu ne peut pas être lu, ou `null` si tout va bien. */
  readonly problem: string | null;
}

export interface FileSystem {
  readonly type: string;
  readonly label: string;
  readonly root: FsNode;
  /** Avertissement sur l'état du volume, s'il y a lieu. */
  readonly warning: string | null;
  list(directory: FsNode): Promise<FsNode[]>;
  read(file: FsNode, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
}

/**
 * Rend un nom sûr pour un téléchargement ou une archive : un volume altéré pourrait
 * contenir des séparateurs de chemin ou des noms « .. ».
 */
export function safeName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f/\\]/g, '_');
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? '_' : cleaned;
}

export function decodeUtf16(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) text += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
  return text;
}
