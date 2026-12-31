import '@fontsource-variable/inter';
import {
  GaussianSplatRenderer,
  SceneRevealMode,
  type GaussianSplatRendererOptions,
} from '@myned-ai/gsplat-flame-avatar-renderer';
import {
  CanvasTexture,
  DataTexture,
  Euler,
  FloatType,
  Group,
  LinearFilter,
  NearestFilter,
  Quaternion,
  RGBAFormat,
  SRGBColorSpace,
  PerspectiveCamera,
  Vector2,
  Vector3,
  type Scene,
  type WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type {
  AvatarFaceEngine,
  FaceDelegatePreference,
  FaceTarget,
  HeadPose,
} from './lib/avatarTracking';
import {
  PocketWebGpuPlayer,
  type PocketWebGpuBackendRequest,
  type PocketWebGpuProgress,
  type PocketWebGpuVoice,
} from './lib/pocketWebgpuTts';
import type { TtsMouthShape, TtsStreamHandle } from './lib/ttsPlayback';
import { resolvePocketBase, tinyAsrModelBase } from './lib/pocket/modelConfig';
import {
  PRIVATE_AVATAR_BUCKET,
  isShareToken,
  signAvatarAssetWithAnonKey,
} from './lib/avatarStorage';
import {
  CLONED_VOICE_PREFIX,
  defaultVoiceFor,
  isClonedVoice,
  isPocketEngine,
  normalizeAvatarTts,
  normalizeBuiltinVoice,
  normalizePocketVoiceAssets,
  normalizeTalkText,
  parseTtsEngine,
  DEFAULT_TALK_TEXT,
  type AvatarTtsConfig,
  type PocketVoiceAsset,
  type TtsEngineId,
} from './lib/ttsCatalog';
import { normalizeVoiceFxParams, parseVoiceFx, type VoiceFxId, type VoiceFxParams } from './lib/voiceFx';
import {
  drawStudioBackdrop,
  normalizeGhostEdges,
  renderBackgroundImageLayer,
  type GhostEdgeSettings,
} from './backgroundGhost';
import {
  AVATAR_TRANSFORM_DEFAULTS,
  cloneAvatarTransform,
  normalizeAvatarTransform,
  type AvatarTransform,
} from './avatarTransform';
import {
  AVATAR_GHOST_DEFAULTS,
  cloneAvatarGhost,
  normalizeAvatarGhost,
  type AvatarGhostSettings,
} from './avatarGhost';
import { TinyAsrLiveClient, type TinyAsrState } from './lib/tinyasr/tinyasrClient';
import { tinyAsrLanguageName, type TinyAsrUtterance } from './lib/tinyasr/protocol';
import { markdownToPlainText, renderMarkdown } from './lib/markdown';
import { stripLlmEmotionTags, type LlmEmotionCue, type LlmEmotionTag } from './lib/llm/emotionTags';
import {
  fetchLikedAvatarIds,
  getVisitorId,
  recordAvatarView,
  toggleAvatarLike,
  type AvatarEngagementConfig,
} from './lib/avatarEngagement';
import { emotionArkitWeights } from './lib/llm/emotionExpression';
import { LocalLlmClient } from './lib/llm/llmClient';
import {
  DEFAULT_LLM_MODEL_ID,
  GEMINI_MODEL_ID,
  LLM_MODELS,
  createEmptyLlmState,
  formatLlmDownloadSize,
  getLlmModel,
  isGeminiModelId,
  isLlmModelId,
  normalizeLlmSystemPrompt,
  type LlmBackendRequest,
  type LlmModelId,
  type LlmState,
} from './lib/llm/protocol';
import './gaussian-lab.css';

type TrackingModule = typeof import('./lib/avatarTracking');

/* ------------------------------------------------------------------ assets */

interface AvatarBackgroundPreset {
  mode: 'studio' | 'gradient' | 'image';
  from?: string;
  to?: string;
  url?: string;
  ghost?: GhostEdgeSettings;
}

interface AvatarLightingPreset {
  color: string;
  intensity: number;
  brightness: number;
  x: number;
  y: number;
  z: number;
}

interface AvatarManifestEntry {
  id: string;
  label?: string;
  url: string;
  subtitle: string;
  assetPath?: string;
  backgroundPath?: string;
  background?: AvatarBackgroundPreset;
  lighting?: AvatarLightingPreset;
  transform?: AvatarTransform;
  ghost?: AvatarGhostSettings;
  talkText?: string;
  llmSystemPrompt?: string;
  voiceFx?: VoiceFxId;
  voiceFxParams?: VoiceFxParams;
  tts?: AvatarTtsConfig;
  likes?: number;
  visitors?: number;
  views?: number;
}

interface AvatarManifest {
  default: string;
  avatars: AvatarManifestEntry[];
  pocketVoices: PocketVoiceAsset[];
}

const FALLBACK_MANIFEST: AvatarManifest = {
  default: 'elf-me-01-refined',
  avatars: [
    {
      id: 'elf-me-01-refined',
      label: 'Elf me 01',
      url: 'avatars/elf-me-01-refined.zip',
      subtitle: 'LAM-20K · elf-me-01 refined · 20,018 Gaussians · 4.1 MB ZIP',
    },
  ],
  pocketVoices: [],
};

const BASE_URL = new URL(import.meta.env.BASE_URL, window.location.href);
const resolvePublicUrl = (path: string): string =>
  /^https?:\/\//i.test(path) ? path : new URL(path.replace(/^\//, ''), BASE_URL).href;

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim();
let manifestSource: 'static' | 'supabase' | 'share' = 'static';

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function normalizeBackgroundPreset(value: unknown): AvatarBackgroundPreset | undefined {
  if (!value || typeof value !== 'object') return undefined;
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
  return undefined;
}

function normalizeLightingPreset(value: unknown): AvatarLightingPreset | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const number = (input: unknown, min: number, max: number): number | null => {
    const parsed = Number(input);
    if (!Number.isFinite(parsed)) return null;
    return Math.min(max, Math.max(min, parsed));
  };
  const color = typeof raw.color === 'string' && HEX_COLOR.test(raw.color) ? raw.color.toLowerCase() : null;
  const intensity = number(raw.intensity, 0, 1);
  const brightness = number(raw.brightness, 0.55, 1.6);
  const x = number(raw.x, 0, 100);
  const y = number(raw.y, 0, 100);
  const z = number(raw.z, 0, 100);
  if (color === null || intensity === null || brightness === null || x === null || y === null || z === null) {
    return undefined;
  }
  return { color, intensity, brightness, x, y, z };
}

function normalizePocketVoices(value: unknown): PocketVoiceAsset[] {
  return normalizePocketVoiceAssets(value).map((voice) => ({
    ...voice,
    url: resolvePublicUrl(voice.url),
  }));
}

function normalizeCount(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

function normalizeManifestEntry(value: unknown): AvatarManifestEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || typeof raw.url !== 'string' || typeof raw.subtitle !== 'string') return null;
  const background = normalizeBackgroundPreset(raw.background);
  const lighting = normalizeLightingPreset(raw.lighting);
  const transform = normalizeAvatarTransform(raw.transform);
  const rawTransform = raw.transform && typeof raw.transform === 'object'
    ? raw.transform as Record<string, unknown>
    : null;
  const ghost = normalizeAvatarGhost(raw.ghost ?? rawTransform?.ghost);
  const rawTts = raw.tts && typeof raw.tts === 'object' ? raw.tts as Record<string, unknown> : null;
  const talkText = normalizeTalkText(rawTransform?.talkText ?? raw.talkText ?? rawTts?.text) || undefined;
  const llmSystemPrompt =
    normalizeLlmSystemPrompt(rawTransform?.llmSystemPrompt ?? raw.llmSystemPrompt ?? raw.llm_system_prompt) ||
    undefined;
  const voiceFx = parseVoiceFx(rawTransform?.voiceFx ?? raw.voiceFx);
  const rawVoiceFxParams = rawTransform?.voiceFxParams ?? raw.voiceFxParams;
  const voiceFxParams =
    voiceFx === 'custom' && rawVoiceFxParams && typeof rawVoiceFxParams === 'object'
      ? normalizeVoiceFxParams(rawVoiceFxParams)
      : undefined;
  const tts = normalizeAvatarTts(raw.tts);
  if (tts && talkText) tts.text = talkText;
  const assetPath = typeof raw.assetPath === 'string' && raw.assetPath.trim() ? raw.assetPath.trim() : undefined;
  const backgroundPath =
    typeof raw.backgroundPath === 'string' && raw.backgroundPath.trim() ? raw.backgroundPath.trim() : undefined;
  const likes = normalizeCount(raw.likes);
  const visitors = normalizeCount(raw.visitors);
  const views = normalizeCount(raw.views);
  return {
    id: raw.id,
    label: typeof raw.label === 'string' ? raw.label : undefined,
    url: raw.url,
    subtitle: raw.subtitle,
    ...(assetPath ? { assetPath } : {}),
    ...(backgroundPath ? { backgroundPath } : {}),
    ...(likes !== undefined ? { likes } : {}),
    ...(visitors !== undefined ? { visitors } : {}),
    ...(views !== undefined ? { views } : {}),
    ...(background ? { background } : {}),
    ...(lighting ? { lighting } : {}),
    ...(transform ? { transform } : {}),
    ...(ghost ? { ghost } : {}),
    ...(talkText ? { talkText } : {}),
    ...(llmSystemPrompt ? { llmSystemPrompt } : {}),
    ...(voiceFx && voiceFx !== 'none' ? { voiceFx } : {}),
    ...(voiceFxParams ? { voiceFxParams } : {}),
    ...(tts ? { tts } : {}),
  };
}

function normalizeManifest(data: unknown): AvatarManifest | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as { default?: unknown; avatars?: unknown; pocketVoices?: unknown };
  const avatars = Array.isArray(raw.avatars)
    ? raw.avatars.map(normalizeManifestEntry).filter((entry): entry is AvatarManifestEntry => entry !== null)
    : [];
  if (avatars.length === 0) return null;
  const defaultId =
    typeof raw.default === 'string' && avatars.some((entry) => entry.id === raw.default)
      ? raw.default
      : avatars[0].id;
  const pocketVoices = normalizePocketVoices(raw.pocketVoices);
  return { default: defaultId, avatars, pocketVoices };
}

async function loadSupabaseManifest(): Promise<AvatarManifest | null> {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 3500);
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_avatar_manifest`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = normalizeManifest(await response.json());
    if (!manifest) {
      console.info('[lab] Supabase has no published avatars yet; using the static manifest.');
    }
    return manifest;
  } catch (error) {
    console.warn('[lab] Supabase manifest unavailable; using static manifest.', error);
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function loadAvatarManifest(): Promise<AvatarManifest> {
  const remote = await loadSupabaseManifest();
  if (remote) {
    manifestSource = 'supabase';
    return remote;
  }
  manifestSource = 'static';
  try {
    const response = await fetch(resolvePublicUrl('avatars/manifest.json'), { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = normalizeManifest(await response.json());
    if (manifest) return manifest;
    throw new Error('Manifest has no avatars');
  } catch (error) {
    console.warn('[lab] Could not load avatars/manifest.json; using the built-in default.', error);
    return FALLBACK_MANIFEST;
  }
}

async function loadSharedAvatarManifest(token: string): Promise<AvatarManifest | null> {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !isShareToken(token)) return null;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_shared_avatar`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ share_token_input: token }),
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest = normalizeManifest(await response.json());
    return manifest && manifest.avatars.length === 1 ? manifest : null;
  } catch (error) {
    console.warn('[lab] Private avatar link could not be resolved.', error);
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

const ARKIT_NAMES = [
  'browDownLeft', 'browDownRight', 'browInnerUp', 'browOuterUpLeft', 'browOuterUpRight',
  'cheekPuff', 'cheekSquintLeft', 'cheekSquintRight', 'eyeBlinkLeft', 'eyeBlinkRight',
  'eyeLookDownLeft', 'eyeLookDownRight', 'eyeLookInLeft', 'eyeLookInRight',
  'eyeLookOutLeft', 'eyeLookOutRight', 'eyeLookUpLeft', 'eyeLookUpRight',
  'eyeSquintLeft', 'eyeSquintRight', 'eyeWideLeft', 'eyeWideRight',
  'jawForward', 'jawLeft', 'jawOpen', 'jawRight', 'mouthClose',
  'mouthDimpleLeft', 'mouthDimpleRight', 'mouthFrownLeft', 'mouthFrownRight',
  'mouthFunnel', 'mouthLeft', 'mouthLowerDownLeft', 'mouthLowerDownRight',
  'mouthPressLeft', 'mouthPressRight', 'mouthPucker', 'mouthRight',
  'mouthRollLower', 'mouthRollUpper', 'mouthShrugLower', 'mouthShrugUpper',
  'mouthSmileLeft', 'mouthSmileRight', 'mouthStretchLeft', 'mouthStretchRight',
  'mouthUpperUpLeft', 'mouthUpperUpRight', 'noseSneerLeft', 'noseSneerRight', 'tongueOut',
] as const;

const PORTRAIT_VIEW = window.innerWidth / window.innerHeight < 0.8;
const HOME_POSITION = new Vector3(0, PORTRAIT_VIEW ? 1.72 : 1.70, PORTRAIT_VIEW ? 0.95 : 0.62);
const HOME_TARGET = new Vector3(0, PORTRAIT_VIEW ? 1.68 : 1.67, 0);

const CALIBRATION_MS = 800;
const CALIBRATION_MIN_FRAMES = 4;
const CALIBRATION_MAX_FRAMES = 40;
const TRACK_GAIN = 1.25;
const WEIGHT_DEADZONE = 0.05;
const EMOTION_SMOOTHING = 0.36;
// Crossfade time constants for expression presets (attack ~0.18 s, release
// ~0.31 s). Keeps Live sentence changes and manual toggles fluid without
// slowing blinks or lip sync.
const EMOTION_ATTACK_RATE = 5.5;
const EMOTION_RELEASE_RATE = 3.2;
const COPY_POSE_SMOOTHING = 0.24;
const COPY_HEAD_GAIN_YAW = 0.85;
const COPY_HEAD_GAIN_PITCH = 0.8;
const COPY_HEAD_GAIN_ROLL = 0.55;
const COPY_HEAD_SMOOTHING = 12;
const FACE_TARGET_SMOOTHING = 0.3;
const FACE_FOLLOW_DEADZONE = 0.012;
const FACE_FOLLOW_FULL_X = 0.14;
const FACE_FOLLOW_FULL_Y = 0.12;
const GAZE_MAX_YAW_DEG = 18;
const GAZE_MAX_PITCH_DEG = 12;
const HEAD_FOLLOW_YAW = 0.11;
const HEAD_FOLLOW_PITCH = 0.07;
const FOLLOW_SMOOTHING = 8;
const MANUAL_HEAD_YAW_MAX = 0.55;
const MANUAL_HEAD_PITCH_MAX = 0.34;
const HEAD_DRAG_YAW_PER_PX = 0.0045;
const HEAD_DRAG_PITCH_PER_PX = 0.0035;
const MANUAL_HEAD_SMOOTHING = 12;

/* ------------------------------------------------------------------- types */

interface SplatUniform {
  value: Vector2 | Vector3 | DataTexture | number;
}

interface SplatMaterialLike {
  uniforms: Record<string, SplatUniform>;
  vertexShader: string;
  needsUpdate: boolean;
}

interface ViewerLike {
  camera: PerspectiveCamera;
  renderer: WebGLRenderer;
  threeScene: Scene;
  sceneRevealMode: SceneRevealMode;
  splatMesh?: {
    position: Vector3;
    quaternion: Quaternion;
    scale: Vector3;
    updateMatrixWorld?: (force?: boolean) => void;
    updateVisibleRegionFadeDistance?: (mode: SceneRevealMode) => void;
    updateTransforms?: () => void;
    material?: SplatMaterialLike;
  };
  gaussianSplatCount?: number;
  currentFPS?: number;
}

interface GazeOffset {
  yawDeg: number;
  pitchDeg: number;
}

interface EyeRecolorConfig {
  width: number;
  height: number;
  blinkStart?: number;
  blinkEnd?: number;
  always?: boolean;
  entries?: Array<[number, number, number, number, number]>;
}

interface IrisOcclusionConfigLike {
  eye_recolor?: EyeRecolorConfig | null;
}

interface LabRendererOptions extends GaussianSplatRendererOptions {
  getGazeOffset?: () => GazeOffset | null;
}

type RendererCreate = (
  container: HTMLElement,
  assetPath: string,
  options?: LabRendererOptions,
) => Promise<GaussianSplatRenderer>;

interface Viseme {
  jawOpen: number;
  mouthFunnel?: number;
  mouthPucker?: number;
  mouthClose?: number;
  mouthSmileLeft?: number;
  mouthSmileRight?: number;
  mouthStretchLeft?: number;
  mouthStretchRight?: number;
  mouthUpperUpLeft?: number;
  mouthUpperUpRight?: number;
  mouthLowerDownLeft?: number;
  mouthLowerDownRight?: number;
  mouthPressLeft?: number;
  mouthPressRight?: number;
}

const VISEMES: Viseme[] = [
  { jawOpen: 0.4, mouthFunnel: 0.1, mouthUpperUpLeft: 0.08, mouthUpperUpRight: 0.08 },
  { jawOpen: 0.72, mouthLowerDownLeft: 0.24, mouthLowerDownRight: 0.24, mouthStretchLeft: 0.1, mouthStretchRight: 0.1 },
  { jawOpen: 0.28, mouthPucker: 0.34, mouthFunnel: 0.24 },
  { jawOpen: 0.56, mouthSmileLeft: 0.18, mouthSmileRight: 0.18, mouthUpperUpLeft: 0.1, mouthUpperUpRight: 0.1 },
  { jawOpen: 0.18, mouthClose: 0.26, mouthPressLeft: 0.08, mouthPressRight: 0.08 },
  { jawOpen: 0.66, mouthFunnel: 0.28, mouthLowerDownLeft: 0.2, mouthLowerDownRight: 0.2 },
  { jawOpen: 0.46, mouthStretchLeft: 0.16, mouthStretchRight: 0.16, mouthUpperUpLeft: 0.12, mouthUpperUpRight: 0.12 },
];

/* ---------------------------------------------------------------------- dom */

function need<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

const stage = need<HTMLDivElement>('avatar-stage');
const subtitle = need<HTMLSpanElement>('lab-subtitle');
const progressPill = need<HTMLSpanElement>('lab-progress');
const avatarPicker = need<HTMLLabelElement>('lab-avatar-picker');
const avatarSelect = need<HTMLSelectElement>('lab-avatar-select');
const likeBtn = need<HTMLButtonElement>('lab-like-btn');
const likeCountEl = need<HTMLSpanElement>('lab-like-count');
const loader = need<HTMLDivElement>('lab-loader');
const loaderText = need<HTMLSpanElement>('lab-loader-text');
const errorBox = need<HTMLDivElement>('lab-error');
const preview = need<HTMLDivElement>('lab-preview');
const video = need<HTMLVideoElement>('lab-camera');
const previewState = need<HTMLSpanElement>('lab-preview-state');
const statusEl = need<HTMLDivElement>('lab-status');
const trackFaceBtn = need<HTMLButtonElement>('lab-track-face-btn');
const copyEmotionBtn = need<HTMLButtonElement>('lab-copy-emotion-btn');
const recenterBtn = need<HTMLButtonElement>('lab-recenter-btn');
const manualEmotionButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('[data-lab-emotion]'),
);
const talkBtn = need<HTMLButtonElement>('lab-talk-btn');
const blinkBtn = need<HTMLButtonElement>('lab-blink-btn');
const resetBtn = need<HTMLButtonElement>('lab-reset-btn');
const liveBtn = need<HTMLButtonElement>('lab-live-btn');
const fpsBtn = need<HTMLButtonElement>('lab-fps-btn');
const sttPanel = need<HTMLDivElement>('lab-stt');
const sttLangEl = need<HTMLSpanElement>('lab-stt-lang');
const sttStateEl = need<HTMLSpanElement>('lab-stt-state');
const sttLevelBar = need<HTMLElement>('lab-stt-level-bar');
const sttTextEl = need<HTMLDivElement>('lab-stt-text');
const llmModelSelect = need<HTMLSelectElement>('lab-llm-model');
const llmDownloadEl = need<HTMLDivElement>('lab-llm-download');
const llmDownloadBar = need<HTMLElement>('lab-llm-download-bar');
const llmDownloadText = need<HTMLSpanElement>('lab-llm-download-text');
const llmUnloadBtn = need<HTMLButtonElement>('lab-llm-unload-btn');
const llmLogEl = need<HTMLDivElement>('lab-llm-log');
const geminiKeyBtn = need<HTMLButtonElement>('lab-gemini-key-btn');
const geminiPanel = need<HTMLDivElement>('lab-gemini-panel');
const geminiForm = need<HTMLFormElement>('lab-gemini-form');
const geminiKeyInput = need<HTMLInputElement>('lab-gemini-key-input');
const geminiForgetBtn = need<HTMLButtonElement>('lab-gemini-forget-btn');
const geminiCloseBtn = need<HTMLButtonElement>('lab-gemini-close-btn');
const geminiKeyStatus = need<HTMLDivElement>('lab-gemini-key-status');
const watermark = need<HTMLDivElement>('lab-watermark');
const root = need<HTMLDivElement>('lab-root');
const lightOverlayHighlight = need<HTMLDivElement>('lab-light-highlight');
const lightOverlayShadow = need<HTMLDivElement>('lab-light-shadow');

