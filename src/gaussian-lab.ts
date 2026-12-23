import '@fontsource-variable/inter';
import {
  GaussianSplatRenderer,
  SceneRevealMode,
  type GaussianSplatRendererOptions,
} from '@myned-ai/gsplat-flame-avatar-renderer';
import {
  CanvasTexture,
  Group,
  LinearFilter,
  SRGBColorSpace,
  PerspectiveCamera,
  Vector3,
  type Scene,
  type WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { AvatarFaceEngine, FaceTarget } from './lib/avatarTracking';
import {
  drawStudioBackdrop,
  normalizeGhostEdges,
  renderBackgroundImageLayer,
  type GhostEdgeSettings,
} from './backgroundGhost';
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
  background?: AvatarBackgroundPreset;
  lighting?: AvatarLightingPreset;
}

interface AvatarManifest {
  default: string;
  avatars: AvatarManifestEntry[];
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
};

const BASE_URL = new URL(import.meta.env.BASE_URL, window.location.href);
const resolvePublicUrl = (path: string): string =>
  /^https?:\/\//i.test(path) ? path : new URL(path.replace(/^\//, ''), BASE_URL).href;

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim();
let manifestSource: 'static' | 'supabase' = 'static';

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

function normalizeManifestEntry(value: unknown): AvatarManifestEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || typeof raw.url !== 'string' || typeof raw.subtitle !== 'string') return null;
  const background = normalizeBackgroundPreset(raw.background);
  const lighting = normalizeLightingPreset(raw.lighting);
  return {
    id: raw.id,
    label: typeof raw.label === 'string' ? raw.label : undefined,
    url: raw.url,
    subtitle: raw.subtitle,
    ...(background ? { background } : {}),
    ...(lighting ? { lighting } : {}),
  };
}

function normalizeManifest(data: unknown): AvatarManifest | null {
  if (!data || typeof data !== 'object') return null;
  const raw = data as { default?: unknown; avatars?: unknown };
  const avatars = Array.isArray(raw.avatars)
    ? raw.avatars.map(normalizeManifestEntry).filter((entry): entry is AvatarManifestEntry => entry !== null)
    : [];
  if (avatars.length === 0) return null;
  const defaultId =
    typeof raw.default === 'string' && avatars.some((entry) => entry.id === raw.default)
      ? raw.default
      : avatars[0].id;
  return { default: defaultId, avatars };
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
const FACE_TARGET_SMOOTHING = 0.3;
const FACE_FOLLOW_DEADZONE = 0.012;
const FACE_FOLLOW_FULL_X = 0.14;
const FACE_FOLLOW_FULL_Y = 0.12;
const GAZE_MAX_YAW_DEG = 18;
const GAZE_MAX_PITCH_DEG = 12;
const HEAD_FOLLOW_YAW = 0.11;
const HEAD_FOLLOW_PITCH = 0.07;
const FOLLOW_SMOOTHING = 8;

/* ------------------------------------------------------------------- types */

interface SplatUniform {
  value: Vector3 | number;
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
    updateVisibleRegionFadeDistance?: (mode: SceneRevealMode) => void;
    material?: SplatMaterialLike;
  };
  gaussianSplatCount?: number;
  currentFPS?: number;
}

