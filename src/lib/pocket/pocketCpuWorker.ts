/// <reference lib="webworker" />
/**
 * PocketTTS-100M CPU/WASM worker using the split int8 ONNX bundle from
 * KevinAHM/pocket-tts-onnx (derived from Kyutai Pocket TTS).
 *
 * The flow LM is split into `flow_lm_main` (conditioning + KV cache) and
 * `flow_lm_flow` (1-step flow sampling); `text_conditioner` maps tokens to
 * text embeddings and `mimi_decoder` turns latent frames into 24 kHz PCM.
 * Voice states come from Kyutai's exported `.safetensors` files and are
 * adapted into `flow_lm_main`'s state tensors. Audio is streamed as batches of
 * 80 ms frames.
 */
import * as ort from 'onnxruntime-web/wasm';
import ortWasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import ortMjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url';
import { PocketTokenizer, preparePocketChunks, type PocketTokenizerData } from './tokenizer';
import { parseSafetensorsHeader } from './safetensors';
import { pocketCpuModelBase, pocketVoiceUrl, resolvePocketBase } from './modelConfig';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const MODEL_BASE = resolvePocketBase(pocketCpuModelBase(), scope.location.href);

const SERVER_FILES = [
  { key: 'config', path: 'bundle.json', bytes: 24_381 },
  { key: 'tokenizer', path: 'tokenizer.json', bytes: 245_020 },
  { key: 'text', path: 'text_conditioner.onnx', bytes: 16_388_344 },
  { key: 'flowFlow', path: 'flow_lm_flow_int8.onnx', bytes: 9_962_530 },
  { key: 'mimi', path: 'mimi_decoder_int8.onnx', bytes: 22_684_077 },
  { key: 'flowMain', path: 'flow_lm_main_int8.onnx', bytes: 76_341_079 },
] as const;
type FileKey = (typeof SERVER_FILES)[number]['key'];

interface StateManifestEntry {
  dtype: 'float32' | 'int64' | 'bool' | string;
  fill: 'nan' | 'ones' | 'zeros' | 'empty' | string;
  index: number;
  input_name: string;
  output_name?: string;
  module?: string;
  key?: string;
  path?: string;
  shape: number[];
}

interface BundleConfig {
  sample_rate: number;
  frame_rate: number;
  samples_per_frame: number;
  latent_dim: number;
  conditioning_dim: number;
  max_token_per_chunk: number;
  flow_lm_state_manifest: StateManifestEntry[];
  mimi_state_manifest: StateManifestEntry[];
}

