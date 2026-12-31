/**
 * Local on-device LLM client backed by Transformers.js + Liquid AI LFM ONNX
 * models hosted on Hugging Face. Runs model loading and generation in a
 * dedicated module Worker; WebGPU is preferred, with a WASM fallback.
 */
import {
  LlmEmotionStreamParser,
  LlmStageDirectionFilter,
  parseLlmEmotionReply,
  stripStageDirections,
  type LlmEmotionCue,
} from './emotionTags';
import {
  DEFAULT_LLM_MODEL_ID,
  FALLBACK_LLM_MODEL_ID,
  GEMINI_MODEL_ID,
  LLM_MAX_HISTORY_MESSAGES,
  LLM_MAX_NEW_TOKENS,
  composeLlmSystemPrompt,
  createEmptyLlmState,
  getLlmModel,
  isGeminiModelId,
  isLlmModelId,
  type LlmBackend,
  type LlmBackendRequest,
  type LlmMessage,
  type LlmModelId,
  type LlmModelSpec,
  type LlmState,
  type LlmVisibleMessage,
} from './protocol';
import { streamGeminiChat, verifyGeminiApiKey } from './gemini';
import type { ChatCompletionChunk, DownloadOptions, LoadModelParams, Wllama } from '@wllama/wllama';

export type { LlmState } from './protocol';

interface LlmClientOptions {
  assetBase: string;
  /** Optional Hugging Face-compatible host override (default: https://huggingface.co/). */
  remoteHost?: string;
  modelId?: string;
  backend?: LlmBackendRequest;
  /** Optional llama.cpp (wllama) load overrides; defaults keep all layers on WebGPU. */
  llamaGpuLayers?: number;
  llamaBatch?: number;
  llamaUbatch?: number;
  llamaContext?: number;
  llamaVerbose?: boolean;
  llamaWarmup?: boolean;
  /** User-supplied Gemini API key (BYOK); never leaves the browser except to Google. */
  geminiApiKey?: string;
  /** Per-avatar system message; falls back to LLM_SYSTEM_PROMPT when blank. */
  systemPrompt?: string;
  onUpdate?: (state: LlmState) => void;
}

interface LoadWaiter {
  resolve: (modelId: LlmModelId) => void;
  reject: (error: Error) => void;
  modelId?: LlmModelId;
  spec?: LlmModelSpec;
  backend?: LlmBackend;
}

interface GenerateWaiter {
  id: number;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  spec: LlmModelSpec;
  onDelta?: (delta: string, fullText: string, emotions: LlmEmotionCue[]) => void;
  parser: LlmEmotionStreamParser;
  stageFilter: LlmStageDirectionFilter;
  rawText: string;
  cancelled?: boolean;
  cancelSettled?: () => void;
}

interface ConversationMessage {
  role: LlmVisibleMessage['role'];
  /** Sanitized text emitted to chat/TTS and shown in state. */
  content: string;
  /** Raw assistant output kept for model history (tags are not shown). */
  rawContent?: string;
  emotions?: LlmEmotionCue[];
}

export class LocalLlmClient {
  private readonly assetBase: string;
  private readonly remoteHost?: string;
  private readonly backendRequest: LlmBackendRequest;
  private systemPrompt?: string;
  private readonly explicitModel: boolean;
  private readonly llamaGpuLayers?: number;
  private readonly llamaBatch?: number;
  private readonly llamaUbatch?: number;
  private readonly llamaContext: number;
  private readonly llamaVerbose: boolean;
  private readonly llamaWarmup: boolean;
  private geminiApiKey: string;
  private readonly capabilityPromise: Promise<void>;
  private readonly onUpdate?: (state: LlmState) => void;

  private worker: Worker | null = null;
  private wllama: Wllama | null = null;
  private wllamaAbort: AbortController | null = null;
  private wllamaLoadAbort: AbortController | null = null;
  private wllamaExitPromise: Promise<void> | null = null;
  private geminiLoadAbort: AbortController | null = null;
  private geminiAbort: AbortController | null = null;
  private loadWaiter: LoadWaiter | null = null;
  private loadPromise: Promise<LlmModelId> | null = null;
  private generateWaiter: GenerateWaiter | null = null;
  private cancelPromise: Promise<void> | null = null;
  private generateSeq = 0;

  private modelId: LlmModelId;
  private activeModelId: LlmModelId | null = null;
  private loading = false;
  private loaded = false;
  private generating = false;
  private backend: LlmBackend | null = null;
  private status = 'Detecting WebGPU…';
  private progress = 0;
  private loadedBytes = 0;
  private totalBytes = 0;
  private error = '';
  private hasWebGpu: boolean | null = null;
  private supportsShaderF16 = false;
  private messages: ConversationMessage[] = [];
  private state: LlmState;