const params = new URLSearchParams(window.location.search);
const EMBEDDED = params.get('embed') === '1';
// Rendering is capped to 60 fps by default, even on high-refresh displays;
// ?fps=30 selects the lower-power option and the topbar pill toggles the cap.
// Truly idle/listening periods are throttled so the avatar does not
// continuously saturate the GPU; active Live turns and interactions stay at
// the manual cap.
const IDLE_RENDER_FPS = 24;
const DEFAULT_SHELL_CULL_THRESHOLD = -0.5;
let shellCullAlphaBoost = (() => {
  const parsed = Number(params.get('shellBoost'));
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(4, parsed) : 1;
})();
let shellCullThreshold = (() => {
  const raw = params.get('shellCull');
  if (raw === null || raw === '') return -1;
  if (raw === 'on' || raw === 'true') return DEFAULT_SHELL_CULL_THRESHOLD;
  if (raw === 'off' || raw === 'false' || raw === '0') return -1;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(-1, Math.min(0.9, parsed)) : -1;
})();
let targetFps: 30 | 60 = params.get('fps') === '30' ? 30 : 60;
let nextRenderAt = 0;
let renderedFrameCount = 0;
const renderTimestamps: number[] = [];
const renderIntervals: number[] = [];
let lastRenderTimestamp = 0;
let lastRenderMode: RenderMode | null = null;
let interactionUntil = 0;
type RenderMode = 'active' | 'idle';
const perfLongTasks: Array<{ at: number; duration: number }> = [];
let perfOverlayTimer = 0;

if (typeof PerformanceObserver !== 'undefined') {
  try {
    new PerformanceObserver((list) => {
      const now = performance.now();
      for (const entry of list.getEntries()) {
        perfLongTasks.push({ at: now, duration: entry.duration });
      }
      while (perfLongTasks.length > 100 || (perfLongTasks[0] && now - perfLongTasks[0].at > 10000)) {
        perfLongTasks.shift();
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    // Long Task timing is a Chromium-only diagnostic; the app works without it.
  }
}

function markRenderInteraction(): void {
  interactionUntil = performance.now() + 900;
}

stage.addEventListener('pointerdown', markRenderInteraction, { passive: true });
stage.addEventListener(
  'pointermove',
  (event) => {
    if (event.buttons !== 0) markRenderInteraction();
  },
  { passive: true },
);
stage.addEventListener('wheel', markRenderInteraction, { passive: true });

function currentRenderMode(): RenderMode {
  if (EMBEDDED) return 'active';
  if (
    cameraOn ||
    talking ||
    manualEmotion ||
    livePhase === 'thinking' ||
    livePhase === 'speaking' ||
    llmState.generating ||
    performance.now() < interactionUntil
  ) {
    return 'active';
  }
  return 'idle';
}

function effectiveRenderFps(mode: RenderMode): number {
  const desired = mode === 'active' ? targetFps : IDLE_RENDER_FPS;
  return Math.max(1, Math.min(targetFps, desired));
}

function updateFpsButton(): void {
  fpsBtn.textContent = `${targetFps} FPS`;
  fpsBtn.title =
    `${targetFps === 30 ? 'Manual render cap: 30 fps' : 'Manual render cap: 60 fps'} ` +
    `(idle ${IDLE_RENDER_FPS} fps) — click for ` +
    `${targetFps === 30 ? '60' : '30'} fps`;
  updateToggle(fpsBtn, targetFps === 30);
}

function setTargetFps(fps: number): void {
  const next: 30 | 60 = fps >= 50 ? 60 : 30;
  if (next === targetFps) return;
  targetFps = next;
  nextRenderAt = 0;
  updateFpsButton();
  statusDirty = true;
}

function getRenderStats(): {
  targetFps: number;
  renderedFrames: number;
  actualFps: number;
  mode: RenderMode;
  effectiveFps: number;
  idleFps: number;
} {
  const span =
    renderTimestamps.length > 1
      ? (renderTimestamps[renderTimestamps.length - 1] - renderTimestamps[0]) / 1000
      : 0;
  const actualFps = span > 0.05 ? (renderTimestamps.length - 1) / span : 0;
  const mode = currentRenderMode();
  return {
    targetFps,
    renderedFrames: renderedFrameCount,
    actualFps,
    mode,
    effectiveFps: effectiveRenderFps(mode),
    idleFps: IDLE_RENDER_FPS,
  };
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * fraction)))];
}

function getPerfStats(): Record<string, unknown> {
  const stats = getRenderStats();
  const sorted = renderIntervals.slice().sort((a, b) => a - b);
  const now = performance.now();
  const recentLong = perfLongTasks.filter((entry) => now - entry.at <= 5000);
  return {
    ...stats,
    actualFps: Number(stats.actualFps.toFixed(1)),
    sampleCount: sorted.length,
    frameIntervalP50Ms: Number(percentile(sorted, 0.5).toFixed(2)),
    frameIntervalP95Ms: Number(percentile(sorted, 0.95).toFixed(2)),
    frameIntervalMaxMs: Number((sorted[sorted.length - 1] || 0).toFixed(2)),
    longTasks5s: recentLong.length,
    longTaskMaxMs5s: Number(Math.max(0, ...recentLong.map((entry) => entry.duration)).toFixed(1)),
  };
}

function setupPerfOverlay(): void {
  if (params.get('perf') !== '1') return;
  const el = document.createElement('div');
  el.id = 'lab-perf';
  el.className = 'lab-perf';
  root.appendChild(el);
  const update = (): void => {
    const stats = getPerfStats();
    el.textContent =
      `render ${stats.actualFps} fps · eff ${stats.effectiveFps} (${stats.mode}) · ` +
      `p95 ${stats.frameIntervalP95Ms} ms · max ${stats.frameIntervalMaxMs} ms · ` +
      `long ${stats.longTasks5s}`;
  };
  update();
  perfOverlayTimer = window.setInterval(update, 500);
  window.addEventListener(
    'pagehide',
    () => {
      if (perfOverlayTimer) window.clearInterval(perfOverlayTimer);
      perfOverlayTimer = 0;
    },
    { once: true },
  );
}

function installFrameRateLimit(target: GaussianSplatRenderer): void {
  const originalRender = target.render.bind(target);
  const tick = (): void => {
    const now = performance.now();
    const mode = currentRenderMode();
    const effectiveFps = effectiveRenderFps(mode);
    const interval = 1000 / effectiveFps;
    if (mode !== lastRenderMode) {
      lastRenderMode = mode;
      nextRenderAt = 0;
    }
    if (nextRenderAt === 0) nextRenderAt = now;
    if (now + 0.75 >= nextRenderAt) {
      nextRenderAt += interval;
      if (nextRenderAt < now - interval) nextRenderAt = now + interval;
      if (lastRenderTimestamp > 0) {
        const delta = now - lastRenderTimestamp;
        if (delta > 0 && delta < 1000) {
          renderIntervals.push(delta);
          if (renderIntervals.length > 120) renderIntervals.shift();
        }
      }
      lastRenderTimestamp = now;
      updateAnimation(now);
      renderedFrameCount += 1;
      renderTimestamps.push(now);
      while (renderTimestamps.length > 0 && now - renderTimestamps[0] > 1000) renderTimestamps.shift();
      originalRender();
    } else {
      requestAnimationFrame(tick);
    }
  };
  target.render = tick as GaussianSplatRenderer['render'];
}
// Per-avatar TTS comes from the manifest (set in Avatar Studio). `?tts=` and
// `?voice=` remain available as local overrides for experiments.
const TTS_SEED = 7;
let activeTalkText = DEFAULT_TALK_TEXT;
const TTS_QUERY_ENGINE = parseTtsEngine(params.get('tts'));
const TTS_VOICE_QUERY = (params.get('voice') ?? '').trim();
const TTS_VOICE_FX_QUERY = parseVoiceFx(params.get('voiceFx'));
const TTS_ENV_ENGINE = import.meta.env.DEV
  ? (parseTtsEngine(import.meta.env.VITE_TTS_ENGINE as string | undefined) ?? 'pocket')
  : null;
const TTS_ENV_VOICE = import.meta.env.DEV
  ? ((import.meta.env.VITE_TTS_VOICE as string | undefined) ?? '').trim()
  : '';
const parseBackend = (value: string | null | undefined): 'auto' | 'webgpu' | 'wasm' => {
  const normalized = (value ?? '').trim().toLowerCase();
  return normalized === 'webgpu' || normalized === 'wasm' ? normalized : 'auto';
};
const POCKET_WEBGPU_BACKEND: PocketWebGpuBackendRequest = parseBackend(
  params.get('pocketBackend') ?? (import.meta.env.VITE_POCKET_WEBGPU_BACKEND as string | undefined) ?? 'auto',
);
const MEDIAPIPE_DELEGATE_RAW = (
  params.get('mediapipeDelegate') ??
  params.get('mpDelegate') ??
  (import.meta.env.VITE_MEDIAPIPE_DELEGATE as string | undefined) ??
  'auto'
)
  .trim()
  .toLowerCase();
const MEDIAPIPE_DELEGATE: FaceDelegatePreference =
  MEDIAPIPE_DELEGATE_RAW === 'gpu' ? 'GPU' : MEDIAPIPE_DELEGATE_RAW === 'cpu' ? 'CPU' : 'auto';
