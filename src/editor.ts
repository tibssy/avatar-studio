import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import JSZip from 'jszip';
import * as THREE from 'three';
import { MOUSE, TOUCH } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { generateAvatarThumbnail } from './thumbnails';
import {
  GHOST_EDGE_DEFAULTS,
  GHOST_EDGE_LIMITS,
  normalizeGhostEdges,
  renderBackgroundImageLayer,
  type GhostEdgeSettings,
} from './backgroundGhost';
import './editor.css';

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
  published: boolean;
  is_default: boolean;
  background?: unknown;
  lighting?: unknown;
  thumbnail_url?: string | null;
}

interface ParsedPly {
  headerEnd: number;
  vertexCount: number;
  stride: number;
  offsets: Record<string, number>;
  bytes: Uint8Array;
  xyz: Float32Array;
  colors: Float32Array;
  opacities: Float32Array;
  sizes: Float32Array;
}

interface OtherZipFile {
  name: string;
  bytes: Uint8Array;
}

interface Selection {
  indices: number[];
  weights: number[];
  minDepth: number;
  avgDepth: number;
}

type Tool = 'orbit' | 'elevate' | 'push' | 'smooth' | 'flatten';

interface StrokeState {
  pointerId: number;
  tool: Exclude<Tool, 'orbit'>;
  x: number;
  y: number;
  lastX: number;
  lastY: number;
  altKey: boolean;
  startAlt: boolean;
  changed: boolean;
  pushSelection: Selection | null;
}

const HEAD_CENTER = new THREE.Vector3(0, 1.67, 0);
const MAX_UNDO = 24;
const MAX_BG_BYTES = 10 * 1024 * 1024;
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
const ELEVATE_SPEED = 0.11; // metres/second at strength 1 and brush centre
const MAX_ZIP_BYTES = 25 * 1024 * 1024;

const TOOL_HELP: Record<Tool, string> = {
  orbit: 'Left-drag (or one finger) to orbit · right-drag to orbit · wheel to zoom. Pick a brush to sculpt.',
  elevate: 'Hold left-drag to raise the surface along its outward normal. Hold Alt to press inward.',
  push: 'Press on the surface and drag to push/pull it across the view plane. Right-drag still orbits.',
  smooth: 'Hold left-drag to relax lumps and soften the surface.',
  flatten: 'Hold left-drag to flatten the patch toward its average plane.',
};

/* --------------------------------------------------------------------- dom */

function need<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

const configMissing = need<HTMLElement>('ed-config-missing');
const authCard = need<HTMLElement>('ed-auth');
const unauthorizedCard = need<HTMLElement>('ed-unauthorized');
const loadingCard = need<HTMLElement>('ed-loading');
const loadingTitle = need<HTMLElement>('ed-loading-title');
const loadingMessage = need<HTMLElement>('ed-loading-message');
const errorCard = need<HTMLElement>('ed-error');
const errorMessage = need<HTMLElement>('ed-error-message');
const appSection = need<HTMLElement>('ed-app');

const subtitleEl = need<HTMLElement>('ed-subtitle');
const labLink = need<HTMLAnchorElement>('ed-lab-link');
const undoBtn = need<HTMLButtonElement>('ed-undo');
const redoBtn = need<HTMLButtonElement>('ed-redo');
const resetBtn = need<HTMLButtonElement>('ed-reset');
const downloadBtn = need<HTMLButtonElement>('ed-download');
const saveBtn = need<HTMLButtonElement>('ed-save');

const viewport = need<HTMLDivElement>('ed-viewport');
const canvas = need<HTMLCanvasElement>('ed-canvas');
const brushRing = need<HTMLDivElement>('ed-brush-ring');
const hintEl = need<HTMLElement>('ed-hint');
const statsEl = need<HTMLElement>('ed-stats');
const messageEl = need<HTMLElement>('ed-message');

const activeToolEl = need<HTMLElement>('ed-active-tool');
const toolHelpEl = need<HTMLElement>('ed-tool-help');
const toolButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.ed-tool'));
const radiusInput = need<HTMLInputElement>('ed-radius');
const radiusOut = need<HTMLOutputElement>('ed-radius-out');
const strengthInput = need<HTMLInputElement>('ed-strength');
const strengthOut = need<HTMLOutputElement>('ed-strength-out');
const depthInput = need<HTMLInputElement>('ed-depth');
const depthOut = need<HTMLOutputElement>('ed-depth-out');
const factSplats = need<HTMLElement>('ed-fact-splats');
const factEdited = need<HTMLElement>('ed-fact-edited');
const factPath = need<HTMLElement>('ed-fact-path');

const bgTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('#ed-bg-tabs .ed-tab'));
const bgGradientSection = need<HTMLDivElement>('ed-bg-gradient');
const bgImageSection = need<HTMLDivElement>('ed-bg-image');
const bgSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>('.ed-swatch[data-from]'));
const bgFromInput = need<HTMLInputElement>('ed-bg-from');
const bgToInput = need<HTMLInputElement>('ed-bg-to');
const bgFileInput = need<HTMLInputElement>('ed-bg-file');
const bgFileName = need<HTMLElement>('ed-bg-file-name');
const bgClearBtn = need<HTMLButtonElement>('ed-bg-clear');
const bgPreviewCanvas = need<HTMLCanvasElement>('ed-bg-preview');
const ghostEnabledInput = need<HTMLInputElement>('ed-bg-ghost-enabled');
const ghostControls = need<HTMLDivElement>('ed-bg-ghost-controls');
const ghostRadiusInput = need<HTMLInputElement>('ed-bg-ghost-radius');
const ghostBlurInput = need<HTMLInputElement>('ed-bg-ghost-blur');
const ghostMarginInput = need<HTMLInputElement>('ed-bg-ghost-margin');
const ghostRadiusOut = need<HTMLOutputElement>('ed-bg-ghost-radius-out');
const ghostBlurOut = need<HTMLOutputElement>('ed-bg-ghost-blur-out');
const ghostMarginOut = need<HTMLOutputElement>('ed-bg-ghost-margin-out');
const ghostResetBtn = need<HTMLButtonElement>('ed-bg-ghost-reset');
const lightSwatches = Array.from(document.querySelectorAll<HTMLButtonElement>('.ed-swatch[data-light-color]'));
const lightColorInput = need<HTMLInputElement>('ed-light-color');
const lightBrightnessInput = need<HTMLInputElement>('ed-light-brightness');
const lightIntensityInput = need<HTMLInputElement>('ed-light-intensity');
const lightXInput = need<HTMLInputElement>('ed-light-x');
const lightYInput = need<HTMLInputElement>('ed-light-y');
const lightZInput = need<HTMLInputElement>('ed-light-z');
const lightBrightnessOut = need<HTMLOutputElement>('ed-light-brightness-out');
const lightIntensityOut = need<HTMLOutputElement>('ed-light-intensity-out');
const lightXOut = need<HTMLOutputElement>('ed-light-x-out');
const lightYOut = need<HTMLOutputElement>('ed-light-y-out');
const lightZOut = need<HTMLOutputElement>('ed-light-z-out');
const lightResetBtn = need<HTMLButtonElement>('ed-light-reset');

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
let loading = false;
let saving = false;

let vertexCount = 0;
let rigBind: Float32Array<ArrayBufferLike> = new Float32Array(0);
let centers: Float32Array<ArrayBufferLike> = new Float32Array(0);
let baselineCenters: Float32Array<ArrayBufferLike> = new Float32Array(0);
let colors: Float32Array<ArrayBufferLike> = new Float32Array(0);
let opacities: Float32Array<ArrayBufferLike> = new Float32Array(0);
let sizes: Float32Array<ArrayBufferLike> = new Float32Array(0);
let neighbors: number[][] = [];
let editedCount = 0;

let plyBytes: Uint8Array = new Uint8Array(0);
let plyHeaderEnd = 0;
let plyStride = 0;
let plyOffsets: Record<string, number> = {};
let otherFiles: OtherZipFile[] = [];
let storagePath = '';
let folderName = '';

