/// <reference lib="webworker" />
/**
 * PocketTTS-100M browser worker running the lightweight 4-bit ONNX export
 * from danyalmalik/Pocket-TTS-ONNX-WebGPU on ONNX Runtime Web WebGPU.
 *
 * Generation follows the model card:
 *  - prefill the FlowLM KV cache once with the alba voice embedding,
 *  - per sentence chunk prefill with text embeddings,
 *  - emit one 80 ms frame at a time (FlowLM -> Mimi decoder -> PCM),
 *    streaming each frame back as soon as it is decoded.
 */
import * as ort from 'onnxruntime-web/webgpu';
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import ortMjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { PocketTokenizer, preparePocketChunks, type PocketTokenizerData } from './tokenizer';
import { parseSafetensorsHeader } from './safetensors';
import { pocketVoiceUrl, pocketWebGpuModelBase, resolvePocketBase } from './modelConfig';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const MODEL_BASE = resolvePocketBase(pocketWebGpuModelBase(), scope.location.href);

const SERVER_FILES = [
  { key: 'config', path: 'pocket_tts.json', bytes: 2_362 },
  { key: 'tokenizer', path: 'tokenizer.json', bytes: 245_020 },
  { key: 'voice', path: 'voice_alba.bin', bytes: 520_192 },
  { key: 'bos', path: 'bos_emb.bin', bytes: 4_096 },
  { key: 'textEmbed', path: 'onnx/text_embed.onnx', bytes: 2_560_988 },
  { key: 'flow', path: 'onnx/flow_lm.onnx', bytes: 53_124_354 },
  { key: 'mimi', path: 'onnx/mimi_decoder.onnx', bytes: 8_579_869 },
] as const;
type FileKey = (typeof SERVER_FILES)[number]['key'];

interface PocketConfig {
  sample_rate: number;
  frame_rate: number;
  samples_per_frame: number;
  eos_threshold: number;
  min_frames_before_eos: number;
  temperature: number;
  max_tokens_per_chunk: number;
  fade_in_samples: number;
  ldim: number;
  d_model: number;
  num_layers: number;
  num_heads: number;
  head_dim: number;
  default_voice: string;
  flow_lm: { inputs: string[]; outputs: string[] };
  mimi_decoder: { state: Array<{ name: string; shape: number[] }> };
}

interface LoadMessage {
  type: 'load';
  backend?: 'auto' | 'webgpu' | 'wasm';
}

interface GenerateVoice {
  kind: 'alba' | 'builtin' | 'safetensors';
  name?: string;
  url?: string;
  label?: string;
}

interface GenerateMessage {
  type: 'generate';
  id: number;
  text: string;
  seed?: number;
  voice?: GenerateVoice;
}

type WorkerRequest = LoadMessage | GenerateMessage;

ort.env.wasm.wasmPaths = {
  wasm: new URL(ortWasmUrl, scope.location.href).href,
  mjs: new URL(ortMjsUrl, scope.location.href).href,
};
ort.env.logLevel = 'error';
ort.env.wasm.numThreads =
  (scope as unknown as { crossOriginIsolated?: boolean }).crossOriginIsolated === true
    ? Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4))
    : 1;

