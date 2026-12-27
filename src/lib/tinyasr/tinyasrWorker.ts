/// <reference lib="webworker" />
/**
 * On-device streaming speech recognition worker (TinyASR WASM + Silero VAD).
 *
 * TinyASR requires Silero VAD bytes in tinyasr_load(); loading fails without
 * them, so the worker always downloads and validates Silero VAD before the
 * recognizer is ready. Audio is 16 kHz mono Float32 PCM.
 */
import type { TinyAsrEvent, TinyAsrProgressMessage } from './protocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

interface TinyAsrExports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(ptr: number, size: number): void;
  tinyasr_clock(): number;
  tinyasr_load(asr: number, asrLen: number, vad: number, vadLen: number, err: number, errLen: number): number;
  tinyasr_set_para(model: number, para: number, paraLen: number, err: number, errLen: number): number;
  tinyasr_session_new(
    model: number,
    lang: number,
    clock: number,
    beam: number,
    lowCpu: number,
    err: number,
    errLen: number,
  ): number;
  tinyasr_session_push(session: number, pcm: number, samples: number): number;
  tinyasr_session_finish(session: number): number;
  tinyasr_session_free(session: number): void;
  tinyasr_free(model: number): void;
}

let x: TinyAsrExports | null = null;
let memory: WebAssembly.Memory | null = null;
let models = 0;
let session = 0;
const decoder = new TextDecoder();

function mem(): Uint8Array {
  if (!memory) throw new Error('TinyASR runtime is not initialized.');
  return new Uint8Array(memory.buffer);
}

function post(message: unknown): void {
  scope.postMessage(message);
}

function progress(phase: TinyAsrProgressMessage['phase'], loaded?: number, total?: number): void {
  post({ type: 'progress', phase, loaded, total } satisfies TinyAsrProgressMessage);
}

function readString(ptr: number): string {
  if (!ptr) return '';
  const view = mem();
  let end = ptr;
  while (end < view.length && view[end] !== 0) end += 1;
  return decoder.decode(view.slice(ptr, end));
}

function putBytes(bytes: Uint8Array): [number, number] {
  if (!x) throw new Error('TinyASR runtime is not initialized.');
  const ptr = x.tinyasr_alloc(bytes.length);
  if (!ptr) throw new Error('TinyASR could not allocate WASM memory.');
  mem().set(bytes, ptr);
  return [ptr, bytes.length];
}

function cstr(text: string): [number, number] {
  return putBytes(new TextEncoder().encode(`${text}\0`));
}

function dealloc(ptr: number, length: number): void {
  x?.tinyasr_dealloc(ptr, length);
}