let activeTool: Tool = 'orbit';
let brushRadius = 64;
let brushStrength = 0.4;
let depthReach = 0.06;
let backgroundPreset: BackgroundPreset = { ...DEFAULT_BACKGROUND };
let lightingPreset: LightingPreset = { ...LIGHT_DEFAULTS };
let ghostEdges: GhostEdgeSettings = { ...GHOST_EDGE_DEFAULTS };
let pendingBackgroundFile: File | null = null;
let pendingBackgroundObjectUrl: string | null = null;
const previewImageCache = new Map<string, HTMLImageElement>();
let previewBackgroundToken = 0;
let stroke: StrokeState | null = null;
let hoverPos: { x: number; y: number } | null = null;

const undoStack: Float32Array[] = [];
const redoStack: Float32Array[] = [];

/* ---------------------------------------------------------------- preview */

let renderer: THREE.WebGLRenderer | null = null;
let scene: THREE.Scene | null = null;
let camera: THREE.PerspectiveCamera | null = null;
let controls: OrbitControls | null = null;
let points: THREE.Points | null = null;
let geometry: THREE.BufferGeometry | null = null;
let material: THREE.ShaderMaterial | null = null;
let order: Uint32Array = new Uint32Array(0);
let depths = new Float32Array(0);
let drawPositions = new Float32Array(0);
let drawColors = new Float32Array(0);
let drawOpacities = new Float32Array(0);
let drawSizes = new Float32Array(0);
let positionAttr: THREE.BufferAttribute | null = null;
let colorAttr: THREE.BufferAttribute | null = null;
let opacityAttr: THREE.BufferAttribute | null = null;
let sizeAttr: THREE.BufferAttribute | null = null;
let width = 1;
let height = 1;
let pixelRatio = 1;
let sortDirty = true;
let previewStarted = false;
let lastFrameAt = performance.now();

/* ----------------------------------------------------------------- helpers */

function describeError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message);
  }
  return error instanceof Error ? error.message : String(error);
}

function setMessage(text: string, error = false): void {
  messageEl.textContent = text;
  messageEl.classList.toggle('is-error', error);
}

function showView(view: 'config' | 'auth' | 'unauthorized' | 'loading' | 'error' | 'app'): void {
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

function formatCm(value: number): string {
  return `${(value * 100).toFixed(1)} cm`;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  if (value.length !== 6) return [255, 255, 255];
  const num = Number.parseInt(value, 16);
  if (!Number.isFinite(num)) return [255, 255, 255];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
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
}

function previewBackgroundCanvasSize(): [number, number] {
  const rect = viewport.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  return [
    Math.max(1, Math.round(Math.max(1, rect.width) * dpr)),
    Math.max(1, Math.round(Math.max(1, rect.height) * dpr)),
  ];
}

function clearBackgroundPreview(): void {
  const ctx = bgPreviewCanvas.getContext('2d');
  if (ctx) ctx.clearRect(0, 0, bgPreviewCanvas.width, bgPreviewCanvas.height);
}

function drawBackgroundPreview(image: HTMLImageElement, url: string): void {
  if (backgroundPreset.mode !== 'image' || backgroundPreset.url !== url) return;
  const [pw, ph] = previewBackgroundCanvasSize();
  if (bgPreviewCanvas.width !== pw) bgPreviewCanvas.width = pw;
  if (bgPreviewCanvas.height !== ph) bgPreviewCanvas.height = ph;
  const ctx = bgPreviewCanvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, pw, ph);
  const layer = renderBackgroundImageLayer(image, pw, ph, ghostEdges.enabled ? ghostEdges : null);
  ctx.drawImage(layer, 0, 0);
}

function loadPreviewImage(url: string): Promise<HTMLImageElement> {
  const cached = previewImageCache.get(url);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => {
      previewImageCache.set(url, image);
      resolve(image);
    };
    image.onerror = () => reject(new Error('Background image could not be loaded for preview.'));
    image.src = url;
  });
}

function renderBackgroundPreview(): void {
  const token = ++previewBackgroundToken;
  if (backgroundPreset.mode !== 'image' || !backgroundPreset.url) {
    clearBackgroundPreview();
    return;
  }
  const url = backgroundPreset.url;
  const [pw, ph] = previewBackgroundCanvasSize();
  if (bgPreviewCanvas.width !== pw) bgPreviewCanvas.width = pw;
  if (bgPreviewCanvas.height !== ph) bgPreviewCanvas.height = ph;
  const cached = previewImageCache.get(url);
  if (cached) {
    drawBackgroundPreview(cached, url);
    return;
  }
  clearBackgroundPreview();
  void loadPreviewImage(url)
    .then((image) => {
      if (token !== previewBackgroundToken) return;
      drawBackgroundPreview(image, url);
    })
    .catch((error: unknown) => {
      if (token === previewBackgroundToken) {
        console.warn('[editor] Background preview failed.', error);
      }
    });
}

function applyAppearancePreview(): void {
  if (backgroundPreset.mode === 'gradient') {
    viewport.style.background = `linear-gradient(135deg, ${backgroundPreset.from}, ${backgroundPreset.to})`;
  } else {
    viewport.style.background = '';
  }
  renderBackgroundPreview();
  canvas.style.filter = Math.abs(lightingPreset.brightness - 1) > 0.004
    ? `brightness(${lightingPreset.brightness.toFixed(2)})`
    : '';
  if (material) {
    const lx = (lightingPreset.x / 100 - 0.5) * 1.7;
    const ly = HEAD_CENTER.y + (0.5 - lightingPreset.y / 100) * 1.7;
    const lz = (lightingPreset.z / 100 - 0.5) * 2.2;
    (material.uniforms.uLightPos.value as THREE.Vector3).set(lx, ly, lz);
    const [r, g, b] = hexToRgb(lightingPreset.color);
    (material.uniforms.uLightColor.value as THREE.Vector3).set(r / 255, g / 255, b / 255);
    material.uniforms.uLightIntensity.value = lightingPreset.intensity;
  }
  updateAppearanceUI();
}

function updateBrushUI(): void {
  activeToolEl.textContent = activeTool.charAt(0).toUpperCase() + activeTool.slice(1);
  toolHelpEl.textContent = TOOL_HELP[activeTool];
  hintEl.textContent = activeTool === 'orbit'
    ? 'Left-drag orbit · right-drag orbit · wheel zoom'
    : `${activeTool.charAt(0).toUpperCase() + activeTool.slice(1)} brush · ${brushRadius}px · strength ${Math.round(brushStrength * 100)}% · right-drag orbit · Alt invert`;
  radiusOut.textContent = `${brushRadius} px`;
  strengthOut.textContent = `${Math.round(brushStrength * 100)}%`;
  depthOut.textContent = formatCm(depthReach);
  radiusInput.value = String(brushRadius);
  strengthInput.value = String(brushStrength);
  depthInput.value = String(depthReach);
}

function updateHistoryButtons(): void {
  const enabled = Boolean(row) && !saving && !loading;
  undoBtn.disabled = !enabled || undoStack.length === 0;
  redoBtn.disabled = !enabled || redoStack.length === 0;
  resetBtn.disabled = !enabled || editedCount === 0;
  downloadBtn.disabled = !enabled;
  saveBtn.disabled = !enabled;
  saveBtn.textContent = saving ? 'Saving…' : 'Save changes';
}

function updateEditedCount(): void {
  let changed = 0;
  for (let i = 0; i < vertexCount; i += 1) {
    const b = i * 3;
    if (
      Math.abs(centers[b] - baselineCenters[b]) > 1e-6 ||
      Math.abs(centers[b + 1] - baselineCenters[b + 1]) > 1e-6 ||
      Math.abs(centers[b + 2] - baselineCenters[b + 2]) > 1e-6
    ) {
      changed += 1;
    }
  }
  editedCount = changed;
  factEdited.textContent = changed.toLocaleString('en-US');
  statsEl.textContent = `${vertexCount.toLocaleString('en-US')} splats · ${changed.toLocaleString('en-US')} edited · ${activeTool}`;
  updateHistoryButtons();
}

