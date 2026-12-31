import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { generateAvatarThumbnail } from './thumbnails';
import { validatePocketVoiceSafetensors } from './lib/pocket/safetensors';
import {
  GHOST_EDGE_DEFAULTS,
  GHOST_EDGE_LIMITS,
  normalizeGhostEdges,
  type GhostEdgeSettings,
} from './backgroundGhost';
import {
  AVATAR_TRANSFORM_DEFAULTS,
  AVATAR_TRANSFORM_LIMITS,
  cloneAvatarTransform,
  normalizeAvatarTransform,
  type AvatarTransform,
} from './avatarTransform';
import {
  AVATAR_GHOST_DEFAULTS,
  AVATAR_GHOST_LIMITS,
  cloneAvatarGhost,
  normalizeAvatarGhost,
  type AvatarGhostSettings,
} from './avatarGhost';
import {
  BUILTIN_VOICES,
  CLONED_VOICE_PREFIX,
  TTS_ENGINES,
  defaultVoiceFor,
  isClonedVoice,
  normalizeAvatarTts,
  normalizeBuiltinVoice,
  normalizePocketVoiceAssets,
  normalizeTalkText,
  parseTtsEngine,
  MAX_TALK_TEXT_LENGTH,
  type PocketVoiceAsset,
  type TtsEngineId,
} from './lib/ttsCatalog';
import {
  LLM_SYSTEM_PROMPT_MAX_LENGTH,
  normalizeLlmSystemPrompt,
} from './lib/llm/protocol';
import {
  DEFAULT_CUSTOM_VOICE_FX,
  VOICE_FX_OPTIONS,
  VOICE_FX_PARAM_LIMITS,
  normalizeVoiceFx,
  normalizeVoiceFxParams,
  resolveVoiceFxParams,
  type VoiceFxId,
  type VoiceFxParams,
} from './lib/voiceFx';
import {
  PRIVATE_AVATAR_BUCKET,
  backgroundBucketFor,
  privateAvatarAssetPath,
  publicStorageUrl,
  signAvatarAsset,
  storagePathFromPublicUrl,
} from './lib/avatarStorage';
import './editor.css';
import './editor-shell.css';

/* ------------------------------------------------------------------- types */

type BackgroundPreset =
  | { mode: 'studio' }
  | { mode: 'gradient'; from: string; to: string }
  | { mode: 'image'; url: string; ghost?: GhostEdgeSettings };

interface LightingPreset {
  color: string;
  intensity: number;
  brightness: number;
  x: number;
  y: number;
  z: number;
}

interface AvatarRow {
  id: string;
  label: string;
  subtitle: string;
  url: string;
  storage_path: string | null;
  background_path?: string | null;
  thumbnail_path?: string | null;
  share_token?: string | null;
  published: boolean;
  is_default: boolean;
  background?: unknown;
  lighting?: unknown;
  transform?: unknown;
  thumbnail_url?: string | null;
  tts_engine?: string;
  tts_voice?: string;
}

interface ScenePreviewTtsResult {
  ok: boolean;
  fallbackNotice?: string;
  engine?: string;
  voice?: string;
  voiceLabel?: string;
  backend?: string;
  model?: string;
}

interface ScenePreviewLab {
  avatar?: string;
  renderer?: { viewer?: { gaussianSplatCount?: number } };
  setSceneAppearance?: (background: unknown, lighting: unknown, ghost?: unknown) => Promise<unknown>;
  setAvatarTransform?: (transform: unknown) => unknown;
  getAvatarTransform?: () => unknown;
  getBackground?: () => unknown;
  getLighting?: () => unknown;
  getGhost?: () => unknown;
  configurePreviewTts?: (
    tts: unknown,
    pocketVoices?: unknown,
  ) => { engine?: string; voice?: string; voiceFx?: string; voiceFxParams?: VoiceFxParams | null } | undefined;
  testTtsVoice?: (text?: string) => Promise<ScenePreviewTtsResult>;
  stopTtsVoice?: () => void;
}

interface ScenePreviewWindow extends Window {
  __gaussianLab?: ScenePreviewLab;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const DEFAULT_BACKGROUND: BackgroundPreset = { mode: 'studio' };
const LIGHT_DEFAULTS: LightingPreset = {
  color: '#fff4e6',
  intensity: 0.28,
  brightness: 1.0,
  x: 32,
  y: 22,
  z: 68,
};
const MAX_BG_BYTES = 10 * 1024 * 1024;
const MAX_VOICE_BYTES = 25 * 1024 * 1024;

/* --------------------------------------------------------------------- dom */

function need<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

const configMissing = need<HTMLElement>('sc-config-missing');
const authCard = need<HTMLElement>('sc-auth');
const unauthorizedCard = need<HTMLElement>('sc-unauthorized');
const loadingCard = need<HTMLElement>('sc-loading');
const loadingTitle = need<HTMLElement>('sc-loading-title');
const loadingMessage = need<HTMLElement>('sc-loading-message');
const errorCard = need<HTMLElement>('sc-error');
const errorMessage = need<HTMLElement>('sc-error-message');
const appSection = need<HTMLElement>('sc-app');

const subtitleEl = need<HTMLElement>('sc-subtitle');
const labLink = need<HTMLAnchorElement>('sc-lab-link');
const avatarEditLink = need<HTMLAnchorElement>('sc-avatar-edit-link');
const setDefaultBtn = need<HTMLButtonElement>('sc-set-default');
const saveBtn = need<HTMLButtonElement>('sc-save');
const frame = need<HTMLIFrameElement>('sc-frame');
const previewLoadingEl = need<HTMLDivElement>('sc-preview-loading');
const previewErrorEl = need<HTMLDivElement>('sc-preview-error');
const statsEl = need<HTMLElement>('sc-stats');
const messageEl = need<HTMLElement>('sc-message');

const bgTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('#sc-bg-tabs .ed-tab'));
const bgGradientSection = need<HTMLDivElement>('sc-bg-gradient');
const bgImageSection = need<HTMLDivElement>('sc-bg-image');
const bgSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>('.ed-swatch[data-from]'));
const bgFromInput = need<HTMLInputElement>('sc-bg-from');
const bgToInput = need<HTMLInputElement>('sc-bg-to');
const bgFileInput = need<HTMLInputElement>('sc-bg-file');
const bgFileName = need<HTMLElement>('sc-bg-file-name');
const bgClearBtn = need<HTMLButtonElement>('sc-bg-clear');
const ghostEnabledInput = need<HTMLInputElement>('sc-bg-ghost-enabled');
const ghostControls = need<HTMLDivElement>('sc-bg-ghost-controls');
const ghostRadiusInput = need<HTMLInputElement>('sc-bg-ghost-radius');
const ghostBlurInput = need<HTMLInputElement>('sc-bg-ghost-blur');
const ghostMarginInput = need<HTMLInputElement>('sc-bg-ghost-margin');
const ghostRadiusOut = need<HTMLOutputElement>('sc-bg-ghost-radius-out');
const ghostBlurOut = need<HTMLOutputElement>('sc-bg-ghost-blur-out');
const ghostMarginOut = need<HTMLOutputElement>('sc-bg-ghost-margin-out');
const ghostResetBtn = need<HTMLButtonElement>('sc-bg-ghost-reset');

const lightSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>('.ed-swatch[data-light-color]'));
const lightColorInput = need<HTMLInputElement>('sc-light-color');
const lightBrightnessInput = need<HTMLInputElement>('sc-light-brightness');
const lightIntensityInput = need<HTMLInputElement>('sc-light-intensity');
const lightXInput = need<HTMLInputElement>('sc-light-x');
const lightYInput = need<HTMLInputElement>('sc-light-y');
const lightZInput = need<HTMLInputElement>('sc-light-z');
const lightBrightnessOut = need<HTMLOutputElement>('sc-light-brightness-out');
const lightIntensityOut = need<HTMLOutputElement>('sc-light-intensity-out');
const lightXOut = need<HTMLOutputElement>('sc-light-x-out');
const lightYOut = need<HTMLOutputElement>('sc-light-y-out');
const lightZOut = need<HTMLOutputElement>('sc-light-z-out');
const lightResetBtn = need<HTMLButtonElement>('sc-light-reset');

