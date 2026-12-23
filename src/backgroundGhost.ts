/**
 * Soft "ghost edge" mask for background images.
 *
 * The avatar is made of Gaussian splats that fade to transparent at their
 * silhouette. This helper gives a background image a similar translucent edge:
 * the image is drawn inside a rounded rectangle (optionally inset by `margin`)
 * and its alpha fades smoothly inward over `blur` along that contour.
 *
 * All three controls are percentages of the smaller viewport dimension so the
 * look is stable across editor preview, public lab and thumbnails.
 */

export interface GhostEdgeSettings {
  enabled: boolean;
  /** Corner rounding of the mask, 0–50 (% of the smaller viewport side). */
  radius: number;
  /** Width of the inward alpha fade, 0–30 (% of the smaller viewport side). */
  blur: number;
  /** Inset of the mask from every viewport edge, 0–30 (%). */
  margin: number;
}

export const GHOST_EDGE_DEFAULTS: Readonly<GhostEdgeSettings> = {
  enabled: false,
  radius: 16,
  blur: 10,
  margin: 0,
};

export const GHOST_EDGE_LIMITS = {
  radius: { min: 0, max: 50 },
  blur: { min: 0, max: 30 },
  margin: { min: 0, max: 30 },
} as const;

function numberOr(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeGhostEdges(value: unknown): GhostEdgeSettings | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const hasAny =
    'enabled' in raw || 'radius' in raw || 'blur' in raw || 'margin' in raw;
  if (!hasAny) return null;
  return {
    // Presence of a ghost block with numeric settings implies enabled for
    // forward compatibility; explicit `enabled: false` disables it.
    enabled: raw.enabled === undefined ? true : raw.enabled === true,
    radius: clamp(
      numberOr(raw.radius, GHOST_EDGE_DEFAULTS.radius),
      GHOST_EDGE_LIMITS.radius.min,
      GHOST_EDGE_LIMITS.radius.max,
    ),
    blur: clamp(
      numberOr(raw.blur, GHOST_EDGE_DEFAULTS.blur),
      GHOST_EDGE_LIMITS.blur.min,
      GHOST_EDGE_LIMITS.blur.max,
    ),
    margin: clamp(
      numberOr(raw.margin, GHOST_EDGE_DEFAULTS.margin),
      GHOST_EDGE_LIMITS.margin.min,
      GHOST_EDGE_LIMITS.margin.max,
    ),
  };
}

/**
 * Creates a white mask canvas whose alpha is opaque in the rounded-rect
 * interior and smoothly falls to zero at the contour. Used with
 * `destination-in` so the image alpha matches a Gaussian-like edge.
 */
export function createGhostMaskCanvas(
  width: number,
  height: number,
  settings: GhostEdgeSettings,
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const w = canvas.width;
  const h = canvas.height;
  const minDim = Math.max(1, Math.min(w, h));
  const margin = clamp(settings.margin, 0, 30) / 100 * minDim;
  const halfW = Math.max(0.5, w / 2 - margin);
  const halfH = Math.max(0.5, h / 2 - margin);
  const radius = Math.min(
    Math.min(halfW, halfH),
    clamp(settings.radius, 0, 50) / 100 * minDim,
  );
  const blur = clamp(settings.blur, 0, 30) / 100 * minDim;
  const cx = w / 2;
  const cy = h / 2;
  const innerW = halfW - radius;
  const innerH = halfH - radius;

  const image = ctx.createImageData(w, h);
  const data = image.data;
  for (let y = 0; y < h; y += 1) {
    const py = Math.abs(y + 0.5 - cy) - innerH;
    for (let x = 0; x < w; x += 1) {
      const px = Math.abs(x + 0.5 - cx) - innerW;
      const qx = Math.max(px, 0);
      const qy = Math.max(py, 0);
      const d = Math.sqrt(qx * qx + qy * qy) + Math.min(Math.max(px, py), 0) - radius;
      let alpha = 0;
      if (d <= 0) {
        if (blur <= 0.0001) {
          alpha = 1;
        } else {
          const t = clamp(-d / blur, 0, 1);
          alpha = t * t * (3 - 2 * t);
        }
      }
      const i = (y * w + x) * 4;
      data[i] = 255;
      data[i + 1] = 255;
      data[i + 2] = 255;
      data[i + 3] = Math.round(alpha * 255);
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function drawCover(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  width: number,
  height: number,
): void {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  if (!iw || !ih) return;
  const scale = Math.max(width / iw, height / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  ctx.drawImage(img, (width - dw) / 2, (height - dh) / 2, dw, dh);
}

/**
 * Renders the background image layer (cover-fitted, lightly dimmed and
 * vignetted) at the requested size. When ghost edges are enabled the returned
 * canvas has transparent outside/edges so the caller can composite it over its
 * own studio backdrop. Otherwise the layer is fully opaque.
 */
export function renderBackgroundImageLayer(
  image: HTMLImageElement,
  width: number,
  height: number,
  ghost: GhostEdgeSettings | null,
): HTMLCanvasElement {
  const layer = document.createElement('canvas');
  layer.width = Math.max(1, Math.round(width));
  layer.height = Math.max(1, Math.round(height));
  const ctx = layer.getContext('2d');
  if (!ctx) return layer;

  const w = layer.width;
  const h = layer.height;
  drawCover(ctx, image, w, h);

  // Dim and vignette so the avatar and glass UI stay readable on any photo.
  ctx.fillStyle = 'rgba(4, 8, 16, 0.24)';
  ctx.fillRect(0, 0, w, h);
  const vignette = ctx.createRadialGradient(
    w * 0.5, h * 0.44, Math.min(w, h) * 0.14,
    w * 0.5, h * 0.5, Math.max(w, h) * 0.72,
  );
  vignette.addColorStop(0, 'rgba(4, 8, 16, 0)');
  vignette.addColorStop(0.62, 'rgba(4, 8, 16, 0.14)');
  vignette.addColorStop(1, 'rgba(4, 8, 16, 0.62)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, w, h);
  const bottom = ctx.createLinearGradient(0, h * 0.62, 0, h);
  bottom.addColorStop(0, 'rgba(4, 8, 16, 0)');
  bottom.addColorStop(1, 'rgba(4, 8, 16, 0.55)');
  ctx.fillStyle = bottom;
  ctx.fillRect(0, 0, w, h);

  if (ghost?.enabled) {
    const mask = createGhostMaskCanvas(w, h, ghost);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
  }
  return layer;
}

/**
 * Paints the lab's dark studio backdrop so transparent ghost edges fade into a
 * background that matches the Studio preset.
 */
export function drawStudioBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void {
  const base = ctx.createLinearGradient(0, 0, 0, height);
  base.addColorStop(0, '#0b1524');
  base.addColorStop(0.58, '#070c14');
  base.addColorStop(1, '#05080f');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  ctx.translate(width * 0.5, height * 0.44);
  ctx.scale(width * 0.55, height * 0.48);
  const teal = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  teal.addColorStop(0, 'rgba(45, 212, 191, 0.08)');
  teal.addColorStop(0.68, 'rgba(45, 212, 191, 0)');
  teal.addColorStop(1, 'rgba(45, 212, 191, 0)');
  ctx.fillStyle = teal;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();

  ctx.save();
  ctx.translate(width * 0.5, height * 1.08);
  ctx.scale(width * 0.6, height * 0.5);
  const blue = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  blue.addColorStop(0, 'rgba(56, 189, 248, 0.12)');
  blue.addColorStop(0.65, 'rgba(56, 189, 248, 0)');
  blue.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = blue;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}