const TINYASR_WASM_BASE = new URL(`${import.meta.env.BASE_URL}tinyasr/`, window.location.href).href;
const TINYASR_MODEL_BASE = resolvePocketBase(tinyAsrModelBase(), window.location.href);
const parseLlmBackend = (value: string | null | undefined): LlmBackendRequest => {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'wllama' || normalized === 'llama.cpp' || normalized === 'llamacpp') {
    return 'llamacpp';
  }
  return normalized === 'webgpu' || normalized === 'wasm' || normalized === 'gemini'
    ? normalized
    : 'auto';
};
const LLM_BACKEND: LlmBackendRequest = parseLlmBackend(
  params.get('llmBackend') ?? (import.meta.env.VITE_LLM_BACKEND as string | undefined),
);
const LLM_LLAMACPP = LLM_BACKEND === 'llamacpp';
const parseOptionalIntParam = (name: string, min = 0): number | undefined => {
  const raw = params.get(name);
  if (raw === null || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(min, Math.floor(parsed));
};
const LLAMA_GPU_LAYERS = parseOptionalIntParam('llamaGpuLayers', 0);
const LLAMA_BATCH = parseOptionalIntParam('llamaBatch', 1);
const LLAMA_UBATCH = parseOptionalIntParam('llamaUbatch', 1);
const LLAMA_CONTEXT = parseOptionalIntParam('llamaContext', 512);
const LLAMA_VERBOSE = params.get('llamaVerbose') === '1' || params.get('llamaVerbose') === 'true';
const LLAMA_WARMUP = params.get('llamaWarmup') !== '0' && params.get('llamaWarmup') !== 'false';
const LLM_MODEL_RAW = (params.get('llmModel') ?? (import.meta.env.VITE_LLM_MODEL as string | undefined) ?? '').trim();
const LLM_MODEL_OVERRIDE: LlmModelId | undefined = isLlmModelId(LLM_MODEL_RAW)
  ? LLM_MODEL_RAW
  : LLM_BACKEND === 'gemini'
    ? GEMINI_MODEL_ID
    : undefined;
const LLM_MODEL_HOST = (
  params.get('llmHost') ??
  (import.meta.env.VITE_LLM_MODEL_HOST as string | undefined) ??
  ''
).trim();
const LLM_ASSET_BASE = new URL(`${import.meta.env.BASE_URL}llm/`, window.location.href).href;
// Full-duplex barge-in is on by default; ?bargeIn=0 restores half-duplex mute.
const LIVE_BARGE_IN = params.get('bargeIn') !== '0' && params.get('bargeIn') !== 'false';
if (EMBEDDED) root.classList.add('is-embedded');
let avatarManifest: AvatarManifest = FALLBACK_MANIFEST;
let avatarId = FALLBACK_MANIFEST.default;
let avatar: AvatarManifestEntry = {
  ...FALLBACK_MANIFEST.avatars[0],
  url: resolvePublicUrl(FALLBACK_MANIFEST.avatars[0].url),
};
watermark.hidden = false;

class SharedAvatarLinkError extends Error {
  constructor() {
    super('This private avatar link is invalid or has been revoked.');
    this.name = 'SharedAvatarLinkError';
  }
}

function ensureSharePageMeta(): void {
  let robots = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
  if (!robots) {
    robots = document.createElement('meta');
    robots.name = 'robots';
    document.head.appendChild(robots);
  }
  robots.content = 'noindex,nofollow';
  let referrer = document.querySelector<HTMLMetaElement>('meta[name="referrer"]');
  if (!referrer) {
    referrer = document.createElement('meta');
    referrer.name = 'referrer';
    document.head.appendChild(referrer);
  }
  referrer.content = 'no-referrer';
}

function renderAvatarPicker(manifest: AvatarManifest, selectedId: string): void {
  if (EMBEDDED || manifestSource === 'share' || manifest.avatars.length <= 1) {
    avatarPicker.hidden = true;
    return;
  }
  avatarSelect.innerHTML = '';
  for (const entry of manifest.avatars) {
    const option = document.createElement('option');
    option.value = entry.id;
    option.textContent = entry.label || entry.id;
    avatarSelect.appendChild(option);
  }
  avatarSelect.value = selectedId;
  avatarSelect.onchange = () => {
    const next = new URL(window.location.href);
    next.searchParams.set('avatar', avatarSelect.value);
    next.searchParams.delete('share');
    window.location.assign(next.href);
  };
  avatarPicker.hidden = false;
}

const ENGAGEMENT_CONFIG: AvatarEngagementConfig | null =
  SUPABASE_URL && SUPABASE_ANON_KEY
    ? { supabaseUrl: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY }
    : null;
let likeCount = 0;
let likedByVisitor = false;
let likeBusy = false;
let engagementToken = 0;
let likeRevision = 0;

function canLikeCurrentAvatar(): boolean {
  return (
    !EMBEDDED &&
    manifestSource === 'supabase' &&
    Boolean(ENGAGEMENT_CONFIG) &&
    avatarManifest.avatars.some((entry) => entry.id === avatarId)
  );
}

function syncLikeUi(): void {
  const visible = canLikeCurrentAvatar();
  likeBtn.hidden = !visible;
  if (!visible) return;
  const label = avatar.label?.trim() || avatar.id;
  likeCountEl.textContent = String(likeCount);
  likeBtn.classList.toggle('is-liked', likedByVisitor);
  likeBtn.setAttribute('aria-pressed', String(likedByVisitor));
  likeBtn.disabled = likeBusy;
  likeBtn.setAttribute(
    'aria-label',
    likedByVisitor
      ? `Unlike ${label} (${likeCount} likes)`
      : `Like ${label} (${likeCount} likes)`,
  );
  likeBtn.title = likeButtonTitle(label);
}

function likeButtonTitle(label: string): string {
  return likedByVisitor ? `Liked · ${likeCount} likes — click to remove` : `Like ${label} · ${likeCount} likes`;
}

function initializeAvatarEngagement(): void {
  const requestToken = ++engagementToken;
  const revision = ++likeRevision;
  likeCount = normalizeCount(avatar.likes) ?? 0;
  likedByVisitor = false;
  likeBusy = false;
  syncLikeUi();
  if (!ENGAGEMENT_CONFIG || EMBEDDED) return;
  if (manifestSource !== 'supabase' && manifestSource !== 'share') return;
  const config = ENGAGEMENT_CONFIG;
  const visitorId = getVisitorId();
  const currentId = avatar.id;
  const shareToken = manifestSource === 'share' ? (params.get('share') ?? '').trim() : '';
  if (manifestSource === 'supabase') {
    void fetchLikedAvatarIds(config, visitorId)
      .then((ids) => {
        if (requestToken !== engagementToken || revision !== likeRevision || currentId !== avatarId) return;
        likedByVisitor = ids.has(currentId);
        syncLikeUi();
      })
      .catch((error) => {
        console.warn('[lab] Could not load avatar likes.', error);
      });
  }
  void recordAvatarView(config, currentId, visitorId, shareToken || null)
    .then((result) => {
      if (requestToken !== engagementToken || currentId !== avatarId) return;
      const entry = avatarManifest.avatars.find((item) => item.id === currentId);
      if (entry) {
        entry.visitors = result.visitorCount;
        entry.views = result.viewCount;
      }
    })
    .catch((error) => {
      console.warn('[lab] Could not record avatar view.', error);
    });
}

async function handleLikeClick(): Promise<void> {
  if (likeBusy || !ENGAGEMENT_CONFIG || !canLikeCurrentAvatar()) return;
  const config = ENGAGEMENT_CONFIG;
  const currentId = avatarId;
  const visitorId = getVisitorId();
  const previousLiked = likedByVisitor;
  const previousCount = likeCount;
  likeRevision += 1;
  likeBusy = true;
  likedByVisitor = !previousLiked;
  likeCount = Math.max(0, previousCount + (likedByVisitor ? 1 : -1));
  syncLikeUi();
  try {
    const result = await toggleAvatarLike(config, currentId, visitorId);
    if (currentId !== avatarId) return;
    likedByVisitor = result.liked;
    likeCount = result.likes;
    const entry = avatarManifest.avatars.find((item) => item.id === currentId);
    if (entry) entry.likes = result.likes;
  } catch (error) {
    if (currentId !== avatarId) return;
    likedByVisitor = previousLiked;
    likeCount = previousCount;
    console.warn('[lab] Could not save like.', error);
    setStatus('Could not save like — try again.', true);
  } finally {
    if (currentId === avatarId) {
      likeBusy = false;
      syncLikeUi();
    }
  }
}

async function resolveSharedAvatar(token: string): Promise<void> {
  const manifest = await loadSharedAvatarManifest(token);
  if (!manifest) throw new SharedAvatarLinkError();
  const entry = manifest.avatars[0];
  if (!entry.assetPath) throw new SharedAvatarLinkError();
  let signedZipUrl: string;
  try {
    signedZipUrl = await signAvatarAssetWithAnonKey(
      SUPABASE_URL,
      SUPABASE_ANON_KEY,
      PRIVATE_AVATAR_BUCKET,
      entry.assetPath,
    );
  } catch {
    throw new SharedAvatarLinkError();
  }
  let signedBackgroundUrl: string | undefined;
  if (entry.backgroundPath) {
    try {
      signedBackgroundUrl = await signAvatarAssetWithAnonKey(
        SUPABASE_URL,
        SUPABASE_ANON_KEY,
        PRIVATE_AVATAR_BUCKET,
        entry.backgroundPath,
      );
    } catch (error) {
      console.warn('[lab] Shared avatar background could not be signed.', error);
    }
  }
  avatarManifest = manifest;
  manifestSource = 'share';
  avatarId = entry.id;
  avatar = {
    ...entry,
    url: signedZipUrl,
    ...(signedBackgroundUrl
      ? { background: { ...(entry.background ?? { mode: 'image' }), url: signedBackgroundUrl } }
      : {}),
  };
  ensureSharePageMeta();
  avatarPicker.hidden = true;
  subtitle.textContent = avatar.subtitle;
  document.title = avatar.label ? `Gaussian Avatar Live — ${avatar.label}` : 'Gaussian Avatar Live — 3DGS';
}

async function resolveAvatar(): Promise<void> {
  const shareToken = (params.get('share') ?? '').trim();
  if (shareToken) {
    await resolveSharedAvatar(shareToken);
    return;
  }
  const manifest = await loadAvatarManifest();
  avatarManifest = manifest;
  const requestedId = params.get('avatar');
  const previewUrl = EMBEDDED ? params.get('previewUrl') : null;
  if (previewUrl) {
    // Admin Editor: preview the exact row URL (including unpublished
    // avatars) without requiring the avatar to be in the public manifest.
    const matched = requestedId
      ? manifest.avatars.find((item) => item.id === requestedId)
      : undefined;
    const id = requestedId || matched?.id || 'preview';
    const base = matched ?? {
      id,
      label: id,
      subtitle: 'Scene preview',
      url: previewUrl,
    };
    avatarId = id;
    avatar = { ...base, url: resolvePublicUrl(previewUrl) };
  } else {
    const entry =
      manifest.avatars.find((item) => item.id === requestedId) ??
      manifest.avatars.find((item) => item.id === manifest.default) ??
      manifest.avatars[0];
    avatarId = entry.id;
    avatar = { ...entry, url: resolvePublicUrl(entry.url) };
  }
  renderAvatarPicker(manifest, avatarId);
  subtitle.textContent = avatar.subtitle;
  document.title = avatar.label ? `Gaussian Avatar Live — ${avatar.label}` : 'Gaussian Avatar Live — 3DGS';
}

/* -------------------------------------------------------------------- state */

const zeroWeights = (): Record<string, number> => {
  const w: Record<string, number> = {};
  for (const name of ARKIT_NAMES) w[name] = 0;
  return w;
};

let renderer: GaussianSplatRenderer | null = null;
let viewer: ViewerLike | null = null;
let controls: OrbitControls | null = null;
let eyeRecolorTexture: DataTexture | null = null;
let shellNormalTexture: DataTexture | null = null;

const currentWeights = zeroWeights();
const emotionBlendWeights = zeroWeights();
let neckPose: Record<string, [number, number, number]> | null = null;

const idleMotion = true;
const MANUAL_EMOTION_AUTO_OFF_MS = 5000;
let manualEmotion: LlmEmotionTag | null = null;
let manualEmotionTimeout = 0;
let talking = false;
let talkLevel = 0;
let manualBlinkStart: number | null = null;
let manualBlinkFrames = 0;
let liveEmotion: LlmEmotionTag = 'neutral';
let liveEmotionHistory: LlmEmotionTag[] = [];
let liveTextEmotion: LlmEmotionTag | null = null;

// TTS state. `proceduralTalkActive` keeps silent procedural Talk working when
// an avatar has TTS off or local assets are unavailable.
type TtsMode = 'off' | 'loading' | 'playing';
let activeTtsEngine: TtsEngineId = 'off';
let activeTtsVoice = '';
let activeVoiceFx: VoiceFxId = 'none';
let activeVoiceFxParams: VoiceFxParams | null = null;
let clonedVoiceAsset: PocketVoiceAsset | null = null;
let ttsSource: 'query' | 'avatar' | 'env' | 'off' | 'override' = 'off';
const pocketWebGpuPlayer = new PocketWebGpuPlayer(POCKET_WEBGPU_BACKEND, 'webgpu');
const pocketCpuPlayer = new PocketWebGpuPlayer('auto', 'cpu');
let ttsMode: TtsMode = 'off';
let ttsProgressText = '';
let proceduralTalkActive = false;
let ttsFallbackNotice = '';
let ttsRequestToken = 0;

function activePocketPlayer(): PocketWebGpuPlayer {
  return activeTtsEngine === 'pocket-cpu' ? pocketCpuPlayer : pocketWebGpuPlayer;
}

function activePocketBackend(): PocketWebGpuBackendRequest {
  return activeTtsEngine === 'pocket-cpu' ? 'auto' : POCKET_WEBGPU_BACKEND;
}

function usesClonedPocket(): boolean {
  return isPocketEngine(activeTtsEngine) && Boolean(clonedVoiceAsset);
}

function activePocketVoice(): PocketWebGpuVoice {
  if (clonedVoiceAsset) {
    return { kind: 'safetensors', url: clonedVoiceAsset.url, label: clonedVoiceAsset.label };
  }
  if (activeTtsEngine === 'pocket' && activeTtsVoice === 'alba') return { kind: 'alba' };
  return { kind: 'builtin', name: activeTtsVoice || 'alba' };
}

function pocketBackendLabel(player: PocketWebGpuPlayer): string {
  const backend = player.getBackend();
  if (backend === 'cpu') return 'CPU';
  if (backend === 'webgpu') return 'WebGPU';
  return 'WASM';
}

interface TtsConfigOverride {
  tts: AvatarTtsConfig;
  pocketVoices: PocketVoiceAsset[];
}

function configureTtsForAvatar(override?: TtsConfigOverride): void {
  const avatarTts = override ? override.tts : avatar.tts;
  const pocketVoiceList = override ? override.pocketVoices : avatarManifest.pocketVoices;
  const configuredTalkText = override ? override.tts.text : (avatar.tts?.text ?? avatar.talkText);
  activeTalkText = normalizeTalkText(configuredTalkText) || DEFAULT_TALK_TEXT;
  const configuredVoiceFx =
    TTS_VOICE_FX_QUERY ??
    (override ? override.tts.voiceFx : (avatar.voiceFx ?? avatar.tts?.voiceFx)) ??
    'none';
  const configuredVoiceFxParams = override
    ? override.tts.voiceFxParams
    : avatar.voiceFxParams;
  activeVoiceFx = configuredVoiceFx;
  activeVoiceFxParams =
    activeVoiceFx === 'custom' ? normalizeVoiceFxParams(configuredVoiceFxParams) : null;
  pocketWebGpuPlayer.setVoiceFx(activeVoiceFx, activeVoiceFxParams ?? undefined);
  pocketCpuPlayer.setVoiceFx(activeVoiceFx, activeVoiceFxParams ?? undefined);
  let engine: TtsEngineId | null;
  let voice: string;
  let source: typeof ttsSource;
  if (override) {
    engine = override.tts.engine;
    voice = override.tts.voice;
    source = 'override';
  } else if (TTS_QUERY_ENGINE) {
    engine = TTS_QUERY_ENGINE;
    voice = TTS_VOICE_QUERY;
    source = 'query';
  } else if (avatarTts) {
    engine = avatarTts.engine;
    voice = TTS_VOICE_QUERY || avatarTts.voice;
    source = 'avatar';
  } else if (TTS_ENV_ENGINE) {
    engine = TTS_ENV_ENGINE;
    voice = TTS_VOICE_QUERY || TTS_ENV_VOICE;
    source = 'env';
  } else {
    engine = 'off';
    voice = '';
    source = 'off';
  }
  if (engine === 'off') {
    activeTtsEngine = 'off';
    activeTtsVoice = '';
    clonedVoiceAsset = null;
    ttsSource = source;
    return;
  }
  clonedVoiceAsset = null;
  if (isClonedVoice(engine, voice)) {
    const id = voice.slice(CLONED_VOICE_PREFIX.length);
    const asset = pocketVoiceList.find((item) => item.id === id);
    if (asset) {
      clonedVoiceAsset = asset;
      activeTtsVoice = voice;
    } else {
      console.warn(`[lab] PocketTTS cloned voice "${id}" was not found; using ${defaultVoiceFor(engine)}.`);
      activeTtsVoice = defaultVoiceFor(engine);
    }
  } else {
    activeTtsVoice = normalizeBuiltinVoice(engine, voice);
  }
  activeTtsEngine = engine;
  ttsSource = source;
}

let cameraOn = false;
let cameraStarting = false;
let cameraLoopHandle = 0;
let cameraStream: MediaStream | null = null;
let cameraStartToken = 0;
let faceEngine: AvatarFaceEngine | null = null;
let faceEnginePromise: Promise<AvatarFaceEngine> | null = null;
let faceEngineSwitch: Promise<void> | null = null;
let trackingModule: TrackingModule | null = null;
let cameraError: string | null = null;

let trackFaceEnabled = false;
let copyEmotionEnabled = false;
let trackingFace = false;
let trackingReady = false;
let lastFaceAt = 0;
let lastDetectAt = 0;
let lastDetectTimestamp = 0;
let cameraTrackingStartedAt = 0;
let detectErrorCount = 0;
let detectErrorMessage = '';
let gpuFallbackAttempted = false;

let faceSampleValid = false;
let calibrationCount = 0;
let calibrationStartAt = 0;
const faceCalibrationSum: FaceTarget = { x: 0.5, y: 0.5, scale: 0.3 };
const faceBaseline: FaceTarget = { x: 0.5, y: 0.5, scale: 0.3 };
const faceSmooth: FaceTarget = { x: 0.5, y: 0.5, scale: 0.3 };

let emotionReady = false;
let emotionCalibrationCount = 0;
let emotionCalibrationStartAt = 0;
const emotionSmoothWeights = zeroWeights();
const emotionBaselineWeights = zeroWeights();
const emotionCalibrationSum = zeroWeights();
const poseSmooth: HeadPose = { pitch: 0, yaw: 0, roll: 0 };
const poseBaseline: HeadPose = { pitch: 0, yaw: 0, roll: 0 };
const poseCalibrationSum: HeadPose = { pitch: 0, yaw: 0, roll: 0 };
let poseCalibrationCount = 0;
let copyHeadYaw = 0;
let copyHeadPitch = 0;
let copyHeadRoll = 0;
let followGazeYaw = 0;
let followGazePitch = 0;
let followHeadYaw = 0;
let followHeadPitch = 0;
let recenterNoticeUntil = 0;
let manualHeadYaw = 0;
let manualHeadPitch = 0;
let manualHeadYawTarget = 0;
let manualHeadPitchTarget = 0;
let avatarTransform: AvatarTransform = cloneAvatarTransform(AVATAR_TRANSFORM_DEFAULTS);

let animStart = performance.now();
let lastFrameAt = animStart;
let lastStatusAt = 0;
let statusDirty = true;

type BackgroundMode = 'studio' | 'gradient' | 'image';
let sttClient: TinyAsrLiveClient | null = null;
let sttVisible = false;
let sttState: TinyAsrState = {
  active: false,
  loading: false,
  ready: false,
  status: '',
  progress: 0,
  transcript: '',
  interim: '',
  error: '',
  language: '',
  languageP: 0,
  detectingLanguage: false,
  paused: false,
  micLevel: 0,
  speechActive: false,
};

type LivePhase = 'idle' | 'listening' | 'thinking' | 'speaking';

interface LiveSpeechPiece {
  text: string;
  emotion: LlmEmotionTag;
}

interface LiveVoice {
  push(piece: LiveSpeechPiece): void;
  finish(): Promise<void>;
  cancel(): void;
}

const GEMINI_API_KEY_STORAGE = 'avatar-studio.gemini-api-key';
function readStoredGeminiApiKey(): string {
  try {
    return (window.localStorage.getItem(GEMINI_API_KEY_STORAGE) ?? '').trim();
  } catch {
    return '';
  }
}
function storeGeminiApiKey(key: string): void {
  try {
    if (key) window.localStorage.setItem(GEMINI_API_KEY_STORAGE, key);
    else window.localStorage.removeItem(GEMINI_API_KEY_STORAGE);
  } catch {
    // Storage can be unavailable in private mode; keep the in-memory key.
  }
}
let geminiApiKey = readStoredGeminiApiKey();
let llmClient: LocalLlmClient | null = null;
let llmState: LlmState = createEmptyLlmState(LLM_MODEL_OVERRIDE ?? DEFAULT_LLM_MODEL_ID);
if (isGeminiModelId(llmState.modelId)) {
  llmState = {
    ...llmState,
    status: 'Gemini free tier (BYOK) — add your own API key to start.',
  };
} else if (LLM_LLAMACPP) {
  llmState = {
    ...llmState,
    status: 'Downloads a GGUF model from Hugging Face and runs on llama.cpp WebGPU.',
  };
}
let liveEnabled = false;
let livePhase: LivePhase = 'idle';
let liveTurn = 0;
let liveLlmLoadPromise: Promise<boolean> | null = null;
let liveLlmLoadModel: LlmModelId | null = null;
let liveTtsLoadPromise: Promise<boolean> | null = null;
let liveTtsStream: TtsStreamHandle | null = null;
let liveLastUtterance = '';
let liveLastReply = '';

let backgroundMode: BackgroundMode = 'studio';
let backgroundTab: BackgroundMode = 'studio';
let gradientFrom = '#0b1220';
let gradientTo = '#1d4ed8';
let uploadedImage: HTMLImageElement | null = null;
let backgroundImageUrl = '';
let presetGhostEdges: GhostEdgeSettings | null = null;
let avatarGhost: AvatarGhostSettings = { ...AVATAR_GHOST_DEFAULTS };
let appearanceRequestToken = 0;
let backgroundTexture: CanvasTexture | null = null;
let backgroundRenderToken = 0;
let backgroundRaf = 0;

const HEAD_CENTER = new Vector3(0, 1.67, 0);
const LIGHT_DEFAULTS = { color: '#fff4e6', intensity: 0.28, brightness: 1.0, x: 32, y: 22, z: 68 };
let lightColor = LIGHT_DEFAULTS.color;
let lightIntensity = LIGHT_DEFAULTS.intensity;
let lightBrightness = LIGHT_DEFAULTS.brightness;
let lightX = LIGHT_DEFAULTS.x;
let lightY = LIGHT_DEFAULTS.y;
let lightZ = LIGHT_DEFAULTS.z;

/* ------------------------------------------------------------------ helpers */

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));
function setError(message: string): void {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function clearError(): void {
  errorBox.hidden = true;
  errorBox.textContent = '';
}

function setStatus(text: string, immediate = false): void {
  if (!immediate && !statusDirty && statusEl.textContent === text) return;
  if (statusEl.textContent !== text) statusEl.textContent = text;
  statusDirty = false;
  lastStatusAt = performance.now();
}

function updateToggle(button: HTMLButtonElement, on: boolean): void {
  button.classList.toggle('is-on', on);
  button.setAttribute('aria-pressed', on ? 'true' : 'false');
}

function resetFaceCalibration(): void {
  calibrationCount = 0;
  calibrationStartAt = 0;
  trackingReady = false;
  trackingFace = false;
  faceSampleValid = false;
  faceCalibrationSum.x = 0.5;
  faceCalibrationSum.y = 0.5;
  faceCalibrationSum.scale = 0.3;
  faceBaseline.x = 0.5;
  faceBaseline.y = 0.5;
  faceBaseline.scale = 0.3;
  faceSmooth.x = 0.5;
  faceSmooth.y = 0.5;
  faceSmooth.scale = 0.3;
}

function resetEmotionCalibration(): void {
  emotionReady = false;
  emotionCalibrationCount = 0;
  emotionCalibrationStartAt = 0;
  for (const name of ARKIT_NAMES) {
    emotionSmoothWeights[name] = 0;
    emotionBaselineWeights[name] = 0;
    emotionCalibrationSum[name] = 0;
  }
  poseSmooth.pitch = 0;
  poseSmooth.yaw = 0;
  poseSmooth.roll = 0;
  poseBaseline.pitch = 0;
  poseBaseline.yaw = 0;
  poseBaseline.roll = 0;
  poseCalibrationSum.pitch = 0;
  poseCalibrationSum.yaw = 0;
  poseCalibrationSum.roll = 0;
  poseCalibrationCount = 0;
  copyHeadYaw = 0;
  copyHeadPitch = 0;
  copyHeadRoll = 0;
}

function resetCalibration(): void {
  resetFaceCalibration();
  resetEmotionCalibration();
}

function adjustTrackedEmotionWeight(name: string): number {
  const raw = emotionSmoothWeights[name] - emotionBaselineWeights[name];
  const value = raw * TRACK_GAIN;
  if (value <= WEIGHT_DEADZONE) return 0;
  return Math.min(1, (value - WEIGHT_DEADZONE) / (1 - WEIGHT_DEADZONE));
}

function updateCameraButtons(): void {
  updateToggle(trackFaceBtn, trackFaceEnabled);
  updateToggle(copyEmotionBtn, copyEmotionEnabled);
  recenterBtn.disabled = !(cameraOn && trackFaceEnabled && trackingReady);
}

function resetFollow(): void {
  followGazeYaw = 0;
  followGazePitch = 0;
  followHeadYaw = 0;
  followHeadPitch = 0;
  copyHeadYaw = 0;
  copyHeadPitch = 0;
  copyHeadRoll = 0;
  recenterNoticeUntil = 0;
}

function followAxis(offset: number, deadzone: number, full: number): number {
  const magnitude = Math.abs(offset) - deadzone;
  if (magnitude <= 0) return 0;
  const value = Math.min(1, magnitude / Math.max(0.001, full - deadzone));
  return Math.sign(offset) * value;
}

function recenterTracking(): void {
  if (!cameraOn) return;
  if (trackingReady && trackingFace && faceSampleValid) {
    faceBaseline.x = faceSmooth.x;
    faceBaseline.y = faceSmooth.y;
    faceBaseline.scale = faceSmooth.scale;
    followGazeYaw = 0;
    followGazePitch = 0;
    followHeadYaw = 0;
    followHeadPitch = 0;
    recenterNoticeUntil = performance.now() + 1600;
  } else {
    resetCalibration();
  }
  statusDirty = true;
}

function idleBlinkAt(t: number): number {
  const period = 4.7;
  const phase = ((t + 0.8) % period + period) % period;
  const pulse = (start: number, duration: number): number => {
    const x = (phase - start) / duration;
    if (x <= 0 || x >= 1) return 0;
    return Math.pow(Math.sin(Math.PI * x), 0.65);
  };
  let value = pulse(2.55, 0.2);
  const cycle = Math.floor((t + 0.8) / period);
  if (cycle % 3 === 0) value = Math.max(value, pulse(2.86, 0.16) * 0.8);
  return value;
}

function applyProceduralTalk(t: number, out: Record<string, number>, level: number): void {
  const rate = 6.1;
  const pos = t * rate;
  const index = Math.floor(pos);
  const frac = pos - index;
  const env = Math.pow(Math.sin(Math.PI * clamp(frac * 1.12, 0, 1)), 0.75);
  const viseme = VISEMES[(index * 5 + 2) % VISEMES.length];
  out.jawOpen = Math.max(out.jawOpen, viseme.jawOpen * env * level + 0.035 * level * (0.5 + 0.5 * Math.sin(t * 15.3)));
  for (const key of Object.keys(viseme) as Array<keyof Viseme>) {
    if (key === 'jawOpen') continue;
    const value = viseme[key];
    if (value !== undefined) out[key] = Math.max(out[key], value * env * level);
  }
  out.mouthPucker = Math.max(out.mouthPucker, (0.07 + 0.05 * Math.sin(t * 8.7)) * level * env);
}

function applyTtsMouthShape(mouth: TtsMouthShape, out: Record<string, number>): void {
  out.jawOpen = Math.max(out.jawOpen, mouth.jawOpen);
  out.mouthClose = Math.max(out.mouthClose, mouth.mouthClose);
  out.mouthFunnel = Math.max(out.mouthFunnel, mouth.mouthFunnel);
  out.mouthPucker = Math.max(out.mouthPucker, mouth.mouthPucker);
  out.mouthStretchLeft = Math.max(out.mouthStretchLeft, mouth.mouthStretchLeft);
  out.mouthStretchRight = Math.max(out.mouthStretchRight, mouth.mouthStretchRight);
  out.mouthUpperUpLeft = Math.max(out.mouthUpperUpLeft, mouth.mouthUpperUpLeft);
  out.mouthUpperUpRight = Math.max(out.mouthUpperUpRight, mouth.mouthUpperUpRight);
  out.mouthLowerDownLeft = Math.max(out.mouthLowerDownLeft, mouth.mouthLowerDownLeft);
  out.mouthLowerDownRight = Math.max(out.mouthLowerDownRight, mouth.mouthLowerDownRight);
  out.mouthPressLeft = Math.max(out.mouthPressLeft, mouth.mouthPressLeft);
  out.mouthPressRight = Math.max(out.mouthPressRight, mouth.mouthPressRight);
}

function activeVoiceLabel(): string {
  if (clonedVoiceAsset) return clonedVoiceAsset.label;
  return activeTtsVoice;
}

function talkStatusSuffix(): string {
  if (!talking) return '';
  const verb = liveEnabled && livePhase === 'speaking' ? 'speaking reply' : 'speaking voice';
  if (ttsMode === 'loading') {
    if (ttsProgressText) return ttsProgressText;
    if (usesClonedPocket() && clonedVoiceAsset) return `loading PocketTTS clone ${clonedVoiceAsset.label}…`;
    return 'preparing voice…';
  }
  if (ttsMode === 'playing') {
    const voiceLabel = usesClonedPocket() && clonedVoiceAsset
      ? `PocketTTS clone ${clonedVoiceAsset.label}`
      : `PocketTTS ${activeVoiceLabel()}`;
    return `${verb} · ${voiceLabel} · ${pocketBackendLabel(activePocketPlayer())}`;
  }
  if (ttsFallbackNotice) return `talking (${ttsFallbackNotice})`;
  return liveEnabled && livePhase === 'speaking' ? 'speaking reply' : 'talking';
}

function updatePocketTtsProgress(progress: PocketWebGpuProgress): void {
  if (!talking || ttsMode !== 'loading') return;
  const label = activeTtsEngine === 'pocket-cpu' ? 'CPU' : 'WebGPU';
  if (progress.phase === 'download') {
    const loaded = progress.loaded ?? 0;
    const total = progress.total ?? 0;
    const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
    const loadedMb = (loaded / 1_000_000).toFixed(0);
    const totalMb = (total / 1_000_000).toFixed(0);
    ttsProgressText = `loading PocketTTS ${label} ${percent}% (${loadedMb}/${totalMb} MB)`;
  } else if (progress.phase === 'loading') {
    ttsProgressText = progress.text ?? `starting PocketTTS ${label}…`;
  } else {
    ttsProgressText = progress.text ?? 'rendering speech…';
  }
  statusDirty = true;
  if (liveEnabled) renderSttUi();
}

async function startMagicSpeech(text: string = activeTalkText): Promise<void> {
  const token = ++ttsRequestToken;
  ttsMode = 'loading';
  ttsFallbackNotice = '';
  ttsProgressText = '';
  statusDirty = true;
  try {
    if (activeTtsEngine === 'off') return;
    await activePocketPlayer().speak(text, {
      backend: activePocketBackend(),
      seed: TTS_SEED,
      voice: activePocketVoice(),
      onProgress: updatePocketTtsProgress,
    });
  } catch (error) {
    if (token !== ttsRequestToken || !talking) return;
    console.warn('[lab] Local TTS unavailable; using silent procedural talk.', error);
    ttsMode = 'off';
    ttsProgressText = '';
    proceduralTalkActive = true;
    ttsFallbackNotice = usesClonedPocket() ? 'PocketTTS cloned voice failed' : 'PocketTTS voice failed';
    statusDirty = true;
  }
}

function stopTtsSpeech(): void {
  ttsRequestToken += 1;
  liveTtsStream?.cancel();
  liveTtsStream = null;
  pocketWebGpuPlayer.stop();
  pocketCpuPlayer.stop();
  liveTextEmotion = null;
  ttsMode = 'off';
  ttsProgressText = '';
  ttsFallbackNotice = '';
  proceduralTalkActive = false;
}

function finishTtsSpeech(): void {
  if (!talking || ttsMode !== 'playing') return;
  ttsRequestToken += 1;
  ttsMode = 'off';
  ttsProgressText = '';
  ttsFallbackNotice = '';
  proceduralTalkActive = false;
  talking = false;
  updateToggle(talkBtn, false);
  statusDirty = true;
}

/* ------------------------------------------------------------- face engine */

function faceDelegatePreference(): FaceDelegatePreference {
  return MEDIAPIPE_DELEGATE;
}

function resetDetectionState(): void {
  lastDetectTimestamp = 0;
  cameraTrackingStartedAt = 0;
  detectErrorCount = 0;
  detectErrorMessage = '';
  gpuFallbackAttempted = false;
}

async function ensureFaceEngine(): Promise<AvatarFaceEngine> {
  if (faceEngine) return faceEngine;
  if (!faceEnginePromise) {
    // Load MediaPipe + its WASM/model only when the camera is first started.
    faceEnginePromise = import('./lib/avatarTracking')
      .then(async (module) => {
        trackingModule = module;
        const engine = await module.createAvatarFaceEngine({ preferred: faceDelegatePreference() });
        faceEngine = engine;
        return engine;
      })
      .catch((error: unknown) => {
        faceEnginePromise = null;
        throw error;
      });
  }
  return faceEnginePromise;
}

async function switchFaceEngine(delegate: 'CPU' | 'GPU', reason: string): Promise<void> {
  if (faceEngineSwitch) return faceEngineSwitch;
  if (faceEngine?.delegate === delegate) return;
  faceEngineSwitch = (async () => {
    console.warn(`[lab] Rebuilding face tracker with ${delegate} delegate (${reason}).`);
    const module = trackingModule ?? (await import('./lib/avatarTracking'));
    trackingModule = module;
    const next = await module.createAvatarFaceEngine({ only: delegate });
    if (!cameraOn && !cameraStarting) {
      next.landmarker.close();
      return;
    }
    const old = faceEngine;
    faceEngine = next;
    faceEnginePromise = Promise.resolve(next);
    try {
      old?.landmarker.close();
    } catch {
      // Ignore close errors from a failed delegate.
    }
    lastDetectTimestamp = 0;
    cameraTrackingStartedAt = performance.now();
    detectErrorCount = 0;
    detectErrorMessage = '';
    resetCalibration();
    resetFollow();
    statusDirty = true;
  })()
    .catch((error: unknown) => {
      console.warn(`[lab] Face tracker ${delegate} rebuild failed.`, error);
      detectErrorMessage = error instanceof Error ? error.message : String(error);
      statusDirty = true;
    })
    .finally(() => {
      faceEngineSwitch = null;
    });
  return faceEngineSwitch;
}

function tryCpuFaceFallback(reason: string): void {
  if (gpuFallbackAttempted || faceEngine?.delegate !== 'GPU') return;
  gpuFallbackAttempted = true;
  void switchFaceEngine('CPU', reason);
}

function stopCameraLoop(): void {
  if (cameraLoopHandle) {
    cancelAnimationFrame(cameraLoopHandle);
    cameraLoopHandle = 0;
  }
}

function stopCamera(): void {
  cameraStartToken += 1;
  cameraOn = false;
  cameraStarting = false;
  cameraError = null;
  trackFaceEnabled = false;
  copyEmotionEnabled = false;
  stopCameraLoop();
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = null;
  }
  video.pause();
  video.srcObject = null;
  preview.hidden = true;
  preview.classList.remove('is-tracking');
  resetCalibration();
  resetFollow();
  resetDetectionState();
  updateCameraButtons();
  statusDirty = true;
}