const trXInput = need<HTMLInputElement>('sc-tr-x');
const trYInput = need<HTMLInputElement>('sc-tr-y');
const trZInput = need<HTMLInputElement>('sc-tr-z');
const trScaleInput = need<HTMLInputElement>('sc-tr-scale');
const trYawInput = need<HTMLInputElement>('sc-tr-yaw');
const trPitchInput = need<HTMLInputElement>('sc-tr-pitch');
const trRollInput = need<HTMLInputElement>('sc-tr-roll');
const trXOut = need<HTMLOutputElement>('sc-tr-x-out');
const trYOut = need<HTMLOutputElement>('sc-tr-y-out');
const trZOut = need<HTMLOutputElement>('sc-tr-z-out');
const trScaleOut = need<HTMLOutputElement>('sc-tr-scale-out');
const trYawOut = need<HTMLOutputElement>('sc-tr-yaw-out');
const trPitchOut = need<HTMLOutputElement>('sc-tr-pitch-out');
const trRollOut = need<HTMLOutputElement>('sc-tr-roll-out');
const trResetBtn = need<HTMLButtonElement>('sc-tr-reset');
const avatarGhostEnabledInput = need<HTMLInputElement>('sc-avatar-ghost-enabled');
const avatarGhostControls = need<HTMLDivElement>('sc-avatar-ghost-controls');
const avatarGhostAmountInput = need<HTMLInputElement>('sc-avatar-ghost-amount');
const avatarGhostInnerInput = need<HTMLInputElement>('sc-avatar-ghost-inner');
const avatarGhostFeatherInput = need<HTMLInputElement>('sc-avatar-ghost-feather');
const avatarGhostAmountOut = need<HTMLOutputElement>('sc-avatar-ghost-amount-out');
const avatarGhostInnerOut = need<HTMLOutputElement>('sc-avatar-ghost-inner-out');
const avatarGhostFeatherOut = need<HTMLOutputElement>('sc-avatar-ghost-feather-out');
const avatarGhostResetBtn = need<HTMLButtonElement>('sc-avatar-ghost-reset');
const avatarTransparencyInput = need<HTMLInputElement>('sc-avatar-transparency');
const avatarTransparencyOut = need<HTMLOutputElement>('sc-avatar-transparency-out');

const ttsEngineSelect = need<HTMLSelectElement>('sc-tts-engine');
const ttsVoiceSelect = need<HTMLSelectElement>('sc-tts-voice');
const ttsVoiceFxSelect = need<HTMLSelectElement>('sc-tts-voice-fx');
const ttsVoiceFxCopyBtn = need<HTMLButtonElement>('sc-tts-fx-copy');
const ttsVoiceFxControls = need<HTMLDivElement>('sc-tts-fx-controls');
const ttsTestBtn = need<HTMLButtonElement>('sc-tts-test');
const ttsRefreshVoicesBtn = need<HTMLButtonElement>('sc-tts-refresh-voices');
const ttsNote = need<HTMLElement>('sc-tts-note');
const talkTextInput = need<HTMLInputElement>('sc-talk-text');
const systemPromptInput = need<HTMLTextAreaElement>('sc-system-prompt');

const voiceForm = need<HTMLFormElement>('sc-voice-form');
const voiceIdInput = need<HTMLInputElement>('sc-voice-id');
const voiceLabelInput = need<HTMLInputElement>('sc-voice-label');
const voiceFileInput = need<HTMLInputElement>('sc-voice-file');
const voiceSubmit = need<HTMLButtonElement>('sc-voice-submit');
const voiceList = need<HTMLDivElement>('sc-voice-list');

const params = new URLSearchParams(window.location.search);
const avatarId = (params.get('avatar') ?? '').trim();

const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL ?? '').trim();
const supabaseKey = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim();
const configured = Boolean(supabaseUrl && supabaseKey);
const supabase: SupabaseClient | null = configured
  ? createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    })
  : null;

/* ------------------------------------------------------------------- state */

let row: AvatarRow | null = null;
let saving = false;
let backgroundPreset: BackgroundPreset = { ...DEFAULT_BACKGROUND };
let backgroundPath: string | null = null;
let previewAvatarUrl = '';
let ghostEdges: GhostEdgeSettings = { ...GHOST_EDGE_DEFAULTS };
let lightingPreset: LightingPreset = { ...LIGHT_DEFAULTS };
let transformPreset: AvatarTransform = cloneAvatarTransform(AVATAR_TRANSFORM_DEFAULTS);
let avatarGhost: AvatarGhostSettings = { ...AVATAR_GHOST_DEFAULTS };
let pendingBackgroundFile: File | null = null;
let pendingBackgroundObjectUrl: string | null = null;
let previewReady = false;
let previewApplyToken = 0;
let previewError: string | null = null;
let ttsEngine: TtsEngineId = 'pocket';
let ttsVoice = 'alba';
let ttsVoiceFx: VoiceFxId = 'none';
let ttsVoiceFxParams: VoiceFxParams = { ...DEFAULT_CUSTOM_VOICE_FX };
let talkText = '';
let llmSystemPrompt = '';
let pocketVoices: PocketVoiceAsset[] = [];
let pocketVoicesError = '';
let ttsTesting = false;
let defaultBusy = false;
let voiceUploadBusy = false;

/* ----------------------------------------------------------------- helpers */

function describeError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message);
  }
  return error instanceof Error ? error.message : String(error);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return char;
    }
  });
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function setMessage(text: string, error = false): void {
  messageEl.textContent = text;
  messageEl.classList.toggle('is-error', error);
}

type View = 'config' | 'auth' | 'unauthorized' | 'loading' | 'error' | 'app';

function showView(view: View): void {
  configMissing.hidden = view !== 'config';
  authCard.hidden = view !== 'auth';
  unauthorizedCard.hidden = view !== 'unauthorized';
  loadingCard.hidden = view !== 'loading';
  errorCard.hidden = view !== 'error';
  appSection.hidden = view !== 'app';
}

function setLoading(title: string, message: string): void {
  loadingTitle.textContent = title;
  loadingMessage.textContent = message;
  showView('loading');
}

function showError(message: string): void {
  errorMessage.textContent = message;
  showView('error');
}

function normalizeBackground(value: unknown): BackgroundPreset | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (raw.mode === 'studio') return { mode: 'studio' };
  if (
    raw.mode === 'gradient' &&
    typeof raw.from === 'string' &&
    HEX_COLOR.test(raw.from) &&
    typeof raw.to === 'string' &&
    HEX_COLOR.test(raw.to)
  ) {
    return { mode: 'gradient', from: raw.from.toLowerCase(), to: raw.to.toLowerCase() };
  }
  if (raw.mode === 'image' && typeof raw.url === 'string' && raw.url.length > 0) {
    const ghost = normalizeGhostEdges(raw.ghost);
    return { mode: 'image', url: raw.url, ...(ghost ? { ghost } : {}) };
  }
  return null;
}

function backgroundPathOf(row: AvatarRow): string | null {
  if (row.background_path?.trim()) return row.background_path.trim();
  const raw = row.background;
  if (!raw || typeof raw !== 'object') return null;
  const value = (raw as { url?: unknown }).url;
  return storagePathFromPublicUrl(value, 'backgrounds');
}

function privatePrefixFor(row: AvatarRow): string {
  if (row.share_token) return row.share_token;
  const source = row.background_path || row.storage_path || '';
  const first = source.split('/')[0];
  return first && first.length >= 32 ? first : 'private';
}

function normalizeLighting(value: unknown): LightingPreset | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const color = typeof raw.color === 'string' && HEX_COLOR.test(raw.color) ? raw.color.toLowerCase() : null;
  const intensity = Number(raw.intensity);
  const brightness = Number(raw.brightness);
  const x = Number(raw.x);
  const y = Number(raw.y);
  const z = Number(raw.z);
  if (!color || !Number.isFinite(intensity) || !Number.isFinite(brightness) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return null;
  }
  return {
    color,
    intensity: Math.min(1, Math.max(0, intensity)),
    brightness: Math.min(1.6, Math.max(0.55, brightness)),
    x: Math.min(100, Math.max(0, x)),
    y: Math.min(100, Math.max(0, y)),
    z: Math.min(100, Math.max(0, z)),
  };
}

function updateSaveButton(): void {
  saveBtn.disabled = !row || saving || !previewReady;
  saveBtn.textContent = saving ? 'Saving…' : 'Save changes';
}