function send(message: unknown, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

let config: PocketConfig | null = null;
let tokenizer: PocketTokenizer | null = null;
let flowSession: ort.InferenceSession | null = null;
let textEmbedSession: ort.InferenceSession | null = null;
let mimiSession: ort.InferenceSession | null = null;
let voiceCaches: Record<string, ort.Tensor> | null = null;
let bosTensor: ort.Tensor | null = null;
let zeroNoise: ort.Tensor | null = null;
let loaded = false;
let loading: Promise<void> | null = null;
let backend: 'webgpu' | 'wasm' = 'wasm';
let loadMetrics: Record<string, number> = {};

async function readStreamBytes(
  res: Response,
  total: number,
  onProgress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    onProgress(bytes.byteLength, total);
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
      onProgress(received, total);
    }
  }
  onProgress(received, total);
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
  onProgress: (loaded: number, total: number) => void,
): Promise<Uint8Array | null> {
  const manifestUrl = new URL(`${MODEL_BASE}${path}.parts.json?v=1`, scope.location.href).href;
  const manifestRes = await fetch(manifestUrl);
  if (!manifestRes.ok) return null;
  const manifest = (await manifestRes.json()) as { bytes?: number; parts?: string[] };
  const parts = Array.isArray(manifest.parts) ? manifest.parts : [];
  if (parts.length === 0) throw new Error(`Empty model parts manifest: ${path}`);
  const total = Number(manifest.bytes) || fallbackBytes;
  onProgress(0, total);
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (const part of parts) {
    const partRes = await fetch(new URL(MODEL_BASE + part, scope.location.href).href);
    if (!partRes.ok) throw new Error(`Failed to fetch ${part}: HTTP ${partRes.status}`);
    const bytes = new Uint8Array(await partRes.arrayBuffer());
    chunks.push(bytes);
    received += bytes.length;
    onProgress(received, total);
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function fetchWithProgress(
  file: (typeof SERVER_FILES)[number],
  onProgress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const url = new URL(MODEL_BASE + file.path, scope.location.href).href;
  const res = await fetch(url);
  if (!res.ok) {
    try {
      const chunked = await fetchChunkedModel(file.path, file.bytes, onProgress);
      if (chunked) return chunked;
    } catch (error) {
      throw new Error(
        `Failed to fetch ${file.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    throw new Error(`Failed to fetch ${file.path}: HTTP ${res.status}`);
  }
  const total = Number(res.headers.get('content-length') || file.bytes);
  return readStreamBytes(res, total, onProgress);
}

async function hardwareWebGpuAvailable(): Promise<boolean> {
  try {
    const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
    if (!gpu) return false;
    const adapter = await gpu.requestAdapter();
    if (!adapter) return false;
    const info = adapter.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
    return !info?.isFallbackAdapter;
  } catch {
    return false;
  }
}

type OutputLocation = 'cpu' | 'gpu-buffer';

function sessionOptions(
  useWebGpu: boolean,
  outputLocation?: OutputLocation | Record<string, OutputLocation>,
): ort.InferenceSession.SessionOptions {
  return {
    executionProviders: useWebGpu ? ['webgpu'] : ['wasm'],
    graphOptimizationLevel: 'all',
    // Keeping recurrent KV/Mimi state on the GPU avoids downloading and
    // re-uploading every cache tensor for each 80 ms frame.
    ...(useWebGpu && outputLocation ? { preferredOutputLocation: outputLocation } : {}),
  };
}

function flowOutputLocations(cfg: PocketConfig): Record<string, OutputLocation> {
  const locations: Record<string, OutputLocation> = {
    latent: 'gpu-buffer',
    next_emb: 'gpu-buffer',
    eos_logit: 'cpu',
  };
  for (let i = 0; i < cfg.num_layers; i += 1) {
    locations[`present_key_${i}`] = 'gpu-buffer';
    locations[`present_value_${i}`] = 'gpu-buffer';
  }
  return locations;
}

function mimiOutputLocations(cfg: PocketConfig): Record<string, OutputLocation> {
  const locations: Record<string, OutputLocation> = { pcm: 'cpu' };
  for (const entry of cfg.mimi_decoder.state) {
    locations[`${entry.name}_out`] = 'gpu-buffer';
  }
  return locations;
}

function disposeOutputs(outputs: Record<string, ort.Tensor>, keep: Set<string>): void {
  for (const [name, tensor] of Object.entries(outputs)) {
    if (keep.has(name)) continue;
    try {
      tensor.dispose();
    } catch {
      // Already disposed.
    }
  }
}

function presentCaches(outputs: Record<string, ort.Tensor>, layers: number): Record<string, ort.Tensor> {
  const caches: Record<string, ort.Tensor> = {};
  for (let i = 0; i < layers; i += 1) {
    caches[`past_key_${i}`] = outputs[`present_key_${i}`];
    caches[`past_value_${i}`] = outputs[`present_value_${i}`];
  }
  return caches;
}

function disposeTensors(tensors: Record<string, ort.Tensor>): void {
  for (const tensor of Object.values(tensors)) {
    try {
      tensor.dispose();
    } catch {
      // Already disposed.
    }
  }
}

function createEmptyPast(cfg: PocketConfig): Record<string, ort.Tensor> {
  const past: Record<string, ort.Tensor> = {};
  for (let i = 0; i < cfg.num_layers; i += 1) {
    past[`past_key_${i}`] = new ort.Tensor('float32', new Float32Array(0), [1, cfg.num_heads, 0, cfg.head_dim]);
    past[`past_value_${i}`] = new ort.Tensor('float32', new Float32Array(0), [1, cfg.num_heads, 0, cfg.head_dim]);
  }
  return past;
}

function createMimiState(cfg: PocketConfig): Record<string, ort.Tensor> {
  const state: Record<string, ort.Tensor> = {};
  for (const entry of cfg.mimi_decoder.state) {
    const size = entry.shape.reduce((a, b) => a * b, 1);
    state[entry.name] = new ort.Tensor('float32', new Float32Array(size), entry.shape);
  }
  return state;
}

async function load(message: LoadMessage): Promise<void> {
  if (loaded) {
    send({ type: 'ready', backend, model: 'pocket-tts-webgpu', voice: 'alba', loadMs: loadMetrics });
    return;
  }
  if (loading) return loading;
  loading = (async () => {
    const startedAt = performance.now();
    const requested = message.backend ?? 'auto';
    let useWebGpu = requested !== 'wasm';
    if (useWebGpu && requested === 'auto' && !(await hardwareWebGpuAvailable())) useWebGpu = false;
    if (useWebGpu && requested === 'webgpu' && !(await hardwareWebGpuAvailable())) {
      console.warn('[pocket-webgpu] No hardware WebGPU adapter; using WASM.');
      useWebGpu = false;
    }
    // A failed WebGPU session creation is retried on WASM below.
    send({ type: 'status', phase: 'download', text: 'loading PocketTTS-100M WebGPU…' });
    const totalBytes = SERVER_FILES.reduce((sum, file) => sum + file.bytes, 0);
    let downloadedBytes = 0;
    let lastProgressAt = 0;
    const files = {} as Record<FileKey, Uint8Array>;
    for (const file of SERVER_FILES) {
      const bytes = await fetchWithProgress(file, (loadedInFile, totalInFile) => {
        const now = performance.now();
        const loaded = downloadedBytes + loadedInFile;
        const total = totalBytes - file.bytes + (totalInFile || file.bytes);
        if (now - lastProgressAt < 80 && loadedInFile < totalInFile) return;
        lastProgressAt = now;
        send({ type: 'progress', phase: 'download', loaded, total });
      });
      files[file.key] = bytes;
      downloadedBytes += file.bytes;
    }
    const downloadMs = Math.round(performance.now() - startedAt);
    send({ type: 'progress', phase: 'download', loaded: totalBytes, total: totalBytes });
    const cfg = JSON.parse(new TextDecoder().decode(files.config)) as PocketConfig;
    const tokenizerData = JSON.parse(new TextDecoder().decode(files.tokenizer)) as PocketTokenizerData;
    config = cfg;
    tokenizer = new PocketTokenizer(tokenizerData);

    send({ type: 'status', phase: 'loading', text: `initializing PocketTTS ${useWebGpu ? 'WebGPU' : 'WASM'} sessions…` });
    const initStart = performance.now();
    const openSessions = async (webgpu: boolean) => {
      const cfg = config as PocketConfig;
      const created: ort.InferenceSession[] = [];
      try {
        const textEmbed = await ort.InferenceSession.create(
          files.textEmbed,
          sessionOptions(webgpu, webgpu ? 'gpu-buffer' : undefined),
        );
        created.push(textEmbed);
        const flow = await ort.InferenceSession.create(
          files.flow,
          sessionOptions(webgpu, webgpu ? flowOutputLocations(cfg) : undefined),
        );
        created.push(flow);
        const mimi = await ort.InferenceSession.create(
          files.mimi,
          sessionOptions(webgpu, webgpu ? mimiOutputLocations(cfg) : undefined),
        );
        created.push(mimi);
        return { textEmbed, flow, mimi };
      } catch (error) {
        for (const session of created) {
          try {
            session.release?.();
          } catch {
            // Ignore cleanup failure.
          }
        }
        throw error;
      }
    };

    let sessions: { textEmbed: ort.InferenceSession; flow: ort.InferenceSession; mimi: ort.InferenceSession };
    try {
      sessions = await openSessions(useWebGpu);
      backend = useWebGpu ? 'webgpu' : 'wasm';
    } catch (error) {
      if (!useWebGpu) throw error;
      console.warn('[pocket-webgpu] WebGPU session init failed; retrying on WASM.', error);
      sessions = await openSessions(false);
      backend = 'wasm';
    }
    textEmbedSession = sessions.textEmbed;
    flowSession = sessions.flow;
    mimiSession = sessions.mimi;
    const initMs = Math.round(performance.now() - initStart);

    // Copy small voice/BOS assets and release downloaded model bytes; the
    // sessions own their compiled weights now.
    const voiceCopy = new Float32Array(
      new Float32Array(files.voice.buffer, files.voice.byteOffset, files.voice.byteLength / 4),
    );
    const bosData = new Float32Array(
      files.bos.buffer.slice(files.bos.byteOffset, files.bos.byteOffset + files.bos.byteLength),
    );
    for (const key of Object.keys(files) as FileKey[]) files[key] = new Uint8Array(0);

    bosTensor = new ort.Tensor('float32', bosData, [1, 1, cfg.d_model]);
    zeroNoise = new ort.Tensor('float32', new Float32Array(cfg.ldim), [1, cfg.ldim]);

    send({ type: 'status', phase: 'loading', text: 'warming alba voice cache…' });
    const warmStart = performance.now();
    const emptyPast = createEmptyPast(cfg);
    const voiceTensor = new ort.Tensor('float32', voiceCopy, [1, voiceCopy.length / cfg.d_model, cfg.d_model]);
    const voiceOutputs = (await flowSession.run({
      emb: voiceTensor,
      noise: zeroNoise,
      ...emptyPast,
    })) as Record<string, ort.Tensor>;
    voiceCaches = presentCaches(voiceOutputs, cfg.num_layers);
    // Keep the present cache tensors; free everything else.
    const cacheNames = new Set(Object.values(voiceCaches).map((tensor) => {
      for (const [name, candidate] of Object.entries(voiceOutputs)) if (candidate === tensor) return name;
      return '';
    }));
    disposeOutputs(voiceOutputs, cacheNames);
    disposeTensors(emptyPast);
    voiceTensor.dispose();
    const warmMs = Math.round(performance.now() - warmStart);
    loadMetrics = {
      downloadMs,
      initMs,
      warmMs,
      totalLoadMs: Math.round(performance.now() - startedAt),
    };
    loaded = true;
    send({
      type: 'ready',
      backend,
      model: 'pocket-tts-webgpu',
      voice: cfg.default_voice,
      sampleRate: cfg.sample_rate,
      loadMs: loadMetrics,
    });
  })();
  try {
    await loading;
    loading = null;
  } catch (error) {
    loading = null;
    loaded = false;
    throw error;
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Loads a Kyutai PocketTTS voice-state `.safetensors` (current export-voice
 * format) and converts its per-layer attention KV cache into the ONNX flow
 * graph's past_key_i / past_value_i layout.
 */
async function loadSafetensorsVoiceCaches(
  url: string,
  cfg: PocketConfig,
): Promise<Record<string, ort.Tensor>> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to fetch cloned voice: HTTP ${res.status}`);
  const buffer = await res.arrayBuffer();
  const { dataOffset, entries } = parseSafetensorsHeader(buffer);
  const heads = cfg.num_heads;
  const dim = cfg.head_dim;
  const half = dim / 2;
  const caches: Record<string, ort.Tensor> = {};
  let frames = 0;
  for (let layer = 0; layer < cfg.num_layers; layer += 1) {
    const key = `transformer.layers.${layer}.self_attn/cache`;
    const entry = entries[key];
    if (!entry) throw new Error(`Cloned voice is missing ${key}.`);
    if (entry.dtype !== 'F32') throw new Error(`Cloned voice ${key} must be float32.`);
    const shape = entry.shape;
    if (
      shape.length !== 5 ||
      shape[0] !== 2 ||
      shape[1] !== 1 ||
      shape[3] !== heads ||
      shape[4] !== dim ||
      shape[2] <= 0
    ) {
      throw new Error(`Cloned voice ${key} has an incompatible shape.`);
    }
    if (frames === 0) frames = shape[2];
    else if (shape[2] !== frames) throw new Error('Cloned voice cache frame counts differ between layers.');
    const byteStart = dataOffset + entry.data_offsets[0];
    const byteLength = entry.data_offsets[1] - entry.data_offsets[0];
    const expectedBytes = 2 * 1 * shape[2] * heads * dim * 4;
    if (byteLength !== expectedBytes) throw new Error(`Cloned voice ${key} has an invalid byte length.`);
    const source = new Float32Array(buffer.slice(byteStart, byteStart + byteLength));
    const plane = shape[2] * heads * dim;
    const keyData = new Float32Array(heads * shape[2] * dim);
    const valueData = new Float32Array(heads * shape[2] * dim);
    for (let t = 0; t < shape[2]; t += 1) {
      for (let h = 0; h < heads; h += 1) {
        const sourceBase = t * heads * dim + h * dim;
        const targetBase = h * shape[2] * dim + t * dim;
        // The exported safetensors cache stores RoPE-rotated keys with
        // interleaved real/imaginary pairs; ONNX's cache uses split halves.
        for (let d = 0; d < half; d += 1) {
          keyData[targetBase + d] = source[sourceBase + 2 * d];
          keyData[targetBase + half + d] = source[sourceBase + 2 * d + 1];
        }
        for (let d = 0; d < dim; d += 1) {
          valueData[targetBase + d] = source[plane + sourceBase + d];
        }
      }
    }
    caches[`past_key_${layer}`] = new ort.Tensor('float32', keyData, [1, heads, shape[2], dim]);
    caches[`past_value_${layer}`] = new ort.Tensor('float32', valueData, [1, heads, shape[2], dim]);
  }
  return caches;
}

async function generate(message: GenerateMessage): Promise<void> {
  if (!loaded || !config || !tokenizer || !flowSession || !mimiSession || !textEmbedSession || !voiceCaches || !bosTensor || !zeroNoise) {
    throw new Error('PocketTTS WebGPU model is not ready yet.');
  }
  const cfg = config;
  const startedAt = performance.now();
  const seed = Number.isFinite(message.seed) ? Number(message.seed) : 7;
  const rng = mulberry32(seed);
  const voice = message.voice ?? { kind: 'alba' as const };
  const builtinName = voice.kind === 'builtin' ? voice.name || 'alba' : 'alba';
  const isBakedAlba = voice.kind === 'alba' || (voice.kind === 'builtin' && builtinName === 'alba');
  const voiceLabel = voice.kind === 'safetensors' ? voice.label || 'cloned' : builtinName;
  let activeVoiceCaches: Record<string, ort.Tensor> = voiceCaches;
  let customVoiceCaches: Record<string, ort.Tensor> | null = null;
  try {
    if (!isBakedAlba) {
      const url = voice.kind === 'safetensors'
        ? voice.url
        : pocketVoiceUrl(builtinName, scope.location.href);
      if (!url) throw new Error(voice.kind === 'safetensors' ? 'Cloned voice URL is missing.' : 'Built-in voice name is missing.');
      send({
        type: 'status',
        id: message.id,
        phase: 'loading',
        text: voice.kind === 'safetensors' ? 'loading cloned voice…' : `loading ${builtinName} voice…`,
      });
      customVoiceCaches = await loadSafetensorsVoiceCaches(url, cfg);
      activeVoiceCaches = customVoiceCaches;
    }
    const chunks = preparePocketChunks(tokenizer, message.text, cfg.max_tokens_per_chunk);
    if (!chunks.length) throw new Error('No speakable text was produced.');
    await generateChunks(message, cfg, chunks, activeVoiceCaches, voiceLabel, rng, startedAt);
  } finally {
    if (customVoiceCaches) disposeTensors(customVoiceCaches);
  }
}

async function generateChunks(
  message: GenerateMessage,
  cfg: PocketConfig,
  chunks: ReturnType<typeof preparePocketChunks>,
  activeVoiceCaches: Record<string, ort.Tensor>,
  voiceLabel: string,
  rng: () => number,
  startedAt: number,
): Promise<void> {
  if (!flowSession || !mimiSession || !textEmbedSession || !bosTensor || !zeroNoise) {
    throw new Error('PocketTTS WebGPU model is not ready yet.');
  }
  const frameCountBudget = chunks.reduce((sum, chunk) => sum + chunk.budget, 0);
  const noiseStd = Math.sqrt(cfg.temperature);
  send({
    type: 'status',
    id: message.id,
    phase: 'synthesize',
    text: `synthesizing ${chunks.length} chunk${chunks.length === 1 ? '' : 's'}…`,
    backend,
    chunks: chunks.map((chunk) => ({ tokens: chunk.tokenIds.length, budget: chunk.budget, framesAfterEos: chunk.framesAfterEos })),
  });

  let totalFrames = 0;
  let firstFrameMs: number | null = null;
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    const ids = new BigInt64Array(chunk.tokenIds.length);
    for (let i = 0; i < chunk.tokenIds.length; i += 1) ids[i] = BigInt(chunk.tokenIds[i]);
    const tokenTensor = new ort.Tensor('int64', ids, [1, chunk.tokenIds.length]);
    const textOut = (await textEmbedSession.run({ token_ids: tokenTensor })) as Record<string, ort.Tensor>;
    tokenTensor.dispose();
    const textEmb = textOut.text_emb;
    disposeOutputs(textOut, new Set(['text_emb']));

    const textPrefillOut = (await flowSession.run({
      emb: textEmb,
      noise: zeroNoise,
      ...activeVoiceCaches,
    })) as Record<string, ort.Tensor>;
    textEmb.dispose();
    let caches = presentCaches(textPrefillOut, cfg.num_layers);
    const prefillKeep = new Set(
      Object.values(caches).map((tensor) => {
        for (const [name, candidate] of Object.entries(textPrefillOut)) if (candidate === tensor) return name;
        return '';
      }),
    );
    disposeOutputs(textPrefillOut, prefillKeep);

    let mimiState = createMimiState(cfg);
    let emb: ort.Tensor = bosTensor;
    let embIsBos = true;
    let eosStep: number | null = null;
    let chunkFrames = 0;
    for (let step = 0; step < chunk.budget; step += 1) {
      const noiseData = new Float32Array(cfg.ldim);
      for (let i = 0; i < cfg.ldim; i += 1) noiseData[i] = gaussian(rng) * noiseStd;
      const noiseTensor = new ort.Tensor('float32', noiseData, [1, cfg.ldim]);
      const flowOut = (await flowSession.run({
        emb,
        noise: noiseTensor,
        ...caches,
      })) as Record<string, ort.Tensor>;
      const nextCaches = presentCaches(flowOut, cfg.num_layers);
      const nextEmb = flowOut.next_emb;
      const latent = flowOut.latent;
      const eosLogit = Number((flowOut.eos_logit.data as Float32Array)[0]);
      const presentNames = new Set([
        ...Object.values(nextCaches).map((tensor) => {
          for (const [name, candidate] of Object.entries(flowOut)) if (candidate === tensor) return name;
          return '';
        }),
        ...Object.entries(flowOut)
          .filter(([, tensor]) => tensor === nextEmb || tensor === latent)
          .map(([name]) => name),
      ]);
      disposeOutputs(flowOut, presentNames);
      disposeTensors(caches);
      caches = nextCaches;
      noiseTensor.dispose();
      if (!embIsBos) emb.dispose();
      emb = nextEmb;
      embIsBos = false;

      const isEos = eosLogit > cfg.eos_threshold;
      if (isEos && eosStep === null && step >= cfg.min_frames_before_eos) eosStep = step;
      if (eosStep !== null && step >= eosStep + chunk.framesAfterEos) {
        latent.dispose();
        nextEmb.dispose();
        embIsBos = true; // don't double-dispose below
        break;
      }

      const oldState = mimiState;
      const mimiOut = (await mimiSession.run({
        latent,
        ...oldState,
      })) as Record<string, ort.Tensor>;
      const nextState: Record<string, ort.Tensor> = {};
      for (const entry of cfg.mimi_decoder.state) {
        nextState[entry.name] = mimiOut[`${entry.name}_out`];
      }
      const pcm = mimiOut.pcm.data as Float32Array;
      const audio = pcm.slice();
      if (chunkFrames === 0) {
        const fade = Math.min(cfg.fade_in_samples, audio.length);
        for (let i = 0; i < fade; i += 1) audio[i] *= i / Math.max(1, fade - 1);
      }
      const mimiKeep = new Set(Object.entries(mimiOut).filter(([, tensor]) => Object.values(nextState).includes(tensor)).map(([name]) => name));
      disposeOutputs(mimiOut, mimiKeep);
      disposeTensors(oldState);
      mimiState = nextState;
      latent.dispose();

      chunkFrames += 1;
      totalFrames += 1;
      if (firstFrameMs === null) firstFrameMs = Math.round(performance.now() - startedAt);
      send(
        {
          type: 'chunk',
          id: message.id,
          chunkIndex,
          frameIndex: chunkFrames - 1,
          audio,
          sampleRate: cfg.sample_rate,
          backend,
          model: 'pocket-tts-webgpu',
          voice: voiceLabel,
          eosLogit,
        },
        [audio.buffer],
      );
    }
    disposeTensors(caches);
    disposeTensors(mimiState);
    if (!embIsBos) {
      try {
        emb.dispose();
      } catch {
        // Already disposed.
      }
    }
    if (totalFrames === 0) throw new Error('PocketTTS generated no audio frames.');
  }

  const elapsedMs = Math.round(performance.now() - startedAt);
  const audioSeconds = (totalFrames * cfg.samples_per_frame) / cfg.sample_rate;
  send({
    type: 'done',
    id: message.id,
    backend,
    model: 'pocket-tts-webgpu',
    voice: voiceLabel,
    frames: totalFrames,
    frameBudget: frameCountBudget,
    audioSeconds,
    elapsedMs,
    firstFrameMs,
    chunks: chunks.length,
  });
}

let queue = Promise.resolve();
scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;
  queue = queue
    .then(async () => {
      if (message.type === 'load') await load(message);
      else if (message.type === 'generate') await generate(message);
    })
    .catch((error: unknown) => {
      const text = error instanceof Error ? error.message : String(error);
      send({
        type: 'error',
        requestType: message.type,
        id: 'id' in message ? message.id : undefined,
        message: text,
      });
    });
};