function syncCameraRequest(): void {
  updateCameraButtons();
  statusDirty = true;
  if (trackFaceEnabled || copyEmotionEnabled) {
    if (!cameraOn && !cameraStarting) void startCameraStream();
  } else if (cameraOn || cameraStarting) {
    stopCamera();
  }
}

function describeCameraError(error: unknown): string {
  if (error instanceof DOMException || error instanceof Error) {
    switch (error.name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
        return 'Camera permission was denied. Allow camera access in the address bar and try again.';
      case 'NotFoundError':
      case 'DevicesNotFoundError':
        return 'No camera was found on this device.';
      case 'NotReadableError':
      case 'TrackStartError':
        return 'The camera is busy or unavailable. Close other apps using it and try again.';
      case 'SecurityError':
        return 'Camera access is blocked here. Use localhost or HTTPS.';
      default:
        return error.message || 'Could not start the camera.';
    }
  }
  return 'Could not start the camera.';
}

function startCameraLoop(): void {
  cameraTrackingStartedAt = performance.now();
  const step = (now: number): void => {
    if (!cameraOn) return;
    cameraLoopHandle = requestAnimationFrame(step);
    const engine = faceEngine;
    const tracker = trackingModule;
    if (!engine || !tracker) return;
    if (video.readyState < 2 || video.videoWidth === 0) {
      if (video.paused) void video.play().catch(() => {});
      return;
    }
    if (now - lastDetectAt < 30) return;
    lastDetectAt = now;
    const timestamp = Math.max(now, lastDetectTimestamp + 1);
    lastDetectTimestamp = timestamp;

    let frame = null;
    try {
      frame = tracker.detectAvatarFace(engine.landmarker, video, timestamp);
    } catch (error) {
      detectErrorCount += 1;
      detectErrorMessage = error instanceof Error ? error.message : String(error);
      if (detectErrorCount <= 3 || detectErrorCount % 60 === 0) {
        console.warn('[lab] Face detection failed on a frame.', error);
      }
      if (engine.delegate === 'GPU' && (detectErrorCount >= 2 || now - cameraTrackingStartedAt > 4000)) {
        tryCpuFaceFallback(`GPU detection error: ${detectErrorMessage}`);
      }
      statusDirty = true;
      return;
    }
    if (detectErrorCount > 0 || detectErrorMessage) {
      detectErrorCount = 0;
      detectErrorMessage = '';
      statusDirty = true;
    }

    if (!frame) {
      // If the GPU delegate silently yields no results after initializing,
      // fall back to CPU after a few seconds of a ready camera stream.
      if (engine.delegate === 'GPU' && !gpuFallbackAttempted && now - cameraTrackingStartedAt > 6000) {
        tryCpuFaceFallback('GPU delegate produced no detections');
      }
      if (trackingFace && now - lastFaceAt > 350) {
        trackingFace = false;
        faceSampleValid = false;
        if (!trackingReady) resetFaceCalibration();
        if (!emotionReady) resetEmotionCalibration();
        statusDirty = true;
      }
      return;
    }

    trackingFace = true;
    lastFaceAt = now;
    const target = frame.target;
    const blendshapes = frame.blendshapes ?? {};

    if (!trackingReady) {
      if (calibrationCount === 0) {
        calibrationStartAt = now;
        faceCalibrationSum.x = 0;
        faceCalibrationSum.y = 0;
        faceCalibrationSum.scale = 0;
      }
      calibrationCount += 1;
      faceCalibrationSum.x += target.x;
      faceCalibrationSum.y += target.y;
      faceCalibrationSum.scale += target.scale;
      faceSmooth.x = target.x;
      faceSmooth.y = target.y;
      faceSmooth.scale = target.scale;
      faceSampleValid = true;
      const elapsed = now - calibrationStartAt;
      if (calibrationCount >= CALIBRATION_MIN_FRAMES && (elapsed >= CALIBRATION_MS || calibrationCount >= CALIBRATION_MAX_FRAMES)) {
        faceBaseline.x = faceCalibrationSum.x / calibrationCount;
        faceBaseline.y = faceCalibrationSum.y / calibrationCount;
        faceBaseline.scale = faceCalibrationSum.scale / calibrationCount;
        trackingReady = true;
        statusDirty = true;
      }
    } else if (!faceSampleValid) {
      faceSmooth.x = target.x;
      faceSmooth.y = target.y;
      faceSmooth.scale = target.scale;
      faceSampleValid = true;
    } else {
      faceSmooth.x += (target.x - faceSmooth.x) * FACE_TARGET_SMOOTHING;
      faceSmooth.y += (target.y - faceSmooth.y) * FACE_TARGET_SMOOTHING;
      faceSmooth.scale += (target.scale - faceSmooth.scale) * FACE_TARGET_SMOOTHING;
    }

    // Copy face emotion keeps its own neutral baseline so toggling it on later
    // calibrates against the user's current relaxed expression.
    if (copyEmotionEnabled) {
      if (!emotionReady) {
        if (emotionCalibrationCount === 0) {
          emotionCalibrationStartAt = now;
          for (const name of ARKIT_NAMES) emotionCalibrationSum[name] = 0;
          poseCalibrationSum.pitch = 0;
          poseCalibrationSum.yaw = 0;
          poseCalibrationSum.roll = 0;
          poseCalibrationCount = 0;
        }
        emotionCalibrationCount += 1;
        for (const name of ARKIT_NAMES) {
          const value = clamp(blendshapes[name] ?? 0, 0, 1);
          emotionCalibrationSum[name] += value;
          emotionSmoothWeights[name] = value;
        }
        if (frame.pose) {
          poseCalibrationSum.pitch += frame.pose.pitch;
          poseCalibrationSum.yaw += frame.pose.yaw;
          poseCalibrationSum.roll += frame.pose.roll;
          poseCalibrationCount += 1;
          poseSmooth.pitch = frame.pose.pitch;
          poseSmooth.yaw = frame.pose.yaw;
          poseSmooth.roll = frame.pose.roll;
        }
        const elapsed = now - emotionCalibrationStartAt;
        if (emotionCalibrationCount >= CALIBRATION_MIN_FRAMES && (elapsed >= CALIBRATION_MS || emotionCalibrationCount >= CALIBRATION_MAX_FRAMES)) {
          for (const name of ARKIT_NAMES) {
            emotionBaselineWeights[name] = emotionCalibrationSum[name] / emotionCalibrationCount;
          }
          if (poseCalibrationCount > 0) {
            poseBaseline.pitch = poseCalibrationSum.pitch / poseCalibrationCount;
            poseBaseline.yaw = poseCalibrationSum.yaw / poseCalibrationCount;
            poseBaseline.roll = poseCalibrationSum.roll / poseCalibrationCount;
          }
          emotionReady = true;
          statusDirty = true;
        }
      } else {
        for (const name of ARKIT_NAMES) {
          const value = clamp(blendshapes[name] ?? 0, 0, 1);
          emotionSmoothWeights[name] += (value - emotionSmoothWeights[name]) * EMOTION_SMOOTHING;
        }
        if (frame.pose) {
          poseSmooth.pitch += (frame.pose.pitch - poseSmooth.pitch) * COPY_POSE_SMOOTHING;
          poseSmooth.yaw += (frame.pose.yaw - poseSmooth.yaw) * COPY_POSE_SMOOTHING;
          poseSmooth.roll += (frame.pose.roll - poseSmooth.roll) * COPY_POSE_SMOOTHING;
        }
      }
    }
  };
  cameraLoopHandle = requestAnimationFrame(step);
}

async function requestCameraStream(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Camera access is not available in this browser.');
  }
  const attempts: MediaStreamConstraints[] = [
    {
      audio: false,
      video: {
        facingMode: { ideal: 'user' },
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 30 },
      },
    },
    { audio: false, video: { facingMode: { ideal: 'user' } } },
    { audio: false, video: true },
  ];
  let lastError: unknown;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
      lastError = error;
      const name = error instanceof DOMException ? error.name : '';
      // Only retry when the requested camera profile is unsupported; permission
      // or busy-camera errors should be shown to the user immediately.
      if (name !== 'OverconstrainedError' && name !== 'NotFoundError' && name !== 'TypeError') {
        throw error;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Could not start the camera.');
}

function attachCameraVideo(stream: MediaStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('playing', onReady);
    };
    const onReady = (): void => {
      if (settled) return;
      if (video.readyState < 2) return;
      settled = true;
      cleanup();
      resolve();
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('The camera video did not start.'));
    }, 8000);
    video.muted = true;
    video.defaultMuted = true;
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('autoplay', '');
    video.setAttribute('muted', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('playing', onReady);
    // Android Chrome can leave an initially hidden <video> undecoded: expose
    // the preview before assigning/playing the stream, then wait for frames.
    preview.hidden = false;
    video.srcObject = stream;
    const playResult = video.play();
    if (playResult && typeof playResult.catch === 'function') {
      playResult.catch((error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
    }
    if (video.readyState >= 2) onReady();
  });
}

async function startCameraStream(): Promise<void> {
  if (cameraStarting || cameraOn) return;
  if (!trackFaceEnabled && !copyEmotionEnabled) return;
  const token = ++cameraStartToken;
  clearError();
  cameraStarting = true;
  cameraError = null;
  resetCalibration();
  resetFollow();
  updateCameraButtons();
  statusDirty = true;

  let acquiredStream: MediaStream | null = null;
  try {
    const [streamResult, engineResult] = await Promise.allSettled([
      requestCameraStream(),
      ensureFaceEngine(),
    ]);
    if (streamResult.status === 'rejected') throw streamResult.reason;
    const stream = streamResult.value;
    acquiredStream = stream;
    if (token !== cameraStartToken || (!trackFaceEnabled && !copyEmotionEnabled)) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    if (engineResult.status === 'rejected') throw engineResult.reason;
    const engine = engineResult.value;

    await attachCameraVideo(stream);
    if (token !== cameraStartToken || (!trackFaceEnabled && !copyEmotionEnabled)) {
      for (const track of stream.getTracks()) track.stop();
      video.pause();
      video.srcObject = null;
      return;
    }
    cameraStream = stream;
    acquiredStream = null;
    faceEngine = engine;
    preview.hidden = false;
    cameraOn = true;
    cameraStarting = false;
    lastDetectAt = 0;
    lastFaceAt = performance.now();
    resetDetectionState();
    if (video.paused) await video.play().catch(() => {});
    updateCameraButtons();
    statusDirty = true;
    startCameraLoop();
  } catch (error) {
    if (acquiredStream) {
      for (const track of acquiredStream.getTracks()) track.stop();
      if (cameraStream === acquiredStream) cameraStream = null;
      acquiredStream = null;
    }
    if (token !== cameraStartToken) return;
    cameraStarting = false;
    cameraOn = false;
    if (cameraStream) {
      for (const track of cameraStream.getTracks()) track.stop();
      cameraStream = null;
    }
    video.pause();
    video.srcObject = null;
    cameraError = describeCameraError(error);
    trackFaceEnabled = false;
    copyEmotionEnabled = false;
    updateCameraButtons();
    preview.hidden = true;
    preview.classList.remove('is-tracking');
    statusDirty = true;
    console.warn('[lab] Camera tracking could not start.', error);
  }
}

/* -------------------------------------------------------------- frame loop */

function updateAnimation(now: number): void {
  const rawDt = Math.max(0.001, (now - lastFrameAt) / 1000);
  const dt = Math.min(0.1, rawDt);
  const emotionDt = Math.min(0.5, rawDt);
  lastFrameAt = now;
  const t = (now - animStart) / 1000;

  talkLevel += ((talking ? 1 : 0) - talkLevel) * (1 - Math.exp(-dt * 8));

  const target = zeroWeights();

  // 0) Copy facial expressions from the camera, calibrated against the user's
  // neutral face. Applied before manual overlays so buttons can still push
  // through (max), and only when the Copy face emotion toggle is active.
  if (cameraOn && copyEmotionEnabled && trackingFace && emotionReady) {
    for (const name of ARKIT_NAMES) target[name] = adjustTrackedEmotionWeight(name);
  }

  // 0b) Spoken-reply emotion, sampled from the TTS playback timeline so each
  // cue starts with its sentence's audio rather than when the text arrives.
  let activeEmotion: LlmEmotionTag = 'neutral';
  if (liveEnabled && livePhase === 'speaking') {
    if (activeTtsEngine === 'off' || proceduralTalkActive) {
      activeEmotion = liveTextEmotion ?? 'neutral';
    } else {
      activeEmotion = activePocketPlayer().sampleEmotion() ?? 'neutral';
    }
  }
  if (activeEmotion !== liveEmotion) {
    liveEmotion = activeEmotion;
    if (liveEnabled && livePhase === 'speaking') liveEmotionHistory.push(activeEmotion);
  }
  const emotionGoal = zeroWeights();
  if (liveEmotion !== 'neutral' && liveEnabled && livePhase === 'speaking') {
    for (const [name, value] of Object.entries(emotionArkitWeights(liveEmotion))) {
      emotionGoal[name] = Math.max(emotionGoal[name] ?? 0, value);
    }
  }
  if (manualEmotion) {
    for (const [name, value] of Object.entries(emotionArkitWeights(manualEmotion))) {
      emotionGoal[name] = Math.max(emotionGoal[name] ?? 0, value);
    }
  }
  // Crossfade preset weights separately from the fast expression blend so
  // switching emotions eases out and in instead of snapping between poses.
  for (const name of ARKIT_NAMES) {
    const goal = emotionGoal[name] ?? 0;
    const current = emotionBlendWeights[name];
    const rate = goal > current ? EMOTION_ATTACK_RATE : EMOTION_RELEASE_RATE;
    const next = current + (goal - current) * (1 - Math.exp(-emotionDt * rate));
    emotionBlendWeights[name] = goal === 0 && next < 0.0005 ? 0 : next;
    if (emotionBlendWeights[name] > 0) {
      target[name] = Math.max(target[name] ?? 0, emotionBlendWeights[name]);
    }
  }

  // 1) Idle / manual blink.
  let blink = 0;
  if (idleMotion) blink = idleBlinkAt(t);
  if (manualBlinkStart !== null) {
    manualBlinkFrames += 1;
    const x = (now - manualBlinkStart) / 1000 / 0.36;
    if (x >= 1 && manualBlinkFrames >= 3) {
      manualBlinkStart = null;
    } else if (x > 0) {
      // Short ramp, brief hold, short release. If the device is running at a
      // very low frame rate, hold for at least 3 rendered frames so the blink
      // is never skipped between frames.
      const env = x >= 1 ? 1 : Math.min(1, x / 0.2, (1 - x) / 0.2);
      blink = Math.max(blink, Math.max(0, env));
    }
  }
  if (blink > 0.001) {
    target.eyeBlinkLeft = Math.max(target.eyeBlinkLeft, blink);
    target.eyeBlinkRight = Math.max(target.eyeBlinkRight, blink);
    target.eyeSquintLeft = Math.max(target.eyeSquintLeft, blink * 0.18);
    target.eyeSquintRight = Math.max(target.eyeSquintRight, blink * 0.18);
  }

  // 2) Procedural talking overlay, or a phoneme/audio-driven mouth shape while
  // a local TTS clip is actually speaking.
  if (proceduralTalkActive && talkLevel > 0.001) applyProceduralTalk(t, target, talkLevel);
  if (ttsMode === 'playing') {
    applyTtsMouthShape(activePocketPlayer().sampleMouth(), target);
  }

  // Smooth every channel so button toggles never pop.
  const blend = 1 - Math.exp(-dt * 18);
  for (const name of ARKIT_NAMES) {
    currentWeights[name] = clamp(currentWeights[name] + (target[name] - currentWeights[name]) * blend, 0, 1);
  }

  // 4) Follow the user's face position with eyes + a slight head turn.
  const followActive = trackFaceEnabled && cameraOn && trackingFace && trackingReady && faceSampleValid;
  const followBlend = 1 - Math.exp(-dt * (followActive ? FOLLOW_SMOOTHING : 4));
  let targetGazeYaw = 0;
  let targetGazePitch = 0;
  let targetHeadYaw = 0;
  let targetHeadPitch = 0;
  if (followActive) {
    const dx = followAxis(faceSmooth.x - faceBaseline.x, FACE_FOLLOW_DEADZONE, FACE_FOLLOW_FULL_X);
    const dy = followAxis(faceSmooth.y - faceBaseline.y, FACE_FOLLOW_DEADZONE, FACE_FOLLOW_FULL_Y);
    targetGazeYaw = dx * GAZE_MAX_YAW_DEG;
    targetGazePitch = -dy * GAZE_MAX_PITCH_DEG;
    // Rig convention: +yaw turns the head toward the viewer's right, +pitch
    // tilts it down. Face target dy is positive when the user sits lower.
    targetHeadYaw = dx * HEAD_FOLLOW_YAW;
    targetHeadPitch = dy * HEAD_FOLLOW_PITCH;
  }
  followGazeYaw += (targetGazeYaw - followGazeYaw) * followBlend;
  followGazePitch += (targetGazePitch - followGazePitch) * followBlend;
  followHeadYaw += (targetHeadYaw - followHeadYaw) * followBlend;
  followHeadPitch += (targetHeadPitch - followHeadPitch) * followBlend;

  // 4b) Copy face emotion also mirrors the user's head turns/tilts (and the
  // eyeLook* channels copied above now drive the gaze because the renderer
  // look-at is bypassed while copy-emotion is active).
  const copyPoseActive = cameraOn && copyEmotionEnabled && trackingFace && emotionReady;
  const copyPoseBlend = 1 - Math.exp(-dt * (copyPoseActive ? COPY_HEAD_SMOOTHING : 4));
  let targetCopyYaw = 0;
  let targetCopyPitch = 0;
  let targetCopyRoll = 0;
  if (copyPoseActive) {
    const dYaw = poseSmooth.yaw - poseBaseline.yaw;
    const dPitch = poseSmooth.pitch - poseBaseline.pitch;
    const dRoll = poseSmooth.roll - poseBaseline.roll;
    // Camera preview is mirrored, so mirror yaw and roll. Positive pitch on
    // the rig tilts the head down; MediaPipe pitch shares that convention.
    targetCopyYaw = clamp(-dYaw * COPY_HEAD_GAIN_YAW, -0.55, 0.55);
    targetCopyPitch = clamp(dPitch * COPY_HEAD_GAIN_PITCH, -0.36, 0.36);
    targetCopyRoll = clamp(dRoll * COPY_HEAD_GAIN_ROLL, -0.26, 0.26);
  }
  copyHeadYaw += (targetCopyYaw - copyHeadYaw) * copyPoseBlend;
  copyHeadPitch += (targetCopyPitch - copyHeadPitch) * copyPoseBlend;
  copyHeadRoll += (targetCopyRoll - copyHeadRoll) * copyPoseBlend;

  // 5) Neck / head pose: camera face-follow + copied head pose + manual drag
  // (main page), with most of the turn applied to the head bone so the body
  // stays stationary.
  const headBlend = 1 - Math.exp(-dt * MANUAL_HEAD_SMOOTHING);
  manualHeadYaw += (manualHeadYawTarget - manualHeadYaw) * headBlend;
  manualHeadPitch += (manualHeadPitchTarget - manualHeadPitch) * headBlend;
  let yaw = followHeadYaw + copyHeadYaw + manualHeadYaw;
  let pitch = followHeadPitch + copyHeadPitch + manualHeadPitch;
  let roll = copyHeadRoll;
  if (idleMotion) {
    yaw += Math.sin(t * 0.55) * 0.03 + Math.sin(t * 1.27 + 1.1) * 0.01;
    pitch += Math.sin(t * 0.73 + 0.4) * 0.016;
    roll += Math.sin(t * 0.41 + 0.7) * 0.01;
  }
  if (talkLevel > 0.001) {
    yaw += Math.sin(t * 3.1) * 0.022 * talkLevel;
    pitch += Math.sin(t * 4.3 + 1) * 0.02 * talkLevel;
  }
  yaw = clamp(yaw, -0.62, 0.62);
  pitch = clamp(pitch, -0.42, 0.42);
  roll = clamp(roll, -0.3, 0.3);
  neckPose = {
    neckLower: [pitch * 0.16, yaw * 0.16, roll * 0.1],
    neckUpper: [pitch * 0.22, yaw * 0.22, roll * 0.15],
    head: [pitch * 0.62, yaw * 0.62, roll * 0.75],
  };

  // 6) Camera damping (main page: fixed camera with wheel zoom only).
  controls?.update();
  recenterBtn.disabled = !(cameraOn && trackFaceEnabled && trackingReady);

  // 7) HUD.
  if (cameraOn) {
    const tracking =
      trackingFace &&
      (!trackFaceEnabled || trackingReady) &&
      (!copyEmotionEnabled || emotionReady);
    preview.classList.toggle('is-tracking', tracking);
    if (!trackingFace) {
      previewState.textContent = detectErrorMessage ? 'Tracker error' : 'No face';
    } else if (!tracking) {
      previewState.textContent = 'Calibrating';
    } else {
      previewState.textContent = 'Tracking';
    }
  }
  if (statusDirty || now - lastStatusAt > 350) {
    statusDirty = false;
    lastStatusAt = now;
    let text: string;
    if (cameraError) {
      text = cameraError;
    } else if (cameraStarting) {
      text = 'Requesting camera + loading on-device face tracker…';
    } else if (cameraOn) {
      if (!trackingFace) {
        text = detectErrorMessage
          ? `Face tracker error: ${detectErrorMessage}`
          : 'Searching for a face — center your face in the camera preview.';
      } else if (trackFaceEnabled && !trackingReady) {
        text = 'Hold still — centering on your face…';
      } else if (copyEmotionEnabled && !emotionReady) {
        text = 'Hold a neutral face — calibrating your neutral expression…';
      } else {
        const delegate = faceEngine?.delegate ?? 'GPU';
        const recentered = now < recenterNoticeUntil ? ' · recentered' : '';
        const talkText = talking ? ` · ${talkStatusSuffix()}` : '';
        const manualLabel = manualEmotion
          ? ` · ${manualEmotion === 'happy' ? 'smiling' : manualEmotion}`
          : '';
        const features: string[] = [];
        if (trackFaceEnabled) features.push('eyes + slight head follow');
        if (copyEmotionEnabled) features.push('expressions + head turns + eye gaze');
        if (trackFaceEnabled) {
          text = `Camera following your face · ${delegate} tracker · ${features.join(' + ')}${recentered}${talkText}${manualLabel}`;
        } else {
          text = `Camera copying your expressions · ${delegate} tracker · ${features.join(' + ')}${recentered}${talkText}${manualLabel}`;
        }
      }
    } else {
      const bits: string[] = ['Idle motion on'];
      if (manualEmotion) bits.push(manualEmotion === 'happy' ? 'smiling' : manualEmotion);
      if (talking) bits.push(talkStatusSuffix());
      bits.push(EMBEDDED ? 'drag to orbit' : 'drag to turn head · scroll to zoom');
      text = bits.join(' · ');
    }
    if (statusEl.textContent !== text) statusEl.textContent = text;
    statusEl.title = text;
    statusEl.classList.toggle('is-error', Boolean(cameraError) || Boolean(detectErrorMessage));
  }
}

