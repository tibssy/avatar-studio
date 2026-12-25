import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import JSZip from 'jszip';
import { validatePocketVoiceSafetensors } from './lib/pocket/safetensors';
import {
  BUILTIN_VOICES,
  CLONED_VOICE_PREFIX,
  TTS_ENGINES,
  defaultVoiceFor,
  parseTtsEngine,
  type TtsEngineId,
} from './lib/ttsCatalog';
import { generateAvatarThumbnail } from './thumbnails';
import './admin.css';

interface AvatarRow {
  id: string;
  label: string;
  subtitle: string;
  url: string;
  storage_path: string | null;
  is_default: boolean;
  published: boolean;
  sort_order: number;
  is_favorite: boolean;
  thumbnail_url: string | null;
  tts_engine: string;
  tts_voice: string;
}

interface PocketVoiceRow {
  id: string;
  label: string;
  url: string;
  storage_path: string | null;
}

const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const MAX_VOICE_BYTES = 25 * 1024 * 1024;

/* ------------------------------------------------------------------- icons */

type IconName =
  | 'edit'
  | 'scene'
  | 'star'
  | 'starFilled'
  | 'default'
  | 'open'
  | 'eye'
  | 'eyeOff'
  | 'up'
  | 'down'
  | 'trash'
  | 'image';

