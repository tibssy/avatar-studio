import type { SupabaseClient } from '@supabase/supabase-js';

/** Private bucket that holds assets for unpublished (unlisted) avatars. */
export const PRIVATE_AVATAR_BUCKET = 'avatar-private';
/** Short lifetime for signed avatar asset URLs. */
export const AVATAR_ASSET_URL_TTL_SECONDS = 900;

export type PublicAvatarAssetBucket = 'avatars' | 'backgrounds' | 'thumbnails';

export interface AvatarStoragePaths {
  published: boolean;
  share_token?: string | null;
  storage_path?: string | null;
  background_path?: string | null;
  thumbnail_path?: string | null;
}

const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;

/** Generate a URL-safe 256-bit bearer token for a private avatar link. */
export function generateShareToken(): string {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function isShareToken(value: unknown): value is string {
  return typeof value === 'string' && SHARE_TOKEN_PATTERN.test(value);
}

export function assetBasename(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] || path;
}

export function privateAvatarAssetPath(token: string, filename: string): string {
  return `${token}/${filename.replace(/^\/+/, '')}`;
}

export function shareLinkForToken(token: string): string {
  const url = new URL('./gaussian-lab.html', window.location.href);
  url.searchParams.set('share', token);
  url.hash = '';
  return url.href;
}

export function avatarAssetBucketFor(published: boolean): 'avatars' | typeof PRIVATE_AVATAR_BUCKET {
  return published ? 'avatars' : PRIVATE_AVATAR_BUCKET;
}

export function backgroundBucketFor(published: boolean): 'backgrounds' | typeof PRIVATE_AVATAR_BUCKET {
  return published ? 'backgrounds' : PRIVATE_AVATAR_BUCKET;
}

export function thumbnailBucketFor(published: boolean): 'thumbnails' | typeof PRIVATE_AVATAR_BUCKET {
  return published ? 'thumbnails' : PRIVATE_AVATAR_BUCKET;
}

/**
 * Extract the object path from a Supabase Storage public URL, e.g.
 * `https://project.supabase.co/storage/v1/object/public/backgrounds/foo.jpg?v=1`
 * with bucket `backgrounds` returns `foo.jpg`.
 */
export function storagePathFromPublicUrl(url: unknown, bucket: string): string | null {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const parsed = new URL(url, window.location.href);
    const marker = `/storage/v1/object/public/${bucket}/`;
    const index = parsed.pathname.indexOf(marker);
    if (index === -1) return null;
    const encoded = parsed.pathname.slice(index + marker.length);
    if (!encoded) return null;
    return encoded.split('/').map((part) => decodeURIComponent(part)).join('/');
  } catch {
    return null;
  }
}

export function resolvedAvatarPaths(row: AvatarStoragePaths): {
  zipPath: string | null;
  backgroundPath: string | null;
  thumbnailPath: string | null;
} {
  const zipPath = row.storage_path?.trim() || null;
  const backgroundPath = row.background_path?.trim() || null;
  const thumbnailPath = row.thumbnail_path?.trim() || null;
  return { zipPath, backgroundPath, thumbnailPath };
}

export function publicStorageUrl(client: SupabaseClient, bucket: string, path: string, version = true): string {
  const { data } = client.storage.from(bucket).getPublicUrl(path);
  return version ? `${data.publicUrl}?v=${Date.now()}` : data.publicUrl;
}

export async function signAvatarAsset(
  client: SupabaseClient,
  bucket: string,
  path: string,
  expiresIn = AVATAR_ASSET_URL_TTL_SECONDS,
): Promise<string> {
  const { data, error } = await client.storage.from(bucket).createSignedUrl(path, expiresIn);
  if (error || !data?.signedUrl) {
    throw new Error(error?.message || `Could not sign ${bucket}/${path}.`);
  }
  return data.signedUrl;
}

/** Raw Storage sign endpoint for unauthenticated landing pages (anon key + RLS). */
export async function signAvatarAssetWithAnonKey(
  supabaseUrl: string,
  anonKey: string,
  bucket: string,
  path: string,
  expiresIn = AVATAR_ASSET_URL_TTL_SECONDS,
): Promise<string> {
  const encodedPath = path.split('/').map((part) => encodeURIComponent(part)).join('/');
  const response = await fetch(
    `${supabaseUrl.replace(/\/+$/, '')}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodedPath}`,
    {
      method: 'POST',
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${anonKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expiresIn }),
      cache: 'no-store',
    },
  );
  if (!response.ok) {
    throw new Error(`Could not sign avatar asset (HTTP ${response.status}).`);
  }
  const data = (await response.json()) as { signedURL?: string };
  if (!data.signedURL) throw new Error('Storage did not return a signed URL.');
  if (/^https?:\/\//i.test(data.signedURL)) return data.signedURL;
  const storageBase = `${supabaseUrl.replace(/\/+$/, '')}/storage/v1`;
  return `${storageBase}${data.signedURL.startsWith('/') ? '' : '/'}${data.signedURL}`;
}

export async function copyStorageObject(
  client: SupabaseClient,
  sourceBucket: string,
  sourcePath: string,
  destinationBucket: string,
  destinationPath: string,
  options: { optional?: boolean } = {},
): Promise<boolean> {
  const { data, error } = await client.storage.from(sourceBucket).download(sourcePath);
  if (error || !data) {
    if (options.optional) return false;
    throw new Error(error?.message || `Could not download ${sourceBucket}/${sourcePath}.`);
  }
  const contentType = data.type || 'application/octet-stream';
  const { error: uploadError } = await client.storage
    .from(destinationBucket)
    .upload(destinationPath, data, { upsert: true, contentType });
  if (uploadError) {
    throw new Error(uploadError.message || `Could not upload ${destinationBucket}/${destinationPath}.`);
  }
  return true;
}

export async function removeStorageObjects(
  client: SupabaseClient,
  bucket: string,
  paths: Array<string | null | undefined>,
): Promise<void> {
  const clean = Array.from(new Set(paths.filter((path): path is string => Boolean(path && path.trim()))));
  if (clean.length === 0) return;
  const { error } = await client.storage.from(bucket).remove(clean);
  if (error) throw new Error(error.message || `Could not remove objects from ${bucket}.`);
}

export async function moveStorageObject(
  client: SupabaseClient,
  bucket: string,
  fromPath: string,
  toPath: string,
): Promise<void> {
  if (fromPath === toPath) return;
  await copyStorageObject(client, bucket, fromPath, bucket, toPath);
  await removeStorageObjects(client, bucket, [fromPath]);
}
