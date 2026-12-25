// Crée les arborescences de test et leur manifeste (chemin → taille et empreinte).
import { createHash } from 'node:crypto';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

const [work, out] = process.argv.slice(2) as [string, string];
const DATE = new Date('2026-03-14T15:09:26Z');

/** Contenu compressible mais différent dans chaque bloc de 16 octets. */
function pattern(size: number): Buffer {
  const lines: string[] = [];
  for (let i = 0; i * 16 < size; i++) lines.push(`bloc ${String(i).padStart(10, '0')}\n`);
  return Buffer.from(lines.join('')).subarray(0, size);
}

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const buffer = Buffer.alloc(body.length + 8);
    buffer.writeUInt32BE(data.length, 0);
    body.copy(buffer, 4);
    buffer.writeUInt32BE(crc32(body), body.length + 4);
    return buffer;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  const pixels = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      pixels.set([(x * 255) / width, (y * 255) / height, 160], y * (1 + width * 3) + 1 + x * 3);
    }
  }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

function pdf(): Buffer {
  const stream = 'BT /F1 36 Tf 60 700 Td (Document de test) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

/** Une seconde de son grave, en 8 bits mono. */
function wav(): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + 8000, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(8000, 40);
  return Buffer.concat([header, Buffer.from(Array.from({ length: 8000 }, (_, i) => 128 + 60 * Math.sin(i / 6)))]);
}

const text = 'Bonjour depuis un conteneur chiffré.\nAccents : éàüç — euro : €\n';
const smallFiles: Record<string, Buffer> = {
  'Lisez-moi.txt': Buffer.from(text),
  'gros.bin': pattern(150_000),
  'images/dégradé.png': png(320, 200),
  'documents/notice.pdf': pdf(),
  'documents/ancien.txt': Buffer.from('Fichier enregistré en Windows-1252 : été\n', 'latin1'),
};
const fullFiles: Record<string, Buffer> = {
  ...smallFiles,
  'gros.bin': pattern(700_001),
  'VIDE.BIN': Buffer.alloc(0),
  'court.txt': Buffer.from('nom court en minuscules\n'),
  'MAJUSCUL.TXT': Buffer.from('nom court en majuscules\n'),
  'Un nom de fichier vraiment très long, avec des accents — et un emoji 🏖 pour vérifier l’UTF-16.txt': Buffer.from('nom long\n'),
  'a/b/c/d/profond.txt': Buffer.from('au fond\n'),
};
for (let i = 0; i < 150; i++) fullFiles[`beaucoup/fichier numéro ${String(i).padStart(3, '0')}.txt`] = Buffer.from(`fichier ${i}\n`);

// NTFS : un fichier à trous, puis le même avec tant de trous que sa description occupe plusieurs
// enregistrements, et un dossier où la compression est activée.
const holes = Buffer.alloc(1_500_000);
holes.write('au milieu', 700_000);
holes.write('à la fin', holes.length - 9);
const manyHoles = Buffer.alloc(3_000_000);
for (let offset = 0; offset < manyHoles.length; offset += 8192) manyHoles.write(`position ${offset}`, offset);
const ntfsFiles: Record<string, Buffer> = {
  ...fullFiles,
  'trous.bin': holes,
  'mille trous.bin': manyHoles,
  'compressé/gros.bin': pattern(300_001),
  'compressé/dégradé.png': png(320, 200),
  'compressé/trous.bin': holes,
  'compressé/petit.txt': Buffer.from('trop court pour être compressé\n'),
};

const attack = '<script xmlns="http://www.w3.org/1999/xhtml">document.title = "SCRIPT EXÉCUTÉ"</script>';
const webFiles: Record<string, Buffer> = {
  'page.html': Buffer.from(`<!doctype html><title>page</title>${attack}<p>Contenu`),
  'dessin.svg': Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${attack}</svg>`),
  'son.wav': wav(),
  'constructor': Buffer.from('nom sans extension, qui existe sur tout objet JavaScript\n'),
};

function write(name: string, files: Record<string, Buffer>): void {
  const entries: Record<string, { size: number; sha256: string }> = {};
  for (const [path, data] of Object.entries(files)) {
    const target = join(work, name, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
    utimesSync(target, DATE, DATE);
    entries[path] = { size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  }
  writeFileSync(join(out, `${name}.json`), `${JSON.stringify(entries, null, 1)}\n`);
}

write('full', fullFiles);
write('small', smallFiles);
write('web', webFiles);
write('ntfs', ntfsFiles);
// Fichiers-clés : un court, un plus long que le réservoir de 64 octets.
writeFileSync(join(out, 'cle-1.key'), 'petit fichier-clé');
writeFileSync(join(out, 'cle-2.key'), pattern(5000));