function icon(name: IconName): string {
  const paths: Record<IconName, string> = {
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    scene: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>',
    star: '<path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.9L6.6 19.7l1-6L3.2 9.4l6.1-.9Z"/>',
    starFilled: '<path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.9L6.6 19.7l1-6L3.2 9.4l6.1-.9Z" fill="currentColor"/>',
    default: '<circle cx="12" cy="12" r="9"/><path d="m8 12.2 2.6 2.6L16.2 9"/>',
    open: '<path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="m3 3 18 18"/><path d="M10.6 5.2A10.5 10.5 0 0 1 12 5c6.4 0 10 7 10 7a18 18 0 0 1-3.1 4.1"/><path d="M6.5 6.9C3.7 8.7 2 12 2 12s3.6 7 10 7c1.6 0 3-.4 4.3-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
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

const voiceForm = need<HTMLFormElement>('admin-voice-form');
const voiceIdInput = need<HTMLInputElement>('admin-voice-id');
const voiceLabelInput = need<HTMLInputElement>('admin-voice-label');
const voiceFileInput = need<HTMLInputElement>('admin-voice-file');
const voiceSubmit = need<HTMLButtonElement>('admin-voice-submit');
const voiceList = need<HTMLDivElement>('admin-voice-list');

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
let pocketVoices: PocketVoiceRow[] = [];
let authEpoch = 0;
let uploadBusy = false;
let voiceUploadBusy = false;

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

function setVoiceUploadBusy(busy: boolean): void {
  voiceUploadBusy = busy;
  voiceSubmit.disabled = busy;
  voiceSubmit.textContent = busy ? 'Uploading…' : 'Upload voice';
}

function engineLabel(engine: TtsEngineId): string {
  return TTS_ENGINES.find((item) => item.id === engine)?.label ?? engine;
}

function renderVoiceOptions(row: AvatarRow): string {
  const engine = parseTtsEngine(row.tts_engine) ?? 'pocket';
  if (engine === 'off') {
    return '<option value="">—</option>';
  }
  const selected = row.tts_voice || defaultVoiceFor(engine);
  const builtin = BUILTIN_VOICES[engine].map(
    (voice) => `<option value="${escapeHtml(voice)}" ${voice === selected ? 'selected' : ''}>${escapeHtml(voice)}</option>`,
  );
  let html = '';
  if (engine === 'pocket') {
    html += `<optgroup label="Built-in voices">${builtin.join('')}</optgroup>`;
    if (pocketVoices.length > 0) {
      html += `<optgroup label="Cloned voices">${pocketVoices
        .map((voice) => {
          const value = `${CLONED_VOICE_PREFIX}${voice.id}`;
          return `<option value="${escapeHtml(value)}" ${value === selected ? 'selected' : ''}>${escapeHtml(voice.label)} (cloned)</option>`;
        })
        .join('')}</optgroup>`;
    }
  } else {
    html = builtin.join('');
  }
  const known = engine === 'pocket'
    ? builtin.length > 0 && (BUILTIN_VOICES.pocket.includes(selected) || selected.startsWith(CLONED_VOICE_PREFIX) && pocketVoices.some((v) => `${CLONED_VOICE_PREFIX}${v.id}` === selected))
    : BUILTIN_VOICES[engine].includes(selected);
  if (!known && selected) {
    html += `<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)} (missing)</option>`;
  }
  return html;
}

function renderEngineOptions(row: AvatarRow): string {
  const engine = parseTtsEngine(row.tts_engine) ?? 'pocket';
  return TTS_ENGINES.map((item) => {
    const selected = item.id === engine ? 'selected' : '';
    return `<option value="${item.id}" ${selected} title="${escapeHtml(item.description)}">${escapeHtml(item.label)}</option>`;
  }).join('');
}

/* ------------------------------------------------------------------- cards */

function renderAvatars(): void {
  const sorted = [...avatars].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  emptyEl.hidden = sorted.length > 0;
  avatarList.innerHTML = sorted
    .map((row, index) => {
      const id = escapeHtml(row.id);
      const label = escapeHtml(row.label);
      const subtitle = escapeHtml(row.subtitle);
      const idUrl = encodeURIComponent(row.id);
      const thumb = row.thumbnail_url ? escapeHtml(row.thumbnail_url) : '';
      return `
        <article class="admin-avatar-card ${row.is_default ? 'is-default' : ''} ${row.is_favorite ? 'is-favorite' : ''}" data-id="${id}">
          <div class="admin-card-thumb">
            ${thumb
              ? `<img src="${thumb}" alt="${label}" loading="lazy" />`
              : `<div class="admin-card-thumb-fallback">${icon('image')}</div>`}
            <div class="admin-card-badges">
              ${row.is_default ? '<span class="admin-badge admin-badge-default">Default</span>' : ''}
              ${row.published ? '' : '<span class="admin-badge admin-badge-muted">Draft</span>'}
            </div>
            <div class="admin-card-overlay">
              <a class="admin-icon-btn admin-icon-scene" href="./scene-editor.html?avatar=${idUrl}" title="Scene editor — background &amp; lighting" aria-label="Edit background and lighting for ${label}">${icon('scene')}</a>
              <a class="admin-icon-btn admin-icon-edit" href="./editor.html?avatar=${idUrl}" title="Avatar sculpt editor — edit Gaussian splats" aria-label="Sculpt ${label} in the avatar editor">${icon('edit')}</a>
              <button class="admin-icon-btn admin-icon-favorite ${row.is_favorite ? 'is-active' : ''}" type="button" data-action="favorite" title="${row.is_favorite ? 'Remove from favorites' : 'Add to favorites'}" aria-label="${row.is_favorite ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${row.is_favorite}">${icon(row.is_favorite ? 'starFilled' : 'star')}</button>
              <button class="admin-icon-btn admin-icon-default ${row.is_default ? 'is-active' : ''}" type="button" data-action="default" title="${row.is_default ? 'Default avatar' : 'Set as default'}" aria-label="${row.is_default ? 'Default avatar' : 'Set as default'}" ${row.is_default ? 'disabled' : ''}>${icon('default')}</button>
            </div>
            <code class="admin-id-chip" title="${id}">${id}</code>
          </div>
          <div class="admin-card-body">
            <input class="admin-name-input" data-edit="label" type="text" value="${label}" aria-label="Avatar name" spellcheck="false" />
            <input class="admin-subtitle-input" data-edit="subtitle" type="text" value="${subtitle}" aria-label="Avatar subtitle" placeholder="Subtitle" spellcheck="false" />
            <div class="admin-tts-row">
              <label class="admin-tts-field">
                <span>Engine</span>
                <select data-tts-edit="engine" aria-label="TTS engine for ${label}">${renderEngineOptions(row)}</select>
              </label>
              <label class="admin-tts-field">
                <span>Voice</span>
                <select data-tts-edit="voice" aria-label="TTS voice for ${label}" ${parseTtsEngine(row.tts_engine) === 'off' ? 'disabled' : ''}>${renderVoiceOptions(row)}</select>
              </label>
            </div>
            <div class="admin-card-foot">
              <div class="admin-card-actions">
                <a class="admin-icon-btn admin-icon-small" href="./gaussian-lab.html?avatar=${idUrl}" target="_blank" rel="noopener" title="Open in lab" aria-label="Open ${label} in the lab">${icon('open')}</a>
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

function renderPocketVoices(): void {
  if (pocketVoices.length === 0) {
    voiceList.innerHTML = '<div class="admin-empty">No cloned PocketTTS voices uploaded yet.</div>';
    return;
  }
  voiceList.innerHTML = pocketVoices
    .map(
      (voice) => `
        <div class="admin-voice-item" data-voice-id="${escapeHtml(voice.id)}">
          <div class="admin-voice-meta">
            <strong>${escapeHtml(voice.label)}</strong>
            <code>${escapeHtml(voice.id)}</code>
          </div>
          <div class="admin-voice-actions">
            <code class="admin-voice-url" title="${escapeHtml(voice.url)}">${escapeHtml(voice.url.split('/').slice(-1)[0] ?? voice.url)}</code>
            <button class="admin-icon-btn admin-icon-small admin-icon-danger" type="button" data-voice-action="delete" title="Delete cloned voice" aria-label="Delete cloned voice ${escapeHtml(voice.label)}">${icon('trash')}</button>
          </div>
        </div>
      `,
    )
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
    const { data } = supabase.storage.from('thumbnails').getPublicUrl(path);
    const { error } = await supabase
      .from('avatars')
      .update({ thumbnail_url: `${data.publicUrl}?v=${Date.now()}` })
      .eq('id', id);
    if (error) throw error;
    await loadAvatars();
  } catch (error) {
    console.warn('[admin] thumbnail refresh failed', error);
    setAppMessage(`Thumbnail refresh failed: ${describeError(error)}`, true);
  }
}

async function loadPocketVoices(): Promise<void> {
  if (!supabase) return;
  const { data, error } = await supabase
    .from('pocket_voices')
    .select('*')
    .order('label', { ascending: true })
    .order('id', { ascending: true });
  if (error) {
    console.warn('[admin] Could not load pocket voices', error);
    pocketVoices = [];
    renderPocketVoices();
    renderAvatars();
    return;
  }
  pocketVoices = (data ?? []) as PocketVoiceRow[];
  renderPocketVoices();
  renderAvatars();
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
  avatars = (data ?? []) as AvatarRow[];
  renderAvatars();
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
  await Promise.all([loadPocketVoices(), loadAvatars()]);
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
    const storagePath = `${id}.zip`;
    const { error: uploadError } = await supabase.storage
      .from('avatars')
      .upload(storagePath, file, { upsert: true, contentType: 'application/zip' });
    if (uploadError) throw uploadError;
    const { data: urlData } = supabase.storage.from('avatars').getPublicUrl(storagePath);
    // The ZIP is replaced at the same storage path on re-upload; a version
    // query keeps the live lab and CDN from serving the previous archive.
    const url = `${urlData.publicUrl}?v=${Date.now()}`;
    const sortOrder = existing
      ? existing.sort_order
      : avatars.length > 0
        ? Math.max(...avatars.map((row) => row.sort_order)) + 10
        : 0;
    const isDefault = existing ? existing.is_default : avatars.length === 0;
    const { error: rowError } = await supabase.from('avatars').upsert(
      {
        id,
        label,
        subtitle,
        url,
        storage_path: storagePath,
        published,
        is_default: isDefault,
        sort_order: sortOrder,
        tts_engine: existing?.tts_engine ?? 'pocket',
        tts_voice: existing?.tts_voice ?? 'alba',
      },
      { onConflict: 'id' },
    );
    if (rowError) throw rowError;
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

/* --------------------------------------------------------- cloned voices */

async function handleVoiceUpload(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (!supabase || voiceUploadBusy) return;
  const id = voiceIdInput.value.trim();
  const label = voiceLabelInput.value.trim();
  const file = voiceFileInput.files?.[0];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    setAppMessage('Voice ID must use lowercase letters, digits and hyphens.', true);
    return;
  }
  if (!label) {
    setAppMessage('Voice label is required.', true);
    return;
  }
  if (!file) {
    setAppMessage('Choose a .safetensors voice file.', true);
    return;
  }
  if (!file.name.toLowerCase().endsWith('.safetensors')) {
    setAppMessage('Cloned PocketTTS voices must be .safetensors files.', true);
    return;
  }
  if (file.size > MAX_VOICE_BYTES) {
    setAppMessage('Voice file is larger than 25 MB.', true);
    return;
  }
  const existing = pocketVoices.find((voice) => voice.id === id);
  if (existing && !window.confirm(`PocketTTS cloned voice "${id}" already exists. Replace it?`)) return;
  let info: { frames: number; layers: number };
  try {
    const buffer = await file.arrayBuffer();
    info = validatePocketVoiceSafetensors(buffer);
  } catch (error) {
    setAppMessage(`Invalid PocketTTS voice-state safetensors: ${describeError(error)}`, true);
    return;
  }
  setVoiceUploadBusy(true);
  setAppMessage('');
  try {
    const storagePath = `${id}.safetensors`;
    const { error: uploadError } = await supabase.storage
      .from('pocket-voices')
      .upload(storagePath, file, { upsert: true, contentType: 'application/octet-stream' });
    if (uploadError) throw uploadError;
    const { data: urlData } = supabase.storage.from('pocket-voices').getPublicUrl(storagePath);
    const url = `${urlData.publicUrl}?v=${Date.now()}`;
    const { error: rowError } = await supabase.from('pocket_voices').upsert(
      { id, label, url, storage_path: storagePath },
      { onConflict: 'id' },
    );
    if (rowError) throw rowError;
    voiceForm.reset();
    setAppMessage(`Saved cloned PocketTTS voice "${label}" (${info.frames} frames).`);
    await loadPocketVoices();
    renderAvatars();
  } catch (error) {
    setAppMessage(describeError(error), true);
  } finally {
    setVoiceUploadBusy(false);
  }
}

async function handleVoiceListClick(event: MouseEvent): Promise<void> {
  if (!supabase) return;
  const target = event.target as HTMLElement;
  const button = target.closest<HTMLButtonElement>('button[data-voice-action="delete"]');
  if (!button) return;
  const item = button.closest<HTMLElement>('.admin-voice-item');
  const id = item?.dataset.voiceId;
  const voice = id ? pocketVoices.find((entry) => entry.id === id) : undefined;
  if (!id || !voice) return;
  if (!window.confirm(`Delete cloned PocketTTS voice "${voice.label}"? Avatars still referencing it will fall back to alba.`)) return;
  try {
    const { error: storageError } = await supabase.storage
      .from('pocket-voices')
      .remove([voice.storage_path || `${id}.safetensors`]);
    if (storageError) throw storageError;
    const { error: deleteError } = await supabase.from('pocket_voices').delete().eq('id', id);
    if (deleteError) throw deleteError;
    setAppMessage(`Deleted cloned PocketTTS voice "${voice.label}".`);
    await loadPocketVoices();
    renderAvatars();
  } catch (error) {
    setAppMessage(describeError(error), true);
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
    if (action === 'default') {
      const { error } = await supabase.rpc('set_default_avatar', { avatar_id: id });
      if (error) throw error;
      setAppMessage(`${row.label || id} is now the default avatar.`);
    } else if (action === 'publish') {
      const nextPublished = !row.published;
      const { error } = await supabase
        .from('avatars')
        .update({ published: nextPublished, ...(nextPublished ? {} : { is_default: false }) })
        .eq('id', id);
      if (error) throw error;
      if (!nextPublished && row.is_default) {
        const nextDefault = avatars.find((item) => item.id !== id && item.published);
        if (nextDefault) {
          const { error: defaultError } = await supabase.rpc('set_default_avatar', { avatar_id: nextDefault.id });
          if (defaultError) throw defaultError;
        }
      }
      setAppMessage(`${row.label || id} ${nextPublished ? 'published' : 'unpublished'}.`);
    } else if (action === 'up' || action === 'down') {
      await moveAvatar(id, action === 'up' ? -1 : 1);
      return;
    } else if (action === 'delete') {
      if (!window.confirm(`Delete avatar "${id}" and its ZIP from Supabase Storage?`)) return;
      const { error: storageError } = await supabase.storage
        .from('avatars')
        .remove([row.storage_path || `${id}.zip`]);
      if (storageError) throw storageError;
      await supabase.storage.from('thumbnails').remove([`${id}.jpg`]).catch(() => {});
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

async function handleTtsChange(event: Event): Promise<void> {
  if (!supabase) return;
  const target = event.target as HTMLSelectElement;
  if (!target.matches('select[data-tts-edit]')) return;
  const article = target.closest<HTMLElement>('.admin-avatar-card');
  const id = article?.dataset.id;
  const row = id ? avatars.find((item) => item.id === id) : undefined;
  if (!id || !row) return;
  const field = target.dataset.ttsEdit;
  let engine: TtsEngineId = parseTtsEngine(row.tts_engine) ?? 'pocket';
  let voice = row.tts_voice || '';
  if (field === 'engine') {
    engine = parseTtsEngine(target.value) ?? 'pocket';
    voice = engine === 'off' ? '' : defaultVoiceFor(engine);
  } else if (field === 'voice') {
    voice = target.value;
  }
  try {
    const { error } = await supabase
      .from('avatars')
      .update({ tts_engine: engine, tts_voice: voice })
      .eq('id', id);
    if (error) throw error;
    row.tts_engine = engine;
    row.tts_voice = voice;
    renderAvatars();
    setAppMessage(
      engine === 'off'
        ? `${row.label || id}: TTS off.`
        : `${row.label || id}: ${engineLabel(engine)} · ${voice.startsWith(CLONED_VOICE_PREFIX) ? pocketVoices.find((item) => `${CLONED_VOICE_PREFIX}${item.id}` === voice)?.label ?? voice : voice}.`,
    );
  } catch (error) {
    setAppMessage(describeError(error), true);
    renderAvatars();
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
  voiceForm.addEventListener('submit', (event) => {
    void handleVoiceUpload(event);
  });
  voiceList.addEventListener('click', (event) => {
    void handleVoiceListClick(event);
  });
  refreshBtn.addEventListener('click', () => {
    setAppMessage('Refreshing…');
    void Promise.all([loadPocketVoices(), loadAvatars()]).then(() => setAppMessage(''));
  });
  avatarList.addEventListener('click', (event) => {
    void handleCardClick(event);
  });
  avatarList.addEventListener('change', (event) => {
    const target = event.target as HTMLElement;
    if (target.matches('select[data-tts-edit]')) void handleTtsChange(event);
    else void handleFieldChange(event);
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
  const { data: { session } } = await supabase.auth.getSession();
  await handleSession(session);
  supabase.auth.onAuthStateChange((_event, nextSession) => {
    window.setTimeout(() => {
      void handleSession(nextSession);
    }, 0);
  });
}

void init();