function updateAppearanceUI(): void {
  const mode = backgroundPreset.mode;
  bgTabs.forEach((tab) => {
    const active = tab.dataset.bgMode === mode;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  bgGradientSection.hidden = mode !== 'gradient';
  bgImageSection.hidden = mode !== 'image';
  const gradientFrom = mode === 'gradient' ? backgroundPreset.from : '#0b1220';
  const gradientTo = mode === 'gradient' ? backgroundPreset.to : '#1d4ed8';
  if (document.activeElement !== bgFromInput) bgFromInput.value = gradientFrom;
  if (document.activeElement !== bgToInput) bgToInput.value = gradientTo;
  bgSwatches.forEach((swatch) => {
    const match =
      mode === 'gradient' &&
      swatch.dataset.from?.toLowerCase() === gradientFrom.toLowerCase() &&
      swatch.dataset.to?.toLowerCase() === gradientTo.toLowerCase();
    swatch.classList.toggle('is-active', match);
  });
  if (pendingBackgroundFile) {
    bgFileName.textContent = pendingBackgroundFile.name;
  } else if (mode === 'image' && 'url' in backgroundPreset && backgroundPreset.url) {
    bgFileName.textContent = 'Current uploaded background image';
  } else {
    bgFileName.textContent = 'PNG, JPG or WebP · max 10 MB';
  }
  bgClearBtn.hidden = !(mode === 'image' && (pendingBackgroundFile || ('url' in backgroundPreset && backgroundPreset.url)));

  ghostEnabledInput.checked = ghostEdges.enabled;
  ghostControls.hidden = !ghostEdges.enabled;
  if (document.activeElement !== ghostRadiusInput) ghostRadiusInput.value = String(Math.round(ghostEdges.radius));
  if (document.activeElement !== ghostBlurInput) ghostBlurInput.value = String(Math.round(ghostEdges.blur));
  if (document.activeElement !== ghostMarginInput) ghostMarginInput.value = String(Math.round(ghostEdges.margin));
  ghostRadiusOut.textContent = `${Math.round(ghostEdges.radius)}%`;
  ghostBlurOut.textContent = `${Math.round(ghostEdges.blur)}%`;
  ghostMarginOut.textContent = `${Math.round(ghostEdges.margin)}%`;

  lightSwatches.forEach((swatch) => {
    swatch.classList.toggle('is-active', swatch.dataset.lightColor?.toLowerCase() === lightingPreset.color.toLowerCase());
  });
  if (document.activeElement !== lightColorInput) lightColorInput.value = lightingPreset.color;
  if (document.activeElement !== lightBrightnessInput) lightBrightnessInput.value = String(lightingPreset.brightness);
  if (document.activeElement !== lightIntensityInput) lightIntensityInput.value = String(lightingPreset.intensity);
  if (document.activeElement !== lightXInput) lightXInput.value = String(Math.round(lightingPreset.x));
  if (document.activeElement !== lightYInput) lightYInput.value = String(Math.round(lightingPreset.y));
  if (document.activeElement !== lightZInput) lightZInput.value = String(Math.round(lightingPreset.z));
  lightBrightnessOut.textContent = `${Math.round(lightingPreset.brightness * 100)}%`;
  lightIntensityOut.textContent = `${Math.round(lightingPreset.intensity * 100)}%`;
  lightXOut.textContent = `${Math.round(lightingPreset.x)}%`;
  lightYOut.textContent = `${Math.round(lightingPreset.y)}%`;
  lightZOut.textContent = `${Math.round(lightingPreset.z)}%`;

  updateTransformUI();
}

function updateTransformUI(): void {
  if (document.activeElement !== trXInput) trXInput.value = String(transformPreset.position.x);
  if (document.activeElement !== trYInput) trYInput.value = String(transformPreset.position.y);
  if (document.activeElement !== trZInput) trZInput.value = String(transformPreset.position.z);
  if (document.activeElement !== trScaleInput) trScaleInput.value = String(transformPreset.scale);
  if (document.activeElement !== trYawInput) trYawInput.value = String(transformPreset.orientation.yaw);
  if (document.activeElement !== trPitchInput) trPitchInput.value = String(transformPreset.orientation.pitch);
  if (document.activeElement !== trRollInput) trRollInput.value = String(transformPreset.orientation.roll);
  avatarGhostEnabledInput.checked = avatarGhost.enabled;
  avatarGhostControls.hidden = !avatarGhost.enabled;
  if (document.activeElement !== avatarGhostAmountInput) avatarGhostAmountInput.value = String(Math.round(avatarGhost.edgeAmount * 100));
  if (document.activeElement !== avatarGhostInnerInput) avatarGhostInnerInput.value = String(avatarGhost.innerRadius);
  if (document.activeElement !== avatarGhostFeatherInput) avatarGhostFeatherInput.value = String(avatarGhost.feather);
  if (document.activeElement !== avatarTransparencyInput) avatarTransparencyInput.value = String(Math.round(avatarGhost.transparency * 100));
  avatarGhostAmountOut.textContent = `${Math.round(avatarGhost.edgeAmount * 100)}%`;
  avatarGhostInnerOut.textContent = `${avatarGhost.innerRadius.toFixed(3)} m`;
  avatarGhostFeatherOut.textContent = `${avatarGhost.feather.toFixed(2)} m`;
  avatarTransparencyOut.textContent = `${Math.round(avatarGhost.transparency * 100)}%`;
  trXOut.textContent = `${transformPreset.position.x.toFixed(2)} m`;
  trYOut.textContent = `${transformPreset.position.y.toFixed(2)} m`;
  trZOut.textContent = `${transformPreset.position.z.toFixed(2)} m`;
  trScaleOut.textContent = `${Math.round(transformPreset.scale * 100)}%`;
  trYawOut.textContent = `${Math.round(transformPreset.orientation.yaw)}°`;
  trPitchOut.textContent = `${Math.round(transformPreset.orientation.pitch)}°`;
  trRollOut.textContent = `${Math.round(transformPreset.orientation.roll)}°`;
}

/* -------------------------------------------------------------------- tts */

function engineLabel(engine: TtsEngineId): string {
  return TTS_ENGINES.find((item) => item.id === engine)?.label ?? engine;
}

function selectedVoiceLabel(): string {
  if (ttsEngine === 'off') return '';
  if (isClonedVoice(ttsEngine, ttsVoice)) {
    const id = ttsVoice.slice(CLONED_VOICE_PREFIX.length);
    return pocketVoices.find((voice) => voice.id === id)?.label ?? `${id} (missing cloned voice)`;
  }
  return ttsVoice || defaultVoiceFor(ttsEngine);
}

function normalizeSceneVoice(engine: TtsEngineId, voice: string): string {
  if (engine === 'off') return '';
  const trimmed = voice.trim();
  if (isClonedVoice(engine, trimmed)) {
    const id = trimmed.slice(CLONED_VOICE_PREFIX.length);
    if (pocketVoices.some((item) => item.id === id)) return trimmed;
    return defaultVoiceFor(engine);
  }
  return normalizeBuiltinVoice(engine, trimmed);
}

function renderTtsEngineOptions(): void {
  ttsEngineSelect.innerHTML = TTS_ENGINES.map((item) => {
    const selected = item.id === ttsEngine ? 'selected' : '';
    return `<option value="${item.id}" ${selected}>${item.label}</option>`;
  }).join('');
  ttsEngineSelect.value = ttsEngine;
}

function renderTtsVoiceFxOptions(): void {
  ttsVoiceFxSelect.innerHTML = VOICE_FX_OPTIONS.map((item) => {
    const selected = item.id === ttsVoiceFx ? 'selected' : '';
    return `<option value="${item.id}" ${selected}>${item.label}</option>`;
  }).join('');
  ttsVoiceFxSelect.value = ttsVoiceFx;
}

type VoiceFxSliderFormat = 'percent' | 'hz' | 'ms' | 'drive' | 'db';

const VOICE_FX_SLIDERS: Array<{
  key: keyof VoiceFxParams;
  label: string;
  format: VoiceFxSliderFormat;
}> = [
  { key: 'ringMix', label: 'Ring mod mix', format: 'percent' },
  { key: 'ringHz', label: 'Ring mod rate', format: 'hz' },
  { key: 'combMix', label: 'Comb mix', format: 'percent' },
  { key: 'combFeedback', label: 'Comb feedback', format: 'percent' },
  { key: 'combMs', label: 'Comb delay', format: 'ms' },
  { key: 'lfoDepthMs', label: 'Comb motion', format: 'ms' },
  { key: 'drive', label: 'Saturation', format: 'drive' },
  { key: 'crush', label: 'Bit crush', format: 'percent' },
  { key: 'presenceDb', label: 'Presence boost', format: 'db' },
  { key: 'reverbMix', label: 'Room mix', format: 'percent' },
  { key: 'lowpassHz', label: 'Low-pass tone', format: 'hz' },
  { key: 'highpassHz', label: 'Low cut', format: 'hz' },
];

function formatVoiceFxSlider(format: VoiceFxSliderFormat, value: number): string {
  if (format === 'percent') return `${Math.round(value * 100)}%`;
  if (format === 'hz') return `${Math.round(value)} Hz`;
  if (format === 'ms') return `${value.toFixed(1)} ms`;
  if (format === 'db') return `+${value.toFixed(1)} dB`;
  return value.toFixed(2);
}

function buildVoiceFxControls(): void {
  ttsVoiceFxControls.innerHTML = VOICE_FX_SLIDERS.map((control) => {
    const limits = VOICE_FX_PARAM_LIMITS[control.key];
    return (
      `<label class="ed-fx-control">` +
      `<span>${control.label}<output data-fx-output="${control.key}"></output></span>` +
      `<input type="range" data-fx-key="${control.key}" min="${limits.min}" max="${limits.max}" step="${limits.step}" />` +
      `</label>`
    );
  }).join('');
  for (const input of ttsVoiceFxControls.querySelectorAll<HTMLInputElement>('input[data-fx-key]')) {
    input.addEventListener('input', () => {
      const key = input.dataset.fxKey as keyof VoiceFxParams | undefined;
      if (!key) return;
      ttsVoiceFxParams = normalizeVoiceFxParams({ ...ttsVoiceFxParams, [key]: Number(input.value) });
      renderVoiceFxControls();
      updateTtsUI();
      applyTtsToPreview();
    });
  }
}

function renderVoiceFxControls(): void {
  const custom = ttsVoiceFx === 'custom';
  ttsVoiceFxControls.hidden = !custom;
  ttsVoiceFxCopyBtn.hidden =
    ttsVoiceFx === 'none' || ttsVoiceFx === 'custom' || ttsEngine === 'off';
  ttsVoiceFxCopyBtn.disabled = ttsTesting;
  const params =
    ttsVoiceFx === 'custom'
      ? ttsVoiceFxParams
      : resolveVoiceFxParams(ttsVoiceFx) ?? DEFAULT_CUSTOM_VOICE_FX;
  for (const control of VOICE_FX_SLIDERS) {
    const input = ttsVoiceFxControls.querySelector<HTMLInputElement>(
      `input[data-fx-key="${control.key}"]`,
    );
    const output = ttsVoiceFxControls.querySelector<HTMLOutputElement>(
      `output[data-fx-output="${control.key}"]`,
    );
    if (!input) continue;
    const value = params[control.key];
    if (document.activeElement !== input) input.value = String(value);
    input.disabled = !custom || ttsTesting || ttsEngine === 'off';
    if (output) output.textContent = formatVoiceFxSlider(control.format, value);
  }
}

function renderTtsVoiceOptions(): void {
  if (ttsEngine === 'off') {
    ttsVoiceSelect.innerHTML = '<option value="">—</option>';
    ttsVoiceSelect.disabled = true;
    return;
  }
  ttsVoiceSelect.disabled = false;
  const builtin = BUILTIN_VOICES[ttsEngine].map(
    (voice) => `<option value="${voice}" ${voice === ttsVoice ? 'selected' : ''}>${voice}</option>`,
  );
  let html = `<optgroup label="Built-in voices">${builtin.join('')}</optgroup>`;
  if (pocketVoices.length > 0) {
    html += `<optgroup label="Cloned voices">${pocketVoices
      .map((voice) => {
        const value = `${CLONED_VOICE_PREFIX}${voice.id}`;
        return `<option value="${value}" ${value === ttsVoice ? 'selected' : ''}>${voice.label} (cloned)</option>`;
      })
      .join('')}</optgroup>`;
  }
  const known =
    BUILTIN_VOICES[ttsEngine].includes(ttsVoice) ||
    (ttsVoice.startsWith(CLONED_VOICE_PREFIX) &&
      pocketVoices.some((voice) => `${CLONED_VOICE_PREFIX}${voice.id}` === ttsVoice));
  if (!known && ttsVoice) {
    html += `<option value="${ttsVoice}" selected>${ttsVoice} (missing)</option>`;
  }
  ttsVoiceSelect.innerHTML = html;
  ttsVoiceSelect.value = ttsVoice;
}

function updateTtsNote(): void {
  let text = 'Select an engine and voice, then use Test voice to hear it on the preview.';
  let error = false;
  if (pocketVoicesError) {
    text = `Could not load cloned PocketTTS voices: ${pocketVoicesError}`;
    error = true;
  } else if (ttsEngine !== 'off') {
    const count = pocketVoices.length;
    text =
      count > 0
        ? `${count} cloned PocketTTS voice${count === 1 ? '' : 's'} available. Test voice plays the unsaved selection.`
        : 'No cloned PocketTTS voices available yet — upload one in Studio, then click Refresh cloned voices.';
  } else {
    text = 'Test voice plays the unsaved selection on the preview.';
  }
  ttsNote.textContent = text;
  ttsNote.classList.toggle('is-error', error);
}

function updateTtsUI(): void {
  if (document.activeElement !== talkTextInput) talkTextInput.value = talkText;
  if (document.activeElement !== systemPromptInput) systemPromptInput.value = llmSystemPrompt;
  ttsEngineSelect.disabled = ttsTesting;
  ttsVoiceSelect.disabled = ttsEngine === 'off' || ttsTesting;
  ttsVoiceFxSelect.disabled = ttsEngine === 'off' || ttsTesting;
  ttsTestBtn.disabled = !previewReady || ttsEngine === 'off' || ttsTesting;
  ttsTestBtn.textContent = ttsTesting ? 'Testing…' : 'Test voice';
  ttsRefreshVoicesBtn.disabled = ttsTesting;
  renderVoiceFxControls();
  updateTtsNote();
}

function renderPocketVoicesList(): void {
  if (pocketVoicesError) {
    voiceList.innerHTML = `<div class="ed-note is-error">PocketTTS cloned voices could not load: ${escapeHtml(pocketVoicesError)}. Apply <code>supabase/migrations/0005_avatar_tts_voices.sql</code> in Supabase if you have not yet.</div>`;
    return;
  }
  if (pocketVoices.length === 0) {
    voiceList.innerHTML = '<div class="ed-note">No cloned PocketTTS voices uploaded yet.</div>';
    return;
  }
  voiceList.innerHTML = pocketVoices
    .map(
      (voice) => `
        <div class="sc-voice-item" data-voice-id="${escapeHtml(voice.id)}">
          <div class="sc-voice-meta">
            <strong>${escapeHtml(voice.label)}</strong>
            <code>${escapeHtml(voice.id)}</code>
          </div>
          <button class="ed-btn ed-btn-small ed-btn-danger" type="button" data-voice-action="delete" title="Delete cloned voice" aria-label="Delete cloned voice ${escapeHtml(voice.label)}">Delete</button>
        </div>
      `,
    )
    .join('');
}

function updateVoiceUploadUI(): void {
  voiceSubmit.disabled = voiceUploadBusy;
  voiceSubmit.textContent = voiceUploadBusy ? 'Uploading…' : 'Upload voice';
  voiceIdInput.disabled = voiceUploadBusy;
  voiceLabelInput.disabled = voiceUploadBusy;
  voiceFileInput.disabled = voiceUploadBusy;
}

async function loadPocketVoices(): Promise<void> {
  if (!supabase) return;
  const { data, error } = await supabase
    .from('pocket_voices')
    .select('*')
    .order('label', { ascending: true })
    .order('id', { ascending: true });
  if (error) {
    console.warn('[editor] Could not load pocket voices', error);
    pocketVoices = [];
    pocketVoicesError = describeError(error);
    renderPocketVoicesList();
    return;
  }
  pocketVoices = normalizePocketVoiceAssets(data);
  pocketVoicesError = '';
  renderPocketVoicesList();
}

async function handleVoiceUpload(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!supabase || voiceUploadBusy) return;
  const id = voiceIdInput.value.trim();
  const label = voiceLabelInput.value.trim();
  const file = voiceFileInput.files?.[0];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    setMessage('Voice ID must use lowercase letters, digits and hyphens.', true);
    return;
  }
  if (!label) {
    setMessage('Voice label is required.', true);
    return;
  }
  if (!file) {
    setMessage('Choose a .safetensors voice file.', true);
    return;
  }
  if (!file.name.toLowerCase().endsWith('.safetensors')) {
    setMessage('Cloned PocketTTS voices must be .safetensors files.', true);
    return;
  }
  if (file.size > MAX_VOICE_BYTES) {
    setMessage('Voice file is larger than 25 MB.', true);
    return;
  }
  const existing = pocketVoices.find((voice) => voice.id === id);
  if (existing && !window.confirm(`PocketTTS cloned voice "${id}" already exists. Replace it?`)) return;
  let info: { frames: number; layers: number };
  try {
    const buffer = await file.arrayBuffer();
    info = validatePocketVoiceSafetensors(buffer);
  } catch (error) {
    setMessage(`Invalid PocketTTS voice-state safetensors: ${describeError(error)}`, true);
    return;
  }
  voiceUploadBusy = true;
  updateVoiceUploadUI();
  setMessage('');
  try {
    const storagePath = `${id}.safetensors`;
    const { error: uploadError } = await supabase.storage
      .from('pocket-voices')
      .upload(storagePath, file, { upsert: true, contentType: 'application/octet-stream' });
    if (uploadError) throw uploadError;
    const { data: urlData } = supabase.storage.from('pocket-voices').getPublicUrl(storagePath);
    const url = `${urlData.publicUrl}?v=${Date.now()}`;
    const { error: rowError } = await supabase.from('pocket_voices').upsert(
      { id, label, url, storage_path: storagePath },
      { onConflict: 'id' },
    );
    if (rowError) throw rowError;
    voiceForm.reset();
    await loadPocketVoices();
    ttsVoice = normalizeSceneVoice(ttsEngine, ttsVoice);
    renderTtsEngineOptions();
    renderTtsVoiceOptions();
    updateTtsUI();
    applyTtsToPreview();
    setMessage(`Saved cloned PocketTTS voice "${label}" (${info.frames} frames).`);
  } catch (error) {
    setMessage(
      `${describeError(error)}. If this is the first time, apply supabase/migrations/0005_avatar_tts_voices.sql in the Supabase SQL Editor.`,
      true,
    );
  } finally {
    voiceUploadBusy = false;
    updateVoiceUploadUI();
  }
}

