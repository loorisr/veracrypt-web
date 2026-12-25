import type { KdfName } from '../core/kdf.ts';
import type { OpenProgress } from '../core/volume.ts';
import { type ZipEntry, zipStream } from '../core/zip.ts';
import type { Entry, VolumeInfo } from '../protocol.ts';
import { VolumeClient } from './client.ts';
import { formatDate, formatSize } from './format.ts';
import { chooseDestination, MEMORY_WARNING_SIZE } from './save.ts';
import { closeTabs, openInTab, viewableType } from './tabs.ts';

interface Folder {
  id: number;
  name: string;
}

interface Session {
  client: VolumeClient;
  containerName: string;
  info: VolumeInfo;
  path: Folder[];
  entries: Entry[];
}

type SortKey = 'name' | 'size' | 'modified';

const MISSING_REPORT = 'Fichiers non inclus.txt';
const MAX_DEPTH = 100; // protège des répertoires en boucle dans un volume altéré

let session: Session | null = null;
let opening: VolumeClient | null = null;
let containerFile: File | null = null;
let keyfiles: File[] = [];
let transfer: AbortController | null = null;
let sort: { key: SortKey; descending: boolean } = { key: 'name', descending: false };

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function showError(id: string, error: unknown): void {
  const element = $(id);
  element.hidden = error === null;
  element.textContent = error instanceof Error ? error.message : String(error ?? '');
  if (error !== null) element.scrollIntoView({ block: 'nearest' });
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

// ---------------------------------------------------------------- Ouverture

function chooseContainer(file: File | undefined): void {
  if (!file) return;
  containerFile = file;
  $('container-name').textContent = file.name;
  $('container-hint').textContent = formatSize(file.size);
  $('drop').classList.add('chosen');
  showError('unlock-error', null);
  $('password').focus();
}

function addKeyfiles(files: Iterable<File>): void {
  const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;
  for (const file of files) if (!keyfiles.some((other) => same(file, other))) keyfiles.push(file);
  renderKeyfiles();
}

function renderKeyfiles(): void {
  const items = keyfiles.map((file) => {
    const name = document.createElement('span');
    name.textContent = file.name;
    const remove = button('Retirer', 'quiet', () => {
      keyfiles = keyfiles.filter((other) => other !== file);
      renderKeyfiles();
    });
    remove.ariaLabel = `Retirer ${file.name}`;
    const item = document.createElement('li');
    item.append(name, remove);
    return item;
  });
  $('keyfile-list').replaceChildren(...items);
  $('keyfile-list').hidden = items.length === 0;
}

function setOpening(active: boolean): void {
  $('unlock-progress').hidden = !active;
  $('cancel').hidden = !active;
  $<HTMLButtonElement>('submit').disabled = active;
}

function showOpenProgress({ kdf, hidden, fraction }: OpenProgress): void {
  const bar = $<HTMLProgressElement>('unlock-bar');
  if (fraction === null) bar.removeAttribute('value');
  else bar.value = fraction;
  $('unlock-step').textContent =
    kdf === 'Argon2id' ? `Vérification avec Argon2id (volume ${hidden ? 'caché' : 'standard'})…` : 'Vérification du mot de passe…';
}

async function unlock(): Promise<void> {
  showError('unlock-error', null);
  if (!containerFile) {
    showError('unlock-error', 'Choisissez d’abord un conteneur.');
    return;
  }
  const pim = $<HTMLInputElement>('pim').value.trim();
  if (pim !== '' && !/^[1-9]\d{0,6}$/.test(pim)) {
    showError('unlock-error', 'Le PIM doit être un nombre entier positif. Laissez le champ vide pour la valeur par défaut.');
    return;
  }

  const file = containerFile;
  const client = new VolumeClient(showOpenProgress);
  opening = client;
  setOpening(true);
  try {
    const info = await client.open(file, {
      password: $<HTMLInputElement>('password').value,
      keyfiles: keyfiles.map((blob) => ({ name: blob.name, blob })),
      pim: Number(pim),
      kdf: ($<HTMLSelectElement>('kdf').value || null) as KdfName | null,
      useBackupHeaders: $<HTMLInputElement>('backup').checked,
    });
    session = { client, containerName: file.name, info, path: [], entries: [] };
    showExplorer(session);
  } catch (error) {
    client.close();
    if (!isAbort(error)) showError('unlock-error', error);
  } finally {
    opening = null;
    setOpening(false);
  }
}

function resetForm(): void {
  $<HTMLFormElement>('unlock-form').reset();
  hidePassword();
  containerFile = null;
  keyfiles = [];
  renderKeyfiles();
  $('container-name').textContent = 'Choisir un conteneur';
  $('container-hint').textContent = 'ou le déposer ici';
  $('drop').classList.remove('chosen');
}

function hidePassword(): void {
  $<HTMLInputElement>('password').type = 'password';
  $('reveal').textContent = 'Afficher';
  $('reveal').setAttribute('aria-pressed', 'false');
}

function lock(): void {
  transfer?.abort();
  closeTabs();
  session?.client.close();
  session = null;
  $('entries').replaceChildren();
  $('breadcrumb').replaceChildren();
  $('volume-name').textContent = '';
  $('volume-summary').textContent = '';
  $('explorer').hidden = true;
  $('unlock').hidden = false;
}

// ---------------------------------------------------------------- Explorateur

function showExplorer({ containerName, info }: Session): void {
  resetForm();
  $('unlock').hidden = true;
  $('explorer').hidden = false;
  $('volume-name').textContent = containerName;
  const { fileSystem } = info;
  $('volume-summary').textContent = [
    info.hidden ? 'Volume caché' : 'Volume standard',
    fileSystem?.label,
    fileSystem?.type,
    formatSize(info.size),
    `AES, ${info.kdf}`,
    'lecture seule',
  ]
    .filter(Boolean)
    .join(' · ');

  const warnings: string[] = [];
  if (info.truncated) warnings.push('Le fichier est plus court que le volume qu’il annonce : la copie est sans doute incomplète, et une partie des données sera illisible.');
  if (fileSystem?.warning) warnings.push(fileSystem.warning);
  if (info.problem) warnings.push(`${info.problem} Vous pouvez exporter l’image déchiffrée et l’ouvrir avec un autre outil.`);
  $('volume-warning').textContent = warnings.join(' ');
  $('volume-warning').hidden = warnings.length === 0;
  $('browser').hidden = !fileSystem;
  if (fileSystem) void openFolder([{ id: fileSystem.rootId, name: fileSystem.label || 'Volume' }], true);
}

async function openFolder(path: Folder[], addToHistory: boolean): Promise<void> {
  const current = session;
  if (!current) return;
  showError('folder-error', null);
  let entries: Entry[] = [];
  let failure: unknown = null;
  try {
    entries = await current.client.list(path.at(-1)!.id);
  } catch (error) {
    failure = error;
  }
  if (session !== current || isAbort(failure)) return;
  current.path = path;
  current.entries = entries;
  // Seule la profondeur est mémorisée : aucun nom de dossier ne va dans l'historique du navigateur.
  if (addToHistory) history.pushState({ depth: path.length }, '');
  renderBreadcrumb(path);
  renderEntries();
  if (failure) {
    $('empty').hidden = true;
    showError('folder-error', failure);
  }
  window.scrollTo(0, 0);
}

function renderBreadcrumb(path: Folder[]): void {
  const items: HTMLElement[] = [];
  path.forEach((folder, index) => {
    if (index > 0) {
      const separator = document.createElement('span');
      separator.className = 'separator';
      separator.textContent = '/';
      separator.ariaHidden = 'true';
      items.push(separator);
    }
    if (index === path.length - 1) {
      const current = document.createElement('span');
      current.setAttribute('aria-current', 'location');
      current.textContent = folder.name;
      items.push(current);
    } else {
      items.push(button(folder.name, 'quiet', () => void openFolder(path.slice(0, index + 1), true)));
    }
  });
  $('breadcrumb').replaceChildren(...items);
}

function renderEntries(): void {
  if (!session) return;
  const { key, descending } = sort;
  const sorted = [...session.entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    const byName = a.name.localeCompare(b.name, 'fr', { numeric: true });
    const order = key === 'name' ? byName : (a[key] ?? 0) - (b[key] ?? 0) || byName;
    return descending ? -order : order;
  });
  $('entries').replaceChildren(...sorted.map(renderEntry));
  $('empty').hidden = sorted.length > 0;
  for (const th of document.querySelectorAll<HTMLElement>('th[data-sort]')) {
    if (th.dataset.sort === key) th.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
    else th.removeAttribute('aria-sort');
  }
}

