/// <reference lib="webworker" />
/**
 * On-device streaming speech recognition worker (TinyASR WASM + Silero VAD +
 * tinylid spoken-language detection).
 *
 * TinyASR requires Silero VAD bytes in tinyasr_load(); loading fails without
 * them, so the worker always downloads and validates Silero VAD before the
 * recognizer is ready. Audio is 16 kHz mono Float32 PCM.
 *
 * Multiple language models can be loaded lazily; tinylid runs on already
 * recorded audio and the client replays the recording into a fresh session
 * when the detected language/model changes.
 */
import type { TinyAsrEvent, TinyAsrProgressMessage, TinyAsrTopLanguage } from './protocol';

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
  tinylid_alloc(size: number): number;
  tinylid_dealloc(ptr: number, size: number): void;
  tinylid_load(model: number, len: number): number;
  tinylid_num_languages(model: number): number;
  tinylid_language(model: number, index: number): number;
  tinylid_predict(
    model: number,
    audio: number,
    samples: number,
    sampleRate: number,
    exact: number,
    probs: number,
  ): number;
}

let x: TinyAsrExports | null = null;
let memory: WebAssembly.Memory | null = null;
let modelBase = '';
const models = new Map<string, number>();
let session = 0;
let lid = 0;
let lidLangs: string[] = [];
let vadBytes: Uint8Array | null = null;
let paraBytes: Uint8Array | null = null;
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

