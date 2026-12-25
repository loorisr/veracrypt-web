// Test de bout en bout de docs/index.html, ouvert comme un simple fichier local.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContextOptions, chromium, type Page } from 'playwright';
import { manifest, sha256 } from './helpers.ts';

const page_ = new URL('../docs/index.html', import.meta.url).href;
const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const small = manifest('small.json');
const shots = process.env.SCREENSHOTS;
const temporary = mkdtempSync(join(tmpdir(), 'e2e-'));
// Chromium complet : la version « headless shell » n'a pas de lecteur PDF.
const browser = await chromium.launch({ channel: 'chromium' });

async function scenario(name: string, run: (page: Page) => Promise<void>, options: BrowserContextOptions = {}): Promise<void> {
  const context = await browser.newContext({ locale: 'fr-FR', timezoneId: 'UTC', ...options });
  const page = await context.newPage();
  const problems: string[] = [];
  // Sur le contexte et non la page : les onglets ouverts sont surveillés aussi.
  context.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
  context.on('weberror', ({ error }) => problems.push(String(error())));
  context.on('request', (request) => /^(https?|wss?):/.test(request.url()) && problems.push(`requête réseau : ${request.url()}`));
  // Sans sélecteur natif, la page utilise un téléchargement ordinaire, observable ici.
  await page.addInitScript('delete window.showSaveFilePicker');
  await page.goto(page_);
  try {
    await run(page);
    assert.deepEqual(problems, []);
    console.log(`ok    ${name}`);
  } catch (error) {
    console.log(`ÉCHEC ${name}\n${(error as Error).stack}\n${problems.join('\n')}`);
    process.exitCode = 1;
    if (shots) await page.screenshot({ path: `${shots}/echec.png` });
  } finally {
    await context.close();
  }
}

async function unlock(page: Page, container: string, password: string): Promise<void> {
  await page.setInputFiles('#container', fixture(container));
  await page.fill('#password', password);
  await page.click('#submit');
}

async function download(page: Page, action: () => Promise<void>): Promise<{ name: string; path: string }> {
  const [event] = await Promise.all([page.waitForEvent('download'), action()]);
  const path = join(temporary, `${Math.random()}`);
  await event.saveAs(path);
  return { name: event.suggestedFilename(), path };
}

/** Clique sur un fichier et renvoie l'onglet qui s'ouvre. */
async function openTab(page: Page, name: string): Promise<Page> {
  const [tab] = await Promise.all([page.waitForEvent('popup'), page.click(`text=${name}`)]);
  return tab;
}

/** Équivalent de waitForFunction, qui repose sur eval() et que la CSP de la page interdit à juste titre. */
async function until(page: Page, expression: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    // Un onglet peut naviguer vers son document pendant l'évaluation : on réessaie.
    const done = await page.evaluate(expression).catch((error: Error) => {
      if (!error.message.includes('context was destroyed')) throw error;
    });
    if (done) return;
    await page.waitForTimeout(50);
  }
  throw new Error(`Condition jamais remplie : ${expression}`);
}

async function expectInViewport(page: Page, selector: string): Promise<void> {
  const box = (await page.locator(selector).boundingBox())!;
  assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize()!.height, `${selector} hors de l’écran`);
}

const row = (page: Page, name: string) => page.locator('#entries tr', { hasText: name });
const names = (page: Page) => page.locator('#entries .entry').allTextContents();
const shot = async (page: Page, name: string) => void (shots && (await page.screenshot({ path: `${shots}/${name}.png` })));

