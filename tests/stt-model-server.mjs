import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve, sep } from 'node:path';

export const TINYASR_MODEL_FILES = [
  'en-ru-uk.tzf.gz',
  'hu-fi-et.tzf.gz',
  'silero_vad.onnx.gz',
  'tinylid.bin.gz',
  'tinypar.tpar.gz',
];

/**
 * Serve the local gitignored TinyASR model bundle for offline smoke tests.
 * Returns null when the local model files are not present.
 */
export async function startLocalSttModelServer(root) {
  const dir = resolve(root, 'my_avatars/tinyasr');
  if (TINYASR_MODEL_FILES.some((name) => !existsSync(resolve(dir, name)))) return null;

  const requests = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const name = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    requests.push(name);
    const file = resolve(dir, name);
    if (
      !TINYASR_MODEL_FILES.includes(name) ||
      !file.startsWith(dir + sep) ||
      !existsSync(file) ||
      !statSync(file).isFile()
    ) {
      response.writeHead(404, { 'Access-Control-Allow-Origin': '*' });
      response.end('not found');
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Length': String(statSync(file).size),
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    createReadStream(file).pipe(response);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`,
    requests,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}