async function handleVoiceListClick(event: MouseEvent): Promise<void> {
  if (!supabase) return;
  const target = event.target as HTMLElement;
  const button = target.closest<HTMLButtonElement>('button[data-voice-action="delete"]');
  if (!button) return;
  const item = button.closest<HTMLElement>('.sc-voice-item');
  const id = item?.dataset.voiceId;
  const voice = id ? pocketVoices.find((entry) => entry.id === id) : undefined;
  if (!id || !voice) return;
  if (!window.confirm(`Delete cloned PocketTTS voice "${voice.label}"? Avatars still referencing it will fall back to alba.`)) return;
  try {
    const { error: storageError } = await supabase.storage
      .from('pocket-voices')
      .remove([voice.storagePath || `${id}.safetensors`]);
    if (storageError) throw storageError;
    const { error: deleteError } = await supabase.from('pocket_voices').delete().eq('id', id);
    if (deleteError) throw deleteError;
    await loadPocketVoices();
    ttsVoice = normalizeSceneVoice(ttsEngine, ttsVoice);
    renderTtsEngineOptions();
    renderTtsVoiceOptions();
    updateTtsUI();
    applyTtsToPreview();
    setMessage(`Deleted cloned PocketTTS voice "${voice.label}".`);
  } catch (error) {
    setMessage(describeError(error), true);
  }
}

