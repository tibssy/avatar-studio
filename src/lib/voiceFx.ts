/**
 * Lightweight Web Audio voice effects for PocketTTS playback.
 *
 * The presets are synthetic voice characters built entirely from native Web
 * Audio nodes: parallel ring modulation and a short modulated feedback comb
 * feed a soft-saturating waveshaper, band-shaping filters, compressor and a
 * short synthetic room tail. No audio samples leave the browser or need to be
 * downloaded. The Custom effect exposes the same parameters as editable
 * sliders in Avatar Studio.
 */

export type VoiceFxId = 'none' | 'glados' | 'robot' | 'elf' | 'custom';
export type VoiceFxPresetId = Exclude<VoiceFxId, 'none' | 'custom'>;

export interface VoiceFxParams {
  highpassHz: number;
  lowpassHz: number;
  presenceHz: number;
  presenceDb: number;
  ringHz: number;
  ringMix: number;
  combMs: number;
  combMix: number;
  combFeedback: number;
  lfoHz: number;
  lfoDepthMs: number;
  drive: number;
  /** 0 = no bit-crushing; higher values quantize more coarsely. */
  crush: number;
  dryMix: number;
  reverbMix: number;
}

export const VOICE_FX_PARAM_LIMITS: Record<
  keyof VoiceFxParams,
  { min: number; max: number; step: number }
> = {
  highpassHz: { min: 60, max: 500, step: 5 },
  lowpassHz: { min: 2500, max: 12000, step: 100 },
  presenceHz: { min: 1000, max: 5000, step: 100 },
  presenceDb: { min: 0, max: 8, step: 0.1 },
  ringHz: { min: 15, max: 120, step: 1 },
  ringMix: { min: 0, max: 0.7, step: 0.01 },
  combMs: { min: 0.5, max: 8, step: 0.1 },
  combMix: { min: 0, max: 0.7, step: 0.01 },
  combFeedback: { min: 0, max: 0.7, step: 0.01 },
  lfoHz: { min: 0.05, max: 4, step: 0.01 },
  lfoDepthMs: { min: 0, max: 1.5, step: 0.01 },
  drive: { min: 1, max: 4, step: 0.05 },
  crush: { min: 0, max: 1, step: 0.01 },
  dryMix: { min: 0, max: 1, step: 0.01 },
  reverbMix: { min: 0, max: 0.35, step: 0.01 },
};

export const VOICE_FX_PRESETS: Record<VoiceFxPresetId, Readonly<VoiceFxParams>> = {
  glados: {
    highpassHz: 150,
    lowpassHz: 7200,
    presenceHz: 2800,
    presenceDb: 3.8,
    ringHz: 52,
    ringMix: 0.29,
    combMs: 1.9,
    combMix: 0.38,
    combFeedback: 0.4,
    lfoHz: 0.38,
    lfoDepthMs: 0.22,
    drive: 1.55,
    crush: 0,
    dryMix: 0.74,
    reverbMix: 0.07,
  },
  robot: {
    highpassHz: 200,
    lowpassHz: 5200,
    presenceHz: 2000,
    presenceDb: 4.8,
    ringHz: 64,
    ringMix: 0.4,
    combMs: 2.6,
    combMix: 0.4,
    combFeedback: 0.46,
    lfoHz: 0.5,
    lfoDepthMs: 0.34,
    drive: 2.2,
    crush: 0.72,
    dryMix: 0.63,
    reverbMix: 0.03,
  },
  elf: {
    highpassHz: 110,
    lowpassHz: 9500,
    presenceHz: 3400,
    presenceDb: 4.2,
    ringHz: 29,
    ringMix: 0.12,
    combMs: 5.2,
    combMix: 0.34,
    combFeedback: 0.28,
    lfoHz: 0.72,
    lfoDepthMs: 0.6,
    drive: 1.15,
    crush: 0,
    dryMix: 0.84,
    reverbMix: 0.16,
  },
};

export const DEFAULT_CUSTOM_VOICE_FX: Readonly<VoiceFxParams> = {
  highpassHz: 140,
  lowpassHz: 7000,
  presenceHz: 2600,
  presenceDb: 3,
  ringHz: 48,
  ringMix: 0.25,
  combMs: 2.4,
  combMix: 0.3,
  combFeedback: 0.32,
  lfoHz: 0.4,
  lfoDepthMs: 0.22,
  drive: 1.5,
  crush: 0,
  dryMix: 0.78,
  reverbMix: 0.06,
};

