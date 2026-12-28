/**
 * Browser client for live TinyASR streaming transcription with Silero VAD and
 * tinylid automatic spoken-language detection.
 *
 * Audio is captured through an AudioWorklet at the device sample rate,
 * resampled to 16 kHz mono in the worklet, and streamed to a dedicated worker
 * running TinyASR WASM. The worker requires Silero VAD to load the model.
 * While speaking, tinylid checks the language at increasing speech durations;
 * when it becomes confident in another language it replays the recorded audio
 * into a fresh session using that language's model, correcting the history.
 */
import {
  TINYASR_DEFAULT_LANGUAGE,
  TINYASR_LANGUAGE_STORAGE_KEY,
  TINYASR_LID_AT,
  TINYASR_LID_MOVE,
  TINYASR_MODELS,
  tinyAsrLanguageBase,
  tinyAsrLanguageForModel,
  tinyAsrLanguageName,
  tinyAsrModelForLanguage,
  type TinyAsrEvent,
  type TinyAsrModelInfo,
  type TinyAsrState,
  type TinyAsrTopLanguage,
  type TinyAsrUtterance,
  type TinyAsrWord,
} from './protocol';

export type { TinyAsrState } from './protocol';

interface TinyAsrClientOptions {
  wasmBase: string;
  modelBase: string;
  /** Fixed starting language; automatic detection still runs when enabled. */
  lang?: string;
  autoDetect?: boolean;
  onUpdate?: (state: TinyAsrState) => void;
  /** Fires when the fast speech-onset gate detects the start of a spoken utterance. */
  onSpeechStart?: () => void;
  /** Fires after Silero VAD/end-of-turn confirms silence and the utterance is committed. */
  onEndOfUtterance?: (utterance: TinyAsrUtterance) => void;
}

interface MicCapture {
  stream: MediaStream;
  ctx: AudioContext;
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode;
  gain: GainNode;
  raw: boolean;
}

interface LidResult {
  lang: string;
  p: number;
  top: TinyAsrTopLanguage[];
  sure: boolean;
}

interface PendingReplay {
  language: string;
  model: string;
  p: number;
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
  lid: 'Loading language detector…',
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

/** Port of the TinyASR demo's speech-only filter for tinylid. */
function speechOnly(audio: Float32Array): Float32Array {
  const hop = 480;
  const frames = Math.floor(audio.length / hop);
  if (!frames) return audio.subarray(0, 0);
  const db = new Float32Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let energy = 0;
    for (let i = f * hop; i < (f + 1) * hop; i += 1) energy += audio[i] * audio[i];
    db[f] = 10 * Math.log10(energy / hop + 1e-12);
  }
  const sorted = [...db].sort((x, y) => x - y);
  const floor = sorted[Math.floor(frames * 0.1)];
  const threshold = Math.max(floor + 12, -55);
  const pad = Math.round(0.2 / 0.03);
  const keep = new Uint8Array(frames);
  for (let f = 0; f < frames; f += 1) {
    if (db[f] > threshold) {
      for (let g = Math.max(0, f - pad); g <= Math.min(frames - 1, f + pad); g += 1) keep[g] = 1;
    }
  }
  let keptFrames = 0;
  for (let f = 0; f < frames; f += 1) keptFrames += keep[f];
  const out = new Float32Array(keptFrames * hop);
  let offset = 0;
  for (let f = 0; f < frames; f += 1) {
    if (!keep[f]) continue;
    out.set(audio.subarray(f * hop, (f + 1) * hop), offset);
    offset += hop;
  }
  return out;
}

export class TinyAsrLiveClient {
  private worker: Worker | null = null;
  private ready = false;
  private loading = false;
  private active = false;
  private error = '';
  private status = '';
  private progress = 0;
  private language: string;
  private languageP = 0;
  private detectingLanguage = false;
  private currentModel: TinyAsrModelInfo;
  private readonly fixedLanguage?: string;
  private readonly autoDetect: boolean;
  private readonly wasmBase: string;
  private readonly modelBase: string;
  private readonly onUpdate?: (state: TinyAsrState) => void;
  private readonly onSpeechStart?: () => void;
  private readonly onEndOfUtterance?: (utterance: TinyAsrUtterance) => void;

  private readyWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private startWaiter: { resolve: () => void; reject: (error: Error) => void } | null = null;
  private capture: MicCapture | null = null;
  private sessionStarted = false;
  private micHeard = 0;
  private micPeak = 0;
  private switchingMic = false;
  private paused = false;
  private micLevel = 0;
  private lastLevelEmit = 0;
  private speechActive = false;
  private speechLoudFrames = 0;
  private speechQuietFrames = 0;
  private noiseFloor = 0.002;