interface GazeOffset {
  yawDeg: number;
  pitchDeg: number;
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
const splatsPill = need<HTMLSpanElement>('lab-splats');
const loader = need<HTMLDivElement>('lab-loader');
const loaderText = need<HTMLSpanElement>('lab-loader-text');
const errorBox = need<HTMLDivElement>('lab-error');
const preview = need<HTMLDivElement>('lab-preview');
const video = need<HTMLVideoElement>('lab-camera');
const previewState = need<HTMLSpanElement>('lab-preview-state');
const statusEl = need<HTMLDivElement>('lab-status');
const cameraBtn = need<HTMLButtonElement>('lab-camera-btn');
const recenterBtn = need<HTMLButtonElement>('lab-recenter-btn');
const idleBtn = need<HTMLButtonElement>('lab-idle-btn');
const smileBtn = need<HTMLButtonElement>('lab-smile-btn');
const talkBtn = need<HTMLButtonElement>('lab-talk-btn');
const blinkBtn = need<HTMLButtonElement>('lab-blink-btn');
const resetBtn = need<HTMLButtonElement>('lab-reset-btn');
const watermark = need<HTMLDivElement>('lab-watermark');
const root = need<HTMLDivElement>('lab-root');
const bgBtn = need<HTMLButtonElement>('lab-bg-btn');
const bgPanel = need<HTMLDivElement>('lab-bg-panel');
const bgClose = need<HTMLButtonElement>('lab-bg-close');
const bgTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('#lab-bg-panel .lab-bg-tab'));
const bgGradientSection = need<HTMLDivElement>('lab-bg-gradient');
const bgImageSection = need<HTMLDivElement>('lab-bg-image');
const bgFrom = need<HTMLInputElement>('lab-bg-from');
const bgTo = need<HTMLInputElement>('lab-bg-to');
const bgSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>('.lab-swatch'));
const bgFile = need<HTMLInputElement>('lab-bg-file');
const bgFileName = need<HTMLSpanElement>('lab-bg-file-name');
const lightOverlayHighlight = need<HTMLDivElement>('lab-light-highlight');
const lightOverlayShadow = need<HTMLDivElement>('lab-light-shadow');
const lightBtn = need<HTMLButtonElement>('lab-light-btn');
const lightPanel = need<HTMLDivElement>('lab-light-panel');
const lightClose = need<HTMLButtonElement>('lab-light-close');
const lightSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>('.lab-light-swatch'));
const lightColorInput = need<HTMLInputElement>('lab-light-color');
const lightBrightnessInput = need<HTMLInputElement>('lab-light-brightness');
const lightIntensityInput = need<HTMLInputElement>('lab-light-intensity');
const lightXInput = need<HTMLInputElement>('lab-light-x');
const lightYInput = need<HTMLInputElement>('lab-light-y');
const lightZInput = need<HTMLInputElement>('lab-light-z');
const lightBrightnessOut = need<HTMLOutputElement>('lab-light-brightness-val');
const lightIntensityOut = need<HTMLOutputElement>('lab-light-intensity-val');
const lightXOut = need<HTMLOutputElement>('lab-light-x-val');
const lightYOut = need<HTMLOutputElement>('lab-light-y-val');
const lightZOut = need<HTMLOutputElement>('lab-light-z-val');
const lightResetBtn = need<HTMLButtonElement>('lab-light-reset');

const params = new URLSearchParams(window.location.search);
const EMBEDDED = params.get('embed') === '1';
if (EMBEDDED) root.classList.add('is-embedded');
let avatarManifest: AvatarManifest = FALLBACK_MANIFEST;
let avatarId = FALLBACK_MANIFEST.default;
let avatar: AvatarManifestEntry = {
  ...FALLBACK_MANIFEST.avatars[0],
  url: resolvePublicUrl(FALLBACK_MANIFEST.avatars[0].url),
};
watermark.hidden = false;

