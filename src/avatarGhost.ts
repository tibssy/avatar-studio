/**
 * Per-avatar ghost effect: global transparency plus a soft radial fade around
 * the head's outer silhouette, applied in the Gaussian splat vertex shader.
 *
 * Distances are in the avatar's local metres (head centre at y ≈ 1.67).
 */
export interface AvatarGhostSettings {
  enabled: boolean;
  /** Whole-avatar transparency, 0 = opaque, 1 = fully transparent. */
  transparency: number;
  /** How much the outer edge fades toward transparent, 0–1. */
  edgeAmount: number;
  /** Radius around the head centre that stays fully opaque, in metres. */
  innerRadius: number;
  /** Width of the fade outside innerRadius, in metres. */
  feather: number;
}

export const AVATAR_GHOST_DEFAULTS: Readonly<AvatarGhostSettings> = {
  enabled: false,
  transparency: 0,
  edgeAmount: 0.9,
  innerRadius: 0.075,
  feather: 0.1,
};

export const AVATAR_GHOST_LIMITS = {
  transparency: { min: 0, max: 1 },
  edgeAmount: { min: 0, max: 1 },
  innerRadius: { min: 0.02, max: 0.24 },
  feather: { min: 0.01, max: 0.26 },
} as const;

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function cloneAvatarGhost(value: AvatarGhostSettings): AvatarGhostSettings {
  return { ...value };
}

export function normalizeAvatarGhost(value: unknown): AvatarGhostSettings | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const hasAny =
    'enabled' in raw ||
    'transparency' in raw ||
    'edgeAmount' in raw ||
    'innerRadius' in raw ||
    'feather' in raw;
  if (!hasAny) return null;
  const innerRadius = clamp(
    numberOr(raw.innerRadius, AVATAR_GHOST_DEFAULTS.innerRadius),
    AVATAR_GHOST_LIMITS.innerRadius.min,
    AVATAR_GHOST_LIMITS.innerRadius.max,
  );
  const feather = clamp(
    numberOr(raw.feather, AVATAR_GHOST_DEFAULTS.feather),
    AVATAR_GHOST_LIMITS.feather.min,
    AVATAR_GHOST_LIMITS.feather.max,
  );
  return {
    enabled: raw.enabled === undefined ? true : raw.enabled === true,
    transparency: clamp(
      numberOr(raw.transparency, AVATAR_GHOST_DEFAULTS.transparency),
      AVATAR_GHOST_LIMITS.transparency.min,
      AVATAR_GHOST_LIMITS.transparency.max,
    ),
    edgeAmount: clamp(
      numberOr(raw.edgeAmount, AVATAR_GHOST_DEFAULTS.edgeAmount),
      AVATAR_GHOST_LIMITS.edgeAmount.min,
      AVATAR_GHOST_LIMITS.edgeAmount.max,
    ),
    innerRadius,
    feather,
  };
}