  private committed: TinyAsrWord[] = [];
  private open: TinyAsrWord[] = [];
  private tail: TinyAsrWord[] = [];
  private pendingUtterance: TinyAsrWord[] = [];
  private pendingEou: { p: number } | null = null;

  private recordedChunks: Float32Array[] = [];
  private recordedSamples = 0;
  private sessionId = 0;
  private lidStep = 0;
  private lidBusy = false;
  private lidConfirmed = false;
  private lidSeq = 0;
  private lidRetryAt = 0;
  private switchingLanguage = false;
  private pendingReplay: PendingReplay | null = null;
  private lidWaiters = new Map<number, (top: TinyAsrTopLanguage[] | null) => void>();
  private state: TinyAsrState;

  constructor(options: TinyAsrClientOptions) {
    this.wasmBase = options.wasmBase.endsWith('/') ? options.wasmBase : `${options.wasmBase}/`;
    this.modelBase = options.modelBase.endsWith('/') ? options.modelBase : `${options.modelBase}/`;
    this.fixedLanguage = options.lang;
    this.autoDetect = options.autoDetect ?? true;
    this.onUpdate = options.onUpdate;
    this.onSpeechStart = options.onSpeechStart;
    this.onEndOfUtterance = options.onEndOfUtterance;
    this.language = this.resolveInitialLanguage();
    this.currentModel = tinyAsrModelForLanguage(this.language) ?? TINYASR_MODELS[0];
    this.state = {
      active: false,
      loading: false,
      ready: false,
      status: '',
      progress: 0,
      transcript: '',
      interim: '',
      error: '',
      language: this.language,
      languageP: 0,
      detectingLanguage: false,
      paused: false,
      micLevel: 0,
      speechActive: false,
    };
  }

  getState(): TinyAsrState {
    return { ...this.state };
  }

  private supportedLanguage(code: string): string | null {
    const model = tinyAsrModelForLanguage(code);
    if (!model) return null;
    if (model.langs.includes(code)) return code;
    return tinyAsrLanguageForModel(code, model);
  }

  private loadSavedLanguage(): string | null {
    try {
      const saved = localStorage.getItem(TINYASR_LANGUAGE_STORAGE_KEY);
      return saved ? this.supportedLanguage(saved) : null;
    } catch {
      return null;
    }
  }

  private saveLanguage(code: string): void {
    try {
      localStorage.setItem(TINYASR_LANGUAGE_STORAGE_KEY, code);
    } catch {
      // localStorage may be unavailable (private mode / sandboxed iframe).
    }
  }

  private resolveInitialLanguage(): string {
    if (this.fixedLanguage) {
      return this.supportedLanguage(this.fixedLanguage) ?? TINYASR_DEFAULT_LANGUAGE;
    }
    const saved = this.loadSavedLanguage();
    if (saved) return saved;
    const ui = (typeof navigator !== 'undefined' ? navigator.language : '') || 'en';
    return this.supportedLanguage(ui) ?? this.supportedLanguage(tinyAsrLanguageBase(ui)) ?? TINYASR_DEFAULT_LANGUAGE;
  }

  private modelInfoForFile(file: string): TinyAsrModelInfo {
    return TINYASR_MODELS.find((model) => model.file === file) ?? this.currentModel;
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
      language: this.language,
      languageP: this.languageP,
      detectingLanguage: this.detectingLanguage,
      paused: this.paused,
      micLevel: this.micLevel,
      speechActive: this.speechActive,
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
    this.pendingUtterance = [];
    this.pendingEou = null;
  }

