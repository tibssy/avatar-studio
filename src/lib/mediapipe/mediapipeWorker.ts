/// <reference lib="webworker" />
/**
 * MediaPipe Tasks Audio TTS worker.
 *
 * Runs the MediaPipe WASM model and streaming synthesis off the main thread so
 * lip-sync rendering and controls stay at 60 fps while PocketTTS/Phonon/Kokoro
 * generate audio. Streamed PCM chunks are transferred back to the player.
 */
const scope = self as unknown as DedicatedWorkerGlobalScope;

type MediaPipeModel = 'kokoro' | 'phonon' | 'pocket';
type MediaPipeDelegate = 'auto' | 'gpu' | 'cpu';
type Backend = 'gpu' | 'cpu';

interface ModelSpec {
  file: string;
  bytes: number;
  label: string;
}

const MODELS: Record<MediaPipeModel, ModelSpec> = {
  kokoro: { file: 'kokoro_int8_gpu_fp16.litertlm', bytes: 294_750_530, label: 'Kokoro-82M' },
  phonon: { file: 'phonon_int8.litertlm', bytes: 87_205_888, label: 'Phonon-31M' },
  pocket: { file: 'pocket_tts_en_int8.litertlm', bytes: 162_766_856, label: 'PocketTTS-100M' },
};

const MODEL_BASE = (
  (import.meta.env.VITE_MEDIAPIPE_MODEL_BASE as string | undefined) ?? '/__local-models/mediapipe-tts/'
).replace(/\/?$/, '/');
const appBase = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
const WASM_BASE = (
  (import.meta.env.VITE_MEDIAPIPE_WASM_BASE as string | undefined) ??
  new URL(`${appBase}mediapipe/audio/`, scope.location.href).href
).replace(/\/?$/, '/');

interface LoadMessage {
  type: 'load';
  model: MediaPipeModel;
  delegate?: MediaPipeDelegate;
}

interface GenerateMessage {
  type: 'generate';
  id: number;
  text: string;
  voice?: string;
}

interface CancelMessage {
  type: 'cancel';
  id?: number;
}

type WorkerRequest = LoadMessage | GenerateMessage | CancelMessage;

interface MediaPipeTtsChunk {
  samples: Float32Array;
  sampleRateHz?: number;
  chunkIndex?: number;
  isFinal?: boolean;
  wordTimestamps?: unknown[];
}

interface MediaPipeTtsStreamLike extends AsyncIterable<MediaPipeTtsChunk> {
  cancel?: () => void;
  close?: () => void;
}

interface MediaPipeTtsLike {
  synthesizeStream(
    text: string,
    options?: { voiceId?: string; locale?: string },
    finishInput?: boolean,
  ): Promise<MediaPipeTtsStreamLike>;
  listVoices?: () => Promise<Array<Record<string, unknown>>>;
  cancel?: () => void;
  close(): void;
}

type TasksAudioModule = typeof import('@mediapipe/tasks-audio');

/**
 * MediaPipe's Tasks Audio loader expects either a document (to inject a script
 * tag) or `importScripts` (classic worker). Vite runs workers as modules here,
 * so provide a minimal script loader backed by fetch + Function; it executes
 * the same emscripten loader and exposes ModuleFactory on the worker global.
 */
async function loadClassicScript(url: string): Promise<void> {
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!response.ok) throw new Error(`MediaPipe loader fetch failed: HTTP ${response.status}`);
  const source = await response.text();
  // Execute the UMD/emscripten loader in an isolated function scope and
  // publish its ModuleFactory on the worker global.
  const loader = new Function(
    `${source}\n;return typeof ModuleFactory !== "undefined" ? ModuleFactory : undefined;`,
  );
  const factory = loader();
  if (typeof factory !== 'function') {
    throw new Error('MediaPipe WASM loader did not define ModuleFactory.');
  }
  (globalThis as unknown as { ModuleFactory?: unknown }).ModuleFactory = factory;
}

function installScriptLoaderShim(): void {
  const global = globalThis as unknown as {
    document?: unknown;
    ModuleFactory?: unknown;
    import?: (url: string | URL) => Promise<void>;
  };
  if (global.document) return;
  // In Chromium module workers importScripts still exists but throws TypeError,
  // so MediaPipe falls back to `self.import(url)`. Provide a classic-script
  // loader there (and as a document stub for browsers without importScripts).
  global.import = async (url: string | URL) => {
    await loadClassicScript(String(url));
  };
  global.document = {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    createElement(tag: string) {
      const listeners: Record<string, Array<(event: unknown) => void>> = {};
      return {
        tagName: tag.toUpperCase(),
        src: '',
        crossOrigin: '',
        style: {},
        _listeners: listeners,
        addEventListener(type: string, callback: (event: unknown) => void) {
          (listeners[type] ??= []).push(callback);
        },
      };
    },
    body: {
      appendChild(element: {
        src?: string;
        crossOrigin?: string;
        _listeners?: Record<string, Array<(event: unknown) => void>>;
      }) {
        const listener = (type: 'load' | 'error', event: unknown) => {
          for (const callback of element._listeners?.[type] ?? []) callback(event);
        };
        void (async () => {
          try {
            const src = String(element.src ?? '');
            if (!src) throw new Error('MediaPipe script URL is empty.');
            await loadClassicScript(src);
            listener('load', { type: 'load', target: element });
          } catch (error) {
            listener('error', { type: 'error', error });
          }
        })();
        return element;
      },
    },
  };
}

