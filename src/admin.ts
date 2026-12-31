import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import JSZip from 'jszip';
import { generateAvatarThumbnail } from './thumbnails';
import {
  PRIVATE_AVATAR_BUCKET,
  assetBasename,
  copyStorageObject,
  generateShareToken,
  privateAvatarAssetPath,
  publicStorageUrl,
  removeStorageObjects,
  shareLinkForToken,
  signAvatarAsset,
  storagePathFromPublicUrl,
} from './lib/avatarStorage';
import './admin.css';

interface AvatarRow {
  id: string;
  label: string;
  subtitle: string;
  url: string;
  storage_path: string | null;
  background_path?: string | null;
  thumbnail_path?: string | null;
  share_token?: string | null;
  is_default: boolean;
  published: boolean;
  sort_order: number;
  is_favorite: boolean;
  thumbnail_url: string | null;
  like_count?: number | null;
  visitor_count?: number | null;
  view_count?: number | null;
  background?: unknown;
  tts_engine: string;
  tts_voice: string;
  resolved_thumbnail_url?: string | null;
}

type JobMode =
  | 'hybrid-80k'
  | 'lam-20k'
  | 'lam-20k-reduced'
  | 'lam-80k'
  | 'lam-80k-reduced'
  | 'omg-20k'
  | 'omg-80k'
  | 'uika-82k'
  | 'uika-82k-reduced';
type JobStatus = 'queued' | 'running' | 'done' | 'error';

interface AvatarJob {
  id: string;
  avatar_id: string;
  label: string;
  subtitle: string | null;
  mode: JobMode;
  status: JobStatus;
  source_path: string;
  published: boolean;
  result_url: string | null;
  error: string | null;
  worker: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const MAX_PORTRAIT_BYTES = 10 * 1024 * 1024;

const JOB_MODE_LABELS: Record<JobMode, string> = {
  'hybrid-80k': 'Hybrid 80k',
  'lam-20k': 'LAM 20k',
  'lam-20k-reduced': 'LAM 20k reduced',
  'lam-80k': 'LAM 80k',
  'lam-80k-reduced': 'LAM 80k reduced',
  'omg-20k': 'OMG 20k',
  'omg-80k': 'OMG 80k',
  'uika-82k': 'UIKA 82k',
  'uika-82k-reduced': 'UIKA 82k reduced',
};

const PORTRAIT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/* ------------------------------------------------------------------- icons */

type IconName =
  | 'edit'
  | 'heart'
  | 'star'
  | 'starFilled'
  | 'open'
  | 'eye'
  | 'eyeOff'
  | 'link'
  | 'unlink'
  | 'up'
  | 'down'
  | 'trash'
  | 'image';

function icon(name: IconName): string {
  const paths: Record<IconName, string> = {
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z"/>',
    star: '<path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.9L6.6 19.7l1-6L3.2 9.4l6.1-.9Z"/>',
    starFilled: '<path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.9L6.6 19.7l1-6L3.2 9.4l6.1-.9Z" fill="currentColor"/>',
    open: '<path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="m3 3 18 18"/><path d="M10.6 5.2A10.5 10.5 0 0 1 12 5c6.4 0 10 7 10 7a18 18 0 0 1-3.1 4.1"/><path d="M6.5 6.9C3.7 8.7 2 12 2 12s3.6 7 10 7c1.6 0 3-.4 4.3-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1-.1l-2 2A5 5 0 0 0 12 20l1.1-1.1"/>',
    unlink: '<path d="m3 3 18 18"/><path d="M8.5 8.5 7 10a5 5 0 0 0 7.1 7.1l1.5-1.5"/><path d="M15.5 15.5 17 14a5 5 0 0 0-7.1-7.1L8.5 8.5"/>',
    up: '<path d="m6 14 6-6 6 6"/>',
    down: '<path d="m6 10 6 6 6-6"/>',
    trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5L5 20"/>',
  };
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
}

/* --------------------------------------------------------------------- dom */

function need<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as T;
}

const configMissing = need<HTMLElement>('admin-config-missing');
const loadingSection = need<HTMLElement>('admin-loading');
const loginSection = need<HTMLElement>('admin-login');
const unauthorizedSection = need<HTMLElement>('admin-unauthorized');
const appSection = need<HTMLElement>('admin-app');

const userEmailEl = need<HTMLSpanElement>('admin-user-email');
const signOutBtn = need<HTMLButtonElement>('admin-sign-out');
const unauthSignOutBtn = need<HTMLButtonElement>('admin-unauth-sign-out');
const unauthEmailEl = need<HTMLElement>('admin-unauth-email');

const loginForm = need<HTMLFormElement>('admin-login-form');
const emailInput = need<HTMLInputElement>('admin-email');
const loginSubmit = need<HTMLButtonElement>('admin-login-submit');
const loginMessage = need<HTMLParagraphElement>('admin-login-message');

const appMessage = need<HTMLParagraphElement>('admin-message');
const uploadForm = need<HTMLFormElement>('admin-upload-form');
const uploadId = need<HTMLInputElement>('admin-upload-id');
const uploadLabel = need<HTMLInputElement>('admin-upload-label');
const uploadSubtitle = need<HTMLInputElement>('admin-upload-subtitle');
const uploadFile = need<HTMLInputElement>('admin-upload-file');
const uploadPublished = need<HTMLInputElement>('admin-upload-published');
const uploadSubmit = need<HTMLButtonElement>('admin-upload-submit');

