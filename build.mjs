// Bundle the browser entry (web/main.js) into web/dist/bundle.js with esbuild.
// No framework — esbuild just resolves the ESM npm deps (Unlink, Dynamic, viem)
// into a single browser module.
import { build } from 'esbuild';
import { rmSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'web', 'dist');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const watch = process.argv.includes('--watch');
const ctx = await build({
  entryPoints: [join(here, 'web', 'main.js')],
  bundle: true,
  format: 'esm',
  target: ['es2022'],
  platform: 'browser',
  outfile: join(out, 'bundle.js'),
  sourcemap: true,
  minify: !watch,
  logLevel: 'info',
  inject: [join(here, 'web', 'node-shim.js')],
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
});
console.log('bundle written to web/dist/bundle.js');