  private applyEvent(event: TinyAsrEvent, replay = false): { text: string; eouP: number } | null {
    switch (event.type) {
      case 'commit': {
        const words = Array.isArray(event.words) ? event.words : [];
        this.committed.push(...words);
        if (!replay) this.pendingUtterance.push(...words);
        this.open = [];
        this.tail = [];
        if (!replay && this.pendingEou && this.active) {
          const p = this.pendingEou.p;
          const text = formatWords(this.pendingUtterance).trim();
          this.pendingUtterance = [];
          this.pendingEou = null;
          if (text) return { text, eouP: p };
        }
        break;
      }
      case 'replace':
        if (Array.isArray(event.words)) this.committed = [...event.words];
        this.open = [];
        this.tail = [];
        break;
      case 'partial':
        this.open = Array.isArray(event.open) ? event.open : [];
        this.tail = Array.isArray(event.tail) ? event.tail : [];
        // Do not cancel a pending end-of-turn on partial updates: TinyASR can
        // refresh partials between the eou event and its following commit.
        // The next commit is the authoritative utterance boundary.
        break;
      case 'eou':
        if (!replay && typeof event.p === 'number' && event.p > 0.5) {
          this.pendingEou = { p: event.p };
        }
        break;
      default:
        break;
    }
    return null;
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

  private ensureReady(initialModel: string): Promise<void> {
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
        model: initialModel,
      });
    });
  }

  private startWorkerSession(modelFile: string, lang: string): Promise<void> {
    if (this.startWaiter) return Promise.reject(new Error('TinyASR session start already pending.'));
    return new Promise<void>((resolve, reject) => {
      this.startWaiter = { resolve, reject };
      this.worker?.postMessage({ type: 'start', model: modelFile, lang });
    });
  }

  private resolveLidWaiters(): void {
    for (const resolve of this.lidWaiters.values()) resolve(null);
    this.lidWaiters.clear();
  }

  private handleWorkerMessage(message: Record<string, unknown>): void {
    const type = String(message.type ?? '');
    if (type === 'progress') {
      const phase = String(message.phase ?? 'loading');
      const loaded = Number(message.loaded ?? 0);
      const total = Number(message.total ?? 0);
      const fraction = total > 0 ? Math.min(1, loaded / total) : 0;
      const label = PHASE_LABEL[phase] ?? 'Loading speech model…';
      const percent = total > 0 ? ` ${Math.round(fraction * 100)}%` : '';
      if (!this.ready || this.loading) {
        this.progress = phase === 'loading' ? Math.max(this.progress, fraction) : fraction;
        this.status = total > 0 ? `${label.replace(/…$/, '')}${percent}…` : label;
        this.loading = true;
        this.emit();
      }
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
      if (typeof message.language === 'string') this.language = message.language;
      if (typeof message.model === 'string') this.currentModel = this.modelInfoForFile(message.model);
      const waiter = this.startWaiter;
      this.startWaiter = null;
      waiter?.resolve();
      return;
    }
    if (type === 'events') {
      const events = Array.isArray(message.events) ? (message.events as TinyAsrEvent[]) : [];
      const replay = message.reset === true;
      // Ignore worker events after the user stopped/turned off Live, and drop
      // late audio events from the previous utterance while half-duplex muted
      // for TTS. A replay reset is still applied while active.
      if (!this.active) return;
      if (this.paused && !replay) return;
      if (replay) {
        const pending = this.pendingReplay;
        this.pendingReplay = null;
        this.switchingLanguage = false;
        this.detectingLanguage = false;
        this.resetTranscript();
        if (typeof message.language === 'string') this.language = message.language;
        if (typeof message.model === 'string') this.currentModel = this.modelInfoForFile(message.model);
        this.languageP = pending && pending.model === this.currentModel.file ? pending.p : 0;
      }
      let finalized: { text: string; eouP: number } | null = null;
      for (const event of events) {
        const result = this.applyEvent(event, replay);
        if (result) finalized = result;
      }
      this.emit();
      if (finalized && this.active) {
        this.onEndOfUtterance?.({
          text: finalized.text,
          language: this.language,
          eouP: finalized.eouP,
        });
      }
      return;
    }
    if (type === 'probs') {
      const id = Number(message.id ?? 0);
      const waiter = this.lidWaiters.get(id);
      if (!waiter) return;
      this.lidWaiters.delete(id);
      const top = Array.isArray(message.top) ? (message.top as TinyAsrTopLanguage[]) : null;
      waiter(top);
      return;
    }
    if (type === 'stopped') {
      // A new session start may already be in-flight; ignore the stale
      // acknowledgement from the previous stop so its 'started' can finish.
      if (this.startWaiter) return;
      this.sessionStarted = false;
      this.active = false;
      this.paused = false;
      this.micLevel = 0;
      this.resetSpeechOnset();
      this.loading = false;
      this.switchingLanguage = false;
      this.detectingLanguage = false;
      this.pendingReplay = null;
      this.status = this.fullTranscript() ? 'Speech detected' : 'Stopped';
      this.emit();
      return;
    }
    if (type === 'error') {
      const detail = String(message.message ?? 'TinyASR failed.');
      const context = String(message.context ?? '');
      if (context === 'replay') {
        this.switchingLanguage = false;
        this.pendingReplay = null;
        this.detectingLanguage = false;
        console.warn('[tinyasr] language switch failed.', detail);
        this.emit();
        return;
      }
      this.handleFailure(new Error(detail), context);
    }
  }

  private handleFailure(error: Error, context = ''): void {
    const message = error.message || 'TinyASR failed.';
    this.paused = false;
    this.micLevel = 0;
    this.resetSpeechOnset();
    this.resolveLidWaiters();
    this.switchingLanguage = false;
    this.pendingReplay = null;
    this.detectingLanguage = false;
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

  private concatRecorded(): Float32Array {
    const all = new Float32Array(this.recordedSamples);
    let offset = 0;
    for (const chunk of this.recordedChunks) {
      all.set(chunk, offset);
      offset += chunk.length;
    }
    return all;
  }

  private predict(samples: Float32Array): Promise<TinyAsrTopLanguage[] | null> {
    if (!this.worker || !this.ready) return Promise.resolve(null);
    const id = ++this.lidSeq;
    return new Promise((resolve) => {
      this.lidWaiters.set(id, resolve);
      try {
        this.worker!.postMessage({ type: 'predict', id, samples }, [samples.buffer]);
      } catch (error) {
        this.lidWaiters.delete(id);
        console.warn('[tinyasr] could not run language detection.', error);
        resolve(null);
      }
    });
  }

  private async detectFromSpeech(speech: Float32Array, sec: number, minP: number): Promise<LidResult | null> {
    const top = await this.predict(speech.slice(0, Math.round(sec * 16000)));
    if (!top || !top.length) return null;
    const best = top[0];
    return {
      lang: best.lang,
      p: best.p,
      top,
      sure: best.p >= minP && best.lang !== 'other' && best.lang !== 'nospeech',
    };
  }

  private likeliest(result: LidResult): TinyAsrTopLanguage | null {
    return result.top.find((candidate) => candidate.p >= 0.1 && tinyAsrModelForLanguage(candidate.lang)) ?? null;
  }

  private autoStep(): void {
    if (
      !this.autoDetect ||
      !this.active ||
      this.lidBusy ||
      this.switchingLanguage ||
      this.lidStep >= TINYASR_LID_AT.length
    ) {
      return;
    }
    const [sec, minP] = TINYASR_LID_AT[this.lidStep];
    if (this.recordedSamples < sec * 16000 || this.recordedSamples < this.lidRetryAt) return;
    const speech = speechOnly(this.concatRecorded());
    if (speech.length < sec * 16000) {
      this.lidRetryAt = this.recordedSamples + 4000;
      return;
    }
    const gen = this.sessionId;
    this.lidBusy = true;
    this.detectingLanguage = true;
    this.emit();
    void this.detectFromSpeech(speech, sec, minP)
      .then((result) => {
        if (gen !== this.sessionId) return;
        this.lidBusy = false;
        this.detectingLanguage = false;
        if (!this.active || this.paused) {
          this.emit();
          return;
        }
        this.lidStep += 1;
        if (!result) {
          this.emit();
          return;
        }
        if (!result.sure) {
          this.emit();
          return;
        }
        const modelInfo = tinyAsrModelForLanguage(result.lang);
        if (!modelInfo) {
          this.status = `Speech detected — sounds like ${tinyAsrLanguageName(result.lang)} (${Math.round(result.p * 100)}%), no model loaded`;
          this.emit();
          return;
        }
        const langCode = tinyAsrLanguageForModel(result.lang, modelInfo);
        if (langCode === this.language) {
          this.lidConfirmed = true;
          this.languageP = result.p;
          this.saveLanguage(langCode);
          this.status = 'Listening';
          this.emit();
          return;
        }
        if (this.lidConfirmed && result.p < 0.8) {
          this.emit();
          return;
        }
        this.lidConfirmed = true;
        this.saveLanguage(langCode);
        this.startLanguageSwitch(langCode, modelInfo.file, result.p, gen);
      })
      .catch((error) => {
        if (gen !== this.sessionId) return;
        this.lidBusy = false;
        this.detectingLanguage = false;
        console.warn('[tinyasr] language detection failed.', error);
        this.emit();
      });
  }

  private startLanguageSwitch(language: string, model: string, p: number, gen: number): void {
    if (gen !== this.sessionId || !this.worker || !this.ready) return;
    this.switchingLanguage = true;
    this.pendingReplay = { language, model, p };
    this.status = `Switching to ${tinyAsrLanguageName(language)}…`;
    this.emit();
    this.worker.postMessage({
      type: 'replay',
      model,
      lang: language,
      chunks: this.recordedChunks,
      finish: !this.active,
    });
  }

  private async finalizeOnStop(gen: number): Promise<void> {
    if (!this.autoDetect || this.lidConfirmed || !this.ready || !this.recordedChunks.length) return;
    const speech = speechOnly(this.concatRecorded());
    const sec = speech.length / 16000;
    if (sec < 0.5 || sec > 30) return;
    const result = await this.detectFromSpeech(speech, sec, 0.6);
    if (gen !== this.sessionId || !result) return;
    if (result.sure) {
      const modelInfo = tinyAsrModelForLanguage(result.lang);
      if (!modelInfo) return;
      const langCode = tinyAsrLanguageForModel(result.lang, modelInfo);
      this.saveLanguage(langCode);
      if (langCode !== this.language) this.startLanguageSwitch(langCode, modelInfo.file, result.p, gen);
      return;
    }
    const candidate = this.likeliest(result);
    if (!candidate || candidate.p < TINYASR_LID_MOVE) return;
    const modelInfo = tinyAsrModelForLanguage(candidate.lang);
    if (!modelInfo) return;
    const langCode = tinyAsrLanguageForModel(candidate.lang, modelInfo);
    if (langCode === this.language) return;
    this.saveLanguage(langCode);
    this.startLanguageSwitch(langCode, modelInfo.file, candidate.p, gen);
  }

  private resetSpeechOnset(): void {
    this.speechActive = false;
    this.speechLoudFrames = 0;
    this.speechQuietFrames = 0;
  }

  private updateSpeechOnset(rms: number): void {
    const threshold = Math.min(0.045, Math.max(0.01, this.noiseFloor * 3.2));
    if (!this.speechActive) {
      if (rms < threshold) {
        this.noiseFloor += (rms - this.noiseFloor) * 0.02;
        this.noiseFloor = Math.min(0.03, Math.max(0.0005, this.noiseFloor));
      }
      if (rms >= threshold) {
        this.speechLoudFrames += 1;
        if (this.speechLoudFrames >= 3) {
          this.speechActive = true;
          this.speechLoudFrames = 0;
          this.speechQuietFrames = 0;
          this.emit();
          this.onSpeechStart?.();
        }
      } else {
        this.speechLoudFrames = 0;
      }
      return;
    }
    if (rms >= threshold * 0.5) {
      this.speechQuietFrames = 0;
    } else {
      this.speechQuietFrames += 1;
      if (this.speechQuietFrames >= 12) {
        this.speechActive = false;
        this.speechQuietFrames = 0;
        this.speechLoudFrames = 0;
        this.emit();
      }
    }
  }

  private handleMicChunk(samples: Float32Array): void {
    if (this.paused) return;
    if (!this.active || !this.capture || !this.sessionStarted || !this.worker) return;
    let peak = 0;
    let sumSquares = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i];
      sumSquares += sample * sample;
      const value = Math.abs(sample);
      if (value > peak) peak = value;
    }
    const rms = Math.sqrt(sumSquares / Math.max(1, samples.length));
    const target = Math.min(1, Math.max(0, (rms - 0.003) / 0.12));
    this.micLevel += (target - this.micLevel) * (target > this.micLevel ? 0.6 : 0.18);
    if (this.micLevel < 0.002) this.micLevel = 0;
    this.updateSpeechOnset(rms);
    this.micHeard += samples.length;
    if (peak > this.micPeak) this.micPeak = peak;
    if (this.capture.raw && !this.switchingMic && this.micHeard >= 32000 && this.micPeak < 0.001) {
      this.switchingMic = true;
      void this.switchToProcessedMic();
    }
    this.recordedChunks.push(samples.slice());
    this.recordedSamples += samples.length;
    this.worker.postMessage({ type: 'audio', samples }, [samples.buffer]);
    this.autoStep();
    const now = performance.now();
    if (now - this.lastLevelEmit >= 45) {
      this.lastLevelEmit = now;
      this.emit();
    }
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
    this.sessionId += 1;
    const gen = this.sessionId;
    this.language = this.resolveInitialLanguage();
    this.currentModel = tinyAsrModelForLanguage(this.language) ?? TINYASR_MODELS[0];
    this.languageP = 0;
    this.detectingLanguage = false;
    this.lidStep = 0;
    this.lidBusy = false;
    this.lidConfirmed = false;
    this.lidRetryAt = 0;
    this.switchingLanguage = false;
    this.pendingReplay = null;
    this.recordedChunks = [];
    this.recordedSamples = 0;
    this.paused = false;
    this.micLevel = 0;
    this.lastLevelEmit = 0;
    this.noiseFloor = 0.002;
    this.resetSpeechOnset();
    this.active = true;
    this.loading = true;
    this.error = '';
    this.progress = 0;
    this.status = 'Requesting microphone…';
    this.resetTranscript();
    this.emit();

    const model = tinyAsrModelForLanguage(this.language) ?? TINYASR_MODELS[0];
    const initialLanguage = tinyAsrLanguageForModel(this.language, model);
    // Processed capture enables the browser's WebRTC-style echo cancellation,
    // noise suppression and AGC so full-duplex barge-in is usable with speakers.
    const micPromise = this.openCapture(false);
    const readyPromise = this.ensureReady(model.file);
    const [micResult, readyResult] = await Promise.allSettled([micPromise, readyPromise]);
    let capture: MicCapture | null = micResult.status === 'fulfilled' ? micResult.value : null;
    try {
      if (readyResult.status === 'rejected') throw readyResult.reason;
      if (micResult.status === 'rejected') throw micResult.reason;
      if (!capture) throw new Error('Microphone capture did not start.');
      if (!this.active || gen !== this.sessionId) {
        this.closeCapture(capture);
        return;
      }
      this.capture = capture;
      await this.startWorkerSession(model.file, tinyAsrLanguageForModel(this.language, model));
      if (!this.active || !this.capture || gen !== this.sessionId) {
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
      // Clear anything an old stopped session's final replay may have posted
      // while this session was starting.
      this.resetTranscript();
      this.language = initialLanguage;
      this.currentModel = model;
      this.languageP = 0;
      this.switchingLanguage = false;
      this.pendingReplay = null;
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

  stop(finalizeLanguage = true): void {
    if (!this.active && !this.loading) return;
    const wasReady = this.ready;
    const wasListening = this.sessionStarted;
    const gen = this.sessionId;
    this.active = false;
    this.loading = false;
    this.sessionStarted = false;
    this.detectingLanguage = false;
    this.paused = false;
    this.micLevel = 0;
    this.resetSpeechOnset();
    this.committed = [];
    this.open = [];
    this.tail = [];
    this.recordedChunks = [];
    this.recordedSamples = 0;
    this.pendingUtterance = [];
    this.pendingEou = null;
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
      if (finalizeLanguage && wasListening && this.autoDetect) void this.finalizeOnStop(gen);
      return;
    }
    // Cancel a model load/download that has not finished yet.
    const waiter = this.readyWaiter;
    this.readyWaiter = null;
    this.resolveLidWaiters();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.ready = false;
    this.switchingLanguage = false;
    this.pendingReplay = null;
    this.status = 'Stopped';
    this.progress = 0;
    this.emit();
    waiter?.reject(new Error('Cancelled'));
    startWaiter?.reject(new Error('Cancelled'));
  }

  /** Mute the microphone while keeping the session/transcript alive (half-duplex). */
  pause(): void {
    if (!this.active || this.paused) return;
    this.paused = true;
    this.micLevel = 0;
    this.resetSpeechOnset();
    this.pendingUtterance = [];
    this.pendingEou = null;
    this.open = [];
    this.tail = [];
    this.status = 'Paused';
    this.emit();
  }

  /**
   * Clear the per-turn STT text and replay/LID buffers while keeping the
   * current language and worker session. Called after an utterance is sent so
   * the left transcript area starts clean on the next turn.
   */
  clearTurnTranscript(): void {
    this.committed = [];
    this.open = [];
    this.tail = [];
    this.pendingUtterance = [];
    this.pendingEou = null;
    this.recordedChunks = [];
    this.recordedSamples = 0;
    this.lidStep = 0;
    this.lidRetryAt = 0;
    this.lidConfirmed = false;
    this.micLevel = 0;
    this.resetSpeechOnset();
    this.emit();
  }

  /** Resume microphone processing after speech playback finishes. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.resetSpeechOnset();
    if (this.active) {
      this.status = 'Listening';
      this.emit();
    }
  }

  dispose(): void {
    this.stop();
    this.resolveLidWaiters();
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
    this.active = false;
    this.loading = false;
    this.closeCapture(this.capture);
    this.capture = null;
  }
}
