import type { LlmEmotionTag } from './llm/emotionTags';

/**
 * Browser client for the official MediaPipe Tasks Text-to-Speech task.
 *
 * The WASM model and streaming synthesis run in a dedicated Worker so lip-sync
 * animation and controls stay smooth while PocketTTS/Phonon/Kokoro produce
 * audio. The main thread only schedules streamed 24 kHz PCM chunks on Web Audio
 * and drives the avatar's non-native (audio-envelope) mouth animation.
 */
export interface TtsMouthShape {
  jawOpen: number;
  mouthClose: number;
  mouthFunnel: number;
  mouthPucker: number;
  mouthStretchLeft: number;
  mouthStretchRight: number;
  mouthUpperUpLeft: number;
  mouthUpperUpRight: number;
  mouthLowerDownLeft: number;
  mouthLowerDownRight: number;
  mouthPressLeft: number;
  mouthPressRight: number;
}

export type MediaPipeModel = 'kokoro' | 'phonon' | 'pocket';
export type MediaPipeDelegate = 'auto' | 'gpu' | 'cpu';

export interface MediaPipeProgress {
  phase: 'download' | 'loading' | 'synthesize';
  loaded?: number;
  total?: number;
  text?: string;
}

export interface MediaPipeSpeakOptions {
  voice?: string;
  delegate?: MediaPipeDelegate;
  onProgress?: (progress: MediaPipeProgress) => void;
}

export interface TtsStreamPushOptions {
  /** Emotion cue synchronized to the start of this text segment's audio. */
  emotion?: LlmEmotionTag;
}

/** Incremental text input for a single spoken response (streamed LLM output). */
export interface TtsStreamHandle {
  push(text: string, options?: TtsStreamPushOptions): void;
  end(): void;
  cancel(): void;
  readonly done: Promise<void>;
}

interface StreamQueueItem {
  text: string;
  emotion?: LlmEmotionTag;
}

const MODEL_LABELS: Record<MediaPipeModel, string> = {
  kokoro: 'Kokoro-82M',
  phonon: 'Phonon-31M',
  pocket: 'PocketTTS-100M',
};

export const EMPTY_MOUTH: TtsMouthShape = {
  jawOpen: 0,
  mouthClose: 0,
  mouthFunnel: 0,
  mouthPucker: 0,
  mouthStretchLeft: 0,
  mouthStretchRight: 0,
  mouthUpperUpLeft: 0,
  mouthUpperUpRight: 0,
  mouthLowerDownLeft: 0,
  mouthLowerDownRight: 0,
  mouthPressLeft: 0,
  mouthPressRight: 0,
};

