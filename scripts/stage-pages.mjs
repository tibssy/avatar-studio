#!/usr/bin/env node
/**
 * Assemble the minimal GitHub Pages artifact from `dist/`.
 *
 * - serves the lab at the site root (`index.html`) while keeping
 *   `gaussian-lab.html` as an alias;
 * - copies LICENSE and THIRD_PARTY_NOTICES.md next to the static notices page;
 * - refuses to publish avatar assets that are not declared in
 *   `public/avatars/manifest.json` (protects against accidentally shipping
 *   personal avatars from public/avatars/).
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'dist');
const out = resolve(root, 'dist-pages');

if (!existsSync(dist)) {
  console.error('[pages] dist/ is missing; run `pnpm build` first.');
  process.exit(1);
}

const labHtml = join(dist, 'gaussian-lab.html');
if (!existsSync(labHtml)) {
  console.error('[pages] dist/gaussian-lab.html is missing; run `pnpm build` first.');
  process.exit(1);
}

const manifestPath = resolve(root, 'public/avatars/manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const allowedAvatars = new Set(['manifest.json']);
for (const entry of manifest.avatars ?? []) {
  if (typeof entry?.url !== 'string' || /^https?:\/\//i.test(entry.url)) continue;
  allowedAvatars.add(entry.url.split('/').pop());
}

const distAvatars = join(dist, 'avatars');
if (!existsSync(distAvatars)) {
  console.error('[pages] dist/avatars/ is missing.');
  process.exit(1);
}
for (const file of readdirSync(distAvatars)) {
  if (!allowedAvatars.has(file)) {
    console.error(`[pages] Refusing to publish unexpected avatar asset: avatars/${file}`);
    console.error('[pages] Move it out of public/avatars/ or declare it in public/avatars/manifest.json.');
    process.exit(1);
  }
}
for (const file of allowedAvatars) {
  if (!existsSync(join(distAvatars, file))) {
    console.error(`[pages] Declared avatar asset is missing from dist/avatars/: ${file}`);
    process.exit(1);
  }
}

rmSync(out, { recursive: true, force: true });
cpSync(dist, out, { recursive: true });

// GitHub Pages serves index.html at the site root.
copyFileSync(labHtml, join(out, 'index.html'));

for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  const source = resolve(root, file);
  if (existsSync(source)) copyFileSync(source, join(out, file));
}

if (!existsSync(join(out, 'notices.html'))) {
  console.error('[pages] dist/notices.html is missing.');
  process.exit(1);
}
if (!existsSync(join(out, 'admin.html'))) {
  console.error('[pages] dist/admin.html is missing.');
  process.exit(1);
}
if (!existsSync(join(out, 'editor.html'))) {
  console.error('[pages] dist/editor.html is missing.');
  process.exit(1);
}
if (!existsSync(join(out, 'avatar-editor.html'))) {
  console.error('[pages] dist/avatar-editor.html is missing.');
  process.exit(1);
}
if (!existsSync(join(out, 'avatars', 'manifest.json'))) {
  console.error('[pages] dist/avatars/manifest.json is missing.');
  process.exit(1);
}
for (const file of [
  'tinyasr/tinyasr.wasm',
  'tinyasr/tinyasr-relaxed.wasm',
  'tinyasr/LICENSE',
  'tinyasr/SOURCE.md',
  'llm/ort-wasm-simd-threaded.asyncify.wasm',
  'llm/ort-wasm-simd-threaded.asyncify.mjs',
  'llm/wllama.wasm',
]) {
  if (!existsSync(join(out, file))) {
    console.error(`[pages] dist/${file} is missing.`);
    process.exit(1);
  }
}

writeFileSync(join(out, '.nojekyll'), '');

const bytes = (dir) =>
  readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
    const path = join(dir, entry.name);
    return total + (entry.isDirectory() ? bytes(path) : readFileSync(path).byteLength);
  }, 0);

console.log(
  `[pages] Staged dist-pages/ (${(bytes(out) / 1024 / 1024).toFixed(1)} MB): ` +
    `index.html (lab), avatars: ${[...allowedAvatars].join(', ')}`,
);