const createForm = need<HTMLFormElement>('admin-create-form');
const createId = need<HTMLInputElement>('admin-create-id');
const createLabel = need<HTMLInputElement>('admin-create-label');
const createMode = need<HTMLSelectElement>('admin-create-mode');
const createSubtitle = need<HTMLInputElement>('admin-create-subtitle');
const createFile = need<HTMLInputElement>('admin-create-file');
const createPublished = need<HTMLInputElement>('admin-create-published');
const createSubmit = need<HTMLButtonElement>('admin-create-submit');
const activeJobsSection = need<HTMLDivElement>('admin-active-jobs');
const jobsList = need<HTMLDivElement>('admin-jobs-list');

const refreshBtn = need<HTMLButtonElement>('admin-refresh');
const emptyEl = need<HTMLDivElement>('admin-empty');
const avatarList = need<HTMLDivElement>('admin-avatar-list');

const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL ?? '').trim();
const supabaseKey = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim();
const configured = Boolean(supabaseUrl && supabaseKey);
const supabase: SupabaseClient | null = configured
  ? createClient(supabaseUrl, supabaseKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;

let avatars: AvatarRow[] = [];
let jobs: AvatarJob[] = [];
let jobsError = '';
let jobsLoading = false;
let jobsInitialized = false;
const knownJobStatuses = new Map<string, string>();
let authEpoch = 0;
let uploadBusy = false;
let createBusy = false;

/* ----------------------------------------------------------------- helpers */

function describeError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message);
  }
  return error instanceof Error ? error.message : String(error);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return char;
    }
  });
}

type View = 'config' | 'loading' | 'login' | 'unauthorized' | 'app';

function showView(view: View): void {
  configMissing.hidden = view !== 'config';
  loadingSection.hidden = view !== 'loading';
  loginSection.hidden = view !== 'login';
  unauthorizedSection.hidden = view !== 'unauthorized';
  appSection.hidden = view !== 'app';
  const signedIn = view === 'unauthorized' || view === 'app';
  signOutBtn.hidden = !signedIn;
  userEmailEl.hidden = !signedIn;
}

function setUserEmail(email: string): void {
  userEmailEl.textContent = email;
  unauthEmailEl.textContent = email;
}

function setLoginMessage(text: string, error = false): void {
  loginMessage.textContent = text;
  loginMessage.classList.toggle('is-error', error);
}

function setAppMessage(text: string, error = false): void {
  appMessage.textContent = text;
  appMessage.classList.toggle('is-error', error);
}

function setLoginBusy(busy: boolean): void {
  loginSubmit.disabled = busy;
  loginSubmit.textContent = busy ? 'Sending…' : 'Send magic link';
}

function setUploadBusy(busy: boolean): void {
  uploadBusy = busy;
  uploadSubmit.disabled = busy;
  uploadSubmit.textContent = busy ? 'Uploading…' : 'Upload & save';
}

function setCreateBusy(busy: boolean): void {
  createBusy = busy;
  createSubmit.disabled = busy;
  createSubmit.textContent = busy ? 'Queueing…' : 'Queue avatar creation';
}

/* ------------------------------------------------------------------- cards */

