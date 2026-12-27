/**
 * Browser client for live TinyASR streaming transcription with Silero VAD.
 *
 * Audio is captured through an AudioWorklet at the device sample rate,
 * resampled to 16 kHz mono in the worklet, and streamed to a dedicated worker
 * running TinyASR WASM. The worker requires Silero VAD to load the model.
 */
import { TINYASR_MODEL_LANGUAGE, type TinyAsrEvent, type TinyAsrState, type TinyAsrWord } from './protocol';

export type { TinyAsrState } from './protocol';

interface TinyAsrClientOptions {
  wasmBase: string;
  modelBase: string;
  lang?: string;
  onUpdate?: (state: TinyAsrState) => void;
}

interface MicCapture {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode;
  gain: GainNode;
  raw: boolean;
}

const RESAMPLER_WORKLET = `
class TinyAsrResampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.r = sampleRate / 16000;
    this.t = 0;
    this.p = 0;
    this.q = 0;
    this.o = [];
  }
  process(inputs) {
    const c = inputs[0][0];
    if (!c) return true;
    const r = this.r, n = c.length, x = new Float32Array(n);
    for (let j = 0; j < n; j++) {
      const a = j > 0 ? c[j - 1] : this.p;
      const b = c[j];
      const d = j + 1 < n ? c[j + 1] : c[j];
      x[j] = r >= 2 ? (a + b + d) / 3 : b;
    }
    let t = this.t;
    while (t < n - 1) {
      const k = Math.floor(t), f = t - k;
      const a = k < 0 ? this.q : x[k];
      this.o.push(a + (x[k + 1] - a) * f);
      t += r;
    }
    this.t = t - n;
    this.p = c[n - 1];
    this.q = x[n - 1];
    if (this.o.length >= 640) {
      const out = Float32Array.from(this.o.slice(0, 640));
      this.o = this.o.slice(640);
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('tinyasr-resampler', TinyAsrResampler);
`;

const PHASE_LABEL: Record<string, string> = {
  wasm: 'Loading speech runtime…',
  vad: 'Loading Silero VAD…',
  model: 'Loading speech model…',
  para: 'Loading punctuation model…',
  loading: 'Initializing TinyASR…',
};

function formatWords(words: TinyAsrWord[]): string {
  return words
    .map((word, index) => {
      if (word.text === '\n' || word.text === '\n\n') return word.text;
      return `${index > 0 && !word.join ? ' ' : ''}${word.text}`;
    })
    .join('');
}

export class TinyAsrLiveClient {
  private worker: Worker | null = null;
  private ready = false;
  private loading = false;
  private active = false;
  private error = '';
  private status = '';
  private progress = 0;
  private lang: string;
  private readonly wasmBase: string;
  private readonly modelBase: string;
  private readonly onUpdate?: (state: TinyAsrState) => void;

  private readyWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private startWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private capture: MicCapture | null = null;
  private sessionStarted = false;
  private micHeard = 0;
  private micPeak = 0;
  private switchingMic = false;

  private committed: TinyAsrWord[] = [];
  private open: TinyAsrWord[] = [];
  private tail: TinyAsrWord[] = [];
  private state: TinyAsrState = {
    active: false,
    loading: false,
    ready: false,
    status: '',
    progress: 0,
    transcript: '',
    interim: '',
    error: '',
  };

  constructor(options: TinyAsrClientOptions) {
    this.wasmBase = options.wasmBase.endsWith('/') ? options.wasmBase : `${options.wasmBase}/`;
    this.modelBase = options.modelBase.endsWith('/') ? options.modelBase : `${options.modelBase}/`;
    this.lang = options.lang ?? TINYASR_MODEL_LANGUAGE;
    this.onUpdate = options.onUpdate;
  }

  getState(): TinyAsrState {
    return { ...this.state };
  }

  private emit(): void {
    this.state = {
      active: this.active,
      loading: this.loading,
      ready: this.ready,
      status: this.status,
      progress: this.progress,
      transcript: this.fullTranscript(),
      interim: this.interimText(),
      error: this.error,
    };
    this.onUpdate?.({ ...this.state });
  }

  private fullTranscript(): string {
    const committed = formatWords(this.committed);
    const live = this.interimText();
    if (committed && live) return `${committed} ${live}`;
    return committed || live;
  }

  private interimText(): string {
    const open = formatWords(this.open);
    const tail = formatWords(this.tail);
    if (tail) return `${open}${open && !this.tail[0]?.join ? ' ' : ''}${tail}`;
    return open;
  }

  private resetTranscript(): void {
    this.committed = [];
    this.open = [];
    this.tail = [];
  }

