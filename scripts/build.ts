// Assemble la page en un seul fichier HTML autonome : docs/index.html.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

const root = new URL('../', import.meta.url);
const path = (name: string) => new URL(name, root).pathname;

async function bundle(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [path(entry)],
    absWorkingDir: root.pathname,
    bundle: true,
    write: false,
    format: 'iife',
    target: ['chrome123', 'firefox120', 'safari17.5'],
    charset: 'utf8',
    legalComments: 'none',
    loader: { '.wasm': 'binary' },
  });
  return result.outputFiles[0]!.text;
}

const hash = (content: string) => `'sha256-${createHash('sha256').update(content).digest('base64')}'`;

const [script, worker] = await Promise.all([bundle('src/ui/main.ts'), bundle('src/worker.ts')]);
const style = readFileSync(path('src/ui/styles.css'), 'utf8');

// Aucune requête réseau n'est possible : tout ce qui n'est pas listé est interdit. Les onglets
// ouverts par la page héritent de ces règles : aucun script venu du volume ne peut s'y exécuter.
const csp = [
  "default-src 'none'",
  `script-src ${hash(script)} 'wasm-unsafe-eval'`,
  `style-src ${hash(style)}`,
  'worker-src blob:',
  'img-src blob: data:',
  'media-src blob:',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const parts: Record<string, string> = { CSP: csp, STYLE: style, WORKER: worker, SCRIPT: script };
const html = readFileSync(path('src/ui/index.html'), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, name: string) => parts[name]!);

mkdirSync(path('docs'), { recursive: true });
writeFileSync(path('docs/index.html'), html);
console.log(`docs/index.html : ${Math.round(html.length / 1024)} Kio, SHA-256 ${createHash('sha256').update(html).digest('hex')}`);
