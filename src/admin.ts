import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import JSZip from 'jszip';
import './admin.css';

type AvatarBackground = { mode: 'studio' } | { mode: 'gradient'; from: string; to: string };

interface AvatarLighting {
  color: string;
  intensity: number;
  brightness: number;
  x: number;
  y: number;
  z: number;
}

interface AvatarRow {
  id: string;
  label: string;
  subtitle: string;
  url: string;
  storage_path: string | null;
  is_default: boolean;
  published: boolean;
  sort_order: number;
  background: AvatarBackground;
  lighting: AvatarLighting;
}

const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const DEFAULT_BACKGROUND: AvatarBackground = { mode: 'studio' };
const DEFAULT_LIGHTING: AvatarLighting = {
  color: '#fff4e6',
  intensity: 0.28,
  brightness: 1.0,
  x: 32,
  y: 22,
  z: 68,
};
const BACKGROUND_PRESETS = [
  { label: 'Midnight', from: '#0b1220', to: '#1d4ed8' },
  { label: 'Aurora', from: '#052e2b', to: '#0ea5e9' },
  { label: 'Sunset', from: '#3b0764', to: '#f97316' },
  { label: 'Blush', from: '#4c0519', to: '#fb7185' },
  { label: 'Slate', from: '#0f172a', to: '#64748b' },
];
const LIGHTING_SWATCHES = ['#fff4e6', '#ffffff', '#dbeafe', '#ffb36b', '#7fffe0', '#ff8ad8'];

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeBackground(value: unknown): AvatarBackground {
  if (value && typeof value === 'object') {
    const raw = value as Record<string, unknown>;
    if (
      raw.mode === 'gradient' &&
      typeof raw.from === 'string' &&
      HEX_COLOR.test(raw.from) &&
      typeof raw.to === 'string' &&
      HEX_COLOR.test(raw.to)
    ) {
      return { mode: 'gradient', from: raw.from.toLowerCase(), to: raw.to.toLowerCase() };
    }
  }
  return { ...DEFAULT_BACKGROUND };
}

function normalizeLighting(value: unknown): AvatarLighting {
  if (!value || typeof value !== 'object') return { ...DEFAULT_LIGHTING };
  const raw = value as Record<string, unknown>;
  return {
    color: typeof raw.color === 'string' && HEX_COLOR.test(raw.color) ? raw.color.toLowerCase() : DEFAULT_LIGHTING.color,
    intensity: clampNumber(raw.intensity, 0, 1, DEFAULT_LIGHTING.intensity),
    brightness: clampNumber(raw.brightness, 0.55, 1.6, DEFAULT_LIGHTING.brightness),
    x: clampNumber(raw.x, 0, 100, DEFAULT_LIGHTING.x),
    y: clampNumber(raw.y, 0, 100, DEFAULT_LIGHTING.y),
    z: clampNumber(raw.z, 0, 100, DEFAULT_LIGHTING.z),
  };
}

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
let authEpoch = 0;
let uploadBusy = false;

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