/* ------------------------------------------------------------------ setup */

/* -------------------------------------------------------------- background */

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    // Blob/data URLs are already origin-clean; crossOrigin is only needed for
    // remote presets (Supabase public objects send permissive CORS).
    if (!/^(blob:|data:)/i.test(src)) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image could not be loaded.'));
    img.src = src;
  });
}

async function applyPresetBackgroundImage(): Promise<void> {
  const background = avatar.background;
  const bgParam = params.get('bg');
  if (bgParam === 'gradient' || bgParam === 'studio') return;
  if (background?.mode !== 'image' || !background.url) return;
  const token = ++appearanceRequestToken;
  try {
    const image = await loadImageElement(background.url);
    if (token !== appearanceRequestToken) return;
    uploadedImage = image;
    backgroundImageUrl = background.url;
    presetGhostEdges = background.ghost ?? null;
    backgroundMode = 'image';
    backgroundTab = 'image';
    void renderBackground();
  } catch (error) {
    if (token !== appearanceRequestToken) return;
    console.warn('[lab] Preset background image could not be loaded; falling back to Studio.', error);
    uploadedImage = null;
    backgroundImageUrl = '';
    presetGhostEdges = null;
    backgroundMode = 'studio';
    backgroundTab = 'studio';
    void renderBackground();
  }
}

/**
 * Applies a live appearance preview from the admin Editor (embedded
 * iframe). Does not persist anything — only updates the current lab scene.
 */
async function setSceneAppearance(
  background: AvatarBackgroundPreset | null,
  lighting: AvatarLightingPreset | null,
  ghost?: unknown,
): Promise<void> {
  const token = ++appearanceRequestToken;

  if (ghost !== undefined) {
    avatarGhost = normalizeAvatarGhost(ghost) ?? { ...AVATAR_GHOST_DEFAULTS };
    applyAvatarGhost();
  }

  if (lighting) {
    const color = typeof lighting.color === 'string' && HEX_COLOR.test(lighting.color)
      ? lighting.color.toLowerCase()
      : LIGHT_DEFAULTS.color;
    lightColor = color;
    lightIntensity = Number.isFinite(Number(lighting.intensity))
      ? clamp(Number(lighting.intensity), 0, 1)
      : LIGHT_DEFAULTS.intensity;
    lightBrightness = Number.isFinite(Number(lighting.brightness))
      ? clamp(Number(lighting.brightness), 0.55, 1.6)
      : LIGHT_DEFAULTS.brightness;
    lightX = Number.isFinite(Number(lighting.x)) ? clamp(Number(lighting.x), 0, 100) : LIGHT_DEFAULTS.x;
    lightY = Number.isFinite(Number(lighting.y)) ? clamp(Number(lighting.y), 0, 100) : LIGHT_DEFAULTS.y;
    lightZ = Number.isFinite(Number(lighting.z)) ? clamp(Number(lighting.z), 0, 100) : LIGHT_DEFAULTS.z;
  }
  applyLighting();

  if (background?.mode === 'gradient' && background.from && background.to) {
    gradientFrom = HEX_COLOR.test(background.from) ? background.from.toLowerCase() : '#0b1220';
    gradientTo = HEX_COLOR.test(background.to) ? background.to.toLowerCase() : '#1d4ed8';
    presetGhostEdges = null;
    backgroundMode = 'gradient';
    backgroundTab = 'gradient';
    await renderBackground();
    updateBackgroundUI();
    return;
  }

  if (background?.mode === 'image' && typeof background.url === 'string' && background.url) {
    try {
      let image = uploadedImage;
      if (!image || backgroundImageUrl !== background.url) {
        image = await loadImageElement(background.url);
        if (token !== appearanceRequestToken) return;
        uploadedImage = image;
        backgroundImageUrl = background.url;
      }
      presetGhostEdges = normalizeGhostEdges(background.ghost);
      backgroundMode = 'image';
      backgroundTab = 'image';
      await renderBackground();
      updateBackgroundUI();
    } catch (error) {
      if (token !== appearanceRequestToken) return;
      console.warn('[lab] Scene preview background could not be loaded; falling back to Studio.', error);
      uploadedImage = null;
      backgroundImageUrl = '';
      presetGhostEdges = null;
      backgroundMode = 'studio';
      backgroundTab = 'studio';
      await renderBackground();
      updateBackgroundUI();
    }
    return;
  }

  // Studio (also used while the editor has Image selected but no file yet).
  presetGhostEdges = null;
  backgroundMode = 'studio';
  backgroundTab = 'studio';
  await renderBackground();
  updateBackgroundUI();
}

function disposeBackgroundTexture(): void {
  if (backgroundTexture) {
    backgroundTexture.dispose();
    backgroundTexture = null;
  }
}

function updateBackgroundUI(): void {
  root.classList.toggle('has-scene-bg', backgroundMode !== 'studio' && Boolean(backgroundTexture));
}

function scheduleBackgroundRender(): void {
  if (backgroundRaf) cancelAnimationFrame(backgroundRaf);
  backgroundRaf = requestAnimationFrame(() => {
    backgroundRaf = 0;
    void renderBackground();
  });
}

async function renderBackground(): Promise<void> {
  if (!viewer) return;
  const token = ++backgroundRenderToken;

  if (backgroundMode === 'studio') {
    disposeBackgroundTexture();
    viewer.threeScene.background = null;
    root.classList.remove('has-scene-bg');
    updateBackgroundUI();
    return;
  }

  let image: HTMLImageElement | null = null;
  if (backgroundMode === 'image') {
    image = uploadedImage;
    if (!image) {
      updateBackgroundUI();
      return;
    }
  }
  if (token !== backgroundRenderToken) return;

  const aspect = Math.max(0.35, Math.min(2.8, window.innerWidth / Math.max(1, window.innerHeight)));
  const height = 900;
  const width = Math.max(480, Math.min(1920, Math.round(height * aspect)));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  if (backgroundMode === 'gradient') {
    const base = ctx.createLinearGradient(0, 0, width, height);
    base.addColorStop(0, gradientFrom);
    base.addColorStop(1, gradientTo);
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, width, height);
    const light = ctx.createRadialGradient(
      width * 0.5, height * 0.3, 0,
      width * 0.5, height * 0.38, Math.max(width, height) * 0.62,
    );
    light.addColorStop(0, 'rgba(255, 255, 255, 0.16)');
    light.addColorStop(0.45, 'rgba(255, 255, 255, 0.04)');
    light.addColorStop(1, 'rgba(0, 0, 0, 0.24)');
    ctx.fillStyle = light;
    ctx.fillRect(0, 0, width, height);
  } else if (image) {
    if (presetGhostEdges?.enabled) {
      // Ghost edges: fade the image into the dark studio backdrop instead of
      // showing a hard rectangular photo edge.
      drawStudioBackdrop(ctx, width, height);
      const layer = renderBackgroundImageLayer(image, width, height, presetGhostEdges);
      ctx.drawImage(layer, 0, 0);
    } else {
      const layer = renderBackgroundImageLayer(image, width, height, null);
      ctx.drawImage(layer, 0, 0);
    }
  }

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  const previous = backgroundTexture;
  backgroundTexture = texture;
  viewer.threeScene.background = texture;
  previous?.dispose();
  root.classList.add('has-scene-bg');
  updateBackgroundUI();
}

window.addEventListener('resize', () => {
  if (backgroundMode !== 'studio') scheduleBackgroundRender();
});

/* --------------------------------------------------------------- lighting */

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  if (value.length !== 6) return [255, 255, 255];
  const num = Number.parseInt(value, 16);
  if (!Number.isFinite(num)) return [255, 255, 255];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function installDynamicLighting(): void {
  const material = viewer?.splatMesh?.material;
  if (!material || material.vertexShader.includes('uLightIntensity')) return;

  material.vertexShader = material.vertexShader.replace(
    'varying vec4 vColor;',
    `varying vec4 vColor;
uniform vec3 uHeadCenter;
uniform vec3 uLightPos;
uniform vec3 uLightColor;
uniform float uLightIntensity;`,
  );

  const lightingCode = `
            if (uLightIntensity > 0.001) {
                // Pseudo-normal on the head surface: radial from the head centre.
                vec3 lightNormal = normalize(splatCenter - uHeadCenter + vec3(0.0, 0.0, 0.0001));
                vec3 lightVec = uLightPos - splatCenter;
                float lightDist = length(lightVec);
                vec3 lightDir = lightVec / max(lightDist, 0.0001);
                float ndl = max(dot(lightNormal, lightDir), 0.0);
                float atten = 1.0 / (1.0 + 0.28 * lightDist * lightDist);
                float ambient = 0.64 + 0.36 * (1.0 - uLightIntensity);
                float direct = ndl * atten * uLightIntensity * 1.35;
                vec3 relit = vColor.rgb * (ambient + direct * uLightColor);
                vColor.rgb = clamp(relit, 0.0, 1.0);
            }
  `;
  material.vertexShader = material.vertexShader.replace(
    'vColor = uintToRGBAVec(sampledCenterColor.r);',
    `vColor = uintToRGBAVec(sampledCenterColor.r);${lightingCode}`,
  );
  material.uniforms.uHeadCenter = { value: HEAD_CENTER.clone() };
  material.uniforms.uLightPos = { value: new Vector3(-0.3, 2.15, 0.4) };
  material.uniforms.uLightColor = { value: new Vector3(1, 0.96, 0.9) };
  material.uniforms.uLightIntensity = { value: lightIntensity };
  material.needsUpdate = true;
}

function installAvatarGhost(): void {
  const material = viewer?.splatMesh?.material;
  if (!material || material.vertexShader.includes('uAvatarGhostEnabled')) return;
  const marker = 'vColor = uintToRGBAVec(sampledCenterColor.r);';
  if (!material.vertexShader.includes(marker)) {
    console.warn('[lab] Avatar ghost shader hook could not be installed.');
    return;
  }
  material.vertexShader = material.vertexShader
    .replace(
      'varying vec4 vColor;',
      `varying vec4 vColor;
uniform vec3 uAvatarGhostCenter;
uniform float uAvatarOpacity;
uniform float uAvatarGhostEnabled;
uniform float uAvatarGhostAmount;
uniform float uAvatarGhostInner;
uniform float uAvatarGhostFeather;`,
    )
    .replace(
      marker,
      `${marker}
            {
                vec2 ghostDelta = splatCenter.xy - uAvatarGhostCenter.xy;
                float ghostRadial = length(ghostDelta);
                float ghostOuter = uAvatarGhostInner + max(uAvatarGhostFeather, 0.001);
                float ghostEdge = 1.0 - smoothstep(uAvatarGhostInner, ghostOuter, ghostRadial);
                float ghostAlpha = uAvatarOpacity * mix(
                    1.0,
                    ghostEdge,
                    clamp(uAvatarGhostAmount * uAvatarGhostEnabled, 0.0, 1.0)
                );
                vColor.a *= clamp(ghostAlpha, 0.0, 1.0);
            }`,
    );
  material.uniforms.uAvatarGhostCenter = { value: HEAD_CENTER.clone() };
  material.uniforms.uAvatarOpacity = { value: 1 - avatarGhost.transparency };
  material.uniforms.uAvatarGhostEnabled = { value: avatarGhost.enabled ? 1 : 0 };
  material.uniforms.uAvatarGhostAmount = { value: avatarGhost.edgeAmount };
  material.uniforms.uAvatarGhostInner = { value: avatarGhost.innerRadius };
  material.uniforms.uAvatarGhostFeather = { value: avatarGhost.feather };
  material.needsUpdate = true;
}

function applyAvatarGhost(): void {
  const uniforms = viewer?.splatMesh?.material?.uniforms;
  if (!uniforms?.uAvatarOpacity || !uniforms.uAvatarGhostEnabled) return;
  uniforms.uAvatarOpacity.value = 1 - avatarGhost.transparency;
  uniforms.uAvatarGhostEnabled.value = avatarGhost.enabled ? 1 : 0;
  uniforms.uAvatarGhostAmount.value = avatarGhost.edgeAmount;
  uniforms.uAvatarGhostInner.value = avatarGhost.innerRadius;
  uniforms.uAvatarGhostFeather.value = avatarGhost.feather;
  applyShellCulling();
}

function effectiveShellCullThreshold(): number {
  // Preserve back-side density when the avatar is globally translucent; ghost
  // edge fading is a 2D silhouette mask and does not reveal the back inside.
  if (avatarGhost.transparency > 0.01) return -1;
  return shellCullThreshold;
}

function applyShellCulling(): void {
  const uniforms = viewer?.splatMesh?.material?.uniforms;
  if (!uniforms?.uShellCullThreshold) return;
  uniforms.uShellCullThreshold.value = effectiveShellCullThreshold();
  if (uniforms.uShellAlphaBoost) uniforms.uShellAlphaBoost.value = shellCullAlphaBoost;
}

function buildShellNormalTexture(): { texture: DataTexture; width: number; height: number } | null {
  const mesh = (viewer?.splatMesh as unknown as {
    flameModel?: {
      geometry?: {
        attributes?: {
          position?: { array?: ArrayLike<number>; count?: number };
        };
        index?: { array?: ArrayLike<number>; count?: number } | null;
      };
    };
  } | undefined)?.flameModel;
  const geometry = mesh?.geometry;
  const position = geometry?.attributes?.position;
  const positions = position?.array;
  if (!position || !positions) return null;
  const count = position.count ?? Math.floor(positions.length / 3);
  if (count <= 0) return null;
  const indices = geometry?.index?.array;
  const normals = new Float32Array(count * 3);
  const addFace = (a: number, b: number, c: number): void => {
    if (a < 0 || b < 0 || c < 0 || a >= count || b >= count || c >= count) return;
    const ax = positions[a * 3];
    const ay = positions[a * 3 + 1];
    const az = positions[a * 3 + 2];
    const abx = positions[b * 3] - ax;
    const aby = positions[b * 3 + 1] - ay;
    const abz = positions[b * 3 + 2] - az;
    const acx = positions[c * 3] - ax;
    const acy = positions[c * 3 + 1] - ay;
    const acz = positions[c * 3 + 2] - az;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    normals[a * 3] += nx;
    normals[a * 3 + 1] += ny;
    normals[a * 3 + 2] += nz;
    normals[b * 3] += nx;
    normals[b * 3 + 1] += ny;
    normals[b * 3 + 2] += nz;
    normals[c * 3] += nx;
    normals[c * 3 + 1] += ny;
    normals[c * 3 + 2] += nz;
  };
  if (indices && indices.length >= 3) {
    for (let i = 0; i + 2 < indices.length; i += 3) {
      addFace(Number(indices[i]), Number(indices[i + 1]), Number(indices[i + 2]));
    }
  } else {
    for (let i = 0; i + 8 < positions.length; i += 9) {
      const base = i / 3;
      addFace(base, base + 1, base + 2);
    }
  }
  let radialDot = 0;
  for (let i = 0; i < count; i += 1) {
    const b = i * 3;
    const nx = normals[b];
    const ny = normals[b + 1];
    const nz = normals[b + 2];
    const length = Math.hypot(nx, ny, nz);
    if (length > 1e-8) {
      normals[b] = nx / length;
      normals[b + 1] = ny / length;
      normals[b + 2] = nz / length;
    } else {
      normals[b] = 0;
      normals[b + 1] = 0;
      normals[b + 2] = 1;
    }
    radialDot +=
      normals[b] * (positions[b] - HEAD_CENTER.x) +
      normals[b + 1] * (positions[b + 1] - HEAD_CENTER.y) +
      normals[b + 2] * (positions[b + 2] - HEAD_CENTER.z);
  }
  // Ensure triangle winding agrees with an outward-facing head normal.
  if (radialDot < 0) {
    for (let i = 0; i < normals.length; i += 1) normals[i] *= -1;
  }

  const width = 256;
  const height = Math.ceil(count / width);
  const data = new Float32Array(width * height * 4);
  for (let i = 0; i < count; i += 1) {
    data[i * 4] = normals[i * 3];
    data[i * 4 + 1] = normals[i * 3 + 1];
    data[i * 4 + 2] = normals[i * 3 + 2];
    data[i * 4 + 3] = 1;
  }
  const texture = new DataTexture(data, width, height, RGBAFormat, FloatType);
  texture.minFilter = NearestFilter;
  texture.magFilter = NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return { texture, width, height };
}

function installAvatarShellCulling(): void {
  const material = viewer?.splatMesh?.material;
  if (!material || material.vertexShader.includes('uShellCullThreshold')) return;
  const normals = buildShellNormalTexture();
  if (!normals) {
    console.warn('[lab] Avatar shell-culling normals unavailable; skipping shell culling.');
    return;
  }
  const marker = 'vColor = uintToRGBAVec(sampledCenterColor.r);';
  if (!material.vertexShader.includes(marker)) {
    normals.texture.dispose();
    console.warn('[lab] Avatar shell-culling shader hook could not be installed.');
    return;
  }
  shellNormalTexture?.dispose();
  shellNormalTexture = normals.texture;
  const earlyMarker = 'vec3 splatCenter = uintBitsToFloat(uvec3(sampledCenter));';
  if (!material.vertexShader.includes(earlyMarker)) {
    normals.texture.dispose();
    shellNormalTexture = null;
    console.warn('[lab] Avatar shell-culling early hook could not be installed.');
    return;
  }
  material.vertexShader = material.vertexShader
    .replace(
      'varying vec4 vColor;',
      `varying vec4 vColor;
uniform highp sampler2D uShellNormalTexture;
uniform vec2 uShellNormalTextureSize;
uniform float uShellCullThreshold;
uniform float uShellAlphaBoost;`,
    )
    .replace(
      earlyMarker,
      `${earlyMarker}
            if (uShellCullThreshold > -0.999) {
                ivec2 shellUV = ivec2(
                    int(uint(splatIndex) % uint(uShellNormalTextureSize.x)),
                    int(uint(splatIndex) / uint(uShellNormalTextureSize.x))
                );
                vec3 shellNormalLocal = texelFetch(uShellNormalTexture, shellUV, 0).xyz;
                vec3 shellNormalWorld = normalize(mat3(modelMatrix) * shellNormalLocal);
                vec3 shellCenterWorld = (modelMatrix * vec4(splatCenter, 1.0)).xyz;
                vec3 shellToCamera = normalize(cameraPosition - shellCenterWorld);
                if (dot(shellNormalWorld, shellToCamera) < uShellCullThreshold) {
                    gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
                    return;
                }
            }`,
    )
    .replace(
      marker,
      `${marker}
            if (uShellCullThreshold > -0.999 && uShellAlphaBoost > 1.001) {
                vColor.a = 1.0 - pow(clamp(1.0 - vColor.a, 0.0, 1.0), uShellAlphaBoost);
            }`,
    );
  material.uniforms.uShellNormalTexture = { value: normals.texture };
  material.uniforms.uShellNormalTextureSize = { value: new Vector2(normals.width, normals.height) };
  material.uniforms.uShellCullThreshold = { value: effectiveShellCullThreshold() };
  material.uniforms.uShellAlphaBoost = { value: shellCullAlphaBoost };
  material.needsUpdate = true;
}