function send(message: unknown, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

function hasHardwareWebGpu(): Promise<boolean> {
  try {
    const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
    if (!gpu) return Promise.resolve(false);
    return gpu.requestAdapter().then((adapter) => {
      if (!adapter) return false;
      const info = adapter.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
      return !info?.isFallbackAdapter;
    });
  } catch {
    return Promise.resolve(false);
  }
}

interface ModelPartsManifest {
  bytes?: number;
  parts?: string[];
}

async function readStreamBytes(
  res: Response,
  total: number,
  progress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  if (!res.body) {
    const buffer = await res.arrayBuffer();
    progress(buffer.byteLength, total);
    return new Uint8Array(buffer);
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
      progress(received, total);
    }
  }
  progress(received, total);
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function fetchChunkedModel(
  path: string,
  fallbackBytes: number,
  progress: (loaded: number, total: number) => void,
): Promise<Uint8Array | null> {
  const manifestUrl = new URL(`${MODEL_BASE}${path}.parts.json?v=1`, scope.location.href).href;
  const manifestRes = await fetch(manifestUrl);
  if (!manifestRes.ok) return null;
  const manifest = (await manifestRes.json()) as ModelPartsManifest;
  const parts = Array.isArray(manifest.parts) ? manifest.parts : [];
  if (parts.length === 0) throw new Error(`Empty model parts manifest: ${path}`);
  const total = Number(manifest.bytes) || fallbackBytes;
  progress(0, total);
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (const part of parts) {
    const partRes = await fetch(new URL(MODEL_BASE + part, scope.location.href).href);
    if (!partRes.ok) throw new Error(`Failed to fetch ${part}: HTTP ${partRes.status}`);
    const bytes = new Uint8Array(await partRes.arrayBuffer());
    chunks.push(bytes);
    received += bytes.length;
    progress(received, total);
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function fetchModelBytes(
  model: MediaPipeModel,
  progress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const spec = MODELS[model];
  const url = new URL(MODEL_BASE + spec.file, scope.location.href).href;
  const res = await fetch(url);
  if (!res.ok) {
    // Production hosts large model files as <50 MB parts in public storage.
    try {
      const chunked = await fetchChunkedModel(spec.file, spec.bytes, progress);
      if (chunked) return chunked;
    } catch (error) {
      throw new Error(
        `Failed to fetch MediaPipe ${spec.file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw new Error(`Failed to fetch MediaPipe ${spec.file}: HTTP ${res.status}`);
  }
  const total = Number(res.headers.get('content-length') || spec.bytes);
  return readStreamBytes(res, total, progress);
}

let pkg: TasksAudioModule | null = null;
let tts: MediaPipeTtsLike | null = null;
let backend: Backend = 'cpu';
let loadedModel: MediaPipeModel | null = null;
let loadedDelegate: MediaPipeDelegate | null = null;
let loading: Promise<void> | null = null;
let voiceIds: string[] = [];
let loadMetrics: Record<string, number> = {};
let activeToken = 0;
let activeStream: MediaPipeTtsStreamLike | null = null;

async function load(message: LoadMessage): Promise<void> {
  if (tts && loadedModel === message.model && loadedDelegate === (message.delegate ?? 'auto')) {
    send({ type: 'ready', backend, model: loadedModel, voiceIds, loadMs: loadMetrics });
    return;
  }
  if (loading) await loading;
  const requested = message.delegate ?? 'auto';
  if (tts && loadedModel === message.model && loadedDelegate === requested) {
    send({ type: 'ready', backend, model: loadedModel, voiceIds, loadMs: loadMetrics });
    return;
  }
  loading = (async () => {
    const startedAt = performance.now();
    const metrics: Record<string, number> = {};
    const spec = MODELS[message.model];
    send({ type: 'status', phase: 'loading', text: 'loading MediaPipe runtime…' });
    installScriptLoaderShim();
    const importStart = performance.now();
    pkg = await import('@mediapipe/tasks-audio');
    metrics.moduleImportMs = Math.round(performance.now() - importStart);
    const filesetStart = performance.now();
    const wasmFileset = await pkg.FilesetResolver.forAudioTasks(
      new URL(WASM_BASE, scope.location.href).href,
    );
    metrics.filesetMs = Math.round(performance.now() - filesetStart);

    send({ type: 'progress', phase: 'download', loaded: 0, total: spec.bytes });
    const downloadStart = performance.now();
    let lastProgressAt = 0;
    const bytes = await fetchModelBytes(message.model, (loaded, total) => {
      const now = performance.now();
      if (now - lastProgressAt < 80 && loaded < total) return;
      lastProgressAt = now;
      send({ type: 'progress', phase: 'download', loaded, total });
    });
    metrics.downloadMs = Math.round(performance.now() - downloadStart);
    send({ type: 'status', phase: 'loading', text: `initializing MediaPipe ${spec.label}…` });

    const tryCreate = async (wanted: Backend): Promise<MediaPipeTtsLike> => {
      const delegateName: 'GPU' | 'CPU' = wanted === 'gpu' ? 'GPU' : 'CPU';
      return (await pkg!.TextToSpeech.createFromOptions(wasmFileset, {
        baseOptions: { modelAssetBuffer: bytes, delegate: delegateName },
      })) as unknown as MediaPipeTtsLike;
    };

    let chosen: Backend;
    const supportsGpu = message.model === 'kokoro';
    if (requested === 'cpu') chosen = 'cpu';
    else if (requested === 'gpu') chosen = 'gpu';
    else chosen = supportsGpu && (await hasHardwareWebGpu()) ? 'gpu' : 'cpu';
    const initStart = performance.now();
    try {
      tts = await tryCreate(chosen);
    } catch (error) {
      if (chosen !== 'gpu' || requested === 'gpu') throw error;
      console.warn('[mediapipe-worker] GPU TextToSpeech init failed; retrying on CPU.', error);
      chosen = 'cpu';
      tts = await tryCreate('cpu');
    }
    metrics.engineInitMs = Math.round(performance.now() - initStart);
    metrics.totalLoadMs = Math.round(performance.now() - startedAt);
    backend = chosen;
    loadedModel = message.model;
    loadedDelegate = requested;
    loadMetrics = metrics;
    try {
      const voices = (await tts.listVoices?.()) ?? [];
      voiceIds = voices.map((voice) => String(voice.voiceId ?? voice.id ?? voice.name ?? ''));
    } catch {
      voiceIds = [];
    }
    send({ type: 'ready', backend, model: loadedModel, voiceIds, loadMs: metrics });
  })();
  try {
    await loading;
    loading = null;
  } catch (error) {
    loading = null;
    tts = null;
    loadedModel = null;
    loadedDelegate = null;
    throw error;
  }
}

async function generate(message: GenerateMessage): Promise<void> {
  const token = ++activeToken;
  try {
    activeStream?.cancel?.();
    tts?.cancel?.();
  } catch {
    // Ignore cancellation failures of an old stream.
  }
  if (!tts) throw new Error('MediaPipe TextToSpeech is not ready.');
  const synthStart = performance.now();
  const stream = await tts.synthesizeStream(
    message.text,
    message.voice ? { voiceId: message.voice } : undefined,
    true,
  );
  if (token !== activeToken) {
    try {
      stream.cancel?.();
    } catch {
      // Already cancelled.
    }
    return;
  }
  activeStream = stream;
  let chunks = 0;
  let firstChunkMs: number | undefined;
  let wordTimestampCount = 0;
  let audioSeconds = 0;
  for await (const chunk of stream) {
    if (token !== activeToken) {
      try {
        stream.cancel?.();
      } catch {
        // Already cancelled.
      }
      return;
    }
    const samples = chunk?.samples;
    if (!samples || samples.length === 0) continue;
    if (chunks === 0) firstChunkMs = Math.round(performance.now() - synthStart);
    const wordTimestamps = Array.isArray(chunk.wordTimestamps) ? chunk.wordTimestamps.length : 0;
    wordTimestampCount += wordTimestamps;
    chunks += 1;
    const sampleRateHz = chunk.sampleRateHz || 24000;
    audioSeconds += samples.length / sampleRateHz;
    const audio = samples.slice();
    send(
      {
        type: 'chunk',
        id: message.id,
        audio,
        sampleRateHz,
        chunkIndex: chunk.chunkIndex ?? chunks - 1,
        isFinal: Boolean(chunk.isFinal),
        wordTimestampCount: wordTimestamps,
        receivedAtMs: Math.round(performance.now() - synthStart),
      },
      [audio.buffer],
    );
  }
  if (token !== activeToken) return;
  activeStream = null;
  send({
    type: 'done',
    id: message.id,
    metrics: {
      synthTotalMs: Math.round(performance.now() - synthStart),
      firstChunkMs,
      chunks,
      wordTimestampCount,
      audioSeconds,
      backend,
      model: loadedModel ?? 'kokoro',
      loadMetrics,
    },
  });
}

scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;
  if (message.type === 'cancel') {
    activeToken += 1;
    try {
      activeStream?.cancel?.();
    } catch {
      // Already cancelled.
    }
    activeStream = null;
    try {
      tts?.cancel?.();
    } catch {
      // Ignore.
    }
    return;
  }
  if (message.type === 'load') {
    void load(message).catch((error: unknown) => {
      send({
        type: 'error',
        requestType: 'load',
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return;
  }
  if (message.type === 'generate') {
    void generate(message).catch((error: unknown) => {
      send({
        type: 'error',
        requestType: 'generate',
        id: message.id,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }
};
