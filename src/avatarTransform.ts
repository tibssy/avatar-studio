/**
 * Per-avatar scene transform configured in the Studio scene editor and applied
 * by Gaussian Avatar Live (and its thumbnails).
 *
 * Position is a world-space offset in metres around the default head-centred
 * framing. Orientation is Euler yaw/pitch/roll in degrees (YXZ order), applied
 * around the head centre so the face stays near the camera target.
 */

export interface AvatarTransform {
  position: { x: number; y: number; z: number };
  scale: number;
  orientation: { yaw: number; pitch: number; roll: number };
}

export const AVATAR_TRANSFORM_DEFAULTS: Readonly<AvatarTransform> = {
  position: { x: 0, y: 0, z: 0 },
  scale: 1,
  orientation: { yaw: 0, pitch: 0, roll: 0 },
};

export const AVATAR_TRANSFORM_LIMITS = {
  position: { min: -1, max: 1 },
  scale: { min: 0.3, max: 2 },
  yaw: { min: -180, max: 180 },
  pitch: { min: -60, max: 60 },
  roll: { min: -60, max: 60 },
} as const;

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function cloneAvatarTransform(transform: AvatarTransform): AvatarTransform {
  return {
    position: { ...transform.position },
    scale: transform.scale,
    orientation: { ...transform.orientation },
  };
}

export function normalizeAvatarTransform(value: unknown): AvatarTransform | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const rawPosition = raw.position && typeof raw.position === 'object'
    ? raw.position as Record<string, unknown>
    : {};
  const rawOrientation = raw.orientation && typeof raw.orientation === 'object'
    ? raw.orientation as Record<string, unknown>
    : {};
  const hasAny =
    'position' in raw ||
    'scale' in raw ||
    'orientation' in raw;
  if (!hasAny) return null;

  const positionLimit = AVATAR_TRANSFORM_LIMITS.position;
  const numberOrDefault = (input: unknown, fallback: number): number =>
    numberOr(input, fallback);

  return {
    position: {
      x: clamp(numberOrDefault(rawPosition.x, AVATAR_TRANSFORM_DEFAULTS.position.x), positionLimit.min, positionLimit.max),
      y: clamp(numberOrDefault(rawPosition.y, AVATAR_TRANSFORM_DEFAULTS.position.y), positionLimit.min, positionLimit.max),
      z: clamp(numberOrDefault(rawPosition.z, AVATAR_TRANSFORM_DEFAULTS.position.z), positionLimit.min, positionLimit.max),
    },
    scale: clamp(
      numberOrDefault(raw.scale, AVATAR_TRANSFORM_DEFAULTS.scale),
      AVATAR_TRANSFORM_LIMITS.scale.min,
      AVATAR_TRANSFORM_LIMITS.scale.max,
    ),
    orientation: {
      yaw: clamp(
        numberOrDefault(rawOrientation.yaw, AVATAR_TRANSFORM_DEFAULTS.orientation.yaw),
        AVATAR_TRANSFORM_LIMITS.yaw.min,
        AVATAR_TRANSFORM_LIMITS.yaw.max,
      ),
      pitch: clamp(
        numberOrDefault(rawOrientation.pitch, AVATAR_TRANSFORM_DEFAULTS.orientation.pitch),
        AVATAR_TRANSFORM_LIMITS.pitch.min,
        AVATAR_TRANSFORM_LIMITS.pitch.max,
      ),
      roll: clamp(
        numberOrDefault(rawOrientation.roll, AVATAR_TRANSFORM_DEFAULTS.orientation.roll),
        AVATAR_TRANSFORM_LIMITS.roll.min,
        AVATAR_TRANSFORM_LIMITS.roll.max,
      ),
    },
  };
}
