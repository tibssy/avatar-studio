/**
 * Shared TTS playback types and mouth-shape helpers for PocketTTS's ONNX
 * WebGPU runtime.
 */
import type { LlmEmotionTag } from './llm/emotionTags';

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
  // No native phonemes are exposed by PocketTTS, so vary the mouth shape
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
