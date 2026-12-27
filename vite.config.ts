import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const page = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

const rawBase = process.env.PAGES_BASE || '/';
const base = rawBase === '/' ? '/' : `${rawBase.replace(/\/+$/, '')}/`;

// Local-only trial: serve downloaded Kokoro model assets from the gitignored
// my_avatars folder without copying hundreds of MB into public/ or dist/.
const LOCAL_MODEL_ROOTS: Array<{ prefix: string; root: string }> = [
  { prefix: '/__local-models/mediapipe-tts', root: resolve(page('./my_avatars/mediapipe-tts')) },
  { prefix: '/__local-models/pocket-tts-webgpu', root: resolve(page('./my_avatars/pocket-tts-webgpu')) },
  { prefix: '/__local-models/tinyasr', root: resolve(page('./my_avatars/tinyasr')) },
];
const MIME_BY_EXT: Record<string, string> = {
  '.onnx': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.litertlm': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.gz': 'application/gzip',
  '.txt': 'text/plain; charset=utf-8',
};

function localKokoroModels(): Plugin {
  return {
    name: 'local-kokoro-models',
    configureServer(server) {
      for (const { prefix, root } of LOCAL_MODEL_ROOTS) {
        server.middlewares.use(prefix, (request, response, next) => {
          if (!request.url) {
            next();
            return;
          }
          let pathname: string;
          try {
            pathname = decodeURIComponent(request.url.split('?')[0]);
          } catch {
            response.statusCode = 400;
            response.end('Bad request');
            return;
          }
          const filePath = resolve(join(root, normalize(pathname)));
          if (filePath !== root && !filePath.startsWith(root + sep)) {
            response.statusCode = 403;
            response.end('Forbidden');
            return;
          }
          if (!existsSync(filePath) || !statSync(filePath).isFile()) {
            next();
            return;
          }
          const stat = statSync(filePath);
          response.setHeader('Content-Type', MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'application/octet-stream');
          response.setHeader('Content-Length', String(stat.size));
          response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          if (request.method === 'HEAD') {
            response.end();
            return;
          }
          createReadStream(filePath).pipe(response);
        });
      }
    },
  };
}

export default defineConfig({
  base,
  plugins: [localKokoroModels()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    headers: {
      // Needed for ONNX Runtime Web's multi-threaded WASM fallback.
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1100,
    rollupOptions: {
      input: {
        'gaussian-lab': page('gaussian-lab.html'),
        admin: page('admin.html'),
        editor: page('editor.html'),
        'avatar-editor': page('avatar-editor.html'),
      },
    },
  },
});