interface LoadMessage {
  type: 'load';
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

interface CancelMessage {
  type: 'cancel';
  id?: number;
}

type WorkerRequest = LoadMessage | GenerateMessage | CancelMessage;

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

let config: BundleConfig | null = null;
let tokenizer: PocketTokenizer | null = null;
let flowMainSession: ort.InferenceSession | null = null;
let flowFlowSession: ort.InferenceSession | null = null;
let textSession: ort.InferenceSession | null = null;
let mimiSession: ort.InferenceSession | null = null;
let loaded = false;
let loading: Promise<void> | null = null;
let loadMetrics: Record<string, number> = {};

let voiceKey = '';
let voiceState: Record<string, ort.Tensor> | null = null;
let currentRequestId: number | null = null;
const cancelledIds = new Set<number>();

const TEMPERATURE = 0.3;
const EOS_THRESHOLD = -4.0;
const STREAM_FIRST_CHUNK_FRAMES = 2;
const STREAM_BATCH_FRAMES = 3;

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
  const manifestUrl = new URL(`${path}.parts.json?v=1`, MODEL_BASE).href;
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
    const partRes = await fetch(new URL(part, MODEL_BASE).href);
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
  const url = new URL(file.path, MODEL_BASE).href;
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

function tensorSize(shape: number[]): number {
  return shape.reduce((product, dim) => product * dim, 1);
}

function createStateTensor(entry: StateManifestEntry): ort.Tensor {
  const size = tensorSize(entry.shape);
  if (entry.dtype === 'int64') {
    const data = new BigInt64Array(size);
    if (entry.fill === 'ones') data.fill(1n);
    return new ort.Tensor('int64', data, entry.shape);
  }
  if (entry.dtype === 'bool') {
    const data = new Uint8Array(size);
    if (entry.fill === 'ones') data.fill(1);
    return new ort.Tensor('bool', data, entry.shape);
  }
  const data = new Float32Array(size);
  if (entry.fill === 'nan') data.fill(Number.NaN);
  else if (entry.fill === 'ones') data.fill(1);
  return new ort.Tensor('float32', data, entry.shape);
}

function createState(manifest: StateManifestEntry[]): Record<string, ort.Tensor> {
  const state: Record<string, ort.Tensor> = {};
  for (const entry of manifest) state[entry.input_name] = createStateTensor(entry);
  return state;
}

function disposeTensor(tensor: ort.Tensor | null | undefined): void {
  try {
    tensor?.dispose();
  } catch {
    // Already disposed.
  }
}

function disposeState(state: Record<string, ort.Tensor> | null | undefined): void {
  if (!state) return;
  for (const tensor of Object.values(state)) disposeTensor(tensor);
}

function disposeOutputsExcept(outputs: Record<string, ort.Tensor>, keep: Set<ort.Tensor>): void {
  for (const tensor of Object.values(outputs)) {
    if (!keep.has(tensor)) disposeTensor(tensor);
  }
}

function stateFromOutputs(
  outputs: Record<string, ort.Tensor>,
  manifest: StateManifestEntry[],
): Record<string, ort.Tensor> {
  const next: Record<string, ort.Tensor> = {};
  for (const entry of manifest) {
    const outputName = entry.output_name ?? `out_state_${entry.index}`;
    const tensor = outputs[outputName];
    if (!tensor) throw new Error(`PocketTTS model did not return ${outputName}.`);
    next[entry.input_name] = tensor;
  }
  return next;
}

function sessionOptions(): ort.InferenceSession.SessionOptions {
  return {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  };
}

async function load(_message: LoadMessage): Promise<void> {
  if (loaded) {
    send({
      type: 'ready',
      backend: 'cpu',
      model: 'pocket-tts-cpu',
      voice: 'alba',
      sampleRate: config?.sample_rate ?? 24000,
      loadMs: loadMetrics,
    });
    return;
  }
  if (loading) return loading;
  loading = (async () => {
    const startedAt = performance.now();
    send({ type: 'status', phase: 'download', text: 'loading PocketTTS-100M CPU…' });
    const totalBytes = SERVER_FILES.reduce((sum, file) => sum + file.bytes, 0);
    let downloadedBytes = 0;
    let lastProgressAt = 0;
    const files = {} as Record<FileKey, Uint8Array>;
    for (const file of SERVER_FILES) {
      files[file.key] = await fetchWithProgress(file, (loadedInFile, totalInFile) => {
        const now = performance.now();
        const loadedBytes = downloadedBytes + loadedInFile;
        const total = totalBytes - file.bytes + (totalInFile || file.bytes);
        if (now - lastProgressAt < 80 && loadedInFile < totalInFile) return;
        lastProgressAt = now;
        send({ type: 'progress', phase: 'download', loaded: loadedBytes, total });
      });
      downloadedBytes += file.bytes;
    }
    const downloadMs = Math.round(performance.now() - startedAt);
    send({ type: 'progress', phase: 'download', loaded: totalBytes, total: totalBytes });

    const cfg = JSON.parse(new TextDecoder().decode(files.config)) as BundleConfig;
    const tokenizerData = JSON.parse(new TextDecoder().decode(files.tokenizer)) as PocketTokenizerData;
    config = cfg;
    tokenizer = new PocketTokenizer(tokenizerData);

    send({ type: 'status', phase: 'loading', text: 'initializing PocketTTS CPU sessions…' });
    const initStart = performance.now();
    const opts = sessionOptions();
    try {
      flowMainSession = await ort.InferenceSession.create(files.flowMain, opts);
      flowFlowSession = await ort.InferenceSession.create(files.flowFlow, opts);
      mimiSession = await ort.InferenceSession.create(files.mimi, opts);
      textSession = await ort.InferenceSession.create(files.text, opts);
    } catch (error) {
      for (const session of [flowMainSession, flowFlowSession, mimiSession, textSession]) {
        try {
          session?.release?.();
        } catch {
          // Ignore cleanup failure.
        }
      }
      flowMainSession = null;
      flowFlowSession = null;
      mimiSession = null;
      textSession = null;
      throw error;
    }
    for (const key of Object.keys(files) as FileKey[]) files[key] = new Uint8Array(0);
    const initMs = Math.round(performance.now() - initStart);
    loadMetrics = {
      downloadMs,
      initMs,
      totalLoadMs: Math.round(performance.now() - startedAt),
    };
    loaded = true;
    send({
      type: 'ready',
      backend: 'cpu',
      model: 'pocket-tts-cpu',
      voice: 'alba',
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

function loadVoiceState(buffer: ArrayBuffer, cfg: BundleConfig): Record<string, ort.Tensor> {
  const { dataOffset, entries } = parseSafetensorsHeader(buffer);
  const state = createState(cfg.flow_lm_state_manifest);
  try {
    const cacheEntries = cfg.flow_lm_state_manifest.filter((entry) => entry.key === 'cache');
    if (cacheEntries.length === 0) throw new Error('PocketTTS bundle has no flow cache state.');
    for (const cacheEntry of cacheEntries) {
      const moduleName = cacheEntry.module ?? '';
      const sourceKey = `${moduleName}/cache`;
      const voiceEntry = entries[sourceKey];
      if (!voiceEntry) throw new Error(`Voice state is missing ${sourceKey}.`);
      if (voiceEntry.dtype !== 'F32') throw new Error(`Voice state ${sourceKey} must be float32.`);
      const sourceShape = voiceEntry.shape;
      const targetShape = cacheEntry.shape;
      if (
        sourceShape.length !== 5 ||
        sourceShape[0] !== targetShape[0] ||
        sourceShape[1] !== targetShape[1] ||
        sourceShape[3] !== targetShape[3] ||
        sourceShape[4] !== targetShape[4] ||
        sourceShape[2] <= 0 ||
        sourceShape[2] > targetShape[2]
      ) {
        throw new Error(`Voice state ${sourceKey} has an incompatible shape.`);
      }
      const byteStart = dataOffset + voiceEntry.data_offsets[0];
      const byteLength = voiceEntry.data_offsets[1] - voiceEntry.data_offsets[0];
      const expectedBytes = tensorSize(sourceShape) * 4;
      if (byteLength !== expectedBytes) throw new Error(`Voice state ${sourceKey} has an invalid byte length.`);
      const source = new Float32Array(buffer.slice(byteStart, byteStart + byteLength));
      const targetTensor = state[cacheEntry.input_name];
      if (!targetTensor) throw new Error(`Missing voice state target ${cacheEntry.input_name}.`);
      const target = targetTensor.data as Float32Array;
      const srcFrames = sourceShape[2];
      const heads = sourceShape[3];
      const dim = sourceShape[4];
      const srcPlane = srcFrames * heads * dim;
      const dstPlane = targetShape[2] * heads * dim;
      for (let plane = 0; plane < sourceShape[0] * sourceShape[1]; plane += 1) {
        target.set(source.subarray(plane * srcPlane, (plane + 1) * srcPlane), plane * dstPlane);
      }
      const offsetEntry = entries[`${moduleName}/offset`];
      if (offsetEntry) {
        if (offsetEntry.dtype !== 'I64' || offsetEntry.shape.length !== 1 || offsetEntry.shape[0] !== 1) {
          throw new Error(`Voice state ${moduleName}/offset is invalid.`);
        }
        const stepEntry = cfg.flow_lm_state_manifest.find(
          (entry) => entry.module === moduleName && entry.key === 'step',
        );
        if (stepEntry) {
          const byteOffset = dataOffset + offsetEntry.data_offsets[0];
          const offset = new BigInt64Array(buffer.slice(byteOffset, byteOffset + 8));
          (state[stepEntry.input_name].data as BigInt64Array).set(offset);
        }
      }
    }
    return state;
  } catch (error) {
    disposeState(state);
    throw error;
  }
}

async function ensureVoiceState(
  voice: GenerateVoice,
  cfg: BundleConfig,
): Promise<{ state: Record<string, ort.Tensor>; label: string }> {
  let key: string;
  let label: string;
  let url: string;
  if (voice.kind === 'safetensors') {
    if (!voice.url) throw new Error('Voice state URL is missing.');
    key = `url:${voice.url}`;
    label = voice.label || 'cloned';
    url = voice.url;
  } else {
    const name = voice.kind === 'builtin' ? voice.name || 'alba' : 'alba';
    key = `builtin:${name}`;
    label = name;
    url = pocketVoiceUrl(name, scope.location.href);
  }
  if (voiceKey === key && voiceState) return { state: voiceState, label };
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Failed to fetch voice "${label}": HTTP ${res.status}`);
  const state = loadVoiceState(await res.arrayBuffer(), cfg);
  disposeState(voiceState);
  voiceKey = key;
  voiceState = state;
  return { state, label };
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

async function generate(message: GenerateMessage): Promise<void> {
  if (
    !loaded ||
    !config ||
    !tokenizer ||
    !flowMainSession ||
    !flowFlowSession ||
    !textSession ||
    !mimiSession
  ) {
    throw new Error('PocketTTS CPU model is not ready yet.');
  }
  const cfg = config;
  const startedAt = performance.now();
  const seed = Number.isFinite(message.seed) ? Number(message.seed) : 7;
  const rng = mulberry32(seed);
  const cancelled = (): boolean => cancelledIds.has(message.id);
  if (cancelled()) return;
  const voice = message.voice ?? { kind: 'builtin' as const, name: 'alba' };
  send({ type: 'status', id: message.id, phase: 'loading', text: 'loading voice state…' });
  const { state: baseVoiceState, label: voiceLabel } = await ensureVoiceState(voice, cfg);
  if (cancelled()) return;
  const chunks = preparePocketChunks(tokenizer, message.text, cfg.max_token_per_chunk);
  if (!chunks.length) throw new Error('No speakable text was produced.');

  const noiseStd = Math.sqrt(TEMPERATURE);
  const frameBudget = chunks.reduce((sum, chunk) => sum + chunk.budget, 0);
  send({
    type: 'status',
    id: message.id,
    phase: 'synthesize',
    text: `synthesizing ${chunks.length} chunk${chunks.length === 1 ? '' : 's'}…`,
    backend: 'cpu',
    chunks: chunks.map((chunk) => ({
      tokens: chunk.tokenIds.length,
      budget: chunk.budget,
      framesAfterEos: chunk.framesAfterEos,
    })),
  });

  let totalFrames = 0;
  let audioChunks = 0;
  let firstFrameMs: number | null = null;
  const emptySequence = new ort.Tensor('float32', new Float32Array(0), [1, 0, cfg.latent_dim]);
  const emptyText = new ort.Tensor('float32', new Float32Array(0), [1, 0, cfg.conditioning_dim]);
  const sTensor = new ort.Tensor('float32', new Float32Array([0]), [1, 1]);
  const tTensor = new ort.Tensor('float32', new Float32Array([1]), [1, 1]);

  try {
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunk = chunks[chunkIndex];
      const ids = new BigInt64Array(chunk.tokenIds.map((id) => BigInt(id)));
      const tokenTensor = new ort.Tensor('int64', ids, [1, ids.length]);
      const textOut = await textSession.run({ token_ids: tokenTensor });
      tokenTensor.dispose();
      const textEmbeddings = textOut.embeddings;
      if (!textEmbeddings) throw new Error('PocketTTS text conditioner returned no embeddings.');
      disposeOutputsExcept(textOut, new Set([textEmbeddings]));
      if (cancelled()) {
        textEmbeddings.dispose();
        return;
      }

      const prefillOut = await flowMainSession.run({
        sequence: emptySequence,
        text_embeddings: textEmbeddings,
        ...baseVoiceState,
      });
      textEmbeddings.dispose();
      if (cancelled()) {
        disposeOutputsExcept(prefillOut, new Set());
        return;
      }
      let flowState = stateFromOutputs(prefillOut, cfg.flow_lm_state_manifest);
      disposeOutputsExcept(prefillOut, new Set(Object.values(flowState)));

      let mimiState = createState(cfg.mimi_state_manifest);
      const pendingLatents: Float32Array[] = [];
      let decodedFrames = 0;
      let chunkFrames = 0;
      let eosStep: number | null = null;
      let firstChunkQueued = false;
      let currSequence: ort.Tensor | null = new ort.Tensor(
        'float32',
        new Float32Array(cfg.latent_dim).fill(Number.NaN),
        [1, 1, cfg.latent_dim],
      );

      const decodeBatch = async (count: number): Promise<void> => {
        const frames = pendingLatents.splice(0, count);
        if (!frames.length) return;
        const latentData = new Float32Array(frames.length * cfg.latent_dim);
        for (let i = 0; i < frames.length; i += 1) {
          latentData.set(frames[i], i * cfg.latent_dim);
        }
        const latentTensor = new ort.Tensor('float32', latentData, [1, frames.length, cfg.latent_dim]);
        const mimiOut = await mimiSession!.run({ latent: latentTensor, ...mimiState });
        latentTensor.dispose();
        const audioTensor = mimiOut.audio_frame;
        if (!audioTensor) throw new Error('PocketTTS Mimi decoder returned no audio.');
        const audio = (audioTensor.data as Float32Array).slice();
        const nextMimiState = stateFromOutputs(mimiOut, cfg.mimi_state_manifest);
        const keep = new Set(Object.values(nextMimiState));
        disposeOutputsExcept(mimiOut, keep);
        disposeState(mimiState);
        mimiState = nextMimiState;
        if (cancelled()) return;

        const frameOffset = decodedFrames;
        decodedFrames += frames.length;
        chunkFrames += frames.length;
        totalFrames += frames.length;
        if (firstFrameMs === null) firstFrameMs = Math.round(performance.now() - startedAt);
        audioChunks += 1;
        send(
          {
            type: 'chunk',
            id: message.id,
            chunkIndex,
            frameIndex: frameOffset,
            audio,
            sampleRate: cfg.sample_rate,
            backend: 'cpu',
            model: 'pocket-tts-cpu',
            voice: voiceLabel,
          },
          [audio.buffer],
        );
      };

      try {
        for (let step = 0; step < chunk.budget; step += 1) {
          const flowOut = await flowMainSession.run({
            sequence: currSequence,
            text_embeddings: emptyText,
            ...flowState,
          });
          currSequence.dispose();
          currSequence = null;
          if (cancelled()) {
            disposeOutputsExcept(flowOut, new Set());
            return;
          }
          const conditioning = flowOut.conditioning;
          if (!conditioning) throw new Error('PocketTTS flow LM returned no conditioning.');
          const eosLogit = Number((flowOut.eos_logit?.data as Float32Array | undefined)?.[0] ?? 0);
          const nextFlowState = stateFromOutputs(flowOut, cfg.flow_lm_state_manifest);
          disposeState(flowState);
          flowState = nextFlowState;

          if (eosLogit > EOS_THRESHOLD && eosStep === null) eosStep = step;
          if (eosStep !== null && step >= eosStep + chunk.framesAfterEos) {
            disposeOutputsExcept(flowOut, new Set(Object.values(flowState)));
            break;
          }

          const x = new Float32Array(cfg.latent_dim);
          for (let i = 0; i < cfg.latent_dim; i += 1) x[i] = gaussian(rng) * noiseStd;
          const xTensor = new ort.Tensor('float32', x, [1, cfg.latent_dim]);
          const flowDirection = await flowFlowSession.run({
            c: conditioning,
            s: sTensor,
            t: tTensor,
            x: xTensor,
          });
          xTensor.dispose();
          if (cancelled()) {
            disposeOutputsExcept(flowDirection, new Set());
            disposeOutputsExcept(flowOut, new Set(Object.values(flowState)));
            return;
          }
          const direction = flowDirection.flow_dir;
          if (!direction) throw new Error('PocketTTS flow sampler returned no direction.');
          const directionData = direction.data as Float32Array;
          for (let i = 0; i < cfg.latent_dim; i += 1) x[i] += directionData[i] ?? 0;
          disposeOutputsExcept(flowDirection, new Set());
          disposeOutputsExcept(flowOut, new Set(Object.values(flowState)));

          pendingLatents.push(x.slice());
          currSequence = new ort.Tensor('float32', x, [1, 1, cfg.latent_dim]);

          const targetFrames = firstChunkQueued ? STREAM_BATCH_FRAMES : STREAM_FIRST_CHUNK_FRAMES;
          if (pendingLatents.length >= targetFrames) {
            await decodeBatch(targetFrames);
            if (cancelled()) return;
            firstChunkQueued = true;
          }
        }
        if (pendingLatents.length > 0) await decodeBatch(pendingLatents.length);
        if (chunkFrames === 0) throw new Error('PocketTTS generated no audio frames.');
      } finally {
        currSequence?.dispose();
        disposeState(flowState);
        disposeState(mimiState);
      }
    }
  } finally {
    emptySequence.dispose();
    emptyText.dispose();
    sTensor.dispose();
    tTensor.dispose();
  }

  if (cancelled()) return;
  if (totalFrames === 0) throw new Error('PocketTTS generated no audio frames.');
  const elapsedMs = Math.round(performance.now() - startedAt);
  send({
    type: 'done',
    id: message.id,
    backend: 'cpu',
    model: 'pocket-tts-cpu',
    voice: voiceLabel,
    frames: totalFrames,
    frameBudget,
    audioSeconds: (totalFrames * cfg.samples_per_frame) / cfg.sample_rate,
    elapsedMs,
    firstFrameMs,
    chunks: audioChunks,
  });
}

let queue = Promise.resolve();
scope.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;
  if (message.type === 'cancel') {
    if (typeof message.id === 'number') cancelledIds.add(message.id);
    else if (currentRequestId !== null) cancelledIds.add(currentRequestId);
    return;
  }
  queue = queue
    .then(async () => {
      if (message.type === 'load') await load(message);
      else if (message.type === 'generate') {
        if (cancelledIds.delete(message.id)) return;
        currentRequestId = message.id;
        try {
          await generate(message);
        } finally {
          if (currentRequestId === message.id) currentRequestId = null;
          cancelledIds.delete(message.id);
        }
      }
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
