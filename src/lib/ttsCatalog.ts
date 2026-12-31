import { normalizeVoiceFx, normalizeVoiceFxParams, type VoiceFxId, type VoiceFxParams } from './voiceFx';

export type { VoiceFxId, VoiceFxParams } from './voiceFx';

/**
 * Shared TTS catalog for Avatar Live and Avatar Studio.
 *
 * PocketTTS is available as the ONNX WebGPU runner (`pocket`) and the split
 * int8 CPU/WASM runner (`pocket-cpu`). Both support the 8 hosted built-in
 * voice states (Alba default) plus external cloned `.safetensors` voice-state
 * files addressed as `clone:<pocket-voice-id>`.
 */

export type TtsEngineId = 'off' | 'pocket' | 'pocket-cpu';

export type PocketTtsModelId = Exclude<TtsEngineId, 'off'>;

export interface AvatarTtsConfig {
  engine: TtsEngineId;
  voice: string;
  /** Phrase spoken when the user presses Talk (falls back to the default). */
  text?: string;
  /** Optional Web Audio character effect applied to PocketTTS playback. */
  voiceFx?: VoiceFxId;
  /** Slider parameters used when voiceFx is custom. */
  voiceFxParams?: VoiceFxParams;
}

export const MAX_TALK_TEXT_LENGTH = 500;

/** Neutral fallback phrase used when an avatar has no per-avatar Talk text. */
export const DEFAULT_TALK_TEXT = "Hello! It's good to see you. How can I help you today?";

export interface PocketVoiceAsset {
  id: string;
  label: string;
  url: string;
  storagePath?: string;
}

export const CLONED_VOICE_PREFIX = 'clone:';

export const POCKET_BUILTIN_VOICES = [
  'alba',
  'azelma',
  'cosette',
  'eponine',
  'fantine',
  'javert',
  'jean',
  'marius',
] as const;

export const TTS_ENGINES: Array<{
  id: TtsEngineId;
  label: string;
  description: string;
}> = [
  { id: 'pocket', label: 'PocketTTS-100M (WebGPU)', description: 'WebGPU · English · 8 built-in + cloned voices' },
  { id: 'pocket-cpu', label: 'PocketTTS-100M (CPU)', description: 'CPU/WASM · English · 8 built-in + cloned voices' },
  { id: 'off', label: 'Off (procedural Talk)', description: 'Silent procedural mouth motion' },
];

export const BUILTIN_VOICES: Record<PocketTtsModelId, string[]> = {
  pocket: [...POCKET_BUILTIN_VOICES],
  'pocket-cpu': [...POCKET_BUILTIN_VOICES],
};

export const DEFAULT_VOICES: Record<PocketTtsModelId, string> = {
  pocket: 'alba',
  'pocket-cpu': 'alba',
};

const MODEL_ALIASES: Record<string, TtsEngineId> = {
  off: 'off',
  '0': 'off',
  pocket: 'pocket',
  pockettts: 'pocket',
  'pocket-tts': 'pocket',
  'pocket-tts-100m': 'pocket',
  'pocket-cpu': 'pocket-cpu',
  'pocket-cpu-100m': 'pocket-cpu',
  'pocket-tts-cpu': 'pocket-cpu',
  'pocket-wasm': 'pocket-cpu',
  cpu: 'pocket-cpu',
};

export function parseTtsEngine(value: string | null | undefined): TtsEngineId | null {
  const normalized = (value ?? '').trim().toLowerCase();
  if (!normalized) return null;
  return MODEL_ALIASES[normalized] ?? null;
}

export function defaultVoiceFor(engine: TtsEngineId): string {
  return engine === 'off' ? '' : DEFAULT_VOICES[engine];
}

export function isPocketEngine(engine: TtsEngineId): engine is PocketTtsModelId {
  return engine === 'pocket' || engine === 'pocket-cpu';
}

export function isClonedVoice(engine: TtsEngineId, voice: string): boolean {
  return isPocketEngine(engine) && voice.startsWith(CLONED_VOICE_PREFIX);
}

export function normalizeBuiltinVoice(engine: TtsEngineId, voice: string): string {
  if (engine === 'off') return '';
  const trimmed = voice.trim();
  if (isClonedVoice(engine, trimmed)) return trimmed;
  return BUILTIN_VOICES[engine].includes(trimmed) ? trimmed : DEFAULT_VOICES[engine];
}

export function normalizeTalkText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_TALK_TEXT_LENGTH);
}

export function normalizeAvatarTts(value: unknown): AvatarTtsConfig | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const engine = parseTtsEngine(typeof raw.engine === 'string' ? raw.engine : '');
  if (!engine) return undefined;
  const voice = typeof raw.voice === 'string' ? raw.voice.trim() : '';
  const text = normalizeTalkText(raw.text);
  const voiceFx = normalizeVoiceFx(raw.voiceFx);
  const voiceFxParams =
    voiceFx === 'custom' && raw.voiceFxParams && typeof raw.voiceFxParams === 'object'
      ? normalizeVoiceFxParams(raw.voiceFxParams)
      : undefined;
  return {
    engine,
    voice: engine === 'off' ? '' : normalizeBuiltinVoice(engine, voice),
    ...(text ? { text } : {}),
    ...(voiceFx !== 'none' ? { voiceFx } : {}),
    ...(voiceFxParams ? { voiceFxParams } : {}),
  };
}

export function normalizePocketVoiceAssets(value: unknown): PocketVoiceAsset[] {
  if (!Array.isArray(value)) return [];
  const out: PocketVoiceAsset[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.id !== 'string' || typeof raw.url !== 'string') continue;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(raw.id)) continue;
    out.push({
      id: raw.id,
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : raw.id,
      url: raw.url,
      ...(typeof raw.storage_path === 'string' && raw.storage_path.trim()
        ? { storagePath: raw.storage_path.trim() }
        : {}),
    });
  }
  return out;
}