function backgroundUrlOf(row: AvatarRow): string | null {
  const raw = row.background;
  if (!raw || typeof raw !== 'object') return null;
  const value = (raw as { url?: unknown }).url;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function publicBackgroundPathOf(row: AvatarRow): string | null {
  if (row.background_path?.trim()) return row.background_path.trim();
  return storagePathFromPublicUrl(backgroundUrlOf(row), 'backgrounds');
}

function publicThumbnailPathOf(row: AvatarRow): string | null {
  if (row.thumbnail_path?.trim()) return row.thumbnail_path.trim();
  return storagePathFromPublicUrl(row.thumbnail_url, 'thumbnails');
}

async function copyPrivateAsset(
  sourceBucket: string,
  sourcePath: string,
  token: string,
): Promise<string> {
  if (!supabase) throw new Error('Supabase is not configured.');
  const destinationPath = privateAvatarAssetPath(token, assetBasename(sourcePath));
  await copyStorageObject(supabase, sourceBucket, sourcePath, PRIVATE_AVATAR_BUCKET, destinationPath);
  return destinationPath;
}

async function unpublishAvatar(row: AvatarRow): Promise<void> {
  if (!supabase) return;
  const zipSource = row.storage_path?.trim() || `${row.id}.zip`;
  const bgSource = publicBackgroundPathOf(row);
  const thumbSource = publicThumbnailPathOf(row);
  const token = generateShareToken();
  const privateZip = await copyPrivateAsset('avatars', zipSource, token);
  const privateBg = bgSource ? await copyPrivateAsset('backgrounds', bgSource, token) : null;
  const privateThumb = thumbSource ? await copyPrivateAsset('thumbnails', thumbSource, token) : null;

  let nextBackground = row.background;
  if (row.background && typeof row.background === 'object') {
    const raw = row.background as Record<string, unknown>;
    if (raw.mode === 'image') {
      nextBackground = { ...raw, ...(privateBg ? { url: privateBg } : {}) };
    }
  }
  const updates: Record<string, unknown> = {
    published: false,
    share_token: token,
    storage_path: privateZip,
    background_path: privateBg,
    thumbnail_path: privateThumb,
    url: '',
    thumbnail_url: null,
    ...(nextBackground ? { background: nextBackground } : {}),
    ...(row.is_default ? { is_default: false } : {}),
  };
  const { error } = await supabase.from('avatars').update(updates).eq('id', row.id);
  if (error) throw error;

  await removeStorageObjects(supabase, 'avatars', [zipSource]);
  if (bgSource) await removeStorageObjects(supabase, 'backgrounds', [bgSource]);
  if (thumbSource) await removeStorageObjects(supabase, 'thumbnails', [thumbSource]);
}

async function publishAvatar(row: AvatarRow): Promise<void> {
  if (!supabase) return;
  if (!row.storage_path) throw new Error('Private avatar ZIP path is missing.');
  const publicZipPath = assetBasename(row.storage_path) || `${row.id}.zip`;
  const publicBgPath = row.background_path ? assetBasename(row.background_path) : null;
  const publicThumbPath = row.thumbnail_path ? assetBasename(row.thumbnail_path) : null;

  await copyStorageObject(supabase, PRIVATE_AVATAR_BUCKET, row.storage_path, 'avatars', publicZipPath);
  if (row.background_path) {
    await copyStorageObject(supabase, PRIVATE_AVATAR_BUCKET, row.background_path, 'backgrounds', publicBgPath as string);
  }
  if (row.thumbnail_path) {
    await copyStorageObject(supabase, PRIVATE_AVATAR_BUCKET, row.thumbnail_path, 'thumbnails', publicThumbPath as string);
  }

  const zipUrl = publicStorageUrl(supabase, 'avatars', publicZipPath);
  const bgUrl = publicBgPath ? publicStorageUrl(supabase, 'backgrounds', publicBgPath) : null;
  const thumbUrl = publicThumbPath ? publicStorageUrl(supabase, 'thumbnails', publicThumbPath) : null;
  let nextBackground = row.background;
  if (row.background && typeof row.background === 'object') {
    const raw = row.background as Record<string, unknown>;
    if (raw.mode === 'image') {
      nextBackground = bgUrl ? { ...raw, url: bgUrl } : { mode: 'studio' };
    }
  }
  const updates: Record<string, unknown> = {
    published: true,
    share_token: null,
    storage_path: publicZipPath,
    background_path: publicBgPath,
    thumbnail_path: publicThumbPath,
    url: zipUrl,
    thumbnail_url: thumbUrl,
    ...(nextBackground ? { background: nextBackground } : {}),
  };
  const { error } = await supabase.from('avatars').update(updates).eq('id', row.id);
  if (error) throw error;

  await removeStorageObjects(supabase, PRIVATE_AVATAR_BUCKET, [
    row.storage_path,
    row.background_path,
    row.thumbnail_path,
  ]);
}

async function issueShareToken(row: AvatarRow): Promise<string> {
  if (!supabase) throw new Error('Supabase is not configured.');
  if (row.published) throw new Error('Publish state must be off before sharing a private link.');
  if (row.share_token) return row.share_token;
  if (!row.storage_path) throw new Error('Private avatar ZIP path is missing.');
  const token = generateShareToken();
  const oldZip = row.storage_path;
  const oldBg = row.background_path || null;
  const oldThumb = row.thumbnail_path || null;
  const newZip = privateAvatarAssetPath(token, assetBasename(oldZip));
  const newBg = oldBg ? privateAvatarAssetPath(token, assetBasename(oldBg)) : null;
  const newThumb = oldThumb ? privateAvatarAssetPath(token, assetBasename(oldThumb)) : null;

  await copyStorageObject(supabase, PRIVATE_AVATAR_BUCKET, oldZip, PRIVATE_AVATAR_BUCKET, newZip);
  if (oldBg && newBg) {
    await copyStorageObject(supabase, PRIVATE_AVATAR_BUCKET, oldBg, PRIVATE_AVATAR_BUCKET, newBg);
  }
  if (oldThumb && newThumb) {
    await copyStorageObject(supabase, PRIVATE_AVATAR_BUCKET, oldThumb, PRIVATE_AVATAR_BUCKET, newThumb);
  }
  let nextBackground = row.background;
  if (row.background && typeof row.background === 'object') {
    const raw = row.background as Record<string, unknown>;
    if (raw.mode === 'image' && newBg) nextBackground = { ...raw, url: newBg };
  }
  const { error } = await supabase
    .from('avatars')
    .update({
      share_token: token,
      storage_path: newZip,
      background_path: newBg,
      thumbnail_path: newThumb,
      ...(nextBackground ? { background: nextBackground } : {}),
    })
    .eq('id', row.id);
  if (error) throw error;
  await removeStorageObjects(supabase, PRIVATE_AVATAR_BUCKET, [
    oldZip !== newZip ? oldZip : null,
    oldBg && oldBg !== newBg ? oldBg : null,
    oldThumb && oldThumb !== newThumb ? oldThumb : null,
  ]);
  return token;
}

async function revokeShareToken(row: AvatarRow): Promise<void> {
  if (!supabase) return;
  const { error } = await supabase.from('avatars').update({ share_token: null }).eq('id', row.id);
  if (error) throw error;
}

function renderAvatars(): void {
  const sorted = [...avatars].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  emptyEl.hidden = sorted.length > 0;
  avatarList.innerHTML = sorted
    .map((row, index) => {
      const id = escapeHtml(row.id);
      const label = escapeHtml(row.label);
      const subtitle = escapeHtml(row.subtitle);
      const idUrl = encodeURIComponent(row.id);
      const thumb = row.resolved_thumbnail_url ? escapeHtml(row.resolved_thumbnail_url) : '';
      const token = row.share_token ? encodeURIComponent(row.share_token) : '';
      const likes = Math.max(0, Number(row.like_count) || 0);
      const visitors = Math.max(0, Number(row.visitor_count) || 0);
      const views = Math.max(0, Number(row.view_count) || 0);
      const statsTitle = `${likes} like${likes === 1 ? '' : 's'} · ${visitors} unique visitor${visitors === 1 ? '' : 's'} · ${views} total view${views === 1 ? '' : 's'}`;
      const labHref = row.published
        ? `./gaussian-lab.html?avatar=${idUrl}`
        : token
          ? `./gaussian-lab.html?share=${token}`
          : null;
      const labLink = labHref
        ? `<a class="admin-icon-btn admin-icon-small" href="${labHref}" target="_blank" rel="noopener" title="Open in lab" aria-label="Open ${label} in the lab">${icon('open')}</a>`
        : `<span class="admin-icon-btn admin-icon-small is-disabled" aria-disabled="true" title="Generate a private link first" aria-label="Open ${label} in the lab">${icon('open')}</span>`;
      const shareControls = row.published
        ? ''
        : `<button class="admin-icon-btn admin-icon-small" type="button" data-action="share" title="${row.share_token ? 'Copy private link' : 'Generate private link'}" aria-label="${row.share_token ? 'Copy private link for' : 'Generate private link for'} ${label}">${icon('link')}</button>
                ${row.share_token ? `<button class="admin-icon-btn admin-icon-small" type="button" data-action="revoke-share" title="Revoke private link" aria-label="Revoke private link for ${label}">${icon('unlink')}</button>` : ''}`;
      return `
        <article class="admin-avatar-card ${row.is_default ? 'is-default' : ''} ${row.is_favorite ? 'is-favorite' : ''}" data-id="${id}">
          <div class="admin-card-thumb">
            ${thumb
              ? `<img src="${thumb}" alt="${label}" crossorigin="anonymous" loading="lazy" />`
              : `<div class="admin-card-thumb-fallback">${icon('image')}</div>`}
            <div class="admin-card-badges">
              ${row.is_default ? '<span class="admin-badge admin-badge-default">Default</span>' : ''}
              ${row.published ? '' : '<span class="admin-badge admin-badge-muted">Unlisted</span>'}
            </div>
            <div class="admin-card-overlay">
              <a class="admin-icon-btn admin-icon-edit" href="./editor.html?avatar=${idUrl}" title="Editor — background, lighting, voice and avatar settings" aria-label="Open the editor for ${label}">${icon('edit')}</a>
              <button class="admin-icon-btn admin-icon-favorite ${row.is_favorite ? 'is-active' : ''}" type="button" data-action="favorite" title="${row.is_favorite ? 'Remove from favorites' : 'Add to favorites'}" aria-label="${row.is_favorite ? 'Remove from favorites' : 'Add to favorites'} ${label}" aria-pressed="${row.is_favorite}">${icon(row.is_favorite ? 'starFilled' : 'star')}</button>
            </div>
            <code class="admin-id-chip" title="${id}">${id}</code>
          </div>
          <div class="admin-card-body">
            <input class="admin-name-input" data-edit="label" type="text" value="${label}" aria-label="Avatar name" spellcheck="false" />
            <input class="admin-subtitle-input" data-edit="subtitle" type="text" value="${subtitle}" aria-label="Avatar subtitle" placeholder="Subtitle" spellcheck="false" />
            <div class="admin-card-stats" title="${escapeHtml(statsTitle)}" aria-label="${escapeHtml(statsTitle)}">
              <span class="admin-stat-pill admin-stat-likes" data-stat="likes" title="${likes} likes" aria-label="${likes} likes">${icon('heart')}<span>${likes}</span></span>
              <span class="admin-stat-pill admin-stat-visitors" data-stat="visitors" title="${visitors} unique visitors · ${views} total views" aria-label="${visitors} unique visitors, ${views} total views">${icon('eye')}<span>${visitors}</span></span>
            </div>
            <div class="admin-card-foot">
              <div class="admin-card-actions">
                ${labLink}
                ${shareControls}
                <button class="admin-icon-btn admin-icon-small" type="button" data-action="publish" title="${row.published ? 'Unpublish' : 'Publish'}" aria-label="${row.published ? 'Unpublish' : 'Publish'} ${label}">${icon(row.published ? 'eye' : 'eyeOff')}</button>
                <button class="admin-icon-btn admin-icon-small" type="button" data-action="up" title="Move earlier" aria-label="Move ${label} earlier" ${index === 0 ? 'disabled' : ''}>${icon('up')}</button>
                <button class="admin-icon-btn admin-icon-small" type="button" data-action="down" title="Move later" aria-label="Move ${label} later" ${index === sorted.length - 1 ? 'disabled' : ''}>${icon('down')}</button>
                <button class="admin-icon-btn admin-icon-small admin-icon-danger" type="button" data-action="delete" title="Delete" aria-label="Delete ${label}">${icon('trash')}</button>
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

async function refreshThumbnail(id: string, publicUrl: string | null): Promise<void> {
  if (!supabase || !publicUrl) return;
  try {
    setAppMessage('Generating thumbnail…');
    const blob = await generateAvatarThumbnail(id);
    if (!blob) {
      setAppMessage('Saved. Thumbnail could not be generated automatically — publish the avatar or use Refresh.');
      return;
    }
    const path = `${id}.jpg`;
    const { error: uploadError } = await supabase.storage
      .from('thumbnails')
      .upload(path, blob, { upsert: true, contentType: 'image/jpeg' });
    if (uploadError) throw uploadError;
    const thumbnailUrl = publicStorageUrl(supabase, 'thumbnails', path);
    const { error } = await supabase
      .from('avatars')
      .update({ thumbnail_path: path, thumbnail_url: thumbnailUrl })
      .eq('id', id);
    if (error) throw error;
    await loadAvatars();
  } catch (error) {
    console.warn('[admin] thumbnail refresh failed', error);
    setAppMessage(`Thumbnail refresh failed: ${describeError(error)}`, true);
  }
}

async function loadAvatars(): Promise<void> {
  if (!supabase) return;
  const { data, error } = await supabase
    .from('avatars')
    .select('*')
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true });
  if (error) {
    setAppMessage(`Could not load avatars: ${error.message}`, true);
    return;
  }
  const rows = (data ?? []) as AvatarRow[];
  await Promise.all(
    rows.map(async (row) => {
      if (row.published) {
        row.resolved_thumbnail_url =
          row.thumbnail_url ||
          (row.thumbnail_path ? publicStorageUrl(supabase, 'thumbnails', row.thumbnail_path, false) : null);
        return;
      }
      if (!row.thumbnail_path) {
        row.resolved_thumbnail_url = null;
        return;
      }
      try {
        row.resolved_thumbnail_url = await signAvatarAsset(supabase, PRIVATE_AVATAR_BUCKET, row.thumbnail_path);
      } catch {
        row.resolved_thumbnail_url = null;
      }
    }),
  );
  avatars = rows;
  renderAvatars();
}

/* ------------------------------------------------------------- creation jobs */

function formatJobTime(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function jobStatusLabel(job: AvatarJob): string {
  if (job.status === 'queued') return 'Waiting for local worker…';
  if (job.status === 'running') return 'Building avatar…';
  if (job.status === 'done') return 'Done';
  return 'Failed';
}

function renderJobs(): void {
  if (jobsError) {
    activeJobsSection.hidden = false;
    jobsList.innerHTML = `<div class="admin-empty admin-error-note">Creation jobs could not load: ${escapeHtml(jobsError)}. Apply <code>supabase/migrations/0006_avatar_jobs.sql</code> in Supabase if you have not yet.</div>`;
    return;
  }
  const activeJobs = jobs.filter((job) => job.status === 'queued' || job.status === 'running');
  activeJobsSection.hidden = activeJobs.length === 0;
  if (activeJobs.length === 0) {
    jobsList.innerHTML = '';
    return;
  }
  jobsList.innerHTML = activeJobs
    .map((job) => {
      const id = escapeHtml(job.avatar_id);
      const label = escapeHtml(job.label || job.avatar_id);
      const mode = escapeHtml(JOB_MODE_LABELS[job.mode] ?? job.mode);
      const status = escapeHtml(jobStatusLabel(job));
      const when = escapeHtml(formatJobTime(job.created_at));
      const error = job.error
        ? `<span class="admin-job-error">${escapeHtml(job.error)}</span>`
        : '';
      return `
        <div class="admin-job-item is-${escapeHtml(job.status)}" data-job-id="${escapeHtml(job.id)}">
          <div class="admin-job-main">
            <div class="admin-job-title">
              <strong>${label}</strong>
              <code>${id}</code>
              <span class="admin-job-mode">${mode}</span>
            </div>
            <div class="admin-job-meta">
              <span class="admin-job-status">${status}</span>
              ${when ? `<span>${when}</span>` : ''}
              ${error}
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function loadJobs(): Promise<void> {
  if (!supabase || jobsLoading) return;
  jobsLoading = true;
  try {
    const { data, error } = await supabase
      .from('avatar_jobs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(12);
    if (error) {
      console.warn('[admin] Could not load avatar jobs', error);
      jobsError = describeError(error);
      renderJobs();
      return;
    }
    jobs = (data ?? []) as AvatarJob[];
    jobsError = '';
    const completed: AvatarJob[] = [];
    if (jobsInitialized) {
      for (const job of jobs) {
        const previous = knownJobStatuses.get(job.id);
        if (previous && previous !== 'done' && job.status === 'done') completed.push(job);
      }
    }
    for (const job of jobs) knownJobStatuses.set(job.id, job.status);
    jobsInitialized = true;
    renderJobs();
    if (completed.length > 0) {
      await loadAvatars();
      for (const job of completed) {
        if (job.published) void refreshThumbnail(job.avatar_id, job.result_url);
      }
    }
  } finally {
    jobsLoading = false;
  }
}

async function refreshMissingJobThumbnails(): Promise<void> {
  if (!supabase) return;
  for (const job of jobs) {
    if (job.status !== 'done' || !job.published) continue;
    const row = avatars.find((avatar) => avatar.id === job.avatar_id);
    if (row && !row.thumbnail_url) void refreshThumbnail(job.avatar_id, job.result_url);
  }
}

function portraitExtension(file: File): string | null {
  const fromName = (file.name.split('.').pop() ?? '').toLowerCase();
  const ext = fromName === 'jpeg' ? 'jpg' : fromName;
  if (ext in PORTRAIT_MIME) return ext;
  if (file.type === 'image/jpeg') return 'jpg';
  if (file.type === 'image/png') return 'png';
  if (file.type === 'image/webp') return 'webp';
  return null;
}

function jobErrorMessage(error: unknown): string {
  const message = describeError(error);
  const hint = /avatar_jobs|schema cache|does not exist|Could not find the table|portraits/i.test(message)
    ? ' If this is the first time, apply supabase/migrations/0006_avatar_jobs.sql in the Supabase SQL Editor.'
    : '';
  return `${message}${hint}`;
}

async function handleCreateJob(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!supabase || createBusy) return;
  const id = createId.value.trim();
  const label = createLabel.value.trim();
  const subtitle = createSubtitle.value.trim();
  const rawMode = createMode.value;
  const mode: JobMode | null =
    rawMode === 'hybrid-80k' ||
    rawMode === 'lam-20k' ||
    rawMode === 'lam-20k-reduced' ||
    rawMode === 'lam-80k' ||
    rawMode === 'lam-80k-reduced' ||
    rawMode === 'omg-20k' ||
    rawMode === 'omg-80k' ||
    rawMode === 'uika-82k' ||
    rawMode === 'uika-82k-reduced'
      ? rawMode
      : null;
  const published = createPublished.checked;
  const file = createFile.files?.[0];
  if (!mode) {
    setAppMessage('Choose a valid build mode.', true);
    return;
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    setAppMessage('ID must use lowercase letters, digits and hyphens (e.g. my-avatar).', true);
    return;
  }
  if (!label) {
    setAppMessage('Label is required.', true);
    return;
  }
  if (!file) {
    setAppMessage('Choose a portrait image.', true);
    return;
  }
  if (file.size > MAX_PORTRAIT_BYTES) {
    setAppMessage('Portrait image is larger than 10 MB.', true);
    return;
  }
  const ext = portraitExtension(file);
  if (!ext) {
    setAppMessage('Portrait must be a JPEG, PNG or WebP image.', true);
    return;
  }
  const contentType = PORTRAIT_MIME[ext];
  const existing = avatars.find((row) => row.id === id);
  if (existing && !window.confirm(`Avatar "${id}" already exists. Build and replace it from this portrait?`)) return;

  setCreateBusy(true);
  setAppMessage('Uploading portrait…');
  let sourcePath = '';
  try {
    sourcePath = `${id}-${Date.now()}.${ext}`;
    const { error: uploadError } = await supabase.storage
      .from('portraits')
      .upload(sourcePath, file, { upsert: false, contentType });
    if (uploadError) throw uploadError;
    setAppMessage('Queueing avatar creation…');
    const { error: jobError } = await supabase.from('avatar_jobs').insert({
      avatar_id: id,
      label,
      subtitle: subtitle || null,
      mode,
      status: 'queued',
      source_path: sourcePath,
      published,
    });
    if (jobError) {
      await supabase.storage.from('portraits').remove([sourcePath]).catch(() => {});
      throw jobError;
    }
    setAppMessage(`Queued ${label} (${JOB_MODE_LABELS[mode]}). Waiting for local worker…`);
    createForm.reset();
    createPublished.checked = true;
    await loadJobs();
  } catch (error) {
    setAppMessage(jobErrorMessage(error), true);
  } finally {
    setCreateBusy(false);
  }
}

/* -------------------------------------------------------------------- auth */

async function handleSession(session: Session | null): Promise<void> {
  const epoch = ++authEpoch;
  if (!supabase) {
    showView('config');
    return;
  }
  if (!session) {
    setUserEmail('');
    setLoginMessage('');
    showView('login');
    return;
  }
  const email = session.user.email ?? session.user.id;
  setUserEmail(email);
  showView('loading');
  const { data, error } = await supabase.rpc('is_admin');
  if (epoch !== authEpoch) return;
  if (error || data !== true) {
    if (error) console.warn('[admin] is_admin check failed:', error.message);
    showView('unauthorized');
    return;
  }
  showView('app');
  await Promise.all([loadAvatars(), loadJobs()]);
  void refreshMissingJobThumbnails();
}

async function sendMagicLink(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!supabase) return;
  const email = emailInput.value.trim();
  if (!email) return;
  setLoginBusy(true);
  setLoginMessage('Sending magic link…');
  try {
    const redirectTo = new URL('./admin.html', window.location.href).href;
    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: { emailRedirectTo: redirectTo },
    });
    if (error) throw error;
    setLoginMessage(`Magic link sent to ${email}. Open it on this device to finish signing in.`);
  } catch (error) {
    setLoginMessage(describeError(error), true);
  } finally {
    setLoginBusy(false);
  }
}

async function signOut(): Promise<void> {
  if (!supabase) return;
  await supabase.auth.signOut();
  jobs = [];
  knownJobStatuses.clear();
  jobsInitialized = false;
  jobsError = '';
  renderJobs();
  setUserEmail('');
  setLoginMessage('Signed out.');
  showView('login');
}

/* ------------------------------------------------------------------ upload */

async function validateAvatarZip(file: File): Promise<void> {
  if (file.size > MAX_ZIP_BYTES) throw new Error('ZIP is larger than 25 MB.');
  if (!file.name.toLowerCase().endsWith('.zip')) throw new Error('Please choose a .zip file.');
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch {
    throw new Error('Could not read the ZIP file.');
  }
  const names = Object.keys(zip.files);
  const hasFile = (name: string): boolean => names.some((entry) => entry === name || entry.endsWith(`/${name}`));
  const required = ['offset.ply', 'skin.glb', 'animation.glb', 'vertex_order.json'];
  const missing = required.filter((name) => !hasFile(name));
  if (missing.length > 0) throw new Error(`ZIP is missing required file(s): ${missing.join(', ')}.`);
}

async function handleUpload(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!supabase || uploadBusy) return;
  const id = uploadId.value.trim();
  const label = uploadLabel.value.trim();
  const subtitle = uploadSubtitle.value.trim();
  const published = uploadPublished.checked;
  const file = uploadFile.files?.[0];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    setAppMessage('ID must use lowercase letters, digits and hyphens (e.g. my-avatar).', true);
    return;
  }
  if (!label) {
    setAppMessage('Label is required.', true);
    return;
  }
  if (!file) {
    setAppMessage('Choose an avatar ZIP file.', true);
    return;
  }
  const existing = avatars.find((row) => row.id === id);
  if (existing && !window.confirm(`Avatar "${id}" already exists. Replace its ZIP and metadata?`)) return;

  setUploadBusy(true);
  setAppMessage('');
  try {
    await validateAvatarZip(file);
    const shareToken = published ? null : existing?.share_token || generateShareToken();
    const storagePath = published
      ? `${id}.zip`
      : privateAvatarAssetPath(shareToken as string, `${id}.zip`);
    const bucket = published ? 'avatars' : PRIVATE_AVATAR_BUCKET;
    const { error: uploadError } = await supabase.storage
      .from(bucket)
      .upload(storagePath, file, { upsert: true, contentType: 'application/zip' });
    if (uploadError) throw uploadError;
    const url = published ? publicStorageUrl(supabase, 'avatars', storagePath) : '';
    const sortOrder = existing
      ? existing.sort_order
      : avatars.length > 0
        ? Math.max(...avatars.map((row) => row.sort_order)) + 10
        : 0;
    const isDefault = existing ? existing.is_default : avatars.length === 0;
    const switchedVisibility = Boolean(existing && existing.published !== published);
    const resetAppearance =
      !published && (!existing || existing.published)
        ? {
            background: { mode: 'studio' },
            background_path: null,
            thumbnail_path: null,
            thumbnail_url: null,
          }
        : published && existing && !existing.published
          ? {
              background: { mode: 'studio' },
              background_path: null,
              thumbnail_path: null,
              thumbnail_url: null,
            }
          : {};
    const { error: rowError } = await supabase.from('avatars').upsert(
      {
        id,
        label,
        subtitle,
        url,
        storage_path: storagePath,
        share_token: shareToken,
        published,
        is_default: published ? isDefault : false,
        sort_order: sortOrder,
        tts_engine: existing?.tts_engine ?? 'pocket',
        tts_voice: existing?.tts_voice ?? 'alba',
        ...resetAppearance,
      },
      { onConflict: 'id' },
    );
    if (rowError) throw rowError;
    if (existing && existing.published && !published) {
      const oldThumb = publicThumbnailPathOf(existing);
      const oldBg = publicBackgroundPathOf(existing);
      await removeStorageObjects(supabase, 'avatars', [existing.storage_path || `${id}.zip`]).catch(() => {});
      if (oldThumb) await removeStorageObjects(supabase, 'thumbnails', [oldThumb]).catch(() => {});
      if (oldBg) await removeStorageObjects(supabase, 'backgrounds', [oldBg]).catch(() => {});
    } else if (switchedVisibility && existing && !existing.published && published) {
      await removeStorageObjects(supabase, PRIVATE_AVATAR_BUCKET, [
        existing.storage_path,
        existing.background_path,
        existing.thumbnail_path,
      ]).catch(() => {});
    }
    setAppMessage(`Saved ${id}${existing ? ' (replaced)' : ''}.`);
    uploadForm.reset();
    uploadPublished.checked = true;
    await loadAvatars();
    if (published) {
      await refreshThumbnail(id, url);
      setAppMessage(`Saved ${id}${existing ? ' (replaced)' : ''} and refreshed its thumbnail.`);
    }
  } catch (error) {
    setAppMessage(describeError(error), true);
  } finally {
    setUploadBusy(false);
  }
}

