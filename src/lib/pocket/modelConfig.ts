/**
 * PocketTTS model/voice asset locations.
 *
 * Production builds read the explicit Vite env vars. When only the WebGPU base
 * is configured, the CPU bundle and shared built-in voice states are served from
 * a sibling `pocket-tts-cpu/` directory in the same `tts-models` bucket.
 */

const env = import.meta.env as Record<string, string | undefined>;

function trim(value: string | undefined): string {
  return value?.trim() ?? '';
}

function withTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}

export function pocketWebGpuModelBase(): string {
  return withTrailingSlash(trim(env.VITE_POCKET_WEBGPU_MODEL_BASE) || '/__local-models/pocket-tts-webgpu/');
}

export function pocketCpuModelBase(): string {
  const explicit = trim(env.VITE_POCKET_CPU_MODEL_BASE);
  if (explicit) return withTrailingSlash(explicit);
  const webgpu = trim(env.VITE_POCKET_WEBGPU_MODEL_BASE);
  if (webgpu && /^https?:\/\//i.test(webgpu)) {
    try {
      return new URL('../pocket-tts-cpu/', withTrailingSlash(webgpu)).href;
    } catch {
      // Fall through to the local dev path.
    }
  }
  return '/__local-models/pocket-tts-cpu/';
}

export function resolvePocketBase(base: string, baseHref: string): string {
  return new URL(withTrailingSlash(base), baseHref).href;
}

export function pocketVoiceUrl(voice: string, baseHref: string): string {
  return new URL(`${pocketCpuModelBase()}voices/${encodeURIComponent(voice)}.safetensors`, baseHref).href;
}