  private applyEvent(event: TinyAsrEvent): void {
    switch (event.type) {
      case 'commit':
        if (Array.isArray(event.words)) this.committed.push(...event.words);
        this.open = [];
        this.tail = [];
        break;
      case 'replace':
        if (Array.isArray(event.words)) this.committed = [...event.words];
        this.open = [];
        this.tail = [];
        break;
      case 'partial':
        this.open = Array.isArray(event.open) ? event.open : [];
        this.tail = Array.isArray(event.tail) ? event.tail : [];
        break;
      default:
        break;
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(new URL('./tinyasrWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => this.handleWorkerMessage(event.data);
    worker.onerror = (event) => {
      const message = event.message || 'TinyASR worker crashed.';
      this.handleFailure(new Error(message));
    };
    this.worker = worker;
    return worker;
  }

  private ensureReady(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.readyWaiter) {
      return new Promise((resolve, reject) => {
        const existing = this.readyWaiter!;
        this.readyWaiter = {
          resolve: () => {
            existing.resolve();
            resolve();
          },
          reject: (error) => {
            existing.reject(error);
            reject(error);
          },
        };
      });
    }
    return new Promise<void>((resolve, reject) => {
      this.readyWaiter = { resolve, reject };
      this.loading = true;
      this.status = 'Loading speech runtime…';
      this.progress = 0;
      this.error = '';
      this.emit();
      const worker = this.ensureWorker();
      worker.postMessage({
        type: 'init',
        wasmBase: this.wasmBase,
        modelBase: this.modelBase,
      });
    });
  }

  private startWorkerSession(): Promise<void> {
    if (this.startWaiter) return Promise.reject(new Error('TinyASR session start already pending.'));
    return new Promise<void>((resolve, reject) => {
      this.startWaiter = { resolve, reject };
      this.worker?.postMessage({ type: 'start', lang: this.lang });
    });
  }

  private handleWorkerMessage(message: Record<string, unknown>): void {
    const type = String(message.type ?? '');
    if (type === 'progress') {
      const phase = String(message.phase ?? 'loading');
      const loaded = Number(message.loaded ?? 0);
      const total = Number(message.total ?? 0);
      const fraction = total > 0 ? Math.min(1, loaded / total) : 0;
      this.progress = phase === 'loading' ? Math.max(this.progress, fraction) : fraction;
      const percent = total > 0 ? ` ${Math.round(fraction * 100)}%` : '';
      const label = PHASE_LABEL[phase] ?? 'Loading speech model…';
      this.status = phase === 'vad' && total > 0
        ? `${label.replace('…', '')}${percent}…`
        : `${label}${percent}`;
      this.loading = true;
      this.emit();
      return;
    }
    if (type === 'ready') {
      this.ready = true;
      this.loading = false;
      this.progress = 1;
      this.status = 'Starting microphone…';
      const waiter = this.readyWaiter;
      this.readyWaiter = null;
      this.emit();
      waiter?.resolve();
      return;
    }
    if (type === 'started') {
      const waiter = this.startWaiter;
      this.startWaiter = null;
      waiter?.resolve();
      return;
    }
    if (type === 'events') {
      const events = Array.isArray(message.events) ? (message.events as TinyAsrEvent[]) : [];
      for (const event of events) this.applyEvent(event);
      this.emit();
      return;
    }
    if (type === 'stopped') {
      this.sessionStarted = false;
      this.active = false;
      this.loading = false;
      this.status = this.fullTranscript() ? 'Speech detected' : 'Stopped';
      this.emit();
      return;
    }
    if (type === 'error') {
      const detail = String(message.message ?? 'TinyASR failed.');
      this.handleFailure(new Error(detail), String(message.context ?? ''));
    }
  }

  private handleFailure(error: Error, context = ''): void {
    const message = error.message || 'TinyASR failed.';
    if (context === 'init' || !this.ready) {
      const waiter = this.readyWaiter;
      this.readyWaiter = null;
      this.ready = false;
      this.loading = false;
      this.active = false;
      this.status = 'Speech detection unavailable';
      this.error = message;
      this.worker?.terminate();
      this.worker = null;
      this.emit();
      waiter?.reject(new Error(message));
      return;
    }
    const startWaiter = this.startWaiter;
    this.startWaiter = null;
    startWaiter?.reject(new Error(message));
    this.active = false;
    this.loading = false;
    this.sessionStarted = false;
    this.status = 'Speech detection error';
    this.error = message;
    this.closeCapture(this.capture);
    this.capture = null;
    this.emit();
  }

  private async openCapture(raw: boolean): Promise<MicCapture> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone access is not available in this browser.');
    }
    if (typeof AudioWorkletNode === 'undefined') {
      throw new Error('AudioWorklet is not supported in this browser.');
    }
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) throw new Error('Web Audio is not available in this browser.');
    // Create and resume the AudioContext synchronously while still inside the
    // click gesture; mobile browsers may refuse to resume it after the async
    // getUserMedia permission prompt.
    const ctx = new Ctor();
    const resumePromise = ctx.state === 'suspended' ? ctx.resume().catch(() => {}) : Promise.resolve();
    const moduleUrl = URL.createObjectURL(
      new Blob([RESAMPLER_WORKLET], { type: 'application/javascript' }),
    );
    let stream: MediaStream | null = null;
    try {
      const workletPromise = ctx.audioWorklet.addModule(moduleUrl);
      const constraints: MediaStreamConstraints = {
        audio: raw
          ? { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
          : { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      };
      const [mediaStream] = await Promise.all([
        navigator.mediaDevices.getUserMedia(constraints),
        workletPromise,
        resumePromise,
      ]);
      stream = mediaStream;
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'tinyasr-resampler');
      const gain = ctx.createGain();
      gain.gain.value = 0;
      source.connect(node);
      node.connect(gain);
      gain.connect(ctx.destination);
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
      return { stream, ctx, source, node, gain, raw };
    } catch (error) {
      for (const track of stream?.getTracks() ?? []) track.stop();
      await ctx.close().catch(() => {});
      throw error;
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
  }

  private closeCapture(capture: MicCapture | null): void {
    if (!capture) return;
    try {
      capture.node.port.onmessage = null;
      capture.node.disconnect();
      capture.source.disconnect();
      capture.gain.disconnect();
    } catch {
      // Ignore partially connected graph cleanup errors.
    }
    for (const track of capture.stream.getTracks()) track.stop();
    void capture.ctx.close().catch(() => {});
  }

  private handleMicChunk(samples: Float32Array): void {
    if (!this.active || !this.capture || !this.sessionStarted || !this.worker) return;
    let peak = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const value = Math.abs(samples[i]);
      if (value > peak) peak = value;
    }
    this.micHeard += samples.length;
    if (peak > this.micPeak) this.micPeak = peak;
    if (this.capture.raw && !this.switchingMic && this.micHeard >= 32000 && this.micPeak < 0.001) {
      this.switchingMic = true;
      void this.switchToProcessedMic();
    }
    this.worker.postMessage({ type: 'audio', samples }, [samples.buffer]);
  }