/* ----------------------------------------------------------- card actions */

async function moveAvatar(id: string, direction: number): Promise<void> {
  if (!supabase) return;
  const sorted = [...avatars].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  const index = sorted.findIndex((row) => row.id === id);
  const swapIndex = index + direction;
  if (index < 0 || swapIndex < 0 || swapIndex >= sorted.length) return;
  [sorted[index], sorted[swapIndex]] = [sorted[swapIndex], sorted[index]];
  for (let i = 0; i < sorted.length; i += 1) {
    const nextOrder = i * 10;
    if (sorted[i].sort_order === nextOrder) continue;
    const { error } = await supabase.from('avatars').update({ sort_order: nextOrder }).eq('id', sorted[i].id);
    if (error) throw error;
  }
  setAppMessage('Order updated.');
  await loadAvatars();
}

async function handleCardClick(event: MouseEvent): Promise<void> {
  if (!supabase) return;
  const target = event.target as HTMLElement;
  const button = target.closest<HTMLButtonElement>('button[data-action]');
  if (!button || button.disabled) return;
  const article = button.closest<HTMLElement>('.admin-avatar-card');
  const id = article?.dataset.id;
  const row = id ? avatars.find((item) => item.id === id) : undefined;
  if (!id || !row) return;
  const action = button.dataset.action;
  try {
    if (action === 'favorite') {
      const next = !row.is_favorite;
      const { error } = await supabase.from('avatars').update({ is_favorite: next }).eq('id', id);
      if (error) throw error;
      row.is_favorite = next;
      renderAvatars();
      setAppMessage(next ? `${row.label || id} added to favorites.` : `${row.label || id} removed from favorites.`);
      return;
    }
    if (action === 'publish') {
      const nextPublished = !row.published;
      if (nextPublished) await publishAvatar(row);
      else await unpublishAvatar(row);
      if (!nextPublished && row.is_default) {
        const nextDefault = avatars.find((item) => item.id !== id && item.published);
        if (nextDefault) {
          const { error: defaultError } = await supabase.rpc('set_default_avatar', { avatar_id: nextDefault.id });
          if (defaultError) throw defaultError;
        }
      }
      setAppMessage(
        `${row.label || id} ${nextPublished ? 'published' : 'unpublished — private link ready'}.`,
      );
    } else if (action === 'share') {
      const token = await issueShareToken(row);
      const link = shareLinkForToken(token);
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(link);
          copied = true;
        }
      } catch {
        copied = false;
      }
      setAppMessage(
        copied
          ? `Copied private link for ${row.label || id}.`
          : `Private link for ${row.label || id}: ${link}`,
      );
      await loadAvatars();
      return;
    } else if (action === 'revoke-share') {
      await revokeShareToken(row);
      setAppMessage(`Revoked private link for ${row.label || id}.`);
      await loadAvatars();
      return;
    } else if (action === 'up' || action === 'down') {
      await moveAvatar(id, action === 'up' ? -1 : 1);
      return;
    } else if (action === 'delete') {
      if (!window.confirm(`Delete avatar "${id}" and its ZIP from Supabase Storage?`)) return;
      if (row.published) {
        await removeStorageObjects(supabase, 'avatars', [row.storage_path || `${id}.zip`]);
        const thumbPath = publicThumbnailPathOf(row);
        if (thumbPath) await removeStorageObjects(supabase, 'thumbnails', [thumbPath]).catch(() => {});
        const bgPath = publicBackgroundPathOf(row);
        if (bgPath) await removeStorageObjects(supabase, 'backgrounds', [bgPath]).catch(() => {});
      } else {
        await removeStorageObjects(supabase, PRIVATE_AVATAR_BUCKET, [
          row.storage_path,
          row.background_path,
          row.thumbnail_path,
        ]);
      }
      const { error: deleteError } = await supabase.from('avatars').delete().eq('id', id);
      if (deleteError) throw deleteError;
      if (row.is_default) {
        const nextDefault = avatars.find((item) => item.id !== id && item.published);
        if (nextDefault) {
          const { error: defaultError } = await supabase.rpc('set_default_avatar', { avatar_id: nextDefault.id });
          if (defaultError) throw defaultError;
        }
      }
      setAppMessage(`Deleted ${id}.`);
    }
    await loadAvatars();
    if (action === 'publish') {
      const updated = avatars.find((item) => item.id === id);
      if (updated?.published) {
        await refreshThumbnail(id, updated.url);
      }
    }
  } catch (error) {
    setAppMessage(describeError(error), true);
  }
}