function renderAvatars(): void {
  const sorted = [...avatars].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
  emptyEl.hidden = sorted.length > 0;
  avatarList.innerHTML = sorted
    .map((row, index) => {
      const id = escapeHtml(row.id);
      const label = escapeHtml(row.label);
      const subtitle = escapeHtml(row.subtitle);
      const url = escapeHtml(row.url);
      const background = normalizeBackground(row.background);
      const lighting = normalizeLighting(row.lighting);
      const bgFrom = background.mode === 'gradient' ? background.from : '#0b1220';
      const bgTo = background.mode === 'gradient' ? background.to : '#1d4ed8';
      return `
        <article class="admin-avatar ${row.is_default ? 'is-default' : ''}" data-id="${id}">
          <div class="admin-avatar-head">
            <div class="admin-avatar-title">
              <strong>${label}</strong>
              <code>${id}</code>
              ${row.is_default ? '<span class="admin-badge admin-badge-default">Default</span>' : ''}
              ${row.published ? '<span class="admin-badge">Published</span>' : '<span class="admin-badge admin-badge-muted">Draft</span>'}
            </div>
            <div class="admin-avatar-actions">
              <a class="admin-btn admin-btn-small" href="./gaussian-lab.html?avatar=${encodeURIComponent(row.id)}" target="_blank" rel="noopener">Open in lab</a>
              <a class="admin-btn admin-btn-small admin-btn-edit" href="./editor.html?avatar=${encodeURIComponent(row.id)}">Edit</a>
              <button class="admin-btn admin-btn-small" type="button" data-action="default" ${row.is_default ? 'disabled' : ''}>Make default</button>
              <button class="admin-btn admin-btn-small" type="button" data-action="publish">${row.published ? 'Unpublish' : 'Publish'}</button>
              <button class="admin-btn admin-btn-small" type="button" data-action="up" ${index === 0 ? 'disabled' : ''} title="Move up" aria-label="Move ${id} up">↑</button>
              <button class="admin-btn admin-btn-small" type="button" data-action="down" ${index === sorted.length - 1 ? 'disabled' : ''} title="Move down" aria-label="Move ${id} down">↓</button>
              <button class="admin-btn admin-btn-small admin-btn-danger" type="button" data-action="delete">Delete</button>
            </div>
          </div>
          <div class="admin-avatar-edit">
            <label class="admin-field">
              <span>Label</span>
              <input data-edit="label" type="text" value="${label}" />
            </label>
            <label class="admin-field">
              <span>Subtitle</span>
              <input data-edit="subtitle" type="text" value="${subtitle}" />
            </label>
            <button class="admin-btn admin-btn-small" type="button" data-action="save">Save</button>
            <span class="admin-avatar-url" title="${url}">${url}</span>
          </div>
          <div class="admin-appearance">
            <div class="admin-appearance-col">
              <h3>Default background</h3>
              <div class="admin-appearance-grid">
                <label class="admin-field">
                  <span>Mode</span>
                  <select data-edit="bg-mode">
                    <option value="studio" ${background.mode === 'studio' ? 'selected' : ''}>Studio</option>
                    <option value="gradient" ${background.mode === 'gradient' ? 'selected' : ''}>Gradient</option>
                  </select>
                </label>
                <label class="admin-field">
                  <span>From</span>
                  <input type="color" data-edit="bg-from" value="${bgFrom}" />
                </label>
                <label class="admin-field">
                  <span>To</span>
                  <input type="color" data-edit="bg-to" value="${bgTo}" />
                </label>
              </div>
              <div class="admin-swatches">
                ${BACKGROUND_PRESETS.map(
                  (preset) => `<button type="button" class="admin-swatch ${background.mode === 'gradient' && background.from === preset.from && background.to === preset.to ? 'is-active' : ''}" data-swatch="bg" data-bg-from="${preset.from}" data-bg-to="${preset.to}" title="${escapeHtml(preset.label)}" aria-label="${escapeHtml(preset.label)} gradient" style="background: linear-gradient(135deg, ${preset.from}, ${preset.to})"></button>`,
                ).join('')}
              </div>
            </div>
            <div class="admin-appearance-col">
              <h3>Default lighting</h3>
              <div class="admin-appearance-grid">
                <label class="admin-field">
                  <span>Color</span>
                  <input type="color" data-edit="light-color" value="${lighting.color}" />
                </label>
                <div class="admin-swatches admin-light-swatches">
                  ${LIGHTING_SWATCHES.map(
                    (color) => `<button type="button" class="admin-swatch ${lighting.color === color.toLowerCase() ? 'is-active' : ''}" data-swatch="light" data-light-color="${color}" title="${color}" aria-label="Light color ${color}" style="background: ${color}"></button>`,
                  ).join('')}
                </div>
              </div>
              <div class="admin-slider-grid">
                <label class="admin-slider"><span>Brightness</span><input type="range" data-edit="light-brightness" min="0.55" max="1.6" step="0.01" value="${lighting.brightness}" /><output data-out="light-brightness">${Math.round(lighting.brightness * 100)}%</output></label>
                <label class="admin-slider"><span>Intensity</span><input type="range" data-edit="light-intensity" min="0" max="1" step="0.01" value="${lighting.intensity}" /><output data-out="light-intensity">${Math.round(lighting.intensity * 100)}%</output></label>
                <label class="admin-slider"><span>X</span><input type="range" data-edit="light-x" min="0" max="100" step="1" value="${Math.round(lighting.x)}" /><output data-out="light-x">${Math.round(lighting.x)}%</output></label>
                <label class="admin-slider"><span>Y</span><input type="range" data-edit="light-y" min="0" max="100" step="1" value="${Math.round(lighting.y)}" /><output data-out="light-y">${Math.round(lighting.y)}%</output></label>
                <label class="admin-slider"><span>Z</span><input type="range" data-edit="light-z" min="0" max="100" step="1" value="${Math.round(lighting.z)}" /><output data-out="light-z">${Math.round(lighting.z)}%</output></label>
              </div>
            </div>
            <div class="admin-appearance-actions">
              <button class="admin-btn admin-btn-small admin-btn-primary" type="button" data-action="save-appearance">Save background &amp; lighting</button>
              <button class="admin-btn admin-btn-small" type="button" data-action="reset-appearance">Reset to defaults</button>
              <span class="admin-hint-inline">Loaded automatically in the lab for this avatar; URL params still override.</span>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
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
  avatars = (data ?? []).map((raw) => {
    const row = raw as Omit<AvatarRow, 'background' | 'lighting'> & { background?: unknown; lighting?: unknown };
    return { ...row, background: normalizeBackground(row.background), lighting: normalizeLighting(row.lighting) };
  });
  renderAvatars();
}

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
  await loadAvatars();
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
    const url = urlData.publicUrl;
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
      },
      { onConflict: 'id' },
    );
    if (rowError) throw rowError;
    setAppMessage(`Saved ${id}${existing ? ' (replaced)' : ''}.`);
    uploadForm.reset();
    uploadPublished.checked = true;
    await loadAvatars();
  } catch (error) {
    setAppMessage(describeError(error), true);
  } finally {
    setUploadBusy(false);
  }
}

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

async function handleListClick(event: MouseEvent): Promise<void> {
  if (!supabase) return;
  const target = event.target as HTMLElement;
  const article = target.closest<HTMLElement>('.admin-avatar');
  const swatch = target.closest<HTMLButtonElement>('button[data-swatch]');
  if (swatch && article) {
    if (swatch.dataset.swatch === 'bg') {
      const from = swatch.dataset.bgFrom ?? '#0b1220';
      const to = swatch.dataset.bgTo ?? '#1d4ed8';
      const modeInput = article.querySelector<HTMLSelectElement>('select[data-edit="bg-mode"]');
      const fromInput = article.querySelector<HTMLInputElement>('input[data-edit="bg-from"]');
      const toInput = article.querySelector<HTMLInputElement>('input[data-edit="bg-to"]');
      if (modeInput) modeInput.value = 'gradient';
      if (fromInput) fromInput.value = from;
      if (toInput) toInput.value = to;
      article.querySelectorAll<HTMLButtonElement>('button[data-swatch="bg"]').forEach((item) => {
        item.classList.toggle('is-active', item === swatch);
      });
    } else if (swatch.dataset.swatch === 'light') {
      const color = swatch.dataset.lightColor ?? '#fff4e6';
      const colorInput = article.querySelector<HTMLInputElement>('input[data-edit="light-color"]');
      if (colorInput) colorInput.value = color;
      article.querySelectorAll<HTMLButtonElement>('button[data-swatch="light"]').forEach((item) => {
        item.classList.toggle('is-active', item === swatch);
      });
    }
    return;
  }
  const button = target.closest<HTMLButtonElement>('button[data-action]');
  if (!button || button.disabled) return;
  const id = article?.dataset.id;
  const row = id ? avatars.find((item) => item.id === id) : undefined;
  if (!id || !row) return;
  const action = button.dataset.action;
  try {
    if (action === 'default') {
      const { error } = await supabase.rpc('set_default_avatar', { avatar_id: id });
      if (error) throw error;
      setAppMessage(`${id} is now the default avatar.`);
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
      setAppMessage(`${id} ${nextPublished ? 'published' : 'unpublished'}.`);
    } else if (action === 'save') {
      const labelInput = article?.querySelector<HTMLInputElement>('input[data-edit="label"]');
      const subtitleInput = article?.querySelector<HTMLInputElement>('input[data-edit="subtitle"]');
      const label = labelInput?.value.trim() ?? '';
      if (!label) throw new Error('Label cannot be empty.');
      const { error } = await supabase
        .from('avatars')
        .update({ label, subtitle: subtitleInput?.value.trim() ?? '' })
        .eq('id', id);
      if (error) throw error;
      setAppMessage(`Updated ${id}.`);
    } else if (action === 'save-appearance') {
      const mode = article?.querySelector<HTMLSelectElement>('select[data-edit="bg-mode"]')?.value === 'gradient' ? 'gradient' : 'studio';
      const bgFrom = article?.querySelector<HTMLInputElement>('input[data-edit="bg-from"]')?.value ?? '#0b1220';
      const bgTo = article?.querySelector<HTMLInputElement>('input[data-edit="bg-to"]')?.value ?? '#1d4ed8';
      const background: AvatarBackground =
        mode === 'gradient' && HEX_COLOR.test(bgFrom) && HEX_COLOR.test(bgTo)
          ? { mode: 'gradient', from: bgFrom.toLowerCase(), to: bgTo.toLowerCase() }
          : { mode: 'studio' };
      const lightingColor = article?.querySelector<HTMLInputElement>('input[data-edit="light-color"]')?.value ?? DEFAULT_LIGHTING.color;
      const lighting: AvatarLighting = {
        color: HEX_COLOR.test(lightingColor) ? lightingColor.toLowerCase() : DEFAULT_LIGHTING.color,
        intensity: clampNumber(article?.querySelector<HTMLInputElement>('input[data-edit="light-intensity"]')?.value, 0, 1, DEFAULT_LIGHTING.intensity),
        brightness: clampNumber(article?.querySelector<HTMLInputElement>('input[data-edit="light-brightness"]')?.value, 0.55, 1.6, DEFAULT_LIGHTING.brightness),
        x: clampNumber(article?.querySelector<HTMLInputElement>('input[data-edit="light-x"]')?.value, 0, 100, DEFAULT_LIGHTING.x),
        y: clampNumber(article?.querySelector<HTMLInputElement>('input[data-edit="light-y"]')?.value, 0, 100, DEFAULT_LIGHTING.y),
        z: clampNumber(article?.querySelector<HTMLInputElement>('input[data-edit="light-z"]')?.value, 0, 100, DEFAULT_LIGHTING.z),
      };
      const { error } = await supabase.from('avatars').update({ background, lighting }).eq('id', id);
      if (error) throw error;
      setAppMessage(`Saved background & lighting for ${id}.`);
    } else if (action === 'reset-appearance') {
      const { error } = await supabase
        .from('avatars')
        .update({ background: DEFAULT_BACKGROUND, lighting: DEFAULT_LIGHTING })
        .eq('id', id);
      if (error) throw error;
      setAppMessage(`Reset background & lighting for ${id} to defaults.`);
    } else if (action === 'up' || action === 'down') {
      await moveAvatar(id, action === 'up' ? -1 : 1);
      return;
    } else if (action === 'delete') {
      if (!window.confirm(`Delete avatar "${id}" and its ZIP from Supabase Storage?`)) return;
      const { error: storageError } = await supabase.storage
        .from('avatars')
        .remove([row.storage_path || `${id}.zip`]);
      if (storageError) throw storageError;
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
  } catch (error) {
    setAppMessage(describeError(error), true);
  }
}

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
  refreshBtn.addEventListener('click', () => {
    setAppMessage('Refreshing…');
    void loadAvatars().then(() => setAppMessage(''));
  });
  avatarList.addEventListener('click', (event) => {
    void handleListClick(event);
  });
  avatarList.addEventListener('input', (event) => {
    const target = event.target as HTMLElement;
    const input = target.closest<HTMLInputElement>('input[data-edit]');
    if (!input) return;
    const field = input.dataset.edit ?? '';
    const article = input.closest<HTMLElement>('.admin-avatar');
    if (!article || !field.startsWith('light-')) return;
    const output = article.querySelector<HTMLOutputElement>(`[data-out="${field}"]`);
    if (!output) return;
    const value = Number(input.value);
    if (!Number.isFinite(value)) return;
    output.textContent = field === 'light-brightness' || field === 'light-intensity'
      ? `${Math.round(value * 100)}%`
      : `${Math.round(value)}%`;
  });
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
