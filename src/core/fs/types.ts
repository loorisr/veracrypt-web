/** Entrée de répertoire. Les champs `firstCluster` et suivants servent à localiser les données. */
export interface FsNode {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly size: number;
  /** Date de modification (ms depuis 1970), ou `null` si absente. */
  readonly modified: number | null;
  /** Attribut « caché » ou « système ». */
  readonly hidden: boolean;
  readonly firstCluster: number;
  /** exFAT : clusters contigus, sans chaîne dans la FAT. */
  readonly contiguous: boolean;
  /** exFAT : au-delà de cette longueur, le contenu n'a jamais été écrit et vaut zéro. */
  readonly validSize: number;
}

export interface FileSystem {
  readonly type: string;
  readonly label: string;
  readonly root: FsNode;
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