async function resolveAvatar(): Promise<void> {
  const manifest = await loadAvatarManifest();
  avatarManifest = manifest;
  const requestedId = params.get('avatar');
  const previewUrl = EMBEDDED ? params.get('previewUrl') : null;
  if (previewUrl) {
    // Admin scene editor: preview the exact row URL (including unpublished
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
  subtitle.textContent = avatar.subtitle;
  document.title = avatar.label ? `Gaussian Avatar Lab — ${avatar.label}` : 'Gaussian Avatar Lab — 3DGS';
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

const currentWeights = zeroWeights();
let neckPose: Record<string, [number, number, number]> | null = null;

let idleMotion = true;
let smiling = false;
let talking = false;
let smileLevel = 0;
let talkLevel = 0;
let manualBlinkStart: number | null = null;
let manualBlinkFrames = 0;

let cameraOn = false;
let cameraStarting = false;
let cameraLoopHandle = 0;
let cameraStream: MediaStream | null = null;
let faceEngine: AvatarFaceEngine | null = null;
let faceEnginePromise: Promise<AvatarFaceEngine> | null = null;
let trackingModule: TrackingModule | null = null;
let cameraError: string | null = null;

let trackingFace = false;
let trackingReady = false;
let lastFaceAt = 0;
let lastVideoTime = -1;
let lastDetectAt = 0;

let faceSampleValid = false;
let calibrationCount = 0;
let calibrationStartAt = 0;
const faceCalibrationSum: FaceTarget = { x: 0.5, y: 0.5, scale: 0.3 };
const faceBaseline: FaceTarget = { x: 0.5, y: 0.5, scale: 0.3 };
const faceSmooth: FaceTarget = { x: 0.5, y: 0.5, scale: 0.3 };
let followGazeYaw = 0;
let followGazePitch = 0;
let followHeadYaw = 0;
let followHeadPitch = 0;
let recenterNoticeUntil = 0;

let animStart = performance.now();
let lastFrameAt = animStart;
let lastStatusAt = 0;
let statusDirty = true;

type BackgroundMode = 'studio' | 'gradient' | 'image';
let backgroundMode: BackgroundMode = 'studio';
let backgroundTab: BackgroundMode = 'studio';
let gradientFrom = '#0b1220';
let gradientTo = '#1d4ed8';
let uploadedImage: HTMLImageElement | null = null;
let backgroundImageUrl = '';
let presetGhostEdges: GhostEdgeSettings | null = null;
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

function resetCalibration(): void {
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

function resetFollow(): void {
  followGazeYaw = 0;
  followGazePitch = 0;
  followHeadYaw = 0;
  followHeadPitch = 0;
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

/* ------------------------------------------------------------- face engine */

async function ensureFaceEngine(): Promise<AvatarFaceEngine> {
  if (faceEngine) return faceEngine;
  if (!faceEnginePromise) {
    // Load MediaPipe + its WASM/model only when the camera is first started.
    faceEnginePromise = import('./lib/avatarTracking')
      .then(async (module) => {
        trackingModule = module;
        const engine = await module.createAvatarFaceEngine();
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

function stopCameraLoop(): void {
  if (cameraLoopHandle) {
    cancelAnimationFrame(cameraLoopHandle);
    cameraLoopHandle = 0;
  }
}

function stopCamera(): void {
  cameraOn = false;
  cameraStarting = false;
  cameraError = null;
  stopCameraLoop();
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) track.stop();
    cameraStream = null;
  }
  video.pause();
  video.srcObject = null;
  preview.hidden = true;
  preview.classList.remove('is-tracking');
  cameraBtn.textContent = 'Start camera';
  cameraBtn.disabled = false;
  updateToggle(cameraBtn, false);
  resetCalibration();
  resetFollow();
  recenterBtn.disabled = true;
  statusDirty = true;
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
  const step = (now: number): void => {
    if (!cameraOn) return;
    cameraLoopHandle = requestAnimationFrame(step);
    const engine = faceEngine;
    const tracker = trackingModule;
    if (!engine || !tracker || video.readyState < 2 || video.videoWidth === 0) return;
    if (now - lastDetectAt < 30 || video.currentTime === lastVideoTime) return;
    lastDetectAt = now;
    lastVideoTime = video.currentTime;

    let frame = null;
    try {
      frame = tracker.detectAvatarFace(engine.landmarker, video, now);
    } catch (error) {
      console.warn('[lab] Face detection failed on a frame.', error);
      return;
    }

    if (!frame) {
      if (trackingFace && now - lastFaceAt > 350) {
        trackingFace = false;
        faceSampleValid = false;
        if (!trackingReady) resetCalibration();
        statusDirty = true;
      }
      return;
    }

    trackingFace = true;
    lastFaceAt = now;
    const target = frame.target;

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
      return;
    }

    if (!faceSampleValid) {
      faceSmooth.x = target.x;
      faceSmooth.y = target.y;
      faceSmooth.scale = target.scale;
      faceSampleValid = true;
    } else {
      faceSmooth.x += (target.x - faceSmooth.x) * FACE_TARGET_SMOOTHING;
      faceSmooth.y += (target.y - faceSmooth.y) * FACE_TARGET_SMOOTHING;
      faceSmooth.scale += (target.scale - faceSmooth.scale) * FACE_TARGET_SMOOTHING;
    }
  };
  cameraLoopHandle = requestAnimationFrame(step);
}

async function startCamera(): Promise<void> {
  if (cameraStarting) return;
  if (cameraOn) {
    stopCamera();
    return;
  }
  clearError();
  cameraStarting = true;
  cameraError = null;
  resetCalibration();
  resetFollow();
  recenterBtn.disabled = true;
  cameraBtn.disabled = true;
  cameraBtn.textContent = 'Starting…';
  statusDirty = true;

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera access is not available in this browser.');
    }
    const streamPromise = navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: 'user',
        width: { ideal: 640 },
        height: { ideal: 480 },
        frameRate: { ideal: 30, max: 30 },
      },
    });

    cameraBtn.textContent = 'Loading tracker…';
    const [streamResult, engineResult] = await Promise.allSettled([streamPromise, ensureFaceEngine()]);
    if (streamResult.status === 'rejected') throw streamResult.reason;
    const stream = streamResult.value;
    if (engineResult.status === 'rejected') {
      for (const track of stream.getTracks()) track.stop();
      throw engineResult.reason;
    }
    const engine = engineResult.value;

    cameraStream = stream;
    video.srcObject = stream;
    await video.play();
    faceEngine = engine;
    preview.hidden = false;
    cameraOn = true;
    cameraStarting = false;
    lastVideoTime = -1;
    lastDetectAt = 0;
    lastFaceAt = performance.now();
    cameraBtn.disabled = false;
    recenterBtn.disabled = false;
    cameraBtn.textContent = 'Stop camera';
    updateToggle(cameraBtn, true);
    statusDirty = true;
    startCameraLoop();
  } catch (error) {
    cameraStarting = false;
    cameraOn = false;
    if (cameraStream) {
      for (const track of cameraStream.getTracks()) track.stop();
      cameraStream = null;
    }
    video.pause();
    video.srcObject = null;
    cameraError = describeCameraError(error);
    cameraBtn.disabled = false;
    recenterBtn.disabled = true;
    cameraBtn.textContent = 'Start camera';
    updateToggle(cameraBtn, false);
    preview.hidden = true;
    statusDirty = true;
    console.warn('[lab] Camera tracking could not start.', error);
  }
}

