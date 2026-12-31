/**
 * Lightweight Web Audio voice effects for PocketTTS playback.
 *
 * The presets are synthetic voice characters built entirely from native Web
 * Audio nodes: parallel ring modulation and a short modulated feedback comb
 * feed a soft-saturating waveshaper, band-shaping filters, compressor and a
 * short synthetic room tail. No audio samples leave the browser or need to be
 * downloaded.
 */

export type VoiceFxId = 'none' | 'glados' | 'robot';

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

interface VoiceFxPreset {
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
  crushSteps: number;
  dryMix: number;
  reverbMix: number;
}

const PRESETS: Record<Exclude<VoiceFxId, 'none'>, VoiceFxPreset> = {
  glados: {
    highpassHz: 125,
    lowpassHz: 7600,
    presenceHz: 2400,
    presenceDb: 2.5,
    ringHz: 46,
    ringMix: 0.16,
    combMs: 2.4,
    combMix: 0.22,
    combFeedback: 0.22,
    lfoHz: 0.35,
    lfoDepthMs: 0.18,
    drive: 1.25,
    crushSteps: 0,
    dryMix: 0.82,
    reverbMix: 0.06,
  },
  robot: {
    highpassHz: 180,
    lowpassHz: 5800,
    presenceHz: 1700,
    presenceDb: 3.5,
    ringHz: 58,
    ringMix: 0.3,
    combMs: 3.2,
    combMix: 0.3,
    combFeedback: 0.32,
    lfoHz: 0.45,
    lfoDepthMs: 0.3,
    drive: 1.9,
    crushSteps: 96,
    dryMix: 0.72,
    reverbMix: 0.03,
  },
};

export interface VoiceFxChain {
  effect: Exclude<VoiceFxId, 'none'>;
  input: GainNode;
  output: GainNode;
  nodeCount: number;
  disconnect(): void;
}

function makeShaperCurve(drive: number, crushSteps: number): Float32Array<ArrayBuffer> {
  const size = 2048;
  const curve = new Float32Array(new ArrayBuffer(size * 4));
  const norm = Math.tanh(drive) || 1;
  for (let i = 0; i < size; i += 1) {
    const x = (i / (size - 1)) * 2 - 1;
    let y = Math.tanh(x * drive) / norm;
    if (crushSteps > 0) y = Math.round(y * crushSteps) / crushSteps;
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
): VoiceFxChain | null {
  const normalized = normalizeVoiceFx(effect);
  if (normalized === 'none') return null;
  const preset = PRESETS[normalized];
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
  shaper.curve = makeShaperCurve(preset.drive, preset.crushSteps);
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