export interface VoiceFxOption {
  id: VoiceFxId;
  label: string;
  description: string;
}

export const VOICE_FX_OPTIONS: readonly VoiceFxOption[] = [
  { id: 'none', label: 'None (natural voice)', description: 'Play the PocketTTS voice without effects.' },
  {
    id: 'glados',
    label: 'GLaDOS-inspired (calm AI)',
    description: 'Smooth, close, slightly metallic AI-assistant voice with subtle ring modulation.',
  },
  {
    id: 'robot',
    label: 'Robot (metallic synth)',
    description: 'More pronounced ring modulation, comb resonance and light bit-crushing.',
  },
  {
    id: 'elf',
    label: 'Elf (ethereal shimmer)',
    description: 'Bright, airy, shimmering voice with a gentle flanger-comb and room tail.',
  },
  {
    id: 'custom',
    label: 'Custom (manual sliders)',
    description: 'Build your own effect with the sliders below.',
  },
] as const;

export const DEFAULT_VOICE_FX: VoiceFxId = 'none';

const VOICE_FX_ALIASES: Record<string, VoiceFxId> = {
  none: 'none',
  off: 'none',
  dry: 'none',
  natural: 'none',
  '0': 'none',
  glados: 'glados',
  'glados-inspired': 'glados',
  'gla-dos': 'glados',
  ai: 'glados',
  robot: 'robot',
  robotic: 'robot',
  machine: 'robot',
  elf: 'elf',
  elven: 'elf',
  ethereal: 'elf',
  shimmer: 'elf',
  custom: 'custom',
  manual: 'custom',
  advanced: 'custom',
};

export function parseVoiceFx(value: unknown): VoiceFxId | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  return VOICE_FX_ALIASES[normalized] ?? null;
}

export function normalizeVoiceFx(value: unknown): VoiceFxId {
  return parseVoiceFx(value) ?? DEFAULT_VOICE_FX;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

export function normalizeVoiceFxParams(
  value: unknown,
  base: Partial<VoiceFxParams> = DEFAULT_CUSTOM_VOICE_FX,
): VoiceFxParams {
  const raw = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const out = {} as VoiceFxParams;
  for (const key of Object.keys(VOICE_FX_PARAM_LIMITS) as Array<keyof VoiceFxParams>) {
    const limits = VOICE_FX_PARAM_LIMITS[key];
    const fallback = Number.isFinite(base[key]) ? Number(base[key]) : DEFAULT_CUSTOM_VOICE_FX[key];
    out[key] = clampNumber(raw[key], fallback, limits.min, limits.max);
  }
  return out;
}

export function resolveVoiceFxParams(
  effect: VoiceFxId,
  customParams?: unknown,
): VoiceFxParams | null {
  const normalized = normalizeVoiceFx(effect);
  if (normalized === 'none') return null;
  if (normalized === 'custom') return normalizeVoiceFxParams(customParams);
  return { ...VOICE_FX_PRESETS[normalized] };
}

export interface VoiceFxChain {
  effect: Exclude<VoiceFxId, 'none'>;
  params: VoiceFxParams;
  input: GainNode;
  output: GainNode;
  nodeCount: number;
  disconnect(): void;
}

function makeShaperCurve(drive: number, crush: number): Float32Array<ArrayBuffer> {
  const size = 2048;
  const curve = new Float32Array(new ArrayBuffer(size * 4));
  const norm = Math.tanh(drive) || 1;
  const steps = crush > 0 ? Math.max(8, Math.round(256 - clampNumber(crush, 0, 0, 1) * 224)) : 0;
  for (let i = 0; i < size; i += 1) {
    const x = (i / (size - 1)) * 2 - 1;
    let y = Math.tanh(x * drive) / norm;
    if (steps > 0) y = Math.round(y * steps) / steps;
    curve[i] = y;
  }
  return curve;
}

function createImpulseResponse(context: BaseAudioContext, seconds: number): AudioBuffer {
  const rate = context.sampleRate || 48000;
  const length = Math.max(1, Math.round(rate * seconds));
  const buffer = context.createBuffer(1, length, rate);
  const data = buffer.getChannelData(0);
  let state = 0x9e3779b9;
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const noise = (state / 0x100000000) * 2 - 1;
    const tail = 1 - i / length;
    data[i] = noise * tail * tail * tail;
  }
  return buffer;
}

