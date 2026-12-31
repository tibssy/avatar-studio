/**
 * Browser client for the PocketTTS-100M ONNX players.
 *
 * Two model variants share the same streaming player:
 *  - `webgpu`: danyalmalik/Pocket-TTS-ONNX-WebGPU 4-bit graph (Alba + hosts
 *    all built-in voices and cloned voice-state `.safetensors` files),
 *  - `cpu`: KevinAHM/pocket-tts-onnx split int8 graph running on ONNX Runtime
 *    Web's WASM execution provider (all built-in and cloned voice states).
 *
 * The worker emits 1920-sample (80 ms @ 24 kHz) PCM frames (CPU may batch
 * frames). This player schedules audio gaplessly on Web Audio and drives the
 * non-native (audio-envelope) mouth animation from each played chunk.
 */
import {
  buildEnvelope,
  EMPTY_MOUTH,
  mouthFromEnvelope,
} from './ttsPlayback';
import type { TtsMouthShape, TtsStreamHandle, TtsStreamPushOptions } from './ttsPlayback';
import type { LlmEmotionTag } from './llm/emotionTags';
import {
  createVoiceFxChain,
  normalizeVoiceFx,
  normalizeVoiceFxParams,
  resolveVoiceFxParams,
  type VoiceFxChain,
  type VoiceFxId,
  type VoiceFxParams,
} from './voiceFx';

export type PocketWebGpuBackendRequest = 'auto' | 'webgpu' | 'wasm';
export type PocketTtsVariant = 'webgpu' | 'cpu';

export interface PocketWebGpuProgress {
  phase: 'download' | 'loading' | 'synthesize';
  loaded?: number;
  total?: number;
  text?: string;
}

export interface PocketWebGpuVoice {
  kind: 'alba' | 'builtin' | 'safetensors';
  /** Built-in voice name when kind === 'builtin'. */
  name?: string;
  url?: string;
  label?: string;
}

export interface PocketWebGpuSpeakOptions {
  backend?: PocketWebGpuBackendRequest;
  seed?: number;
  voice?: PocketWebGpuVoice;
  onProgress?: (progress: PocketWebGpuProgress) => void;
}

interface PocketChunkMessage {
  type: 'chunk';
  id: number;
  audio: Float32Array;
  sampleRate: number;
  chunkIndex: number;
  frameIndex: number;
  backend?: string;
  model?: string;
  voice?: string;
  eosLogit?: number;
}

interface PocketDoneMessage {
  type: 'done';
  id: number;
  frames: number;
  frameBudget: number;
  audioSeconds: number;
  elapsedMs: number;
  firstFrameMs: number | null;
  chunks: number;
  backend?: string;
  model?: string;
  voice?: string;
}

interface PocketReadyMessage {
  type: 'ready';
  backend: string;
  model: string;
  voice: string;
  sampleRate: number;
  loadMs?: Record<string, number>;
}

interface PlaybackSegment {
  startAt: number;
  endAt: number;
  duration: number;
  envelope: Float32Array;
  envelopeStep: number;
  seed: number;
  emotion?: LlmEmotionTag;
}

interface StreamQueueItem {
  text: string;
  emotion?: LlmEmotionTag;
}

interface ChunkMetric {
  index: number;
  samples: number;
  sampleRateHz: number;
  audioSeconds: number;
  receivedAtMs: number;
  scheduledAt: number;
}

interface PendingGenerate {
  onChunk: (message: PocketChunkMessage) => void;
  onDone: (message: PocketDoneMessage) => void;
  reject: (error: Error) => void;
}

export class PocketWebGpuPlayer {
  onStart?: () => void;
  onEnd?: () => void;

