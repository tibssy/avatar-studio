import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import JSZip from 'jszip';
import * as THREE from 'three';
import { MOUSE, TOUCH } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { generateAvatarThumbnail } from './thumbnails';
import {
  PRIVATE_AVATAR_BUCKET,
  privateAvatarAssetPath,
  publicStorageUrl,
  signAvatarAsset,
} from './lib/avatarStorage';
import './editor.css';

/* ------------------------------------------------------------------- types */

interface AvatarRow {
  id: string;
  label: string;
  subtitle: string;
  url: string;
  storage_path: string | null;
  share_token?: string | null;
  published: boolean;
  is_default: boolean;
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
  opacityLogits: Float32Array;
  scaleLogs: Float32Array;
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

type Tool = 'orbit' | 'elevate' | 'push' | 'smooth' | 'flatten' | 'blur' | 'transparent' | 'eraser';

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
  lastDabX: number;
  lastDabY: number;
}

interface HistorySnapshot {
  centers: Float32Array;
  opacityLogits: Float32Array;
  scaleLogs: Float32Array;
  faceWidth: number;
}

interface FaceWidthGesture {
  startCenters: Float32Array;
  startWidth: number;
}

const HEAD_CENTER = new THREE.Vector3(0, 1.67, 0);
const MAX_UNDO = 24;
const PREVIEW_LIGHT_INTENSITY = 0.28;
const ELEVATE_SPEED = 0.11; // metres/second at strength 1 and brush centre
const BLUR_SPEED = 2.0; // log-scale units/second at strength 1 and brush centre
const SCALE_LOG_MIN = -12;
const SCALE_LOG_MAX = Math.log(0.08);
const TRANSPARENCY_STEP_MIN = 0.01;
const TRANSPARENCY_STEP_MAX = 0.2;
const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const FACE_WIDTH_MIN = 0.8;
const FACE_WIDTH_MAX = 1.2;
const FACE_WIDTH_Y_LOW_ZERO = 1.49;
const FACE_WIDTH_Y_LOW_FULL = 1.55;
const FACE_WIDTH_Y_HIGH_FULL = 1.74;
const FACE_WIDTH_Y_HIGH_ZERO = 1.8;
const ERASED_OPACITY_LOGIT = -30;

