/**
 * Anonymous browser identity and engagement RPCs for avatar likes/views.
 * Only a random UUID is stored locally; no IP, email or account data.
 */
export const VISITOR_ID_STORAGE_KEY = 'avatar-studio.visitor-id';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let fallbackVisitorId: string | null = null;

function createUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Stable random browser UUID shared by likes and visitor counting. */
export function getVisitorId(): string {
  if (typeof window !== 'undefined') {
    try {
      const stored = window.localStorage.getItem(VISITOR_ID_STORAGE_KEY);
      if (stored && UUID_PATTERN.test(stored)) return stored;
      const created = createUuid();
      window.localStorage.setItem(VISITOR_ID_STORAGE_KEY, created);
      return created;
    } catch {
      // Storage can be blocked (private mode/iframe); use an ephemeral ID.
    }
  }
  if (!fallbackVisitorId) fallbackVisitorId = createUuid();
  return fallbackVisitorId;
}

export interface AvatarEngagementConfig {
  supabaseUrl: string;
  anonKey: string;
}

export interface AvatarLikeToggleResult {
  liked: boolean;
  likes: number;
}

export interface AvatarViewResult {
  visitorCount: number;
  viewCount: number;
}

async function postRpc(
  config: AvatarEngagementConfig,
  fn: string,
  body: Record<string, unknown>,
  options: { signal?: AbortSignal; keepalive?: boolean } = {},
): Promise<unknown> {
  const response = await fetch(
    `${config.supabaseUrl.replace(/\/+$/, '')}/rest/v1/rpc/${fn}`,
    {
      method: 'POST',
      headers: {
        apikey: config.anonKey,
        Authorization: `Bearer ${config.anonKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      cache: 'no-store',
      signal: options.signal,
      keepalive: options.keepalive === true,
    },
  );
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const payload = (await response.json()) as { message?: unknown; error?: unknown };
      const message = typeof payload.message === 'string' ? payload.message : payload.error;
      if (typeof message === 'string' && message.trim()) detail = message.trim();
    } catch {
      // Keep status-only detail.
    }
    throw new Error(`Avatar engagement RPC failed: ${detail}`);
  }
  return response.json();
}

/** IDs of published avatars already liked by this browser. */
export async function fetchLikedAvatarIds(
  config: AvatarEngagementConfig,
  visitorId: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const data = await postRpc(config, 'get_avatar_likes', { p_voter_id: visitorId }, { signal });
  return new Set(
    Array.isArray(data) ? data.filter((id): id is string => typeof id === 'string') : [],
  );
}

export async function toggleAvatarLike(
  config: AvatarEngagementConfig,
  avatarId: string,
  visitorId: string,
  signal?: AbortSignal,
): Promise<AvatarLikeToggleResult> {
  const data = await postRpc(
    config,
    'toggle_avatar_like',
    { p_avatar_id: avatarId, p_voter_id: visitorId },
    { signal },
  );
  const raw = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const likes = Number(raw.likes);
  return {
    liked: raw.liked === true,
    likes: Number.isFinite(likes) ? Math.max(0, Math.floor(likes)) : 0,
  };
}

export async function recordAvatarView(
  config: AvatarEngagementConfig,
  avatarId: string,
  visitorId: string,
  shareToken?: string | null,
): Promise<AvatarViewResult> {
  const data = await postRpc(
    config,
    'record_avatar_view',
    {
      p_avatar_id: avatarId,
      p_visitor_id: visitorId,
      p_share_token: shareToken?.trim() || null,
    },
    { keepalive: true },
  );
  const raw = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  const visitorCount = Number(raw.visitor_count);
  const viewCount = Number(raw.view_count);
  return {
    visitorCount: Number.isFinite(visitorCount) ? Math.max(0, Math.floor(visitorCount)) : 0,
    viewCount: Number.isFinite(viewCount) ? Math.max(0, Math.floor(viewCount)) : 0,
  };
}