/* -------------------------------------------------------------- frame loop */

function updateAnimation(now: number): void {
  const dt = Math.min(0.1, Math.max(0.001, (now - lastFrameAt) / 1000));
  lastFrameAt = now;
  const t = (now - animStart) / 1000;

  smileLevel += ((smiling ? 1 : 0) - smileLevel) * (1 - Math.exp(-dt * 8));
  talkLevel += ((talking ? 1 : 0) - talkLevel) * (1 - Math.exp(-dt * 8));

  const target = zeroWeights();

  // Camera tracking only drives eyes + slight head follow (step 5); facial
  // expressions stay manual.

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

  // 2) Smile overlay.
  if (smileLevel > 0.001) {
    target.mouthSmileLeft = Math.max(target.mouthSmileLeft, 1.0 * smileLevel);
    target.mouthSmileRight = Math.max(target.mouthSmileRight, 1.0 * smileLevel);
    target.cheekSquintLeft = Math.max(target.cheekSquintLeft, 0.75 * smileLevel);
    target.cheekSquintRight = Math.max(target.cheekSquintRight, 0.75 * smileLevel);
    target.eyeSquintLeft = Math.max(target.eyeSquintLeft, 0.45 * smileLevel);
    target.eyeSquintRight = Math.max(target.eyeSquintRight, 0.45 * smileLevel);
    target.mouthDimpleLeft = Math.max(target.mouthDimpleLeft, 0.4 * smileLevel);
    target.mouthDimpleRight = Math.max(target.mouthDimpleRight, 0.4 * smileLevel);
    target.mouthUpperUpLeft = Math.max(target.mouthUpperUpLeft, 0.3 * smileLevel);
    target.mouthUpperUpRight = Math.max(target.mouthUpperUpRight, 0.3 * smileLevel);
    target.mouthStretchLeft = Math.max(target.mouthStretchLeft, 0.2 * smileLevel);
    target.mouthStretchRight = Math.max(target.mouthStretchRight, 0.2 * smileLevel);
  }

  // 3) Procedural talking overlay.
  if (talkLevel > 0.001) applyProceduralTalk(t, target, talkLevel);

  // Smooth every channel so button toggles never pop.
  const blend = 1 - Math.exp(-dt * 18);
  for (const name of ARKIT_NAMES) {
    currentWeights[name] = clamp(currentWeights[name] + (target[name] - currentWeights[name]) * blend, 0, 1);
  }

  // 4) Follow the user's face position with eyes + a slight head turn.
  const followActive = cameraOn && trackingFace && trackingReady && faceSampleValid;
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

  // 5) Neck / head pose.
  let yaw = followHeadYaw;
  let pitch = followHeadPitch;
  let roll = 0;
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
    neckLower: [pitch * 0.34, yaw * 0.34, roll * 0.3],
    neckUpper: [pitch * 0.34, yaw * 0.34, roll * 0.3],
    head: [pitch * 0.32, yaw * 0.32, roll * 0.4],
  };

  // 6) Camera orbit damping.
  controls?.update();
  recenterBtn.disabled = !cameraOn || !trackingReady;

  // 7) HUD.
  if (cameraOn) {
    const tracking = trackingFace && trackingReady;
    preview.classList.toggle('is-tracking', tracking);
    if (!trackingFace) {
      previewState.textContent = 'No face';
    } else if (!trackingReady) {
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
        text = 'Searching for a face — center your face in the camera preview.';
      } else if (!trackingReady) {
        text = 'Hold still — centering on your face…';
      } else {
        const delegate = faceEngine?.delegate ?? 'GPU';
        const recentered = now < recenterNoticeUntil ? ' · recentered' : '';
        text = `Camera following your face · ${delegate} tracker · eyes + slight head follow${recentered}${talking ? ' · talking' : ''}${smiling ? ' · smiling' : ''}`;
      }
    } else {
      const bits: string[] = ['Idle motion ' + (idleMotion ? 'on' : 'off')];
      if (smiling) bits.push('smiling');
      if (talking) bits.push('talking');
      bits.push('drag to orbit · start camera to follow your face');
      text = bits.join(' · ');
    }
    if (statusEl.textContent !== text) statusEl.textContent = text;
    statusEl.classList.toggle('is-error', Boolean(cameraError));
  }
}