const TOOL_HELP: Record<Tool, string> = {
  orbit: 'Left-drag (or one finger) to orbit · right-drag to orbit · wheel to zoom. Pick a brush to sculpt.',
  elevate: 'Hold left-drag to raise the surface along its outward normal. Hold Alt to press inward.',
  push: 'Press on the surface and drag to push/pull it across the view plane. Right-drag still orbits.',
  smooth: 'Hold left-drag to relax lumps and soften the surface.',
  flatten: 'Hold left-drag to flatten the patch toward its average plane.',
  blur: 'Hold left-drag to soften splats by enlarging their Gaussian scale. Hold Alt to sharpen.',
  transparent: 'Hold left-drag to fade splats transparent in small steps. Repeat or drag to fade further.',
  eraser: 'Hold left-drag to erase splats under the eraser across the visible depth. Right-drag orbits · wheel zoom.',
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
const transparencyStepRow = need<HTMLElement>('ed-transparency-step-row');
const transparencyStepInput = need<HTMLInputElement>('ed-transparency-step');
const transparencyStepOut = need<HTMLOutputElement>('ed-transparency-step-out');
const depthInput = need<HTMLInputElement>('ed-depth');
const depthOut = need<HTMLOutputElement>('ed-depth-out');
const faceWidthInput = need<HTMLInputElement>('ed-face-width');
const faceWidthOut = need<HTMLOutputElement>('ed-face-width-out');
const factSplats = need<HTMLElement>('ed-fact-splats');
const factEdited = need<HTMLElement>('ed-fact-edited');
const factPath = need<HTMLElement>('ed-fact-path');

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
let opacityLogits: Float32Array<ArrayBufferLike> = new Float32Array(0);
let baselineOpacityLogits: Float32Array<ArrayBufferLike> = new Float32Array(0);
let scaleLogs: Float32Array<ArrayBufferLike> = new Float32Array(0);
let baselineScaleLogs: Float32Array<ArrayBufferLike> = new Float32Array(0);
let sizes: Float32Array<ArrayBufferLike> = new Float32Array(0);
let neighbors: number[][] = [];
let neighborsReady = false;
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
let transparencyStep = 0.05;
let depthReach = 0.06;
let faceWidth = 1;
let faceWidthGesture: FaceWidthGesture | null = null;
let stroke: StrokeState | null = null;
let hoverPos: { x: number; y: number } | null = null;

const undoStack: HistorySnapshot[] = [];
const redoStack: HistorySnapshot[] = [];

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

function updateBrushUI(): void {
  activeToolEl.textContent = activeTool.charAt(0).toUpperCase() + activeTool.slice(1);
  toolHelpEl.textContent = TOOL_HELP[activeTool];
  const toolLabel = activeTool.charAt(0).toUpperCase() + activeTool.slice(1);
  const eraser = activeTool === 'eraser';
  const transparent = activeTool === 'transparent';
  hintEl.textContent = activeTool === 'orbit'
    ? 'Left-drag orbit · right-drag orbit · wheel zoom'
    : eraser
      ? `Eraser · ${brushRadius}px · right-drag orbit · wheel zoom`
      : transparent
        ? `Transparent brush · ${brushRadius}px · step ${Math.round(transparencyStep * 100)}% · right-drag orbit · wheel zoom`
        : `${toolLabel} brush · ${brushRadius}px · strength ${Math.round(brushStrength * 100)}% · right-drag orbit · Alt invert`;
  radiusOut.textContent = `${brushRadius} px`;
  strengthOut.textContent = `${Math.round(brushStrength * 100)}%`;
  transparencyStepOut.textContent = `${Math.round(transparencyStep * 100)}%`;
  depthOut.textContent = formatCm(depthReach);
  radiusInput.value = String(brushRadius);
  strengthInput.value = String(brushStrength);
  transparencyStepInput.value = String(Math.round(transparencyStep * 100));
  depthInput.value = String(depthReach);
  const strengthDisabled = eraser || transparent;
  const depthDisabled = eraser;
  transparencyStepRow.hidden = !transparent;
  transparencyStepInput.disabled = !transparent;
  strengthInput.disabled = strengthDisabled;
  depthInput.disabled = depthDisabled;
  strengthOut.closest('.ed-slider')?.classList.toggle('is-disabled', strengthDisabled);
  depthOut.closest('.ed-slider')?.classList.toggle('is-disabled', depthDisabled);
}

function updateFaceWidthUI(): void {
  const percent = Math.round(faceWidth * 100);
  faceWidthInput.value = String(percent);
  faceWidthOut.textContent = `${percent}%`;
}

function updateHistoryButtons(): void {
  const enabled = Boolean(row) && !saving && !loading;
  undoBtn.disabled = !enabled || undoStack.length === 0;
  redoBtn.disabled = !enabled || redoStack.length === 0;
  resetBtn.disabled = !enabled || editedCount === 0;
  downloadBtn.disabled = !enabled;
  saveBtn.disabled = !enabled || editedCount === 0;
  faceWidthInput.disabled = !enabled;
  saveBtn.textContent = saving ? 'Saving…' : 'Save changes';
}

function updateEditedCount(): void {
  let changed = 0;
  for (let i = 0; i < vertexCount; i += 1) {
    const b = i * 3;
    if (
      Math.abs(centers[b] - baselineCenters[b]) > 1e-6 ||
      Math.abs(centers[b + 1] - baselineCenters[b + 1]) > 1e-6 ||
      Math.abs(centers[b + 2] - baselineCenters[b + 2]) > 1e-6 ||
      Math.abs(opacityLogits[i] - baselineOpacityLogits[i]) > 1e-6 ||
      Math.abs(scaleLogs[b] - baselineScaleLogs[b]) > 1e-6 ||
      Math.abs(scaleLogs[b + 1] - baselineScaleLogs[b + 1]) > 1e-6 ||
      Math.abs(scaleLogs[b + 2] - baselineScaleLogs[b + 2]) > 1e-6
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
  const opacityLogit = new Float32Array(vertexCountParsed);
  const scaleLog = new Float32Array(vertexCountParsed * 3);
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
    opacityLogit[i] = rawOpacity;
    opacity[i] = 1 / (1 + Math.exp(-rawOpacity));
    const rawSx = dataView.getFloat32(base + offsets.scale_0, true);
    const rawSy = dataView.getFloat32(base + offsets.scale_1, true);
    const rawSz = dataView.getFloat32(base + offsets.scale_2, true);
    scaleLog[i * 3] = rawSx;
    scaleLog[i * 3 + 1] = rawSy;
    scaleLog[i * 3 + 2] = rawSz;
    const sx = Math.exp(rawSx);
    const sy = Math.exp(rawSy);
    const sz = Math.exp(rawSz);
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
    opacityLogits: opacityLogit,
    scaleLogs: scaleLog,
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
  const maxDistance = 0.04;
  const maxDistanceSq = maxDistance * maxDistance;
  // Keep only a handful of splats per grid cell.  The old 0.03 m grid with a
  // 27-cell scan + full sort per vertex became multi-minute on 80k+ avatars.
  const estimatedSurfaceArea = 0.22; // m^2 for head + hair/hat/collar
  const targetPerCell = 14;
  const cellSize = Math.max(
    0.0035,
    Math.min(0.02, Math.sqrt((estimatedSurfaceArea * targetPerCell) / Math.max(1, count))),
  );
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

  const maxRing = Math.ceil(maxDistance / cellSize);
  const ringOffsets: Array<Array<[number, number, number]>> = [];
  for (let ring = 0; ring <= maxRing; ring += 1) {
    const offsets: Array<[number, number, number]> = [];
    for (let dx = -ring; dx <= ring; dx += 1) {
      for (let dy = -ring; dy <= ring; dy += 1) {
        for (let dz = -ring; dz <= ring; dz += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) === ring) {
            offsets.push([dx, dy, dz]);
          }
        }
      }
    }
    ringOffsets.push(offsets);
  }

  const result: number[][] = new Array(count);
  const topIdx = new Int32Array(8);
  const topD2 = new Float32Array(8);
  for (let i = 0; i < count; i += 1) {
    const base = i * 3;
    const px = positions[base];
    const py = positions[base + 1];
    const pz = positions[base + 2];
    const cx = Math.floor(px / cellSize);
    const cy = Math.floor(py / cellSize);
    const cz = Math.floor(pz / cellSize);
    let topCount = 0;
    let maxVal = -1;
    let maxPos = 0;
    for (let ring = 0; ring <= maxRing; ring += 1) {
      for (const [dx, dy, dz] of ringOffsets[ring]) {
        const bucket = cells.get(cellKey(cx + dx, cy + dy, cz + dz));
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b += 1) {
          const j = bucket[b];
          if (j === i) continue;
          const jb = j * 3;
          const ddx = positions[jb] - px;
          const ddy = positions[jb + 1] - py;
          const ddz = positions[jb + 2] - pz;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 > maxDistanceSq) continue;
          if (topCount < 8) {
            topIdx[topCount] = j;
            topD2[topCount] = d2;
            if (d2 > maxVal) {
              maxVal = d2;
              maxPos = topCount;
            }
            topCount += 1;
          } else if (d2 < maxVal) {
            topIdx[maxPos] = j;
            topD2[maxPos] = d2;
            maxVal = topD2[0];
            maxPos = 0;
            for (let k = 1; k < 8; k += 1) {
              if (topD2[k] > maxVal) {
                maxVal = topD2[k];
                maxPos = k;
              }
            }
          }
        }
      }
      // Cells in the next ring are all at least ring*cellSize away, so once our
      // 8th-nearest candidate is closer than that we can stop expanding.
      if (topCount === 8 && maxVal <= (ring * cellSize) * (ring * cellSize)) break;
    }
    const chosen: Array<[number, number]> = [];
    for (let k = 0; k < topCount; k += 1) chosen.push([topIdx[k], topD2[k]]);
    chosen.sort((a, b) => a[1] - b[1]);
    result[i] = chosen.map(([j]) => j);
  }
  return result;
}

