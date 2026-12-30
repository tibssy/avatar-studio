import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const destination = resolve(root, 'public/llm');

const transformersPkg = resolve(root, 'node_modules/@huggingface/transformers/package.json');
if (!existsSync(transformersPkg)) {
  console.error('[llm-assets] @huggingface/transformers is not installed yet.');
  process.exit(1);
}
const realPkg = realpathSync(transformersPkg);
const requireFromTransformers = createRequire(pathToFileURL(realPkg).href);

let files;
try {
  files = {
    wasm: requireFromTransformers.resolve('onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm'),
    mjs: requireFromTransformers.resolve('onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs'),
  };
} catch (error) {
  // Fall back to the real package directory resolution for tooling that resolves exports differently.
  const realDir = dirname(realPkg);
  files = {
    wasm: resolve(realDir, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm'),
    mjs: resolve(realDir, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs'),
  };
  if (!existsSync(files.wasm) || !existsSync(files.mjs)) {
    console.error('[llm-assets] Could not locate ONNX Runtime Web WASM assets.', error);
    process.exit(1);
  }
}

mkdirSync(destination, { recursive: true });
copyFileSync(files.wasm, resolve(destination, 'ort-wasm-simd-threaded.asyncify.wasm'));
copyFileSync(files.mjs, resolve(destination, 'ort-wasm-simd-threaded.asyncify.mjs'));

const wllamaWasm = resolve(root, 'node_modules/@wllama/wllama/esm/wasm/wllama.wasm');
if (!existsSync(wllamaWasm)) {
  console.error('[llm-assets] @wllama/wllama is not installed yet.');
  process.exit(1);
}
copyFileSync(wllamaWasm, resolve(destination, 'wllama.wasm'));
console.log('[assets] Synced ONNX Runtime Web and llama.cpp/wllama WASM runtimes to public/llm/');
