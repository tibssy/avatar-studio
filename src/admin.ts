import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import JSZip from 'jszip';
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
}

const MAX_ZIP_BYTES = 25 * 1024 * 1024;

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
  avatars = (data ?? []) as AvatarRow[];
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
  const button = target.closest<HTMLButtonElement>('button[data-action]');
  if (!button || button.disabled) return;
  const article = button.closest<HTMLElement>('.admin-avatar');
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
