import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

const BASE = '/avatar-studio/';
process.env.PAGES_BASE = BASE;
// Exercise the Supabase manifest path with a mocked RPC response.
process.env.VITE_SUPABASE_URL = 'https://test.supabase.co';
process.env.VITE_SUPABASE_ANON_KEY = 'test-publishable-key';
const distPages = resolve(root, 'dist-pages');
const artifactsDir = resolve(root, 'test-artifacts');
mkdirSync(artifactsDir, { recursive: true });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function findChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), '.cache', 'ms-playwright'),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(homedir(), 'AppData', 'Local', 'ms-playwright'),
  ].filter(Boolean);
  const relativeBinaries = [
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
  ];
  const candidates = [];
  for (const cacheRoot of cacheRoots) {
    if (!existsSync(cacheRoot)) continue;
    for (const entry of readdirSync(cacheRoot)) {
      const match = /^chromium-(\d+)$/.exec(entry);
      if (!match) continue;
      for (const binary of relativeBinaries) {
        const candidate = join(cacheRoot, entry, binary);
        if (existsSync(candidate)) candidates.push({ path: candidate, version: Number(match[1]) });
      }
    }
  }
  candidates.sort((a, b) => b.version - a.version);
  return candidates[0]?.path;
}

function makeFakeCameraVideo() {
  const y4mPath = join(tmpdir(), 'avatar-lab-pages-camera.y4m');
  try {
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-i', resolve(root, 'tests/fixtures/face-clip-smile.mp4'),
        '-pix_fmt', 'yuv420p',
        '-f', 'yuv4mpegpipe',
        y4mPath,
      ],
      { stdio: 'ignore' },
    );
    return y4mPath;
  } catch {
    return null;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.task': 'application/octet-stream',
  '.obj': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '': 'application/octet-stream',
};

function startPagesServer() {
  return new Promise((resolveServer) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === BASE.slice(0, -1)) {
        res.writeHead(301, { Location: BASE });
        res.end();
        return;
      }
      if (!url.pathname.startsWith(BASE)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('outside Pages base path');
        return;
      }
      let relative = decodeURIComponent(url.pathname.slice(BASE.length));
      if (!relative || relative.endsWith('/')) relative += 'index.html';
      const file = resolve(distPages, relative);
      if (!file.startsWith(distPages + sep) || !existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const data = readFileSync(file);
      res.writeHead(200, {
        'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      resolveServer({ server, port });
    });
  });
}

let browser;
let server;
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
const badResponses = [];