function frame(now: number): void {
  updateAnimation(now);
  requestAnimationFrame(frame);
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
    bgFileName.textContent = background.ghost?.enabled
      ? 'Preset background image (ghost edges)'
      : 'Preset background image';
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
 * Applies a live appearance preview from the admin scene editor (embedded
 * iframe). Does not persist anything — only updates the current lab scene.
 */
async function setSceneAppearance(
  background: AvatarBackgroundPreset | null,
  lighting: AvatarLightingPreset | null,
): Promise<void> {
  const token = ++appearanceRequestToken;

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
      bgFileName.textContent = presetGhostEdges?.enabled
        ? 'Preset background image (ghost edges)'
        : 'Preset background image';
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
  bgTabs.forEach((tab) => {
    const active = tab.dataset.bg === backgroundTab;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  bgGradientSection.hidden = backgroundTab !== 'gradient';
  bgImageSection.hidden = backgroundTab !== 'image';
  bgSwatches.forEach((swatch) => {
    const match = swatch.dataset.from?.toLowerCase() === gradientFrom.toLowerCase()
      && swatch.dataset.to?.toLowerCase() === gradientTo.toLowerCase();
    swatch.classList.toggle('is-active', match);
  });
  if (document.activeElement !== bgFrom) bgFrom.value = gradientFrom;
  if (document.activeElement !== bgTo) bgTo.value = gradientTo;
  updateToggle(bgBtn, backgroundMode !== 'studio');
  bgBtn.setAttribute('aria-expanded', bgPanel.hidden ? 'false' : 'true');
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

function selectBackgroundTab(tab: BackgroundMode): void {
  backgroundTab = tab;
  if (tab === 'image') {
    updateBackgroundUI();
    if (uploadedImage) {
      backgroundMode = 'image';
      void renderBackground();
    }
    return;
  }
  backgroundMode = tab;
  void renderBackground();
}

function closeBackgroundPanel(): void {
  bgPanel.hidden = true;
  updateBackgroundUI();
}

function bindBackgroundControls(): void {
  bgBtn.addEventListener('click', () => {
    bgPanel.hidden = !bgPanel.hidden;
    if (!bgPanel.hidden) {
      if (!lightPanel.hidden) {
        lightPanel.hidden = true;
        updateLightingUI();
      }
      backgroundTab = backgroundMode === 'image' && !uploadedImage ? 'image' : backgroundMode;
    }
    updateBackgroundUI();
  });
  bgClose.addEventListener('click', closeBackgroundPanel);
  bgTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      selectBackgroundTab((tab.dataset.bg ?? 'studio') as BackgroundMode);
    });
  });
  bgSwatches.forEach((swatch) => {
    swatch.addEventListener('click', () => {
      gradientFrom = swatch.dataset.from ?? '#0b1220';
      gradientTo = swatch.dataset.to ?? '#1d4ed8';
      backgroundTab = 'gradient';
      backgroundMode = 'gradient';
      updateBackgroundUI();
      scheduleBackgroundRender();
    });
  });
  bgFrom.addEventListener('input', () => {
    gradientFrom = bgFrom.value;
    backgroundTab = 'gradient';
    backgroundMode = 'gradient';
    updateBackgroundUI();
    scheduleBackgroundRender();
  });
  bgTo.addEventListener('input', () => {
    gradientTo = bgTo.value;
    backgroundTab = 'gradient';
    backgroundMode = 'gradient';
    updateBackgroundUI();
    scheduleBackgroundRender();
  });
  bgFile.addEventListener('change', () => {
    const file = bgFile.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      bgFileName.textContent = 'Please choose an image file (PNG, JPG or WebP).';
      return;
    }
    const objectUrl = URL.createObjectURL(file);
    const token = ++appearanceRequestToken;
    void loadImageElement(objectUrl)
      .then((img) => {
        URL.revokeObjectURL(objectUrl);
        if (token !== appearanceRequestToken) return;
        uploadedImage = img;
        backgroundImageUrl = '';
        presetGhostEdges = null;
        bgFileName.textContent = file.name;
        backgroundTab = 'image';
        backgroundMode = 'image';
        void renderBackground();
      })
      .catch((error: unknown) => {
        URL.revokeObjectURL(objectUrl);
        console.warn('[lab] Background image could not be loaded.', error);
        bgFileName.textContent = 'That image could not be loaded. Try PNG, JPG or WebP.';
      });
  });
  document.addEventListener('pointerdown', (event) => {
    if (bgPanel.hidden) return;
    const target = event.target as Node | null;
    if (target && !bgPanel.contains(target) && !bgBtn.contains(target)) closeBackgroundPanel();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!bgPanel.hidden) closeBackgroundPanel();
    if (!lightPanel.hidden) closeLightPanel();
  });
  window.addEventListener('resize', () => {
    if (backgroundMode !== 'studio') scheduleBackgroundRender();
  });
  updateBackgroundUI();
}

