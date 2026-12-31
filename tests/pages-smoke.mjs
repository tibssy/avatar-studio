import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { startLocalSttModelServer } from './stt-model-server.mjs';
import { installFakeLabWorkers } from './fake-workers.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
await import('../scripts/copy-llm-assets.mjs');

const BASE = '/avatar-studio/';
process.env.PAGES_BASE = BASE;
// Exercise the Supabase manifest path with a mocked RPC response.
process.env.VITE_SUPABASE_URL = 'https://test.supabase.co';
process.env.VITE_SUPABASE_ANON_KEY = 'test-publishable-key';
delete process.env.VITE_TINYASR_MODEL_BASE;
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
let sttModelServer;
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
const badResponses = [];

try {
  sttModelServer = await startLocalSttModelServer(root);
  if (sttModelServer) process.env.VITE_TINYASR_MODEL_BASE = sttModelServer.url;

  await build({ root, logLevel: 'warn' });
  execFileSync(process.execPath, ['scripts/stage-pages.mjs'], { cwd: root, stdio: 'inherit' });

  // Staging invariants.
  const stagedFiles = readdirSync(join(distPages, 'avatars')).sort();
  assert(
    stagedFiles.join(',') === 'elf-me-01-refined.zip,manifest.json',
    `Unexpected staged avatar files: ${stagedFiles.join(', ')}`,
  );
  assert(!existsSync(join(distPages, 'ffmpeg')), 'ffmpeg assets must not be staged.');
  for (const file of ['index.html', 'gaussian-lab.html', 'admin.html', 'editor.html', 'avatar-editor.html', 'notices.html', 'LICENSE', 'THIRD_PARTY_NOTICES.md', '.nojekyll', 'tinyasr/tinyasr.wasm', 'tinyasr/tinyasr-relaxed.wasm', 'tinyasr/LICENSE', 'tinyasr/SOURCE.md', 'llm/ort-wasm-simd-threaded.asyncify.wasm', 'llm/ort-wasm-simd-threaded.asyncify.mjs', 'llm/wllama.wasm']) {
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
      `--use-file-for-fake-audio-capture=${resolve(root, 'tests/fixtures/stt-speech.wav')}`,
      ...(fakeCamera ? [`--use-file-for-fake-video-capture=${fakeCamera}`] : []),
    ],
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['camera', 'microphone'],
    locale: 'en-US',
  });
  let supabaseManifestRequests = 0;
  const publicEngagement = {
    likedIds: new Set(),
    likes: 7,
    visitors: 42,
    views: 61,
    likeCalls: [],
    stateCalls: [],
    viewCalls: [],
  };
  await context.route('https://test.supabase.co/rest/v1/rpc/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = JSON.parse(request.postData() || '{}');
    if (path.endsWith('/get_avatar_manifest')) {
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
              transform: {
                position: { x: 0.12, y: -0.04, z: 0 },
                scale: 0.9,
                orientation: { yaw: 12, pitch: 0, roll: 0 },
                talkText: 'Remote hello from the avatar.',
                llmSystemPrompt: 'You are a helpful starlit guide.',
                voiceFx: 'glados',
              },
              tts: { engine: 'pocket-cpu', voice: 'marius' },
              likes: publicEngagement.likes,
              visitors: publicEngagement.visitors,
              views: publicEngagement.views,
            },
          ],
          pocketVoices: [
            {
              id: 'remote-clone',
              label: 'Remote clone',
              url: `${origin}${BASE}avatars/elf-me-01-refined.zip`,
            },
          ],
        }),
      });
      return;
    }
    if (path.endsWith('/get_avatar_likes')) {
      publicEngagement.stateCalls.push(body);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(Array.from(publicEngagement.likedIds)),
      });
      return;
    }
    if (path.endsWith('/record_avatar_view')) {
      publicEngagement.viewCalls.push(body);
      publicEngagement.views += 1;
      if (publicEngagement.visitors === 42) publicEngagement.visitors += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          visitor_count: publicEngagement.visitors,
          view_count: publicEngagement.views,
        }),
      });
      return;
    }
    if (path.endsWith('/toggle_avatar_like')) {
      publicEngagement.likeCalls.push(body);
      const id = String(body.p_avatar_id ?? '');
      const liked = !publicEngagement.likedIds.has(id);
      if (liked) publicEngagement.likedIds.add(id);
      else publicEngagement.likedIds.delete(id);
      publicEngagement.likes += liked ? 1 : -1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ liked, likes: publicEngagement.likes }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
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
  await page.goto(`${origin}${BASE}?bargeIn=0`, { waitUntil: 'domcontentloaded' });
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
      transform: lab?.getAvatarTransform?.(),
      watermark: watermark?.textContent?.trim() ?? '',
      watermarkVisible: Boolean(watermark && !watermark.hidden && watermark.getBoundingClientRect().width > 0),
      disclosureVisible: Boolean(disclosure && disclosure.getBoundingClientRect().width > 0),
      subtitle: document.getElementById('lab-subtitle')?.textContent ?? '',
      tts: lab?.getTtsState?.(),
      pocketVoices: lab?.pocketVoices,
    };
  });
  assert(
    info.avatar === 'elf-me-01-refined' && info.splats === 20018 && info.tts?.voiceFx === 'glados',
    `Pages avatar failed to load or voiceFx missing: ${JSON.stringify(info)}`,
  );
  assert(info.manifestSource === 'supabase', `Pages lab should load the Supabase manifest, got ${info.manifestSource}`);
  assert(supabaseManifestRequests >= 1, 'Supabase manifest RPC was not requested.');
  await page.waitForFunction(
    () => {
      const engagement = window.__gaussianLab?.getAvatarEngagement?.();
      return engagement?.visible === true && engagement.likes === 7;
    },
    null,
    { timeout: 5000 },
  );
  const engagementInitial = await page.evaluate(() => ({
    engagement: window.__gaussianLab.getAvatarEngagement(),
    text: document.getElementById('lab-like-count')?.textContent ?? '',
    hidden: document.getElementById('lab-like-btn')?.hidden ?? true,
    pressed: document.getElementById('lab-like-btn')?.getAttribute('aria-pressed') ?? '',
    visitorId: localStorage.getItem('avatar-studio.visitor-id'),
    avatar: window.__gaussianLab.avatars.find((item) => item.id === 'elf-me-01-refined'),
  }));
  assert(
    engagementInitial.engagement.likes === 7 && engagementInitial.engagement.liked === false &&
      engagementInitial.engagement.visible === true && engagementInitial.text === '7' &&
      engagementInitial.hidden === false && engagementInitial.pressed === 'false' &&
      /^[0-9a-f-]{36}$/i.test(engagementInitial.visitorId ?? '') &&
      engagementInitial.avatar?.likes === 7 && engagementInitial.avatar?.visitors === 43 &&
      engagementInitial.avatar?.views === 62,
    `Public avatar engagement initial state mismatch: ${JSON.stringify(engagementInitial)}`,
  );
  await page.click('#lab-like-btn');
  await page.waitForFunction(
    () =>
      window.__gaussianLab?.getAvatarEngagement?.().likes === 8 &&
      window.__gaussianLab?.getAvatarEngagement?.().liked === true &&
      document.getElementById('lab-like-count')?.textContent === '8' &&
      document.getElementById('lab-like-btn')?.getAttribute('aria-pressed') === 'true',
    null,
    { timeout: 5000 },
  );
  assert(
    publicEngagement.likeCalls.length === 1 &&
      publicEngagement.likeCalls[0].p_avatar_id === 'elf-me-01-refined' &&
      publicEngagement.likeCalls[0].p_voter_id === engagementInitial.visitorId &&
      publicEngagement.stateCalls.length === 1 &&
      publicEngagement.stateCalls[0].p_voter_id === engagementInitial.visitorId &&
      publicEngagement.viewCalls.length === 1 &&
      publicEngagement.viewCalls[0].p_avatar_id === 'elf-me-01-refined' &&
      publicEngagement.viewCalls[0].p_visitor_id === engagementInitial.visitorId &&
      publicEngagement.viewCalls[0].p_share_token === null,
    `Public avatar engagement RPC payload mismatch: ${JSON.stringify(publicEngagement)}`,
  );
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
  assert(
    info.tts?.text === 'Remote hello from the avatar.',
    `Avatar Talk text preset was not loaded: ${JSON.stringify(info.tts)}`,
  );
  assert(
    info.transform?.position?.x === 0.12 &&
      info.transform?.position?.y === -0.04 &&
      info.transform?.position?.z === 0 &&
      info.transform?.scale === 0.9 &&
      info.transform?.orientation?.yaw === 12 &&
      info.transform?.orientation?.pitch === 0 &&
      info.transform?.orientation?.roll === 0,
    `Avatar transform preset was not applied: ${JSON.stringify(info.transform)}`,
  );
  assert(info.watermark === 'AI Generated' && info.watermarkVisible, 'AI Generated badge missing on Pages build.');
  assert(info.disclosureVisible, 'Non-commercial disclosure missing on Pages build.');
  assert(
    info.tts?.configuredEngine === 'pocket-cpu' && info.tts?.voice === 'marius' && info.tts?.ttsSource === 'avatar',
    `Per-avatar TTS config from manifest was not applied: ${JSON.stringify(info.tts)}`,
  );
  assert(
    Array.isArray(info.pocketVoices) && info.pocketVoices.length === 1 && info.pocketVoices[0].id === 'remote-clone' &&
      info.pocketVoices[0].url.startsWith(origin),
    `PocketTTS cloned voices from manifest were not normalized: ${JSON.stringify(info.pocketVoices)}`,
  );
  assert((await page.title()).includes('Gaussian Avatar Live'), `Unexpected public app title: ${await page.title()}`);
  const pagesLiveRow = await page.evaluate(() => ({
    liveText: document.getElementById('lab-live-btn')?.getAttribute('aria-label') ?? '',
    statusInFooter: Boolean(document.getElementById('lab-status')?.closest('.lab-footer')),
    progressInBrand: Boolean(document.getElementById('lab-progress')?.closest('.lab-brand')),
    trackInRow: Boolean(document.getElementById('lab-track-face-btn')?.closest('.lab-dock-live')),
    avatarInRow: Boolean(document.getElementById('lab-avatar-select')?.closest('.lab-dock-live')),
    unloadInRow: Boolean(document.getElementById('lab-llm-unload-btn')?.closest('.lab-dock-live')),
    hasSplatsPill: document.getElementById('lab-splats') !== null,
    hasIdleButton: document.getElementById('lab-idle-btn') !== null,
    resetInMain: Boolean(document.getElementById('lab-reset-btn')?.closest('.lab-dock-main')),
    liveInRow: Boolean(document.getElementById('lab-live-btn')?.closest('.lab-dock-live')),
    modelInRow: Boolean(document.getElementById('lab-llm-model')?.closest('.lab-dock-live')),
    downloadInRow: Boolean(document.getElementById('lab-llm-download')?.closest('.lab-dock-live')),
    downloadText: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    options: Array.from(document.querySelectorAll('#lab-llm-model option')).map((option) => option.value),
    logInsideStt: Boolean(document.getElementById('lab-llm-log')?.closest('#lab-stt')),
    hasOldChat: document.getElementById('lab-llm-btn') !== null || document.getElementById('lab-llm') !== null,
  }));
  assert(
    pagesLiveRow.liveText === 'Live' && pagesLiveRow.statusInFooter && pagesLiveRow.progressInBrand &&
      pagesLiveRow.trackInRow && pagesLiveRow.avatarInRow && pagesLiveRow.unloadInRow &&
      !pagesLiveRow.hasSplatsPill && !pagesLiveRow.hasIdleButton &&
      pagesLiveRow.resetInMain && pagesLiveRow.liveInRow &&
      pagesLiveRow.modelInRow && pagesLiveRow.downloadInRow && pagesLiveRow.downloadText === 'Idle' &&
      pagesLiveRow.options.join(',') === 'lfm3-1.7b,lfm2.5-1.2b,lfm2.5-350m,gemini-3.5-flash-lite' &&
      pagesLiveRow.logInsideStt && !pagesLiveRow.hasOldChat,
    `Pages Live LLM row / left chat log mismatch: ${JSON.stringify(pagesLiveRow)}`,
  );
  const sceneControlIds = await page.evaluate(() =>
    ['lab-bg-btn', 'lab-bg-panel', 'lab-bg-file', 'lab-light-btn', 'lab-light-panel'].filter(
      (id) => document.getElementById(id) !== null,
    ),
  );
  assert(
    sceneControlIds.length === 0,
    `Public main page should not expose scene editor controls: ${sceneControlIds.join(', ')}`,
  );
  await page.screenshot({ path: join(artifactsDir, 'lab-pages.png') });

  const notices = await page.request.get(`${origin}${BASE}notices.html`);
  assert(notices.ok(), `notices.html HTTP ${notices.status()}`);
  const noticesHtml = await notices.text();
  assert(noticesHtml.includes('CC BY-NC 4.0'), 'Notices page missing LAM licence notice.');
  assert(
    noticesHtml.includes('TinyASR') && noticesHtml.includes('GPL-3.0-or-later') && noticesHtml.includes('Silero VAD'),
    'Notices page missing TinyASR/Silero VAD licence information.',
  );
  assert(noticesHtml.includes('tinyasr/SOURCE.md'), 'Notices page missing TinyASR corresponding-source link.');
  assert(
    noticesHtml.includes('LFM Open License v1.0') && noticesHtml.includes('LFM3-1.7B-ONNX') && noticesHtml.includes('@huggingface/transformers'),
    'Notices page missing local LLM / Liquid AI license information.',
  );
  const licenseHtml = await page.request.get(`${origin}${BASE}LICENSE`);
  assert(licenseHtml.ok(), `LICENSE HTTP ${licenseHtml.status()}`);
  const licenseText = await licenseHtml.text();
  assert(
    licenseText.includes('GNU GENERAL PUBLIC LICENSE') && licenseText.includes('Version 3, 29 June 2007'),
    'Project LICENSE is not GPL-3.0.',
  );
  const tinyAsrSource = await page.request.get(`${origin}${BASE}tinyasr/SOURCE.md`);
  assert(tinyAsrSource.ok(), `tinyasr/SOURCE.md HTTP ${tinyAsrSource.status()}`);
  const sourceText = await tinyAsrSource.text();
  assert(
    sourceText.includes('39021c5372df3d311c9968583c60331e03ab097b') &&
      sourceText.includes('GPL-3.0-or-later') &&
      sourceText.includes('en-ru-uk.tzf.gz') &&
      sourceText.includes('hu-fi-et.tzf.gz') &&
      sourceText.includes('tinylid.bin.gz') &&
      sourceText.includes('silero_vad.onnx.gz'),
    'TinyASR source documentation is missing required source/build/model details.',
  );
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const response = await page.request.get(`${origin}${BASE}${file}`);
    assert(response.ok(), `${file} HTTP ${response.status()}`);
  }

  // Live on-device speech detection must load the WASM from the Pages
  // subpath and the model + Silero VAD from the configured model base.
  assert(
    (await page.locator('#lab-live-btn').getAttribute('aria-label')) === 'Live' &&
      Boolean(await page.locator('#lab-live-btn svg').count()),
    'Pages Live icon button label mismatch.',
  );
  if (sttModelServer) {
    await page.evaluate(installFakeLabWorkers, { pocketTts: true, readyDelay: 300 });
    await page.click('#lab-live-btn');
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(state?.ready && state?.active && !state.loading);
      },
      null,
      { timeout: 60000 },
    );
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return (
          state?.language === 'en' &&
          (state?.languageP ?? 0) > 0 &&
          /starlight|magic/i.test(document.getElementById('lab-stt-text')?.textContent ?? '')
        );
      },
      null,
      { timeout: 30000 },
    );
    await page.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        const llm = lab?.getLlmState?.();
        return (
          live?.phase === 'listening' &&
          stt?.paused === false &&
          /starlight|magic/i.test(live?.lastUtterance ?? '') &&
          llm?.messages?.some(
            (message) => message.role === 'assistant' && /The \*\*starlight\*\* is ready\./.test(message.content),
          ) &&
          window.__fakeLabWorkers?.ttsSegments?.length >= 2
        );
      },
      null,
      { timeout: 60000 },
    );
    const pagesStt = await page.evaluate(() => ({
      state: window.__gaussianLab.getSttState(),
      live: window.__gaussianLab.getLiveState(),
      tts: window.__gaussianLab.getTtsState(),
      llm: window.__gaussianLab.getLlmState(),
      fake: window.__fakeLabWorkers,
      panelHidden: document.getElementById('lab-stt')?.hidden,
      status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
      lang: document.getElementById('lab-stt-lang')?.textContent?.trim() ?? '',
      text: document.getElementById('lab-stt-text')?.textContent?.trim() ?? '',
      bubbles: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => (el.querySelector('.lab-llm-body') ?? el).textContent ?? ''),
      authors: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-author')).map((el) => el.textContent ?? ''),
    }));
    const pagesSystemPrompt = pagesStt.fake.llmSystemPrompts[0] ?? '';
    const pagesExpectsEmotionPrompt = pagesStt.llm.activeModelId !== 'lfm2.5-350m';
    assert(
      pagesStt.state.active && pagesStt.state.ready && !pagesStt.state.error && pagesStt.panelHidden === false,
      `Pages live STT state mismatch: ${JSON.stringify(pagesStt)}`,
    );
    assert(
      pagesStt.tts.voiceFx === 'glados' && pagesStt.tts.pocketCpu.voiceFxActive === 'glados' &&
        pagesStt.tts.pocketCpu.voiceFxNodes >= 12 && pagesStt.tts.pocketCpu.voiceFxChunks > 0,
      `Pages TTS voice effect chain was not active: ${JSON.stringify(pagesStt.tts)}`,
    );
    assert(
      pagesStt.state.language === 'en' && pagesStt.state.languageP > 0 && /English/.test(pagesStt.lang),
      `Pages live STT language detection mismatch: ${JSON.stringify(pagesStt)}`,
    );
    assert(
      (pagesStt.status === 'Listening…' || pagesStt.status === 'Speech detected') &&
        pagesStt.state.active && !pagesStt.state.paused &&
        !pagesStt.text.includes(pagesStt.live.lastUtterance),
      `Pages live STT status/cleared transcript mismatch: ${JSON.stringify(pagesStt)}`,
    );
    assert(
      pagesStt.live.phase === 'listening' && !pagesStt.tts.talking &&
        pagesStt.fake.ttsLoads === 1 && pagesStt.fake.ttsSegments.length === 2 &&
        pagesStt.fake.ttsSegments.every((segment) => !/\[[A-Za-z]/.test(segment)) &&
        pagesStt.bubbles.length === 2 && /starlight is ready/i.test(pagesStt.bubbles[1]) &&
        pagesStt.authors.length === 1 && pagesStt.authors[0].length > 0 &&
        (pagesExpectsEmotionPrompt
          ? pagesSystemPrompt.startsWith(
              'You are a helpful starlit guide.\n\nStart every sentence with exactly one tag',
            ) &&
            pagesSystemPrompt.includes('Every sentence must have a tag, including later sentences') &&
            pagesSystemPrompt.includes('[happy]') &&
            pagesSystemPrompt.includes('[curious]')
          : pagesSystemPrompt.startsWith(
              'You are a helpful starlit guide.\n\nReply with only the words to speak aloud.',
            ) &&
            pagesSystemPrompt.includes('Never include stage directions') &&
            !pagesSystemPrompt.includes('[happy]')),
      `Pages Live reply / streaming TTS / avatar name / system prompt mismatch: ${JSON.stringify(pagesStt)}`,
    );
    for (const file of ['silero_vad.onnx.gz', 'tinylid.bin.gz', 'en-ru-uk.tzf.gz']) {
      assert(
        sttModelServer.requests.includes(file),
        `Pages live STT did not fetch ${file}: ${JSON.stringify(sttModelServer.requests)}`,
      );
    }
    assert(
      requests.some((path) => path === `${BASE}tinyasr/tinyasr-relaxed.wasm` || path === `${BASE}tinyasr/tinyasr.wasm`),
      `TinyASR WASM was not requested from the Pages subpath. Requests: ${requests.join(', ')}`,
    );
    await page.screenshot({ path: join(artifactsDir, 'lab-pages-live-stt.png') });
    await page.click('#lab-live-btn');
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    const pagesStopped = await page.evaluate(() => ({
      panelHidden: document.getElementById('lab-stt')?.hidden ?? false,
      llmMessages: window.__gaussianLab.getLlmState().messages.length,
      bubbles: document.querySelectorAll('#lab-llm-log .lab-llm-msg').length,
    }));
    assert(
      pagesStopped.panelHidden && pagesStopped.llmMessages === 0 && pagesStopped.bubbles === 0,
      `Pages end-of-conversation UX should clear history and hide chat: ${JSON.stringify(pagesStopped)}`,
    );
    console.log('[pages-smoke] live STT loaded from the Pages subpath and detected speech.');
  } else {
    console.warn('[pages-smoke] local TinyASR models not found under my_avatars/tinyasr; live STT assertions skipped.');
  }

  // MediaPipe must load from the subpath too.
  if (fakeCamera) {
    await page.click('#lab-track-face-btn');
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
    assert(pagesTracking.state.trackFace && !pagesTracking.state.copyEmotion, 'Track face should be the active mode first.');
    assert(pagesTracking.state.recenterEnabled, 'Recenter should be enabled while tracking on Pages build.');
    await page.click('#lab-copy-emotion-btn');
    await page.waitForFunction(
      () => window.__gaussianLab?.getTrackingState?.().emotionActive === true,
      null,
      { timeout: 45000 },
    );
    const pagesCopy = await page.evaluate(() => ({
      copying: window.__gaussianLab.isCopyingEmotion(),
      state: window.__gaussianLab.getTrackingState(),
    }));
    assert(pagesCopy.copying && pagesCopy.state.copyEmotion && pagesCopy.state.trackFace, 'Copy face emotion should share the camera on Pages build.');
    assert(await page.locator('#lab-preview').isVisible(), 'Camera preview should stay visible with both modes on Pages build.');
    await page.click('#lab-track-face-btn');
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getTrackingState?.();
        return state && !state.trackFace && state.cameraOn && state.copyEmotion;
      },
      null,
      { timeout: 5000 },
    );
    assert(await page.locator('#lab-preview').isVisible(), 'Preview should stay visible while Copy face emotion remains active.');
    await page.click('#lab-copy-emotion-btn');
    await page.waitForFunction(
      () => document.querySelector('#lab-preview')?.hasAttribute('hidden') === true,
      null,
      { timeout: 5000 },
    );
  }

  await page.close();

  // Published avatar selector + private share link (unlisted bearer token).
  const shareContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const shareToken = 'P' + 'r'.repeat(42);
  const shareErrors = [];
  const shareViewCalls = [];
  let shareManifestCalls = 0;
  let shareSignedRequests = 0;
  await shareContext.route('https://test.supabase.co/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const cors = { 'access-control-allow-origin': '*' };
    if (path.endsWith('/rest/v1/rpc/get_avatar_manifest')) {
      shareManifestCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: cors,
        body: JSON.stringify({
          default: 'elf-me-01-refined',
          avatars: [
            {
              id: 'elf-me-01-refined',
              label: 'Elf me 01',
              subtitle: 'Default public avatar',
              url: `${origin}${BASE}avatars/elf-me-01-refined.zip`,
            },
            {
              id: 'second-avatar',
              label: 'Second Avatar',
              subtitle: 'Second public avatar',
              url: `${origin}${BASE}avatars/elf-me-01-refined.zip`,
            },
          ],
          pocketVoices: [],
        }),
      });
      return;
    }
    if (path.endsWith('/rest/v1/rpc/get_avatar_likes')) {
      await route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: '[]' });
      return;
    }
    if (path.endsWith('/rest/v1/rpc/record_avatar_view')) {
      shareViewCalls.push(JSON.parse(request.postData() || '{}'));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: cors,
        body: JSON.stringify({ visitor_count: 1, view_count: 1 }),
      });
      return;
    }
    if (path.endsWith('/rest/v1/rpc/toggle_avatar_like')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: cors,
        body: JSON.stringify({ liked: false, likes: 0 }),
      });
      return;
    }
    if (path.endsWith('/rest/v1/rpc/get_shared_avatar')) {
      const body = JSON.parse(request.postData() || '{}');
      const valid = body.share_token_input === shareToken;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: cors,
        body: valid
          ? JSON.stringify({
              default: 'private-avatar',
              avatars: [
                {
                  id: 'private-avatar',
                  label: 'Private Avatar',
                  subtitle: 'Unlisted private avatar',
                  url: '',
                  assetPath: `${shareToken}/private.zip`,
                  backgroundPath: `${shareToken}/private-bg.jpg`,
                  background: { mode: 'image', url: 'private-bg.jpg' },
                  lighting: { color: '#ffb36b', intensity: 0.6, brightness: 1.1, x: 70, y: 30, z: 75 },
                  tts: { engine: 'pocket', voice: 'alba' },
                },
              ],
              pocketVoices: [],
            })
          : 'null',
      });
      return;
    }
    if (path.includes('/storage/v1/object/sign/avatar-private/')) {
      shareSignedRequests += 1;
      if (request.method() === 'POST') {
        const storedPath = path.split('/storage/v1/object/sign/avatar-private/')[1] || '';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: cors,
          body: JSON.stringify({ signedURL: `/object/sign/avatar-private/${storedPath}?token=share-test` }),
        });
        return;
      }
      if (path.endsWith('.zip')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/zip',
          headers: cors,
          body: readFileSync(resolve(root, 'public/avatars/elf-me-01-refined.zip')),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'image/jpeg',
        headers: cors,
        body: readFileSync(resolve(root, 'tests/fixtures/source-portrait.jpg')),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: '{}' });
  });
  const selectorPage = await shareContext.newPage();
  selectorPage.on('pageerror', (error) => shareErrors.push(`[selector] ${error.message}`));
  selectorPage.on('console', (message) => {
    if (message.type() === 'error') shareErrors.push(`[selector] ${message.text()}`);
  });
  await selectorPage.goto(`${origin}${BASE}gaussian-lab.html`, { waitUntil: 'domcontentloaded' });
  await selectorPage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  const selectorState = await selectorPage.evaluate(() => ({
    visible: document.getElementById('lab-avatar-picker')?.hidden === false,
    value: document.getElementById('lab-avatar-select')?.value ?? '',
    options: Array.from(document.querySelectorAll('#lab-avatar-select option')).map((option) => ({
      value: option.value,
      label: option.textContent ?? '',
    })),
    avatar: window.__gaussianLab?.avatar,
  }));
  assert(
    selectorState.visible &&
      selectorState.avatar === 'elf-me-01-refined' &&
      selectorState.value === 'elf-me-01-refined' &&
      selectorState.options.length === 2 &&
      selectorState.options[1].value === 'second-avatar' &&
      selectorState.options[1].label === 'Second Avatar',
    `Published avatar selector mismatch: ${JSON.stringify(selectorState)}`,
  );
  await selectorPage.selectOption('#lab-avatar-select', 'second-avatar');
  await selectorPage.waitForFunction(
    () =>
      new URL(window.location.href).searchParams.get('avatar') === 'second-avatar' &&
      window.__gaussianLab?.avatar === 'second-avatar' &&
      /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );

  // Private share link: no public manifest call, locked selector, noindex.
  const manifestCallsBeforeShare = shareManifestCalls;
  const sharePage = await shareContext.newPage();
  sharePage.on('pageerror', (error) => shareErrors.push(`[share] ${error.message}`));
  sharePage.on('console', (message) => {
    if (message.type() === 'error') shareErrors.push(`[share] ${message.text()}`);
  });
  await sharePage.goto(`${origin}${BASE}gaussian-lab.html?share=${shareToken}`, {
    waitUntil: 'domcontentloaded',
  });
  await sharePage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  await sharePage.waitForFunction(
    () => {
      const bg = window.__gaussianLab?.getBackground?.();
      return bg?.mode === 'image' && bg?.textureReady === true;
    },
    null,
    { timeout: 15000 },
  );
  const shareState = await sharePage.evaluate(() => ({
    avatar: window.__gaussianLab?.avatar,
    manifestSource: window.__gaussianLab?.manifestSource,
    shared: window.__gaussianLab?.shared,
    pickerHidden: document.getElementById('lab-avatar-picker')?.hidden,
    likeHidden: document.getElementById('lab-like-btn')?.hidden === true,
    robots: document.querySelector('meta[name="robots"]')?.getAttribute('content') ?? '',
    referrer: document.querySelector('meta[name="referrer"]')?.getAttribute('content') ?? '',
    background: window.__gaussianLab?.getBackground?.(),
    title: document.title,
  }));
  assert(
    shareState.avatar === 'private-avatar' &&
      shareState.manifestSource === 'share' &&
      shareState.shared === true &&
      shareState.pickerHidden === true && shareState.likeHidden === true &&
      shareState.robots === 'noindex,nofollow' &&
      shareState.referrer === 'no-referrer' &&
      shareState.background?.mode === 'image' &&
      shareState.background?.textureReady === true,
    `Private share page mismatch: ${JSON.stringify(shareState)}`,
  );
  assert(
    shareManifestCalls === manifestCallsBeforeShare,
    `Private share page must not call the public manifest (calls: ${shareManifestCalls}).`,
  );
  assert(
    shareSignedRequests >= 2,
    `Private share page did not request signed URLs for ZIP/background (requests: ${shareSignedRequests}).`,
  );
  assert(
    shareViewCalls.some(
      (call) => call.p_avatar_id === 'private-avatar' && call.p_share_token === shareToken,
    ) &&
      shareViewCalls.some(
        (call) => call.p_avatar_id === 'elf-me-01-refined' && call.p_share_token === null,
      ),
    `Avatar view tracking did not include public/private share calls: ${JSON.stringify(shareViewCalls)}`,
  );

  // Revoked/invalid share token must not fall back to the default avatar.
  const invalidSharePage = await shareContext.newPage();
  invalidSharePage.on('pageerror', (error) => shareErrors.push(`[invalid-share] ${error.message}`));
  invalidSharePage.on('console', (message) => {
    if (message.type() === 'error' && !/Private avatar link could not be resolved/.test(message.text())) {
      shareErrors.push(`[invalid-share] ${message.text()}`);
    }
  });
  await invalidSharePage.goto(`${origin}${BASE}gaussian-lab.html?share=N${'x'.repeat(42)}`, {
    waitUntil: 'domcontentloaded',
  });
  await invalidSharePage.waitForFunction(
    () => document.getElementById('lab-progress')?.textContent === 'Link unavailable',
    null,
    { timeout: 10000 },
  );
  const invalidShareState = await invalidSharePage.evaluate(() => ({
    lab: Boolean(window.__gaussianLab),
    errorHidden: document.getElementById('lab-error')?.hidden,
    errorText: document.getElementById('lab-error')?.textContent ?? '',
    subtitle: document.getElementById('lab-subtitle')?.textContent ?? '',
    status: document.getElementById('lab-status')?.textContent ?? '',
  }));
  assert(
    !invalidShareState.lab &&
      invalidShareState.errorHidden === false &&
      /invalid or has been revoked/i.test(invalidShareState.errorText) &&
      invalidShareState.subtitle === 'Private avatar unavailable' &&
      /invalid or has been revoked/i.test(invalidShareState.status),
    `Invalid private share page should not fall back to default: ${JSON.stringify(invalidShareState)}`,
  );
  assert(shareErrors.length === 0, `Selector/share page errors: ${shareErrors.join(' | ')}`);
  await invalidSharePage.close();
  await sharePage.close();
  await selectorPage.close();
  await shareContext.close();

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
  assert(adminInfo.title.includes('Studio'), `Unexpected studio title: ${adminInfo.title}`);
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
      storage_path: 'elf-me-01-refined.zip',
      background_path: null,
      thumbnail_path: null,
      share_token: null,
      is_default: false,
      published: true,
      sort_order: 0,
      is_favorite: false,
      thumbnail_url: `${origin}${BASE}favicon.svg`,
      background: { mode: 'studio' },
      lighting: { color: '#fff4e6', intensity: 0.28, brightness: 1.0, x: 32, y: 22, z: 68 },
      transform: {
        position: { x: 0, y: 0, z: 0 },
        scale: 1,
        orientation: { yaw: 0, pitch: 0, roll: 0 },
        llmSystemPrompt: 'You are the remote avatar assistant.',
      },
      tts_engine: 'pocket',
      tts_voice: 'alba',
      like_count: 12,
      visitor_count: 42,
      view_count: 61,
    },
  ];
  let adminPocketVoices = [];
  let adminJobs = [
    {
      id: 'job-seed',
      avatar_id: 'elf-me-01-refined',
      label: 'Elf me 01',
      subtitle: null,
      mode: 'hybrid-80k',
      status: 'done',
      source_path: 'elf-seed.png',
      published: false,
      result_url: null,
      error: null,
      worker: 'test-worker',
      created_at: '2026-12-25T00:00:00Z',
      started_at: '2026-12-25T00:00:01Z',
      completed_at: '2026-12-25T00:02:00Z',
    },
    {
      id: 'job-active',
      avatar_id: 'active-demo',
      label: 'Active Demo',
      subtitle: null,
      mode: 'lam-80k',
      status: 'running',
      source_path: 'active-demo.png',
      published: false,
      result_url: null,
      error: null,
      worker: 'test-worker',
      created_at: '2026-12-25T00:01:00Z',
      started_at: '2026-12-25T00:01:01Z',
      completed_at: null,
    },
  ];
  const adminPatches = [];
  const defaultCalls = [];
  const uploadedBackgrounds = [];
  const uploadedVoices = [];
  const uploadedPortraits = [];
  const deletedVoices = [];
  const uploadedPrivate = [];
  const deletedPrivate = [];
  const deletedPublic = [];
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
    if (path.endsWith('/rest/v1/rpc/get_avatar_manifest')) {
      // Deliberately publish nothing: the scene editor must preview the row's
      // own URL (including unpublished avatars) instead of relying on the lab
      // manifest.
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ default: 'elf-me-01-refined', avatars: [] }),
      });
      return;
    }
    if (path.includes('/storage/v1/object/sign/avatar-private/')) {
      if (request.method() === 'POST') {
        const storedPath = path.split('/storage/v1/object/sign/avatar-private/')[1] || '';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ signedURL: `/object/sign/avatar-private/${storedPath}?token=admin-test` }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/zip',
        body: readFileSync(resolve(root, 'public/avatars/elf-me-01-refined.zip')),
      });
      return;
    }
    if (path.endsWith('/storage/v1/object/avatar-private') && request.method() === 'DELETE') {
      const body = JSON.parse(request.postData() || '{}');
      deletedPrivate.push(...(body.prefixes ?? []));
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (path.endsWith('/storage/v1/object/avatars') && request.method() === 'DELETE') {
      const body = JSON.parse(request.postData() || '{}');
      deletedPublic.push(...(body.prefixes ?? []));
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (path.includes('/storage/v1/object/avatar-private/')) {
      if (request.method() === 'DELETE') {
        deletedPrivate.push(path);
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        return;
      }
      if (request.method() === 'GET') {
        const storedPath = path.split('/storage/v1/object/avatar-private/')[1] || '';
        if (storedPath.endsWith('.zip')) {
          await route.fulfill({
            status: 200,
            contentType: 'application/zip',
            body: readFileSync(resolve(root, 'public/avatars/elf-me-01-refined.zip')),
          });
        } else {
          await route.fulfill({
            status: 200,
            contentType: 'image/jpeg',
            body: readFileSync(resolve(root, 'tests/fixtures/source-portrait.jpg')),
          });
        }
        return;
      }
      uploadedPrivate.push({ path, body: Buffer.from(request.postDataBuffer() ?? []) });
      uploadedBackgrounds.push({ path, data: Buffer.from(request.postDataBuffer() ?? []) });
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (path.includes('/storage/v1/object/avatars/')) {
      if (request.method() === 'DELETE') {
        deletedPublic.push(path);
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        return;
      }
      if (request.method() === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/zip',
          body: readFileSync(resolve(root, 'public/avatars/elf-me-01-refined.zip')),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (path.includes('/storage/v1/object/public/backgrounds/')) {
      await route.fulfill({
        status: 200,
        contentType: 'image/jpeg',
        headers: { 'access-control-allow-origin': '*' },
        body: readFileSync(resolve(root, 'tests/fixtures/source-portrait.jpg')),
      });
      return;
    }
    if (path.includes('/storage/v1/object/backgrounds/')) {
      uploadedBackgrounds.push({ path, data: Buffer.from(request.postDataBuffer() ?? []) });
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (path.includes('/storage/v1/object/thumbnails/')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (path.includes('/storage/v1/object/portraits/')) {
      uploadedPortraits.push({
        path,
        method: request.method(),
        contentType: request.headers()['content-type'] ?? '',
        data: Buffer.from(request.postDataBuffer() ?? []),
      });
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"Key":"portraits/upload"}' });
      return;
    }
    if (path.includes('/storage/v1/object/pocket-voices/') || path.includes('/storage/v1/object/public/pocket-voices/')) {
      uploadedVoices.push({ path, method: request.method(), data: Buffer.from(request.postDataBuffer() ?? []) });
      if (request.method() === 'DELETE') deletedVoices.push(path);
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return;
    }
    if (path.endsWith('/rest/v1/pocket_voices') && request.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(adminPocketVoices) });
      return;
    }
    if (path.endsWith('/rest/v1/pocket_voices') && (request.method() === 'POST' || request.method() === 'PATCH')) {
      const body = JSON.parse(request.postData() || '{}');
      const incoming = Array.isArray(body) ? body : [body];
      for (const item of incoming) {
        adminPocketVoices = adminPocketVoices.filter((row) => row.id !== item.id);
        adminPocketVoices.push(item);
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      return;
    }
    if (path.endsWith('/rest/v1/pocket_voices') && request.method() === 'DELETE') {
      const id = (url.searchParams.get('id') || '').replace(/^eq\./, '');
      adminPocketVoices = adminPocketVoices.filter((row) => row.id !== id);
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    if (path.endsWith('/rest/v1/avatar_jobs') && request.method() === 'GET') {
      const sorted = [...adminJobs].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sorted) });
      return;
    }
    if (path.endsWith('/rest/v1/avatar_jobs') && request.method() === 'POST') {
      const body = JSON.parse(request.postData() || '{}');
      const incoming = Array.isArray(body) ? body : [body];
      const now = new Date().toISOString();
      const created = incoming.map((item, index) => ({
        id: `job-${adminJobs.length + index + 1}`,
        subtitle: null,
        published: true,
        result_url: null,
        error: null,
        worker: null,
        created_at: now,
        started_at: null,
        completed_at: null,
        ...item,
      }));
      adminJobs.push(...created);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(Array.isArray(body) ? created : created[0]),
      });
      return;
    }
    if (path.endsWith('/rest/v1/avatars') && request.method() === 'GET') {
      const id = (url.searchParams.get('id') || '').replace(/^eq\./, '');
      const selected = id ? adminRows.filter((row) => row.id === id) : adminRows;
      const accept = request.headers()['accept'] ?? '';
      const single = accept.includes('application/vnd.pgrst.object+json');
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(single ? selected[0] ?? null : selected),
      });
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
  await adminAppPage.waitForFunction(
    () => (document.getElementById('admin-jobs-list')?.textContent ?? '').includes('Active Demo'),
    null,
    { timeout: 10000 },
  );
  const createFormInfo = await adminAppPage.evaluate(() => ({
    hasForm: Boolean(document.getElementById('admin-create-form')),
    modeOptions: Array.from(document.querySelectorAll('#admin-create-mode option')).map((option) => option.value),
    selectedMode: document.getElementById('admin-create-mode')?.value ?? '',
    fileAccept: document.getElementById('admin-create-file')?.getAttribute('accept') ?? '',
    jobsText: document.getElementById('admin-jobs-list')?.textContent ?? '',
  }));
  assert(
    createFormInfo.hasForm &&
      createFormInfo.modeOptions.includes('hybrid-80k') &&
      createFormInfo.modeOptions.includes('lam-20k') &&
      createFormInfo.modeOptions.includes('lam-20k-reduced') &&
      createFormInfo.modeOptions.includes('lam-80k') &&
      createFormInfo.modeOptions.includes('lam-80k-reduced') &&
      createFormInfo.modeOptions.includes('omg-80k') &&
      createFormInfo.modeOptions.includes('omg-20k') &&
      createFormInfo.modeOptions.includes('uika-82k') &&
      createFormInfo.modeOptions.includes('uika-82k-reduced') &&
      createFormInfo.selectedMode === 'hybrid-80k' &&
      createFormInfo.fileAccept.includes('image/jpeg') &&
      createFormInfo.fileAccept.includes('image/png') &&
      createFormInfo.fileAccept.includes('image/webp'),
    `Portrait creation form mismatch: ${JSON.stringify(createFormInfo)}`,
  );
  assert(
    /Active Demo/.test(createFormInfo.jobsText) &&
      /LAM 80k/.test(createFormInfo.jobsText) &&
      /Building avatar/.test(createFormInfo.jobsText) &&
      !/Elf me 01/.test(createFormInfo.jobsText) &&
      !/Done/.test(createFormInfo.jobsText),
    `Only queued/running creation jobs should be rendered: ${createFormInfo.jobsText}`,
  );
  const editLinks = await adminAppPage.locator('.admin-avatar-card a[href^="./editor.html?avatar="]').count();
  assert(editLinks === 1, `Admin dashboard should show one Editor link per avatar card, got ${editLinks}.`);
  const oldSceneLinks = await adminAppPage.locator('.admin-avatar-card a[href^="./scene-editor.html?avatar="]').count();
  const oldEditorLinks = await adminAppPage.locator('.admin-avatar-card a[href^="./avatar-editor.html?avatar="]').count();
  assert(
    oldSceneLinks === 0 && oldEditorLinks === 0,
    `Admin cards should only link to the renamed Editor: ${oldSceneLinks}, ${oldEditorLinks}`,
  );
  const cardInfo = await adminAppPage.evaluate(() => ({
    cards: document.querySelectorAll('.admin-avatar-card').length,
    thumbSrc: document.querySelector('.admin-card-thumb img')?.getAttribute('src') ?? '',
    thumbCrossOrigin: document.querySelector('.admin-card-thumb img')?.getAttribute('crossorigin') ?? '',
    favoriteButtons: document.querySelectorAll('button[data-action="favorite"]').length,
    defaultButtons: document.querySelectorAll('button[data-action="default"]').length,
    cardSelects: document.querySelectorAll('.admin-avatar-card select').length,
    hasVoiceForm: Boolean(document.getElementById('admin-voice-form')),
    nameValue: document.querySelector('.admin-name-input')?.value ?? '',
    likeBadge: document.querySelector('.admin-card-stats [data-stat="likes"] span')?.textContent?.trim() ?? '',
    visitorBadge: document.querySelector('.admin-card-stats [data-stat="visitors"] span')?.textContent?.trim() ?? '',
    statsTitle: document.querySelector('.admin-card-stats')?.getAttribute('title') ?? '',
  }));
  assert(
    cardInfo.cards === 1 &&
      cardInfo.favoriteButtons === 1 &&
      cardInfo.defaultButtons === 0 &&
      cardInfo.cardSelects === 0 &&
      !cardInfo.hasVoiceForm,
    `Admin card controls mismatch: ${JSON.stringify(cardInfo)}`,
  );
  assert(
    cardInfo.thumbSrc.includes('favicon.svg') &&
      cardInfo.thumbCrossOrigin === 'anonymous' &&
      cardInfo.nameValue === 'Elf me 01' &&
      cardInfo.likeBadge === '12' && cardInfo.visitorBadge === '42' &&
      /12 likes/.test(cardInfo.statsTitle) && /42 unique visitors/.test(cardInfo.statsTitle) &&
      /61 total views/.test(cardInfo.statsTitle),
    `Admin card thumbnail/name/engagement badges mismatch: ${JSON.stringify(cardInfo)}`,
  );

  await adminAppPage.click('button[data-action="favorite"]');
  await adminAppPage.waitForFunction(() => document.querySelector('.admin-avatar-card')?.classList.contains('is-favorite'), null, { timeout: 5000 });
  assert(adminPatches.some((patch) => patch.body.is_favorite === true), `Favorite PATCH missing: ${JSON.stringify(adminPatches)}`);

  // Unpublish moves the published files into the private bucket, issues a
  // bearer token, and exposes copy/revoke controls; revoking invalidates it and
  // a later share action rotates to a fresh token.
  await adminAppPage.click('button[data-action="publish"]');
  await adminAppPage.waitForFunction(
    () => /unpublished — private link ready/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 15000 },
  );
  const unpublishedRow = adminRows.find((row) => row.id === 'elf-me-01-refined');
  assert(
    unpublishedRow &&
      unpublishedRow.published === false &&
      /^[A-Za-z0-9_-]{32,}$/.test(unpublishedRow.share_token ?? '') &&
      unpublishedRow.storage_path === `${unpublishedRow.share_token}/elf-me-01-refined.zip` &&
      unpublishedRow.url === '',
    `Unpublish did not switch to a private token path: ${JSON.stringify(unpublishedRow)}`,
  );
  const firstToken = unpublishedRow.share_token;
  assert(
    uploadedPrivate.some((upload) => upload.path.includes(`/avatar-private/${firstToken}/elf-me-01-refined.zip`)) &&
      deletedPublic.includes('elf-me-01-refined.zip'),
    `Unpublish did not copy to private and delete public: ${JSON.stringify({ uploadedPrivate: uploadedPrivate.map((item) => item.path), deletedPublic })}`,
  );
  await adminAppPage.waitForFunction(
    () => Boolean(document.querySelector('.admin-avatar-card [data-action="share"]') && document.querySelector('.admin-avatar-card [data-action="revoke-share"]')),
    null,
    { timeout: 5000 },
  );
  await adminAppPage.click('button[data-action="share"]');
  await adminAppPage.waitForFunction(
    () => /Copied private link|Private link for/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  await adminAppPage.click('button[data-action="revoke-share"]');
  await adminAppPage.waitForFunction(
    () => /Revoked private link/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  const revokedRow = adminRows.find((row) => row.id === 'elf-me-01-refined');
  assert(revokedRow && revokedRow.share_token === null, `Revoke did not clear share token: ${JSON.stringify(revokedRow)}`);
  await adminAppPage.waitForFunction(
    () => Boolean(document.querySelector('.admin-avatar-card [data-action="share"]')) &&
      !document.querySelector('.admin-avatar-card [data-action="revoke-share"]'),
    null,
    { timeout: 5000 },
  );
  await adminAppPage.click('button[data-action="share"]');
  await adminAppPage.waitForFunction(
    () => /Copied private link|Private link for/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  const rotatedRow = adminRows.find((row) => row.id === 'elf-me-01-refined');
  assert(
    rotatedRow && rotatedRow.share_token && rotatedRow.share_token !== firstToken &&
      rotatedRow.storage_path === `${rotatedRow.share_token}/elf-me-01-refined.zip` &&
      uploadedPrivate.some((upload) => upload.path.includes(`/avatar-private/${rotatedRow.share_token}/elf-me-01-refined.zip`)),
    `Generating a new link after revoke did not rotate the private asset paths: ${JSON.stringify({ rotatedRow, uploadedPrivate: uploadedPrivate.map((item) => item.path) })}`,
  );

  const nameInput = adminAppPage.locator('.admin-name-input');
  await nameInput.fill('Elf Renamed');
  await nameInput.press('Enter');
  await adminAppPage.waitForFunction(
    () => /Updated label/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  assert(adminPatches.some((patch) => patch.body.label === 'Elf Renamed'), `Inline name PATCH missing: ${JSON.stringify(adminPatches)}`);

  // Queue a portrait creation job (local worker picks it up outside the test).
  await adminAppPage.fill('#admin-create-id', 'generated-test');
  await adminAppPage.fill('#admin-create-label', 'Generated Test');
  await adminAppPage.selectOption('#admin-create-mode', 'lam-20k');
  await adminAppPage.fill('#admin-create-subtitle', 'Generated from portrait');
  await adminAppPage.setInputFiles('#admin-create-file', resolve(root, 'tests/fixtures/source-portrait.jpg'));
  await adminAppPage.click('#admin-create-submit');
  await adminAppPage.waitForFunction(
    () => /Queued Generated Test/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  assert(
    uploadedPortraits.some((upload) =>
      upload.method === 'POST' &&
      upload.path.includes('/storage/v1/object/portraits/generated-test-') &&
      /^(image\/|multipart\/form-data)/.test(upload.contentType) &&
      upload.data.length > 100,
    ),
    `Portrait was not uploaded: ${JSON.stringify(uploadedPortraits.map((item) => ({ path: item.path, method: item.method, type: item.contentType, bytes: item.data.length })))}`,
  );
  const createdJob = adminJobs.find((job) => job.avatar_id === 'generated-test');
  assert(
    createdJob &&
      createdJob.label === 'Generated Test' &&
      createdJob.mode === 'lam-20k' &&
      createdJob.status === 'queued' &&
      createdJob.published === true &&
      createdJob.subtitle === 'Generated from portrait' &&
      /^generated-test-\d+\.jpg$/.test(createdJob.source_path),
    `Avatar creation job was not queued correctly: ${JSON.stringify(createdJob)}`,
  );
  await adminAppPage.waitForFunction(
    () => {
      const text = document.getElementById('admin-jobs-list')?.textContent ?? '';
      return text.includes('Generated Test') && text.includes('Waiting for local worker') && text.includes('LAM 20k');
    },
    null,
    { timeout: 5000 },
  );
  await adminAppPage.fill('#admin-create-id', 'generated-uika');
  await adminAppPage.fill('#admin-create-label', 'Generated UIKA');
  await adminAppPage.selectOption('#admin-create-mode', 'uika-82k-reduced');
  await adminAppPage.setInputFiles('#admin-create-file', resolve(root, 'tests/fixtures/source-portrait.jpg'));
  await adminAppPage.click('#admin-create-submit');
  await adminAppPage.waitForFunction(
    () => /Queued Generated UIKA/.test(document.getElementById('admin-message')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  const createdUikaJob = adminJobs.find((job) => job.avatar_id === 'generated-uika');
  assert(
    createdUikaJob &&
      createdUikaJob.label === 'Generated UIKA' &&
      createdUikaJob.mode === 'uika-82k-reduced' &&
      createdUikaJob.status === 'queued' &&
      createdUikaJob.published === true &&
      createdUikaJob.subtitle === null,
    `UIKA avatar creation job was not queued correctly: ${JSON.stringify(createdUikaJob)}`,
  );
  await adminAppPage.waitForFunction(
    () => {
      const text = document.getElementById('admin-jobs-list')?.textContent ?? '';
      return text.includes('Generated UIKA') && text.includes('UIKA 82k') && text.includes('Waiting for local worker');
    },
    null,
    { timeout: 5000 },
  );
  await adminAppPage.screenshot({ path: join(artifactsDir, 'lab-admin-cards.png'), fullPage: true });
  await adminAppPage.close();

  // Editor: renamed scene editor at /editor.html owns background/lighting/voice,
  // cloned voice uploads, the avatar editor link and set-default action.
  const voiceHeader = {};
  for (let layer = 0; layer < 6; layer += 1) {
    voiceHeader[`transformer.layers.${layer}.self_attn/cache`] = {
      dtype: 'F32',
      shape: [2, 1, 1, 16, 64],
      data_offsets: [layer * 8192, (layer + 1) * 8192],
    };
  }
  const voiceHeaderBytes = Buffer.from(JSON.stringify(voiceHeader));
  const voicePrefix = Buffer.alloc(8);
  voicePrefix.writeBigUInt64LE(BigInt(voiceHeaderBytes.length));
  const voiceFixture = Buffer.concat([voicePrefix, voiceHeaderBytes, Buffer.alloc(6 * 8192)]);
  const voiceFixturePath = join(artifactsDir, 'cloned-voice-test.safetensors');
  writeFileSync(voiceFixturePath, voiceFixture);

  const privateToken = 'S'.repeat(43);
  adminRows = adminRows.map((row) => ({
    ...row,
    published: false,
    share_token: privateToken,
    storage_path: `${privateToken}/elf-me-01-refined.zip`,
    url: '',
    background_path: null,
    thumbnail_path: null,
  }));
  const scenePage = await adminContext.newPage();
  scenePage.on('pageerror', (error) => pageErrors.push(`[editor] ${error.message}`));
  scenePage.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`[editor] ${message.text()}`);
  });
  scenePage.on('requestfailed', (request) =>
    failedRequests.push(`[editor] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
  );
  scenePage.on('response', (response) => {
    if (response.status() >= 400) badResponses.push(`[editor] ${response.status()} ${response.url()}`);
  });
  await scenePage.goto(`${origin}${BASE}editor.html?avatar=elf-me-01-refined`, {
    waitUntil: 'domcontentloaded',
  });
  await scenePage.waitForFunction(
    () => window.__sceneEditor?.getState().loaded === true,
    null,
    { timeout: 60000 },
  );
  const sceneReady = await scenePage.evaluate(() => window.__sceneEditor.getState());
  assert(
    sceneReady.previewReady &&
      sceneReady.previewBackground?.mode === 'studio' &&
      sceneReady.previewLighting?.shaderLighting === true &&
      sceneReady.avatarId === 'elf-me-01-refined',
    `Editor preview did not load the row avatar: ${JSON.stringify(sceneReady)}`,
  );
  assert(
    sceneReady.ttsEngine === 'pocket' && sceneReady.ttsVoice === 'alba' &&
      sceneReady.ttsVoiceFx === 'none' &&
      sceneReady.llmSystemPrompt === 'You are the remote avatar assistant.',
    `Editor TTS/system prompt state did not load: ${JSON.stringify({ engine: sceneReady.ttsEngine, voice: sceneReady.ttsVoice, voiceFx: sceneReady.ttsVoiceFx, systemPrompt: sceneReady.llmSystemPrompt })}`,
  );
  const editorShellState = await scenePage.evaluate(() => ({
    editAvatarHref: document.getElementById('sc-avatar-edit-link')?.getAttribute('href') ?? '',
    editAvatarHidden: document.getElementById('sc-avatar-edit-link')?.hidden ?? true,
    setDefaultDisabled: document.getElementById('sc-set-default')?.disabled ?? true,
    setDefaultText: document.getElementById('sc-set-default')?.textContent ?? '',
    hasVoiceForm: Boolean(document.getElementById('sc-voice-form')),
    voiceListText: document.getElementById('sc-voice-list')?.textContent ?? '',
    systemPromptValue: document.getElementById('sc-system-prompt')?.value ?? '',
    systemPromptMaxLength: document.getElementById('sc-system-prompt')?.getAttribute('maxlength') ?? '',
  }));
  assert(
    editorShellState.editAvatarHref === './avatar-editor.html?avatar=elf-me-01-refined' &&
      editorShellState.editAvatarHidden === false &&
      editorShellState.setDefaultDisabled === false &&
      /Set as default/.test(editorShellState.setDefaultText) &&
      editorShellState.hasVoiceForm &&
      /No cloned PocketTTS voices/.test(editorShellState.voiceListText) &&
      editorShellState.systemPromptValue === 'You are the remote avatar assistant.' &&
      editorShellState.systemPromptMaxLength === '1000',
    `Editor header/sidebar state mismatch: ${JSON.stringify(editorShellState)}`,
  );

  // Upload a cloned PocketTTS voice-state safetensors from the Editor sidebar.
  await scenePage.fill('#sc-voice-id', 'cloned-test');
  await scenePage.fill('#sc-voice-label', 'Cloned Test');
  await scenePage.setInputFiles('#sc-voice-file', voiceFixturePath);
  await scenePage.click('#sc-voice-submit');
  await scenePage.waitForFunction(
    () => /Saved cloned PocketTTS voice/.test(document.getElementById('sc-message')?.textContent ?? ''),
    null,
    { timeout: 10000 },
  );
  assert(
    uploadedVoices.some((upload) => upload.method === 'POST' && upload.path.includes('pocket-voices/cloned-test.safetensors')),
    `Cloned voice safetensors was not uploaded: ${JSON.stringify(uploadedVoices.map((item) => ({ path: item.path, method: item.method })))}`,
  );
  assert(
    adminPocketVoices.some((voice) => voice.id === 'cloned-test' && voice.label === 'Cloned Test'),
    `Cloned voice row was not saved: ${JSON.stringify(adminPocketVoices)}`,
  );
  await scenePage.waitForFunction(
    () => document.getElementById('sc-voice-list')?.textContent?.includes('Cloned Test') === true,
    null,
    { timeout: 5000 },
  );
  const sceneTtsState = await scenePage.evaluate(() => {
    const engine = document.getElementById('sc-tts-engine');
    const voice = document.getElementById('sc-tts-voice');
    const test = document.getElementById('sc-tts-test');
    const voiceFx = document.getElementById('sc-tts-voice-fx');
    return {
      engine: engine?.value ?? '',
      engineOptions: Array.from(engine?.options ?? []).map((option) => option.value),
      voice: voice?.value ?? '',
      options: Array.from(voice?.options ?? []).map((option) => option.value),
      voiceFx: voiceFx?.value ?? '',
      voiceFxOptions: Array.from(voiceFx?.options ?? []).map((option) => option.value),
      testDisabled: test?.disabled ?? true,
      testText: test?.textContent ?? '',
    };
  });
  const builtInVoices = ['alba', 'azelma', 'cosette', 'eponine', 'fantine', 'javert', 'jean', 'marius'];
  assert(
    sceneTtsState.engine === 'pocket' &&
      sceneTtsState.engineOptions.join(',') === 'pocket,pocket-cpu,off' &&
      sceneTtsState.voice === 'alba' &&
      builtInVoices.every((voice) => sceneTtsState.options.includes(voice)) &&
      sceneTtsState.options.includes('clone:cloned-test') &&
      sceneTtsState.voiceFx === 'none' &&
      sceneTtsState.voiceFxOptions.join(',') === 'none,glados,robot,elf,custom' &&
      sceneTtsState.testDisabled === false &&
      /Test voice/.test(sceneTtsState.testText),
    `Editor TTS controls mismatch: ${JSON.stringify(sceneTtsState)}`,
  );

  // Set default lives in the Editor now.
  await scenePage.click('#sc-set-default');
  await scenePage.waitForFunction(
    () => /is now the default avatar/.test(window.__sceneEditor?.getState().message ?? ''),
    null,
    { timeout: 5000 },
  );
  assert(
    defaultCalls.length === 1 && defaultCalls[0].avatar_id === 'elf-me-01-refined',
    `Editor default RPC missing: ${JSON.stringify(defaultCalls)}`,
  );
  assert(await scenePage.locator('#sc-set-default').isDisabled(), 'Default button should disable after the avatar becomes default.');
  await scenePage.selectOption('#sc-tts-engine', 'off');
  const offTtsState = await scenePage.evaluate(() => ({
    engine: document.getElementById('sc-tts-engine')?.value ?? '',
    voice: document.getElementById('sc-tts-voice')?.value ?? '',
    voiceDisabled: document.getElementById('sc-tts-voice')?.disabled ?? false,
    voiceOptions: Array.from(document.getElementById('sc-tts-voice')?.options ?? []).map((option) => option.value),
    voiceFxDisabled: document.getElementById('sc-tts-voice-fx')?.disabled ?? false,
    testDisabled: document.getElementById('sc-tts-test')?.disabled ?? false,
  }));
  assert(
    offTtsState.engine === 'off' && offTtsState.voice === '' &&
      offTtsState.voiceDisabled && offTtsState.voiceOptions.join(',') === '' &&
      offTtsState.voiceFxDisabled && offTtsState.testDisabled,
    `Disabling TTS in the scene editor did not clear the voice controls: ${JSON.stringify(offTtsState)}`,
  );
  await scenePage.selectOption('#sc-tts-engine', 'pocket-cpu');
  const pocketCpuState = await scenePage.evaluate(() => ({
    engine: document.getElementById('sc-tts-engine')?.value ?? '',
    voice: document.getElementById('sc-tts-voice')?.value ?? '',
    options: Array.from(document.getElementById('sc-tts-voice')?.options ?? []).map((option) => option.value),
  }));
  assert(
    pocketCpuState.engine === 'pocket-cpu' && pocketCpuState.voice === 'alba' &&
      builtInVoices.every((voice) => pocketCpuState.options.includes(voice)) &&
      pocketCpuState.options.includes('clone:cloned-test'),
    `Changing scene editor TTS engine to CPU did not refresh voices: ${JSON.stringify(pocketCpuState)}`,
  );
  await scenePage.fill('#sc-talk-text', 'Hello from the ghost avatar!');
  await scenePage.fill('#sc-system-prompt', '  Act like a cheerful pirate captain.  ');
  await scenePage.waitForFunction(
    () => {
      const state = window.__sceneEditor?.getState();
      const frameLab = document.getElementById('sc-frame')?.contentWindow?.__gaussianLab;
      return (
        state?.talkText === 'Hello from the ghost avatar!' &&
        state?.llmSystemPrompt === 'Act like a cheerful pirate captain.' &&
        frameLab?.getTtsState?.().text === 'Hello from the ghost avatar!'
      );
    },
    null,
    { timeout: 10000 },
  );
  await scenePage.selectOption('#sc-tts-engine', 'pocket-cpu');
  await scenePage.selectOption('#sc-tts-voice', 'clone:cloned-test');
  await scenePage.selectOption('#sc-tts-voice-fx', 'elf');
  await scenePage.waitForFunction(
    () => {
      const state = window.__sceneEditor?.getState();
      const frameLab = document.getElementById('sc-frame')?.contentWindow?.__gaussianLab;
      return state?.ttsVoiceFx === 'elf' && frameLab?.getTtsState?.().voiceFx === 'elf';
    },
    null,
    { timeout: 10000 },
  );
  await scenePage.click('#sc-tts-fx-copy');
  await scenePage.waitForFunction(
    () => {
      const state = window.__sceneEditor?.getState();
      const controls = document.getElementById('sc-tts-fx-controls');
      return state?.ttsVoiceFx === 'custom' && controls && controls.hidden === false;
    },
    null,
    { timeout: 10000 },
  );
  const copiedParams = await scenePage.evaluate(() => {
    const state = window.__sceneEditor?.getState();
    const slider = document.querySelector('input[data-fx-key="ringMix"]');
    return { params: state?.ttsVoiceFxParams, slider: slider?.value ?? '' };
  });
  assert(
    copiedParams.params?.ringMix === 0.12 && copiedParams.slider === '0.12',
    `Copy preset to Custom did not initialize sliders: ${JSON.stringify(copiedParams)}`,
  );
  await scenePage.evaluate(() => {
    const slider = document.querySelector('input[data-fx-key="ringMix"]');
    slider.value = '0.48';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await scenePage.waitForFunction(
    () => {
      const state = window.__sceneEditor?.getState();
      const frameLab = document.getElementById('sc-frame')?.contentWindow?.__gaussianLab;
      const tts = frameLab?.getTtsState?.();
      return (
        state?.ttsVoiceFx === 'custom' &&
        Math.abs((state?.ttsVoiceFxParams?.ringMix ?? 0) - 0.48) < 0.001 &&
        tts?.voiceFx === 'custom' &&
        Math.abs((tts?.voiceFxParams?.ringMix ?? 0) - 0.48) < 0.001
      );
    },
    null,
    { timeout: 10000 },
  );
  await scenePage.evaluate(() => document.getElementById('sc-tts-refresh-voices')?.click());
  await scenePage.waitForFunction(
    () => /Cloned voices refreshed/.test(document.getElementById('sc-message')?.textContent ?? ''),
    null,
    { timeout: 10000 },
  );
  const refreshedVoice = await scenePage.locator('#sc-tts-voice').inputValue();
  assert(refreshedVoice === 'clone:cloned-test', `Refreshing cloned voices lost the selected cloned voice: ${refreshedVoice}`);
  const sceneEditableState = await scenePage.evaluate(() => ({
    hasBrushTools: Boolean(document.querySelector('.ed-tool')),
    hasCanvas: Boolean(document.getElementById('ed-canvas')),
    hasIframe: Boolean(document.getElementById('sc-frame')),
  }));
  assert(
    !sceneEditableState.hasBrushTools && !sceneEditableState.hasCanvas && sceneEditableState.hasIframe,
    `Scene editor should not expose sculpt/edit tooling: ${JSON.stringify(sceneEditableState)}`,
  );

  await scenePage.click('#sc-bg-tabs .ed-tab[data-bg-mode="gradient"]');
  await scenePage.click('.ed-swatch[data-from="#052e2b"]');
  await scenePage.click('.ed-swatch[data-light-color="#ffb36b"]');
  await scenePage.evaluate(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('sc-light-brightness', '1.1');
    set('sc-light-intensity', '0.6');
    set('sc-light-x', '70');
  });
  await scenePage.waitForFunction(
    () => {
      const s = window.__sceneEditor?.getState();
      return (
        s?.previewBackground?.mode === 'gradient' &&
        s.previewBackground?.from === '#052e2b' &&
        s.previewBackground?.to === '#0ea5e9' &&
        s.previewLighting?.color?.toLowerCase() === '#ffb36b' &&
        Math.abs(s.previewLighting?.intensity - 0.6) < 0.01 &&
        Math.abs(s.previewLighting?.brightness - 1.1) < 0.01 &&
        Math.round(s.previewLighting?.x) === 70
      );
    },
    null,
    { timeout: 15000 },
  );

  await scenePage.click('#sc-bg-tabs .ed-tab[data-bg-mode="image"]');
  await scenePage.setInputFiles('#sc-bg-file', resolve(root, 'tests/fixtures/source-portrait.jpg'));
  await scenePage.check('#sc-bg-ghost-enabled');
  await scenePage.evaluate(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('sc-bg-ghost-radius', '24');
    set('sc-bg-ghost-blur', '14');
    set('sc-bg-ghost-margin', '8');
  });
  await scenePage.waitForFunction(
    () => {
      const s = window.__sceneEditor?.getState();
      return (
        s?.previewBackground?.mode === 'image' &&
        s.previewBackground?.textureReady === true &&
        s.previewBackground?.ghost?.enabled === true &&
        Math.round(s.previewBackground?.ghost?.radius) === 24 &&
        Math.round(s.previewBackground?.ghost?.blur) === 14 &&
        Math.round(s.previewBackground?.ghost?.margin) === 8
      );
    },
    null,
    { timeout: 15000 },
  );
  await scenePage.evaluate(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('sc-tr-x', '0.18');
    set('sc-tr-y', '-0.07');
    set('sc-tr-z', '0.05');
    set('sc-tr-scale', '0.85');
    set('sc-tr-yaw', '25');
    set('sc-tr-pitch', '6');
    set('sc-tr-roll', '-4');
  });
  await scenePage.waitForFunction(
    () => {
      const s = window.__sceneEditor?.getState();
      return (
        s?.previewTransform?.position?.x === 0.18 &&
        s.previewTransform?.position?.y === -0.07 &&
        s.previewTransform?.position?.z === 0.05 &&
        s.previewTransform?.scale === 0.85 &&
        s.previewTransform?.orientation?.yaw === 25 &&
        s.previewTransform?.orientation?.pitch === 6 &&
        s.previewTransform?.orientation?.roll === -4
      );
    },
    null,
    { timeout: 10000 },
  );
  await scenePage.check('#sc-avatar-ghost-enabled');
  await scenePage.evaluate(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('sc-avatar-ghost-amount', '80');
    set('sc-avatar-ghost-inner', '0.09');
    set('sc-avatar-ghost-feather', '0.14');
    set('sc-avatar-transparency', '55');
  });
  await scenePage.waitForFunction(
    () => {
      const s = window.__sceneEditor?.getState();
      return (
        s?.previewGhost?.enabled === true &&
        Math.abs(s.previewGhost?.edgeAmount - 0.8) < 0.01 &&
        Math.abs(s.previewGhost?.innerRadius - 0.09) < 0.001 &&
        Math.abs(s.previewGhost?.feather - 0.14) < 0.001 &&
        Math.abs(s.previewGhost?.transparency - 0.55) < 0.01 &&
        s.previewGhost?.shaderInstalled === true
      );
    },
    null,
    { timeout: 10000 },
  );
  await scenePage.screenshot({ path: join(artifactsDir, 'lab-admin-scene-editor.png') });
  await scenePage.click('#sc-save');
  await scenePage.waitForFunction(
    () => /Saved background/.test(window.__sceneEditor?.getState().message ?? ''),
    null,
    { timeout: 15000 },
  );
  const scenePatch = adminPatches.find((patch) => 'background' in patch.body && 'lighting' in patch.body);
  assert(scenePatch, `Scene editor did not PATCH background/lighting: ${JSON.stringify(adminPatches)}`);
  assert(
    !('storage_path' in scenePatch.body) && !('url' in scenePatch.body) && !('label' in scenePatch.body),
    `Scene editor should only update appearance fields: ${JSON.stringify(scenePatch.body)}`,
  );
  assert(
    scenePatch.body.tts_engine === 'pocket-cpu' && scenePatch.body.tts_voice === 'clone:cloned-test',
    `Scene editor did not save the selected TTS engine/voice: ${JSON.stringify(scenePatch.body)}`,
  );
  assert(
    scenePatch.body.background?.mode === 'image' &&
      typeof scenePatch.body.background_path === 'string' &&
      scenePatch.body.background_path.startsWith(`${privateToken}/`) &&
      scenePatch.body.background?.url === scenePatch.body.background_path &&
      scenePatch.body.background?.ghost?.enabled === true &&
      Math.round(scenePatch.body.background?.ghost?.radius) === 24 &&
      Math.round(scenePatch.body.background?.ghost?.blur) === 14 &&
      Math.round(scenePatch.body.background?.ghost?.margin) === 8 &&
      scenePatch.body.lighting?.color?.toLowerCase() === '#ffb36b' &&
      Math.abs(scenePatch.body.lighting?.intensity - 0.6) < 0.01 &&
      Math.abs(scenePatch.body.lighting?.brightness - 1.1) < 0.01 &&
      Math.round(scenePatch.body.lighting?.x) === 70 &&
      scenePatch.body.transform?.position?.x === 0.18 &&
      scenePatch.body.transform?.position?.y === -0.07 &&
      scenePatch.body.transform?.position?.z === 0.05 &&
      scenePatch.body.transform?.scale === 0.85 &&
      scenePatch.body.transform?.orientation?.yaw === 25 &&
      scenePatch.body.transform?.orientation?.pitch === 6 &&
      scenePatch.body.transform?.orientation?.roll === -4 &&
      scenePatch.body.transform?.ghost?.enabled === true &&
      Math.abs(scenePatch.body.transform?.ghost?.edgeAmount - 0.8) < 0.01 &&
      Math.abs(scenePatch.body.transform?.ghost?.innerRadius - 0.09) < 0.001 &&
      Math.abs(scenePatch.body.transform?.ghost?.feather - 0.14) < 0.001 &&
      Math.abs(scenePatch.body.transform?.ghost?.transparency - 0.55) < 0.01 &&
      scenePatch.body.transform?.talkText === 'Hello from the ghost avatar!' &&
      scenePatch.body.transform?.llmSystemPrompt === 'Act like a cheerful pirate captain.' &&
      scenePatch.body.transform?.voiceFx === 'custom' &&
      Math.abs((scenePatch.body.transform?.voiceFxParams?.ringMix ?? 0) - 0.48) < 0.001,
    `Unexpected scene editor PATCH payload: ${JSON.stringify(scenePatch.body)}`,
  );
  assert(uploadedBackgrounds.length >= 1, 'Scene editor background image was not uploaded.');
  await scenePage.close();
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

  console.log('[pages-smoke] PASS — staged Pages site works under /avatar-studio/: lab root, manifest, avatar, notices, admin/avatar editor/scene editor, clean main page, MediaPipe subpath, face-follow tracking, watermark/disclosure.');
} catch (error) {
  console.error('[pages-smoke] FAIL —', error instanceof Error ? error.stack || error.message : error);
  if (pageErrors.length) console.error('[pages-smoke] page errors:', pageErrors);
  if (consoleErrors.length) console.error('[pages-smoke] console errors:', consoleErrors);
  if (failedRequests.length) console.error('[pages-smoke] failed requests:', failedRequests);
  if (badResponses.length) console.error('[pages-smoke] HTTP errors:', badResponses);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await new Promise((resolveClose) => (server ? server.close(resolveClose) : resolveClose()));
  await sttModelServer?.close().catch(() => {});
}