function renderEntry(entry: Entry): HTMLTableRowElement {
  const row = document.createElement('tr');
  if (entry.problem) return renderUnreadable(row, entry, entry.problem);
  row.classList.toggle('folder', entry.isDirectory);
  row.classList.toggle('hidden-entry', entry.hidden);

  const open = button('', 'entry', () => {
    if (entry.isDirectory) void openFolder([...session!.path, { id: entry.id, name: entry.name }], true);
    else void openFile(entry);
  });
  if (!entry.isDirectory) open.title = viewableType(entry) ? 'Ouvrir dans un onglet' : 'Télécharger';
  open.append(icon(entry.isDirectory ? 'folder' : 'file'), entry.name);
  row.insertCell().append(open);

  const size = row.insertCell();
  size.className = 'size';
  size.textContent = entry.isDirectory ? '' : formatSize(entry.size);
  const date = row.insertCell();
  date.className = 'date';
  date.textContent = formatDate(entry.modified);

  const download = button('', 'quiet', () => void (entry.isDirectory ? downloadFolder(entry) : downloadFile(entry)));
  download.append(icon('download'));
  download.title = entry.isDirectory ? 'Télécharger en ZIP' : 'Télécharger';
  download.ariaLabel = `${download.title} : ${entry.name}`;
  const action = row.insertCell();
  action.className = 'action';
  action.append(download);
  return row;
}