interface MediaPipeTtsChunk {
  samples: Float32Array;
  sampleRateHz?: number;
  chunkIndex?: number;
  isFinal?: boolean;
  wordTimestamps?: unknown[];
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

interface ChunkMetric {
  index: number;
  samples: number;
  sampleRateHz: number;
  audioSeconds: number;
  receivedAtMs: number;
  isFinal: boolean;
  wordTimestamps: number;
  scheduledAt: number;
}

interface LoadMetrics {
  moduleImportMs?: number;
  filesetMs?: number;
  downloadMs?: number;
  engineInitMs?: number;
  totalLoadMs?: number;
  [key: string]: number | undefined;
}

interface WorkerDoneMetrics {
  synthTotalMs: number;
  firstChunkMs?: number;
  chunks: number;
  wordTimestampCount: number;
  audioSeconds: number;
  backend: string;
  model: MediaPipeModel;
  loadMetrics?: LoadMetrics;
}

interface PendingGenerate {
  onChunk: (chunk: MediaPipeTtsChunk) => void;
  resolve: (metrics: WorkerDoneMetrics) => void;
  reject: (error: Error) => void;
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

export function buildEnvelope(samples: Float32Array, sampleRate: number): { envelope: Float32Array; step: number } {
  const step = Math.max(0.005, 320 / Math.max(8000, sampleRate));
  const frameSamples = Math.max(1, Math.round(step * sampleRate));
  const halfWindow = Math.max(1, Math.round(sampleRate * 0.02));
  const frames = Math.max(1, Math.ceil(samples.length / frameSamples));
  const envelope = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    const center = frame * frameSamples;
    const from = Math.max(0, center - halfWindow);
    const to = Math.min(samples.length, center + halfWindow);
    let sum = 0;
    for (let i = from; i < to; i += 1) sum += samples[i] * samples[i];
    const rms = to > from ? Math.sqrt(sum / (to - from)) : 0;
    // Speech RMS sits around 0.03–0.16; map it to an open-mouth amount.
    envelope[frame] = clamp01((rms - 0.008) / 0.105);
  }
  return { envelope, step };
}

export function mouthFromEnvelope(level: number, time: number, seed: number): TtsMouthShape {
  if (level <= 0.03) return { ...EMPTY_MOUTH };
  // No native phonemes are exposed by MediaPipe TTS, so vary the mouth shape
  // deterministically at syllable rate while the audio envelope drives jaw
  // opening. This keeps lip sync visibly active without claiming exact
  // phoneme alignment.
  const cycle = (time * 4.6 + seed * 0.37) % 3;
  const round = cycle < 0.75 ? 0 : cycle < 1.5 ? 1.25 : cycle < 2.2 ? 0.55 : 1.6;
  const open = clamp01(level * 0.62);
  return {
    jawOpen: open,
    mouthClose: clamp01(level * 0.28),
    mouthFunnel: clamp01(open * 0.34 * round),
    mouthPucker: clamp01(open * 0.55 * round),
    mouthStretchLeft: clamp01(open * 0.28 * (1.8 - round)),
    mouthStretchRight: clamp01(open * 0.28 * (1.8 - round)),
    mouthUpperUpLeft: clamp01(open * 0.12),
    mouthUpperUpRight: clamp01(open * 0.12),
    mouthLowerDownLeft: clamp01(open * 0.34),
    mouthLowerDownRight: clamp01(open * 0.34),
    mouthPressLeft: 0,
    mouthPressRight: 0,
  };
}

export class MediaPipePlayer {
  onStart?: () => void;
  onEnd?: () => void;

  private worker: Worker | null = null;
  private context: AudioContext | null = null;
  private sources: AudioBufferSourceNode[] = [];
  private lastSource: AudioBufferSourceNode | null = null;
  private segments: PlaybackSegment[] = [];
  private playbackStartedAt = 0;
  private nextStartAt = 0;
  private scheduledEndAt = 0;
  private active = false;
  private generation = 0;
  private ready = false;
  private loading: Promise<void> | null = null;
  private loadWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private backend = 'cpu';
  private model: MediaPipeModel;
  private progressListener: ((progress: MediaPipeProgress) => void) | null = null;
  private pendingGenerate = new Map<number, PendingGenerate>();
  private nextRequestId = 1;
  private voiceIds: string[] = [];
  private lastAudioParts: Float32Array[] = [];
  private lastAudioCombined: Float32Array | null = null;
  private lastSampleRate = 24000;
  private lastVoice = 'am_michael';
  private lastChunkMetrics: ChunkMetric[] = [];
  private loadMetrics: LoadMetrics = {};
  private speakMetrics: Record<string, unknown> = {};
  private streamMode = false;
  private streamEndRequested = false;
  private streamBusy = false;
  private streamQueue: StreamQueueItem[] = [];
  private streamResolve: (() => void) | null = null;
  private streamReject: ((error: Error) => void) | null = null;

  constructor(
    model: MediaPipeModel = 'kokoro',
    private readonly requestedDelegate: MediaPipeDelegate = 'auto',
    private readonly requestedVoice = 'am_michael',
  ) {
    this.model = model;
    this.lastVoice = requestedVoice;
  }

  get playing(): boolean {
    return this.active;
  }

  getBackend(): string {
    return `mediapipe-${this.backend}`;
  }