/* -------------------------------------------------------------- ply / glb */

function parsePly(bytes: Uint8Array): ParsedPly {
  const marker = 'end_header\n';
  const headerTextRaw = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 8192)));
  const headerPos = headerTextRaw.indexOf(marker);
  if (headerPos < 0) throw new Error('offset.ply header is invalid.');
  const headerEnd = headerPos + marker.length;
  const header = headerTextRaw.slice(0, headerEnd);
  const lines = header.split(/\r?\n/);
  let format = '';
  let vertexCountParsed = 0;
  let currentElement = '';
  const properties: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('format ')) {
      format = line.split(/\s+/)[1] ?? '';
    } else if (line.startsWith('element ')) {
      const [, name, count] = line.split(/\s+/);
      currentElement = name ?? '';
      if (currentElement === 'vertex') vertexCountParsed = Number(count);
    } else if (line.startsWith('property ') && currentElement === 'vertex') {
      const parts = line.split(/\s+/);
      if (parts[1] !== 'float') throw new Error(`Unsupported PLY property type: ${line}`);
      properties.push(parts[2] ?? '');
    }
  }
  if (format !== 'binary_little_endian') throw new Error(`Unsupported PLY format: ${format}`);
  if (!vertexCountParsed || properties.length === 0) throw new Error('offset.ply has no vertex data.');
  const stride = properties.length * 4;
  if (headerEnd + vertexCountParsed * stride > bytes.length) throw new Error('offset.ply is truncated.');
  const offsets: Record<string, number> = {};
  properties.forEach((name, index) => {
    offsets[name] = index * 4;
  });
  const required = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2'];
  for (const field of required) {
    if (!(field in offsets)) throw new Error(`offset.ply is missing ${field}.`);
  }
  const dataView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const xyz = new Float32Array(vertexCountParsed * 3);
  const color = new Float32Array(vertexCountParsed * 3);
  const opacity = new Float32Array(vertexCountParsed);
  const size = new Float32Array(vertexCountParsed);
  for (let i = 0; i < vertexCountParsed; i += 1) {
    const base = headerEnd + i * stride;
    xyz[i * 3] = dataView.getFloat32(base + offsets.x, true);
    xyz[i * 3 + 1] = dataView.getFloat32(base + offsets.y, true);
    xyz[i * 3 + 2] = dataView.getFloat32(base + offsets.z, true);
    color[i * 3] = Math.min(1, Math.max(0, dataView.getFloat32(base + offsets.f_dc_0, true)));
    color[i * 3 + 1] = Math.min(1, Math.max(0, dataView.getFloat32(base + offsets.f_dc_1, true)));
    color[i * 3 + 2] = Math.min(1, Math.max(0, dataView.getFloat32(base + offsets.f_dc_2, true)));
    const rawOpacity = dataView.getFloat32(base + offsets.opacity, true);
    opacity[i] = 1 / (1 + Math.exp(-rawOpacity));
    const sx = Math.exp(dataView.getFloat32(base + offsets.scale_0, true));
    const sy = Math.exp(dataView.getFloat32(base + offsets.scale_1, true));
    const sz = Math.exp(dataView.getFloat32(base + offsets.scale_2, true));
    const sigma = Math.sqrt((sx * sx + sy * sy + sz * sz) / 3);
    size[i] = Math.min(0.03, Math.max(0.0005, sigma * 4.6));
  }
  return {
    headerEnd,
    vertexCount: vertexCountParsed,
    stride,
    offsets,
    bytes,
    xyz,
    colors: color,
    opacities: opacity,
    sizes: size,
  };
}

function parseRigPositions(glbBytes: Uint8Array): Float32Array {
  const view = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  if (glbBytes.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67) {
    throw new Error('skin.glb is not a binary glTF file.');
  }
  const totalLength = Math.min(view.getUint32(8, true), glbBytes.byteLength);
  let offset = 12;
  let gltf: Record<string, unknown> | null = null;
  let binStart = -1;
  while (offset + 8 <= totalLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (chunkType === 0x4e4f534a) {
      const jsonBytes = new Uint8Array(glbBytes.buffer, glbBytes.byteOffset + dataStart, chunkLength);
      gltf = JSON.parse(new TextDecoder().decode(jsonBytes)) as Record<string, unknown>;
    } else if (chunkType === 0x004e4942) {
      binStart = dataStart;
    }
    offset = dataStart + chunkLength;
  }
  if (!gltf || binStart < 0) throw new Error('skin.glb has no JSON or BIN chunk.');
  const meshes = gltf.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }> | undefined;
  const accessors = gltf.accessors as Array<{
    bufferView: number;
    byteOffset?: number;
    componentType: number;
    count: number;
    type: string;
  }>;
  const bufferViews = gltf.bufferViews as Array<{ byteOffset?: number; byteStride?: number; byteLength: number }>;
  const positionAccessorIndex = meshes?.[0]?.primitives?.[0]?.attributes?.POSITION;
  if (positionAccessorIndex === undefined) throw new Error('skin.glb has no POSITION accessor.');
  const accessor = accessors[positionAccessorIndex];
  if (!accessor || accessor.componentType !== 5126 || accessor.type !== 'VEC3') {
    throw new Error('skin.glb POSITION accessor is not float VEC3.');
  }
  const bufferView = bufferViews[accessor.bufferView];
  if (!bufferView) throw new Error('skin.glb POSITION bufferView is missing.');
  const start = binStart + (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const stride = bufferView.byteStride ?? 12;
  const positions = new Float32Array(accessor.count * 3);
  for (let i = 0; i < accessor.count; i += 1) {
    const base = start + i * stride;
    positions[i * 3] = view.getFloat32(base, true);
    positions[i * 3 + 1] = view.getFloat32(base + 4, true);
    positions[i * 3 + 2] = view.getFloat32(base + 8, true);
  }
  return positions;
}

function buildNeighbors(positions: Float32Array, count: number): number[][] {
  const cellSize = 0.03;
  const maxDistance = 0.04;
  const maxDistanceSq = maxDistance * maxDistance;
  const cells = new Map<string, number[]>();
  const cellKey = (ix: number, iy: number, iz: number): string => `${ix},${iy},${iz}`;
  for (let i = 0; i < count; i += 1) {
    const base = i * 3;
    const key = cellKey(
      Math.floor(positions[base] / cellSize),
      Math.floor(positions[base + 1] / cellSize),
      Math.floor(positions[base + 2] / cellSize),
    );
    const bucket = cells.get(key);
    if (bucket) bucket.push(i);
    else cells.set(key, [i]);
  }
  const result: number[][] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const base = i * 3;
    const px = positions[base];
    const py = positions[base + 1];
    const pz = positions[base + 2];
    const ix = Math.floor(px / cellSize);
    const iy = Math.floor(py / cellSize);
    const iz = Math.floor(pz / cellSize);
    const candidates: Array<[number, number]> = [];
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const bucket = cells.get(cellKey(ix + dx, iy + dy, iz + dz));
          if (!bucket) continue;
          for (const j of bucket) {
            if (j === i) continue;
            const jb = j * 3;
            const ddx = positions[jb] - px;
            const ddy = positions[jb + 1] - py;
            const ddz = positions[jb + 2] - pz;
            const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
            if (d2 <= maxDistanceSq) candidates.push([j, d2]);
          }
        }
      }
    }
    candidates.sort((a, b) => a[1] - b[1]);
    result[i] = candidates.slice(0, 8).map(([j]) => j);
  }
  return result;
}

/* --------------------------------------------------------------- preview */

