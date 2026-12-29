/**
 * Shared TTS catalog for Avatar Live and Avatar Studio.
 *
 * PocketTTS runs through the ONNX WebGPU Pocket runner with the built-in Alba
 * voice plus external cloned voice-state `.safetensors` files addressed as
 * `clone:<pocket-voice-id>`.
 */

export type TtsEngineId = 'off' | 'pocket';

export type PocketTtsModelId = Exclude<TtsEngineId, 'off'>;

export interface AvatarTtsConfig {
  engine: TtsEngineId;
  voice: string;
  /** Phrase spoken when the user presses Talk (falls back to the default). */
  text?: string;
}

export const MAX_TALK_TEXT_LENGTH = 500;

export interface PocketVoiceAsset {
  id: string;
  label: string;
  url: string;
  storagePath?: string;
}

export const CLONED_VOICE_PREFIX = 'clone:';

export const TTS_ENGINES: Array<{
  id: TtsEngineId;
  label: string;
  description: string;
}> = [
  { id: 'pocket', label: 'PocketTTS-100M', description: 'WebGPU · English · Alba + cloned voices' },
  { id: 'off', label: 'Off (procedural Talk)', description: 'Silent procedural mouth motion' },
];

export const BUILTIN_VOICES: Record<PocketTtsModelId, string[]> = {
  pocket: ['alba'],
};

export const DEFAULT_VOICES: Record<PocketTtsModelId, string> = {
  pocket: 'alba',
};

const MODEL_ALIASES: Record<string, TtsEngineId> = {
  off: 'off',
  '0': 'off',
  pocket: 'pocket',
  pockettts: 'pocket',
  'pocket-tts': 'pocket',
  'pocket-tts-100m': 'pocket',
  // Legacy MediaPipe TTS avatar rows/URLs fall back to the Pocket WebGPU path.
  phonon: 'pocket',
  'phonon-31m': 'pocket',
  kokoro: 'pocket',
  'kokoro-82m': 'pocket',
  '1': 'pocket',
};

export function parseTtsEngine(value: string | null | undefined): TtsEngineId | null {
  const normalized = (value ?? '').trim().toLowerCase();
  if (!normalized) return null;
  return MODEL_ALIASES[normalized] ?? null;
}

export function defaultVoiceFor(engine: TtsEngineId): string {
  return engine === 'off' ? '' : DEFAULT_VOICES[engine];
}

export function isClonedVoice(engine: TtsEngineId, voice: string): boolean {
  return engine === 'pocket' && voice.startsWith(CLONED_VOICE_PREFIX);
}

export function normalizeBuiltinVoice(engine: TtsEngineId, voice: string): string {
  if (engine === 'off') return '';
  const trimmed = voice.trim();
  if (engine === 'pocket' && trimmed.startsWith(CLONED_VOICE_PREFIX)) return trimmed;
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
  return {
    engine,
    voice: engine === 'off' ? '' : normalizeBuiltinVoice(engine, voice),
    ...(text ? { text } : {}),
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
