/**
 * Local on-device LLM client backed by Transformers.js + Liquid AI LFM ONNX
 * models hosted on Hugging Face. Runs model loading and generation in a
 * dedicated module Worker; WebGPU is preferred, with a WASM fallback.
 */
import {
  LlmEmotionStreamParser,
  parseLlmEmotionReply,
  type LlmEmotionCue,
} from './emotionTags';
import {
  DEFAULT_LLM_MODEL_ID,
  FALLBACK_LLM_MODEL_ID,
  LLM_MAX_HISTORY_MESSAGES,
  LLM_MAX_NEW_TOKENS,
  composeLlmSystemPrompt,
  createEmptyLlmState,
  getLlmModel,
  isLlmModelId,
  type LlmBackend,
  type LlmBackendRequest,
  type LlmMessage,
  type LlmModelId,
  type LlmModelSpec,
  type LlmState,
  type LlmVisibleMessage,
} from './protocol';

export type { LlmState } from './protocol';

interface LlmClientOptions {
  assetBase: string;
  /** Optional Hugging Face-compatible host override (default: https://huggingface.co/). */
  remoteHost?: string;
  modelId?: string;
  backend?: LlmBackendRequest;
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
  private readonly systemPrompt?: string;
  private readonly explicitModel: boolean;
  private readonly capabilityPromise: Promise<void>;
  private readonly onUpdate?: (state: LlmState) => void;

  private worker: Worker | null = null;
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
    this.systemPrompt = options.systemPrompt?.trim() || undefined;
    this.explicitModel = typeof options.modelId === 'string' && isLlmModelId(options.modelId);
    this.modelId = this.explicitModel && options.modelId && isLlmModelId(options.modelId)
      ? options.modelId
      : DEFAULT_LLM_MODEL_ID;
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
    if (!usable && !this.explicitModel && this.modelId === DEFAULT_LLM_MODEL_ID) {
      this.modelId = FALLBACK_LLM_MODEL_ID;
    }
    if (!this.loading) this.status = this.idleStatus();
    this.emit();
  }

  private idleStatus(): string {
    if (this.hasWebGpu === null) return 'Detecting WebGPU…';
    if (!this.hasWebGpu && this.modelId !== FALLBACK_LLM_MODEL_ID) {
      const fallback = getLlmModel(FALLBACK_LLM_MODEL_ID);
      return `WebGPU unavailable — loading will use the ${fallback?.label ?? 'LFM2.5-350M'} fallback`;
    }
    return 'Model loads from Hugging Face on first use.';
  }

  private readyStatus(spec: LlmModelSpec): string {
    return `Ready · ${spec.label} · ${this.backend === 'webgpu' ? 'WebGPU' : 'WASM'}`;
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
    this.status = 'Checking WebGPU…';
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
    await this.capabilityPromise;
    if (this.loadWaiter !== waiter || !this.loading) return;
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
        const delta = String(message.text ?? '');
        waiter.rawText += delta;
        const update = waiter.parser.push(delta);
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
      return;
    }
    if (type === 'result') {
      const waiter = this.generateWaiter;
      if (!waiter || waiter.id !== Number(message.id ?? 0)) return;
      this.generateWaiter = null;
      const last = this.messages[this.messages.length - 1];
      if (last?.role === 'assistant') {
        const tail = waiter.parser.finish();
        if (tail.emotions.length) {
          last.emotions = [...(last.emotions ?? []), ...tail.emotions];
        }
        if (tail.text) {
          last.content += tail.text;
          this.emit();
          waiter.onDelta?.(tail.text, last.content, last.emotions ?? []);
        }
        const rawFinal = String(message.text ?? '').trim();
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
    if (!this.loaded || this.loading || !this.worker || !this.activeModelId) {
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
    this.status = `Generating with ${spec.label} (${this.backend === 'webgpu' ? 'WebGPU' : 'WASM'})…`;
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
        rawText: '',
      };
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

  /** Stop the in-flight generation without unloading the model. */
  cancelGeneration(): Promise<void> {
    const waiter = this.generateWaiter;
    if (!this.generating || !waiter || !this.worker) return Promise.resolve();
    if (waiter.cancelled) return this.cancelPromise ?? Promise.resolve();
    waiter.cancelled = true;
    const done = new Promise<void>((resolve) => {
      waiter.cancelSettled = resolve;
    });
    this.cancelPromise = done;
    this.status = `Stopping ${waiter.spec.label}…`;
    this.emit();
    try {
      this.worker.postMessage({ type: 'cancel', id: waiter.id });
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