function pointsVertexShader(): string {
  return `
    attribute vec3 aColor;
    attribute float aOpacity;
    attribute float aSize;
    uniform float uFocal;
    uniform vec3 uHeadCenter;
    uniform vec3 uLightPos;
    uniform vec3 uLightColor;
    uniform float uLightIntensity;
    varying vec3 vColor;
    varying float vOpacity;
    void main() {
      vec4 mv = modelViewMatrix * vec4(position, 1.0);
      gl_Position = projectionMatrix * mv;
      float dist = max(0.05, -mv.z);
      gl_PointSize = clamp(aSize * uFocal / dist, 1.0, 260.0);
      vec3 n = normalize(position - uHeadCenter + vec3(0.0, 0.0, 0.0001));
      vec3 lightVec = uLightPos - position;
      float lightDist = length(lightVec);
      vec3 lightDir = lightVec / max(lightDist, 0.0001);
      float ndl = max(dot(n, lightDir), 0.0);
      float atten = 1.0 / (1.0 + 0.28 * lightDist * lightDist);
      float ambient = 0.64 + 0.36 * (1.0 - uLightIntensity);
      float direct = ndl * atten * uLightIntensity * 1.35;
      vColor = clamp(aColor * (ambient + direct * uLightColor), 0.0, 1.0);
      vOpacity = aOpacity;
    }
  `;
}

function pointsFragmentShader(): string {
  return `
    precision highp float;
    varying vec3 vColor;
    varying float vOpacity;
    void main() {
      vec2 q = gl_PointCoord * 2.0 - 1.0;
      float r2 = dot(q, q);
      if (r2 > 1.0) discard;
      float alpha = exp(-3.2 * r2) * vOpacity;
      if (alpha < 0.015) discard;
      gl_FragColor = vec4(vColor, alpha);
    }
  `;
}

function updateFocal(): void {
  if (!material || !camera) return;
  const focal = (height * pixelRatio * 0.5) / Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
  material.uniforms.uFocal.value = focal;
}

function resizePreview(): void {
  if (!renderer || !camera) return;
  const rect = viewport.getBoundingClientRect();
  width = Math.max(1, Math.floor(rect.width));
  height = Math.max(1, Math.floor(rect.height));
  pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  updateFocal();
  sortDirty = true;
  if (backgroundPreset.mode === 'image') renderBackgroundPreview();
}

function initPreview(): void {
  if (previewStarted) return;
  previewStarted = true;
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setClearColor(0x000000, 0);
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(36, 1, 0.04, 8);
  camera.position.set(0, 1.70, 0.62);
  controls = new OrbitControls(camera, canvas);
  controls.target.set(0, 1.67, 0);
  controls.enableDamping = true;
  controls.dampingFactor = 0.09;
  controls.enablePan = false;
  controls.minDistance = 0.22;
  controls.maxDistance = 1.4;
  controls.rotateSpeed = 0.75;
  controls.zoomSpeed = 0.8;
  controls.addEventListener('change', () => {
    sortDirty = true;
  });
  controls.update();

  new ResizeObserver(resizePreview).observe(viewport);
  window.addEventListener('resize', resizePreview);
  resizePreview();

  canvas.addEventListener('pointerdown', onCanvasPointerDown);
  canvas.addEventListener('pointermove', onCanvasPointerMove);
  canvas.addEventListener('pointerup', onCanvasPointerUp);
  canvas.addEventListener('pointercancel', onCanvasPointerUp);
  canvas.addEventListener('pointerenter', onCanvasPointerMove);
  canvas.addEventListener('pointerleave', () => {
    hoverPos = null;
    if (!stroke) updateRingVisual();
  });
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  requestAnimationFrame(animatePreview);
  applyPreviewToolState();
}

function animatePreview(now: number): void {
  requestAnimationFrame(animatePreview);
  if (!renderer || !scene || !camera) return;
  const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameAt) / 1000));
  lastFrameAt = now;
  if (controls && controls.update()) sortDirty = true;
  if (stroke && isContinuousTool(stroke.tool) && vertexCount > 0) {
    applyContinuousStroke(stroke.tool, stroke.x, stroke.y, stroke.altKey, dt);
  }
  if (sortDirty && vertexCount > 0) {
    sortSplats();
    sortDirty = false;
  }
  renderer.render(scene, camera);
}

function isContinuousTool(tool: Tool): tool is 'elevate' | 'smooth' | 'flatten' {
  return tool === 'elevate' || tool === 'smooth' || tool === 'flatten';
}