export function createVoiceFxChain(
  context: BaseAudioContext,
  effect: VoiceFxId,
  customParams?: unknown,
): VoiceFxChain | null {
  const normalized = normalizeVoiceFx(effect);
  const preset = resolveVoiceFxParams(normalized, customParams);
  if (normalized === 'none' || !preset) return null;
  const nodes: AudioNode[] = [];
  const oscillators: OscillatorNode[] = [];
  const track = <T extends AudioNode>(node: T): T => {
    nodes.push(node);
    return node;
  };

  const input = track(context.createGain());
  const highpass = track(context.createBiquadFilter());
  highpass.type = 'highpass';
  highpass.frequency.value = preset.highpassHz;
  highpass.Q.value = 0.7;
  input.connect(highpass);

  const dry = track(context.createGain());
  dry.gain.value = preset.dryMix;
  highpass.connect(dry);

  const mix = track(context.createGain());
  mix.gain.value = 1;
  dry.connect(mix);

  // Parallel metallic processors: a ring modulator and a short feedback comb.
  const ringGain = track(context.createGain());
  ringGain.gain.value = 0;
  const ringOsc = context.createOscillator();
  ringOsc.type = 'sine';
  ringOsc.frequency.value = preset.ringHz;
  ringOsc.connect(ringGain.gain);
  ringOsc.start();
  oscillators.push(ringOsc);
  highpass.connect(ringGain);
  const ringMix = track(context.createGain());
  ringMix.gain.value = preset.ringMix;
  ringGain.connect(ringMix);
  ringMix.connect(mix);

  const comb = track(context.createDelay(0.05));
  comb.delayTime.value = preset.combMs / 1000;
  highpass.connect(comb);
  const feedback = track(context.createGain());
  feedback.gain.value = preset.combFeedback;
  comb.connect(feedback);
  feedback.connect(comb);
  const combMix = track(context.createGain());
  combMix.gain.value = preset.combMix;
  comb.connect(combMix);
  combMix.connect(mix);

  const lfo = context.createOscillator();
  lfo.type = 'sine';
  lfo.frequency.value = preset.lfoHz;
  const lfoDepth = track(context.createGain());
  lfoDepth.gain.value = preset.lfoDepthMs / 1000;
  lfo.connect(lfoDepth);
  lfoDepth.connect(comb.delayTime);
  lfo.start();
  oscillators.push(lfo);

  const shaper = track(context.createWaveShaper());
  shaper.curve = makeShaperCurve(preset.drive, preset.crush);
  shaper.oversample = '2x';
  mix.connect(shaper);

  const presence = track(context.createBiquadFilter());
  presence.type = 'peaking';
  presence.frequency.value = preset.presenceHz;
  presence.Q.value = 0.9;
  presence.gain.value = preset.presenceDb;
  shaper.connect(presence);

  const lowpass = track(context.createBiquadFilter());
  lowpass.type = 'lowpass';
  lowpass.frequency.value = preset.lowpassHz;
  lowpass.Q.value = 0.7;
  presence.connect(lowpass);

  const compressor = track(context.createDynamicsCompressor());
  compressor.threshold.value = -18;
  compressor.knee.value = 12;
  compressor.ratio.value = 3;
  compressor.attack.value = 0.005;
  compressor.release.value = 0.12;
  lowpass.connect(compressor);

  const output = track(context.createGain());
  output.gain.value = 1;
  compressor.connect(output);
  output.connect(context.destination);

  if (preset.reverbMix > 0) {
    const convolver = track(context.createConvolver());
    convolver.buffer = createImpulseResponse(context, 0.18);
    const wet = track(context.createGain());
    wet.gain.value = preset.reverbMix;
    compressor.connect(convolver);
    convolver.connect(wet);
    wet.connect(output);
  }

  return {
    effect: normalized,
    params: preset,
    input,
    output,
    nodeCount: nodes.length,
    disconnect: () => {
      for (const oscillator of oscillators) {
        try {
          oscillator.stop();
        } catch {
          // Already stopped or context closed.
        }
      }
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {
          // Already disconnected.
        }
      }
    },
  };
}