function ensureNeighbors(): void {
  if (neighborsReady || vertexCount === 0) return;
  neighbors = buildNeighbors(centers, vertexCount);
  neighborsReady = true;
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

function isContinuousTool(tool: Tool): tool is 'elevate' | 'smooth' | 'flatten' | 'blur' {
  return tool === 'elevate' || tool === 'smooth' || tool === 'flatten' || tool === 'blur';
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
        uLightIntensity: { value: PREVIEW_LIGHT_INTENSITY },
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

function selectAt(px: number, py: number, options: { allDepths?: boolean } = {}): Selection | null {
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
  if (options.allDepths) {
    return {
      indices: candidateIndices,
      weights: new Array<number>(candidateIndices.length).fill(1),
      minDepth,
      avgDepth: minDepth,
    };
  }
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

function sizeForScaleLogs(i: number): number {
  const b = i * 3;
  const sx = Math.exp(scaleLogs[b]);
  const sy = Math.exp(scaleLogs[b + 1]);
  const sz = Math.exp(scaleLogs[b + 2]);
  const sigma = Math.sqrt((sx * sx + sy * sy + sz * sz) / 3);
  return Math.min(0.03, Math.max(0.0005, sigma * 4.6));
}

function updateSizeForIndex(i: number): void {
  sizes[i] = sizeForScaleLogs(i);
}

function recomputeAllSizes(): void {
  for (let i = 0; i < vertexCount; i += 1) sizes[i] = sizeForScaleLogs(i);
}

function applyContinuousStroke(tool: 'elevate' | 'smooth' | 'flatten' | 'blur', px: number, py: number, altKey: boolean, dt: number): void {
  const selection = selectAt(px, py);
  if (!selection) return;
  let changed = false;
  if (tool === 'blur') {
    const sign = altKey ? -1 : 1;
    const amount = brushStrength * BLUR_SPEED * dt * sign;
    for (let k = 0; k < selection.indices.length; k += 1) {
      const i = selection.indices[k];
      const b = i * 3;
      const delta = amount * selection.weights[k];
      if (Math.abs(delta) < 1e-7) continue;
      let rowChanged = false;
      for (let c = 0; c < 3; c += 1) {
        const next = Math.min(SCALE_LOG_MAX, Math.max(SCALE_LOG_MIN, scaleLogs[b + c] + delta));
        if (Math.abs(next - scaleLogs[b + c]) > 1e-8) {
          scaleLogs[b + c] = next;
          rowChanged = true;
        }
      }
      if (rowChanged) {
        updateSizeForIndex(i);
        changed = true;
      }
    }
  } else if (tool === 'elevate') {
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
    ensureNeighbors();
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

/* ---------------------------------------------------------------- eraser */

function syncOpacitiesFromLogits(): void {
  for (let i = 0; i < vertexCount; i += 1) {
    opacities[i] = 1 / (1 + Math.exp(-opacityLogits[i]));
  }
}

function eraseSelection(selection: Selection): boolean {
  let changed = false;
  for (let k = 0; k < selection.indices.length; k += 1) {
    const i = selection.indices[k];
    if (opacityLogits[i] <= ERASED_OPACITY_LOGIT + 1e-4) continue;
    opacityLogits[i] = ERASED_OPACITY_LOGIT;
    opacities[i] = 0;
    changed = true;
  }
  if (changed) markPositionsChanged();
  return changed;
}

function applyEraserAt(px: number, py: number): boolean {
  const selection = selectAt(px, py, { allDepths: true });
  if (!selection) return false;
  return eraseSelection(selection);
}

function applyEraserSegment(x0: number, y0: number, x1: number, y1: number): boolean {
  const distance = Math.hypot(x1 - x0, y1 - y0);
  const step = Math.max(4, brushRadius * 0.35);
  const count = Math.max(1, Math.ceil(distance / step));
  let changed = false;
  for (let s = 0; s <= count; s += 1) {
    const t = count === 0 ? 0 : s / count;
    if (applyEraserAt(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t)) changed = true;
  }
  return changed;
}

/* --------------------------------------------------------- transparent */

function applyTransparencyAt(px: number, py: number): boolean {
  const selection = selectAt(px, py);
  if (!selection) return false;
  let changed = false;
  for (let k = 0; k < selection.indices.length; k += 1) {
    const i = selection.indices[k];
    const current = Math.min(1, Math.max(0, 1 / (1 + Math.exp(-opacityLogits[i]))));
    if (current <= 1e-4) continue;
    const reduction = transparencyStep * Math.max(0.05, selection.weights[k]);
    const next = Math.max(0, current - reduction);
    if (current - next <= 1e-7) continue;
    if (next <= 0.001) {
      opacityLogits[i] = ERASED_OPACITY_LOGIT;
      opacities[i] = 0;
    } else {
      opacityLogits[i] = Math.log(next / (1 - next));
      opacities[i] = next;
    }
    changed = true;
  }
  if (changed) markPositionsChanged();
  return changed;
}

function applyTransparencyStrokeSegment(strokeState: StrokeState, x: number, y: number): boolean {
  const spacing = Math.max(5, brushRadius * 0.25);
  let dx = x - strokeState.lastDabX;
  let dy = y - strokeState.lastDabY;
  const distance = Math.hypot(dx, dy);
  if (distance < spacing) return false;
  const count = Math.floor(distance / spacing);
  const ux = dx / distance;
  const uy = dy / distance;
  let changed = false;
  for (let s = 1; s <= count; s += 1) {
    const tx = strokeState.lastDabX + ux * spacing * s;
    const ty = strokeState.lastDabY + uy * spacing * s;
    if (applyTransparencyAt(tx, ty)) changed = true;
  }
  strokeState.lastDabX += ux * spacing * count;
  strokeState.lastDabY += uy * spacing * count;
  return changed;
}

/* ------------------------------------------------------------- face shape */

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function faceWidthWeight(y: number): number {
  return (
    smoothstep(FACE_WIDTH_Y_LOW_ZERO, FACE_WIDTH_Y_LOW_FULL, y) *
    (1 - smoothstep(FACE_WIDTH_Y_HIGH_FULL, FACE_WIDTH_Y_HIGH_ZERO, y))
  );
}

function clampFaceWidth(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(FACE_WIDTH_MAX, Math.max(FACE_WIDTH_MIN, value));
}

function applyFaceWidthFrom(
  startCenters: Float32Array,
  startWidth: number,
  nextWidth: number,
): void {
  if (vertexCount === 0) return;
  const ratio = nextWidth / startWidth;
  const delta = ratio - 1;
  for (let i = 0; i < vertexCount; i += 1) {
    const b = i * 3;
    const weight = faceWidthWeight(startCenters[b + 1]);
    centers[b] = startCenters[b] * (1 + delta * weight);
    centers[b + 1] = startCenters[b + 1];
    centers[b + 2] = startCenters[b + 2];
  }
  markPositionsChanged();
}

function finishFaceWidthGesture(): void {
  const gesture = faceWidthGesture;
  if (!gesture) return;
  faceWidthGesture = null;
  if (Math.abs(faceWidth - gesture.startWidth) < 1e-9) {
    centers.set(gesture.startCenters);
    markPositionsChanged();
    updateEditedCount();
    return;
  }
  undoStack.push({
    centers: gesture.startCenters,
    opacityLogits: opacityLogits.slice(),
    scaleLogs: scaleLogs.slice(),
    faceWidth: gesture.startWidth,
  });
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack.length = 0;
  updateEditedCount();
  setMessage(
    faceWidth > 1
      ? `Face width ${Math.round(faceWidth * 100)}% — rounder.`
      : `Face width ${Math.round(faceWidth * 100)}% — slimmer.`,
  );
}

function onFaceWidthInput(): void {
  if (!row || saving || loading) return;
  const nextWidth = clampFaceWidth(Number(faceWidthInput.value) / 100);
  if (!faceWidthGesture) {
    faceWidthGesture = { startCenters: centers.slice(), startWidth: faceWidth };
  }
  faceWidth = nextWidth;
  applyFaceWidthFrom(faceWidthGesture.startCenters, faceWidthGesture.startWidth, faceWidth);
  updateFaceWidthUI();
  updateEditedCount();
}

/* --------------------------------------------------------------- history */

function historySnapshot(): HistorySnapshot {
  return {
    centers: centers.slice(),
    opacityLogits: opacityLogits.slice(),
    scaleLogs: scaleLogs.slice(),
    faceWidth,
  };
}

function restoreHistorySnapshot(snapshot: HistorySnapshot): void {
  centers.set(snapshot.centers);
  opacityLogits.set(snapshot.opacityLogits);
  scaleLogs.set(snapshot.scaleLogs);
  syncOpacitiesFromLogits();
  recomputeAllSizes();
  faceWidth = snapshot.faceWidth;
  faceWidthGesture = null;
  updateFaceWidthUI();
  markPositionsChanged();
  updateEditedCount();
}

function pushUndoSnapshot(): void {
  undoStack.push(historySnapshot());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack.length = 0;
  updateHistoryButtons();
}

function undo(): void {
  if (undoStack.length === 0 || saving) return;
  finishFaceWidthGesture();
  redoStack.push(historySnapshot());
  restoreHistorySnapshot(undoStack.pop()!);
  setMessage('Undone.');
}

function redo(): void {
  if (redoStack.length === 0 || saving) return;
  finishFaceWidthGesture();
  undoStack.push(historySnapshot());
  restoreHistorySnapshot(redoStack.pop()!);
  setMessage('Redone.');
}

function resetToSaved(): void {
  if (saving || editedCount === 0) return;
  pushUndoSnapshot();
  centers.set(baselineCenters);
  opacityLogits.set(baselineOpacityLogits);
  scaleLogs.set(baselineScaleLogs);
  syncOpacitiesFromLogits();
  recomputeAllSizes();
  faceWidth = 1;
  faceWidthGesture = null;
  updateFaceWidthUI();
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
  brushRing.classList.toggle('is-eraser', activeTool === 'eraser');
  brushRing.classList.toggle('is-transparent', activeTool === 'transparent');
  brushRing.classList.toggle('is-invert', activeTool !== 'eraser' && activeTool !== 'transparent' && Boolean(stroke?.altKey));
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
  } else if (activeTool === 'eraser') {
    if (!selectAt(pos.x, pos.y, { allDepths: true })) {
      setMessage('No splats under the eraser — try a larger radius or click directly on the head.');
      return;
    }
  } else if (activeTool === 'transparent') {
    if (!selectAt(pos.x, pos.y)) {
      setMessage('No splats under the transparency brush — try a larger radius or click directly on the head.');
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
    lastDabX: pos.x,
    lastDabY: pos.y,
  };
  lastFrameAt = performance.now();
  if (activeTool === 'eraser' && applyEraserAt(pos.x, pos.y)) {
    stroke.changed = true;
  } else if (activeTool === 'transparent' && applyTransparencyAt(pos.x, pos.y)) {
    stroke.changed = true;
  }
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
    } else if (stroke.tool === 'eraser') {
      if (applyEraserSegment(stroke.lastX, stroke.lastY, pos.x, pos.y)) {
        stroke.changed = true;
      }
    } else if (stroke.tool === 'transparent') {
      if (applyTransparencyStrokeSegment(stroke, pos.x, pos.y)) {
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
  const finishedTool = stroke.tool;
  stroke = null;
  if (!changed) {
    undoStack.pop();
    updateHistoryButtons();
  } else {
    updateEditedCount();
    setMessage(
      finishedTool === 'eraser'
        ? 'Splats erased.'
        : finishedTool === 'transparent'
          ? 'Splats faded.'
          : finishedTool === 'blur'
            ? 'Blur applied.'
            : 'Brush stroke applied.',
    );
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
  brushRing.classList.toggle('is-eraser', activeTool === 'eraser');
  brushRing.classList.toggle('is-transparent', activeTool === 'transparent');
  brushRing.classList.toggle('is-invert', activeTool !== 'eraser' && activeTool !== 'transparent' && Boolean(stroke?.altKey));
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
    subtitleEl.textContent = `${row.label} · ${row.id}`;
    if (row.published) {
      labLink.href = `./gaussian-lab.html?avatar=${encodeURIComponent(row.id)}`;
    } else if (row.share_token) {
      labLink.href = `./gaussian-lab.html?share=${encodeURIComponent(row.share_token)}`;
    } else {
      labLink.href = '#';
      labLink.setAttribute('aria-disabled', 'true');
    }
    document.title = `${row.id} — Avatar Sculpt Editor — Gaussian Avatar Studio`;

    let downloadUrl = row.url;
    if (!row.published) {
      if (!row.storage_path) throw new Error('Private avatar ZIP path is missing.');
      downloadUrl = await signAvatarAsset(supabase, PRIVATE_AVATAR_BUCKET, row.storage_path);
    }
    const response = await fetch(downloadUrl);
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
    opacityLogits = ply.opacityLogits;
    baselineOpacityLogits = opacityLogits.slice();
    scaleLogs = ply.scaleLogs;
    baselineScaleLogs = scaleLogs.slice();
    sizes = ply.sizes;
    neighbors = [];
    neighborsReady = false;

    storagePath =
      row.storage_path ??
      (row.published
        ? `${row.id}.zip`
        : privateAvatarAssetPath(row.share_token ?? 'private', `${row.id}.zip`));
    const storageFileName = storagePath.split('/').pop() || `${row.id}.zip`;
    folderName = storageFileName.replace(/\.zip$/i, '') || row.id;
    factSplats.textContent = vertexCount.toLocaleString('en-US');
    factPath.textContent = storagePath;
    factPath.title = storagePath;

    undoStack.length = 0;
    redoStack.length = 0;
    editedCount = 0;
    faceWidth = 1;
    faceWidthGesture = null;
    updateFaceWidthUI();
    showView('app');
    initPreview();
    buildPreviewGeometry();
    resizePreview();
    setTool('orbit');
    updateBrushUI();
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
    const moved =
      Math.abs(centers[b] - baselineCenters[b]) > 1e-7 ||
      Math.abs(centers[b + 1] - baselineCenters[b + 1]) > 1e-7 ||
      Math.abs(centers[b + 2] - baselineCenters[b + 2]) > 1e-7;
    const opacityChanged = Math.abs(opacityLogits[i] - baselineOpacityLogits[i]) > 1e-7;
    const scaleChanged =
      Math.abs(scaleLogs[b] - baselineScaleLogs[b]) > 1e-7 ||
      Math.abs(scaleLogs[b + 1] - baselineScaleLogs[b + 1]) > 1e-7 ||
      Math.abs(scaleLogs[b + 2] - baselineScaleLogs[b + 2]) > 1e-7;
    // Leave untouched rows byte-identical so loading + saving does not drift
    // floating-point offsets and only edited splats are rewritten.
    if (!moved && !opacityChanged && !scaleChanged) continue;
    const base = plyHeaderEnd + i * plyStride;
    if (moved) {
      dataView.setFloat32(base + plyOffsets.x, centers[b] - rigBind[b], true);
      dataView.setFloat32(base + plyOffsets.y, centers[b + 1] - rigBind[b + 1], true);
      dataView.setFloat32(base + plyOffsets.z, centers[b + 2] - rigBind[b + 2], true);
    }
    if (opacityChanged) {
      dataView.setFloat32(base + plyOffsets.opacity, opacityLogits[i], true);
    }
    if (scaleChanged) {
      dataView.setFloat32(base + plyOffsets.scale_0, scaleLogs[b], true);
      dataView.setFloat32(base + plyOffsets.scale_1, scaleLogs[b + 1], true);
      dataView.setFloat32(base + plyOffsets.scale_2, scaleLogs[b + 2], true);
    }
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
    const thumbnailUrl = publicStorageUrl(supabase, 'thumbnails', path);
    const { error } = await supabase.from('avatars').update({ thumbnail_url: thumbnailUrl }).eq('id', row.id);
    if (error) throw error;
    row.thumbnail_url = thumbnailUrl;
  } catch (error) {
    console.warn('[editor] thumbnail refresh failed', error);
  }
}

async function saveToDatabase(): Promise<void> {
  if (!supabase || !row || saving || loading) return;
  if (editedCount === 0) {
    setMessage('No sculpt edits to save. Use the Editor for background, lighting, voice and avatar transform.');
    return;
  }
  saving = true;
  updateHistoryButtons();
  setMessage('Preparing changes…');
  try {
    setMessage('Building edited ZIP…');
    const { blob, ply } = await buildEditedZip();
    if (blob.size > MAX_ZIP_BYTES) throw new Error('Edited ZIP is larger than 25 MB.');
    const path =
      storagePath ||
      (row.published
        ? `${row.id}.zip`
        : privateAvatarAssetPath(row.share_token ?? 'private', `${row.id}.zip`));
    setMessage('Uploading edited ZIP to Supabase Storage…');
    const bucket = row.published ? 'avatars' : PRIVATE_AVATAR_BUCKET;
    const { error: uploadError } = await supabase.storage
      .from(bucket)
      .upload(path, blob, { upsert: true, contentType: 'application/zip' });
    if (uploadError) throw uploadError;
    const updates: Record<string, unknown> = {
      storage_path: path,
    };
    if (row.published) {
      // Same storage path is overwritten on save; version the URL so the live
      // lab and its HTTP cache fetch the replaced ZIP immediately.
      const url = publicStorageUrl(supabase, 'avatars', path);
      updates.url = url;
      row.url = url;
    }
    row.storage_path = path;
    storagePath = path;
    factPath.textContent = path;
    factPath.title = path;
    plyBytes = ply;
    baselineCenters = centers.slice();
    baselineOpacityLogits = opacityLogits.slice();
    baselineScaleLogs = scaleLogs.slice();
    faceWidth = 1;
    faceWidthGesture = null;
    updateFaceWidthUI();
    undoStack.length = 0;
    redoStack.length = 0;

    setMessage('Saving avatar ZIP reference…');
    const { error: updateError } = await supabase.from('avatars').update(updates).eq('id', row.id);
    if (updateError) throw updateError;
    updateEditedCount();
    setMessage(`Saved to database (${storagePath}). Open Avatar Live to preview it.`);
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
      if (
        tool === 'orbit' ||
        tool === 'elevate' ||
        tool === 'push' ||
        tool === 'smooth' ||
        tool === 'flatten' ||
        tool === 'blur' ||
        tool === 'transparent' ||
        tool === 'eraser'
      ) {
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
  transparencyStepInput.addEventListener('input', () => {
    transparencyStep = Math.min(
      TRANSPARENCY_STEP_MAX,
      Math.max(TRANSPARENCY_STEP_MIN, (Number(transparencyStepInput.value) || 5) / 100),
    );
    updateBrushUI();
  });
  depthInput.addEventListener('input', () => {
    depthReach = Math.min(0.2, Math.max(0.015, Number(depthInput.value) || 0.06));
    updateBrushUI();
  });
  faceWidthInput.addEventListener('input', onFaceWidthInput);
  faceWidthInput.addEventListener('change', finishFaceWidthGesture);
  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);
  resetBtn.addEventListener('click', resetToSaved);
  downloadBtn.addEventListener('click', () => {
    void downloadZip();
  });
  saveBtn.addEventListener('click', () => {
    void saveToDatabase();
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
    else if (event.key === '6' || event.key.toLowerCase() === 'e') setTool('eraser');
    else if (event.key === '7' || event.key.toLowerCase() === 'b') setTool('blur');
    else if (event.key === '8' || event.key.toLowerCase() === 't') setTool('transparent');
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
      transparencyStep,
      depthReach,
      faceWidth,
      erasedCount: countErasedSplats(),
      blurredCount: countBlurredSplats(),
      fadedCount: countFadedSplats(),
      neighborsReady,
      undoDepth: undoStack.length,
      redoDepth: redoStack.length,
      message: messageEl.textContent,
      storagePath,
      folderName,
      centers: vertexCount > 0 ? Array.from(centers.subarray(0, Math.min(centsLengthForDebug(), centers.length))) : [],
    }),
    getCenter: (index: number) => {
      if (index < 0 || index >= vertexCount) return null;
      return [centers[index * 3], centers[index * 3 + 1], centers[index * 3 + 2]];
    },
    getOpacity: (index: number) => {
      if (index < 0 || index >= vertexCount) return null;
      return { logit: opacityLogits[index], opacity: opacities[index] };
    },
    getBaselineOpacity: (index: number) => {
      if (index < 0 || index >= vertexCount) return null;
      const logit = baselineOpacityLogits[index];
      return { logit, opacity: 1 / (1 + Math.exp(-logit)) };
    },
    getScale: (index: number) => {
      if (index < 0 || index >= vertexCount) return null;
      const b = index * 3;
      return {
        scale0: scaleLogs[b],
        scale1: scaleLogs[b + 1],
        scale2: scaleLogs[b + 2],
        size: sizes[index],
      };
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
          Math.abs(centers[b + 2] - baselineCenters[b + 2]) > 1e-6 ||
          Math.abs(opacityLogits[i] - baselineOpacityLogits[i]) > 1e-6
        ) {
          changed.push(i);
        }
      }
      return changed;
    },
    findErasedIndices: () => {
      const erased: number[] = [];
      for (let i = 0; i < vertexCount; i += 1) {
        if (opacityLogits[i] <= ERASED_OPACITY_LOGIT + 1e-4) erased.push(i);
      }
      return erased;
    },
    findBlurredIndices: () => {
      const blurred: number[] = [];
      for (let i = 0; i < vertexCount; i += 1) {
        const b = i * 3;
        if (
          Math.abs(scaleLogs[b] - baselineScaleLogs[b]) > 1e-6 ||
          Math.abs(scaleLogs[b + 1] - baselineScaleLogs[b + 1]) > 1e-6 ||
          Math.abs(scaleLogs[b + 2] - baselineScaleLogs[b + 2]) > 1e-6
        ) {
          blurred.push(i);
        }
      }
      return blurred;
    },
    findFadedIndices: () => {
      const faded: number[] = [];
      for (let i = 0; i < vertexCount; i += 1) {
        if (
          opacityLogits[i] > ERASED_OPACITY_LOGIT + 1e-4 &&
          opacityLogits[i] < baselineOpacityLogits[i] - 1e-6
        ) {
          faded.push(i);
        }
      }
      return faded;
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

function countErasedSplats(): number {
  let count = 0;
  for (let i = 0; i < vertexCount; i += 1) {
    if (opacityLogits[i] <= ERASED_OPACITY_LOGIT + 1e-4) count += 1;
  }
  return count;
}

function countBlurredSplats(): number {
  let count = 0;
  for (let i = 0; i < vertexCount; i += 1) {
    const b = i * 3;
    if (
      Math.abs(scaleLogs[b] - baselineScaleLogs[b]) > 1e-6 ||
      Math.abs(scaleLogs[b + 1] - baselineScaleLogs[b + 1]) > 1e-6 ||
      Math.abs(scaleLogs[b + 2] - baselineScaleLogs[b + 2]) > 1e-6
    ) {
      count += 1;
    }
  }
  return count;
}

function countFadedSplats(): number {
  let count = 0;
  for (let i = 0; i < vertexCount; i += 1) {
    if (
      opacityLogits[i] > ERASED_OPACITY_LOGIT + 1e-4 &&
      opacityLogits[i] < baselineOpacityLogits[i] - 1e-6
    ) {
      count += 1;
    }
  }
  return count;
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