  private async switchToProcessedMic(): Promise<void> {
    if (!this.active || !this.capture) return;
    const old = this.capture;
    this.closeCapture(old);
    this.capture = null;
    try {
      const next = await this.openCapture(false);
      if (!this.active) {
        this.closeCapture(next);
        return;
      }
      this.capture = next;
      this.micHeard = 0;
      this.micPeak = 0;
      next.node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (this.capture?.node === next.node) this.handleMicChunk(event.data);
      };
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.status = 'Microphone could not start';
      this.emit();
    } finally {
      this.switchingMic = false;
    }
  }

  async start(): Promise<void> {
    if (this.active || this.loading) return;
    this.active = true;
    this.loading = true;
    this.error = '';
    this.progress = 0;
    this.status = 'Requesting microphone…';
    this.resetTranscript();
    this.emit();

    const micPromise = this.openCapture(true);
    const readyPromise = this.ensureReady();
    const [micResult, readyResult] = await Promise.allSettled([micPromise, readyPromise]);
    let capture: MicCapture | null = micResult.status === 'fulfilled' ? micResult.value : null;
    try {
      if (readyResult.status === 'rejected') throw readyResult.reason;
      if (micResult.status === 'rejected') throw micResult.reason;
      if (!capture) throw new Error('Microphone capture did not start.');
      if (!this.active) {
        this.closeCapture(capture);
        return;
      }
      this.capture = capture;
      await this.startWorkerSession();
      if (!this.active || !this.capture) {
        this.closeCapture(capture);
        this.capture = null;
        if (this.ready) this.worker?.postMessage({ type: 'stop' });
        return;
      }
      const activeCapture = capture;
      this.micHeard = 0;
      this.micPeak = 0;
      activeCapture.node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (this.capture?.node === activeCapture.node) this.handleMicChunk(event.data);
      };
      this.sessionStarted = true;
      this.loading = false;
      this.active = true;
      this.progress = 1;
      this.status = 'Listening';
      this.emit();
    } catch (error) {
      if (capture) this.closeCapture(capture);
      if (this.capture === capture) this.capture = null;
      if (!this.active && !this.loading) return;
      this.active = false;
      this.loading = false;
      this.sessionStarted = false;
      this.error = error instanceof Error ? error.message : String(error);
      this.status = this.ready ? 'Speech detection error' : 'Speech detection unavailable';
      this.emit();
    }
  }

  stop(): void {
    if (!this.active && !this.loading) return;
    const wasReady = this.ready;
    this.active = false;
    this.loading = false;
    this.sessionStarted = false;
    if (this.capture) {
      this.closeCapture(this.capture);
      this.capture = null;
    }
    const startWaiter = this.startWaiter;
    this.startWaiter = null;
    if (wasReady && this.worker) {
      this.worker.postMessage({ type: 'stop' });
      this.status = 'Stopped';
      this.emit();
      startWaiter?.reject(new Error('Cancelled'));
      return;
    }
    // Cancel a model load/download that has not finished yet.
    const waiter = this.readyWaiter;
    this.readyWaiter = null;
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.ready = false;
    this.status = 'Stopped';
    this.progress = 0;
    this.emit();
    waiter?.reject(new Error('Cancelled'));
    startWaiter?.reject(new Error('Cancelled'));
  }

  dispose(): void {
    this.stop();
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    this.active = false;
    this.loading = false;
    this.closeCapture(this.capture);
    this.capture = null;
  }
}