async function handleFieldChange(event: Event): Promise<void> {
  if (!supabase) return;
  const target = event.target as HTMLInputElement;
  if (!target.matches('input[data-edit]')) return;
  const article = target.closest<HTMLElement>('.admin-avatar-card');
  const id = article?.dataset.id;
  const row = id ? avatars.find((item) => item.id === id) : undefined;
  if (!id || !row) return;
  const field = target.dataset.edit === 'label' ? 'label' : 'subtitle';
  const value = target.value.trim();
  if (field === 'label' && !value) {
    target.value = row.label;
    setAppMessage('Avatar name cannot be empty.', true);
    return;
  }
  if (row[field] === value) return;
  try {
    const { error } = await supabase.from('avatars').update({ [field]: value }).eq('id', id);
    if (error) throw error;
    row[field] = value;
    setAppMessage(`Updated ${field} for ${row.id}.`);
    if (field === 'label') {
      const img = article?.querySelector<HTMLImageElement>('.admin-card-thumb img');
      if (img) img.alt = value;
      renderAvatars();
    }
  } catch (error) {
    target.value = row[field];
    setAppMessage(describeError(error), true);
  }
}

function handleFieldKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLInputElement;
  if (!target.matches('input[data-edit]')) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    target.blur();
  } else if (event.key === 'Escape') {
    const article = target.closest<HTMLElement>('.admin-avatar-card');
    const id = article?.dataset.id;
    const row = id ? avatars.find((item) => item.id === id) : undefined;
    if (row) target.value = target.dataset.edit === 'label' ? row.label : row.subtitle;
    target.blur();
  }
}