  getModelLabel(): string {
    return MODEL_LABELS[this.model];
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
      this.worker = new Worker(new URL('./mediapipe/mediapipeWorker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
        this.handleWorkerMessage(event.data);
      };
      this.worker.onerror = (event) => {
        const error = new Error(event.message || 'MediaPipe TTS worker crashed.');
        const waiter = this.loadWaiter;
        this.loadWaiter = null;
        this.loading = null;
        waiter?.reject(error);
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
      const phase = String(message.phase) === 'download' ? 'download' : 'loading';
      this.progressListener?.({
        phase,
        text: typeof message.text === 'string' ? message.text : undefined,
      });
      return;
    }
    if (type === 'ready') {
      this.ready = true;
      this.loading = null;
      this.backend = String(message.backend ?? 'cpu');
      if (typeof message.model === 'string' && message.model in MODEL_LABELS) {
        this.model = message.model as MediaPipeModel;
      }
      if (Array.isArray(message.voiceIds)) {
        this.voiceIds = message.voiceIds.map((voice) => String(voice));
      }
      this.loadMetrics = (message.loadMs as LoadMetrics | undefined) ?? {};
      const waiter = this.loadWaiter;
      this.loadWaiter = null;
      waiter?.resolve();
      return;
    }
    if (type === 'chunk') {
      const id = Number(message.id);
      const pending = this.pendingGenerate.get(id);
      if (!pending) return;
      const wordTimestampCount = Number(message.wordTimestampCount ?? 0);
      pending.onChunk({
        samples: message.audio as Float32Array,
        sampleRateHz: Number(message.sampleRateHz ?? 24000),
        chunkIndex: Number(message.chunkIndex ?? 0),
        isFinal: Boolean(message.isFinal),
        wordTimestamps: Array.from({ length: wordTimestampCount }),
      });
      return;
    }
    if (type === 'done') {
      const id = Number(message.id);
      const pending = this.pendingGenerate.get(id);
      if (!pending) return;
      this.pendingGenerate.delete(id);
      pending.resolve(message.metrics as WorkerDoneMetrics);
      return;
    }
    if (type === 'error') {
      const error = new Error(String(message.message ?? 'MediaPipe TTS worker error.'));
      if (message.requestType === 'load' || message.id === undefined) {
        const waiter = this.loadWaiter;
        this.loadWaiter = null;
        this.loading = null;
        this.ready = false;
        waiter?.reject(error);
        return;
      }
      const pending = this.pendingGenerate.get(Number(message.id));
      if (pending) {
        this.pendingGenerate.delete(Number(message.id));
        pending.reject(error);
      }
    }
  }

  private emitProgress(progress: MediaPipeProgress): void {
    this.progressListener?.(progress);
  }

  private async ensureLoaded(
    delegate: MediaPipeDelegate,
    onProgress?: (progress: MediaPipeProgress) => void,
  ): Promise<void> {
    this.progressListener = onProgress ?? null;
    if (this.ready) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const worker = this.ensureWorker();
      await new Promise<void>((resolve, reject) => {
        this.loadWaiter = { resolve, reject };
        worker.postMessage({
          type: 'load',
          model: this.model,
          delegate: delegate === 'auto' ? this.requestedDelegate : delegate,
        });
      });
    })();
    try {
      await this.loading;
      this.loading = null;
    } catch (error) {
      this.loading = null;
      this.ready = false;
      throw error;
    }
  }

  /** Start downloading/loading the TTS model without starting playback. */
  preload(options: MediaPipeSpeakOptions = {}): Promise<void> {
    return this.ensureLoaded(options.delegate ?? this.requestedDelegate, options.onProgress);
  }

  private resetDebug(voice: string): void {
    this.lastAudioParts = [];
    this.lastAudioCombined = null;
    this.lastChunkMetrics = [];
    this.lastVoice = voice;
    this.speakMetrics = {};
  }