  constructor(options: LlmClientOptions) {
    this.assetBase = options.assetBase.endsWith('/') ? options.assetBase : `${options.assetBase}/`;
    this.remoteHost = options.remoteHost?.trim() || undefined;
    this.backendRequest = options.backend ?? 'auto';
    this.llamaGpuLayers = options.llamaGpuLayers;
    this.llamaBatch = options.llamaBatch;
    this.llamaUbatch = options.llamaUbatch;
    this.llamaContext = options.llamaContext ?? 4096;
    this.llamaVerbose = options.llamaVerbose === true;
    this.llamaWarmup = options.llamaWarmup !== false;
    this.geminiApiKey = options.geminiApiKey?.trim() || '';
    this.systemPrompt = options.systemPrompt?.trim() || undefined;
    const requestedModel =
      typeof options.modelId === 'string' && isLlmModelId(options.modelId) ? options.modelId : undefined;
    this.explicitModel = Boolean(requestedModel);
    this.modelId =
      requestedModel ??
      (this.backendRequest === 'gemini' ? GEMINI_MODEL_ID : DEFAULT_LLM_MODEL_ID);
    this.onUpdate = options.onUpdate;
    this.state = createEmptyLlmState(this.modelId);
    this.capabilityPromise = this.detectCapabilities();
  }

  private async detectCapabilities(): Promise<void> {
    let usable = false;
    if (this.backendRequest !== 'wasm' && typeof navigator !== 'undefined' && 'gpu' in navigator) {
      try {
        const adapter = await navigator.gpu.requestAdapter();
        if (adapter) {
          const info = adapter.info as GPUAdapterInfo & { isFallbackAdapter?: boolean };
          usable = this.backendRequest === 'webgpu' ? true : info?.isFallbackAdapter !== true;
          this.supportsShaderF16 = Boolean(adapter.features?.has?.('shader-f16'));
        }
      } catch {
        usable = false;
      }
    }
    this.hasWebGpu = usable;
    if (
      this.backendRequest !== 'llamacpp' &&
      !isGeminiModelId(this.modelId) &&
      !usable &&
      !this.explicitModel &&
      this.modelId === DEFAULT_LLM_MODEL_ID
    ) {
      this.modelId = FALLBACK_LLM_MODEL_ID;
    }
    if (!this.loading && !this.loaded && !this.generating) {
      this.status = this.idleStatus();
    }
    this.emit();
  }

  private backendLabel(): string {
    if (this.backend === 'gemini') return 'Gemini API (BYOK)';
    if (this.backend === 'llamacpp') {
      return this.hasWebGpu && this.llamaGpuLayers !== 0 ? 'llama.cpp WebGPU' : 'llama.cpp CPU';
    }
    return this.backend === 'webgpu' ? 'WebGPU' : 'WASM';
  }

  private idleStatus(): string {
    if (isGeminiModelId(this.modelId)) {
      return 'Gemini free tier (BYOK) — add your own API key to start.';
    }
    if (this.backendRequest === 'llamacpp') {
      return 'Downloads a GGUF model from Hugging Face and runs on llama.cpp WebGPU.';
    }
    if (this.hasWebGpu === null) return 'Detecting WebGPU…';
    if (!this.hasWebGpu && this.modelId !== FALLBACK_LLM_MODEL_ID) {
      const fallback = getLlmModel(FALLBACK_LLM_MODEL_ID);
      return `WebGPU unavailable — loading will use the ${fallback?.label ?? 'LFM2.5-350M'} fallback`;
    }
    return 'Model loads from Hugging Face on first use.';
  }

  private readyStatus(spec: LlmModelSpec): string {
    return `Ready · ${spec.label} · ${this.backendLabel()}`;
  }

  private emit(): void {
    this.state = {
      modelId: this.modelId,
      activeModelId: this.activeModelId,
      loading: this.loading,
      loaded: this.loaded,
      generating: this.generating,
      backend: this.backend,
      status: this.status,
      progress: this.progress,
      loadedBytes: this.loadedBytes,
      totalBytes: this.totalBytes,
      error: this.error,
      hasWebGpu: this.hasWebGpu,
      messages: this.messages.map((message) => ({
        role: message.role,
        content: message.content,
        ...(message.role === 'assistant'
          ? { emotions: (message.emotions ?? []).map((cue) => ({ ...cue })) }
          : {}),
      })),
    };
    this.onUpdate?.(this.getState());
  }

  getState(): LlmState {
    return {
      ...this.state,
      messages: this.state.messages.map((message) => ({
        ...message,
        ...(message.emotions ? { emotions: message.emotions.map((cue) => ({ ...cue })) } : {}),
      })),
    };
  }

  setModel(modelId: string): LlmModelId {
    if (this.loading || this.loaded || this.generating) return this.modelId;
    if (!isLlmModelId(modelId)) return this.modelId;
    this.modelId = modelId;
    this.error = '';
    this.status = this.idleStatus();
    this.emit();
    return this.modelId;
  }

  /** Update the BYOK Gemini key without recreating the client. */
  setGeminiApiKey(apiKey: string): void {
    const next = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (next === this.geminiApiKey) return;
    this.geminiApiKey = next;
    if (!isGeminiModelId(this.modelId)) return;
    if (this.loading || this.loaded || this.generating) {
      this.unload();
      return;
    }
    this.error = '';
    this.status = this.idleStatus();
    this.emit();
  }