async function readResponse(response: Response, phase: TinyAsrProgressMessage['phase']): Promise<Uint8Array> {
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

async function fetchResponse(url: string, phase: TinyAsrProgressMessage['phase']): Promise<Response> {
  try {
    return await fetch(url);
  } catch (error) {
    throw new Error(`${phase} download failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Fetches `<name>.gz`, falling back to `<name>` when the plain file exists. */
async function fetchAsset(name: string, phase: TinyAsrProgressMessage['phase']): Promise<Uint8Array> {
  const gz = await fetchResponse(new URL(`${name}.gz`, modelBase).href, phase);
  if (gz.ok) return readResponse(gz, phase);
  const plain = await fetchResponse(new URL(name, modelBase).href, phase);
  if (!plain.ok) throw new Error(`${phase} download failed: HTTP ${plain.status}`);
  return readResponse(plain, phase);
}

async function loadWasm(wasmBase: string): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(new URL('tinyasr-relaxed.wasm', wasmBase));
  } catch (error) {
    throw new Error(`wasm download failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (response.ok) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (WebAssembly.validate(bytes)) return bytes;
  }
  let plain: Response;
  try {
    plain = await fetch(new URL('tinyasr.wasm', wasmBase));
  } catch (error) {
    throw new Error(`wasm download failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!plain.ok) throw new Error(`TinyASR WASM download failed: HTTP ${plain.status}`);
  const bytes = new Uint8Array(await plain.arrayBuffer());
  if (!WebAssembly.validate(bytes)) throw new Error('TinyASR WASM is not supported by this browser.');
  return bytes;
}

function loadModel(file: string, asrBytes: Uint8Array): number {
  if (!x || !vadBytes) throw new Error('Speech runtime is not initialized.');
  const existing = models.get(file);
  if (existing) return existing;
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
  if (!loaded) throw new Error(errText || 'TinyASR could not load (Silero VAD is required).');
  if (paraBytes) {
    const para = putBytes(paraBytes);
    const paraErr = x.tinyasr_alloc(256);
    mem()[paraErr] = 0;
    const ok = x.tinyasr_set_para(loaded, para[0], para[1], paraErr, 256);
    if (!ok) console.warn('[tinyasr] tinypar was rejected:', readString(paraErr));
    dealloc(para[0], para[1]);
    dealloc(paraErr, 256);
  }
  models.set(file, loaded);
  return loaded;
}

async function ensureModel(file: string): Promise<number> {
  const existing = models.get(file);
  if (existing) return existing;
  const bytes = await fetchAsset(file, 'model');
  return loadModel(file, bytes);
}

async function init(wasmBase: string, nextModelBase: string, initialModel: string): Promise<void> {
  if (x && lid && models.size > 0) {
    post({ type: 'ready', languages: lidLangs });
    return;
  }
  modelBase = nextModelBase;
  progress('wasm');
  const wasmBytes = await loadWasm(wasmBase);
  const module = await WebAssembly.compile(wasmBytes);
  const instance = await WebAssembly.instantiate(module, {
    env: { now: () => performance.now() / 1000 },
  });
  x = instance.exports as unknown as TinyAsrExports;
  memory = x.memory;

  progress('vad');
  vadBytes = await fetchAsset('silero_vad.onnx', 'vad');
  if (!vadBytes.length) throw new Error('Silero VAD asset is empty.');

  progress('lid');
  const lidBytes = await fetchAsset('tinylid.bin', 'lid');
  if (!lidBytes.length) throw new Error('TinyASR language detector asset is empty.');
  const lidPtr = putBytes(lidBytes);
  lid = x.tinylid_load(lidPtr[0], lidPtr[1]);
  dealloc(lidPtr[0], lidPtr[1]);
  if (!lid) throw new Error('TinyASR could not load the language detector (tinylid.bin).');
  const languageCount = x.tinylid_num_languages(lid);
  lidLangs = [];
  for (let i = 0; i < languageCount; i += 1) {
    lidLangs.push(readString(x.tinylid_language(lid, i)));
  }

  try {
    progress('para');
    const bytes = await fetchAsset('tinypar.tpar', 'para');
    paraBytes = bytes.length ? bytes : null;
  } catch (error) {
    paraBytes = null;
    console.warn('[tinyasr] tinypar punctuation model unavailable.', error);
  }

  progress('model');
  const modelBytes = await fetchAsset(initialModel, 'model');
  loadModel(initialModel, modelBytes);
  progress('loading');
  post({ type: 'ready', languages: lidLangs });
}

function createSession(model: number, lang: string): number {
  if (!x) throw new Error('Speech runtime is not initialized.');
  const language = cstr(lang);
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const created = x.tinyasr_session_new(model, language[0], x.tinyasr_clock(), 1, 0, err, 512);
  const errText = readString(err);
  dealloc(language[0], language[1]);
  dealloc(err, 512);
  if (!created) throw new Error(errText || `TinyASR could not start language "${lang}".`);
  return created;
}

function freeSession(): void {
  if (!x || !session) {
    session = 0;
    return;
  }
  try {
    x.tinyasr_session_free(session);
  } catch {
    // Ignore stale session cleanup errors.
  }
  session = 0;
}

async function startSession(modelFile: string, lang: string): Promise<void> {
  const model = await ensureModel(modelFile);
  const created = createSession(model, lang);
  freeSession();
  session = created;
  post({ type: 'started', language: lang, model: modelFile });
}

function parseEvents(raw: string): TinyAsrEvent[] {
  if (!raw || raw === '[]') return [];
  try {
    const events = JSON.parse(raw) as TinyAsrEvent[];
    return Array.isArray(events) ? events : [];
  } catch {
    return [];
  }
}

function pushSamples(sessionPtr: number, samples: Float32Array): TinyAsrEvent[] {
  if (!x) throw new Error('Speech runtime is not initialized.');
  const ptr = x.tinyasr_alloc(samples.length * 4);
  if (!ptr) throw new Error('TinyASR ran out of WASM memory.');
  new Float32Array(memory!.buffer, ptr, samples.length).set(samples);
  try {
    return parseEvents(readString(x.tinyasr_session_push(sessionPtr, ptr, samples.length)));
  } finally {
    dealloc(ptr, samples.length * 4);
  }
}

function pushAudio(samples: Float32Array): void {
  if (!x || !session) return;
  const events = pushSamples(session, samples);
  if (events.length > 0) post({ type: 'events', events });
}

function stopSession(): void {
  if (!x || !session) {
    post({ type: 'stopped' });
    return;
  }
  try {
    const events = parseEvents(readString(x.tinyasr_session_finish(session)));
    if (events.length > 0) post({ type: 'events', events });
  } finally {
    freeSession();
    post({ type: 'stopped' });
  }
}

async function replaySession(
  modelFile: string,
  lang: string,
  chunks: Float32Array[],
  finish: boolean,
): Promise<void> {
  const model = await ensureModel(modelFile);
  const nextSession = createSession(model, lang);
  const events: TinyAsrEvent[] = [];
  try {
    for (const chunk of chunks) {
      if (chunk instanceof Float32Array && chunk.length) {
        events.push(...pushSamples(nextSession, chunk));
      }
    }
  } catch (error) {
    try {
      x?.tinyasr_session_free(nextSession);
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
  freeSession();
  session = nextSession;
  post({ type: 'events', reset: true, language: lang, model: modelFile, events });
  if (finish) stopSession();
}

function predict(id: number, samples: Float32Array): void {
  if (!x || !lid || !lidLangs.length) {
    post({ type: 'probs', id, top: null });
    return;
  }
  try {
    const count = lidLangs.length;
    const audio = x.tinylid_alloc(samples.length * 4);
    const out = x.tinylid_alloc(count * 4);
    if (!audio || !out) {
      if (audio) x.tinylid_dealloc(audio, samples.length * 4);
      if (out) x.tinylid_dealloc(out, count * 4);
      post({ type: 'probs', id, top: null });
      return;
    }
    new Float32Array(memory!.buffer, audio, samples.length).set(samples);
    let top: TinyAsrTopLanguage[] | null = null;
    try {
      const rc = x.tinylid_predict(lid, audio, samples.length, 16000, 0, out);
      if (rc === 0) {
        const probs = new Float32Array(memory!.buffer, out, count);
        top = Array.from(probs, (p, index) => ({ lang: lidLangs[index] ?? String(index), p }))
          .sort((a, b) => b.p - a.p)
          .slice(0, 5);
      }
    } finally {
      x.tinylid_dealloc(audio, samples.length * 4);
      x.tinylid_dealloc(out, count * 4);
    }
    post({ type: 'probs', id, top });
  } catch (error) {
    console.warn('[tinyasr] language detection failed.', error);
    post({ type: 'probs', id, top: null });
  }
}

async function handleMessage(message: Record<string, unknown>): Promise<void> {
  const type = String(message.type ?? '');
  if (type === 'init') {
    await init(
      String(message.wasmBase ?? ''),
      String(message.modelBase ?? ''),
      String(message.model ?? 'en-ru-uk.tzf'),
    );
  } else if (type === 'start') {
    await startSession(String(message.model ?? 'en-ru-uk.tzf'), String(message.lang ?? 'en'));
  } else if (type === 'audio') {
    if (message.samples instanceof Float32Array) pushAudio(message.samples);
  } else if (type === 'stop') {
    stopSession();
  } else if (type === 'replay') {
    const chunks = Array.isArray(message.chunks) ? (message.chunks as Float32Array[]) : [];
    await replaySession(
      String(message.model ?? 'en-ru-uk.tzf'),
      String(message.lang ?? 'en'),
      chunks,
      Boolean(message.finish),
    );
  } else if (type === 'predict') {
    const id = Number(message.id ?? 0);
    if (message.samples instanceof Float32Array) predict(id, message.samples);
    else post({ type: 'probs', id, top: null });
  }
}

let queue: Promise<void> = Promise.resolve();

scope.onmessage = ((event: MessageEvent) => {
  const message = event.data as Record<string, unknown>;
  queue = queue.then(async () => {
    try {
      await handleMessage(message);
    } catch (error) {
      post({
        type: 'error',
        context: String(message.type ?? ''),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}) as DedicatedWorkerGlobalScope['onmessage'];