function installEyeRecolor(): void {
  const material = viewer?.splatMesh?.material;
  const config = (renderer as unknown as { irisOcclusionConfig?: IrisOcclusionConfigLike | null } | null)
    ?.irisOcclusionConfig?.eye_recolor;
  if (!material || !config) return;

  const width = Math.floor(Number(config.width));
  const height = Math.floor(Number(config.height));
  const entries = Array.isArray(config.entries) ? config.entries : [];
  if (!(width > 0) || !(height > 0) || entries.length === 0) return;

  const texels = width * height;
  const data = new Float32Array(texels * 4);
  let maxIndex = -1;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 5) continue;
    const index = Math.floor(Number(entry[0]));
    const side = Number(entry[1]);
    if (!Number.isInteger(index) || index < 0 || index >= texels) continue;
    if (side !== 1 && side !== 2) continue;
    const r = Number(entry[2]);
    const g = Number(entry[3]);
    const b = Number(entry[4]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
    const base = index * 4;
    data[base] = clamp(r, 0, 1);
    data[base + 1] = clamp(g, 0, 1);
    data[base + 2] = clamp(b, 0, 1);
    data[base + 3] = side;
    if (index > maxIndex) maxIndex = index;
  }
  if (maxIndex < 0) return;

  const marker = 'vColor = uintToRGBAVec(sampledCenterColor.r);';
  if (!material.vertexShader.includes(marker) || material.vertexShader.includes('uEyeRecolorTexture')) {
    console.warn('[lab] Eye recolor shader hook could not be installed.');
    return;
  }

  const blinkStart = Number.isFinite(config.blinkStart)
    ? clamp(Number(config.blinkStart), 0.01, 0.99)
    : 0.4;
  const blinkEnd = Number.isFinite(config.blinkEnd)
    ? clamp(Number(config.blinkEnd), blinkStart + 0.01, 1)
    : 0.65;
  const eyeMixExpression = config.always
    ? '1.0'
    : `smoothstep(${blinkStart.toFixed(4)}, ${blinkEnd.toFixed(4)}, eyeBlink)`;
  const eyeRecolorGate = config.always ? 'true' : 'eyeBlinkLeft + eyeBlinkRight > 0.002';

  const texture = new DataTexture(data, width, height, RGBAFormat, FloatType);
  texture.minFilter = NearestFilter;
  texture.magFilter = NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  eyeRecolorTexture = texture;

  material.vertexShader = material.vertexShader
    .replace(
      'attribute uint splatIndex;',
      `attribute uint splatIndex;
uniform highp sampler2D uEyeRecolorTexture;
uniform vec2 uEyeRecolorSize;
uniform float eyeBlinkLeft;
uniform float eyeBlinkRight;`,
    )
    .replace(
      marker,
      `${marker}
            if (${eyeRecolorGate}) {
                vec2 eyeRecolorUV = vec2(
                    (float(splatIndex % uint(uEyeRecolorSize.x)) + 0.5) / uEyeRecolorSize.x,
                    (float(splatIndex / uint(uEyeRecolorSize.x)) + 0.5) / uEyeRecolorSize.y
                );
                vec4 eyeRecolor = texture(uEyeRecolorTexture, eyeRecolorUV);
                if (eyeRecolor.a > 0.5) {
                    float eyeBlink = eyeRecolor.a > 1.5 ? eyeBlinkRight : eyeBlinkLeft;
                    float eyeMix = ${eyeMixExpression};
                    vColor.rgb = mix(vColor.rgb, eyeRecolor.rgb, eyeMix);
                }
            }`,
    );
  material.uniforms.uEyeRecolorTexture = { value: texture };
  material.uniforms.uEyeRecolorSize = { value: new Vector2(width, height) };
  material.needsUpdate = true;
}

function applyLighting(): void {
  const strength = clamp(lightIntensity, 0, 1);
  if (viewer) {
    const canvas = viewer.renderer.domElement;
    canvas.style.filter = Math.abs(lightBrightness - 1) > 0.004
      ? `brightness(${lightBrightness.toFixed(2)})`
      : '';
    const uniforms = viewer.splatMesh?.material?.uniforms;
    if (uniforms?.uLightPos && uniforms.uLightColor && uniforms.uLightIntensity) {
      const lx = (lightX / 100 - 0.5) * 1.7;
      const ly = HEAD_CENTER.y + (0.5 - lightY / 100) * 1.7;
      const lz = (lightZ / 100 - 0.5) * 2.2;
      (uniforms.uLightPos.value as Vector3).set(lx, ly, lz);
      const [cr, cg, cb] = hexToRgb(lightColor);
      (uniforms.uLightColor.value as Vector3).set(cr / 255, cg / 255, cb / 255);
      uniforms.uLightIntensity.value = strength;
    }
  }
  const zNorm = clamp(lightZ / 100, 0, 1);
  if (strength <= 0.001) {
    lightOverlayHighlight.style.background = 'none';
    lightOverlayShadow.style.background = 'none';
  } else {
    const [r, g, b] = hexToRgb(lightColor);
    const hi = 0.55 * strength * (0.45 + 0.55 * zNorm);
    const lo = 0.42 * strength * (1.05 - 0.25 * zNorm);
    const reach = 42 + (1 - zNorm) * 30;
    lightOverlayHighlight.style.background =
      `radial-gradient(circle at ${lightX.toFixed(1)}% ${lightY.toFixed(1)}%, ` +
      `rgba(${r}, ${g}, ${b}, ${hi.toFixed(3)}) 0%, ` +
      `rgba(${r}, ${g}, ${b}, ${(hi * 0.42).toFixed(3)}) ${(reach * 0.45).toFixed(1)}%, ` +
      `rgba(${r}, ${g}, ${b}, 0) ${reach.toFixed(1)}%)`;
    lightOverlayShadow.style.background =
      `radial-gradient(ellipse 95% 95% at ${lightX.toFixed(1)}% ${lightY.toFixed(1)}%, ` +
      `rgba(0, 0, 0, 0) 24%, rgba(0, 0, 0, ${lo.toFixed(3)}) 100%)`;
  }
}

function applyAvatarTransform(transform: AvatarTransform): void {
  avatarTransform = cloneAvatarTransform(transform);
  const splatMesh = viewer?.splatMesh;
  if (!splatMesh) return;

  const scale = avatarTransform.scale;
  const quaternion = new Quaternion().setFromEuler(
    new Euler(
      (avatarTransform.orientation.pitch * Math.PI) / 180,
      (avatarTransform.orientation.yaw * Math.PI) / 180,
      (avatarTransform.orientation.roll * Math.PI) / 180,
      'YXZ',
    ),
  );
  // Rotate/scale around the head centre so the avatar stays anchored to the
  // framing while position offsets move it in world space. The renderer bakes
  // splat centers in texture space and applies the SplatMesh model matrix in
  // the vertex shader, so transforming the mesh moves the whole avatar.
  const pivot = HEAD_CENTER;
  const scaledPivot = pivot.clone().multiplyScalar(scale).applyQuaternion(quaternion);
  const meshPosition = new Vector3(
    pivot.x + avatarTransform.position.x - scaledPivot.x,
    pivot.y + avatarTransform.position.y - scaledPivot.y,
    pivot.z + avatarTransform.position.z - scaledPivot.z,
  );
  splatMesh.position.copy(meshPosition);
  splatMesh.quaternion.copy(quaternion);
  splatMesh.scale.setScalar(scale);
  splatMesh.updateMatrixWorld?.(true);
  splatMesh.updateTransforms?.();
}

function bindHeadDrag(canvas: HTMLCanvasElement): void {
  let pointerId: number | null = null;
  let lastX = 0;
  let lastY = 0;
  canvas.addEventListener('pointerdown', (event) => {
    if (pointerId !== null) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort.
    }
  });
  canvas.addEventListener('pointermove', (event) => {
    if (event.pointerId !== pointerId) return;
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    manualHeadYawTarget = clamp(
      manualHeadYawTarget + dx * HEAD_DRAG_YAW_PER_PX,
      -MANUAL_HEAD_YAW_MAX,
      MANUAL_HEAD_YAW_MAX,
    );
    manualHeadPitchTarget = clamp(
      manualHeadPitchTarget + dy * HEAD_DRAG_PITCH_PER_PX,
      -MANUAL_HEAD_PITCH_MAX,
      MANUAL_HEAD_PITCH_MAX,
    );
  });
  const endDrag = (event: PointerEvent): void => {
    if (event.pointerId !== pointerId) return;
    pointerId = null;
    try {
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore stale capture state.
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('lostpointercapture', endDrag);
}

function resetView(): void {
  manualHeadYawTarget = 0;
  manualHeadPitchTarget = 0;
  manualHeadYaw = 0;
  manualHeadPitch = 0;
  if (!viewer || !controls) return;
  viewer.camera.position.copy(HOME_POSITION);
  controls.target.copy(HOME_TARGET);
  controls.update();
}

function configureScene(): void {
  if (!renderer) return;
  viewer = renderer.viewer as unknown as ViewerLike;
  viewer.sceneRevealMode = SceneRevealMode.Instant;
  viewer.splatMesh?.updateVisibleRegionFadeDistance?.(SceneRevealMode.Instant);
  // The package only renders `threeScene` when it has a visible child. A tiny
  // empty anchor makes Three.js draw `threeScene.background` (room/gradient/
  // uploaded image) behind the separately-rendered splat mesh.
  const backgroundAnchor = new Group();
  backgroundAnchor.name = 'background-anchor';
  viewer.threeScene.add(backgroundAnchor);

  const canvas = viewer.renderer.domElement;
  controls = new OrbitControls(viewer.camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  // Public page: fixed body/camera; dragging turns the head only. The embedded
  // Studio scene preview keeps orbit controls for inspecting the avatar.
  controls.enableRotate = EMBEDDED;
  controls.rotateSpeed = 0.62;
  controls.zoomSpeed = 0.75;
  controls.minDistance = PORTRAIT_VIEW ? 0.48 : 0.34;
  controls.maxDistance = PORTRAIT_VIEW ? 1.15 : 0.9;
  controls.minPolarAngle = Math.PI / 2 - 0.24;
  controls.maxPolarAngle = Math.PI / 2 + 0.16;
  controls.minAzimuthAngle = -0.45;
  controls.maxAzimuthAngle = 0.45;
  controls.target.copy(HOME_TARGET);
  viewer.camera.position.copy(HOME_POSITION);
  controls.update();
  if (!EMBEDDED) bindHeadDrag(canvas);
  installDynamicLighting();
  installEyeRecolor();
  installAvatarGhost();
  installAvatarShellCulling();

}

const MAX_LIVE_SPEECH_SEGMENT = 180;

class LiveSpeechSegmenter {
  private rest = '';
  private restStart = 0;
  private cues: LlmEmotionCue[] = [];

  push(delta: string, cues: LlmEmotionCue[]): LiveSpeechPiece[] {
    this.cues = cues;
    this.rest += delta;
    return this.take(false);
  }

  finish(cues?: LlmEmotionCue[]): LiveSpeechPiece[] {
    if (cues) this.cues = cues;
    return this.take(true);
  }

  private emotionAt(offset: number): LlmEmotionTag {
    let emotion: LlmEmotionTag = 'neutral';
    for (const cue of this.cues) {
      if (cue.offset > offset) break;
      emotion = cue.emotion;
    }
    return emotion;
  }

  private take(flush: boolean): LiveSpeechPiece[] {
    const out: LiveSpeechPiece[] = [];
    const sentence = /[.!?。！？]+(?:\s+|$)|\n+/g;
    let consumed = 0;
    let match: RegExpExecArray | null;
    const emit = (piece: string, absoluteStart: number): void => {
      // Defense in depth: never let an emotion tag reach local TTS even if a
      // stream path bypassed the LLM client's streaming parser.
      const spoken = markdownToPlainText(stripLlmEmotionTags(piece));
      if (!spoken) return;
      const leading = piece.length - piece.trimStart().length;
      out.push({ text: spoken, emotion: this.emotionAt(absoluteStart + leading) });
    };
    while ((match = sentence.exec(this.rest))) {
      const end = match.index + match[0].length;
      const rawPiece = this.rest.slice(consumed, end);
      if (rawPiece.trim()) emit(rawPiece, this.restStart + consumed);
      consumed = end;
    }
    if (consumed > 0) {
      this.rest = this.rest.slice(consumed);
      this.restStart += consumed;
    }
    while (this.rest.length > MAX_LIVE_SPEECH_SEGMENT) {
      const space = this.rest.lastIndexOf(' ', MAX_LIVE_SPEECH_SEGMENT);
      const cut = space > 40 ? space : MAX_LIVE_SPEECH_SEGMENT;
      const rawPiece = this.rest.slice(0, cut);
      if (rawPiece.trim()) emit(rawPiece, this.restStart);
      const remaining = this.rest.slice(cut);
      const trimmedStart = remaining.length - remaining.trimStart().length;
      this.rest = remaining.trimStart();
      this.restStart += cut + trimmedStart;
    }
    if (flush) {
      if (this.rest.trim()) emit(this.rest, this.restStart);
      this.restStart += this.rest.length;
      this.rest = '';
    }
    return out;
  }
}

function renderSttUi(): void {
  const liveBusy = liveEnabled && (livePhase === 'thinking' || livePhase === 'speaking');
  const speechDetected = Boolean(sttState.transcript);
  sttPanel.hidden = !(
    sttVisible ||
    sttState.active ||
    sttState.loading ||
    Boolean(sttState.error)
  );
  sttPanel.classList.toggle('is-active', sttState.active || sttState.loading || liveEnabled);
  sttPanel.classList.toggle('is-speech', sttState.active && !liveBusy && speechDetected);
  sttPanel.classList.toggle('is-error', Boolean(sttState.error));
  const micLevel = sttState.active && !sttState.paused
    ? Math.max(0, Math.min(1, sttState.micLevel ?? 0))
    : 0;
  sttLevelBar.style.width = `${Math.round(micLevel * 100)}%`;
  updateToggle(liveBtn, liveEnabled || sttState.active || sttState.loading);
  sttLangEl.hidden = sttPanel.hidden;
  sttLangEl.textContent = sttState.language
    ? `${tinyAsrLanguageName(sttState.language)}${sttState.languageP > 0 ? ` · ${Math.round(sttState.languageP * 100)}%` : ''}`
    : 'Auto';
  sttLangEl.classList.toggle('is-detected', sttState.languageP > 0);
  sttLangEl.title = sttState.language
    ? `Speech language: ${tinyAsrLanguageName(sttState.language)}`
    : 'Automatic language detection';
  const modelLabel = getLlmModel(llmState.modelId)?.label ?? 'local LLM';
  let stateText: string;
  if (sttState.error) {
    stateText = 'Error';
  } else if (liveEnabled && livePhase === 'thinking') {
    if (llmState.loading) {
      const pct = llmState.totalBytes > 0
        ? Math.round(Math.max(0, Math.min(1, llmState.progress)) * 100)
        : 0;
      stateText = pct > 0 ? `Loading ${modelLabel} ${pct}%` : `Loading ${modelLabel}…`;
    } else if (llmState.generating) {
      stateText = 'Thinking…';
    } else {
      stateText = 'Preparing…';
    }
  } else if (liveEnabled && livePhase === 'speaking') {
    stateText = ttsProgressText || (ttsMode === 'loading' ? 'Preparing voice…' : 'Speaking…');
  } else if (sttState.loading) {
    stateText = sttState.status || 'Loading…';
  } else if (sttState.active) {
    stateText = speechDetected ? 'Speech detected' : 'Listening…';
  } else if (sttState.paused) {
    stateText = 'Paused';
  } else if (speechDetected) {
    stateText = 'Speech detected';
  } else {
    stateText = 'Idle';
  }
  sttStateEl.textContent = stateText;
  sttTextEl.textContent = sttState.error
    ? sttState.error
    : sttState.transcript ||
      (liveEnabled && livePhase === 'thinking'
        ? 'Waiting for the local model…'
        : liveEnabled && livePhase === 'speaking'
          ? 'Speaking the reply…'
          : sttState.loading
            ? 'Loading on-device speech detection (Silero VAD + TinyASR)…'
            : sttState.active
              ? 'Speak — speech is detected on-device…'
              : 'Press Live and speak…');
}

function getSttClient(): TinyAsrLiveClient {
  if (!sttClient) {
    sttClient = new TinyAsrLiveClient({
      wasmBase: TINYASR_WASM_BASE,
      modelBase: TINYASR_MODEL_BASE,
      onUpdate: (state) => {
        sttState = state;
        renderSttUi();
      },
      onSpeechStart: () => {
        handleLiveSpeechStart();
      },
      onEndOfUtterance: (utterance) => {
        handleLiveUtterance(utterance);
      },
    });
  }
  return sttClient;
}

function selectedLlmModelId(): LlmModelId | null {
  const value = llmModelSelect.value;
  return isLlmModelId(value) ? value : null;
}

function ensureLiveLlm(): Promise<boolean> {
  const client = getLlmClient();
  const target = selectedLlmModelId() ?? client.getState().modelId;
  let current = client.getState();
  if (current.modelId !== target) {
    if (current.loading) {
      // Cancel a stale load if the selected model changed before start.
      client.unload();
      liveLlmLoadPromise = null;
      liveLlmLoadModel = null;
      current = client.getState();
    }
    if (current.generating) return Promise.resolve(false);
    if (current.loaded) client.unload();
    client.setModel(target);
  }
  if (client.getState().loaded) return Promise.resolve(true);
  if (liveLlmLoadPromise && liveLlmLoadModel === target) return liveLlmLoadPromise;
  let promise: Promise<boolean>;
  promise = client
    .load(target)
    .then(() => true)
    .catch(() => false)
    .finally(() => {
      if (liveLlmLoadPromise === promise) {
        liveLlmLoadPromise = null;
        liveLlmLoadModel = null;
      }
    });
  liveLlmLoadPromise = promise;
  liveLlmLoadModel = target;
  return promise;
}

function ensureLiveTts(): Promise<boolean> {
  if (activeTtsEngine === 'off') return Promise.resolve(false);
  if (liveTtsLoadPromise) return liveTtsLoadPromise;
  let load: Promise<void>;
  try {
    load = activePocketPlayer().preload({
      backend: activePocketBackend(),
      seed: TTS_SEED,
      voice: activePocketVoice(),
      onProgress: updatePocketTtsProgress,
    });
  } catch (error) {
    console.warn('[lab] TTS preload could not start.', error);
    return Promise.resolve(false);
  }
  let promise: Promise<boolean>;
  promise = load
    .then(() => true)
    .catch((error) => {
      console.warn('[lab] TTS preload failed; it will retry on speak.', error);
      return false;
    })
    .finally(() => {
      if (liveTtsLoadPromise === promise) liveTtsLoadPromise = null;
    });
  liveTtsLoadPromise = promise;
  return promise;
}

function setLivePhase(phase: LivePhase): void {
  livePhase = phase;
  renderLlmUi();
  statusDirty = true;
}

function startLiveStt(): void {
  if (EMBEDDED || liveEnabled) return;
  if (talking) {
    talking = false;
    stopTtsSpeech();
    updateToggle(talkBtn, false);
    statusDirty = true;
  }
  liveEnabled = true;
  liveTurn += 1;
  livePhase = 'listening';
  liveLastUtterance = '';
  liveLastReply = '';
  setManualEmotion(null);
  sttVisible = true;
  renderSttUi();
  const client = getSttClient();
  void client.start().then(() => {
    if (!liveEnabled) return;
    if (client.getState().error) {
      liveEnabled = false;
      livePhase = 'idle';
      liveTurn += 1;
      renderLlmUi();
    }
  });
  // Load the selected local LLM and TTS model in parallel with microphone
  // startup; the first utterance waits for the same idempotent promises.
  void ensureLiveLlm();
  void ensureLiveTts();
  statusDirty = true;
}

function stopLiveStt(): void {
  const wasEnabled = liveEnabled || livePhase !== 'idle';
  liveEnabled = false;
  livePhase = 'idle';
  liveTurn += 1;
  liveEmotion = 'neutral';
  liveTextEmotion = null;
  sttVisible = false;
  const stream = liveTtsStream;
  liveTtsStream = null;
  stream?.cancel();
  sttClient?.stop();
  if (wasEnabled && talking) {
    talking = false;
    stopTtsSpeech();
    updateToggle(talkBtn, false);
    statusDirty = true;
  }
  // End of conversation: cancel any in-flight reply, clear chat history and
  // hide the left panel.
  if (llmClient?.getState().generating) void llmClient.cancelGeneration();
  llmClient?.resetConversation();
  renderLlmUi();
}

function handleLiveSpeechStart(): void {
  if (!liveEnabled || !LIVE_BARGE_IN) return;
  if (livePhase !== 'thinking' && livePhase !== 'speaking') return;
  interruptLiveReply();
  sttClient?.clearTurnTranscript();
}

function interruptLiveReply(): void {
  liveTurn += 1;
  if (llmClient?.getState().generating) void llmClient.cancelGeneration();
  liveEmotion = 'neutral';
  liveTextEmotion = null;
  talking = false;
  stopTtsSpeech();
  updateToggle(talkBtn, false);
  livePhase = 'listening';
  renderLlmUi();
  statusDirty = true;
}

function handleLiveUtterance(utterance: TinyAsrUtterance): void {
  if (!liveEnabled) return;
  const prompt = utterance.text.trim();
  if (!prompt) return;
  if (LIVE_BARGE_IN && livePhase !== 'listening') {
    interruptLiveReply();
  }
  if (livePhase !== 'listening') return;
  const turn = ++liveTurn;
  liveLastUtterance = prompt;
  liveLastReply = '';
  liveEmotion = 'neutral';
  liveEmotionHistory = [];
  liveTextEmotion = null;
  livePhase = 'thinking';
  // Half-duplex fallback (?bargeIn=0) mutes TinyASR while the reply is active;
  // in full-duplex mode the mic stays live and user speech can barge in.
  if (!LIVE_BARGE_IN) sttClient?.pause();
  // The transcript area is cleared per turn; history stays in the chat log.
  sttClient?.clearTurnTranscript();
  renderLlmUi();
  statusDirty = true;
  void runLiveTurn(turn, prompt);
}

async function runLiveTurn(turn: number, prompt: string): Promise<void> {
  let voice: LiveVoice | null = null;
  try {
    const ready = await ensureLiveLlm();
    if (turn !== liveTurn || !liveEnabled) return;
    if (!ready) {
      throw new Error(getLlmClient().getState().error || 'The local LLM could not be loaded.');
    }
    const client = getLlmClient();
    if (!client.getState().loaded) throw new Error('The local LLM is not ready.');
    voice = startLiveVoice(turn);
    setLivePhase('speaking');
    const segmenter = new LiveSpeechSegmenter();
    const reply = await client.generate(prompt, {
      onDelta: (delta, fullText, emotions = []) => {
        if (turn !== liveTurn || !liveEnabled) return;
        liveLastReply = fullText;
        for (const piece of segmenter.push(delta, emotions)) voice?.push(piece);
      },
    });
    if (turn !== liveTurn || !liveEnabled) return;
    liveLastReply = reply;
    for (const piece of segmenter.finish()) voice.push(piece);
    await voice.finish();
    if (turn !== liveTurn || !liveEnabled) return;
    livePhase = 'listening';
    if (!LIVE_BARGE_IN) sttClient?.resume();
    else sttClient?.clearTurnTranscript();
    renderLlmUi();
    statusDirty = true;
  } catch (error) {
    if (turn !== liveTurn || !liveEnabled) return;
    console.warn('[lab] Live reply failed.', error);
    voice?.cancel();
    if (livePhase === 'thinking' || livePhase === 'speaking') {
      livePhase = 'listening';
      if (!LIVE_BARGE_IN) sttClient?.resume();
      renderLlmUi();
      statusDirty = true;
    }
  }
}

function startLiveVoice(turn: number): LiveVoice {
  const owns = (): boolean => liveEnabled && liveTurn === turn;

  if (activeTtsEngine === 'off') {
    talking = true;
    ttsMode = 'off';
    ttsFallbackNotice = '';
    ttsProgressText = '';
    proceduralTalkActive = true;
    updateToggle(talkBtn, true);
    statusDirty = true;
    let ended = false;
    const finishSilent = (): void => {
      if (ended) return;
      ended = true;
      if (!owns()) return;
      liveTextEmotion = null;
      if (talking) {
        talking = false;
        ttsMode = 'off';
        proceduralTalkActive = false;
        updateToggle(talkBtn, false);
        statusDirty = true;
      }
    };
    return {
      push: (piece) => {
        if (!owns() || ended) return;
        liveTextEmotion = piece.emotion;
      },
      finish: async () => {
        finishSilent();
      },
      cancel: () => {
        finishSilent();
      },
    };
  }

  talking = true;
  ttsMode = 'loading';
  ttsFallbackNotice = '';
  ttsProgressText = '';
  proceduralTalkActive = false;
  updateToggle(talkBtn, true);
  statusDirty = true;
  let handle: TtsStreamHandle;
  try {
    handle = activePocketPlayer().startSpeechStream({
      backend: activePocketBackend(),
      seed: TTS_SEED,
      voice: activePocketVoice(),
      onProgress: updatePocketTtsProgress,
    });
  } catch (error) {
    console.warn('[lab] Local TTS stream unavailable; using silent procedural talk.', error);
    talking = true;
    ttsMode = 'off';
    proceduralTalkActive = true;
    ttsFallbackNotice = usesClonedPocket() ? 'PocketTTS cloned voice failed' : 'PocketTTS voice failed';
    ttsProgressText = '';
    statusDirty = true;
    let ended = false;
    const finishFallback = (): void => {
      if (ended) return;
      ended = true;
      if (!owns()) return;
      liveTextEmotion = null;
      if (talking) {
        talking = false;
        ttsMode = 'off';
        proceduralTalkActive = false;
        ttsFallbackNotice = '';
        updateToggle(talkBtn, false);
        statusDirty = true;
      }
    };
    return {
      push: (piece) => {
        if (!owns() || ended) return;
        liveTextEmotion = piece.emotion;
      },
      finish: async () => {
        finishFallback();
      },
      cancel: () => {
        finishFallback();
      },
    };
  }

  liveTtsStream = handle;
  let failed = false;
  let cancelled = false;
  const failToProcedural = (error: unknown): void => {
    if (failed) return;
    failed = true;
    if (!owns()) return;
    console.warn('[lab] Local TTS stream unavailable; using silent procedural talk.', error);
    if (liveTtsStream === handle) liveTtsStream = null;
    talking = true;
    ttsMode = 'off';
    proceduralTalkActive = true;
    ttsFallbackNotice = usesClonedPocket() ? 'PocketTTS cloned voice failed' : 'PocketTTS voice failed';
    ttsProgressText = '';
    updateToggle(talkBtn, true);
    statusDirty = true;
    renderSttUi();
  };
  const settled = handle.done.then(
    () => undefined,
    (error: unknown) => {
      failToProcedural(error);
    },
  );
  const finishState = (): void => {
    if (liveTtsStream === handle) liveTtsStream = null;
    liveTextEmotion = null;
    if (!owns()) return;
    if (talking) {
      talking = false;
      ttsMode = 'off';
      ttsProgressText = '';
      ttsFallbackNotice = '';
      proceduralTalkActive = false;
      updateToggle(talkBtn, false);
      statusDirty = true;
    }
  };
  return {
    push: (piece) => {
      if (!owns() || cancelled || failed) return;
      handle.push(piece.text, { emotion: piece.emotion });
    },
    finish: async () => {
      if (!owns() || cancelled) return;
      if (!failed) handle.end();
      await settled;
      if (cancelled) return;
      finishState();
    },
    cancel: () => {
      cancelled = true;
      if (liveTtsStream === handle) liveTtsStream = null;
      handle.cancel();
      if (owns() && talking) finishState();
    },
  };
}

function populateLlmModels(): void {
  llmModelSelect.textContent = '';
  for (const spec of LLM_MODELS) {
    const option = document.createElement('option');
    option.value = spec.id;
    option.textContent = `${spec.label} · ~${formatLlmDownloadSize(spec, LLM_LLAMACPP ? 'llamacpp' : 'webgpu')}`;
    option.title = `${spec.summary} — ${spec.note}`;
    llmModelSelect.append(option);
  }
  const gemini = getLlmModel(GEMINI_MODEL_ID);
  if (gemini) {
    const option = document.createElement('option');
    option.value = gemini.id;
    option.textContent = `${gemini.label} · BYOK`;
    option.title = `${gemini.summary} — ${gemini.note}`;
    llmModelSelect.append(option);
  }
}

function avatarChatName(): string {
  return avatar.label?.trim() || avatar.id || 'Avatar';
}

interface RenderedLlmMessage {
  role: 'user' | 'assistant';
  content: string;
  author: string;
  node: HTMLDivElement;
  body: HTMLDivElement | null;
  authorEl: HTMLSpanElement | null;
}

let renderedLlmMessages: RenderedLlmMessage[] = [];
let renderedLlmErrorText = '';
let renderedLlmEmptyText = '';
let llmUiFrame = 0;
let llmUiTimer = 0;
const LLM_STREAM_UI_INTERVAL_MS = 50;

function assistantDisplayContent(index: number): string {
  const messages = llmState.messages;
  const message = messages[index];
  return (
    stripLlmEmotionTags(message.content) ||
    (llmState.generating && index === messages.length - 1 ? '…' : '')
  );
}

function emptyLlmMessageText(): string {
  const spec = getLlmModel(llmState.modelId);
  const modelLabel = spec?.label ?? 'local LLM';
  if (isGeminiModelId(llmState.modelId)) {
    if (!geminiApiKey) {
      return 'Gemini is BYOK. Select Gemini and paste your own free API key to enable Live replies.';
    }
    return llmState.loaded
      ? `Press Live and speak — ${modelLabel} answers through the Gemini API.`
      : `Press Live and speak. ${modelLabel} uses your own Gemini API key, stored only in this browser.`;
  }
  return llmState.loaded
    ? `Press Live and speak — ${modelLabel} answers here and through the local voice.`
    : `Press Live and speak. ${modelLabel} downloads from Hugging Face on first use and stays cached in this browser.`;
}

function rebuildLlmMessages(errorText: string): void {
  const messages = llmState.messages;
  const avatarName = avatarChatName();
  const nodes: HTMLElement[] = [];
  renderedLlmMessages = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const el = document.createElement('div');
    el.className = `lab-llm-msg is-${message.role}`;
    let body: HTMLDivElement | null = null;
    let authorEl: HTMLSpanElement | null = null;
    let content = message.content;
    if (message.role === 'assistant') {
      authorEl = document.createElement('span');
      authorEl.className = 'lab-llm-author';
      authorEl.textContent = avatarName;
      body = document.createElement('div');
      body.className = 'lab-llm-body';
      content = assistantDisplayContent(i);
      body.innerHTML = renderMarkdown(content);
      el.append(authorEl, body);
    } else {
      el.textContent = message.content;
    }
    nodes.push(el);
    renderedLlmMessages.push({
      role: message.role,
      content,
      author: message.role === 'assistant' ? avatarName : '',
      node: el,
      body,
      authorEl,
    });
  }
  if (errorText) {
    const errorEl = document.createElement('div');
    errorEl.className = 'lab-llm-msg is-error';
    errorEl.textContent = errorText;
    nodes.push(errorEl);
  }
  renderedLlmErrorText = errorText;
  renderedLlmEmptyText = '';
  llmLogEl.replaceChildren(...nodes);
  llmLogEl.scrollTop = llmLogEl.scrollHeight;
}

function renderLlmMessages(): void {
  const messages = llmState.messages;
  const errorText = llmState.error && !llmState.loading ? llmState.error : '';
  const avatarName = avatarChatName();
  if (!messages.length && !errorText) {
    const emptyText = emptyLlmMessageText();
    if (
      renderedLlmMessages.length === 0 && renderedLlmErrorText === '' &&
      renderedLlmEmptyText === emptyText && llmLogEl.querySelector('.lab-llm-empty')
    ) {
      return;
    }
    renderedLlmMessages = [];
    renderedLlmErrorText = '';
    renderedLlmEmptyText = emptyText;
    const empty = document.createElement('div');
    empty.className = 'lab-llm-empty';
    empty.textContent = emptyText;
    llmLogEl.replaceChildren(empty);
    return;
  }
  const canUpdateInPlace =
    renderedLlmErrorText === errorText &&
    renderedLlmMessages.length === messages.length &&
    renderedLlmMessages.every((entry, index) => entry.role === messages[index].role);
  if (!canUpdateInPlace) {
    rebuildLlmMessages(errorText);
    return;
  }
  let changed = false;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const view = renderedLlmMessages[i];
    if (message.role === 'user') {
      if (view.content !== message.content) {
        view.content = message.content;
        view.node.textContent = message.content;
        changed = true;
      }
      continue;
    }
    const content = assistantDisplayContent(i);
    if (view.author !== avatarName && view.authorEl) {
      view.author = avatarName;
      view.authorEl.textContent = avatarName;
      changed = true;
    }
    if (view.content !== content) {
      view.content = content;
      if (view.body) view.body.innerHTML = renderMarkdown(content);
      changed = true;
    }
  }
  if (changed) llmLogEl.scrollTop = llmLogEl.scrollHeight;
}