function buildPreviewGeometry(): void {
  if (!scene || !camera) return;
  if (!material) {
    material = new THREE.ShaderMaterial({
      uniforms: {
        uFocal: { value: 1000 },
        uHeadCenter: { value: HEAD_CENTER.clone() },
        uLightPos: { value: new THREE.Vector3(-0.3, 2.15, 0.7) },
        uLightColor: { value: new THREE.Vector3(1, 0.96, 0.9) },
        uLightIntensity: { value: lightingPreset.intensity },
      },
      vertexShader: pointsVertexShader(),
      fragmentShader: pointsFragmentShader(),
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
  }
  if (points) {
    scene.remove(points);
    geometry?.dispose();
    points = null;
    geometry = null;
  }
  order = new Uint32Array(vertexCount);
  for (let i = 0; i < vertexCount; i += 1) order[i] = i;
  depths = new Float32Array(vertexCount);
  drawPositions = new Float32Array(vertexCount * 3);
  drawColors = new Float32Array(vertexCount * 3);
  drawOpacities = new Float32Array(vertexCount);
  drawSizes = new Float32Array(vertexCount);
  geometry = new THREE.BufferGeometry();
  positionAttr = new THREE.BufferAttribute(drawPositions, 3);
  colorAttr = new THREE.BufferAttribute(drawColors, 3);
  opacityAttr = new THREE.BufferAttribute(drawOpacities, 1);
  sizeAttr = new THREE.BufferAttribute(drawSizes, 1);
  positionAttr.setUsage(THREE.DynamicDrawUsage);
  colorAttr.setUsage(THREE.DynamicDrawUsage);
  opacityAttr.setUsage(THREE.DynamicDrawUsage);
  sizeAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', positionAttr);
  geometry.setAttribute('aColor', colorAttr);
  geometry.setAttribute('aOpacity', opacityAttr);
  geometry.setAttribute('aSize', sizeAttr);
  points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  scene.add(points);
  updateFocal();
  sortDirty = true;
  sortSplats();
}

function sortSplats(): void {
  if (!camera || vertexCount === 0) return;
  const cx = camera.position.x;
  const cy = camera.position.y;
  const cz = camera.position.z;
  for (let i = 0; i < vertexCount; i += 1) {
    const b = i * 3;
    const dx = centers[b] - cx;
    const dy = centers[b + 1] - cy;
    const dz = centers[b + 2] - cz;
    depths[i] = dx * dx + dy * dy + dz * dz;
  }
  order.sort((a, b) => depths[b] - depths[a]);
  for (let j = 0; j < vertexCount; j += 1) {
    const i = order[j];
    const b = i * 3;
    const d = j * 3;
    drawPositions[d] = centers[b];
    drawPositions[d + 1] = centers[b + 1];
    drawPositions[d + 2] = centers[b + 2];
    drawColors[d] = colors[b];
    drawColors[d + 1] = colors[b + 1];
    drawColors[d + 2] = colors[b + 2];
    drawOpacities[j] = opacities[i];
    drawSizes[j] = sizes[i];
  }
  if (positionAttr) positionAttr.needsUpdate = true;
  if (colorAttr) colorAttr.needsUpdate = true;
  if (opacityAttr) opacityAttr.needsUpdate = true;
  if (sizeAttr) sizeAttr.needsUpdate = true;
}

function markPositionsChanged(): void {
  sortDirty = true;
}

/* ---------------------------------------------------------------- brushes */

function selectAt(px: number, py: number): Selection | null {
  if (!camera || vertexCount === 0) return null;
  camera.updateMatrixWorld();
  const projection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const e = projection.elements;
  const radius = brushRadius;
  const radiusSq = radius * radius;
  const candidateIndices: number[] = [];
  const candidateD2: number[] = [];
  const candidateDepth: number[] = [];
  let minDepth = Infinity;
  for (let i = 0; i < vertexCount; i += 1) {
    const b = i * 3;
    const x = centers[b];
    const y = centers[b + 1];
    const z = centers[b + 2];
    const clipW = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (clipW <= 0.001) continue;
    const clipX = e[0] * x + e[4] * y + e[8] * z + e[12];
    const clipY = e[1] * x + e[5] * y + e[9] * z + e[13];
    const sx = (clipX / clipW * 0.5 + 0.5) * width;
    const sy = (1 - (clipY / clipW * 0.5 + 0.5)) * height;
    const dx = sx - px;
    const dy = sy - py;
    const d2 = dx * dx + dy * dy;
    if (d2 > radiusSq) continue;
    candidateIndices.push(i);
    candidateD2.push(d2);
    candidateDepth.push(clipW);
    if (clipW < minDepth) minDepth = clipW;
  }
  if (candidateIndices.length === 0) return null;
  const depthLimit = minDepth + depthReach;
  const indices: number[] = [];
  const weights: number[] = [];
  let weightedDepthSum = 0;
  let weightSum = 0;
  for (let c = 0; c < candidateIndices.length; c += 1) {
    if (candidateDepth[c] > depthLimit) continue;
    const t = 1 - candidateD2[c] / radiusSq;
    const weight = t * t;
    if (weight <= 0.0001) continue;
    indices.push(candidateIndices[c]);
    weights.push(weight);
    weightedDepthSum += candidateDepth[c] * weight;
    weightSum += weight;
  }
  if (indices.length === 0) return null;
  return {
    indices,
    weights,
    minDepth,
    avgDepth: weightSum > 0 ? weightedDepthSum / weightSum : minDepth,
  };
}

function applyContinuousStroke(tool: 'elevate' | 'smooth' | 'flatten', px: number, py: number, altKey: boolean, dt: number): void {
  const selection = selectAt(px, py);
  if (!selection) return;
  let changed = false;
  if (tool === 'elevate') {
    const sign = altKey ? -1 : 1;
    const amount = brushStrength * ELEVATE_SPEED * dt * sign;
    for (let k = 0; k < selection.indices.length; k += 1) {
      const i = selection.indices[k];
      const b = i * 3;
      const dx = centers[b] - HEAD_CENTER.x;
      const dy = centers[b + 1] - HEAD_CENTER.y;
      const dz = centers[b + 2] - HEAD_CENTER.z;
      const length = Math.hypot(dx, dy, dz);
      const nx = length > 1e-5 ? dx / length : 0;
      const ny = length > 1e-5 ? dy / length : 1;
      const nz = length > 1e-5 ? dz / length : 0;
      const delta = amount * selection.weights[k];
      if (Math.abs(delta) < 1e-8) continue;
      centers[b] += nx * delta;
      centers[b + 1] += ny * delta;
      centers[b + 2] += nz * delta;
      changed = true;
    }
  } else if (tool === 'smooth') {
    const blend = Math.min(0.5, dt * 10 * brushStrength);
    const count = selection.indices.length;
    const pending = new Float32Array(count * 3);
    for (let k = 0; k < count; k += 1) {
      const i = selection.indices[k];
      const neighborsOfI = neighbors[i];
      if (!neighborsOfI || neighborsOfI.length === 0) continue;
      let ax = 0;
      let ay = 0;
      let az = 0;
      for (const j of neighborsOfI) {
        const jb = j * 3;
        ax += centers[jb];
        ay += centers[jb + 1];
        az += centers[jb + 2];
      }
      const inv = 1 / neighborsOfI.length;
      ax *= inv;
      ay *= inv;
      az *= inv;
      const b = i * 3;
      const alpha = blend * selection.weights[k];
      pending[k * 3] = (ax - centers[b]) * alpha;
      pending[k * 3 + 1] = (ay - centers[b + 1]) * alpha;
      pending[k * 3 + 2] = (az - centers[b + 2]) * alpha;
    }
    for (let k = 0; k < count; k += 1) {
      const dx = pending[k * 3];
      const dy = pending[k * 3 + 1];
      const dz = pending[k * 3 + 2];
      if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 1e-8) continue;
      const b = selection.indices[k] * 3;
      centers[b] += dx;
      centers[b + 1] += dy;
      centers[b + 2] += dz;
      changed = true;
    }
  } else {
    // Flatten: weighted average plane through the selected patch.
    let cx = 0;
    let cy = 0;
    let cz = 0;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let totalWeight = 0;
    for (let k = 0; k < selection.indices.length; k += 1) {
      const i = selection.indices[k];
      const b = i * 3;
      const w = selection.weights[k];
      cx += centers[b] * w;
      cy += centers[b + 1] * w;
      cz += centers[b + 2] * w;
      const dx = centers[b] - HEAD_CENTER.x;
      const dy = centers[b + 1] - HEAD_CENTER.y;
      const dz = centers[b + 2] - HEAD_CENTER.z;
      const length = Math.hypot(dx, dy, dz) || 1;
      nx += (dx / length) * w;
      ny += (dy / length) * w;
      nz += (dz / length) * w;
      totalWeight += w;
    }
    if (totalWeight <= 0) return;
    cx /= totalWeight;
    cy /= totalWeight;
    cz /= totalWeight;
    const nLength = Math.hypot(nx, ny, nz);
    if (nLength > 1e-5) {
      nx /= nLength;
      ny /= nLength;
      nz /= nLength;
    } else {
      nx = 0;
      ny = 0;
      nz = 1;
    }
    const blend = Math.min(0.5, dt * 9 * brushStrength);
    for (let k = 0; k < selection.indices.length; k += 1) {
      const i = selection.indices[k];
      const b = i * 3;
      const distance = (centers[b] - cx) * nx + (centers[b + 1] - cy) * ny + (centers[b + 2] - cz) * nz;
      const alpha = blend * selection.weights[k];
      const dx = -nx * distance * alpha;
      const dy = -ny * distance * alpha;
      const dz = -nz * distance * alpha;
      if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 1e-8) continue;
      centers[b] += dx;
      centers[b + 1] += dy;
      centers[b + 2] += dz;
      changed = true;
    }
  }
  if (changed) {
    markPositionsChanged();
    if (stroke) stroke.changed = true;
  }
}

function applyPushSelection(selection: Selection, dxPixels: number, dyPixels: number): boolean {
  if (!camera) return false;
  if (Math.abs(dxPixels) + Math.abs(dyPixels) < 0.001) return false;
  const worldPerPixel =
    (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5)) * selection.avgDepth) / Math.max(1, height);
  const e = camera.matrixWorld.elements;
  const rightX = e[0];
  const rightY = e[1];
  const rightZ = e[2];
  const upX = e[4];
  const upY = e[5];
  const upZ = e[6];
  const factor = worldPerPixel * brushStrength;
  let changed = false;
  for (let k = 0; k < selection.indices.length; k += 1) {
    const i = selection.indices[k];
    const b = i * 3;
    const weight = selection.weights[k] * factor;
    const dx = (rightX * dxPixels - upX * dyPixels) * weight;
    const dy = (rightY * dxPixels - upY * dyPixels) * weight;
    const dz = (rightZ * dxPixels - upZ * dyPixels) * weight;
    if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < 1e-9) continue;
    centers[b] += dx;
    centers[b + 1] += dy;
    centers[b + 2] += dz;
    changed = true;
  }
  if (changed) markPositionsChanged();
  return changed;
}

/* --------------------------------------------------------------- history */

function pushUndoSnapshot(): void {
  undoStack.push(centers.slice());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack.length = 0;
  updateHistoryButtons();
}

function undo(): void {
  if (undoStack.length === 0 || saving) return;
  redoStack.push(centers.slice());
  centers.set(undoStack.pop()!);
  markPositionsChanged();
  updateEditedCount();
  setMessage('Undone.');
}

function redo(): void {
  if (redoStack.length === 0 || saving) return;
  undoStack.push(centers.slice());
  centers.set(redoStack.pop()!);
  markPositionsChanged();
  updateEditedCount();
  setMessage('Redone.');
}

