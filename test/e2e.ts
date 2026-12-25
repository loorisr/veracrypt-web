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
  page.on('console', (message) => message.type() === 'error' && problems.push(message.text()));
  page.on('pageerror', (error) => problems.push(String(error)));
  page.on('request', (request) => /^(https?|wss?):/.test(request.url()) && problems.push(`requête réseau : ${request.url()}`));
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

/** Équivalent de waitForFunction, qui repose sur eval() et que la CSP de la page interdit à juste titre. */
async function until(page: Page, expression: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await page.evaluate(expression)) return;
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
  scenario('parcourir, prévisualiser, télécharger, verrouiller', async (page) => {
    await shot(page, 'accueil');
    await unlock(page, 'sha512-fat.hc', 'motdepasse');
    await page.waitForSelector('#entries tr');
    assert.deepEqual(await names(page), ['documents', 'images', 'gros.bin', 'Lisez-moi.txt']);
    assert.match((await page.textContent('#volume-summary'))!, /Volume standard · COFFRE · FAT12 · .*SHA-512 · lecture seule/);
    assert.equal(await page.inputValue('#password'), '');
    await shot(page, 'explorateur');

    await page.click('text=Lisez-moi.txt');
    await page.waitForSelector('.preview-text pre');
    assert.match((await page.textContent('.preview-text pre'))!, /Accents : éàüç — euro : €/);
    await shot(page, 'texte');
    await page.click('#preview-close');

    const file = await download(page, () => row(page, 'gros.bin').locator('.action button').click());
    assert.equal(file.name, 'gros.bin');
    assert.equal(sha256(readFileSync(file.path)), small['gros.bin']!.sha256);

    await page.click('text=images');
    await page.click('text=dégradé.png');
    await until(page, 'document.querySelector(".preview-image img")?.naturalWidth === 320');
    await shot(page, 'image');
    await page.keyboard.press('Escape');

    await page.goBack();
    await until(page, 'document.querySelectorAll("#entries tr").length === 4');
    await page.click('text=documents');
    await page.click('text=ancien.txt');
    await until(page, 'document.querySelector(".preview-text pre")?.textContent.includes("été")');
    await page.click('#preview-close');
    await page.click('#breadcrumb button');
    await until(page, 'document.querySelectorAll("#entries tr").length === 4');

    const zip = await download(page, () => page.click('#download-folder'));
    assert.equal(zip.name, 'COFFRE.zip');
    const target = join(temporary, 'zip');
    execFileSync('unzip', ['-q', zip.path, '-d', target], { env: { ...process.env, LC_ALL: 'C.UTF-8' } });
    for (const [path, { sha256: expected }] of Object.entries(small)) assert.equal(sha256(readFileSync(join(target, path))), expected, path);

    await page.click('#lock');
    assert.equal(await page.isVisible('#unlock'), true);
    assert.equal(await page.locator('#entries tr').count(), 0);
  }),

  scenario('aperçu PDF', async (page) => {
    await unlock(page, 'sha512-fat.hc', 'motdepasse');
    await page.click('text=documents');
    await page.click('text=notice.pdf');
    await page.waitForSelector('.preview-pdf');
    // Le lecteur PDF est une page interne de Chrome : sa présence montre que la CSP ne le bloque pas.
    while (!page.frames().some((frame) => frame.url().startsWith('chrome-extension:'))) await page.waitForTimeout(100);
    await page.waitForTimeout(shots ? 1500 : 0);
    await shot(page, 'pdf');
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
