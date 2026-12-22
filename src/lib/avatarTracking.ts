import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { Euler, Matrix4 } from 'three';

export type FaceDelegate = 'GPU' | 'CPU';

export interface AvatarFaceEngine {
  landmarker: FaceLandmarker;
  delegate: FaceDelegate;
}

export interface AvatarFaceFrame {
  /** MediaPipe blendshape scores keyed by ARKit category name. */
  blendshapes: Record<string, number>;
  /** Raw 4x4 facial transformation matrix from MediaPipe, if available. */
  matrix: number[] | null;
}

export interface HeadPose {
  pitch: number;
  yaw: number;
  roll: number;
}

/**
 * Loads the self-hosted MediaPipe face landmarker with blendshapes and the
 * facial transformation matrix enabled. Tries the GPU delegate first and
 * falls back to CPU.
 */
const basePath = import.meta.env.BASE_URL.endsWith('/')
  ? import.meta.env.BASE_URL
  : `${import.meta.env.BASE_URL}/`;
const withBase = (path: string): string => `${basePath}${path.replace(/^\//, '')}`;

export async function createAvatarFaceEngine(): Promise<AvatarFaceEngine> {
  const fileset = await FilesetResolver.forVisionTasks(withBase('mediapipe/wasm'));
  const failures: string[] = [];

  for (const delegate of ['GPU', 'CPU'] as const) {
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

/** Runs one synchronous detection on a video frame. Returns null when no face is visible. */
export function detectAvatarFace(
  landmarker: FaceLandmarker,
  video: HTMLVideoElement,
  timestamp: number,
): AvatarFaceFrame | null {
  const result = landmarker.detectForVideo(video, timestamp);
  const categories = result.faceBlendshapes?.[0]?.categories;
  if (!categories || categories.length === 0) return null;

  const blendshapes: Record<string, number> = {};
  for (const category of categories) {
    if (category.categoryName) blendshapes[category.categoryName] = category.score;
  }

  const rawMatrix = result.facialTransformationMatrixes?.[0]?.data;
  return {
    blendshapes,
    matrix: rawMatrix ? Array.from(rawMatrix) : null,
  };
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
