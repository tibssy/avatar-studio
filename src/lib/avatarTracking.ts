import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { Euler, Matrix4 } from 'three';

export type FaceDelegate = 'GPU' | 'CPU';

export interface AvatarFaceEngine {
  landmarker: FaceLandmarker;
  delegate: FaceDelegate;
}

export type FaceDelegatePreference = 'auto' | 'GPU' | 'CPU';

export interface AvatarFaceEngineOptions {
  preferred?: FaceDelegatePreference;
  /** Retry only this delegate (used by the runtime GPU -> CPU fallback). */
  only?: FaceDelegate;
}

export interface FaceLandmark {
  x: number;
  y: number;
  z?: number;
}

export interface FaceTarget {
  /** Horizontal face center in mirrored preview coordinates (0 = viewer's left, 1 = viewer's right). */
  x: number;
  /** Vertical face center (0 = top, 1 = bottom). */
  y: number;
  /** Approximate face size in normalized frame units (max of width/height). */
  scale: number;
}

export interface HeadPose {
  /** Radians, MediaPipe facial transformation matrix decomposed as YXZ. */
  pitch: number;
  yaw: number;
  roll: number;
}

export interface AvatarFaceFrame {
  /** Normalized MediaPipe face landmarks (x,y in 0..1 raw video space). */
  landmarks: FaceLandmark[];
  /** Mirrored face center and scale computed from the landmarks. */
  target: FaceTarget;
  /** MediaPipe blendshape scores keyed by ARKit category name. */
  blendshapes: Record<string, number>;
  /** Head pose from the facial transformation matrix, if available. */
  pose: HeadPose | null;
}

/**
 * Loads the self-hosted MediaPipe face landmarker with blendshapes and head
 * pose enabled so the lab can both follow face position (landmarks) and
 * optionally mirror expressions, head turns/tilts and eye movement. Tries the
 * GPU delegate first and falls back to CPU.
 */
const basePath = import.meta.env.BASE_URL.endsWith('/')
  ? import.meta.env.BASE_URL
  : `${import.meta.env.BASE_URL}/`;
const withBase = (path: string): string => `${basePath}${path.replace(/^\//, '')}`;

function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || '';
  return /Android/i.test(ua) || /Android/i.test(platform);
}

export async function createAvatarFaceEngine(
  options: AvatarFaceEngineOptions = {},
): Promise<AvatarFaceEngine> {
  const fileset = await FilesetResolver.forVisionTasks(withBase('mediapipe/wasm'));
  const failures: string[] = [];
  let order: FaceDelegate[];
  if (options.only) {
    order = [options.only];
  } else {
    const preferred = options.preferred ?? 'auto';
    if (preferred === 'GPU') order = ['GPU', 'CPU'];
    else if (preferred === 'CPU') order = ['CPU', 'GPU'];
    // Android Chrome's MediaPipe GPU delegate can initialize but then fail
    // during inference or lose its WebGL context. CPU is slower but reliable
    // on phones; desktop keeps the GPU-first path.
    else order = isAndroidDevice() ? ['CPU', 'GPU'] : ['GPU', 'CPU'];
  }

  for (const delegate of order) {
    try {
      const landmarker = await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: withBase('models/face_landmarker.task'),
          delegate,
        },
        runningMode: 'VIDEO',
        numFaces: 1,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
      });
      return { landmarker, delegate };
    } catch (error) {
      failures.push(`${delegate}: ${describeError(error)}`);
    }
  }

  throw new Error(`The face landmarker could not be initialized. ${failures.join(' | ')}`);
}

/**
 * Computes a stable face center from normalized landmarks.
 *
 * MediaPipe landmarks use the raw (unmirrored) camera frame: x grows to the
 * right of the raw frame, y grows downward. The selfie preview is mirrored, so
 * x is flipped here to make "viewer's right" positive when compared against a
 * calibrated baseline.
 */
export function faceTargetFromLandmarks(landmarks: FaceLandmark[]): FaceTarget | null {
  if (!landmarks || landmarks.length === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const point of landmarks) {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
    count += 1;
  }
  if (count === 0) return null;
  const width = Math.max(0.001, maxX - minX);
  const height = Math.max(0.001, maxY - minY);
  const rawCenterX = (minX + maxX) / 2;
  const rawCenterY = (minY + maxY) / 2;
  return {
    x: 1 - rawCenterX,
    y: rawCenterY,
    scale: Math.max(width, height),
  };
}

/** Runs one synchronous detection on a video frame. Returns null when no face is visible. */
export function detectAvatarFace(
  landmarker: FaceLandmarker,
  video: HTMLVideoElement,
  timestamp: number,
): AvatarFaceFrame | null {
  const result = landmarker.detectForVideo(video, timestamp);
  const rawLandmarks = result.faceLandmarks?.[0];
  if (!rawLandmarks || rawLandmarks.length === 0) return null;

  const landmarks: FaceLandmark[] = rawLandmarks.map((point) => ({
    x: point.x,
    y: point.y,
    z: point.z,
  }));
  const target = faceTargetFromLandmarks(landmarks);
  if (!target) return null;
  const blendshapes: Record<string, number> = {};
  const categories = result.faceBlendshapes?.[0]?.categories;
  if (categories) {
    for (const category of categories) {
      if (category.categoryName) blendshapes[category.categoryName] = category.score;
    }
  }
  const rawMatrix = result.facialTransformationMatrixes?.[0]?.data;
  const pose = headPoseFromMatrix(rawMatrix ? Array.from(rawMatrix) : null);
  return { landmarks, target, blendshapes, pose };
}

const poseMatrix = new Matrix4();
const poseEuler = new Euler();

/**
 * Converts MediaPipe's facial transformation matrix into head pose angles
 * (radians, YXZ order). MediaPipe's JS matrix is column-major, matching
 * THREE.Matrix4.fromArray.
 */
export function headPoseFromMatrix(data: number[] | null): HeadPose | null {
  if (!data || data.length < 16) return null;
  poseMatrix.fromArray(data);
  poseEuler.setFromRotationMatrix(poseMatrix, 'YXZ');
  if (!Number.isFinite(poseEuler.x) || !Number.isFinite(poseEuler.y) || !Number.isFinite(poseEuler.z)) {
    return null;
  }
  return { pitch: poseEuler.x, yaw: poseEuler.y, roll: poseEuler.z };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