  private handleChunk(
    chunk: MediaPipeTtsChunk,
    context: AudioContext,
    token: number,
    synthStart: number,
    emotion?: LlmEmotionTag,
  ): void {
    const samples = chunk?.samples;
    if (!samples || samples.length === 0) return;
    const sampleRate = chunk.sampleRateHz || 24000;
    this.lastSampleRate = sampleRate;
    const audioBuffer = context.createBuffer(1, samples.length, sampleRate);
    audioBuffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(context.destination);

    const now = context.currentTime;
    const first = this.segments.length === 0;
    const when = first ? now + 0.04 : Math.max(this.nextStartAt, now + 0.025);
    const duration = audioBuffer.duration;
    if (first) this.playbackStartedAt = when;
    // MediaPipe's streamed chunks are already contiguous; schedule them
    // back-to-back and let AudioContext start each PCM buffer gaplessly.
    this.nextStartAt = when + duration;
    this.scheduledEndAt = Math.max(this.scheduledEndAt, when + duration);

    const { envelope, step } = buildEnvelope(samples, sampleRate);
    const segment: PlaybackSegment = {
      startAt: when,
      endAt: when + duration,
      duration,
      envelope,
      envelopeStep: step,
      seed: this.segments.length + 1,
      ...(emotion ? { emotion } : {}),
    };
    this.segments.push(segment);
    this.sources.push(source);
    this.active = true;

    const final = Boolean(chunk.isFinal);
    const receivedAtMs = Math.round(performance.now() - synthStart);
    this.lastChunkMetrics.push({
      index: Number(chunk.chunkIndex ?? this.lastChunkMetrics.length),
      samples: samples.length,
      sampleRateHz: sampleRate,
      audioSeconds: duration,
      receivedAtMs,
      isFinal: final,
      wordTimestamps: Array.isArray(chunk.wordTimestamps) ? chunk.wordTimestamps.length : 0,
      scheduledAt: when,
    });
    this.lastAudioParts.push(samples.slice());

    if (final) this.lastSource = source;
    source.onended = () => {
      if (this.lastSource !== source || token !== this.generation) return;
      this.lastSource = null;
      if (this.streamMode) {
        this.maybeFinishStream(token);
        return;
      }
      this.active = false;
      this.segments = [];
      for (const item of this.sources) {
        try {
          item.disconnect();
        } catch {
          // Already disconnected.
        }
      }
      this.sources = [];
      this.onEnd?.();
    };
    source.start(when);
    if (first) this.onStart?.();
  }

  async speak(text: string, options: MediaPipeSpeakOptions = {}): Promise<void> {
    this.stop();
    const token = ++this.generation;
    const context = this.ensureContext();
    const resume = context.state === 'suspended' ? context.resume() : Promise.resolve();
    const voice = options.voice ?? this.requestedVoice;
    const clickAt = performance.now();
    try {
      await this.ensureLoaded(options.delegate ?? this.requestedDelegate, options.onProgress);
      if (token !== this.generation) return;
      await resume;
      if (token !== this.generation) return;
      const audioContext = this.ensureContext();
      if (audioContext.state === 'suspended') await audioContext.resume();
      if (token !== this.generation) return;
      this.resetDebug(voice);
      this.emitProgress({ phase: 'synthesize', text: 'rendering speech…' });
      this.speakMetrics = {
        readyAtMs: Math.round(performance.now() - clickAt),
        backend: this.backend,
        model: this.model,
      };
      const synthStart = performance.now();
      const doneMetrics = await new Promise<WorkerDoneMetrics>((resolve, reject) => {
        const worker = this.ensureWorker();
        const id = this.nextRequestId++;
        this.pendingGenerate.set(id, {
          onChunk: (chunk) => {
            if (token !== this.generation) return;
            this.handleChunk(chunk, audioContext, token, synthStart);
          },
          resolve,
          reject,
        });
        worker.postMessage({
          type: 'generate',
          id,
          text,
          voice: voice || undefined,
        });
      });
      if (token !== this.generation) return;
      if (doneMetrics.chunks === 0) throw new Error('MediaPipe TextToSpeech produced no audio chunks.');
      this.speakMetrics = {
        ...this.speakMetrics,
        synthTotalMs: doneMetrics.synthTotalMs,
        firstChunkMs: doneMetrics.firstChunkMs,
        chunks: doneMetrics.chunks,
        wordTimestampCount: doneMetrics.wordTimestampCount,
        audioSeconds: doneMetrics.audioSeconds,
        chunkMetrics: this.lastChunkMetrics,
        loadMetrics: this.loadMetrics,
      };
      if (!this.active) {
        // Very short utterance finished before generation completion landed.
        this.onEnd?.();
      }
    } catch (error) {
      if (token !== this.generation) return;
      this.stopSource();
      throw error;
    }
  }

