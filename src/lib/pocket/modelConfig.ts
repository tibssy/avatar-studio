/**
 * Runtime model and voice asset locations.
 *
 * Production defaults download public models on demand from pinned Hugging
 * Face revisions; voices remain on Supabase Storage. Local dev defaults to
 * gitignored `/__local-models/...` assets and explicit Vite env overrides win
 * in every mode (useful for offline tests and self-hosted mirrors).
 */

const env = import.meta.env as Record<string, string | undefined>;

const TINYASR_REVISION = '0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239';
const POCKET_WEBGPU_REVISION = '5daed3fdec494b7d7c2bb86b1de05e2d994a2481';
const POCKET_CPU_REVISION = '58a6d00cf13d239b6748cb0769f35c580a8f606c';

export const DEFAULT_TINYASR_MODEL_BASE =
  `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${TINYASR_REVISION}/models/`;
export const DEFAULT_POCKET_WEBGPU_MODEL_BASE =
  `https://huggingface.co/danyalmalik/Pocket-TTS-ONNX-WebGPU/resolve/${POCKET_WEBGPU_REVISION}/`;
export const DEFAULT_POCKET_CPU_MODEL_BASE =
  `https://huggingface.co/KevinAHM/pocket-tts-onnx/resolve/${POCKET_CPU_REVISION}/onnx/english_2026-04/`;

function trim(value: string | undefined): string {
  return value?.trim() ?? '';
}

function withTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}

function devOrProd(override: string, local: string, remote: string): string {
  if (override) return withTrailingSlash(override);
  return import.meta.env.DEV ? local : remote;
}

export function tinyAsrModelBase(): string {
  return devOrProd(trim(env.VITE_TINYASR_MODEL_BASE), '/__local-models/tinyasr/', DEFAULT_TINYASR_MODEL_BASE);
}

export function pocketWebGpuModelBase(): string {
  return devOrProd(
    trim(env.VITE_POCKET_WEBGPU_MODEL_BASE),
    '/__local-models/pocket-tts-webgpu/',
    DEFAULT_POCKET_WEBGPU_MODEL_BASE,
  );
}

export function pocketCpuModelBase(): string {
  return devOrProd(
    trim(env.VITE_POCKET_CPU_MODEL_BASE),
    '/__local-models/pocket-tts-cpu/',
    DEFAULT_POCKET_CPU_MODEL_BASE,
  );
}

/**
 * Built-in and cloned voice states stay in Supabase Storage in production.
 * Local dev uses the gitignored local voice directory unless explicitly
 * overridden with VITE_POCKET_VOICES_BASE.
 */
export function pocketVoiceBase(): string {
  const explicit = trim(env.VITE_POCKET_VOICES_BASE);
  if (explicit) return withTrailingSlash(explicit);
  if (!import.meta.env.DEV) {
    const supabase = trim(env.VITE_SUPABASE_URL);
    if (/^https?:\/\//i.test(supabase)) {
      try {
        return new URL(
          '/storage/v1/object/public/tts-models/pocket-tts-cpu/voices/',
          withTrailingSlash(supabase),
        ).href;
      } catch {
        // Fall through to the local dev path.
      }
    }
  }
  return '/__local-models/pocket-tts-cpu/voices/';
}

export function resolvePocketBase(base: string, baseHref: string): string {
  return new URL(withTrailingSlash(base), baseHref).href;
}

export function pocketVoiceUrl(voice: string, baseHref: string): string {
  return new URL(
    `${withTrailingSlash(pocketVoiceBase())}${encodeURIComponent(voice)}.safetensors`,
    baseHref,
  ).href;
}
