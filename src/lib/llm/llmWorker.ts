/// <reference lib="webworker" />
/**
 * Local LLM worker: runs Liquid AI LFM ONNX models through Transformers.js.
 *
 * Models are downloaded from the official Hugging Face ONNX repos on demand
 * and cached by the browser. WebGPU is preferred (q4f16); the WASM fallback
 * uses the 4-bit CPU export. The worker streams generated text back to the
 * main thread.
 */
import {
  AutoModelForCausalLM,
  AutoTokenizer,
  InterruptableStoppingCriteria,
  LogLevel,
  Tensor,
  TextStreamer,
  env,
  type ProgressInfo,
} from '@huggingface/transformers';
import {
  getLlmModel,
  llmDownloadSizeMb,
  type LlmBackend,
  type LlmMessage,
  type LlmModelId,
  type LlmModelSpec,
  type LlmWorkerMessage,
} from './protocol';

const scope = self as unknown as DedicatedWorkerGlobalScope;

type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
type CausalLm = Awaited<ReturnType<typeof AutoModelForCausalLM.from_pretrained>>;

let tokenizer: Tokenizer | null = null;
let model: CausalLm | null = null;
let currentModel: LlmModelSpec | null = null;
let currentBackend: LlmBackend | null = null;
let needsLogitsToKeep = false;

const fileProgress = new Map<string, { loaded: number; total: number }>();
let lastProgressPost = 0;
const generationQueue: Record<string, unknown>[] = [];
const pendingCancels = new Set<number>();
let activeGeneration: { id: number; criteria: InterruptableStoppingCriteria; cancelled: boolean } | null = null;
let generationRunning = false;

function post(message: LlmWorkerMessage): void {
  scope.postMessage(message);
}

function configureRuntime(assetBase: string, remoteHost?: string): void {
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useBrowserCache = true;
  env.logLevel = LogLevel.ERROR;
  if (remoteHost) env.remoteHost = remoteHost.endsWith('/') ? remoteHost : `${remoteHost}/`;
  const wasm = env.backends.onnx.wasm;
  if (wasm) {
    const base = assetBase.endsWith('/') ? assetBase : `${assetBase}/`;
    wasm.wasmPaths = {
      wasm: new URL('ort-wasm-simd-threaded.asyncify.wasm', base).href,
      mjs: new URL('ort-wasm-simd-threaded.asyncify.mjs', base).href,
    };
    wasm.numThreads = 1;
    wasm.proxy = false;
  }
}

function onProgress(info: ProgressInfo, spec: LlmModelSpec, backend: LlmBackend, downloadMb?: number): void {
  if (info.status !== 'progress' || !info.file) return;
  const total = Number(info.total) || 0;
  const loaded = Number(info.loaded) || 0;
  fileProgress.set(info.file, { loaded, total: Math.max(total, loaded) });
  const now = performance.now();
  if (now - lastProgressPost < 100) return;
  lastProgressPost = now;
  let loadedBytes = 0;
  for (const entry of fileProgress.values()) loadedBytes += entry.loaded;
  const totalBytes = Math.max(
    (downloadMb || llmDownloadSizeMb(spec, backend)) * 1024 * 1024,
    loadedBytes,
  );
  post({ type: 'progress', phase: 'download', loaded: loadedBytes, total: totalBytes });
}

async function init(message: Record<string, unknown>): Promise<void> {
  const modelId = String(message.modelId ?? '') as LlmModelId;
  const spec = getLlmModel(modelId);
  if (!spec) throw new Error(`Unknown local LLM model: ${modelId}`);
  const backend: LlmBackend = message.device === 'webgpu' ? 'webgpu' : 'wasm';
  const dtype =
    message.dtype === 'q4f16' || message.dtype === 'q4' || message.dtype === 'fp32'
      ? message.dtype
      : backend === 'webgpu' ? spec.webgpuDtype : spec.wasmDtype;
  const modelFile = typeof message.modelFile === 'string' && message.modelFile
    ? message.modelFile
    : undefined;
  const downloadMb = Number(message.downloadMb) || llmDownloadSizeMb(spec, backend);
  const assetBase = String(message.assetBase ?? new URL('/llm/', scope.location.origin).href);
  const remoteHost = typeof message.remoteHost === 'string' && message.remoteHost ? message.remoteHost : undefined;

  configureRuntime(assetBase, remoteHost);
  fileProgress.clear();
  lastProgressPost = 0;
  currentModel = null;
  currentBackend = null;
  tokenizer = null;
  model = null;

  post({ type: 'progress', phase: 'tokenizer', loaded: 0, total: 0 });
  tokenizer = await AutoTokenizer.from_pretrained(spec.hubId, {
    progress_callback: (info) => onProgress(info, spec, backend, downloadMb),
  });
  post({ type: 'progress', phase: 'loading', loaded: 0, total: 0 });
  model = await AutoModelForCausalLM.from_pretrained(spec.hubId, {
    device: backend,
    dtype,
    ...(modelFile ? { model_file_name: modelFile } : {}),
    progress_callback: (info) => onProgress(info, spec, backend, downloadMb),
  });
  // Some ONNX exports (including LFM3) name the "last logits only" input
  // `logits_to_keep` (shape [1], int64) instead of Transformers.js's
  // `num_logits_to_keep`. Expose it through forward_params so generate() keeps
  // the value we pass to model.generate() below.
  const modelInternals = model as unknown as {
    forward_params?: string[];
    sessions?: Record<string, { inputNames?: string[] }>;
  };
  const modelInputs = modelInternals.sessions?.model?.inputNames ?? [];
  needsLogitsToKeep = modelInputs.includes('logits_to_keep');
  if (
    needsLogitsToKeep &&
    Array.isArray(modelInternals.forward_params) &&
    !modelInternals.forward_params.includes('logits_to_keep')
  ) {
    modelInternals.forward_params.push('logits_to_keep');
  }
  currentModel = spec;
  currentBackend = backend;
  post({ type: 'ready', modelId: spec.id, backend });
}