/* ----------------------------------------------------------------- events */

function bindEvents(): void {
  loginForm.addEventListener('submit', (event) => {
    void sendMagicLink(event);
  });
  signOutBtn.addEventListener('click', () => {
    void signOut();
  });
  unauthSignOutBtn.addEventListener('click', () => {
    void signOut();
  });
  uploadForm.addEventListener('submit', (event) => {
    void handleUpload(event);
  });
  createForm.addEventListener('submit', (event) => {
    void handleCreateJob(event);
  });
  refreshBtn.addEventListener('click', () => {
    setAppMessage('Refreshing…');
    void Promise.all([loadAvatars(), loadJobs()]).then(() => setAppMessage(''));
  });
  avatarList.addEventListener('click', (event) => {
    void handleCardClick(event);
  });
  avatarList.addEventListener('change', (event) => {
    void handleFieldChange(event);
  });
  avatarList.addEventListener('keydown', handleFieldKeydown);
}

async function init(): Promise<void> {
  if (!supabase) {
    showView('config');
    return;
  }
  bindEvents();
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const hashError = hashParams.get('error_description');
  if (hashError) setLoginMessage(hashError.replace(/\+/g, ' '), true);

  showView('loading');
  window.setInterval(() => {
    if (appSection.hidden || document.visibilityState === 'hidden') return;
    void loadJobs();
  }, 3000);
  const { data: { session } } = await supabase.auth.getSession();
  await handleSession(session);
  supabase.auth.onAuthStateChange((_event, nextSession) => {
    window.setTimeout(() => {
      void handleSession(nextSession);
    }, 0);
  });
}

void init();
