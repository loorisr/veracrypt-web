import type { Entry } from '../protocol.ts';
import type { VolumeClient } from './client.ts';

/**
 * Formats ouverts dans un onglet. Tout le reste est téléchargé.
 * HTML, SVG et XML sont montrés comme du texte : un document venu du volume ne doit
 * jamais être interprété, car il pourrait contenir des scripts.
 */
const TYPES = new Map<string, string>();
const register = (type: string, extensions: string) => extensions.split(' ').forEach((extension) => TYPES.set(extension, type));
register('text/plain', 'txt md log csv tsv json xml html htm svg css js ts py c h cpp java sh bat ps1 sql ini cfg conf yml yaml toml tex srt vtt');
register('application/pdf', 'pdf');
register('image/png', 'png');
register('image/jpeg', 'jpg jpeg jfif');
register('image/gif', 'gif');
register('image/webp', 'webp');
register('image/avif', 'avif');
register('image/bmp', 'bmp');
register('image/x-icon', 'ico');
register('audio/mpeg', 'mp3');
register('audio/mp4', 'm4a');
register('audio/ogg', 'ogg oga opus');
register('audio/wav', 'wav');
register('audio/flac', 'flac');
register('video/mp4', 'mp4 m4v');
register('video/webm', 'webm');
register('video/quicktime', 'mov');

/** Le contenu ouvert dans un onglet tient entièrement en mémoire. */
const MAX_SIZE = 1024 ** 3;

const player = document.createElement('video');

interface Tab {
  window: Window;
  url: string | null;
}

let tabs: Tab[] = [];

/** Type à utiliser pour ouvrir ce fichier dans un onglet, ou `null` s'il faut le télécharger. */
export function viewableType({ name, size }: Entry): string | null {
  const type = TYPES.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase());
  if (!type || size > MAX_SIZE) return null;
  if (type === 'application/pdf' && !navigator.pdfViewerEnabled) return null;
  if (/^(audio|video)\//.test(type) && !player.canPlayType(type)) return null;
  return type;
}

/** Déchiffre un fichier et l'affiche dans un nouvel onglet. À appeler directement depuis un clic. */
export async function openInTab(client: VolumeClient, entry: Entry, type: string): Promise<void> {
  releaseClosedTabs();
  // L'onglet est ouvert avant le déchiffrement : ensuite, le navigateur le bloquerait.
  const target = window.open('', '_blank');
  if (!target) {
    throw new Error('Le navigateur a bloqué l’ouverture de l’onglet. Autorisez les fenêtres pour cette page, ou téléchargez le fichier.');
  }
  const tab: Tab = { window: target, url: null };
  tabs.push(tab);
  try {
    const { document: page } = target;
    page.title = entry.name;
    page.documentElement.style.colorScheme = 'light dark';
    page.body.style.font = '16px system-ui, sans-serif';
    page.body.textContent = 'Déchiffrement…';

    const parts: Uint8Array<ArrayBuffer>[] = [];
    for await (const chunk of client.stream(entry.id, entry.size)) {
      if (target.closed) return;
      parts.push(chunk);
    }
    const fullType = type === 'text/plain' ? `${type};charset=${guessCharset(parts[0])}` : type;
    tab.url = URL.createObjectURL(new Blob(parts, { type: fullType }));
    show(target, tab.url, type);
  } catch (error) {
    target.close();
    throw error;
  }
}

/** Ferme tous les onglets ouverts et oublie leur contenu. */
export function closeTabs(): void {
  for (const tab of tabs) {
    tab.window.close();
    if (tab.url) URL.revokeObjectURL(tab.url);
  }
  tabs = [];
}

function releaseClosedTabs(): void {
  tabs = tabs.filter((tab) => {
    if (tab.window.closed && tab.url) URL.revokeObjectURL(tab.url);
    return !tab.window.closed;
  });
}

function show(target: Window, url: string, type: string): void {
  const kind = type.split('/')[0];
  if (kind !== 'image' && kind !== 'audio' && kind !== 'video') {
    target.location.replace(url);
    return;
  }
  // Affichés dans la page vide de l'onglet et non en y naviguant : Chrome refuse d'ouvrir un
  // média depuis une page locale (file://), et la CSP prive son affichage d'images de style.
  const { body } = target.document;
  const element = target.document.createElement(kind === 'image' ? 'img' : kind);
  Object.assign(body.style, { margin: '0', minHeight: '100dvh', display: 'grid', placeItems: 'safe center' });
  if (element.localName === 'img') {
    let fitted = false;
    element.onclick = () => {
      fitted = !fitted;
      Object.assign(element.style, {
        maxWidth: fitted ? '100vw' : 'none',
        maxHeight: fitted ? '100dvh' : 'none',
        cursor: fitted ? 'zoom-in' : 'zoom-out',
      });
    };
    element.click();
  } else {
    (element as HTMLMediaElement).controls = true;
    Object.assign(element.style, { maxWidth: '100vw', maxHeight: '100dvh' });
  }
  (element as HTMLImageElement | HTMLMediaElement).src = url;
  body.replaceChildren(element);
}

/** UTF-8, ou à défaut Windows-1252. Le navigateur reconnaît lui-même l'UTF-16 à sa marque initiale. */
function guessCharset(start: Uint8Array | undefined): string {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(start, { stream: true });
    return 'utf-8';
  } catch {
    return 'windows-1252';
  }
}
