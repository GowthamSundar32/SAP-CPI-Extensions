import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

const common = { bundle: true, target: 'chrome110', sourcemap: false, logLevel: 'info', legalComments: 'none' };
await build({ ...common, entryPoints: ['src/extension/content.ts'], outfile: 'dist/content.js', format: 'iife' });
await build({ ...common, entryPoints: ['src/extension/background.ts'], outfile: 'dist/background.js', format: 'iife' });
await build({ ...common, entryPoints: ['dev/dev.ts'], outfile: 'dist/dev/dev.js', format: 'iife' });
cpSync('extension/manifest.json', 'dist/manifest.json');
cpSync('dev/index.html', 'dist/dev/index.html');
writeFileSync('dist/.built', new Date().toISOString());
console.log('Built to dist/ — load it as an unpacked extension (chrome://extensions → Developer mode → Load unpacked).');
console.log('Dev harness (no extension needed): open dist/dev/index.html in a browser.');
