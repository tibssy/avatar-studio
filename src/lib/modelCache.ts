/**
 * Fetch model/voice assets with download progress and browser Cache API
 * persistence. Cache Storage is optional (it may be unavailable or quota
 * limited); failures fall back to a normal network fetch.
 */

export const MODEL_CACHE_NAME = 'avatar-studio-models-v1';

export class ModelFetchError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ModelFetchError';
    this.status = status;
  }
}

export interface FetchModelBytesOptions {
  /** Expected size used when the server does not send Content-Length. */
  fallbackBytes?: number;
  /** Cache Storage bucket name. */
  cacheName?: string;
  /** Set false to bypass Cache Storage (e.g. mutable manifests). */
  cache?: boolean;
  onProgress?: (loaded: number, total: number) => void;
}

async function readStream(
  res: Response,
  fallbackBytes: number,
  onProgress?: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const total = Number(res.headers.get('content-length')) || fallbackBytes || 0;
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    onProgress?.(bytes.byteLength, total || bytes.byteLength);
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let lastAt = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    const now = performance.now();
    if (now - lastAt > 80) {
      lastAt = now;
      onProgress?.(received, total || received);
    }
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  onProgress?.(received, total || received);
  return out;
}

async function openModelCache(cacheName: string): Promise<Cache | null> {
  try {
    if (typeof caches === 'undefined') return null;
    return await caches.open(cacheName);
  } catch {
    return null;
  }
}

export async function fetchModelBytes(
  url: string,
  options: FetchModelBytesOptions = {},
): Promise<Uint8Array> {
  const {
    fallbackBytes = 0,
    cacheName = MODEL_CACHE_NAME,
    cache = true,
    onProgress,
  } = options;
  const cacheStore = cache ? await openModelCache(cacheName) : null;
  if (cacheStore) {
    try {
      const hit = await cacheStore.match(url);
      if (hit) {
        const bytes = new Uint8Array(await hit.arrayBuffer());
        const total = Number(hit.headers.get('content-length')) || bytes.byteLength || fallbackBytes;
        onProgress?.(bytes.byteLength, total || bytes.byteLength);
        return bytes;
      }
    } catch {
      // Corrupt/inaccessible cache entry: fall through to the network.
    }
  }

  let res: Response;
  try {
    res = await fetch(url);
  } catch (error) {
    throw new ModelFetchError(
      `Failed to fetch ${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!res.ok) {
    throw new ModelFetchError(`Failed to fetch ${url}: HTTP ${res.status}`, res.status);
  }
  const bytes = await readStream(res, fallbackBytes, onProgress);
  if (cacheStore) {
    try {
      const headers = new Headers();
      const contentType = res.headers.get('content-type');
      if (contentType) headers.set('content-type', contentType);
      headers.set('content-length', String(bytes.byteLength));
      await cacheStore.put(new Request(url), new Response(bytes as BodyInit, { status: 200, headers }));
    } catch {
      // Cache Storage is best-effort (e.g. quota exceeded or private mode).
    }
  }
  return bytes;
}

export function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
