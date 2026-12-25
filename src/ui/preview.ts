import type { Entry } from '../protocol.ts';
import type { VolumeClient } from './client.ts';
import { formatSize } from './format.ts';

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};
const MAX_MEDIA_SIZE = 200 * 1024 * 1024;
const MAX_TEXT_SIZE = 1024 * 1024;

export interface Preview {
  element: HTMLElement;
  /** Libère les ressources quand l'aperçu est fermé. */
  dispose(): void;
}

/**
 * Prépare l'aperçu d'un fichier. Le contenu du volume n'est jamais interprété comme du HTML :
 * texte brut, image dans <img> (les scripts SVG y sont inactifs) ou lecteur PDF du navigateur.
 */
export async function createPreview(client: VolumeClient, entry: Entry): Promise<Preview> {
  const extension = entry.name.split('.').pop()!.toLowerCase();
  const imageType = IMAGE_TYPES[extension];
  if (extension === 'pdf' && !navigator.pdfViewerEnabled) {
    return message('Ce navigateur ne sait pas afficher les PDF dans une page. Téléchargez le fichier pour l’ouvrir.');
  }
  if (imageType || extension === 'pdf') {
    if (entry.size > MAX_MEDIA_SIZE) return message(`Fichier trop volumineux pour un aperçu (${formatSize(entry.size)}).`);
    const parts: Uint8Array<ArrayBuffer>[] = [];
    for await (const chunk of client.stream(entry.id, entry.size)) parts.push(chunk);
    const url = URL.createObjectURL(new Blob(parts, { type: imageType ?? 'application/pdf' }));
    return imageType ? image(url, entry.name) : pdf(url, entry.name);
  }

  const bytes = await client.read(entry.id, 0, Math.min(entry.size, MAX_TEXT_SIZE));
  const truncated = entry.size > bytes.length;
  const text = decodeText(bytes, truncated);
  if (text === null) return message('Pas d’aperçu pour ce type de fichier.');
  const element = document.createElement('div');
  element.className = 'preview-text';
  const pre = document.createElement('pre');
  pre.textContent = text;
  pre.tabIndex = 0;
  if (truncated) element.append(paragraph(`Début du fichier seulement (${formatSize(bytes.length)} sur ${formatSize(entry.size)}).`));
  element.append(pre);
  return { element, dispose() {} };
}

function image(url: string, name: string): Preview {
  const element = document.createElement('div');
  element.className = 'preview-image';
  const img = document.createElement('img');
  img.alt = name;
  img.onerror = () => element.replaceChildren(paragraph('Le navigateur ne sait pas afficher cette image.'));
  img.src = url;
  element.append(img);
  return { element, dispose: () => URL.revokeObjectURL(url) };
}

function pdf(url: string, name: string): Preview {
  const element = document.createElement('iframe');
  element.className = 'preview-pdf';
  element.title = name;
  element.src = url;
  return { element, dispose: () => URL.revokeObjectURL(url) };
}

function message(text: string): Preview {
  const element = document.createElement('div');
  element.className = 'preview-message';
  element.append(paragraph(text));
  return { element, dispose() {} };
}

function paragraph(text: string): HTMLParagraphElement {
  const p = document.createElement('p');
  p.textContent = text;
  return p;
}

/** Décode un texte UTF-8, UTF-16 ou, à défaut, Windows-1252. Renvoie `null` pour un fichier binaire. */
export function decodeText(bytes: Uint8Array, truncated: boolean): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (bytes.includes(0)) return null;
  try {
    // `stream` tolère un caractère coupé à la fin d'un extrait.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    const control = bytes.filter((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13).length;
    return control > bytes.length / 100 ? null : new TextDecoder('windows-1252').decode(bytes);
  }
}