function resetToSaved(): void {
  if (saving || editedCount === 0) return;
  pushUndoSnapshot();
  centers.set(baselineCenters);
  markPositionsChanged();
  updateEditedCount();
  setMessage('Reset to the last loaded/saved version. Undo is available.');
}

/* ----------------------------------------------------------- pointer UI */

function updateRingVisual(): void {
  if (activeTool === 'orbit' || !hoverPos || saving || !row) {
    brushRing.hidden = true;
    return;
  }
  const diameter = brushRadius * 2;
  brushRing.hidden = false;
  brushRing.style.width = `${diameter}px`;
  brushRing.style.height = `${diameter}px`;
  brushRing.style.left = `${hoverPos.x}px`;
  brushRing.style.top = `${hoverPos.y}px`;
  brushRing.classList.toggle('is-invert', Boolean(stroke?.altKey));
}

function canvasPoint(event: PointerEvent): { x: number; y: number } {
  const rect = viewport.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function onCanvasPointerDown(event: PointerEvent): void {
  if (!row || saving || loading) return;
  if (activeTool === 'orbit') return;
  if (event.button !== 0) return;
  if (stroke) return;
  const pos = canvasPoint(event);
  hoverPos = pos;
  let pushSelection: Selection | null = null;
  if (activeTool === 'push') {
    pushSelection = selectAt(pos.x, pos.y);
    if (!pushSelection) {
      setMessage('No splats under the brush — try a larger radius or click directly on the head.');
      return;
    }
  }
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  pushUndoSnapshot();
  stroke = {
    pointerId: event.pointerId,
    tool: activeTool,
    x: pos.x,
    y: pos.y,
    lastX: pos.x,
    lastY: pos.y,
    altKey: event.altKey,
    startAlt: event.altKey,
    changed: false,
    pushSelection,
  };
  lastFrameAt = performance.now();
  updateRingVisual();
}

function onCanvasPointerMove(event: PointerEvent): void {
  if (!row) return;
  const pos = canvasPoint(event);
  hoverPos = pos;
  if (stroke && stroke.pointerId === event.pointerId) {
    stroke.altKey = event.altKey;
    stroke.x = pos.x;
    stroke.y = pos.y;
    if (stroke.tool === 'push' && stroke.pushSelection) {
      const dx = pos.x - stroke.lastX;
      const dy = pos.y - stroke.lastY;
      if (applyPushSelection(stroke.pushSelection, dx, dy)) {
        stroke.changed = true;
      }
    }
    stroke.lastX = pos.x;
    stroke.lastY = pos.y;
  }
  updateRingVisual();
}

function onCanvasPointerUp(event: PointerEvent): void {
  if (!stroke || event.pointerId !== stroke.pointerId) return;
  if (event.type === 'pointerup') {
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore release failures.
    }
  }
  const changed = stroke.changed;
  stroke = null;
  if (!changed) {
    undoStack.pop();
    updateHistoryButtons();
  } else {
    updateEditedCount();
    setMessage('Brush stroke applied.');
  }
  updateRingVisual();
}

/* ------------------------------------------------------------ history/API */

function applyPreviewToolState(): void {
  if (!controls) return;
  if (activeTool === 'orbit') {
    controls.mouseButtons.LEFT = MOUSE.ROTATE;
    controls.mouseButtons.MIDDLE = MOUSE.DOLLY;
    controls.mouseButtons.RIGHT = MOUSE.ROTATE;
    controls.touches.ONE = TOUCH.ROTATE;
    controls.touches.TWO = TOUCH.DOLLY_PAN;
  } else {
    controls.mouseButtons.LEFT = -1 as unknown as typeof controls.mouseButtons.LEFT;
    controls.mouseButtons.MIDDLE = MOUSE.DOLLY;
    controls.mouseButtons.RIGHT = MOUSE.ROTATE;
    controls.touches.ONE = -1 as unknown as typeof controls.touches.ONE;
    controls.touches.TWO = TOUCH.DOLLY_PAN;
  }
  canvas.style.cursor = activeTool === 'orbit' ? 'grab' : 'none';
  brushRing.classList.toggle('is-invert', Boolean(stroke?.altKey));
  updateRingVisual();
}

function setTool(tool: Tool): void {
  if (stroke) return;
  activeTool = tool;
  toolButtons.forEach((button) => {
    const active = button.dataset.tool === tool;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  applyPreviewToolState();
  updateBrushUI();
  if (vertexCount > 0) updateEditedCount();
}

/* ---------------------------------------------------------------- loading */

async function loadAvatar(): Promise<void> {
  if (!supabase) {
    showView('config');
    return;
  }
  if (!avatarId) {
    showError('No avatar ID was given. Open the avatar editor from Gaussian Avatar Studio with the Sculpt avatar icon.');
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

    setLoading('Loading avatar…', 'Downloading avatar ZIP and rig…');
    const { data, error } = await supabase.from('avatars').select('*').eq('id', avatarId).maybeSingle();
    if (error) throw error;
    if (!data) throw new Error(`Avatar "${avatarId}" was not found in the database.`);
    row = data as AvatarRow;
    backgroundPreset = normalizeBackground(row.background) ?? { ...DEFAULT_BACKGROUND };
    ghostEdges = backgroundPreset.mode === 'image'
      ? { ...GHOST_EDGE_DEFAULTS, ...(backgroundPreset.ghost ?? {}) }
      : { ...GHOST_EDGE_DEFAULTS };
    lightingPreset = normalizeLighting(row.lighting) ?? { ...LIGHT_DEFAULTS };
    if (pendingBackgroundObjectUrl) {
      previewImageCache.delete(pendingBackgroundObjectUrl);
      URL.revokeObjectURL(pendingBackgroundObjectUrl);
      pendingBackgroundObjectUrl = null;
    }
    pendingBackgroundFile = null;
    previewImageCache.clear();
    subtitleEl.textContent = `${row.label} · ${row.id}`;
    labLink.href = `./gaussian-lab.html?avatar=${encodeURIComponent(row.id)}`;
    document.title = `${row.id} — Avatar Sculpt Editor — Gaussian Avatar Studio`;

    const response = await fetch(row.url);
    if (!response.ok) throw new Error(`Avatar ZIP download failed (HTTP ${response.status}).`);
    const zipBuffer = await response.arrayBuffer();
    if (zipBuffer.byteLength > MAX_ZIP_BYTES) throw new Error('Avatar ZIP is larger than 25 MB.');
    const zip = await JSZip.loadAsync(zipBuffer);
    const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir);
    const offsetPath = names.find((name) => name === 'offset.ply' || name.endsWith('/offset.ply'));
    if (!offsetPath) throw new Error('Avatar ZIP is missing offset.ply.');
    const rootFolder = offsetPath.includes('/') ? offsetPath.slice(0, offsetPath.lastIndexOf('/')) : '';
    const offsetBytes = await zip.files[offsetPath].async('uint8array');
    const files: OtherZipFile[] = [];
    for (const name of names) {
      if (name === offsetPath) continue;
      const relative = rootFolder && name.startsWith(`${rootFolder}/`) ? name.slice(rootFolder.length + 1) : name;
      files.push({ name: relative, bytes: await zip.files[name].async('uint8array') });
    }
    const skinFile = files.find((file) => file.name === 'skin.glb' || file.name.endsWith('/skin.glb'));
    if (!skinFile) throw new Error('Avatar ZIP is missing skin.glb.');

    const ply = parsePly(offsetBytes);
    const rig = parseRigPositions(skinFile.bytes);
    if (rig.length !== ply.xyz.length) {
      throw new Error(`Rig has ${rig.length / 3} vertices but offset.ply has ${ply.vertexCount} splats.`);
    }
    vertexCount = ply.vertexCount;
    rigBind = rig;
    plyBytes = offsetBytes;
    plyHeaderEnd = ply.headerEnd;
    plyStride = ply.stride;
    plyOffsets = ply.offsets;
    otherFiles = files;

    centers = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i += 1) {
      const b = i * 3;
      centers[b] = rig[b] + ply.xyz[b];
      centers[b + 1] = rig[b + 1] + ply.xyz[b + 1];
      centers[b + 2] = rig[b + 2] + ply.xyz[b + 2];
    }
    baselineCenters = centers.slice();
    colors = ply.colors;
    opacities = ply.opacities;
    sizes = ply.sizes;
    neighbors = buildNeighbors(centers, vertexCount);

    storagePath = row.storage_path ?? `${row.id}.zip`;
    const storageFileName = storagePath.split('/').pop() || `${row.id}.zip`;
    folderName = storageFileName.replace(/\.zip$/i, '') || row.id;
    factSplats.textContent = vertexCount.toLocaleString('en-US');
    factPath.textContent = storagePath;
    factPath.title = storagePath;

    undoStack.length = 0;
    redoStack.length = 0;
    editedCount = 0;
    showView('app');
    initPreview();
    buildPreviewGeometry();
    resizePreview();
    setTool('orbit');
    updateBrushUI();
    applyAppearancePreview();
    updateEditedCount();
    applyPreviewToolState();
    setMessage(`Loaded ${vertexCount.toLocaleString('en-US')} splats. Pick a brush to sculpt.`);
    // Wait one frame so the layout size is final, then render once.
    requestAnimationFrame(() => resizePreview());
  } catch (error) {
    console.error('[editor] failed to load avatar', error);
    showError(describeError(error));
  }
}