  private worker: Worker | null = null;
  private context: AudioContext | null = null;
  private sources: AudioBufferSourceNode[] = [];
  private lastScheduledSource: AudioBufferSourceNode | null = null;
  private lastSourceEnded = false;
  private streamDone = false;
  private segments: PlaybackSegment[] = [];
  private playbackStartedAt = 0;
  private nextStartAt = 0;
  private scheduledEndAt = 0;
  private active = false;
  private generation = 0;
  private ready = false;
  private backend = 'wasm';
  private model = 'pocket-tts-webgpu';
  private voice = 'alba';
  private readonly requestedBackend: PocketWebGpuBackendRequest;
  private readonly variant: PocketTtsVariant;
  private sampleRate = 24000;
  private loadPromise: Promise<void> | null = null;
  private loadWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private progressListener: ((progress: PocketWebGpuProgress) => void) | null = null;
  private pendingGenerate = new Map<number, PendingGenerate>();
  private nextRequestId = 1;
  private lastAudioParts: Float32Array[] = [];
  private lastAudioCombined: Float32Array | null = null;
  private lastChunkMetrics: ChunkMetric[] = [];
  private loadMetrics: Record<string, number> = {};
  private doneMetrics: PocketDoneMessage | null = null;
  private synthStartedAt = 0;
  private firstChunkObservedMs: number | null = null;
  private streamMode = false;
  private streamEndRequested = false;
  private streamBusy = false;
  private streamQueue: StreamQueueItem[] = [];
  private streamResolve: (() => void) | null = null;
  private streamReject: ((error: Error) => void) | null = null;
  private voiceFxId: VoiceFxId = 'none';
  private voiceFxParams: VoiceFxParams | null = null;
  private voiceFxChain: VoiceFxChain | null = null;
  private voiceFxChunks = 0;

  constructor(requestedBackend: PocketWebGpuBackendRequest = 'auto', variant: PocketTtsVariant = 'webgpu') {
    this.requestedBackend = requestedBackend;
    this.variant = variant;
    this.backend = variant === 'cpu' ? 'cpu' : 'wasm';
    this.model = variant === 'cpu' ? 'pocket-tts-cpu' : 'pocket-tts-webgpu';
  }

  get playing(): boolean {
    return this.active;
  }

  getBackend(): string {
    return this.backend;
  }

  getVariant(): PocketTtsVariant {
    return this.variant;
  }

  getModelLabel(): string {
    return this.variant === 'cpu' ? 'PocketTTS-100M CPU' : 'PocketTTS-100M';
  }

  setVoiceFx(effect: VoiceFxId | string, params?: unknown): VoiceFxId {
    const normalized = normalizeVoiceFx(effect);
    const nextParams = normalized === 'custom' ? normalizeVoiceFxParams(params) : null;
    const paramsChanged =
      JSON.stringify(nextParams) !== JSON.stringify(this.voiceFxParams);
    if (normalized !== this.voiceFxId || paramsChanged) {
      this.voiceFxId = normalized;
      this.voiceFxParams = nextParams;
      this.voiceFxChunks = 0;
      if (!this.active && this.sources.length === 0) this.disposeVoiceFx();
    }
    return this.voiceFxId;
  }

  getVoiceFx(): VoiceFxId {
    return this.voiceFxId;
  }

  private disposeVoiceFx(): void {
    const chain = this.voiceFxChain;
    this.voiceFxChain = null;
    chain?.disconnect();
  }

  private ensureVoiceFx(context: AudioContext): VoiceFxChain | null {
    if (this.voiceFxId === 'none') return null;
    const desired = resolveVoiceFxParams(this.voiceFxId, this.voiceFxParams ?? undefined);
    if (!desired) return null;
    if (
      this.voiceFxChain &&
      (this.voiceFxChain.effect !== this.voiceFxId ||
        JSON.stringify(this.voiceFxChain.params) !== JSON.stringify(desired))
    ) {
      // Keep an in-flight chain alive until its scheduled sources finish.
      if (this.active || this.sources.length > 0) return this.voiceFxChain;
      this.disposeVoiceFx();
    }
    if (!this.voiceFxChain) {
      this.voiceFxChain = createVoiceFxChain(context, this.voiceFxId, this.voiceFxParams ?? undefined);
    }
    return this.voiceFxChain;
  }

  private voiceLabel(voice: PocketWebGpuVoice): string {
    if (voice.label) return voice.label;
    if (voice.kind === 'safetensors') return 'cloned';
    if (voice.kind === 'builtin') return voice.name || 'alba';
    return 'alba';
  }

