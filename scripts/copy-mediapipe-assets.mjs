import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = resolve(root, 'node_modules/@mediapipe/tasks-vision/wasm');
const destination = resolve(root, 'public/mediapipe/wasm');
const legacyAudioDestination = resolve(root, 'public/mediapipe/audio');

// FilesetResolver.forVisionTasks() uses the non-module runtime.
// MaskTracker, module variants and debug builds are not needed by this app.
const wasmFiles = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];

if (!existsSync(source)) {
  console.error('[assets] @mediapipe/tasks-vision is not installed yet.');
  process.exit(1);
}

mkdirSync(destination, { recursive: true });
// Remove stale MediaPipe TTS audio runtime copied by older builds.
rmSync(legacyAudioDestination, { recursive: true, force: true });
for (const file of wasmFiles) {
  const from = resolve(source, file);
  if (!existsSync(from)) {
    console.error(`[assets] Missing MediaPipe runtime file: ${file}`);
    process.exit(1);
  }
  // Copy in place (no rm/recreate) so a running Vite dev server keeps serving it.
  copyFileSync(from, resolve(destination, file));
}
console.log('[assets] Synced MediaPipe vision WASM runtime to public/mediapipe/');

for (const file of ['face_landmarker.task', 'canonical_face_model.obj']) {
  const asset = resolve(root, 'public/models', file);
  if (!existsSync(asset)) {
    console.error(`[assets] Missing public/models/${file}`);
    process.exit(1);
  }
}