await Promise.all([
  scenario('parcourir, ouvrir, télécharger, verrouiller', async (page) => {
    await shot(page, 'accueil');
    await unlock(page, 'sha512-fat.hc', 'motdepasse');
    await page.waitForSelector('#entries tr');
    assert.deepEqual(await names(page), ['documents', 'images', 'gros.bin', 'Lisez-moi.txt']);
    assert.match((await page.textContent('#volume-summary'))!, /Volume standard · COFFRE · FAT12 · .*SHA-512 · lecture seule/);
    assert.equal(await page.inputValue('#password'), '');
    await shot(page, 'explorateur');

    const text = await openTab(page, 'Lisez-moi.txt');
    await until(text, 'document.body.innerText.includes("Accents : éàüç — euro : €")');
    assert.match(text.url(), /^blob:/);
    await shot(text, 'texte');

    const file = await download(page, () => row(page, 'gros.bin').locator('.action button').click());
    assert.equal(file.name, 'gros.bin');
    assert.equal(sha256(readFileSync(file.path)), small['gros.bin']!.sha256);

    await page.click('text=images');
    const image = await openTab(page, 'dégradé.png');
    await until(image, 'document.images[0]?.naturalWidth === 320');
    assert.equal(await image.title(), 'dégradé.png');
    await shot(image, 'image');
    // Ajustée à la fenêtre, puis en taille réelle au clic, sans partie inaccessible à gauche.
    await image.setViewportSize({ width: 200, height: 150 });
    const box = async () => (await image.locator('img').boundingBox())!;
    assert.ok((await box()).width <= 200);
    await image.click('img');
    assert.equal((await box()).width, 320);
    assert.ok((await box()).x >= 0);

    await page.goBack();
    await until(page, 'document.querySelectorAll("#entries tr").length === 4');
    await page.click('text=documents');
    const old = await openTab(page, 'ancien.txt');
    await until(old, 'document.body.innerText.includes("Windows-1252 : été")');
    await old.close();
    await page.click('#breadcrumb button');
    await until(page, 'document.querySelectorAll("#entries tr").length === 4');

    const zip = await download(page, () => page.click('#download-folder'));
    assert.equal(zip.name, 'COFFRE.zip');
    const target = join(temporary, 'zip');
    execFileSync('unzip', ['-q', zip.path, '-d', target], { env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    for (const [path, { sha256: expected }] of Object.entries(small)) assert.equal(sha256(readFileSync(join(target, path))), expected, path);

    await Promise.all([text.waitForEvent('close'), image.waitForEvent('close'), page.click('#lock')]);
    assert.equal(await page.isVisible('#unlock'), true);
    assert.equal(await page.locator('#entries tr').count(), 0);
  }),

  scenario('PDF dans un onglet', async (page) => {
    await unlock(page, 'sha512-fat.hc', 'motdepasse');
    await page.click('text=documents');
    const pdf = await openTab(page, 'notice.pdf');
    // Le lecteur PDF est une page interne de Chrome : sa présence montre que la CSP ne le bloque pas.
    while (!pdf.frames().some((frame) => frame.url().startsWith('chrome-extension:'))) await pdf.waitForTimeout(100);
    await pdf.waitForTimeout(shots ? 1500 : 0);
    await shot(pdf, 'pdf');
    await Promise.all([pdf.waitForEvent('close'), page.click('#lock')]);
  }),

  scenario('fichier-clé seul ; HTML et SVG inertes ; son ; format inconnu', async (page) => {
    await page.setInputFiles('#keyfiles', [fixture('cle-1.key'), fixture('cle-2.key')]);
    await page.setInputFiles('#keyfiles', fixture('cle-1.key')); // déjà dans la liste
    assert.deepEqual(await page.locator('#keyfile-list span').allTextContents(), ['cle-1.key', 'cle-2.key']);
    await shot(page, 'fichiers-cles');
    await page.click('[aria-label="Retirer cle-2.key"]');
    await unlock(page, 'keyfile-only.hc', '');
    await page.waitForSelector('#entries tr');

    for (const name of ['page.html', 'dessin.svg']) {
      const tab = await openTab(page, name);
      await until(tab, 'document.body.innerText.includes("document.title =")');
      assert.notEqual(await tab.title(), 'SCRIPT EXÉCUTÉ');
    }
    const sound = await openTab(page, 'son.wav');
    await until(sound, 'document.querySelector("audio")?.readyState === 4');
    await shot(sound, 'son');
    assert.equal((await download(page, () => page.click('text=constructor'))).name, 'constructor');

    await page.click('#lock');
    assert.equal(await page.locator('#keyfile-list li').count(), 0);
  }),

  scenario('NTFS : liens expliqués, et signalés dans le ZIP', async (page) => {
    await unlock(page, 'sha512-ntfs.hc', 'motdepasse');
    await page.waitForSelector('#entries tr');
    assert.match((await page.textContent('#volume-summary'))!, /Coffre · NTFS · .*SHA-512/);
    assert.equal(await page.isVisible('#volume-warning'), false);
    assert.equal(await row(page, 'lien.txt').locator('small').textContent(), 'Lien symbolique vers documents\\notice.pdf');
    assert.equal(await row(page, 'lien.txt').locator('button').count(), 0);
    await shot(page, 'ntfs');
    const text = await openTab(page, 'Lisez-moi.txt');
    await until(text, 'document.body.innerText.includes("Accents : éàüç — euro : €")');

    const zip = await download(page, () => page.click('#download-folder'));
    await until(page, 'document.getElementById("transfer-label").textContent.includes("3 éléments n’ont pas pu être inclus")');
    await shot(page, 'ntfs-zip');
    const target = join(temporary, 'zip-ntfs');
    execFileSync('unzip', ['-q', zip.path, '-d', target], { env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    for (const [path, { sha256: expected }] of Object.entries(small)) assert.equal(sha256(readFileSync(join(target, path))), expected, path);
    const report = readFileSync(join(target, 'Fichiers non inclus.txt'), 'utf8').trim().split('\r\n').sort();
    assert.equal(report.length, 3);
    assert.match(report[0]!, /^compact\.exe : Compressé par Windows avec CompactOS/);
    await page.click('#transfer-cancel');
    assert.equal(await page.isVisible('#transfer'), false);
  }),

  scenario('onglet bloqué par le navigateur', async (page) => {
    await unlock(page, 'sha512-fat.hc', 'motdepasse');
    await page.waitForSelector('#entries tr');
    await page.evaluate('window.open = () => null');
    await page.click('text=Lisez-moi.txt');
    await until(page, 'document.getElementById("folder-error").textContent.startsWith("Le navigateur a bloqué")');
  }),

  scenario('Argon2id et exFAT, sur mobile en mode sombre', async (page) => {
    await unlock(page, 'argon2id-exfat.hc', 'pässwörd €');
    await until(page, 'document.getElementById("unlock-bar").value > 0.2');
    await shot(page, 'mobile-progression');
    await page.waitForSelector('#entries tr', { timeout: 60_000 });
    assert.match((await page.textContent('#volume-summary'))!, /Coffre · exFAT · .*Argon2id/);
    await shot(page, 'mobile-explorateur');
  }, { viewport: { width: 390, height: 844 }, colorScheme: 'dark' }),

  scenario('volume caché avec PIM, puis fichiers-clés', async (page) => {
    await page.click('summary');
    await page.fill('#pim', '1');
    await unlock(page, 'hidden.hc', 'phrase secrète du volume caché');
    await page.waitForSelector('#entries tr');
    assert.match((await page.textContent('#volume-summary'))!, /Volume caché/);
    await page.click('#lock');
    await page.fill('#pim', '490');
    await page.setInputFiles('#keyfiles', [fixture('cle-1.key'), fixture('cle-2.key')]);
    await unlock(page, 'sha256-keyfiles.hc', 'avec fichiers-clés');
    await page.waitForSelector('#entries tr');
    assert.match((await page.textContent('#volume-summary'))!, /SHA-256/);
  }),

  scenario('erreurs, annulation', async (page) => {
    await page.click('#submit');
    assert.match((await page.textContent('#unlock-error'))!, /Choisissez d’abord un conteneur/);
    await page.click('summary');
    await page.selectOption('#kdf', 'SHA-512');
    await unlock(page, 'sha512-fat.hc', 'mauvais');
    await until(page, 'document.getElementById("unlock-error").textContent.startsWith("Impossible")');
    await expectInViewport(page, '#unlock-error');
    await shot(page, 'erreur');
    await page.selectOption('#kdf', 'Argon2id');
    await page.click('#submit');
    await page.click('#cancel');
    await page.waitForSelector('#submit:enabled');
    assert.equal(await page.isVisible('#unlock-error'), false);
  }),

  scenario('écriture directe sur le disque', async (page) => {
    // Remplace le sélecteur natif, que Playwright ne sait pas piloter, par un fichier en mémoire.
    await page.evaluate(`
      window.written = [];
      window.showSaveFilePicker = async ({ suggestedName }) => ({
        createWritable: async () => ({
          write: async (chunk) => window.written.push(chunk.slice()),
          close: async () => { window.savedAs = suggestedName; },
          abort: async () => {},
        }),
      });
    `);
    await unlock(page, 'sha512-fat.hc', 'motdepasse');
    await page.waitForSelector('#entries tr');
    await page.click('#export');
    await until(page, 'window.savedAs === "sha512-fat.img"');
    const signature = await page.evaluate('new Blob(window.written).arrayBuffer().then((b) => [b.byteLength, ...new Uint8Array(b, 510, 2)])');
    assert.deepEqual(signature, [1024 * 1024 - 2 * 131072, 0x55, 0xaa]);
  }),
]);

await browser.close();
rmSync(temporary, { recursive: true });
