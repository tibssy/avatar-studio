/**
 * Browser client for the official MediaPipe Tasks Text-to-Speech task.
 *
 * MediaPipe returns streamed 24 kHz PCM chunks plus optional word timestamps,
 * but no native phoneme durations. The main thread schedules these chunks on
 * Web Audio and drives the avatar's audio-envelope mouth animation.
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

const MODELS: Record<MediaPipeModel, { file: string; bytes: number; label: string }> = {
  kokoro: {
    file: 'kokoro_int8_gpu_fp16.litertlm',
    bytes: 294_750_530,
    label: 'Kokoro-82M',
  },
  phonon: {
    file: 'phonon_int8.litertlm',
    bytes: 87_205_888,
    label: 'Phonon-31M',
  },
  pocket: {
    file: 'pocket_tts_en_int8.litertlm',
    bytes: 162_766_856,
    label: 'PocketTTS-100M',
  },
};

const MODEL_BASE = (
  (import.meta.env.VITE_MEDIAPIPE_MODEL_BASE as string | undefined) ?? '/__local-models/mediapipe-tts/'
).replace(/\/?$/, '/');
const appBase = import.meta.env.BASE_URL.endsWith('/') ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
const WASM_BASE = (
  (import.meta.env.VITE_MEDIAPIPE_WASM_BASE as string | undefined) ??
  new URL(`${appBase}mediapipe/audio/`, window.location.href).href
).replace(/\/?$/, '/');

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
  wordTimestamps?: Array<{
    word: string;
    startSec: number;
    endSec: number;
    startChar?: number;
    endChar?: number;
  }>;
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

interface PlaybackSegment {
  startAt: number;
  endAt: number;
  duration: number;
  envelope: Float32Array;
  envelopeStep: number;
  seed: number;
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
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

const yieldToRender = (): Promise<void> =>
  new Promise((resolve) => {
    // MediaPipe resolves many streamed CPU chunks in a microtask chain, which
    // can starve painting even though audio is already scheduled. Yield once
    // per chunk so the avatar and status keep rendering during synthesis.
    if (typeof requestAnimationFrame === 'function' && !document.hidden) {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });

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
  // opening. This keeps the trial visibly lip-synced without claiming exact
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

async function hasHardwareWebGpu(): Promise<boolean> {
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

async function fetchModelBytes(
  model: MediaPipeModel,
  progress: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  const spec = MODELS[model];
  const url = new URL(MODEL_BASE + spec.file, window.location.href).href;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch MediaPipe ${spec.file}: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length') || spec.bytes);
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

export class MediaPipePlayer {
  onStart?: () => void;
  onEnd?: () => void;

  private tts: MediaPipeTtsLike | null = null;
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
  private backend = 'cpu';
  private model: MediaPipeModel;
  private progressListener: ((progress: MediaPipeProgress) => void) | null = null;
  private activeStream: MediaPipeTtsStreamLike | null = null;
  private voices: Array<Record<string, unknown>> = [];
  private lastAudioParts: Float32Array[] = [];
  private lastAudioCombined: Float32Array | null = null;
  private lastSampleRate = 24000;
  private lastVoice = 'am_michael';
  private lastChunkMetrics: ChunkMetric[] = [];
  private loadMetrics: LoadMetrics = {};
  private speakMetrics: Record<string, unknown> = {};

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
    return MODELS[this.model].label;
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
      const startedAt = performance.now();
      const metrics: LoadMetrics = {};
      const spec = MODELS[this.model];
      this.emitProgress({ phase: 'loading', text: `loading MediaPipe runtime…` });
      const importStart = performance.now();
      const pkg = await import('@mediapipe/tasks-audio');
      metrics.moduleImportMs = Math.round(performance.now() - importStart);
      const filesetStart = performance.now();
      const wasmFileset = await pkg.FilesetResolver.forAudioTasks(
        new URL(WASM_BASE, window.location.href).href,
      );
      metrics.filesetMs = Math.round(performance.now() - filesetStart);

      this.emitProgress({ phase: 'download', loaded: 0, total: spec.bytes, text: `loading ${spec.label} bundle…` });
      const downloadStart = performance.now();
      let lastProgressAt = 0;
      const bytes = await fetchModelBytes(this.model, (loaded, total) => {
        const now = performance.now();
        if (now - lastProgressAt < 80 && loaded < total) return;
        lastProgressAt = now;
        this.emitProgress({ phase: 'download', loaded, total });
      });
      metrics.downloadMs = Math.round(performance.now() - downloadStart);
      this.emitProgress({ phase: 'loading', text: `initializing MediaPipe ${spec.label}…` });
      const tryCreate = async (backend: 'gpu' | 'cpu'): Promise<MediaPipeTtsLike> => {
        const delegateName: 'GPU' | 'CPU' = backend === 'gpu' ? 'GPU' : 'CPU';
        const options = {
          baseOptions: {
            modelAssetBuffer: bytes,
            delegate: delegateName,
          },
          ...(this.requestedVoice ? { defaultVoiceId: this.requestedVoice } : {}),
        };
        return (await pkg.TextToSpeech.createFromOptions(wasmFileset, options)) as unknown as MediaPipeTtsLike;
      };

      const requested = delegate ?? this.requestedDelegate;
      const supportsGpu = this.model === 'kokoro';
      let backend: 'gpu' | 'cpu';
      if (requested === 'cpu') {
        backend = 'cpu';
      } else if (requested === 'gpu') {
        backend = 'gpu';
      } else {
        // PocketTTS and Phonon only support the CPU delegate.
        backend = supportsGpu && (await hasHardwareWebGpu()) ? 'gpu' : 'cpu';
      }
      const initStart = performance.now();
      try {
        this.tts = await tryCreate(backend);
      } catch (error) {
        if (backend !== 'gpu') throw error;
        console.warn('[mediapipe] GPU TextToSpeech init failed; retrying on CPU.', error);
        backend = 'cpu';
        this.tts = await tryCreate('cpu');
      }
      metrics.engineInitMs = Math.round(performance.now() - initStart);
      metrics.totalLoadMs = Math.round(performance.now() - startedAt);
      this.backend = backend;
      this.loadMetrics = metrics;
      this.ready = true;
      try {
        this.voices = (await this.tts.listVoices?.()) ?? [];
      } catch {
        this.voices = [];
      }
    })();
    try {
      await this.loading;
      this.loading = null;
    } catch (error) {
      this.loading = null;
      this.ready = false;
      this.tts = null;
      throw error;
    }
  }

  private resetDebug(voice: string): void {
    this.lastAudioParts = [];
    this.lastAudioCombined = null;
    this.lastChunkMetrics = [];
    this.lastVoice = voice;
    this.speakMetrics = {};
  }

  private handleChunk(chunk: MediaPipeTtsChunk, context: AudioContext, token: number, synthStart: number): void {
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

    if (final) {
      this.lastSource = source;
      source.onended = () => {
        if (this.lastSource !== source || token !== this.generation) return;
        this.lastSource = null;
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
    }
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
      const tts = this.tts;
      if (!tts) throw new Error('MediaPipe TextToSpeech is not ready.');
      this.emitProgress({ phase: 'synthesize', text: 'rendering speech…' });
      this.speakMetrics = {
        readyAtMs: Math.round(performance.now() - clickAt),
        backend: this.backend,
        model: this.model,
      };
      const synthStartTime = performance.now();
      let synthStart = synthStartTime;
      let stream: MediaPipeTtsStreamLike;
      try {
        stream = await tts.synthesizeStream(
          text,
          voice ? { voiceId: voice } : undefined,
          true,
        );
      } catch (error) {
        // A model/voice combination can fail at synthesis time on a GPU that
        // could still initialize; retry once on CPU if auto selected GPU.
        if (this.backend !== 'gpu' || options.delegate === 'gpu') throw error;
        console.warn('[mediapipe] GPU synthesis failed; retrying on CPU.', error);
        this.closeEngine();
        this.backend = 'cpu';
        await this.ensureLoaded('cpu', options.onProgress);
        if (token !== this.generation) return;
        const fallbackTts = this.tts;
        if (!fallbackTts) throw error;
        stream = await fallbackTts.synthesizeStream(text, voice ? { voiceId: voice } : undefined, true);
        synthStart = performance.now();
      }
      this.activeStream = stream;
      let chunks = 0;
      let firstChunkMs: number | undefined;
      let wordTimestampCount = 0;
      for await (const chunk of stream) {
        if (token !== this.generation) {
          try {
            stream.cancel?.();
          } catch {
            // Already cancelled.
          }
          return;
        }
        if (chunks === 0) firstChunkMs = Math.round(performance.now() - synthStart);
        if (Array.isArray(chunk.wordTimestamps)) wordTimestampCount += chunk.wordTimestamps.length;
        chunks += 1;
        this.handleChunk(chunk, audioContext, token, synthStart);
        await yieldToRender();
        if (token !== this.generation) return;
      }
      if (token !== this.generation) return;
      this.speakMetrics = {
        ...this.speakMetrics,
        synthTotalMs: Math.round(performance.now() - synthStart),
        firstChunkMs,
        chunks,
        wordTimestampCount,
        audioSeconds: this.lastChunkMetrics.reduce((sum, item) => sum + item.audioSeconds, 0),
        chunkMetrics: this.lastChunkMetrics,
        loadMetrics: this.loadMetrics,
      };
      if (chunks === 0) throw new Error('MediaPipe TextToSpeech produced no audio chunks.');
      if (!this.active) {
        // Very short utterance finished before we returned.
        this.onEnd?.();
      }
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

  private closeEngine(): void {
    try {
      this.activeStream?.cancel?.();
    } catch {
      // Already cancelled.
    }
    this.activeStream = null;
    try {
      this.tts?.close();
    } catch {
      // Already closed.
    }
    this.tts = null;
    this.ready = false;
    this.loading = null;
  }

  stop(): void {
    this.generation += 1;
    this.progressListener = null;
    try {
      this.activeStream?.cancel?.();
    } catch {
      // Already cancelled.
    }
    this.activeStream = null;
    this.tts?.cancel?.();
    this.stopSource();
  }

  sampleMouth(): TtsMouthShape {
    if (!this.active || !this.context) return { ...EMPTY_MOUTH };
    const latency = this.context.outputLatency || 0;
    const time = this.context.currentTime - latency;
    const segment = this.segmentAt(time);
    if (!segment) return { ...EMPTY_MOUTH };
    const local = time - segment.startAt;
    const frame = Math.min(segment.envelope.length - 1, Math.max(0, Math.floor(local / segment.envelopeStep)));
    const level = segment.envelope[frame] ?? 0;
    return mouthFromEnvelope(level, local, segment.seed);
  }

  getDebugState(): Record<string, unknown> {
    const time = this.context ? this.context.currentTime - this.playbackStartedAt : -1;
    const audioSeconds = this.lastAudioParts.reduce((sum, part) => sum + part.length, 0) / this.lastSampleRate;
    return {
      ready: this.ready,
      loading: Boolean(this.loading) && !this.ready,
      engine: 'mediapipe-tasks-audio',
      backend: this.backend,
      model: this.model,
      modelLabel: MODELS[this.model].label,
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
      voices: this.voices.length,
      voiceIds: this.voices.map((voice) => voice.voiceId ?? voice.id ?? voice.name ?? null),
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
    this.closeEngine();
    this.loading = null;
    this.loadMetrics = {};
    this.voices = [];
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
  }
}