/* --------------------------------------------------------------- lighting */

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  if (value.length !== 6) return [255, 255, 255];
  const num = Number.parseInt(value, 16);
  if (!Number.isFinite(num)) return [255, 255, 255];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function lightingModified(): boolean {
  return lightColor.toLowerCase() !== LIGHT_DEFAULTS.color
    || Math.abs(lightIntensity - LIGHT_DEFAULTS.intensity) > 0.004
    || Math.abs(lightBrightness - LIGHT_DEFAULTS.brightness) > 0.004
    || Math.round(lightX) !== LIGHT_DEFAULTS.x
    || Math.round(lightY) !== LIGHT_DEFAULTS.y
    || Math.round(lightZ) !== LIGHT_DEFAULTS.z;
}

function updateLightingUI(): void {
  lightBrightnessOut.textContent = `${Math.round(lightBrightness * 100)}%`;
  lightIntensityOut.textContent = `${Math.round(lightIntensity * 100)}%`;
  lightXOut.textContent = `${Math.round(lightX)}%`;
  lightYOut.textContent = `${Math.round(lightY)}%`;
  lightZOut.textContent = `${Math.round(lightZ)}%`;
  if (document.activeElement !== lightBrightnessInput) lightBrightnessInput.value = String(lightBrightness);
  if (document.activeElement !== lightIntensityInput) lightIntensityInput.value = String(lightIntensity);
  if (document.activeElement !== lightXInput) lightXInput.value = String(lightX);
  if (document.activeElement !== lightYInput) lightYInput.value = String(lightY);
  if (document.activeElement !== lightZInput) lightZInput.value = String(lightZ);
  if (document.activeElement !== lightColorInput) lightColorInput.value = lightColor;
  lightSwatches.forEach((swatch) => {
    swatch.classList.toggle('is-active', swatch.dataset.color?.toLowerCase() === lightColor.toLowerCase());
  });
  updateToggle(lightBtn, lightingModified());
  lightBtn.setAttribute('aria-expanded', lightPanel.hidden ? 'false' : 'true');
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
  updateLightingUI();
}