try {
  await build({ root, logLevel: 'warn' });
  execFileSync(process.execPath, ['scripts/stage-pages.mjs'], { cwd: root, stdio: 'inherit' });

  // Staging invariants.
  const stagedFiles = readdirSync(join(distPages, 'avatars')).sort();
  assert(
    stagedFiles.join(',') === 'elf-me-01-refined.zip,manifest.json',
    `Unexpected staged avatar files: ${stagedFiles.join(', ')}`,
  );
  assert(!existsSync(join(distPages, 'ffmpeg')), 'ffmpeg assets must not be staged.');
  for (const file of ['index.html', 'gaussian-lab.html', 'admin.html', 'editor.html', 'notices.html', 'LICENSE', 'THIRD_PARTY_NOTICES.md', '.nojekyll']) {
    assert(existsSync(join(distPages, file)), `Missing staged file: ${file}`);
  }
  const builtHtml = readFileSync(join(distPages, 'index.html'), 'utf8');
  assert(builtHtml.includes(`${BASE}assets/`), `Built HTML does not use the Pages base path ${BASE}.`);

  const started = await startPagesServer();
  server = started.server;
  const origin = `http://127.0.0.1:${started.port}`;

  const fakeCamera = makeFakeCameraVideo();
  if (!fakeCamera) console.warn('[pages-smoke] ffmpeg not found; camera feed assertions will be skipped.');

  const executablePath = findChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    args: [
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      ...(fakeCamera ? [`--use-file-for-fake-video-capture=${fakeCamera}`] : []),
    ],
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['camera'],
  });
  let supabaseManifestRequests = 0;
  await context.route('https://test.supabase.co/rest/v1/rpc/get_avatar_manifest', async (route) => {
    supabaseManifestRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        default: 'elf-me-01-refined',
        avatars: [
          {
            id: 'elf-me-01-refined',
            label: 'Elf me 01',
            subtitle: 'LAM-20K · remote manifest · 20,018 Gaussians · 4.1 MB ZIP',
            url: `${origin}${BASE}avatars/elf-me-01-refined.zip`,
            background: { mode: 'gradient', from: '#052e2b', to: '#0ea5e9' },
            lighting: { color: '#ffb36b', intensity: 0.6, brightness: 1.1, x: 70, y: 30, z: 75 },
          },
        ],
      }),
    });
  });
  const page = await context.newPage();
  const requests = [];
  page.on('request', (request) => {
    if (request.url().startsWith(origin)) requests.push(new URL(request.url()).pathname);
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
    consoleErrors.push(text);
  });
  page.on('requestfailed', (request) => failedRequests.push(`${request.url()} — ${request.failure()?.errorText ?? 'failed'}`));
  page.on('response', (response) => {
    if (response.status() >= 400) badResponses.push(`${response.status()} ${response.url()}`);
  });

  // Root of the Pages base path must serve the lab.
  await page.goto(`${origin}${BASE}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  await page.waitForFunction(
    () => {
      const bg = window.__gaussianLab?.getBackground?.();
      return bg && bg.mode === 'gradient' && bg.hasSceneBackground && bg.textureReady;
    },
    null,
    { timeout: 10000 },
  );
  const info = await page.evaluate(() => {
    const lab = window.__gaussianLab;
    const watermark = document.getElementById('lab-watermark');
    const disclosure = document.querySelector('.lab-disclosure');
    return {
      avatar: lab?.avatar,
      manifestSource: lab?.manifestSource,
      avatars: lab?.avatars,
      splats: lab?.renderer?.viewer?.gaussianSplatCount,
      background: lab?.getBackground(),
      lighting: lab?.getLighting(),
      watermark: watermark?.textContent?.trim() ?? '',
      watermarkVisible: Boolean(watermark && !watermark.hidden && watermark.getBoundingClientRect().width > 0),
      disclosureVisible: Boolean(disclosure && disclosure.getBoundingClientRect().width > 0),
      subtitle: document.getElementById('lab-subtitle')?.textContent ?? '',
    };
  });
  assert(info.avatar === 'elf-me-01-refined' && info.splats === 20018, `Pages avatar failed to load: ${JSON.stringify(info)}`);
  assert(info.manifestSource === 'supabase', `Pages lab should load the Supabase manifest, got ${info.manifestSource}`);
  assert(supabaseManifestRequests >= 1, 'Supabase manifest RPC was not requested.');
  assert(info.subtitle.includes('LAM-20K') && info.subtitle.includes('remote manifest'), `Unexpected subtitle: ${info.subtitle}`);
  assert(Array.isArray(info.avatars) && info.avatars.length === 1, `Unexpected manifest avatars: ${JSON.stringify(info.avatars)}`);
  assert(
    info.background.mode === 'gradient' &&
      info.background.from === '#052e2b' &&
      info.background.to === '#0ea5e9' &&
      info.background.hasSceneBackground &&
      info.background.textureReady,
    `Avatar background preset was not applied: ${JSON.stringify(info.background)}`,
  );
  assert(
    info.lighting.color.toLowerCase() === '#ffb36b' &&
      Math.abs(info.lighting.intensity - 0.6) < 0.01 &&
      Math.abs(info.lighting.brightness - 1.1) < 0.01 &&
      Math.round(info.lighting.x) === 70 &&
      Math.round(info.lighting.y) === 30 &&
      Math.round(info.lighting.z) === 75 &&
      info.lighting.shaderLighting === true,
    `Avatar lighting preset was not applied: ${JSON.stringify(info.lighting)}`,
  );
  assert(info.watermark === 'AI Generated' && info.watermarkVisible, 'AI Generated badge missing on Pages build.');
  assert(info.disclosureVisible, 'Non-commercial disclosure missing on Pages build.');
  await page.screenshot({ path: join(artifactsDir, 'lab-pages.png') });

  const notices = await page.request.get(`${origin}${BASE}notices.html`);
  assert(notices.ok(), `notices.html HTTP ${notices.status()}`);
  const noticesHtml = await notices.text();
  assert(noticesHtml.includes('CC BY-NC 4.0'), 'Notices page missing LAM licence notice.');
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const response = await page.request.get(`${origin}${BASE}${file}`);
    assert(response.ok(), `${file} HTTP ${response.status()}`);
  }

  // MediaPipe must load from the subpath too.
  if (fakeCamera) {
    await page.click('#lab-camera-btn');
    await page.waitForFunction(
      () => /Camera following your face/.test(document.querySelector('#lab-status')?.textContent ?? ''),
      null,
      { timeout: 45000 },
    );
    const pagesTracking = await page.evaluate(() => ({
      tracking: window.__gaussianLab.isTracking(),
      state: window.__gaussianLab.getTrackingState(),
    }));
    assert(pagesTracking.tracking && pagesTracking.state.tracking, 'Camera tracking did not start on Pages build.');
    assert(pagesTracking.state.recenterEnabled, 'Recenter should be enabled while tracking on Pages build.');
    await page.click('#lab-camera-btn');
    await page.waitForFunction(
      () => document.querySelector('#lab-preview')?.hasAttribute('hidden') === true,
      null,
      { timeout: 5000 },
    );
  }

  // Admin page must load under the Pages base path (login form when Supabase
  // env vars are present, setup message otherwise) and must not expose the app
  // shell before authentication.
  const adminPage = await context.newPage();
  adminPage.on('pageerror', (error) => pageErrors.push(`[admin] ${error.message}`));
  adminPage.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
    consoleErrors.push(`[admin] ${text}`);
  });
  adminPage.on('requestfailed', (request) => failedRequests.push(`[admin] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`));
  adminPage.on('response', (response) => {
    if (response.status() >= 400) badResponses.push(`[admin] ${response.status()} ${response.url()}`);
  });
  await adminPage.goto(`${origin}${BASE}admin.html`, { waitUntil: 'domcontentloaded' });
  await adminPage.waitForFunction(
    () => {
      const login = document.getElementById('admin-login');
      const missing = document.getElementById('admin-config-missing');
      return Boolean((login && !login.hidden) || (missing && !missing.hidden));
    },
    null,
    { timeout: 15000 },
  );
  const adminInfo = await adminPage.evaluate(() => ({
    title: document.title,
    loginVisible: !document.getElementById('admin-login')?.hidden,
    configMissingVisible: !document.getElementById('admin-config-missing')?.hidden,
    appHidden: document.getElementById('admin-app')?.hidden === true,
    hasEmailInput: Boolean(document.getElementById('admin-email')),
  }));
  assert(adminInfo.title.includes('Admin'), `Unexpected admin title: ${adminInfo.title}`);
  assert(adminInfo.appHidden, 'Admin app shell should be hidden before authentication.');
  assert(adminInfo.hasEmailInput, 'Admin magic-link email input is missing.');
  assert(adminInfo.loginVisible, `Admin page should show magic-link login with test Supabase config: ${JSON.stringify(adminInfo)}`);
  await adminPage.screenshot({ path: join(artifactsDir, 'lab-admin.png') });
  await adminPage.close();

  // Mocked authenticated admin: verify card UI, thumbnail, inline name editing,
  // favorite toggle and default selection.
  const adminContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  let adminRows = [
    {
      id: 'elf-me-01-refined',
      label: 'Elf me 01',
      subtitle: 'LAM-20K · elf-me-01 refined · 20,018 Gaussians · 4.1 MB ZIP',
      url: `${origin}${BASE}avatars/elf-me-01-refined.zip`,
      storage_path: null,
      is_default: false,
      published: true,
      sort_order: 0,
      is_favorite: false,
      thumbnail_url: `${origin}${BASE}favicon.svg`,
      background: { mode: 'studio' },
      lighting: { color: '#fff4e6', intensity: 0.28, brightness: 1.0, x: 32, y: 22, z: 68 },
    },
  ];
  const adminPatches = [];
  const defaultCalls = [];
  await adminContext.route('https://test.supabase.co/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path.endsWith('/rest/v1/rpc/is_admin')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: 'true' });
      return;
    }
    if (path.endsWith('/rest/v1/rpc/set_default_avatar')) {
      const body = JSON.parse(request.postData() || '{}');
      defaultCalls.push(body);
      adminRows = adminRows.map((row) => ({ ...row, is_default: row.id === body.avatar_id }));
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    if (path.endsWith('/rest/v1/avatars') && request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(adminRows) });
      return;
    }
    if (path.endsWith('/rest/v1/avatars') && request.method() === 'PATCH') {
      const body = JSON.parse(request.postData() || '{}');
      const id = (url.searchParams.get('id') || '').replace(/^eq\./, '');
      adminPatches.push({ id, body });
      adminRows = adminRows.map((row) => (row.id === id ? { ...row, ...body } : row));
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await adminContext.addInitScript(() => {
    const session = {
      access_token: 'mock-access-token',
      token_type: 'bearer',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: 'mock-refresh-token',
      user: {
        id: 'bbba994e-1d21-4109-98a3-475c49219f25',
        aud: 'authenticated',
        role: 'authenticated',
        email: 'norbert.tiborcz@gmail.com',
        app_metadata: {},
        user_metadata: {},
        created_at: '2026-12-23T01:00:51.456Z',
      },
    };
    localStorage.setItem('sb-test-auth-token', JSON.stringify(session));
  });
  const adminAppPage = await adminContext.newPage();
  adminAppPage.on('pageerror', (error) => pageErrors.push(`[admin-app] ${error.message}`));
  adminAppPage.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`[admin-app] ${message.text()}`);
  });
  await adminAppPage.goto(`${origin}${BASE}admin.html`, { waitUntil: 'domcontentloaded' });
  await adminAppPage.waitForFunction(
    () => document.getElementById('admin-app')?.hidden === false,
    null,
    { timeout: 15000 },
  );
  const editLinks = await adminAppPage.locator('a[href^="./editor.html?avatar="]').count();
  assert(editLinks >= 1, 'Admin dashboard should link each avatar to the sculpt editor.');
  const cardInfo = await adminAppPage.evaluate(() => ({
    cards: document.querySelectorAll('.admin-avatar-card').length,
    thumbSrc: document.querySelector('.admin-card-thumb img')?.getAttribute('src') ?? '',
    favoriteButtons: document.querySelectorAll('button[data-action="favorite"]').length,
    defaultButtons: document.querySelectorAll('button[data-action="default"]').length,
    nameValue: document.querySelector('.admin-name-input')?.value ?? '',
  }));
  assert(cardInfo.cards === 1 && cardInfo.favoriteButtons === 1 && cardInfo.defaultButtons === 1, `Admin card controls missing: ${JSON.stringify(cardInfo)}`);
  assert(cardInfo.thumbSrc.includes('favicon.svg') && cardInfo.nameValue === 'Elf me 01', `Admin card thumbnail/name mismatch: ${JSON.stringify(cardInfo)}`);

  await adminAppPage.click('button[data-action="favorite"]');
  await adminAppPage.waitForFunction(() => document.querySelector('.admin-avatar-card')?.classList.contains('is-favorite'), null, { timeout: 5000 });
  assert(adminPatches.some((patch) => patch.body.is_favorite === true), `Favorite PATCH missing: ${JSON.stringify(adminPatches)}`);

  await adminAppPage.click('button[data-action="default"]');
  await adminAppPage.waitForFunction(() => document.querySelector('.admin-avatar-card')?.classList.contains('is-default'), null, { timeout: 5000 });
  assert(defaultCalls.length === 1 && defaultCalls[0].avatar_id === 'elf-me-01-refined', `Default RPC missing: ${JSON.stringify(defaultCalls)}`);

  const nameInput = adminAppPage.locator('.admin-name-input');
  await nameInput.fill('Elf Renamed');
  await nameInput.press('Enter');
  await adminAppPage.waitForFunction(
    () => /Updated label/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  assert(adminPatches.some((patch) => patch.body.label === 'Elf Renamed'), `Inline name PATCH missing: ${JSON.stringify(adminPatches)}`);
  await adminAppPage.screenshot({ path: join(artifactsDir, 'lab-admin-cards.png'), fullPage: true });
  await adminContext.close();

  const wrongBase = requests.filter((path) => !path.startsWith(BASE));
  assert(wrongBase.length === 0, `Requests escaped the Pages base path: ${wrongBase.join(', ')}`);
  assert(requests.some((path) => path === `${BASE}mediapipe/wasm/vision_wasm_internal.wasm`), 'MediaPipe WASM was not requested from the subpath.');
  assert(requests.some((path) => path === `${BASE}models/face_landmarker.task`), 'Face landmarker model was not requested from the subpath.');
  assert(requests.some((path) => path === `${BASE}avatars/elf-me-01-refined.zip`), `Default avatar ZIP was not requested from the subpath. Requests: ${requests.join(', ')}`);

  assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(' | ')}`);
  assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`);
  assert(failedRequests.length === 0, `Failed requests: ${failedRequests.join(' | ')}`);
  assert(badResponses.length === 0, `HTTP errors: ${badResponses.join(' | ')}`);

  console.log('[pages-smoke] PASS — staged Pages site works under /avatar-studio/: lab root, manifest, avatar, notices, admin cards/editor route, MediaPipe subpath, face-follow tracking, watermark/disclosure.');
} catch (error) {
  console.error('[pages-smoke] FAIL —', error instanceof Error ? error.message : error);
  if (pageErrors.length) console.error('[pages-smoke] page errors:', pageErrors);
  if (consoleErrors.length) console.error('[pages-smoke] console errors:', consoleErrors);
  if (failedRequests.length) console.error('[pages-smoke] failed requests:', failedRequests);
  if (badResponses.length) console.error('[pages-smoke] HTTP errors:', badResponses);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await new Promise((resolveClose) => (server ? server.close(resolveClose) : resolveClose()));
}