/** Lien, fichier chiffré par Windows, etc. : on explique, sans rien proposer d'ouvrir. */
function renderUnreadable(row: HTMLTableRowElement, entry: Entry, problem: string): HTMLTableRowElement {
  row.className = 'unreadable';
  const label = document.createElement('div');
  const reason = document.createElement('small');
  reason.textContent = problem;
  label.append(entry.name, reason);
  const cell = document.createElement('div');
  cell.className = 'entry';
  cell.append(icon('file'), label);
  row.insertCell().append(cell);
  row.insertCell().className = 'size';
  const date = row.insertCell();
  date.className = 'date';
  date.textContent = formatDate(entry.modified);
  row.insertCell().className = 'action';
  return row;
}

function button(text: string, className: string, onClick: () => void): HTMLButtonElement {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = className;
  element.textContent = text;
  element.onclick = onClick;
  return element;
}

function icon(name: 'folder' | 'file' | 'download'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.ariaHidden = 'true';
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}

async function openFile(entry: Entry): Promise<void> {
  const { client } = session!;
  const type = viewableType(entry);
  if (!type) return downloadFile(entry);
  showError('folder-error', null);
  try {
    await openInTab(client, entry, type);
  } catch (error) {
    if (!isAbort(error)) showError('folder-error', error);
  }
}

// ---------------------------------------------------------------- Téléchargements

/** Ce qu'il faut écrire ; `size` sert à la progression et à l'avertissement de mémoire. */
interface Content {
  size: number;
  chunks: AsyncIterable<Uint8Array<ArrayBuffer>>;
  /** À signaler une fois l'enregistrement terminé. */
  remark?: string;
}

async function save(name: string, prepare: (signal: AbortSignal) => Promise<Content>): Promise<void> {
  const label = $('transfer-label');
  const bar = $<HTMLProgressElement>('transfer-bar');
  if (transfer) {
    label.textContent = 'Un téléchargement est déjà en cours. Attendez la fin ou annulez-le.';
    return;
  }
  const controller = new AbortController();
  transfer = controller;
  let failure: unknown = null;
  let remark = '';
  try {
    const destination = await chooseDestination(name);
    if (!destination) return;
    label.textContent = `Préparation de « ${name} »…`;
    bar.removeAttribute('value');
    $('transfer-cancel').textContent = 'Annuler';
    $('transfer').hidden = false;
    try {
      const content = await prepare(controller.signal);
      const { size, chunks } = content;
      if (
        destination.buffered &&
        size > MEMORY_WARNING_SIZE &&
        !confirm(`Ce navigateur doit garder ${formatSize(size)} en mémoire avant d’enregistrer, et peut échouer. Chrome et Edge sur ordinateur écrivent directement sur le disque. Continuer ?`)
      ) {
        await destination.abort();
        return;
      }
      let done = 0;
      for await (const chunk of chunks) {
        controller.signal.throwIfAborted();
        done += chunk.length; // avant l'écriture, qui peut transférer le tampon
        await destination.write(chunk);
        label.textContent = `${name} : ${formatSize(done)} sur ${formatSize(Math.max(size, done))}`;
        bar.value = size === 0 ? 1 : Math.min(1, done / size);
      }
      controller.signal.throwIfAborted();
      await destination.close();
      remark = content.remark ?? '';
    } catch (error) {
      await destination.abort().catch(() => {});
      throw error;
    }
  } catch (error) {
    if (!isAbort(error)) failure = error;
  } finally {
    transfer = null;
    const message = failure ? `Échec du téléchargement de « ${name} ». ${(failure as Error).message}` : remark;
    $('transfer').hidden = !message;
    if (message) {
      label.textContent = message;
      bar.value = failure ? 0 : 1;
      $('transfer-cancel').textContent = 'Fermer';
    }
  }
}

function downloadFile(entry: Entry): Promise<void> {
  const { client } = session!;
  return save(entry.name, async () => ({ size: entry.size, chunks: client.stream(entry.id, entry.size) }));
}