function updateDefaultUI(): void {
  if (!row) {
    setDefaultBtn.disabled = true;
    setDefaultBtn.textContent = 'Set as default';
    return;
  }
  setDefaultBtn.disabled = defaultBusy || row.is_default;
  setDefaultBtn.textContent = defaultBusy ? 'Setting…' : row.is_default ? 'Default avatar' : 'Set as default';
  setDefaultBtn.title = row.is_default ? 'This is the default avatar' : 'Make this avatar the default avatar';
}

async function setAsDefault(): Promise<void> {
  if (!supabase || !row || defaultBusy || row.is_default) return;
  defaultBusy = true;
  updateDefaultUI();
  try {
    const { error } = await supabase.rpc('set_default_avatar', { avatar_id: row.id });
    if (error) throw error;
    row.is_default = true;
    setMessage(`${row.label || row.id} is now the default avatar.`);
  } catch (error) {
    setMessage(`Could not set default avatar: ${describeError(error)}`, true);
  } finally {
    defaultBusy = false;
    updateDefaultUI();
  }
}

function applyTtsToPreview(): void {
  if (!previewReady) return;
  const lab = getPreviewLab();
  lab?.configurePreviewTts?.(
    {
      engine: ttsEngine,
      voice: ttsVoice,
      text: talkText,
      voiceFx: ttsVoiceFx,
      voiceFxParams: ttsVoiceFx === 'custom' ? ttsVoiceFxParams : undefined,
    },
    pocketVoices,
  );
}

async function testSelectedVoice(): Promise<void> {
  if (!row || ttsTesting) return;
  if (ttsEngine === 'off') {
    setMessage('Select a TTS engine to test a voice.', true);
    return;
  }
  if (!previewReady) {
    setMessage('Wait for the preview to finish loading before testing a voice.', true);
    return;
  }
  const lab = getPreviewLab();
  if (!lab?.configurePreviewTts || !lab?.testTtsVoice) {
    setMessage('The preview is not ready to test a voice.', true);
    return;
  }
  ttsTesting = true;
  updateTtsUI();
  setMessage(`Testing ${engineLabel(ttsEngine)} · ${selectedVoiceLabel()}…`);
  try {
    lab.configurePreviewTts(
      {
        engine: ttsEngine,
        voice: ttsVoice,
        text: talkText,
        voiceFx: ttsVoiceFx,
        voiceFxParams: ttsVoiceFx === 'custom' ? ttsVoiceFxParams : undefined,
      },
      pocketVoices,
    );
    const result = await lab.testTtsVoice();
    if (!result.ok) {
      setMessage(`Voice test failed: ${result.fallbackNotice ?? 'unknown error'}`, true);
    } else {
      const backend = result.backend ? String(result.backend).toUpperCase() : '';
      setMessage(
        `Playing test voice · ${result.model || engineLabel(ttsEngine)} · ${result.voiceLabel || selectedVoiceLabel()}${backend ? ` · ${backend}` : ''}`,
      );
    }
  } catch (error) {
    setMessage(`Voice test failed: ${describeError(error)}`, true);
  } finally {
    ttsTesting = false;
    updateTtsUI();
  }
}

async function refreshClonedVoices(): Promise<void> {
  setMessage('Refreshing cloned PocketTTS voices…');
  await loadPocketVoices();
  ttsVoice = normalizeSceneVoice(ttsEngine, ttsVoice);
  renderTtsEngineOptions();
  renderTtsVoiceOptions();
  updateTtsUI();
  applyTtsToPreview();
  if (pocketVoicesError) setMessage(`Could not load cloned voices: ${pocketVoicesError}`, true);
  else setMessage(`Cloned voices refreshed (${pocketVoices.length} available).`);
}

/* ----------------------------------------------------------------- preview */

function getPreviewLab(): ScenePreviewLab | null {
  const win = frame.contentWindow as ScenePreviewWindow | null;
  return win?.__gaussianLab ?? null;
}

function buildPreviewBackground(): BackgroundPreset {
  if (backgroundPreset.mode === 'image') {
    if (!backgroundPreset.url) return { mode: 'studio' };
    return { mode: 'image', url: backgroundPreset.url, ghost: { ...ghostEdges } };
  }
  if (backgroundPreset.mode === 'gradient') {
    return { mode: 'gradient', from: backgroundPreset.from, to: backgroundPreset.to };
  }
  return { mode: 'studio' };
}

function applyAppearanceToPreview(): void {
  updateAppearanceUI();
  if (!previewReady || !row) return;
  const lab = getPreviewLab();
  if (!lab?.setSceneAppearance) return;
  const token = ++previewApplyToken;
  const background = buildPreviewBackground();
  const lighting = { ...lightingPreset };
  const ghost = cloneAvatarGhost(avatarGhost);
  void lab
    .setSceneAppearance(background, lighting, ghost)
    .then(() => {
      if (token !== previewApplyToken) return;
      previewError = null;
      previewErrorEl.hidden = true;
    })
    .catch((error: unknown) => {
      if (token !== previewApplyToken) return;
      previewError = describeError(error);
      previewErrorEl.textContent = `Preview could not apply the new look: ${previewError}`;
      previewErrorEl.hidden = false;
    });
}

function applyTransformToPreview(): void {
  updateTransformUI();
  if (!previewReady || !row) return;
  const lab = getPreviewLab();
  lab?.setAvatarTransform?.(cloneAvatarTransform(transformPreset));
}

function previewFrameSrc(id: string, url: string): string {
  const src = new URL('./gaussian-lab.html', window.location.href);
  src.searchParams.set('embed', '1');
  src.searchParams.set('avatar', id);
  src.searchParams.set('previewUrl', url);
  return src.href;
}

function waitForPreview(timeoutMs = 45000): Promise<ScenePreviewLab> {
  const expectedAvatar = row?.id ?? '';
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      try {
        const win = frame.contentWindow as ScenePreviewWindow | null;
        const doc = win?.document;
        const lab = win?.__gaussianLab;
        if (lab && lab.avatar === expectedAvatar && lab.renderer && typeof lab.setSceneAppearance === 'function') {
          resolve(lab);
          return;
        }
        const err = doc?.getElementById('lab-error');
        if (err && !err.hidden && (err.textContent ?? '').trim()) {
          reject(new Error((err.textContent ?? '').trim()));
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (performance.now() - started > timeoutMs) {
        reject(new Error('Timed out waiting for the 3D avatar preview to load.'));
        return;
      }
      window.setTimeout(poll, 150);
    };
    poll();
  });
}

function loadPreview(): void {
  if (!row) return;
  previewReady = false;
  previewError = null;
  previewErrorEl.hidden = true;
  previewLoadingEl.hidden = false;
  statsEl.textContent = 'Loading preview…';
  updateSaveButton();
  frame.src = previewFrameSrc(row.id, previewAvatarUrl || row.url);
  void waitForPreview()
    .then((lab) => {
      if (!row) return;
      previewReady = true;
      previewLoadingEl.hidden = true;
      const splats = lab.renderer?.viewer?.gaussianSplatCount;
      statsEl.textContent =
        typeof splats === 'number'
          ? `${splats.toLocaleString('en-US')} splats · non-editable scene preview`
          : 'Non-editable scene preview';
      updateSaveButton();
      applyAppearanceToPreview();
      applyTransformToPreview();
      applyTtsToPreview();
      updateTtsUI();
      setMessage(`Scene preview ready · ${row.id}`);
    })
    .catch((error: unknown) => {
      previewReady = false;
      previewLoadingEl.hidden = true;
      previewError = describeError(error);
      previewErrorEl.textContent = `Avatar preview failed to load: ${previewError}`;
      previewErrorEl.hidden = false;
      statsEl.textContent = 'Preview unavailable';
      setMessage(`Preview failed: ${previewError}`, true);
      updateSaveButton();
      updateTtsUI();
    });
}

/* ------------------------------------------------------------------- saving */