/* ------------------------------------------------------------------ saving */

async function buildEditedZip(): Promise<{ blob: Blob; ply: Uint8Array }> {
  if (vertexCount === 0) throw new Error('No avatar loaded.');
  const ply = new Uint8Array(plyBytes);
  const dataView = new DataView(ply.buffer, ply.byteOffset, ply.byteLength);
  for (let i = 0; i < vertexCount; i += 1) {
    const b = i * 3;
    // Leave untouched rows byte-identical so loading + saving does not drift
    // floating-point offsets and only edited splats are rewritten.
    if (
      Math.abs(centers[b] - baselineCenters[b]) <= 1e-7 &&
      Math.abs(centers[b + 1] - baselineCenters[b + 1]) <= 1e-7 &&
      Math.abs(centers[b + 2] - baselineCenters[b + 2]) <= 1e-7
    ) {
      continue;
    }
    const base = plyHeaderEnd + i * plyStride;
    dataView.setFloat32(base + plyOffsets.x, centers[b] - rigBind[b], true);
    dataView.setFloat32(base + plyOffsets.y, centers[b + 1] - rigBind[b + 1], true);
    dataView.setFloat32(base + plyOffsets.z, centers[b + 2] - rigBind[b + 2], true);
  }
  const zip = new JSZip();
  const root = zip.folder(folderName);
  if (!root) throw new Error('Could not create ZIP folder.');
  root.file('offset.ply', ply);
  for (const file of otherFiles) {
    root.file(file.name, file.bytes);
  }
  const blob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
    mimeType: 'application/zip',
  });
  return { blob, ply };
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
    const { data } = supabase.storage.from('thumbnails').getPublicUrl(path);
    const thumbnailUrl = `${data.publicUrl}?v=${Date.now()}`;
    const { error } = await supabase.from('avatars').update({ thumbnail_url: thumbnailUrl }).eq('id', row.id);
    if (error) throw error;
    row.thumbnail_url = thumbnailUrl;
  } catch (error) {
    console.warn('[editor] thumbnail refresh failed', error);
  }
}