function downloadFolder(folder: Folder): Promise<void> {
  const { client } = session!;
  return save(`${folder.name}.zip`, async (signal) => {
    const files: { path: string; entry: Entry }[] = [];
    const missing: string[] = [];
    let size = 0;
    const visit = async (id: number, prefix: string, depth: number): Promise<void> => {
      if (depth > MAX_DEPTH) throw new Error('Trop de dossiers imbriqués : le volume est sans doute endommagé.');
      for (const entry of await client.list(id)) {
        signal.throwIfAborted();
        const path = prefix + entry.name + (entry.isDirectory ? '/' : '');
        if (entry.problem) {
          missing.push(`${path} : ${entry.problem}`);
          continue;
        }
        files.push({ path, entry });
        size += entry.size;
        if (entry.isDirectory) await visit(entry.id, path, depth + 1);
      }
    };
    await visit(folder.id, '', 0);

    async function* entries(): AsyncGenerator<ZipEntry> {
      for (const { path, entry } of files) {
        const length = entry.isDirectory ? 0 : entry.size;
        yield { path, size: length, modified: entry.modified, data: client.stream(entry.id, length) };
      }
      if (missing.length > 0) {
        const report = new TextEncoder().encode(`${missing.join('\r\n')}\r\n`);
        let path = MISSING_REPORT;
        while (files.some((file) => file.path === path)) path = `_${path}`;
        yield { path, size: report.length, modified: null, data: (async function* () { yield report; })() };
      }
    }
    const remark = `« ${folder.name}.zip » est enregistré, mais ${missing.length === 1 ? '1 élément n’a pas pu être inclus' : `${missing.length} éléments n’ont pas pu être inclus`} : voir « ${MISSING_REPORT} » dans l’archive.`;
    return { size, chunks: zipStream(entries()), ...(missing.length > 0 && { remark }) };
  });
}

function exportImage(): Promise<void> {
  const { client, info, containerName } = session!;
  const name = `${containerName.replace(/\.[^.]+$/, '')}.img`;
  return save(name, async () => ({ size: info.size, chunks: client.stream(null, info.size) }));
}

// ---------------------------------------------------------------- Événements

$('unlock-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!opening) void unlock();
});
$('cancel').onclick = () => opening?.close();
$('container').onchange = () => chooseContainer($<HTMLInputElement>('container').files?.[0]);
$('keyfiles').onchange = () => {
  const input = $<HTMLInputElement>('keyfiles');
  addKeyfiles(input.files ?? []);
  input.value = ''; // permet de choisir à nouveau un fichier retiré
};
$('reveal').onclick = () => {
  const field = $<HTMLInputElement>('password');
  if (field.type === 'text') {
    hidePassword();
  } else {
    field.type = 'text';
    $('reveal').textContent = 'Masquer';
    $('reveal').setAttribute('aria-pressed', 'true');
  }
};

/** Zone visée par un glisser-déposer : les fichiers-clés, ou le conteneur partout ailleurs. */
function dropZone(event: DragEvent): HTMLElement {
  return (event.target as Element).closest<HTMLElement>('#keyfiles-field') ?? $('drop');
}

function highlightDropZone(zone: HTMLElement | null): void {
  for (const id of ['drop', 'keyfiles-field']) $(id).classList.toggle('over', $(id) === zone);
}

document.addEventListener('dragover', (event) => {
  event.preventDefault(); // sinon le navigateur ouvrirait le fichier déposé
  highlightDropZone(dropZone(event));
});
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) highlightDropZone(null);
});
document.addEventListener('drop', (event) => {
  event.preventDefault();
  highlightDropZone(null);
  if (session || opening) return;
  const files = event.dataTransfer?.files ?? [];
  if (dropZone(event) === $('drop')) chooseContainer(files[0]);
  else addKeyfiles(files);
});

$('lock').onclick = lock;
$('export').onclick = () => void exportImage();
$('download-folder').onclick = () => void downloadFolder(session!.path.at(-1)!);
$('transfer-cancel').onclick = () => {
  if (transfer) transfer.abort(new DOMException('Annulé', 'AbortError'));
  else $('transfer').hidden = true;
};
for (const th of document.querySelectorAll<HTMLElement>('th[data-sort]')) {
  th.querySelector('button')!.onclick = () => {
    const key = th.dataset.sort as SortKey;
    sort = { key, descending: sort.key === key && !sort.descending };
    renderEntries();
  };
}

// Le bouton « Précédent » remonte d'un dossier au lieu de quitter la page.
window.addEventListener('popstate', (event) => {
  const depth = (event.state as { depth?: number } | null)?.depth ?? 0;
  if (session && depth > 0 && depth < session.path.length) void openFolder(session.path.slice(0, depth), false);
});
window.addEventListener('pagehide', lock);