  private ensureContext(): AudioContext {
    if (!this.context) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) throw new Error('Web Audio is not available in this browser.');
      this.context = new Ctor({ sampleRate: 24000 });
    }
    return this.context;
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = this.variant === 'cpu'
        ? new Worker(new URL('./pocket/pocketCpuWorker.ts', import.meta.url), { type: 'module' })
        : new Worker(new URL('./pocket/pocketWebgpuWorker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
        this.handleWorkerMessage(event.data);
      };
      this.worker.onerror = (event) => {
        const error = new Error(
          event.message || `PocketTTS ${this.variant === 'cpu' ? 'CPU' : 'WebGPU'} worker crashed.`,
        );
        if (this.loadWaiter) {
          this.loadWaiter.reject(error);
          this.loadWaiter = null;
        }
        this.loadPromise = null;
        for (const pending of this.pendingGenerate.values()) pending.reject(error);
        this.pendingGenerate.clear();
      };
    }
    return this.worker;
  }

  private handleWorkerMessage(message: Record<string, unknown>): void {
    const type = message.type as string;
    if (type === 'progress') {
      this.progressListener?.({
        phase: 'download',
        loaded: Number(message.loaded),
        total: Number(message.total),
      });
      return;
    }
    if (type === 'status') {
      if (typeof message.id === 'number') {
        const pending = this.pendingGenerate.get(message.id);
        if (pending) {
          this.progressListener?.({
            phase: 'synthesize',
            text: typeof message.text === 'string' ? message.text : undefined,
          });
        }
      } else {
        this.progressListener?.({
          phase: String(message.phase) === 'download' ? 'download' : 'loading',
          text: typeof message.text === 'string' ? message.text : undefined,
        });
      }
      return;
    }
    if (type === 'ready') {
      const ready = message as unknown as PocketReadyMessage;
      this.ready = true;
      this.backend = ready.backend ?? 'wasm';
      this.model = ready.model ?? this.model;
      this.voice = ready.voice ?? 'alba';
      if (Number.isFinite(ready.sampleRate)) this.sampleRate = Number(ready.sampleRate);
      if (ready.loadMs) this.loadMetrics = ready.loadMs;
      const waiter = this.loadWaiter;
      this.loadWaiter = null;
      this.loadPromise = null;
      waiter?.resolve();
      return;
    }
    if (type === 'chunk') {
      const chunk = message as unknown as PocketChunkMessage;
      const pending = this.pendingGenerate.get(chunk.id);
      if (!pending) return;
      pending.onChunk(chunk);
      return;
    }
    if (type === 'done') {
      const done = message as unknown as PocketDoneMessage;
      const pending = this.pendingGenerate.get(done.id);
      if (!pending) return;
      this.pendingGenerate.delete(done.id);
      pending.onDone(done);
      return;
    }
    if (type === 'error') {
      const error = new Error(
        String(message.message ?? `PocketTTS ${this.variant === 'cpu' ? 'CPU' : 'WebGPU'} worker error.`),
      );
      if (message.requestType === 'load' || message.id === undefined) {
        const waiter = this.loadWaiter;
        this.loadWaiter = null;
        this.loadPromise = null;
        waiter?.reject(error);
        return;
      }
      const id = Number(message.id);
      const pending = this.pendingGenerate.get(id);
      if (pending) {
        this.pendingGenerate.delete(id);
        pending.reject(error);
      }
    }
  }

  private async ensureLoaded(
    backend: PocketWebGpuBackendRequest,
    onProgress?: (progress: PocketWebGpuProgress) => void,
  ): Promise<void> {
    this.progressListener = onProgress ?? null;
    if (this.ready) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const worker = this.ensureWorker();
      await new Promise<void>((resolve, reject) => {
        this.loadWaiter = { resolve, reject };
        worker.postMessage({ type: 'load', backend: backend === 'auto' ? this.requestedBackend : backend });
      });
    })();
    try {
      await this.loadPromise;
    } catch (error) {
      this.loadPromise = null;
      this.ready = false;
      throw error;
    }
  }

  /** Start downloading/loading the TTS model without starting playback. */
  preload(options: PocketWebGpuSpeakOptions = {}): Promise<void> {
    return this.ensureLoaded(options.backend ?? this.requestedBackend, options.onProgress);
  }

  private resetDebug(): void {
    this.lastAudioParts = [];
    this.lastAudioCombined = null;
    this.lastChunkMetrics = [];
    this.doneMetrics = null;
    this.firstChunkObservedMs = null;
  }

  private handleChunk(
    message: PocketChunkMessage,
    context: AudioContext,
    token: number,
    emotion?: LlmEmotionTag,
  ): void {
    if (token !== this.generation) return;
    const samples = message.audio;
    if (!samples || samples.length === 0) return;
    const sampleRate = message.sampleRate || this.sampleRate || 24000;
    this.sampleRate = sampleRate;
    const audioBuffer = context.createBuffer(1, samples.length, sampleRate);
    audioBuffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    const fx = this.ensureVoiceFx(context);
    // The chain's output already feeds context.destination; sources must enter
    // through its input so they actually pass through the effect nodes.
    source.connect(fx?.input ?? context.destination);
    if (fx) this.voiceFxChunks += 1;
    const now = context.currentTime;
    const first = this.segments.length === 0;
    const when = first ? now + 0.04 : Math.max(this.nextStartAt, now + 0.025);
    const duration = audioBuffer.duration;
    if (first) this.playbackStartedAt = when;
    this.nextStartAt = when + duration;
    this.scheduledEndAt = Math.max(this.scheduledEndAt, when + duration);
    const { envelope, step } = buildEnvelope(samples, sampleRate);
    this.segments.push({
      startAt: when,
      endAt: when + duration,
      duration,
      envelope,
      envelopeStep: step,
      seed: this.segments.length + 1,
      ...(emotion ? { emotion } : {}),
    });
    this.sources.push(source);
    this.lastScheduledSource = source;
    this.lastSourceEnded = false;
    this.active = true;
    if (message.backend) this.backend = message.backend;
    if (message.model) this.model = message.model;
    if (message.voice) this.voice = message.voice;
    const receivedAtMs = Math.round(performance.now() - this.synthStartedAt);
    if (this.firstChunkObservedMs === null) this.firstChunkObservedMs = receivedAtMs;
    this.lastChunkMetrics.push({
      index: Number(message.frameIndex ?? this.lastChunkMetrics.length),
      samples: samples.length,
      sampleRateHz: sampleRate,
      audioSeconds: duration,
      receivedAtMs,
      scheduledAt: when,
    });
    this.lastAudioParts.push(samples.slice());
    source.onended = () => {
      if (source !== this.lastScheduledSource) return;
      this.lastSourceEnded = true;
      if (this.streamMode) {
        this.maybeFinishStream(token);
        return;
      }
      if (this.streamDone) this.finishPlayback(token);
    };
    source.start(when);
    if (first) this.onStart?.();
  }

  private finishPlayback(token: number): void {
    if (token !== this.generation) return;
    if (!this.streamDone || !this.lastSourceEnded) return;
    if (!this.active) return;
    this.active = false;
    this.segments = [];
    this.lastScheduledSource = null;
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    this.sources = [];
    this.onEnd?.();
  }

  startSpeechStream(options: PocketWebGpuSpeakOptions = {}): TtsStreamHandle {
    this.stop();
    const token = ++this.generation;
    const voice = options.voice ?? { kind: 'builtin' as const, name: 'alba' };
    this.voice = this.voiceLabel(voice);
    this.streamMode = true;
    this.streamEndRequested = false;
    this.streamBusy = false;
    this.streamQueue = [];
    this.resetDebug();
    this.streamDone = false;
    this.lastScheduledSource = null;
    this.lastSourceEnded = false;
    this.synthStartedAt = performance.now();
    const done = new Promise<void>((resolve, reject) => {
      this.streamResolve = resolve;
      this.streamReject = reject;
    });
    const fail = (error: unknown): void => {
      if (token !== this.generation || !this.streamMode) return;
      this.streamMode = false;
      this.streamEndRequested = false;
      this.streamBusy = false;
      this.streamQueue = [];
      const reject = this.streamReject;
      this.streamResolve = null;
      this.streamReject = null;
      this.stopSource();
      reject?.(error instanceof Error ? error : new Error(String(error)));
    };
    const pump = async (): Promise<void> => {
      if (token !== this.generation || !this.streamMode || this.streamBusy) return;
      const item = this.streamQueue.shift();
      if (!item) {
        this.maybeFinishStream(token);
        return;
      }
      const text = item.text;
      this.streamBusy = true;
      try {
        const context = this.ensureContext();
        const resume = context.state === 'suspended' ? context.resume() : Promise.resolve();
        await this.ensureLoaded(options.backend ?? this.requestedBackend, options.onProgress);
        if (token !== this.generation || !this.streamMode) return;
        await resume;
        if (token !== this.generation || !this.streamMode) return;
        const audioContext = this.ensureContext();
        if (audioContext.state === 'suspended') await audioContext.resume();
        if (token !== this.generation || !this.streamMode) return;
        await new Promise<void>((resolve, reject) => {
          const worker = this.ensureWorker();
          const id = this.nextRequestId++;
          this.pendingGenerate.set(id, {
            onChunk: (message) => {
              if (token !== this.generation || !this.streamMode) return;
              this.handleChunk(message, audioContext, token, item.emotion);
            },
            onDone: (detail) => {
              if (token !== this.generation || !this.streamMode) {
                resolve();
                return;
              }
              this.doneMetrics = detail;
              if (detail.backend) this.backend = detail.backend;
              if (detail.voice) this.voice = detail.voice;
              resolve();
            },
            reject,
          });
          worker.postMessage({
            type: 'generate',
            id,
            text,
            seed: options.seed ?? 7,
            voice,
          });
        });
        if (token !== this.generation || !this.streamMode) return;
        this.streamBusy = false;
        void pump();
      } catch (error) {
        if (token !== this.generation || !this.streamMode) return;
        fail(error);
      }
    };
    return {
      push: (text: string, pushOptions: TtsStreamPushOptions = {}) => {
        if (token !== this.generation || !this.streamMode) return;
        const trimmed = text.trim();
        if (!trimmed) return;
        this.streamQueue.push({ text: trimmed, emotion: pushOptions.emotion });
        void pump();
      },
      end: () => {
        if (token !== this.generation || !this.streamMode) return;
        this.streamEndRequested = true;
        void pump();
      },
      cancel: () => {
        if (token === this.generation) this.stop();
      },
      done,
    };
  }

  private maybeFinishStream(token: number): void {
    if (token !== this.generation || !this.streamMode) return;
    if (!this.streamEndRequested || this.streamBusy || this.streamQueue.length > 0) return;
    if (this.lastScheduledSource && !this.lastSourceEnded) return;
    this.streamMode = false;
    this.streamEndRequested = false;
    this.streamBusy = false;
    this.streamQueue = [];
    this.active = false;
    this.segments = [];
    this.lastScheduledSource = null;
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    this.sources = [];
    const resolve = this.streamResolve;
    this.streamResolve = null;
    this.streamReject = null;
    resolve?.();
    this.onEnd?.();
  }

  async speak(text: string, options: PocketWebGpuSpeakOptions = {}): Promise<void> {
    this.stop();
    this.voice = options.voice ? this.voiceLabel(options.voice) : 'alba';
    const token = ++this.generation;
    const context = this.ensureContext();
    const resume = context.state === 'suspended' ? context.resume() : Promise.resolve();
    try {
      await this.ensureLoaded(options.backend ?? this.requestedBackend, options.onProgress);
      if (token !== this.generation) return;
      await resume;
      if (token !== this.generation) return;
      const audioContext = this.ensureContext();
      if (audioContext.state === 'suspended') await audioContext.resume();
      if (token !== this.generation) return;
      this.resetDebug();
      this.streamDone = false;
      this.lastScheduledSource = null;
      this.lastSourceEnded = false;
      this.synthStartedAt = performance.now();
      await new Promise<void>((resolve, reject) => {
        const worker = this.ensureWorker();
        const id = this.nextRequestId++;
        this.pendingGenerate.set(id, {
          onChunk: (message) => {
            if (token !== this.generation) return;
            this.handleChunk(message, audioContext, token);
          },
          onDone: (done) => {
            if (token !== this.generation) {
              resolve();
              return;
            }
            this.doneMetrics = done;
            this.streamDone = true;
            if (done.backend) this.backend = done.backend;
            if (done.voice) this.voice = done.voice;
            resolve();
            if (this.lastScheduledSource) {
              if (this.lastSourceEnded) this.finishPlayback(token);
            } else {
              this.active = false;
            }
          },
          reject,
        });
        worker.postMessage({
          type: 'generate',
          id,
          text,
          seed: options.seed ?? 7,
          voice: options.voice ?? { kind: 'builtin', name: 'alba' },
        });
      });
    } catch (error) {
      if (token !== this.generation) return;
      this.stopSource();
      throw error;
    }
  }

  private segmentAt(time: number): PlaybackSegment | null {
    for (const segment of this.segments) {
      if (time >= segment.startAt && time < segment.endAt) return segment;
    }
    return null;
  }

  private stopSource(): void {
    const sources = this.sources;
    this.sources = [];
    this.lastScheduledSource = null;
    this.lastSourceEnded = false;
    this.segments = [];
    this.active = false;
    this.streamDone = false;
    for (const source of sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // May not have started yet.
      }
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
  }

  stop(): void {
    this.generation += 1;
    this.progressListener = null;
    if (this.variant === 'cpu' && this.worker) {
      for (const id of this.pendingGenerate.keys()) {
        this.worker.postMessage({ type: 'cancel', id });
      }
    }
    for (const pending of this.pendingGenerate.values()) pending.reject(new Error('PocketTTS request cancelled.'));
    this.pendingGenerate.clear();
    this.stopSource();
    this.streamMode = false;
    this.streamEndRequested = false;
    this.streamBusy = false;
    this.streamQueue = [];
    const resolve = this.streamResolve;
    this.streamResolve = null;
    this.streamReject = null;
    resolve?.();
  }

  sampleMouth(): TtsMouthShape {
    if (!this.active || !this.context) return { ...EMPTY_MOUTH };
    const latency = this.context.outputLatency || 0;
    const time = this.context.currentTime - latency;
    const segment = this.segmentAt(time);
    if (!segment) return { ...EMPTY_MOUTH };
    const local = time - segment.startAt;
    const frame = Math.min(segment.envelope.length - 1, Math.max(0, Math.floor(local / segment.envelopeStep)));
    return mouthFromEnvelope(segment.envelope[frame] ?? 0, local, segment.seed);
  }

  /** Emotion cue of the audio segment currently playing, synchronized to output latency. */
  sampleEmotion(): LlmEmotionTag | null {
    if (!this.active || !this.context) return null;
    const latency = this.context.outputLatency || 0;
    const time = this.context.currentTime - latency;
    return this.segmentAt(time)?.emotion ?? null;
  }

  getDebugState(): Record<string, unknown> {
    const time = this.context ? this.context.currentTime - this.playbackStartedAt : -1;
    const audioSeconds = this.lastAudioParts.reduce((sum, part) => sum + part.length, 0) / this.sampleRate;
    const metrics = this.doneMetrics
      ? {
          ...this.doneMetrics,
          firstChunkObservedMs: this.firstChunkObservedMs,
          chunksReceived: this.lastChunkMetrics.length,
          audioSeconds,
          loadMs: this.loadMetrics,
        }
      : {
          audioSeconds,
          chunksReceived: this.lastChunkMetrics.length,
          loadMs: this.loadMetrics,
        };
    return {
      ready: this.ready,
      loading: Boolean(this.loadPromise) && !this.ready,
      engine: this.variant === 'cpu' ? 'pocket-tts-cpu-onnx' : 'pocket-tts-webgpu-onnx',
      variant: this.variant,
      backend: this.backend,
      model: this.model,
      modelLabel: this.getModelLabel(),
      voice: this.voice,
      voiceFx: this.voiceFxId,
      voiceFxParams: this.voiceFxParams ? { ...this.voiceFxParams } : null,
      voiceFxActive: this.voiceFxChain?.effect ?? 'none',
      voiceFxNodes: this.voiceFxChain?.nodeCount ?? 0,
      voiceFxChunks: this.voiceFxChunks,
      active: this.active,
      time,
      duration: Math.max(0, this.scheduledEndAt - this.playbackStartedAt),
      audioSeconds,
      loadMs: this.loadMetrics,
      metrics,
      chunks: this.lastChunkMetrics,
      sampleRate: this.sampleRate,
    };
  }

  getLastAudio(): Float32Array | null {
    if (this.lastAudioCombined) return this.lastAudioCombined;
    if (!this.lastAudioParts.length) return null;
    const total = this.lastAudioParts.reduce((sum, part) => sum + part.length, 0);
    const out = new Float32Array(total);
    let offset = 0;
    for (const part of this.lastAudioParts) {
      out.set(part, offset);
      offset += part.length;
    }
    this.lastAudioCombined = out;
    return out;
  }

  getLastSampleRate(): number {
    return this.sampleRate;
  }

  dispose(): void {
    this.stop();
    this.disposeVoiceFx();
    this.voiceFxChunks = 0;
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    this.loadPromise = null;
    this.loadWaiter = null;
    this.pendingGenerate.clear();
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
  }
}