async function saveToDatabase(): Promise<void> {
  if (!supabase || !row || saving || loading) return;
  saving = true;
  updateHistoryButtons();
  setMessage('Preparing changes…');
  try {
    let backgroundToSave: BackgroundPreset = { ...backgroundPreset };
    if (backgroundToSave.mode === 'image') {
      if (pendingBackgroundFile) {
        const ext = (pendingBackgroundFile.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
        const bgPath = `${row.id}-${Date.now()}.${ext}`;
        setMessage('Uploading background image…');
        const { error: bgUploadError } = await supabase.storage
          .from('backgrounds')
          .upload(bgPath, pendingBackgroundFile, {
            upsert: false,
            contentType: pendingBackgroundFile.type || 'image/jpeg',
          });
        if (bgUploadError) throw bgUploadError;
        const { data: bgUrl } = supabase.storage.from('backgrounds').getPublicUrl(bgPath);
        backgroundToSave = { mode: 'image', url: bgUrl.publicUrl, ghost: { ...ghostEdges } };
      } else if (!backgroundToSave.url) {
        backgroundToSave = { mode: 'studio' };
      } else {
        backgroundToSave = { ...backgroundToSave, ghost: { ...ghostEdges } };
      }
    }

    const updates: Record<string, unknown> = {
      background: backgroundToSave,
      lighting: { ...lightingPreset },
    };

    if (editedCount > 0) {
      setMessage('Building edited ZIP…');
      const { blob, ply } = await buildEditedZip();
      if (blob.size > MAX_ZIP_BYTES) throw new Error('Edited ZIP is larger than 25 MB.');
      const path = storagePath || `${row.id}.zip`;
      setMessage('Uploading edited ZIP to Supabase Storage…');
      const { error: uploadError } = await supabase.storage
        .from('avatars')
        .upload(path, blob, { upsert: true, contentType: 'application/zip' });
      if (uploadError) throw uploadError;
      const { data: publicData } = supabase.storage.from('avatars').getPublicUrl(path);
      updates.url = publicData.publicUrl;
      updates.storage_path = path;
      row.url = publicData.publicUrl;
      row.storage_path = path;
      storagePath = path;
      factPath.textContent = path;
      factPath.title = path;
      plyBytes = ply;
      baselineCenters = centers.slice();
      undoStack.length = 0;
      redoStack.length = 0;
    }

    setMessage('Saving avatar settings…');
    const { error: updateError } = await supabase.from('avatars').update(updates).eq('id', row.id);
    if (updateError) throw updateError;
    row.background = backgroundToSave;
    row.lighting = { ...lightingPreset };
    backgroundPreset = { ...backgroundToSave };
    if (pendingBackgroundObjectUrl) {
      previewImageCache.delete(pendingBackgroundObjectUrl);
      URL.revokeObjectURL(pendingBackgroundObjectUrl);
      pendingBackgroundObjectUrl = null;
    }
    pendingBackgroundFile = null;
    applyAppearancePreview();
    updateEditedCount();
    setMessage(editedCount === 0 && !updates.url ? 'Saved background & lighting.' : `Saved to database (${storagePath}). Open the lab to preview it.`);
    void refreshAvatarThumbnail();
  } catch (error) {
    console.error('[editor] save failed', error);
    setMessage(`Save failed: ${describeError(error)}`, true);
  } finally {
    saving = false;
    updateHistoryButtons();
  }
}

async function downloadZip(): Promise<void> {
  if (saving || loading) return;
  try {
    setMessage('Building edited ZIP…');
    const { blob } = await buildEditedZip();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${folderName}.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
    setMessage('ZIP downloaded.');
  } catch (error) {
    setMessage(`Download failed: ${describeError(error)}`, true);
  }
}

/* ------------------------------------------------------------------- init */

function bindEvents(): void {
  toolButtons.forEach((button) => {
    button.addEventListener('click', () => {
      const tool = button.dataset.tool as Tool | undefined;
      if (tool === 'orbit' || tool === 'elevate' || tool === 'push' || tool === 'smooth' || tool === 'flatten') {
        setTool(tool);
      }
    });
  });
  radiusInput.addEventListener('input', () => {
    brushRadius = Number(radiusInput.value) || 64;
    updateBrushUI();
  });
  strengthInput.addEventListener('input', () => {
    brushStrength = Math.min(1, Math.max(0.05, Number(strengthInput.value) || 0.4));
    updateBrushUI();
  });
  depthInput.addEventListener('input', () => {
    depthReach = Math.min(0.2, Math.max(0.015, Number(depthInput.value) || 0.06));
    updateBrushUI();
  });
  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);
  resetBtn.addEventListener('click', resetToSaved);
  downloadBtn.addEventListener('click', () => {
    void downloadZip();
  });
  saveBtn.addEventListener('click', () => {
    void saveToDatabase();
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
      applyAppearancePreview();
    });
  });
  bgSwatches.forEach((swatch) => {
    swatch.addEventListener('click', () => {
      backgroundPreset = {
        mode: 'gradient',
        from: swatch.dataset.from ?? '#0b1220',
        to: swatch.dataset.to ?? '#1d4ed8',
      };
      applyAppearancePreview();
    });
  });
  bgFromInput.addEventListener('input', () => {
    const from = HEX_COLOR.test(bgFromInput.value) ? bgFromInput.value.toLowerCase() : '#0b1220';
    const to = HEX_COLOR.test(bgToInput.value) ? bgToInput.value.toLowerCase() : '#1d4ed8';
    backgroundPreset = { mode: 'gradient', from, to };
    applyAppearancePreview();
  });
  bgToInput.addEventListener('input', () => {
    const from = HEX_COLOR.test(bgFromInput.value) ? bgFromInput.value.toLowerCase() : '#0b1220';
    const to = HEX_COLOR.test(bgToInput.value) ? bgToInput.value.toLowerCase() : '#1d4ed8';
    backgroundPreset = { mode: 'gradient', from, to };
    applyAppearancePreview();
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
    if (pendingBackgroundObjectUrl) {
      previewImageCache.delete(pendingBackgroundObjectUrl);
      URL.revokeObjectURL(pendingBackgroundObjectUrl);
    }
    pendingBackgroundFile = file;
    pendingBackgroundObjectUrl = URL.createObjectURL(file);
    backgroundPreset = { mode: 'image', url: pendingBackgroundObjectUrl };
    applyAppearancePreview();
    setMessage(`Background image selected: ${file.name}. Save to upload it.`);
  });
  bgClearBtn.addEventListener('click', () => {
    if (pendingBackgroundObjectUrl) {
      previewImageCache.delete(pendingBackgroundObjectUrl);
      URL.revokeObjectURL(pendingBackgroundObjectUrl);
      pendingBackgroundObjectUrl = null;
    }
    pendingBackgroundFile = null;
    bgFileInput.value = '';
    ghostEdges = { ...GHOST_EDGE_DEFAULTS };
    backgroundPreset = { ...DEFAULT_BACKGROUND };
    applyAppearancePreview();
    setMessage('Background image removed — using Studio.');
  });
  ghostEnabledInput.addEventListener('change', () => {
    ghostEdges = { ...ghostEdges, enabled: ghostEnabledInput.checked };
    applyAppearancePreview();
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
    applyAppearancePreview();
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
    applyAppearancePreview();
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
    applyAppearancePreview();
  });
  ghostResetBtn.addEventListener('click', () => {
    ghostEdges = { ...GHOST_EDGE_DEFAULTS, enabled: true };
    applyAppearancePreview();
  });
  lightSwatches.forEach((swatch) => {
    swatch.addEventListener('click', () => {
      const color = swatch.dataset.lightColor;
      if (!color || !HEX_COLOR.test(color)) return;
      lightingPreset = { ...lightingPreset, color: color.toLowerCase() };
      applyAppearancePreview();
    });
  });
  lightColorInput.addEventListener('input', () => {
    if (!HEX_COLOR.test(lightColorInput.value)) return;
    lightingPreset = { ...lightingPreset, color: lightColorInput.value.toLowerCase() };
    applyAppearancePreview();
  });
  lightBrightnessInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, brightness: clampNumber(lightBrightnessInput.value, 0.55, 1.6, LIGHT_DEFAULTS.brightness) };
    applyAppearancePreview();
  });
  lightIntensityInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, intensity: clampNumber(lightIntensityInput.value, 0, 1, LIGHT_DEFAULTS.intensity) };
    applyAppearancePreview();
  });
  lightXInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, x: clampNumber(lightXInput.value, 0, 100, LIGHT_DEFAULTS.x) };
    applyAppearancePreview();
  });
  lightYInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, y: clampNumber(lightYInput.value, 0, 100, LIGHT_DEFAULTS.y) };
    applyAppearancePreview();
  });
  lightZInput.addEventListener('input', () => {
    lightingPreset = { ...lightingPreset, z: clampNumber(lightZInput.value, 0, 100, LIGHT_DEFAULTS.z) };
    applyAppearancePreview();
  });
  lightResetBtn.addEventListener('click', () => {
    lightingPreset = { ...LIGHT_DEFAULTS };
    applyAppearancePreview();
  });

  window.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      redo();
      return;
    }
    if (event.key === '1') setTool('orbit');
    else if (event.key === '2') setTool('elevate');
    else if (event.key === '3') setTool('push');
    else if (event.key === '4') setTool('smooth');
    else if (event.key === '5') setTool('flatten');
    else if (event.key.toLowerCase() === '[') {
      brushRadius = Math.max(10, brushRadius - 6);
      updateBrushUI();
    } else if (event.key.toLowerCase() === ']') {
      brushRadius = Math.min(180, brushRadius + 6);
      updateBrushUI();
    }
  });
}

function exposeDebugApi(): void {
  (window as unknown as { __avatarEditor?: unknown }).__avatarEditor = {
    avatarId,
    getState: () => ({
      loaded: vertexCount > 0,
      saving,
      loading,
      avatarId,
      rowId: row?.id ?? null,
      splats: vertexCount,
      editedCount,
      tool: activeTool,
      radius: brushRadius,
      strength: brushStrength,
      depthReach,
      undoDepth: undoStack.length,
      redoDepth: redoStack.length,
      message: messageEl.textContent,
      storagePath,
      folderName,
      background: backgroundPreset,
      ghost: ghostEdges,
      lighting: lightingPreset,
      hasPendingBackground: Boolean(pendingBackgroundFile),
      centers: vertexCount > 0 ? Array.from(centers.subarray(0, Math.min(centsLengthForDebug(), centers.length))) : [],
    }),
    getCenter: (index: number) => {
      if (index < 0 || index >= vertexCount) return null;
      return [centers[index * 3], centers[index * 3 + 1], centers[index * 3 + 2]];
    },
    setTool,
    undo,
    redo,
    reset: resetToSaved,
    findEditedIndices: () => {
      const changed: number[] = [];
      for (let i = 0; i < vertexCount; i += 1) {
        const b = i * 3;
        if (
          Math.abs(centers[b] - baselineCenters[b]) > 1e-6 ||
          Math.abs(centers[b + 1] - baselineCenters[b + 1]) > 1e-6 ||
          Math.abs(centers[b + 2] - baselineCenters[b + 2]) > 1e-6
        ) {
          changed.push(i);
        }
      }
      return changed;
    },
    project: (index: number) => {
      if (!camera || index < 0 || index >= vertexCount) return null;
      camera.updateMatrixWorld();
      const projection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const e = projection.elements;
      const b = index * 3;
      const x = centers[b];
      const y = centers[b + 1];
      const z = centers[b + 2];
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (w <= 0.001) return null;
      const sx = ((e[0] * x + e[4] * y + e[8] * z + e[12]) / w * 0.5 + 0.5) * width;
      const sy = (1 - ((e[1] * x + e[5] * y + e[9] * z + e[13]) / w * 0.5 + 0.5)) * height;
      return { x: sx, y: sy, depth: w, width, height };
    },
    buildEditedZip: async () => {
      const { blob } = await buildEditedZip();
      return { size: blob.size, type: blob.type };
    },
  };
}

function centsLengthForDebug(): number {
  return Math.min(30, vertexCount * 3);
}

bindEvents();
showView('loading');
setLoading('Loading editor…', 'Checking configuration and admin session…');
exposeDebugApi();
if (!configured) {
  showView('config');
} else {
  void loadAvatar();
}