function clearPendingBackground(): void {
  if (pendingBackgroundObjectUrl) {
    URL.revokeObjectURL(pendingBackgroundObjectUrl);
    pendingBackgroundObjectUrl = null;
  }
  pendingBackgroundFile = null;
}

async function refreshAvatarThumbnail(): Promise<void> {
  if (!supabase || !row || !row.published) return;
  try {
    const blob = await generateAvatarThumbnail(row.id);
    if (!blob) return;
    const path = `${row.id}.jpg`;
    const { error: uploadError } = await supabase.storage
      .from('thumbnails')
      .upload(path, blob, { upsert: true, contentType: 'image/jpeg' });
    if (uploadError) throw uploadError;
    const thumbnailUrl = publicStorageUrl(supabase, 'thumbnails', path);
    const { error } = await supabase
      .from('avatars')
      .update({ thumbnail_path: path, thumbnail_url: thumbnailUrl })
      .eq('id', row.id);
    if (error) throw error;
    row.thumbnail_path = path;
    row.thumbnail_url = thumbnailUrl;
  } catch (error) {
    console.warn('[editor] thumbnail refresh failed', error);
  }
}

async function saveScene(): Promise<void> {
  if (!supabase || !row || saving || !previewReady) return;
  saving = true;
  updateSaveButton();
  setMessage('Preparing changes…');
  try {
    let backgroundToSave: BackgroundPreset;
    let nextBackgroundPath = backgroundPath;
    let nextPreviewBackgroundUrl = '';
    if (backgroundPreset.mode === 'image') {
      if (pendingBackgroundFile) {
        const ext =
          (pendingBackgroundFile.name.split('.').pop() || 'jpg')
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '') || 'jpg';
        const filename = `${row.id}-${Date.now()}.${ext}`;
        const bgPath = row.published
          ? filename
          : privateAvatarAssetPath(privatePrefixFor(row), filename);
        const bucket = backgroundBucketFor(row.published);
        setMessage('Uploading background image…');
        const { error: uploadError } = await supabase.storage
          .from(bucket)
          .upload(bgPath, pendingBackgroundFile, {
            upsert: false,
            contentType: pendingBackgroundFile.type || 'image/jpeg',
          });
        if (uploadError) throw uploadError;
        nextBackgroundPath = bgPath;
        if (row.published) {
          const bgUrl = publicStorageUrl(supabase, 'backgrounds', bgPath);
          backgroundToSave = { mode: 'image', url: bgUrl, ghost: { ...ghostEdges } };
          nextPreviewBackgroundUrl = bgUrl;
        } else {
          backgroundToSave = { mode: 'image', url: bgPath, ghost: { ...ghostEdges } };
          nextPreviewBackgroundUrl = await signAvatarAsset(supabase, PRIVATE_AVATAR_BUCKET, bgPath);
        }
      } else if (!backgroundPreset.url) {
        backgroundToSave = { mode: 'studio' };
        nextBackgroundPath = null;
      } else if (row.published) {
        const publicUrl =
          backgroundPath && /^https?:\/\//i.test(backgroundPreset.url)
            ? backgroundPreset.url
            : backgroundPath
              ? publicStorageUrl(supabase, 'backgrounds', backgroundPath, false)
              : backgroundPreset.url;
        backgroundToSave = { mode: 'image', url: publicUrl, ghost: { ...ghostEdges } };
        nextPreviewBackgroundUrl = publicUrl;
      } else if (backgroundPath) {
        backgroundToSave = { mode: 'image', url: backgroundPath, ghost: { ...ghostEdges } };
        nextPreviewBackgroundUrl = backgroundPreset.url.startsWith('blob:')
          ? backgroundPreset.url
          : await signAvatarAsset(supabase, PRIVATE_AVATAR_BUCKET, backgroundPath);
      } else {
        backgroundToSave = { mode: 'studio' };
        nextBackgroundPath = null;
      }
    } else if (backgroundPreset.mode === 'gradient') {
      backgroundToSave = { mode: 'gradient', from: backgroundPreset.from, to: backgroundPreset.to };
      nextBackgroundPath = null;
    } else {
      backgroundToSave = { mode: 'studio' };
      nextBackgroundPath = null;
    }

    const transformToSave = {
      ...cloneAvatarTransform(transformPreset),
      ghost: cloneAvatarGhost(avatarGhost),
      ...(talkText ? { talkText } : {}),
      ...(llmSystemPrompt ? { llmSystemPrompt } : {}),
      ...(ttsVoiceFx !== 'none' ? { voiceFx: ttsVoiceFx } : {}),
      ...(ttsVoiceFx === 'custom' ? { voiceFxParams: { ...ttsVoiceFxParams } } : {}),
    };
    const updates: Record<string, unknown> = {
      background: backgroundToSave,
      background_path: nextBackgroundPath,
      lighting: { ...lightingPreset },
      transform: transformToSave,
      tts_engine: ttsEngine,
      tts_voice: ttsVoice,
    };

    setMessage('Saving avatar settings…');
    const { error } = await supabase.from('avatars').update(updates).eq('id', row.id);
    if (error) throw error;
    row.background = backgroundToSave;
    row.background_path = nextBackgroundPath;
    row.lighting = { ...lightingPreset };
    row.transform = transformToSave;
    row.tts_engine = ttsEngine;
    row.tts_voice = ttsVoice;
    backgroundPath = nextBackgroundPath;
    backgroundPreset =
      backgroundToSave.mode === 'image'
        ? { ...backgroundToSave, url: nextPreviewBackgroundUrl || backgroundToSave.url }
        : { ...backgroundToSave };
    transformPreset = cloneAvatarTransform(transformToSave);
    clearPendingBackground();
    applyAppearanceToPreview();
    applyTransformToPreview();
    applyTtsToPreview();
    setMessage(`Saved background, lighting, transform, ghost effect, voice (${engineLabel(ttsEngine)}${ttsEngine === 'off' ? '' : ` · ${selectedVoiceLabel()}`}${ttsVoiceFx !== 'none' ? ` · ${ttsVoiceFx}` : ''}) & live assistant behavior.`);
    void refreshAvatarThumbnail();
  } catch (error) {
    console.error('[editor] save failed', error);
    setMessage(`Save failed: ${describeError(error)}`, true);
  } finally {
    saving = false;
    updateSaveButton();
  }
}

/* ------------------------------------------------------------------ loading */

async function loadScene(): Promise<void> {
  if (!supabase) {
    showView('config');
    return;
  }
  if (!avatarId) {
    showError('No avatar ID was given. Open the Editor from Gaussian Avatar Studio with the Editor icon.');
    return;
  }
  try {
    setLoading('Checking admin session…', 'Verifying Supabase session…');
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) {
      showView('auth');
      return;
    }
    const { data: isAdmin, error: adminError } = await supabase.rpc('is_admin');
    if (adminError) throw adminError;
    if (isAdmin !== true) {
      showView('unauthorized');
      return;
    }

    setLoading('Loading avatar metadata…', 'Reading scene presets and cloned voices…');
    const { data, error } = await supabase.from('avatars').select('*').eq('id', avatarId).maybeSingle();
    if (error) throw error;
    if (!data) throw new Error(`Avatar "${avatarId}" was not found in the database.`);
    row = data as AvatarRow;
    await loadPocketVoices();
    backgroundPath = backgroundPathOf(row);
    backgroundPreset = normalizeBackground(row.background) ?? { ...DEFAULT_BACKGROUND };
    if (!row.published && backgroundPreset.mode === 'image' && backgroundPath) {
      try {
        backgroundPreset = {
          ...backgroundPreset,
          url: await signAvatarAsset(supabase, PRIVATE_AVATAR_BUCKET, backgroundPath),
        };
      } catch (backgroundError) {
        console.warn('[editor] Could not sign private background image.', backgroundError);
        backgroundPreset = { ...DEFAULT_BACKGROUND };
      }
    }
    previewAvatarUrl = row.url;
    if (!row.published) {
      if (!row.storage_path) throw new Error('Private avatar ZIP path is missing.');
      previewAvatarUrl = await signAvatarAsset(supabase, PRIVATE_AVATAR_BUCKET, row.storage_path);
    }
    ghostEdges = backgroundPreset.mode === 'image'
      ? { ...GHOST_EDGE_DEFAULTS, ...(backgroundPreset.ghost ?? {}) }
      : { ...GHOST_EDGE_DEFAULTS };
    lightingPreset = normalizeLighting(row.lighting) ?? { ...LIGHT_DEFAULTS };
    const rawTransform = row.transform && typeof row.transform === 'object'
      ? row.transform as Record<string, unknown>
      : null;
    const rawGhost = rawTransform?.ghost ?? (row as unknown as Record<string, unknown>).ghost;
    transformPreset = normalizeAvatarTransform(row.transform) ?? cloneAvatarTransform(AVATAR_TRANSFORM_DEFAULTS);
    avatarGhost = normalizeAvatarGhost(rawGhost) ?? { ...AVATAR_GHOST_DEFAULTS };
    const rawTalkText = rawTransform?.talkText ?? (row as unknown as Record<string, unknown>).talkText;
    talkText = normalizeTalkText(rawTalkText);
    const rawSystemPrompt =
      rawTransform?.llmSystemPrompt ?? (row as unknown as Record<string, unknown>).llmSystemPrompt;
    llmSystemPrompt = normalizeLlmSystemPrompt(rawSystemPrompt);
    ttsVoiceFx = normalizeVoiceFx(
      rawTransform?.voiceFx ?? (row as unknown as Record<string, unknown>).voiceFx,
    );
    ttsVoiceFxParams = normalizeVoiceFxParams(
      rawTransform?.voiceFxParams ??
        (row as unknown as Record<string, unknown>).voiceFxParams,
    );
    const rowTts = normalizeAvatarTts({ engine: row.tts_engine ?? 'pocket', voice: row.tts_voice ?? '' });
    ttsEngine = rowTts?.engine ?? 'pocket';
    const savedTtsVoice = rowTts?.voice ?? defaultVoiceFor(ttsEngine);
    ttsVoice =
      pocketVoicesError && isClonedVoice(ttsEngine, savedTtsVoice)
        ? savedTtsVoice
        : normalizeSceneVoice(ttsEngine, savedTtsVoice);
    clearPendingBackground();

    subtitleEl.textContent = `${row.label} · ${row.id}`;
    if (row.published) {
      labLink.href = `./gaussian-lab.html?avatar=${encodeURIComponent(row.id)}`;
    } else if (row.share_token) {
      labLink.href = `./gaussian-lab.html?share=${encodeURIComponent(row.share_token)}`;
    } else {
      labLink.href = '#';
      labLink.setAttribute('aria-disabled', 'true');
      labLink.title = 'Generate a private link in Studio to open in the lab';
    }
    avatarEditLink.href = `./avatar-editor.html?avatar=${encodeURIComponent(row.id)}`;
    avatarEditLink.hidden = false;
    document.title = `${row.id} — Editor — Gaussian Avatar Studio`;

    showView('app');
    renderTtsEngineOptions();
    renderTtsVoiceOptions();
    renderTtsVoiceFxOptions();
    updateTtsUI();
    updateAppearanceUI();
    updateSaveButton();
    updateDefaultUI();
    updateVoiceUploadUI();
    setMessage('Loading 3D avatar preview…');
    loadPreview();
  } catch (error) {
    console.error('[editor] failed to load', error);
    showError(describeError(error));
  }
}