function scheduleLlmUiRender(): void {
  if (llmUiFrame || llmUiTimer) return;
  llmUiTimer = window.setTimeout(() => {
    llmUiTimer = 0;
    llmUiFrame = requestAnimationFrame(() => {
      llmUiFrame = 0;
      renderLlmUi();
    });
  }, LLM_STREAM_UI_INTERVAL_MS);
}

function renderLlmUi(): void {
  if (llmUiTimer) {
    window.clearTimeout(llmUiTimer);
    llmUiTimer = 0;
  }
  if (llmUiFrame) {
    cancelAnimationFrame(llmUiFrame);
    llmUiFrame = 0;
  }
  if (llmModelSelect.value !== llmState.modelId) llmModelSelect.value = llmState.modelId;
  const backend = LLM_LLAMACPP ? 'llamacpp' : llmState.hasWebGpu === false ? 'wasm' : 'webgpu';
  for (const option of Array.from(llmModelSelect.options)) {
    const spec = getLlmModel(option.value);
    if (!spec) continue;
    const label = spec.provider === 'gemini'
      ? `${spec.label} · BYOK`
      : `${spec.label} · ~${formatLlmDownloadSize(spec, backend)}`;
    if (option.textContent !== label) option.textContent = label;
  }
  llmModelSelect.disabled = llmState.loading || llmState.generating;
  const pct = Math.round(Math.max(0, Math.min(1, llmState.progress)) * 100);
  const failed = Boolean(llmState.error) && !llmState.loading;
  let text = 'Idle';
  let stateClass = '';
  let title = llmState.status || 'Local LLM models load from Hugging Face on first use.';
  if (failed) {
    text = 'Error';
    stateClass = 'is-error';
    llmDownloadBar.style.width = '100%';
    title = llmState.error || title;
  } else if (llmState.loading) {
    text = llmState.totalBytes > 0 || llmState.progress > 0 ? `${pct}%` : 'Loading…';
    stateClass = 'is-loading';
    llmDownloadBar.style.width = `${pct}%`;
  } else if (llmState.loaded) {
    text = llmState.generating ? 'Thinking…' : 'Ready';
    stateClass = 'is-ready';
    llmDownloadBar.style.width = '100%';
  } else {
    llmDownloadBar.style.width = '0%';
  }
  llmDownloadEl.classList.toggle('is-loading', stateClass === 'is-loading');
  llmDownloadEl.classList.toggle('is-ready', stateClass === 'is-ready');
  llmDownloadEl.classList.toggle('is-error', stateClass === 'is-error');
  llmDownloadEl.title = title;
  llmDownloadText.textContent = text;
  const canUnload = llmState.loaded || llmState.loading || llmState.generating;
  llmUnloadBtn.disabled = !canUnload;
  llmUnloadBtn.title = llmState.loading
    ? 'Cancel local LLM download/load'
    : canUnload
      ? 'Unload the local LLM from memory'
      : 'No local LLM loaded';
  renderLlmMessages();
  renderSttUi();
  updateGeminiKeyUi();
}

function updateGeminiKeyUi(): void {
  const selected = isGeminiModelId(llmState.modelId);
  geminiKeyBtn.hidden = !selected;
  geminiKeyBtn.disabled = llmState.loading || llmState.generating;
  geminiKeyBtn.title = geminiApiKey
    ? 'Gemini API key saved in this browser (click to edit)'
    : 'Add your Gemini API key (BYOK)';
}

function setGeminiPanelStatus(message: string, isError = false): void {
  geminiKeyStatus.textContent = message;
  geminiKeyStatus.classList.toggle('is-error', isError);
}

function openGeminiPanel(message = '', isError = false): void {
  geminiPanel.hidden = false;
  geminiKeyInput.value = geminiApiKey;
  setGeminiPanelStatus(
    message ||
      (geminiApiKey
        ? 'Key saved in this browser. Paste a new key to replace it.'
        : 'Paste your free Gemini API key. It stays in this browser only.'),
    isError,
  );
}

function closeGeminiPanel(): void {
  geminiPanel.hidden = true;
}

function getLlmClient(): LocalLlmClient {
  if (!llmClient) {
    llmClient = new LocalLlmClient({
      assetBase: LLM_ASSET_BASE,
      remoteHost: LLM_MODEL_HOST || undefined,
      modelId: LLM_MODEL_OVERRIDE,
      backend: LLM_BACKEND,
      llamaGpuLayers: LLAMA_GPU_LAYERS,
      llamaBatch: LLAMA_BATCH,
      llamaUbatch: LLAMA_UBATCH,
      llamaContext: LLAMA_CONTEXT,
      llamaVerbose: LLAMA_VERBOSE,
      llamaWarmup: LLAMA_WARMUP,
      geminiApiKey: geminiApiKey || undefined,
      systemPrompt: avatar.llmSystemPrompt,
      onUpdate: (state) => {
        const wasGenerating = llmState.generating;
        llmState = state;
        // Coalesce token-by-token streaming repaints to one animation frame so
        // the avatar render loop stays responsive during local LLM generation.
        if (state.loaded && state.generating && wasGenerating) scheduleLlmUiRender();
        else renderLlmUi();
      },
    });
    llmState = llmClient.getState();
  }
  return llmClient;
}

function setManualEmotion(emotion: LlmEmotionTag | null): void {
  manualEmotion = emotion;
  for (const button of manualEmotionButtons) {
    updateToggle(button, button.dataset.labEmotion === manualEmotion);
  }
  statusDirty = true;
  if (manualEmotionTimeout) {
    window.clearTimeout(manualEmotionTimeout);
    manualEmotionTimeout = 0;
  }
  if (emotion) {
    const active = emotion;
    manualEmotionTimeout = window.setTimeout(() => {
      manualEmotionTimeout = 0;
      if (manualEmotion !== active) return;
      manualEmotion = null;
      for (const button of manualEmotionButtons) updateToggle(button, false);
      statusDirty = true;
    }, MANUAL_EMOTION_AUTO_OFF_MS);
  }
}

function bindControls(): void {
  likeBtn.addEventListener('click', () => {
    void handleLikeClick();
  });
  liveBtn.addEventListener('click', () => {
    if (liveEnabled) stopLiveStt();
    else if (selectedLlmModelId() === GEMINI_MODEL_ID && !geminiApiKey) {
      openGeminiPanel('Enter your Gemini API key to start Live with Gemini.');
    } else {
      startLiveStt();
    }
  });
  llmModelSelect.addEventListener('change', () => {
    const client = getLlmClient();
    const next = llmModelSelect.value;
    const state = client.getState();
    if (state.loading || state.generating || !isLlmModelId(next)) {
      llmModelSelect.value = state.modelId;
      return;
    }
    if (state.loaded) client.unload();
    client.setModel(next);
    if (isGeminiModelId(next) && !geminiApiKey) {
      openGeminiPanel();
      renderLlmUi();
      return;
    }
    if (!isGeminiModelId(next)) closeGeminiPanel();
    if (liveEnabled) void ensureLiveLlm();
    renderLlmUi();
  });
  geminiKeyBtn.addEventListener('click', () => {
    if (geminiPanel.hidden) openGeminiPanel();
    else closeGeminiPanel();
  });
  geminiCloseBtn.addEventListener('click', () => {
    closeGeminiPanel();
  });
  geminiForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const key = geminiKeyInput.value.trim();
    if (!key) {
      setGeminiPanelStatus('Paste a Gemini API key first.', true);
      geminiKeyInput.focus();
      return;
    }
    geminiApiKey = key;
    storeGeminiApiKey(key);
    const client = getLlmClient();
    client.setGeminiApiKey(key);
    if (!isGeminiModelId(client.getState().modelId)) {
      setGeminiPanelStatus('Key saved in this browser. Select Gemini to use it.', false);
      renderLlmUi();
      return;
    }
    setGeminiPanelStatus('Key saved. Checking with Gemini…', false);
    renderLlmUi();
    void ensureLiveLlm().then((ok) => {
      if (ok) {
        setGeminiPanelStatus('Gemini API key verified.', false);
        closeGeminiPanel();
      } else {
        setGeminiPanelStatus(
          client.getState().error || 'Could not verify the Gemini API key.',
          true,
        );
        renderLlmUi();
      }
    });
  });
  geminiForgetBtn.addEventListener('click', () => {
    geminiApiKey = '';
    storeGeminiApiKey('');
    geminiKeyInput.value = '';
    if (llmClient) llmClient.setGeminiApiKey('');
    setGeminiPanelStatus('Key removed from this browser.', false);
    renderLlmUi();
  });
  llmUnloadBtn.addEventListener('click', () => {
    const client = getLlmClient();
    const state = client.getState();
    if (!state.loaded && !state.loading && !state.generating) return;
    client.unload();
    renderLlmUi();
  });
  for (const button of manualEmotionButtons) {
    button.addEventListener('click', () => {
      const emotion = button.dataset.labEmotion as LlmEmotionTag | undefined;
      if (!emotion) return;
      setManualEmotion(manualEmotion === emotion ? null : emotion);
    });
  }
  const attachPocketHooks = (player: PocketWebGpuPlayer): void => {
    player.onStart = () => {
      if (player !== activePocketPlayer() || !talking || ttsMode !== 'loading') return;
      ttsProgressText = '';
      ttsMode = 'playing';
      statusDirty = true;
      if (liveEnabled) renderSttUi();
    };
    player.onEnd = finishTtsSpeech;
  };
  attachPocketHooks(pocketWebGpuPlayer);
  attachPocketHooks(pocketCpuPlayer);
  talkBtn.addEventListener('click', () => {
    if (liveEnabled) stopLiveStt();
    if (talking) {
      talking = false;
      stopTtsSpeech();
      updateToggle(talkBtn, false);
      statusDirty = true;
      return;
    }
    talking = true;
    ttsFallbackNotice = '';
    ttsProgressText = '';
    updateToggle(talkBtn, true);
    statusDirty = true;
    if (activeTtsEngine !== 'off') {
      proceduralTalkActive = false;
      void startMagicSpeech(activeTalkText);
    } else {
      ttsMode = 'off';
      proceduralTalkActive = true;
    }
  });
  blinkBtn.addEventListener('click', () => {
    manualBlinkStart = performance.now();
    manualBlinkFrames = 0;
  });
  resetBtn.addEventListener('click', resetView);
  fpsBtn.addEventListener('click', () => {
    setTargetFps(targetFps === 30 ? 60 : 30);
  });
  updateFpsButton();
  trackFaceBtn.addEventListener('click', () => {
    trackFaceEnabled = !trackFaceEnabled;
    syncCameraRequest();
  });
  copyEmotionBtn.addEventListener('click', () => {
    copyEmotionEnabled = !copyEmotionEnabled;
    if (copyEmotionEnabled) resetEmotionCalibration();
    syncCameraRequest();
  });
  recenterBtn.addEventListener('click', recenterTracking);
  recenterBtn.disabled = true;
  updateToggle(trackFaceBtn, false);
  updateToggle(copyEmotionBtn, false);
}