  load(requested?: LlmModelId): Promise<LlmModelId> {
    if (this.loading && this.loadPromise) return this.loadPromise;
    if (this.loaded) return Promise.resolve(this.modelId);
    if (this.generating) return Promise.reject(new Error('Wait for the current reply to finish.'));
    if (requested && isLlmModelId(requested)) this.setModel(requested);
    this.loading = true;
    this.error = '';
    this.progress = 0;
    this.loadedBytes = 0;
    this.totalBytes = 0;
    this.status =
      isGeminiModelId(this.modelId) || this.backendRequest === 'gemini'
        ? 'Checking Gemini API key…'
        : this.backendRequest === 'llamacpp'
          ? 'Preparing llama.cpp WebGPU…'
          : 'Checking WebGPU…';
    this.emit();
    const promise = new Promise<LlmModelId>((resolve, reject) => {
      const waiter: LoadWaiter = { resolve, reject };
      this.loadWaiter = waiter;
      void this.startLoad(waiter);
    });
    this.loadPromise = promise;
    return promise;
  }

  private async startLoad(waiter: LoadWaiter): Promise<void> {
    if (isGeminiModelId(this.modelId)) {
      await this.loadGemini(waiter);
      return;
    }
    await this.capabilityPromise;
    if (this.loadWaiter !== waiter || !this.loading) return;
    if (this.backendRequest === 'llamacpp') {
      await this.loadLlamacpp(waiter);
      return;
    }
    let target = this.modelId;
    let backend: LlmBackend =
      this.hasWebGpu && this.backendRequest !== 'wasm' ? 'webgpu' : 'wasm';
    let fallbackNote = '';
    if (target !== FALLBACK_LLM_MODEL_ID && backend === 'wasm') {
      // Only the compact 350M export has a CPU/WASM-friendly q4f32 graph;
      // larger ONNX exports use GatherBlockQuantized, which ORT Web's WASM
      // backend does not implement.
      target = FALLBACK_LLM_MODEL_ID;
      this.modelId = target;
      const fallback = getLlmModel(target);
      fallbackNote = `WebGPU unavailable — using ${fallback?.label ?? 'LFM2.5-350M'} fallback`;
    }
    const spec = getLlmModel(target);
    if (!spec) {
      this.handleInitFailure('Unknown local LLM model.');
      return;
    }
    const dtype =
      backend === 'wasm'
        ? spec.wasmDtype
        : spec.webgpuDtype === 'q4f16' && !this.supportsShaderF16 && spec.webgpuFallbackDtype
          ? spec.webgpuFallbackDtype
          : spec.webgpuDtype;
    const downloadMb =
      backend === 'wasm'
        ? spec.wasmSizeMb
        : dtype === 'q4f16'
          ? spec.webgpuSizeMb
          : spec.wasmSizeMb;
    const modelFile = backend === 'wasm' ? spec.wasmModelFile : undefined;
    waiter.modelId = target;
    waiter.spec = spec;
    waiter.backend = backend;
    this.terminateWorker(true);
    let worker: Worker;
    try {
      worker = new Worker(new URL('./llmWorker.ts', import.meta.url), { type: 'module' });
    } catch (error) {
      this.handleInitFailure(error instanceof Error ? error.message : String(error));
      return;
    }
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) =>
      this.handleWorkerMessage(event.data);
    worker.onerror = (event) => {
      this.handleWorkerCrash(event.message || 'Local LLM worker crashed.');
    };
    this.activeModelId = null;
    this.backend = null;
    this.loaded = false;
    this.generating = false;
    this.status = fallbackNote || `Loading ${spec.label}…`;
    this.emit();
    try {
      worker.postMessage({
        type: 'init',
        modelId: target,
        device: backend,
        dtype,
        ...(modelFile ? { modelFile } : {}),
        downloadMb,
        assetBase: this.assetBase,
        remoteHost: this.remoteHost,
      });
    } catch (error) {
      this.handleInitFailure(error instanceof Error ? error.message : String(error));
    }
  }

  private async loadGemini(waiter: LoadWaiter): Promise<void> {
    const target = this.modelId;
    const spec = getLlmModel(target);
    if (!spec || !isGeminiModelId(target)) {
      this.handleInitFailure('Unknown Gemini model.');
      return;
    }
    waiter.modelId = target;
    waiter.spec = spec;
    waiter.backend = 'gemini';
    if (!this.geminiApiKey) {
      this.handleInitFailure('Enter your Gemini API key to use Gemini.');
      return;
    }
    this.terminateWorker(true);
    await this.releaseLlamacpp();
    if (this.loadWaiter !== waiter || !this.loading) return;
    this.activeModelId = null;
    this.backend = null;
    this.loaded = false;
    this.generating = false;
    this.status = 'Checking Gemini API key…';
    this.emit();
    const controller = new AbortController();
    this.geminiLoadAbort = controller;
    try {
      await verifyGeminiApiKey(this.geminiApiKey, controller.signal);
      if (this.geminiLoadAbort === controller) this.geminiLoadAbort = null;
      if (this.loadWaiter !== waiter || !this.loading) return;
      this.loadWaiter = null;
      this.loadPromise = null;
      this.loading = false;
      this.loaded = true;
      this.activeModelId = target;
      this.backend = 'gemini';
      this.progress = 1;
      this.loadedBytes = 0;
      this.totalBytes = 0;
      this.status = this.readyStatus(spec);
      this.error = '';
      this.emit();
      waiter.resolve(target);
    } catch (error) {
      if (this.geminiLoadAbort === controller) this.geminiLoadAbort = null;
      if (this.loadWaiter !== waiter || !this.loading) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.handleInitFailure(detail);
    }
  }

  private async releaseLlamacpp(): Promise<void> {
    const loadAbort = this.wllamaLoadAbort;
    this.wllamaLoadAbort = null;
    loadAbort?.abort();
    const generateAbort = this.wllamaAbort;
    this.wllamaAbort = null;
    generateAbort?.abort();
    const engine = this.wllama;
    this.wllama = null;
    if (!engine) return this.wllamaExitPromise ?? Promise.resolve();
    let exitPromise: Promise<void>;
    try {
      exitPromise = Promise.resolve(engine.exit())
        .catch((error) => {
          console.warn('[llm] llama.cpp unload failed:', error);
        })
        .finally(() => {
          if (this.wllamaExitPromise === exitPromise) this.wllamaExitPromise = null;
        });
    } catch (error) {
      console.warn('[llm] llama.cpp unload failed:', error);
      return Promise.resolve();
    }
    this.wllamaExitPromise = exitPromise;
    return exitPromise;
  }

  private async loadLlamacpp(waiter: LoadWaiter): Promise<void> {
    const target = this.modelId;
    const spec = getLlmModel(target);
    if (!spec) {
      this.handleInitFailure('Unknown local LLM model.');
      return;
    }
    waiter.modelId = target;
    waiter.spec = spec;
    waiter.backend = 'llamacpp';
    this.terminateWorker(true);
    await this.releaseLlamacpp();
    if (this.loadWaiter !== waiter || !this.loading) return;
    this.activeModelId = null;
    this.backend = null;
    this.loaded = false;
    this.generating = false;
    this.status = `Preparing ${spec.label} GGUF (llama.cpp WebGPU)…`;
    this.emit();
    const host = (this.remoteHost || 'https://huggingface.co').replace(/\/+$/, '');
    const modelUrl = `${host}/${spec.ggufRepo}/resolve/main/${spec.ggufFile}`;
    const loadAbort = new AbortController();
    this.wllamaLoadAbort = loadAbort;
    let engine: Wllama | null = null;
    try {
      const { Wllama: WllamaClass, LoggerWithoutDebug, LogLevel } = await import('@wllama/wllama');
      if (this.loadWaiter !== waiter || !this.loading) return;
      engine = new WllamaClass(
        { default: new URL('wllama.wasm', this.assetBase).href },
        this.llamaVerbose ? {} : { logger: LoggerWithoutDebug },
      );
      this.wllama = engine;
      const params: LoadModelParams & DownloadOptions & { useCache?: boolean } = {
        useCache: true,
        n_ctx: this.llamaContext,
        log_level: this.llamaVerbose ? LogLevel.INFO : LogLevel.WARN,
        signal: loadAbort.signal,
        ...(this.llamaGpuLayers !== undefined ? { n_gpu_layers: this.llamaGpuLayers } : {}),
        ...(this.llamaBatch !== undefined ? { n_batch: this.llamaBatch } : {}),
        ...(this.llamaUbatch !== undefined ? { n_ubatch: this.llamaUbatch } : {}),
        progressCallback: ({ loaded, total }) => {
          if (this.loadWaiter !== waiter || !this.loading) return;
          const loadedBytes = Math.max(0, Number(loaded) || 0);
          const totalBytes = Math.max(0, Number(total) || 0);
          this.loadedBytes = loadedBytes;
          if (totalBytes > 0) this.totalBytes = totalBytes;
          const progress = totalBytes > 0 ? Math.min(0.99, loadedBytes / totalBytes) : 0;
          this.progress = progress;
          if (totalBytes > 0 && loadedBytes >= totalBytes) {
            this.status = `Loading ${spec.label} (llama.cpp WebGPU)…`;
          } else if (totalBytes > 0) {
            const pct = Math.round(progress * 100);
            this.status =
              `Downloading ${spec.label} GGUF… ${pct}% ` +
              `(${(loadedBytes / 1048576).toFixed(0)} / ${(totalBytes / 1048576).toFixed(0)} MB)`;
          } else {
            this.status = `Downloading ${spec.label} GGUF…`;
          }
          this.emit();
        },
      };
      await engine.loadModelFromUrl(modelUrl, params);
      if (this.wllamaLoadAbort === loadAbort) this.wllamaLoadAbort = null;
      if (this.loadWaiter !== waiter || !this.loading) {
        if (this.wllama === engine) {
          this.wllama = null;
          void engine.exit().catch(() => {});
        }
        return;
      }
      this.progress = 1;
      this.status = `Warming up ${spec.label} (llama.cpp WebGPU)…`;
      this.emit();
      if (this.llamaWarmup) {
        try {
          await this.warmupLlamacpp(engine, target);
        } catch (error) {
          if (this.loadWaiter !== waiter || !this.loading) return;
          console.warn('[llm] llama.cpp warmup failed:', error);
        }
      }
      if (this.loadWaiter !== waiter || !this.loading) return;
      this.loadWaiter = null;
      this.loadPromise = null;
      this.loading = false;
      this.loaded = true;
      this.activeModelId = target;
      this.backend = 'llamacpp';
      this.progress = 1;
      this.loadedBytes = this.totalBytes;
      this.status = this.readyStatus(spec);
      this.error = '';
      this.emit();
      waiter.resolve(waiter.modelId);
    } catch (error) {
      if (this.wllamaLoadAbort === loadAbort) this.wllamaLoadAbort = null;
      if (this.wllama === engine) this.wllama = null;
      if (engine) {
        void engine.exit().catch(() => {});
      }
      if (this.loadWaiter !== waiter || !this.loading) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.handleInitFailure(detail);
    }
  }

  private async warmupLlamacpp(engine: Wllama, modelId: LlmModelId): Promise<void> {
    const stream = await engine.createChatCompletion({
      messages: [
        { role: 'system', content: composeLlmSystemPrompt(this.systemPrompt, modelId) },
        { role: 'user', content: 'Hello' },
      ],
      stream: true,
      max_tokens: 1,
      temperature: 0,
      top_k: 1,
      cache_prompt: true,
      ...(modelId === 'lfm3-1.7b' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
    });
    for await (const _chunk of stream as AsyncIterable<ChatCompletionChunk>) {
      // Consume the single warmup token so the prompt cache and WebGPU
      // pipelines are ready before the first Live turn.
    }
  }

  private handleWorkerMessage(message: Record<string, unknown>): void {
    const type = String(message.type ?? '');
    if (type === 'progress') {
      if (!this.loading || !this.loadWaiter?.spec) return;
      const phase = String(message.phase ?? '');
      const spec = this.loadWaiter.spec;
      const backend = this.loadWaiter.backend ?? 'wasm';
      if (phase === 'tokenizer') {
        this.status = `Preparing ${spec.label} tokenizer…`;
      } else if (phase === 'loading') {
        this.status = `Initializing ${spec.label} (${backend === 'webgpu' ? 'WebGPU' : 'WASM'})…`;
      } else if (phase === 'download') {
        const loaded = Number(message.loaded ?? 0);
        const total = Number(message.total ?? 0);
        if (loaded >= 0) this.loadedBytes = loaded;
        if (total > 0) this.totalBytes = total;
        if (total > 0) this.progress = Math.min(0.99, loaded / total);
        const pct = total > 0 ? Math.round(this.progress * 100) : 0;
        const sizes =
          total > 0
            ? ` (${(loaded / 1048576).toFixed(0)} / ${(total / 1048576).toFixed(0)} MB)`
            : '';
        this.status = `Downloading ${spec.label}… ${pct}%${sizes}`;
      }
      this.emit();
      return;
    }
    if (type === 'ready') {
      const waiter = this.loadWaiter;
      if (!waiter?.modelId || !waiter.spec) return;
      this.loadWaiter = null;
      this.loadPromise = null;
      this.loading = false;
      this.loaded = true;
      this.activeModelId = waiter.modelId;
      this.backend = message.backend === 'webgpu' ? 'webgpu' : 'wasm';
      this.progress = 1;
      this.loadedBytes = this.totalBytes;
      this.status = this.readyStatus(waiter.spec);
      this.error = '';
      this.emit();
      waiter.resolve(waiter.modelId);
      return;
    }
    if (type === 'delta') {
      const waiter = this.generateWaiter;
      if (!waiter || waiter.id !== Number(message.id ?? 0)) return;
      const last = this.messages[this.messages.length - 1];
      if (last?.role === 'assistant') {
        const filtered = waiter.stageFilter.push(String(message.text ?? ''));
        if (filtered) this.appendAssistantText(waiter, last, filtered);
      }
      return;
    }
    if (type === 'result') {
      const waiter = this.generateWaiter;
      if (!waiter || waiter.id !== Number(message.id ?? 0)) return;
      this.generateWaiter = null;
      const last = this.messages[this.messages.length - 1];
      if (last?.role === 'assistant') {
        const stageTail = waiter.stageFilter.finish();
        if (stageTail) this.appendAssistantText(waiter, last, stageTail);
        const tail = waiter.parser.finish();
        if (tail.emotions.length) {
          last.emotions = [...(last.emotions ?? []), ...tail.emotions];
        }
        if (tail.text) {
          last.content += tail.text;
          this.emit();
          waiter.onDelta?.(tail.text, last.content, last.emotions ?? []);
        }
        const rawFinal = stripStageDirections(String(message.text ?? '')).trim();
        const rawForHistory = rawFinal || waiter.rawText.trim();
        const parsed = rawForHistory
          ? parseLlmEmotionReply(rawForHistory)
          : { text: last.content.trim(), emotions: waiter.parser.emotions };
        const finalText = parsed.text;
        const streamed = last.content.trim();
        if (finalText && finalText !== streamed && finalText.startsWith(streamed)) {
          const suffix = finalText.slice(streamed.length);
          if (suffix) waiter.onDelta?.(suffix, finalText, parsed.emotions);
        }
        if (!finalText && !last.content.trim() && waiter.cancelled) {
          this.messages.pop();
        } else {
          last.content = finalText || last.content.trim();
          if (rawForHistory) last.rawContent = rawForHistory;
          last.emotions = parsed.emotions;
        }
      }
      this.generating = false;
      this.status = this.readyStatus(waiter.spec);
      this.error = '';
      this.finishCancelWait(waiter);
      this.emit();
      waiter.resolve(last?.role === 'assistant' ? last.content : '');
      return;
    }
    if (type === 'error') {
      const detail = String(message.message ?? 'Local LLM failed.');
      const context = String(message.context ?? '');
      if (context === 'generate') {
        const waiter = this.generateWaiter;
        const id = Number(message.id ?? 0);
        if (waiter && waiter.id === id) this.generateWaiter = null;
        const last = this.messages[this.messages.length - 1];
        if (last?.role === 'assistant' && !last.content.trim()) this.messages.pop();
        this.generating = false;
        this.error = detail;
        this.status = `Generation failed: ${detail}`;
        this.finishCancelWait(waiter);
        this.emit();
        waiter?.reject(new Error(detail));
        return;
      }
      this.handleInitFailure(detail);
    }
  }

  private appendAssistantText(
    waiter: GenerateWaiter,
    last: ConversationMessage,
    text: string,
  ): void {
    if (!text) return;
    waiter.rawText += text;
    const update = waiter.parser.push(text);
    if (update.emotions.length) {
      last.emotions = [...(last.emotions ?? []), ...update.emotions];
    }
    if (update.text) {
      last.content += update.text;
      this.emit();
      waiter.onDelta?.(update.text, last.content, last.emotions ?? []);
    } else if (update.emotions.length) {
      this.emit();
    }
  }

  private handleInitFailure(detail: string): void {
    const waiter = this.loadWaiter;
    this.loadWaiter = null;
    this.loadPromise = null;
    this.terminateWorker();
    this.loading = false;
    this.loaded = false;
    this.generating = false;
    this.activeModelId = null;
    this.backend = null;
    this.progress = 0;
    this.loadedBytes = 0;
    this.totalBytes = 0;
    this.error = detail;
    const label = waiter?.spec?.label ?? 'local LLM';
    this.status = `Could not load ${label}: ${detail}`;
    this.emit();
    waiter?.reject(new Error(detail));
  }

  private handleWorkerCrash(message: string): void {
    if (this.loading || this.loadWaiter) {
      this.handleInitFailure(message);
      return;
    }
    const waiter = this.generateWaiter;
    this.generateWaiter = null;
    this.terminateWorker(true);
    const last = this.messages[this.messages.length - 1];
    if (last?.role === 'assistant' && !last.content.trim()) this.messages.pop();
    this.loaded = false;
    this.generating = false;
    this.activeModelId = null;
    this.backend = null;
    this.error = message;
    this.status = `Local LLM stopped: ${message}`;
    this.finishCancelWait(waiter);
    this.emit();
    waiter?.reject(new Error(message));
  }

  private terminateWorker(graceful = false): void {
    if (!this.worker) return;
    const worker = this.worker;
    this.worker = null;
    worker.onmessage = null;
    worker.onerror = null;
    let terminated = false;
    const terminate = (): void => {
      if (terminated) return;
      terminated = true;
      try {
        worker.terminate();
      } catch {
        // Already terminated.
      }
    };
    if (graceful) {
      // Let the Worker release ONNX sessions and destroy its WebGPU device
      // before terminating. This is important on reload/model switch because
      // abrupt worker termination can leave VRAM allocated to the old driver
      // allocation until the browser reclaims it.
      let fallbackTimer = 0;
      const finish = (): void => {
        if (fallbackTimer) globalThis.clearTimeout(fallbackTimer);
        terminate();
      };
      worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
        if (event.data?.type === 'disposed') finish();
      };
      worker.onerror = finish;
      fallbackTimer = globalThis.setTimeout(finish, 1200) as unknown as number;
      try {
        worker.postMessage({ type: 'dispose' });
      } catch {
        finish();
      }
      return;
    }
    terminate();
  }

  private buildHistory(): LlmMessage[] {
    const history = this.messages.filter((message) => (message.rawContent ?? message.content).trim().length > 0);
    const recent = history.slice(-LLM_MAX_HISTORY_MESSAGES);
    return [
      { role: 'system', content: composeLlmSystemPrompt(this.systemPrompt, this.activeModelId) },
      ...recent.map((message) => ({
        role: message.role,
        content: message.rawContent ?? message.content,
      }) as LlmMessage),
    ];
  }

  generate(
    text: string,
    options: { onDelta?: (delta: string, fullText: string, emotions: LlmEmotionCue[]) => void } = {},
  ): Promise<string> {
    const hasEngine =
      this.backend === 'gemini'
        ? Boolean(this.geminiApiKey && this.activeModelId)
        : this.backend === 'llamacpp'
          ? Boolean(this.wllama && this.activeModelId)
          : Boolean(this.worker && this.activeModelId);
    if (!this.loaded || this.loading || !hasEngine || !this.activeModelId) {
      return Promise.reject(new Error('Load a local LLM model first.'));
    }
    if (this.generating) {
      if (this.cancelPromise) return this.cancelPromise.then(() => this.generate(text, options));
      return Promise.reject(new Error('The model is already generating a reply.'));
    }
    const prompt = text.trim();
    if (!prompt) return Promise.reject(new Error('Type a message first.'));
    const spec = getLlmModel(this.activeModelId);
    if (!spec) return Promise.reject(new Error('No active local LLM model.'));
    this.error = '';
    this.messages.push({ role: 'user', content: prompt });
    this.messages.push({ role: 'assistant', content: '', rawContent: '', emotions: [] });
    const id = ++this.generateSeq;
    this.generating = true;
    this.status = `Generating with ${spec.label} (${this.backendLabel()})…`;
    this.emit();
    const payload = this.buildHistory();
    return new Promise<string>((resolve, reject) => {
      this.generateWaiter = {
        id,
        resolve,
        reject,
        spec,
        onDelta: options.onDelta,
        parser: new LlmEmotionStreamParser(),
        stageFilter: new LlmStageDirectionFilter(),
        rawText: '',
      };
      if (this.backend === 'gemini') {
        void this.runGeminiGeneration(id, payload);
        return;
      }
      if (this.backend === 'llamacpp') {
        void this.runLlamacppGeneration(id, payload);
        return;
      }
      try {
        this.worker!.postMessage({
          type: 'generate',
          id,
          messages: payload,
          maxNewTokens: LLM_MAX_NEW_TOKENS,
        });
      } catch (error) {
        this.generateWaiter = null;
        this.generating = false;
        const detail = error instanceof Error ? error.message : String(error);
        this.error = detail;
        this.status = `Generation failed: ${detail}`;
        this.emit();
        reject(new Error(detail));
      }
    });
  }

  private async runGeminiGeneration(id: number, payload: LlmMessage[]): Promise<void> {
    const waiter = this.generateWaiter;
    if (!waiter || waiter.id !== id || !this.geminiApiKey) return;
    const controller = new AbortController();
    this.geminiAbort = controller;
    const started = performance.now();
    try {
      const result = await streamGeminiChat({
        apiKey: this.geminiApiKey,
        model: waiter.spec.apiModel ?? waiter.spec.id,
        messages: payload,
        maxTokens: LLM_MAX_NEW_TOKENS,
        signal: controller.signal,
        onDelta: (text) => {
          if (this.generateWaiter !== waiter) return;
          this.handleWorkerMessage({ type: 'delta', id, text });
        },
      });
      if (this.generateWaiter !== waiter) return;
      const stageTail = waiter.stageFilter.finish();
      if (stageTail) {
        const last = this.messages[this.messages.length - 1];
        if (last?.role === 'assistant') this.appendAssistantText(waiter, last, stageTail);
      }
      this.handleWorkerMessage({
        type: 'result',
        id,
        text: waiter.rawText || result.text,
        tokens: result.tokens,
        ms: result.ms || Math.round(performance.now() - started),
      });
    } catch (error) {
      if (this.generateWaiter !== waiter) return;
      if (waiter.cancelled || (error instanceof Error && error.name === 'AbortError')) {
        const stageTail = waiter.stageFilter.finish();
        if (stageTail) {
          const last = this.messages[this.messages.length - 1];
          if (last?.role === 'assistant') this.appendAssistantText(waiter, last, stageTail);
        }
        this.handleWorkerMessage({
          type: 'result',
          id,
          text: waiter.rawText,
          tokens: 0,
          ms: Math.round(performance.now() - started),
          cancelled: true,
        });
      } else {
        const detail = error instanceof Error ? error.message : String(error);
        this.handleWorkerMessage({ type: 'error', context: 'generate', id, message: detail });
      }
    } finally {
      if (this.geminiAbort === controller) this.geminiAbort = null;
    }
  }

  private async runLlamacppGeneration(id: number, payload: LlmMessage[]): Promise<void> {
    const waiter = this.generateWaiter;
    const engine = this.wllama;
    if (!waiter || waiter.id !== id || !engine) return;
    const controller = new AbortController();
    this.wllamaAbort = controller;
    const started = performance.now();
    let tokens = 0;
    try {
      const stream = await engine.createChatCompletion({
        messages: payload,
        stream: true,
        abortSignal: controller.signal,
        max_tokens: LLM_MAX_NEW_TOKENS,
        temperature: 0.1,
        top_k: 50,
        penalty_repeat: waiter.spec.id === 'lfm3-1.7b' ? 1.1 : 1.05,
        cache_prompt: true,
        ...(waiter.spec.id === 'lfm3-1.7b' ? { chat_template_kwargs: { enable_thinking: false } } : {}),
      });
      for await (const chunk of stream as AsyncIterable<ChatCompletionChunk>) {
        if (this.generateWaiter !== waiter) return;
        const delta = chunk.choices?.[0]?.delta?.content ?? '';
        if (delta) this.handleWorkerMessage({ type: 'delta', id, text: delta });
        if (chunk.usage?.completion_tokens) tokens = chunk.usage.completion_tokens;
      }
      if (this.generateWaiter !== waiter) return;
      const stageTail = waiter.stageFilter.finish();
      if (stageTail) {
        const last = this.messages[this.messages.length - 1];
        if (last?.role === 'assistant') this.appendAssistantText(waiter, last, stageTail);
      }
      this.handleWorkerMessage({
        type: 'result',
        id,
        text: waiter.rawText,
        tokens,
        ms: Math.round(performance.now() - started),
      });
    } catch (error) {
      if (this.generateWaiter !== waiter) return;
      if (waiter.cancelled || (error instanceof Error && error.name === 'AbortError')) {
        const stageTail = waiter.stageFilter.finish();
        if (stageTail) {
          const last = this.messages[this.messages.length - 1];
          if (last?.role === 'assistant') this.appendAssistantText(waiter, last, stageTail);
        }
        this.handleWorkerMessage({
          type: 'result',
          id,
          text: waiter.rawText,
          tokens,
          ms: Math.round(performance.now() - started),
          cancelled: true,
        });
      } else {
        const detail = error instanceof Error ? error.message : String(error);
        this.handleWorkerMessage({ type: 'error', context: 'generate', id, message: detail });
      }
    } finally {
      if (this.wllamaAbort === controller) this.wllamaAbort = null;
    }
  }

  /** Stop the in-flight generation without unloading the model. */
  cancelGeneration(): Promise<void> {
    const waiter = this.generateWaiter;
    const hasEngine = Boolean(
      this.worker ||
        (this.backend === 'llamacpp' && this.wllama) ||
        (this.backend === 'gemini' && this.geminiApiKey),
    );
    if (!this.generating || !waiter || !hasEngine) return Promise.resolve();
    if (waiter.cancelled) return this.cancelPromise ?? Promise.resolve();
    waiter.cancelled = true;
    const done = new Promise<void>((resolve) => {
      waiter.cancelSettled = resolve;
    });
    this.cancelPromise = done;
    this.status = `Stopping ${waiter.spec.label}…`;
    this.emit();
    if (this.backend === 'gemini') {
      const controller = this.geminiAbort;
      if (controller) controller.abort();
      else this.handleWorkerMessage({ type: 'result', id: waiter.id, text: waiter.rawText, tokens: 0, ms: 0, cancelled: true });
      return done;
    }
    if (this.backend === 'llamacpp') {
      const controller = this.wllamaAbort;
      if (controller) controller.abort();
      else this.handleWorkerMessage({ type: 'result', id: waiter.id, text: waiter.rawText, tokens: 0, ms: 0, cancelled: true });
      return done;
    }
    try {
      this.worker!.postMessage({ type: 'cancel', id: waiter.id });
    } catch {
      this.finishCancelWait(waiter);
    }
    return done;
  }

  private finishCancelWait(waiter: GenerateWaiter | null): void {
    if (!waiter?.cancelSettled) return;
    const settle = waiter.cancelSettled;
    waiter.cancelSettled = undefined;
    this.cancelPromise = null;
    settle();
  }

  /** Update the per-avatar persona; clears history if the persona changed. */
  setSystemPrompt(systemPrompt?: string): void {
    const next = systemPrompt?.trim() || undefined;
    if (next === this.systemPrompt) return;
    this.systemPrompt = next;
    if (this.messages.length > 0) this.messages = [];
    this.emit();
  }

  clearMessages(): void {
    this.messages = [];
    this.emit();
  }

  /** Clear chat history at the end of a Live conversation. */
  resetConversation(): void {
    this.messages = [];
    if (!this.loading && !this.generating && this.loaded) {
      this.error = '';
      const spec = this.activeModelId ? getLlmModel(this.activeModelId) : null;
      this.status = spec ? this.readyStatus(spec) : this.idleStatus();
    }
    this.emit();
  }

  unload(): void {
    if (this.loading) {
      const waiter = this.loadWaiter;
      this.loadWaiter = null;
      this.loadPromise = null;
      this.terminateWorker(true);
      this.geminiLoadAbort?.abort();
      this.geminiLoadAbort = null;
      void this.releaseLlamacpp();
      this.loading = false;
      this.loaded = false;
      this.generating = false;
      this.activeModelId = null;
      this.backend = null;
      this.progress = 0;
      this.loadedBytes = 0;
      this.totalBytes = 0;
      this.error = '';
      this.status = this.idleStatus();
      this.emit();
      waiter?.reject(new Error('Cancelled'));
      return;
    }
    if (!this.loaded && !this.generating) return;
    const waiter = this.generateWaiter;
    this.generateWaiter = null;
    this.terminateWorker();
    this.geminiAbort?.abort();
    this.geminiAbort = null;
    this.geminiLoadAbort?.abort();
    this.geminiLoadAbort = null;
    void this.releaseLlamacpp();
    const last = this.messages[this.messages.length - 1];
    if (last?.role === 'assistant' && !last.content.trim()) this.messages.pop();
    this.loading = false;
    this.loaded = false;
    this.generating = false;
    this.activeModelId = null;
    this.backend = null;
    this.progress = 0;
    this.loadedBytes = 0;
    this.totalBytes = 0;
    this.error = '';
    this.status = this.idleStatus();
    this.finishCancelWait(waiter);
    this.emit();
    waiter?.reject(new Error('Unloaded'));
  }

  dispose(): void {
    const loadWaiter = this.loadWaiter;
    const generateWaiter = this.generateWaiter;
    this.loadWaiter = null;
    this.loadPromise = null;
    this.generateWaiter = null;
    this.terminateWorker(true);
    this.geminiAbort?.abort();
    this.geminiAbort = null;
    this.geminiLoadAbort?.abort();
    this.geminiLoadAbort = null;
    void this.releaseLlamacpp();
    this.loading = false;
    this.loaded = false;
    this.generating = false;
    this.activeModelId = null;
    this.backend = null;
    this.finishCancelWait(generateWaiter);
    loadWaiter?.reject(new Error('Disposed'));
    generateWaiter?.reject(new Error('Disposed'));
  }
}