function closeLightPanel(): void {
  lightPanel.hidden = true;
  updateLightingUI();
}

function bindLightingControls(): void {
  lightBtn.addEventListener('click', () => {
    lightPanel.hidden = !lightPanel.hidden;
    if (!lightPanel.hidden) {
      if (!bgPanel.hidden) {
        bgPanel.hidden = true;
        updateBackgroundUI();
      }
    }
    updateLightingUI();
  });
  lightClose.addEventListener('click', closeLightPanel);
  lightSwatches.forEach((swatch) => {
    swatch.addEventListener('click', () => {
      lightColor = swatch.dataset.color ?? LIGHT_DEFAULTS.color;
      applyLighting();
    });
  });
  lightColorInput.addEventListener('input', () => {
    lightColor = lightColorInput.value;
    applyLighting();
  });
  lightBrightnessInput.addEventListener('input', () => {
    lightBrightness = clamp(Number(lightBrightnessInput.value), 0.55, 1.6);
    applyLighting();
  });
  lightIntensityInput.addEventListener('input', () => {
    lightIntensity = clamp(Number(lightIntensityInput.value), 0, 1);
    applyLighting();
  });
  lightXInput.addEventListener('input', () => {
    lightX = clamp(Number(lightXInput.value), 0, 100);
    applyLighting();
  });
  lightYInput.addEventListener('input', () => {
    lightY = clamp(Number(lightYInput.value), 0, 100);
    applyLighting();
  });
  lightZInput.addEventListener('input', () => {
    lightZ = clamp(Number(lightZInput.value), 0, 100);
    applyLighting();
  });
  lightResetBtn.addEventListener('click', () => {
    lightColor = LIGHT_DEFAULTS.color;
    lightIntensity = LIGHT_DEFAULTS.intensity;
    lightBrightness = LIGHT_DEFAULTS.brightness;
    lightX = LIGHT_DEFAULTS.x;
    lightY = LIGHT_DEFAULTS.y;
    lightZ = LIGHT_DEFAULTS.z;
    applyLighting();
  });
  document.addEventListener('pointerdown', (event) => {
    if (lightPanel.hidden) return;
    const target = event.target as Node | null;
    if (target && !lightPanel.contains(target) && !lightBtn.contains(target)) closeLightPanel();
  });
  updateLightingUI();
}