  startSpeechStream(options: MediaPipeSpeakOptions = {}): TtsStreamHandle {
    this.stop();
    const token = ++this.generation;
    const voice = options.voice ?? this.requestedVoice;
    this.streamMode = true;
    this.streamEndRequested = false;
    this.streamBusy = false;
    this.streamQueue = [];
    this.resetDebug(voice);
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
        await this.ensureLoaded(options.delegate ?? this.requestedDelegate, options.onProgress);
        if (token !== this.generation || !this.streamMode) return;
        await resume;
        if (token !== this.generation || !this.streamMode) return;
        const audioContext = this.ensureContext();
        if (audioContext.state === 'suspended') await audioContext.resume();
        if (token !== this.generation || !this.streamMode) return;
        this.emitProgress({ phase: 'synthesize', text: 'rendering speech…' });
        const synthStart = performance.now();
        const doneMetrics = await new Promise<WorkerDoneMetrics>((resolve, reject) => {
          const worker = this.ensureWorker();
          const id = this.nextRequestId++;
          this.pendingGenerate.set(id, {
            onChunk: (chunk) => {
              if (token !== this.generation || !this.streamMode) return;
              this.handleChunk(chunk, audioContext, token, synthStart, item.emotion);
            },
            resolve,
            reject,
          });
          worker.postMessage({ type: 'generate', id, text, voice: voice || undefined });
        });
        if (token !== this.generation || !this.streamMode) return;
        if (doneMetrics.chunks === 0) throw new Error('MediaPipe TextToSpeech produced no audio chunks.');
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
    if (this.lastSource) return;
    this.streamMode = false;
    this.streamEndRequested = false;
    this.streamBusy = false;
    this.streamQueue = [];
    this.active = false;
    this.segments = [];
    this.lastSource = null;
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

  private segmentAt(time: number): PlaybackSegment | null {
    for (const segment of this.segments) {
      if (time >= segment.startAt && time < segment.endAt) return segment;
    }
    return null;
  }

  private stopSource(): void {
    const sources = this.sources;
    this.sources = [];
    this.lastSource = null;
    this.segments = [];
    this.active = false;
    for (const source of sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Source may not have started yet.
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
    for (const pending of this.pendingGenerate.values()) pending.reject(new Error('MediaPipe request cancelled.'));
    this.pendingGenerate.clear();
    this.worker?.postMessage({ type: 'cancel' });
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
    const audioSeconds = this.lastAudioParts.reduce((sum, part) => sum + part.length, 0) / this.lastSampleRate;
    return {
      ready: this.ready,
      loading: Boolean(this.loading) && !this.ready,
      engine: 'mediapipe-tasks-audio-worker',
      backend: this.backend,
      model: this.model,
      modelLabel: MODEL_LABELS[this.model],
      voice: this.lastVoice,
      active: this.active,
      time,
      duration: Math.max(0, this.scheduledEndAt - this.playbackStartedAt),
      audioSeconds,
      loadMs: this.loadMetrics,
      metrics: {
        ...this.speakMetrics,
        audioSeconds,
      },
      chunks: this.lastChunkMetrics,
      sampleRate: this.lastSampleRate,
      voices: this.voiceIds.length,
      voiceIds: this.voiceIds,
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
    return this.lastSampleRate;
  }

  dispose(): void {
    this.stop();
    this.worker?.terminate();
    this.worker = null;
    this.loading = null;
    this.loadWaiter = null;
    this.loadMetrics = {};
    this.voiceIds = [];
    this.pendingGenerate.clear();
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
  }
}