let labCleanedUp = false;
let gpuWorkersReleased = false;

function releaseGpuWorkers(): void {
  if (gpuWorkersReleased) return;
  gpuWorkersReleased = true;
  sttClient?.dispose();
  sttClient = null;
  llmClient?.dispose();
  llmClient = null;
  pocketWebGpuPlayer.dispose();
  pocketCpuPlayer.dispose();
}

async function cleanup(): Promise<void> {
  if (labCleanedUp) return;
  labCleanedUp = true;
  if (manualEmotionTimeout) {
    window.clearTimeout(manualEmotionTimeout);
    manualEmotionTimeout = 0;
  }
  if (llmUiTimer) {
    window.clearTimeout(llmUiTimer);
    llmUiTimer = 0;
  }
  if (llmUiFrame) {
    cancelAnimationFrame(llmUiFrame);
    llmUiFrame = 0;
  }
  liveEnabled = false;
  livePhase = 'idle';
  liveTurn += 1;
  stopTtsSpeech();
  releaseGpuWorkers();
  stopCamera();
  if (backgroundRaf) cancelAnimationFrame(backgroundRaf);
  disposeBackgroundTexture();
  eyeRecolorTexture?.dispose();
  eyeRecolorTexture = null;
  shellNormalTexture?.dispose();
  shellNormalTexture = null;
  controls?.dispose();
  controls = null;
  faceEngine?.landmarker.close();
  faceEngine = null;
  faceEnginePromise = null;
  try {
    renderer?.dispose();
  } catch (error) {
    console.warn('[lab] Renderer dispose failed.', error);
  }
  renderer = null;
  viewer = null;
}

function applyAvatarAppearance(): void {
  backgroundMode = 'studio';
  backgroundTab = 'studio';
  presetGhostEdges = null;
  backgroundImageUrl = '';
  appearanceRequestToken += 1;
  gradientFrom = '#0b1220';
  gradientTo = '#1d4ed8';
  lightColor = LIGHT_DEFAULTS.color;
  lightIntensity = LIGHT_DEFAULTS.intensity;
  lightBrightness = LIGHT_DEFAULTS.brightness;
  lightX = LIGHT_DEFAULTS.x;
  lightY = LIGHT_DEFAULTS.y;
  lightZ = LIGHT_DEFAULTS.z;
  avatarGhost = normalizeAvatarGhost(avatar.ghost) ?? { ...AVATAR_GHOST_DEFAULTS };

  const background = avatar.background;
  if (background?.mode === 'gradient' && background.from && background.to) {
    backgroundMode = 'gradient';
    backgroundTab = 'gradient';
    gradientFrom = background.from;
    gradientTo = background.to;
  } else if (background?.mode === 'image' && background.url) {
    backgroundMode = 'image';
    backgroundTab = 'image';
  }

  const lighting = avatar.lighting;
  if (lighting) {
    lightColor = lighting.color;
    lightIntensity = clamp(lighting.intensity, 0, 1);
    lightBrightness = clamp(lighting.brightness, 0.55, 1.6);
    lightX = clamp(lighting.x, 0, 100);
    lightY = clamp(lighting.y, 0, 100);
    lightZ = clamp(lighting.z, 0, 100);
  }
  applyAvatarGhost();
}

async function loadAvatar(): Promise<void> {
  try {
    await resolveAvatar();
    // Keep any already-created LLM client in sync in case the user interacted
    // before the manifest finished resolving.
    llmClient?.setSystemPrompt(avatar.llmSystemPrompt);
    configureTtsForAvatar();
    initializeAvatarEngagement();
    progressPill.textContent = 'Loading…';
    loader.hidden = false;
    loaderText.textContent = 'Downloading lightweight avatar…';
    let download = 0;
    let load = 0;
    const updateLoader = (): void => {
      if (download > 0 && download < 1) {
        loaderText.textContent = `Downloading avatar… ${Math.round(download * 100)}%`;
      } else if (load > 0 && load < 1) {
        loaderText.textContent = `Preparing 3D Gaussians… ${Math.round(load * 100)}%`;
      }
    };

    const create = (GaussianSplatRenderer as unknown as { create: RendererCreate }).create;
    const started = performance.now();
    renderer = await create(stage, avatar.url, {
      getChatState: () => (talking ? 'Responding' : 'Idle'),
      getExpressionData: () => currentWeights,
      getNeckPose: () => neckPose,
      getGazeOffset: () => {
        if (cameraOn && copyEmotionEnabled && trackingFace && emotionReady) return null;
        return { yawDeg: followGazeYaw, pitchDeg: followGazePitch };
      },
      backgroundColor: '0x070c14',
      downloadProgress: (value: number) => {
        download = value;
        updateLoader();
      },
      loadProgress: (value: number) => {
        load = value;
        updateLoader();
      },
    });

    installFrameRateLimit(renderer);
    configureScene();
    applyAvatarTransform(avatar.transform ?? cloneAvatarTransform(AVATAR_TRANSFORM_DEFAULTS));
    animStart = performance.now();
    lastFrameAt = animStart;
    const readyMs = Math.round(performance.now() - started);
    loader.hidden = true;
    progressPill.textContent = `Ready in ${(readyMs / 1000).toFixed(1)} s`;
    progressPill.classList.add('lab-pill-ok');
    subtitle.textContent = avatar.subtitle;
    statusDirty = true;
    lastStatusAt = 0;
    applyAvatarAppearance();
    const bgParam = params.get('bg');
    if (bgParam === 'gradient' || bgParam === 'studio') {
      backgroundMode = bgParam;
      backgroundTab = bgParam;
    }
    const fromParam = params.get('from');
    const toParam = params.get('to');
    if (fromParam && /^#[0-9a-f]{6}$/i.test(fromParam)) gradientFrom = fromParam;
    if (toParam && /^#[0-9a-f]{6}$/i.test(toParam)) gradientTo = toParam;
    const lightColorParam = params.get('lightColor');
    if (lightColorParam && /^#[0-9a-f]{6}$/i.test(lightColorParam)) lightColor = lightColorParam;
    const lightIntensityParam = Number(params.get('lightIntensity'));
    if (params.has('lightIntensity') && Number.isFinite(lightIntensityParam)) lightIntensity = clamp(lightIntensityParam, 0, 1);
    const brightnessParam = Number(params.get('brightness'));
    if (params.has('brightness') && Number.isFinite(brightnessParam)) lightBrightness = clamp(brightnessParam, 0.55, 1.6);
    const lightXParam = Number(params.get('lightX'));
    if (params.has('lightX') && Number.isFinite(lightXParam)) lightX = clamp(lightXParam, 0, 100);
    const lightYParam = Number(params.get('lightY'));
    if (params.has('lightY') && Number.isFinite(lightYParam)) lightY = clamp(lightYParam, 0, 100);
    const lightZParam = Number(params.get('lightZ'));
    if (params.has('lightZ') && Number.isFinite(lightZParam)) lightZ = clamp(lightZParam, 0, 100);
    const ghostParam = params.get('ghost');
    const ghostPercent = (key: string): number | null => {
      if (!params.has(key)) return null;
      const value = Number(params.get(key));
      return Number.isFinite(value) ? value / 100 : null;
    };
    const ghostNumber = (key: string): number | null => {
      if (!params.has(key)) return null;
      const value = Number(params.get(key));
      return Number.isFinite(value) ? value : null;
    };
    if (
      ghostParam !== null ||
      params.has('transparency') ||
      params.has('ghostAmount') ||
      params.has('ghostInner') ||
      params.has('ghostFeather')
    ) {
      avatarGhost = normalizeAvatarGhost({
        enabled: ghostParam === null ? avatarGhost.enabled : ghostParam !== '0' && ghostParam !== 'false',
        transparency: ghostPercent('transparency') ?? avatarGhost.transparency,
        edgeAmount: ghostPercent('ghostAmount') ?? avatarGhost.edgeAmount,
        innerRadius: ghostNumber('ghostInner') ?? avatarGhost.innerRadius,
        feather: ghostNumber('ghostFeather') ?? avatarGhost.feather,
      }) ?? avatarGhost;
    }
    applyLighting();
    applyAvatarGhost();
    void renderBackground();
    void applyPresetBackgroundImage();
    (window as unknown as { __gaussianLab?: unknown }).__gaussianLab = {
      renderer,
      controls,
      readyMs,
      avatar: avatarId,
      manifestSource,
      shared: manifestSource === 'share',
      avatars: avatarManifest.avatars.map((item) => ({
        id: item.id,
        label: item.label ?? item.id,
        subtitle: item.subtitle,
        url: manifestSource === 'share' && item.id === avatarId ? avatar.url : resolvePublicUrl(item.url),
        background: item.background ?? null,
        lighting: item.lighting ?? null,
        transform: item.transform ?? null,
        ghost: item.ghost ?? null,
        talkText: item.talkText ?? null,
        llmSystemPrompt: item.llmSystemPrompt ?? null,
        voiceFx: item.voiceFx ?? null,
        voiceFxParams: item.voiceFxParams ?? null,
        tts: item.tts ?? null,
        likes: item.likes ?? 0,
        visitors: item.visitors ?? 0,
        views: item.views ?? 0,
      })),
      getAvatarEngagement: () => ({
        likes: likeCount,
        liked: likedByVisitor,
        visible: !likeBtn.hidden,
      }),
      pocketVoices: avatarManifest.pocketVoices,
      getExpressionData: () => ({ ...currentWeights }),
      getGhost: () => ({
        ...cloneAvatarGhost(avatarGhost),
        shaderInstalled: Boolean(viewer?.splatMesh?.material?.vertexShader.includes('uAvatarGhostEnabled')),
      }),
      getShellCulling: () => ({
        enabled: effectiveShellCullThreshold() > -0.999,
        threshold: effectiveShellCullThreshold(),
        configuredThreshold: shellCullThreshold,
        alphaBoost: shellCullAlphaBoost,
        shaderInstalled: Boolean(viewer?.splatMesh?.material?.vertexShader.includes('uShellCullThreshold')),
      }),
      setShellCulling: (value: unknown) => {
        if (value === false || value === 'off' || value === 0) shellCullThreshold = -1;
        else if (value === true || value === 'on') shellCullThreshold = DEFAULT_SHELL_CULL_THRESHOLD;
        else {
          const parsed = Number(value);
          if (Number.isFinite(parsed)) shellCullThreshold = Math.max(-1, Math.min(0.9, parsed));
        }
        applyShellCulling();
        return {
          enabled: effectiveShellCullThreshold() > -0.999,
          threshold: effectiveShellCullThreshold(),
          configuredThreshold: shellCullThreshold,
        };
      },
      setShellAlphaBoost: (value: unknown) => {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) shellCullAlphaBoost = Math.max(1, Math.min(4, parsed));
        applyShellCulling();
        return shellCullAlphaBoost;
      },
      getSttState: () => ({ ...sttState, ...(sttClient?.getState() ?? {}) }),
      startLiveStt,
      stopLiveStt,
      getLiveState: () => ({
        enabled: liveEnabled,
        phase: livePhase,
        turn: liveTurn,
        lastUtterance: liveLastUtterance,
        lastReply: liveLastReply,
        emotion: liveEmotion,
        emotionHistory: [...liveEmotionHistory],
        ttsStreamActive: Boolean(liveTtsStream),
        bargeIn: LIVE_BARGE_IN,
      }),
      getLlmState: () => ({ ...llmState, ...(llmClient?.getState() ?? {}) }),
      loadLlmModel: async (modelId: unknown) => {
        const client = getLlmClient();
        if (typeof modelId === 'string' && isLlmModelId(modelId)) {
          const current = client.getState();
          if (current.loading || current.generating) return current;
          if (current.modelId !== modelId) {
            if (current.loaded) client.unload();
            client.setModel(modelId);
          }
        }
        await client.load();
        return client.getState();
      },
      unloadLlmModel: () => {
        llmClient?.unload();
        renderLlmUi();
      },
      setGeminiApiKey: (key: unknown) => {
        geminiApiKey = typeof key === 'string' ? key.trim() : '';
        storeGeminiApiKey(geminiApiKey);
        if (llmClient) llmClient.setGeminiApiKey(geminiApiKey);
        geminiKeyInput.value = geminiApiKey;
        renderLlmUi();
        return Boolean(geminiApiKey);
      },
      sendLlmMessage: (text: unknown) => getLlmClient().generate(String(text ?? '')),
      cancelLlmGeneration: () => llmClient?.cancelGeneration() ?? Promise.resolve(),
      clearLlmMessages: () => {
        llmClient?.clearMessages();
        renderLlmUi();
      },
      getRenderStats,
      getPerfStats,
      setTargetFps: (fps: unknown) => {
        const numeric = Number(fps);
        if (Number.isFinite(numeric)) setTargetFps(numeric);
        return targetFps;
      },
      getNeckPose: () => neckPose,
      getHeadRotation: () => ({
        yaw: manualHeadYaw,
        pitch: manualHeadPitch,
        targetYaw: manualHeadYawTarget,
        targetPitch: manualHeadPitchTarget,
      }),
      getAvatarTransform: () => cloneAvatarTransform(avatarTransform),
      setAvatarTransform: (transform: unknown) => {
        const normalized = normalizeAvatarTransform(transform);
        if (!normalized) return null;
        applyAvatarTransform(normalized);
        return cloneAvatarTransform(avatarTransform);
      },
      configurePreviewTts: (tts: unknown, pocketVoices?: unknown) => {
        if (talking) {
          talking = false;
          stopTtsSpeech();
          updateToggle(talkBtn, false);
          statusDirty = true;
        }
        const normalized = normalizeAvatarTts(tts) ?? { engine: 'off' as const, voice: '' };
        const voices = normalizePocketVoices(pocketVoices);
        configureTtsForAvatar({ tts: normalized, pocketVoices: voices });
        return {
          engine: activeTtsEngine,
          voice: activeTtsVoice,
          voiceFx: activeVoiceFx,
          voiceFxParams: activeVoiceFxParams ? { ...activeVoiceFxParams } : null,
          clonedVoice: clonedVoiceAsset ? { ...clonedVoiceAsset } : null,
          source: ttsSource,
        };
      },
      testTtsVoice: async (text?: unknown) => {
        const spokenText = typeof text === 'string' && text.trim() ? text.trim() : activeTalkText;
        if (talking) {
          talking = false;
          stopTtsSpeech();
          updateToggle(talkBtn, false);
        }
        if (activeTtsEngine === 'off') {
          return { ok: false, fallbackNotice: 'TTS is off', engine: activeTtsEngine, voice: activeTtsVoice };
        }
        talking = true;
        ttsFallbackNotice = '';
        ttsProgressText = '';
        proceduralTalkActive = false;
        updateToggle(talkBtn, true);
        statusDirty = true;
        await startMagicSpeech(spokenText);
        const failed = Boolean(ttsFallbackNotice);
        if (failed) {
          talking = false;
          stopTtsSpeech();
          updateToggle(talkBtn, false);
          statusDirty = true;
        }
        return {
          ok: !failed,
          engine: activeTtsEngine,
          voice: activeTtsVoice,
          voiceLabel: activeVoiceLabel(),
          clonedVoice: clonedVoiceAsset ? { ...clonedVoiceAsset } : null,
          fallbackNotice: ttsFallbackNotice,
          mode: ttsMode,
          backend: activePocketPlayer().getBackend(),
          model: activeTtsEngine === 'pocket-cpu' ? 'pocket-tts-cpu' : 'pocket-tts-webgpu',
        };
      },
      stopTtsVoice: () => {
        if (!talking) return;
        talking = false;
        stopTtsSpeech();
        updateToggle(talkBtn, false);
        statusDirty = true;
      },
      getTtsState: () => ({
        configuredEngine: activeTtsEngine,
        activeEngine: activeTtsEngine,
        configuredVoice: activeTtsVoice,
        voice: activeTtsVoice,
        voiceFx: activeVoiceFx,
        voiceFxParams: activeVoiceFxParams ? { ...activeVoiceFxParams } : null,
        text: activeTalkText,
        clonedVoice: clonedVoiceAsset ? { ...clonedVoiceAsset } : null,
        ttsSource,
        mode: ttsMode,
        talking,
        progressText: ttsProgressText,
        fallbackNotice: ttsFallbackNotice,
        pocketWebGpu: pocketWebGpuPlayer.getDebugState(),
        pocketCpu: pocketCpuPlayer.getDebugState(),
        pocket: activePocketPlayer().getDebugState(),
      }),
      getLastTtsAudio: () => activePocketPlayer().getLastAudio(),
      isTracking: () => cameraOn && trackFaceEnabled && trackingFace && trackingReady,
      isCopyingEmotion: () => cameraOn && copyEmotionEnabled && trackingFace && emotionReady,
      recenterTracking,
      getTrackingState: () => ({
        tracking: cameraOn && trackFaceEnabled && trackingFace && trackingReady,
        trackFace: trackFaceEnabled,
        copyEmotion: copyEmotionEnabled,
        emotionActive: cameraOn && trackingFace && emotionReady && copyEmotionEnabled,
        emotionReady,
        calibrating: cameraOn && !trackingReady,
        emotionCalibrating: cameraOn && copyEmotionEnabled && !emotionReady,
        cameraOn,
        cameraStarting,
        faceDetected: trackingFace,
        faceSampleValid,
        recenterEnabled: !recenterBtn.disabled,
        face: { ...faceSmooth },
        baseline: { ...faceBaseline },
        offset: {
          x: faceSmooth.x - faceBaseline.x,
          y: faceSmooth.y - faceBaseline.y,
        },
        gaze: { yawDeg: followGazeYaw, pitchDeg: followGazePitch },
        head: { yaw: followHeadYaw, pitch: followHeadPitch },
        copyHead: { yaw: copyHeadYaw, pitch: copyHeadPitch, roll: copyHeadRoll },
        pose: { ...poseSmooth },
        poseBaseline: { ...poseBaseline },
        delegate: faceEngine?.delegate ?? null,
        detectErrors: detectErrorCount,
        detectError: detectErrorMessage,
        video: {
          readyState: video.readyState,
          width: video.videoWidth,
          height: video.videoHeight,
          paused: video.paused,
        },
      }),
      getBackground: () => ({
        mode: backgroundMode,
        tab: backgroundTab,
        from: gradientFrom,
        to: gradientTo,
        ghost: presetGhostEdges ? { ...presetGhostEdges } : null,
        hasSceneBackground: Boolean(viewer?.threeScene?.background),
        textureReady: Boolean(backgroundTexture),
      }),
      getLighting: () => ({
        color: lightColor,
        intensity: lightIntensity,
        brightness: lightBrightness,
        x: lightX,
        y: lightY,
        z: lightZ,
        canvasFilter: viewer?.renderer.domElement.style.filter ?? '',
        shaderLighting: Boolean(viewer?.splatMesh?.material?.vertexShader.includes('uLightIntensity')),
      }),
      startCameraStream,
      stopCamera,
      setSceneAppearance: async (background: unknown, lighting: unknown, ghost?: unknown) => {
        await setSceneAppearance(
          background as AvatarBackgroundPreset | null,
          lighting as AvatarLightingPreset | null,
          ghost,
        );
        return {
          background: {
            mode: backgroundMode,
            tab: backgroundTab,
            from: gradientFrom,
            to: gradientTo,
            ghost: presetGhostEdges ? { ...presetGhostEdges } : null,
            hasSceneBackground: Boolean(viewer?.threeScene?.background),
            textureReady: Boolean(backgroundTexture),
          },
          lighting: {
            color: lightColor,
            intensity: lightIntensity,
            brightness: lightBrightness,
            x: lightX,
            y: lightY,
            z: lightZ,
          },
          ghost: { ...cloneAvatarGhost(avatarGhost) },
        };
      },
      setAvatarGhost: (ghost: unknown) => {
        const normalized = normalizeAvatarGhost(ghost);
        if (!normalized) return null;
        avatarGhost = normalized;
        applyAvatarGhost();
        return cloneAvatarGhost(avatarGhost);
      },
    };
  } catch (error) {
    if (error instanceof SharedAvatarLinkError) {
      loader.hidden = true;
      progressPill.textContent = 'Link unavailable';
      progressPill.classList.add('lab-pill-error');
      subtitle.textContent = 'Private avatar unavailable';
      setStatus('This private avatar link is invalid or has been revoked.', true);
      setError('This private avatar link is invalid or has been revoked. Ask the owner for a new link.');
      return;
    }
    console.error('[lab] Failed to initialize the Gaussian renderer.', error);
    loader.hidden = true;
    progressPill.textContent = 'Renderer failed';
    progressPill.classList.add('lab-pill-error');
    const message = error instanceof Error ? error.message : String(error);
    subtitle.textContent = message;
    setStatus('The Gaussian renderer could not start.', true);
    setError(
      'Could not start the WebGL2 Gaussian renderer. Check that WebGL2 is enabled and that ' +
        `${avatar.url} is reachable. Details: ${message}`,
    );
  }
}

populateLlmModels();
bindControls();
renderSttUi();
renderLlmUi();
if (isGeminiModelId(llmState.modelId) && !geminiApiKey) {
  openGeminiPanel('Paste your free Gemini API key to use Gemini.');
}
updateFpsButton();
setupPerfOverlay();
window.addEventListener('beforeunload', () => {
  // Start releasing GPU-backed Workers before the page goes away; full DOM
  // and renderer teardown still happens on pagehide.
  releaseGpuWorkers();
});
window.addEventListener('pagehide', () => {
  void cleanup();
});
void loadAvatar();