/* ------------------------------------------------------------------ events */

function bindEvents(): void {
  saveBtn.addEventListener('click', () => {
    void saveScene();
  });

  ttsEngineSelect.addEventListener('change', () => {
    ttsEngine = parseTtsEngine(ttsEngineSelect.value) ?? 'pocket';
    ttsVoice = normalizeSceneVoice(ttsEngine, defaultVoiceFor(ttsEngine));
    renderTtsEngineOptions();
    renderTtsVoiceOptions();
    updateTtsUI();
    applyTtsToPreview();
  });
  ttsVoiceSelect.addEventListener('change', () => {
    ttsVoice = normalizeSceneVoice(ttsEngine, ttsVoiceSelect.value);
    renderTtsVoiceOptions();
    updateTtsUI();
    applyTtsToPreview();
  });
  ttsVoiceFxSelect.addEventListener('change', () => {
    ttsVoiceFx = normalizeVoiceFx(ttsVoiceFxSelect.value);
    renderTtsVoiceFxOptions();
    updateTtsUI();
    applyTtsToPreview();
  });
  ttsVoiceFxCopyBtn.addEventListener('click', () => {
    const preset = resolveVoiceFxParams(ttsVoiceFx);
    if (!preset) return;
    ttsVoiceFxParams = { ...preset };
    ttsVoiceFx = 'custom';
    renderTtsVoiceFxOptions();
    updateTtsUI();
    applyTtsToPreview();
  });
  ttsTestBtn.addEventListener('click', () => {
    void testSelectedVoice();
  });
  ttsRefreshVoicesBtn.addEventListener('click', () => {
    void refreshClonedVoices();
  });
  setDefaultBtn.addEventListener('click', () => {
    void setAsDefault();
  });
  voiceForm.addEventListener('submit', (event) => {
    void handleVoiceUpload(event);
  });
  voiceList.addEventListener('click', (event) => {
    void handleVoiceListClick(event);
  });

  bgTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const mode = tab.dataset.bgMode;
      if (mode === 'gradient') {
        backgroundPreset = backgroundPreset.mode === 'gradient'
          ? backgroundPreset
          : { mode: 'gradient', from: '#0b1220', to: '#1d4ed8' };
      } else if (mode === 'studio') {
        backgroundPreset = { mode: 'studio' };
      } else if (mode === 'image') {
        if (pendingBackgroundObjectUrl) {
          backgroundPreset = { mode: 'image', url: pendingBackgroundObjectUrl };
        } else if (backgroundPreset.mode !== 'image') {
          backgroundPreset = { mode: 'image', url: '' };
        }
      }
      applyAppearanceToPreview();
    });
  });

  bgSwatches.forEach((swatch) => {
    swatch.addEventListener('click', () => {
      backgroundPreset = {
        mode: 'gradient',
        from: swatch.dataset.from ?? '#0b1220',
        to: swatch.dataset.to ?? '#1d4ed8',
      };
      applyAppearanceToPreview();
    });
  });
  bgFromInput.addEventListener('input', () => {
    const from = HEX_COLOR.test(bgFromInput.value) ? bgFromInput.value.toLowerCase() : '#0b1220';
    const to = HEX_COLOR.test(bgToInput.value) ? bgToInput.value.toLowerCase() : '#1d4ed8';
    backgroundPreset = { mode: 'gradient', from, to };
    applyAppearanceToPreview();
  });
  bgToInput.addEventListener('input', () => {
    const from = HEX_COLOR.test(bgFromInput.value) ? bgFromInput.value.toLowerCase() : '#0b1220';
    const to = HEX_COLOR.test(bgToInput.value) ? bgToInput.value.toLowerCase() : '#1d4ed8';
    backgroundPreset = { mode: 'gradient', from, to };
    applyAppearanceToPreview();
  });
  bgFileInput.addEventListener('change', () => {
    const file = bgFileInput.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setMessage('Please choose an image file (PNG, JPG or WebP).', true);
      bgFileInput.value = '';
      return;
    }
    if (file.size > MAX_BG_BYTES) {
      setMessage('Background image is larger than 10 MB.', true);
      bgFileInput.value = '';
      return;
    }
    if (pendingBackgroundObjectUrl) URL.revokeObjectURL(pendingBackgroundObjectUrl);
    pendingBackgroundFile = file;
    pendingBackgroundObjectUrl = URL.createObjectURL(file);
    backgroundPreset = { mode: 'image', url: pendingBackgroundObjectUrl };
    applyAppearanceToPreview();
    setMessage(`Background image selected: ${file.name}. Save to upload it.`);
  });
  bgClearBtn.addEventListener('click', () => {
    clearPendingBackground();
    bgFileInput.value = '';
    ghostEdges = { ...GHOST_EDGE_DEFAULTS };
    backgroundPreset = { ...DEFAULT_BACKGROUND };
    applyAppearanceToPreview();
    setMessage('Background image removed — using Studio.');
  });

  ghostEnabledInput.addEventListener('change', () => {
    ghostEdges = { ...ghostEdges, enabled: ghostEnabledInput.checked };
    applyAppearanceToPreview();
  });
  ghostRadiusInput.addEventListener('input', () => {
    ghostEdges = {
      ...ghostEdges,
      radius: clampNumber(
        ghostRadiusInput.value,
        GHOST_EDGE_LIMITS.radius.min,
        GHOST_EDGE_LIMITS.radius.max,
        GHOST_EDGE_DEFAULTS.radius,
      ),
    };
    applyAppearanceToPreview();
  });
  ghostBlurInput.addEventListener('input', () => {
    ghostEdges = {
      ...ghostEdges,
      blur: clampNumber(
        ghostBlurInput.value,
        GHOST_EDGE_LIMITS.blur.min,
        GHOST_EDGE_LIMITS.blur.max,
        GHOST_EDGE_DEFAULTS.blur,
      ),
    };
    applyAppearanceToPreview();
  });
  ghostMarginInput.addEventListener('input', () => {
    ghostEdges = {
      ...ghostEdges,
      margin: clampNumber(
        ghostMarginInput.value,
        GHOST_EDGE_LIMITS.margin.min,
        GHOST_EDGE_LIMITS.margin.max,
        GHOST_EDGE_DEFAULTS.margin,
      ),
    };
    applyAppearanceToPreview();
  });
  ghostResetBtn.addEventListener('click', () => {
    ghostEdges = { ...GHOST_EDGE_DEFAULTS, enabled: true };
    applyAppearanceToPreview();
  });

  lightSwatches.forEach((swatch) => {
    swatch.addEventListener('click', () => {
      const color = swatch.dataset.lightColor;
      if (!color || !HEX_COLOR.test(color)) return;
      lightingPreset = { ...lightingPreset, color: color.toLowerCase() };
      applyAppearanceToPreview();
    });
  });
  lightColorInput.addEventListener('input', () => {
    if (!HEX_COLOR.test(lightColorInput.value)) return;
    lightingPreset = { ...lightingPreset, color: lightColorInput.value.toLowerCase() };
    applyAppearanceToPreview();
  });
  lightBrightnessInput.addEventListener('input', () => {
    lightingPreset = {
      ...lightingPreset,
      brightness: clampNumber(lightBrightnessInput.value, 0.55, 1.6, LIGHT_DEFAULTS.brightness),
    };
    applyAppearanceToPreview();
  });
  lightIntensityInput.addEventListener('input', () => {
    lightingPreset = {
      ...lightingPreset,
      intensity: clampNumber(lightIntensityInput.value, 0, 1, LIGHT_DEFAULTS.intensity),
    };
    applyAppearanceToPreview();
  });
  lightXInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, x: clampNumber(lightXInput.value, 0, 100, LIGHT_DEFAULTS.x) };
    applyAppearanceToPreview();
  });
  lightYInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, y: clampNumber(lightYInput.value, 0, 100, LIGHT_DEFAULTS.y) };
    applyAppearanceToPreview();
  });
  lightZInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, z: clampNumber(lightZInput.value, 0, 100, LIGHT_DEFAULTS.z) };
    applyAppearanceToPreview();
  });
  lightResetBtn.addEventListener('click', () => {
    lightingPreset = { ...LIGHT_DEFAULTS };
    applyAppearanceToPreview();
  });

  avatarGhostEnabledInput.addEventListener('change', () => {
    avatarGhost = { ...avatarGhost, enabled: avatarGhostEnabledInput.checked };
    applyAppearanceToPreview();
  });
  avatarGhostAmountInput.addEventListener('input', () => {
    avatarGhost = {
      ...avatarGhost,
      edgeAmount: clampNumber(
        Number(avatarGhostAmountInput.value) / 100,
        AVATAR_GHOST_LIMITS.edgeAmount.min,
        AVATAR_GHOST_LIMITS.edgeAmount.max,
        AVATAR_GHOST_DEFAULTS.edgeAmount,
      ),
    };
    applyAppearanceToPreview();
  });
  avatarGhostInnerInput.addEventListener('input', () => {
    avatarGhost = {
      ...avatarGhost,
      innerRadius: clampNumber(
        avatarGhostInnerInput.value,
        AVATAR_GHOST_LIMITS.innerRadius.min,
        AVATAR_GHOST_LIMITS.innerRadius.max,
        AVATAR_GHOST_DEFAULTS.innerRadius,
      ),
    };
    applyAppearanceToPreview();
  });
  avatarGhostFeatherInput.addEventListener('input', () => {
    avatarGhost = {
      ...avatarGhost,
      feather: clampNumber(
        avatarGhostFeatherInput.value,
        AVATAR_GHOST_LIMITS.feather.min,
        AVATAR_GHOST_LIMITS.feather.max,
        AVATAR_GHOST_DEFAULTS.feather,
      ),
    };
    applyAppearanceToPreview();
  });
  avatarTransparencyInput.addEventListener('input', () => {
    avatarGhost = {
      ...avatarGhost,
      transparency: clampNumber(
        Number(avatarTransparencyInput.value) / 100,
        AVATAR_GHOST_LIMITS.transparency.min,
        AVATAR_GHOST_LIMITS.transparency.max,
        AVATAR_GHOST_DEFAULTS.transparency,
      ),
    };
    applyAppearanceToPreview();
  });
  avatarGhostResetBtn.addEventListener('click', () => {
    avatarGhost = { ...AVATAR_GHOST_DEFAULTS, enabled: true };
    applyAppearanceToPreview();
  });
  talkTextInput.addEventListener('input', () => {
    const normalized = normalizeTalkText(talkTextInput.value);
    talkText = normalized;
    if (talkTextInput.value.length > MAX_TALK_TEXT_LENGTH) talkTextInput.value = normalized;
    applyTtsToPreview();
  });
  systemPromptInput.addEventListener('input', () => {
    const normalized = normalizeLlmSystemPrompt(systemPromptInput.value);
    llmSystemPrompt = normalized;
    if (systemPromptInput.value.length > LLM_SYSTEM_PROMPT_MAX_LENGTH) {
      systemPromptInput.value = normalized;
    }
  });

  const bindTransformInput = (
    input: HTMLInputElement,
    min: number,
    max: number,
    fallback: number,
    apply: (value: number) => void,
  ): void => {
    input.addEventListener('input', () => {
      apply(clampNumber(input.value, min, max, fallback));
      applyTransformToPreview();
    });
  };
  bindTransformInput(
    trXInput,
    AVATAR_TRANSFORM_LIMITS.position.min,
    AVATAR_TRANSFORM_LIMITS.position.max,
    AVATAR_TRANSFORM_DEFAULTS.position.x,
    (value) => {
      transformPreset = { ...transformPreset, position: { ...transformPreset.position, x: value } };
    },
  );
  bindTransformInput(
    trYInput,
    AVATAR_TRANSFORM_LIMITS.position.min,
    AVATAR_TRANSFORM_LIMITS.position.max,
    AVATAR_TRANSFORM_DEFAULTS.position.y,
    (value) => {
      transformPreset = { ...transformPreset, position: { ...transformPreset.position, y: value } };
    },
  );
  bindTransformInput(
    trZInput,
    AVATAR_TRANSFORM_LIMITS.position.min,
    AVATAR_TRANSFORM_LIMITS.position.max,
    AVATAR_TRANSFORM_DEFAULTS.position.z,
    (value) => {
      transformPreset = { ...transformPreset, position: { ...transformPreset.position, z: value } };
    },
  );
  bindTransformInput(
    trScaleInput,
    AVATAR_TRANSFORM_LIMITS.scale.min,
    AVATAR_TRANSFORM_LIMITS.scale.max,
    AVATAR_TRANSFORM_DEFAULTS.scale,
    (value) => {
      transformPreset = { ...transformPreset, scale: value };
    },
  );
  bindTransformInput(
    trYawInput,
    AVATAR_TRANSFORM_LIMITS.yaw.min,
    AVATAR_TRANSFORM_LIMITS.yaw.max,
    AVATAR_TRANSFORM_DEFAULTS.orientation.yaw,
    (value) => {
      transformPreset = { ...transformPreset, orientation: { ...transformPreset.orientation, yaw: value } };
    },
  );
  bindTransformInput(
    trPitchInput,
    AVATAR_TRANSFORM_LIMITS.pitch.min,
    AVATAR_TRANSFORM_LIMITS.pitch.max,
    AVATAR_TRANSFORM_DEFAULTS.orientation.pitch,
    (value) => {
      transformPreset = { ...transformPreset, orientation: { ...transformPreset.orientation, pitch: value } };
    },
  );
  bindTransformInput(
    trRollInput,
    AVATAR_TRANSFORM_LIMITS.roll.min,
    AVATAR_TRANSFORM_LIMITS.roll.max,
    AVATAR_TRANSFORM_DEFAULTS.orientation.roll,
    (value) => {
      transformPreset = { ...transformPreset, orientation: { ...transformPreset.orientation, roll: value } };
    },
  );
  trResetBtn.addEventListener('click', () => {
    transformPreset = cloneAvatarTransform(AVATAR_TRANSFORM_DEFAULTS);
    applyTransformToPreview();
  });
}

