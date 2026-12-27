/**
 * Shared TTS catalog for Avatar Live and Avatar Studio.
 *
 * Engines are the MediaPipe TTS task models. PocketTTS also supports external
 * cloned voice-state `.safetensors` files; those voices are addressed as
 * `clone:<pocket-voice-id>` and played through the ONNX WebGPU Pocket runner.
 */

export type TtsEngineId = 'off' | 'pocket' | 'phonon' | 'kokoro';

export type MediaPipeTtsModelId = Exclude<TtsEngineId, 'off'>;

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
  { id: 'pocket', label: 'PocketTTS-100M', description: 'MediaPipe CPU · English · built-in + cloned voices' },
  { id: 'phonon', label: 'Phonon-31M', description: 'MediaPipe CPU · English · 5 voices' },
  { id: 'kokoro', label: 'Kokoro-82M', description: 'MediaPipe · 9 languages · 54 voices' },
  { id: 'off', label: 'Off (procedural Talk)', description: 'Silent procedural mouth motion' },
];

export const BUILTIN_VOICES: Record<MediaPipeTtsModelId, string[]> = {
  pocket: ['alba', 'marius', 'javert', 'jean', 'fantine', 'cosette', 'eponine', 'azelma'],
  phonon: ['freya', 'claire', 'lukas', 'sofia', 'lucas'],
  kokoro: [
    'af_alloy', 'af_aoede', 'af_bella', 'af_heart', 'af_jessica', 'af_kore', 'af_nicole', 'af_nova',
    'af_river', 'af_sarah', 'af_sky', 'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam',
    'am_michael', 'am_onyx', 'am_puck', 'am_santa', 'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily',
    'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis', 'ef_dora', 'em_alex', 'em_santa', 'ff_siwis',
    'hf_alpha', 'hf_beta', 'hm_omega', 'hm_psi', 'if_sara', 'im_nicola', 'jf_alpha', 'jf_gongitsune',
    'jf_nezumi', 'jf_tebukuro', 'jm_kumo', 'pf_dora', 'pm_alex', 'pm_santa', 'zf_xiaobei',
    'zf_xiaoni', 'zf_xiaoxiao', 'zf_xiaoyi', 'zm_yunjian', 'zm_yunxi', 'zm_yunxia', 'zm_yunyang',
  ],
};

export const DEFAULT_VOICES: Record<MediaPipeTtsModelId, string> = {
  pocket: 'alba',
  phonon: 'freya',
  kokoro: 'am_michael',
};

const MODEL_ALIASES: Record<string, TtsEngineId> = {
  off: 'off',
  '0': 'off',
  pocket: 'pocket',
  pockettts: 'pocket',
  'pocket-tts': 'pocket',
  'pocket-tts-100m': 'pocket',
  phonon: 'phonon',
  'phonon-31m': 'phonon',
  kokoro: 'kokoro',
  'kokoro-82m': 'kokoro',
  '1': 'kokoro',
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