function cleanOutput(text: string): string {
  return text.replace(/^[\s\S]*?<\/think>\s*/i, '').trim();
}

async function disposeModel(): Promise<void> {
  const previousModel = model;
  model = null;
  tokenizer = null;
  currentModel = null;
  currentBackend = null;
  needsLogitsToKeep = false;
  fileProgress.clear();
  if (activeGeneration) {
    activeGeneration.cancelled = true;
    try {
      activeGeneration.criteria.interrupt();
    } catch {
      // Best effort during teardown.
    }
  }
  generationQueue.length = 0;
  pendingCancels.clear();
  try {
    const disposable = previousModel as unknown as { dispose?: () => Promise<unknown> | unknown } | null;
    if (disposable && typeof disposable.dispose === 'function') {
      await disposable.dispose();
    }
  } catch (error) {
    console.warn('[llm] Model dispose failed:', error);
  }
  try {
    const onnx = env.backends.onnx as unknown as {
      webgpu?: { device?: { destroy?: () => void } };
    };
    const device = onnx.webgpu?.device;
    if (device && typeof device.destroy === 'function') {
      device.destroy();
    }
    if (onnx.webgpu) delete onnx.webgpu.device;
  } catch (error) {
    console.warn('[llm] WebGPU device destroy failed:', error);
  }
  post({ type: 'disposed' });
}

async function generate(message: Record<string, unknown>): Promise<void> {
  const id = Number(message.id ?? 0);
  const criteria = new InterruptableStoppingCriteria();
  const run = { id, criteria, cancelled: false };
  if (pendingCancels.delete(id)) {
    run.cancelled = true;
    criteria.interrupt();
  }
  activeGeneration = run;
  const chunks: string[] = [];
  let generatedTokens = 0;
  const started = performance.now();
  let generationStarted = false;
  try {
    if (!tokenizer || !model || !currentModel || !currentBackend) {
      throw new Error('The local LLM is not loaded yet.');
    }
    const messages: LlmMessage[] = Array.isArray(message.messages)
      ? (message.messages as LlmMessage[]).filter(
          (item) =>
            item &&
            typeof item.content === 'string' &&
            (item.role === 'system' || item.role === 'user' || item.role === 'assistant'),
        )
      : [];
    if (!messages.length) throw new Error('No chat messages to send.');
    const chatOptions: Record<string, unknown> = {
      add_generation_prompt: true,
      return_dict: true,
    };
    if (currentModel.id === 'lfm3-1.7b') chatOptions.enable_thinking = false;
    const inputs = tokenizer.apply_chat_template(
      messages,
      chatOptions as Parameters<typeof tokenizer.apply_chat_template>[1],
    ) as unknown as Record<string, unknown>;

    const streamer = new TextStreamer(tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: (text: string) => {
        if (!text) return;
        chunks.push(text);
        post({ type: 'delta', id, text });
      },
      token_callback_function: (tokens: bigint[]) => {
        generatedTokens += tokens.length;
      },
    });
    const maxNewTokens = Math.min(Math.max(Number(message.maxNewTokens) || 128, 1), 512);
    generationStarted = true;
    await model.generate({
      ...inputs,
      ...(needsLogitsToKeep ? { logits_to_keep: new Tensor('int64', [1n], [1]) } : {}),
      max_new_tokens: maxNewTokens,
      do_sample: true,
      temperature: 0.1,
      top_k: 50,
      repetition_penalty: currentModel.id === 'lfm3-1.7b' ? 1.1 : 1.05,
      streamer,
      stopping_criteria: criteria,
    });
    post({
      type: 'result',
      id,
      text: cleanOutput(chunks.join('')),
      tokens: generatedTokens,
      ms: Math.round(performance.now() - started),
      ...(run.cancelled ? { cancelled: true } : {}),
    });
  } catch (error) {
    if (run.cancelled && generationStarted) {
      post({
        type: 'result',
        id,
        text: cleanOutput(chunks.join('')),
        tokens: generatedTokens,
        ms: Math.round(performance.now() - started),
        cancelled: true,
      });
    } else {
      post({
        type: 'error',
        context: 'generate',
        id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    if (activeGeneration === run) activeGeneration = null;
  }
}

function cancelGeneration(id: number): void {
  if (activeGeneration && activeGeneration.id === id) {
    activeGeneration.cancelled = true;
    activeGeneration.criteria.interrupt();
  } else {
    pendingCancels.add(id);
  }
}

async function processGenerationQueue(): Promise<void> {
  if (generationRunning) return;
  const message = generationQueue.shift();
  if (!message) return;
  generationRunning = true;
  try {
    await generate(message);
  } finally {
    generationRunning = false;
    if (generationQueue.length) void processGenerationQueue();
  }
}

scope.onmessage = ((event: MessageEvent) => {
  const message = event.data as Record<string, unknown>;
  const type = String(message.type ?? '');
  if (type === 'init') {
    void init(message).catch((error) => {
      post({ type: 'error', context: 'init', message: error instanceof Error ? error.message : String(error) });
    });
  } else if (type === 'generate') {
    generationQueue.push(message);
    void processGenerationQueue();
  } else if (type === 'cancel') {
    cancelGeneration(Number(message.id ?? 0));
  } else if (type === 'dispose') {
    void disposeModel();
  }
}) as DedicatedWorkerGlobalScope['onmessage'];