function exposeDebugApi(): void {
  (window as unknown as { __sceneEditor?: unknown }).__sceneEditor = {
    avatarId,
    getState: () => {
      const lab = getPreviewLab();
      return {
        loaded: previewReady,
        saving,
        avatarId,
        rowId: row?.id ?? null,
        background: backgroundPreset,
        ghost: ghostEdges,
        avatarGhost: cloneAvatarGhost(avatarGhost),
        lighting: lightingPreset,
        transform: cloneAvatarTransform(transformPreset),
        ttsEngine,
        ttsVoice,
        ttsVoiceFx,
        ttsVoiceFxParams: { ...ttsVoiceFxParams },
        talkText,
        llmSystemPrompt,
        pocketVoices: pocketVoices.map((voice) => ({ ...voice })),
        pocketVoicesError,
        ttsTesting,
        isDefault: row?.is_default ?? false,
        defaultBusy,
        voiceUploadBusy,
        previewTransform: lab?.getAvatarTransform?.() ?? null,
        hasPendingBackground: Boolean(pendingBackgroundFile),
        message: messageEl.textContent,
        previewReady,
        previewError,
        previewBackground: lab?.getBackground?.() ?? null,
        previewLighting: lab?.getLighting?.() ?? null,
        previewGhost: lab?.getGhost?.() ?? null,
      };
    },
  };
}

buildVoiceFxControls();
bindEvents();
showView('loading');
setLoading('Loading editor…', 'Checking configuration and admin session…');
exposeDebugApi();
if (!configured) {
  showView('config');
} else {
  void loadScene();
}
