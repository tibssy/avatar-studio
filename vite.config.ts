import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const page = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

const rawBase = process.env.PAGES_BASE || '/';
const base = rawBase === '/' ? '/' : `${rawBase.replace(/\/+$/, '')}/`;

export default defineConfig({
  base,
  server: {
    host: '127.0.0.1',
    port: 5173,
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
        'scene-editor': page('scene-editor.html'),
      },
    },
  },
});