function resetView(): void {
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
  installDynamicLighting();

  const count = viewer.gaussianSplatCount ?? 0;
  if (count > 0) splatsPill.textContent = `${count.toLocaleString('en-US')} splats`;
  else splatsPill.hidden = true;
}

function bindControls(): void {
  idleBtn.addEventListener('click', () => {
    idleMotion = !idleMotion;
    updateToggle(idleBtn, idleMotion);
    statusDirty = true;
  });
  smileBtn.addEventListener('click', () => {
    smiling = !smiling;
    updateToggle(smileBtn, smiling);
    statusDirty = true;
  });
  talkBtn.addEventListener('click', () => {
    talking = !talking;
    updateToggle(talkBtn, talking);
    statusDirty = true;
  });
  blinkBtn.addEventListener('click', () => {
    manualBlinkStart = performance.now();
    manualBlinkFrames = 0;
  });
  resetBtn.addEventListener('click', resetView);
  cameraBtn.addEventListener('click', () => {
    void startCamera();
  });
  recenterBtn.addEventListener('click', recenterTracking);
  recenterBtn.disabled = true;
  updateToggle(idleBtn, idleMotion);
  updateToggle(cameraBtn, false);
}

async function cleanup(): Promise<void> {
  stopCamera();
  if (backgroundRaf) cancelAnimationFrame(backgroundRaf);
  disposeBackgroundTexture();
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
}

async function loadAvatar(): Promise<void> {
  try {
    await resolveAvatar();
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
      getGazeOffset: () => ({ yawDeg: followGazeYaw, pitchDeg: followGazePitch }),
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

    configureScene();
    renderer.render();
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
    applyLighting();
    void renderBackground();
    void applyPresetBackgroundImage();
    (window as unknown as { __gaussianLab?: unknown }).__gaussianLab = {
      renderer,
      controls,
      readyMs,
      avatar: avatarId,
      manifestSource,
      avatars: avatarManifest.avatars.map((item) => ({
        id: item.id,
        label: item.label ?? item.id,
        subtitle: item.subtitle,
        url: resolvePublicUrl(item.url),
        background: item.background ?? null,
        lighting: item.lighting ?? null,
      })),
      getExpressionData: () => ({ ...currentWeights }),
      getNeckPose: () => neckPose,
      isTracking: () => cameraOn && trackingFace && trackingReady,
      recenterTracking,
      getTrackingState: () => ({
        tracking: cameraOn && trackingFace && trackingReady,
        calibrating: cameraOn && !trackingReady,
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
        delegate: faceEngine?.delegate ?? null,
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
      startCamera,
      stopCamera,
      setSceneAppearance: async (background: unknown, lighting: unknown) => {
        await setSceneAppearance(
          background as AvatarBackgroundPreset | null,
          lighting as AvatarLightingPreset | null,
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
        };
      },
    };
    requestAnimationFrame(frame);
  } catch (error) {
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

bindControls();
bindBackgroundControls();
bindLightingControls();
window.addEventListener('pagehide', () => {
  void cleanup();
});
void loadAvatar();