async function fetchGzip(
  url: string,
  phase: TinyAsrProgressMessage['phase'],
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw new Error(`${phase} download failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`${phase} download failed: HTTP ${response.status}`);
  const total = Number(response.headers.get('content-length') || 0);
  if (!response.body) {
    const raw = new Uint8Array(await response.arrayBuffer());
    progress(phase, raw.length, total || raw.length);
    return decompress(raw);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let lastProgress = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    const now = performance.now();
    if (now - lastProgress > 100) {
      lastProgress = now;
      progress(phase, received, total || undefined);
    }
  }
  progress(phase, received, total || received);
  const raw = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.length;
  }
  return decompress(raw);
}

async function decompress(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('This browser cannot decompress the TinyASR gzip assets (DecompressionStream unavailable).');
  }
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function loadWasm(wasmBase: string): Promise<Uint8Array> {
  const relaxed = await fetch(new URL('tinyasr-relaxed.wasm', wasmBase));
  if (relaxed.ok) {
    const bytes = new Uint8Array(await relaxed.arrayBuffer());
    if (WebAssembly.validate(bytes)) return bytes;
  }
  const plain = await fetch(new URL('tinyasr.wasm', wasmBase));
  if (!plain.ok) throw new Error(`TinyASR WASM download failed: HTTP ${plain.status}`);
  const bytes = new Uint8Array(await plain.arrayBuffer());
  if (!WebAssembly.validate(bytes)) throw new Error('TinyASR WASM is not supported by this browser.');
  return bytes;
}

async function init(wasmBase: string, modelBase: string): Promise<void> {
  if (x && models) {
    post({ type: 'ready', vad: true, language: 'en' });
    return;
  }
  progress('wasm');
  const wasmBytes = await loadWasm(wasmBase);
  const module = await WebAssembly.compile(wasmBytes);
  const instance = await WebAssembly.instantiate(module, {
    env: { now: () => performance.now() / 1000 },
  });
  x = instance.exports as unknown as TinyAsrExports;
  memory = x.memory;

  progress('vad');
  const vadBytes = await fetchGzip(new URL('silero_vad.onnx.gz', modelBase).href, 'vad');
  if (!vadBytes.length) throw new Error('Silero VAD asset is empty.');
  progress('model');
  const asrBytes = await fetchGzip(new URL('en-ru-uk.tzf.gz', modelBase).href, 'model');
  let paraBytes: Uint8Array | null = null;
  try {
    progress('para');
    paraBytes = await fetchGzip(new URL('tinypar.tpar.gz', modelBase).href, 'para');
  } catch (error) {
    console.warn('[tinyasr] tinypar punctuation model unavailable.', error);
  }

  progress('loading');
  const asr = putBytes(asrBytes);
  const vad = putBytes(vadBytes);
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const loaded = x.tinyasr_load(asr[0], asr[1], vad[0], vad[1], err, 512);
  const errText = readString(err);
  dealloc(asr[0], asr[1]);
  dealloc(vad[0], vad[1]);
  dealloc(err, 512);
  if (!loaded) {
    throw new Error(errText || 'TinyASR could not load (Silero VAD is required).');
  }
  if (paraBytes) {
    const para = putBytes(paraBytes);
    const paraErr = x.tinyasr_alloc(256);
    mem()[paraErr] = 0;
    const ok = x.tinyasr_set_para(loaded, para[0], para[1], paraErr, 256);
    if (!ok) console.warn('[tinyasr] tinypar was rejected:', readString(paraErr));
    dealloc(para[0], para[1]);
    dealloc(paraErr, 256);
  }
  models = loaded;
  post({ type: 'ready', vad: true, language: 'en' });
}

function startSession(lang: string): void {
  if (!x || !models) throw new Error('Speech model is not loaded.');
  if (session) {
    try {
      x.tinyasr_session_free(session);
    } catch {
      // Ignore stale session cleanup errors.
    }
    session = 0;
  }
  const language = cstr(lang);
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const created = x.tinyasr_session_new(models, language[0], x.tinyasr_clock(), 1, 0, err, 512);
  const errText = readString(err);
  dealloc(language[0], language[1]);
  dealloc(err, 512);
  if (!created) throw new Error(errText || `TinyASR could not start language "${lang}".`);
  session = created;
  post({ type: 'started', language: lang });
}

function pushAudio(samples: Float32Array): void {
  if (!x || !session) return;
  const ptr = x.tinyasr_alloc(samples.length * 4);
  if (!ptr) throw new Error('TinyASR ran out of WASM memory.');
  new Float32Array(memory!.buffer, ptr, samples.length).set(samples);
  try {
    const result = x.tinyasr_session_push(session, ptr, samples.length);
    const raw = readString(result);
    if (raw && raw !== '[]') {
      const events = JSON.parse(raw) as TinyAsrEvent[];
      if (Array.isArray(events) && events.length > 0) post({ type: 'events', events });
    }
  } finally {
    dealloc(ptr, samples.length * 4);
  }
}

function stopSession(): void {
  if (!x || !session) {
    post({ type: 'stopped' });
    return;
  }
  try {
    const result = x.tinyasr_session_finish(session);
    const raw = readString(result);
    if (raw && raw !== '[]') {
      const events = JSON.parse(raw) as TinyAsrEvent[];
      if (Array.isArray(events) && events.length > 0) post({ type: 'events', events });
    }
  } finally {
    try {
      x.tinyasr_session_free(session);
    } catch {
      // Ignore session cleanup errors.
    }
    session = 0;
    post({ type: 'stopped' });
  }
}

scope.onmessage = ((event: MessageEvent) => {
  const message = event.data as {
    type: string;
    wasmBase?: string;
    modelBase?: string;
    lang?: string;
    samples?: Float32Array;
  };
  void (async () => {
    try {
      if (message.type === 'init') {
        await init(String(message.wasmBase ?? ''), String(message.modelBase ?? ''));
      } else if (message.type === 'start') {
        startSession(String(message.lang ?? 'en'));
      } else if (message.type === 'audio') {
        if (message.samples instanceof Float32Array) pushAudio(message.samples);
      } else if (message.type === 'stop') {
        stopSession();
      }
    } catch (error) {
      post({
        type: 'error',
        context: message.type,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  })();
}) as DedicatedWorkerGlobalScope['onmessage'];
