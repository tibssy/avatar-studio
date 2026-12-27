import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { startLocalSttModelServer } from './stt-model-server.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
// Keep the smoke test offline/deterministic: use the static manifest fallback.
process.env.VITE_SUPABASE_URL = '';
process.env.VITE_SUPABASE_ANON_KEY = '';
delete process.env.VITE_TINYASR_MODEL_BASE;
await import('../scripts/copy-mediapipe-assets.mjs');
await import('../scripts/copy-llm-assets.mjs');

const artifactsDir = resolve(root, 'test-artifacts');
mkdirSync(artifactsDir, { recursive: true });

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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function makeFakeCameraVideo() {
  const y4mPath = join(tmpdir(), 'avatar-lab-smoke-camera.y4m');
  try {
    // Stable centered face for the first 5 s (MediaPipe load + neutral
    // calibration), then move the face horizontally and vertically so the lab
    // can be checked for position-following eyes + slight head movement.
    const filter =
      "[0:v]scale=500:375:force_original_aspect_ratio=increase,crop=500:375[fg];" +
      "color=c=black:s=640x480:r=30:d=14[bg];" +
      "[bg][fg]overlay=x='70+if(lt(t,5),0,70*sin(2*PI*(t-5)/4))':y='52+if(lt(t,5),0,45*sin(2*PI*(t-5)/3.1))'[out]";
    execFileSync(
      'ffmpeg',
      [
        '-y', '-loglevel', 'error',
        '-stream_loop', '4', '-t', '14',
        '-i', resolve(root, 'tests/fixtures/face-clip-smile.mp4'),
        '-filter_complex', filter,
        '-map', '[out]',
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

function installFakeLlmWorker() {
  class FakeWorker {
    constructor(url) {
      this.url = String(url);
      this.onmessage = null;
      this.onerror = null;
      this.modelId = '';
      this.terminated = false;
    }
    emit(data) {
      if (!this.terminated) this.onmessage?.({ data });
    }
    postMessage(message) {
      if (this.terminated || !message) return;
      if (message.type === 'init') {
        this.modelId = message.modelId;
        setTimeout(() => this.emit({ type: 'progress', phase: 'download', loaded: 50, total: 100 }), 10);
        setTimeout(() => this.emit({ type: 'ready', modelId: message.modelId, backend: message.device }), 1200);
      } else if (message.type === 'generate') {
        const lastUser =
          [...(message.messages || [])].reverse().find((item) => item.role === 'user')?.content ?? '';
        const reply = `Mock ${this.modelId}: ${lastUser}`;
        this.emit({ type: 'delta', id: message.id, text: 'Mock ' });
        setTimeout(() => {
          this.emit({ type: 'delta', id: message.id, text: `${this.modelId}: ${lastUser}` });
          this.emit({ type: 'result', id: message.id, text: reply, tokens: 4, ms: 10 });
        }, 30);
      }
    }
    terminate() {
      this.terminated = true;
    }
  }
  Object.defineProperty(window, 'Worker', { configurable: true, writable: true, value: FakeWorker });
}

let previewServer;
let sttModelServer;
let browser;
let page;
let mobilePage;
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];

try {
  const fakeCamera = makeFakeCameraVideo();
  if (!fakeCamera) console.warn('[lab-smoke] ffmpeg not found; camera feed assertions will be skipped.');

  sttModelServer = await startLocalSttModelServer(root);
  if (sttModelServer) process.env.VITE_TINYASR_MODEL_BASE = sttModelServer.url;

  await build({ root, logLevel: 'warn' });
  previewServer = await preview({
    root,
    logLevel: 'warn',
    preview: { host: '127.0.0.1', port: 4180, strictPort: false },
  });
  const address = previewServer.httpServer.address();
  const port = address && typeof address === 'object' ? address.port : 4180;
  const baseUrl = `http://127.0.0.1:${port}`;

  const executablePath = findChromiumExecutable();
  const launchOptions = {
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
  };
  browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['camera', 'microphone'],
    locale: 'en-US',
  });
  page = await context.newPage();

  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    // MediaPipe/TFLite logs this informational line through console.error.
    if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
    consoleErrors.push(text);
  });
  page.on('requestfailed', (request) => {
    failedRequests.push(`${request.url()} — ${request.failure()?.errorText ?? 'failed'}`);
  });

  await page.goto(`${baseUrl}/gaussian-lab.html`, { waitUntil: 'domcontentloaded' });

  // 1. Lightweight default avatar bundle loads and renders.
  await page.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  const subtitle = await page.locator('#lab-subtitle').innerText();
  assert(subtitle.includes('LAM-20K'), `Unexpected lab subtitle: ${subtitle}`);
  assert((await page.locator('#lab-splats').innerText()).trim() === '20,018 splats', 'Splat count pill mismatch.');
  assert(await page.locator('#lab-preview').isHidden(), 'Camera preview should be hidden before starting the camera.');
  const labInfo = await page.evaluate(() => {
    const lab = window.__gaussianLab;
    const watermark = document.getElementById('lab-watermark');
    const disclosure = document.querySelector('.lab-disclosure');
    const noticesLink = disclosure?.querySelector('a');
    return {
      avatar: lab?.avatar,
      manifestSource: lab?.manifestSource,
      avatars: lab?.avatars,
      splats: lab?.renderer?.viewer?.gaussianSplatCount,
      rendererLoaded: Boolean(lab?.renderer),
      expressionChannels: Object.keys(lab?.getExpressionData() ?? {}).length,
      irisOcclusionLeft: lab?.renderer?.irisOcclusionConfig?.left_iris?.length ?? 0,
      irisOcclusionRight: lab?.renderer?.irisOcclusionConfig?.right_iris?.length ?? 0,
      targetFps: lab?.getRenderStats?.().targetFps ?? 0,
      ghost: lab?.getGhost?.() ?? null,
      fpsLabel: document.getElementById('lab-fps-btn')?.textContent?.trim() ?? '',
      fpsPressed: document.getElementById('lab-fps-btn')?.getAttribute('aria-pressed') ?? '',
      watermarkText: watermark?.textContent?.trim() ?? '',
      watermarkVisible: Boolean(watermark && !watermark.hidden && watermark.getBoundingClientRect().width > 0),
      disclosureText: disclosure?.textContent?.trim() ?? '',
      disclosureVisible: Boolean(disclosure && disclosure.getBoundingClientRect().width > 0),
      noticesHref: noticesLink?.getAttribute('href') ?? '',
    };
  });
  assert(labInfo.avatar === 'elf-me-01-refined', `Default avatar should be elf-me-01-refined, got ${labInfo.avatar}`);
  assert(labInfo.manifestSource === 'static', `Lab smoke should use the static manifest fallback, got ${labInfo.manifestSource}`);
  assert(
    Array.isArray(labInfo.avatars) && labInfo.avatars.length === 1 && labInfo.avatars[0].id === 'elf-me-01-refined',
    `Expected one manifest avatar (elf-me-01-refined), got ${JSON.stringify(labInfo.avatars)}`,
  );
  assert(labInfo.splats === 20018, `Expected 20,018 splats, got ${labInfo.splats}`);
  assert(labInfo.expressionChannels === 52, `Expected 52 ARKit channels, got ${labInfo.expressionChannels}`);
  assert(
    labInfo.irisOcclusionLeft > 0 && labInfo.irisOcclusionRight > 0,
    `Iris occlusion config missing, eyeballs will show through blinking lids: ${JSON.stringify(labInfo)}`,
  );
  assert(
    labInfo.ghost?.enabled === false &&
      labInfo.ghost?.transparency === 0 &&
      labInfo.ghost?.shaderInstalled === true,
    `Avatar ghost shader should be installed and disabled by default: ${JSON.stringify(labInfo.ghost)}`,
  );
  assert(
    labInfo.targetFps === 60 && labInfo.fpsLabel === '60 FPS' && labInfo.fpsPressed === 'false',
    `Default render cap should be 60 fps: ${JSON.stringify({ targetFps: labInfo.targetFps, fpsLabel: labInfo.fpsLabel, fpsPressed: labInfo.fpsPressed })}`,
  );
  await page.click('#lab-fps-btn');
  await page.waitForFunction(
    () => window.__gaussianLab?.getRenderStats?.().targetFps === 30,
    null,
    { timeout: 5000 },
  );
  const fps30 = await page.evaluate(() => ({
    label: document.getElementById('lab-fps-btn')?.textContent?.trim() ?? '',
    pressed: document.getElementById('lab-fps-btn')?.getAttribute('aria-pressed') ?? '',
  }));
  assert(fps30.label === '30 FPS' && fps30.pressed === 'true', `FPS toggle did not switch to 30: ${JSON.stringify(fps30)}`);
  await page.click('#lab-fps-btn');
  await page.waitForFunction(
    () => window.__gaussianLab?.getRenderStats?.().targetFps === 60,
    null,
    { timeout: 5000 },
  );
  assert(labInfo.watermarkText === 'AI Generated' && labInfo.watermarkVisible, `AI Generated badge missing: ${JSON.stringify(labInfo)}`);
  assert(
    labInfo.disclosureVisible && /Non-commercial/i.test(labInfo.disclosureText) && /AI-generated/i.test(labInfo.disclosureText),
    `Research disclosure missing: ${JSON.stringify(labInfo)}`,
  );
  assert(labInfo.noticesHref === './notices.html', `Notices link mismatch: ${labInfo.noticesHref}`);
  const noticesResponse = await page.request.get(`${baseUrl}/notices.html`);
  assert(noticesResponse.ok(), `notices.html failed to load: HTTP ${noticesResponse.status()}`);
  const noticesHtml = await noticesResponse.text();
  assert(
    noticesHtml.includes('CC BY-NC 4.0') &&
      noticesHtml.includes('Elf me 01') &&
      noticesHtml.includes('GPL-3.0-or-later') &&
      noticesHtml.includes('tinyasr/SOURCE.md'),
    'notices.html is missing licence, TinyASR source or avatar information.',
  );
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(artifactsDir, 'lab-desktop.png') });

  // 1b. Live on-device speech detection (TinyASR + required Silero VAD) with a
  // synthetic speech fake microphone. Requires the gitignored local models.
  assert((await page.locator('#lab-live-btn').innerText()).trim() === 'Live', 'Live button label mismatch.');
  assert(await page.locator('#lab-stt').isHidden(), 'Live speech panel should be hidden before Live is pressed.');
  if (sttModelServer) {
    await page.click('#lab-live-btn');
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(state?.ready && state?.active && !state.loading);
      },
      null,
      { timeout: 60000 },
    );
    assert(await page.locator('#lab-stt').isVisible(), 'Live speech panel should be visible while listening.');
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
    const sttInfo = await page.evaluate(() => ({
      state: window.__gaussianLab.getSttState(),
      panelHidden: document.getElementById('lab-stt')?.hidden,
      status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
      lang: document.getElementById('lab-stt-lang')?.textContent?.trim() ?? '',
      text: document.getElementById('lab-stt-text')?.textContent?.trim() ?? '',
      pressed: document.getElementById('lab-live-btn')?.getAttribute('aria-pressed') ?? '',
      speechClass: document.getElementById('lab-stt')?.classList.contains('is-speech') ?? false,
    }));
    assert(
      sttInfo.state.active && sttInfo.state.ready && !sttInfo.state.loading && !sttInfo.state.error,
      `Live STT state mismatch: ${JSON.stringify(sttInfo.state)}`,
    );
    assert(
      sttInfo.state.language === 'en' && sttInfo.state.languageP > 0 && /English/.test(sttInfo.lang),
      `Language detection state/label mismatch: ${JSON.stringify(sttInfo)}`,
    );
    assert(sttInfo.panelHidden === false, `Live speech panel should be visible: ${JSON.stringify(sttInfo)}`);
    assert(
      sttInfo.status === 'Speech detected' && /starlight|magic/i.test(sttInfo.text),
      `Live speech status/transcript mismatch: ${JSON.stringify(sttInfo)}`,
    );
    assert(sttInfo.pressed === 'true' && sttInfo.speechClass, `Live button/speech indicator mismatch: ${JSON.stringify(sttInfo)}`);
    assert(
      sttModelServer.requests.includes('silero_vad.onnx.gz'),
      `Silero VAD asset was not fetched before speech detection: ${JSON.stringify(sttModelServer.requests)}`,
    );
    assert(
      sttModelServer.requests.includes('tinylid.bin.gz'),
      `tinylid language detector asset was not fetched: ${JSON.stringify(sttModelServer.requests)}`,
    );
    assert(
      sttModelServer.requests.includes('en-ru-uk.tzf.gz'),
      `TinyASR model asset was not fetched: ${JSON.stringify(sttModelServer.requests)}`,
    );
    await page.screenshot({ path: join(artifactsDir, 'lab-live-stt.png') });
    await page.click('#lab-live-btn');
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(state && !state.active && !state.loading);
      },
      null,
      { timeout: 10000 },
    );
    const stoppedInfo = await page.evaluate(() => ({
      state: window.__gaussianLab.getSttState(),
      status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
      text: document.getElementById('lab-stt-text')?.textContent?.trim() ?? '',
      pressed: document.getElementById('lab-live-btn')?.getAttribute('aria-pressed') ?? '',
    }));
    assert(
      !stoppedInfo.state.active && !stoppedInfo.state.loading && !stoppedInfo.state.error && stoppedInfo.pressed === 'false',
      `Live STT did not stop cleanly: ${JSON.stringify(stoppedInfo)}`,
    );
    assert(
      stoppedInfo.status === 'Speech detected' && /starlight|magic/i.test(stoppedInfo.text),
      `Live STT stopped state mismatch: ${JSON.stringify(stoppedInfo)}`,
    );
    console.log('[lab-smoke] live STT detected speech with Silero VAD + TinyASR + tinylid.');

    // 1c. Auto language correction: start in Hungarian (browser locale hu-HU),
    // feed English speech, and verify tinylid switches to English and replays
    // the recorded audio so the transcript is corrected.
    sttModelServer.requests.length = 0;
    const autoContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['microphone'],
      locale: 'hu-HU',
    });
    const autoPage = await autoContext.newPage();
    autoPage.on('pageerror', (error) => pageErrors.push(`[stt-auto] ${error.message}`));
    autoPage.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
      consoleErrors.push(`[stt-auto] ${text}`);
    });
    autoPage.on('requestfailed', (request) => {
      failedRequests.push(`[stt-auto] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`);
    });
    await autoPage.goto(`${baseUrl}/gaussian-lab.html`, { waitUntil: 'domcontentloaded' });
    await autoPage.waitForFunction(
      () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await autoPage.click('#lab-live-btn');
    await autoPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(state?.ready && state?.active && !state.loading && state?.language === 'hu');
      },
      null,
      { timeout: 60000 },
    );
    const autoStart = await autoPage.evaluate(() => ({
      language: window.__gaussianLab.getSttState().language,
      lang: document.getElementById('lab-stt-lang')?.textContent?.trim() ?? '',
    }));
    assert(
      autoStart.language === 'hu' && /Magyar/.test(autoStart.lang),
      `Auto STT should start in the browser language (hu): ${JSON.stringify(autoStart)}`,
    );
    await autoPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return (
          state?.language === 'en' &&
          (state?.languageP ?? 0) > 0 &&
          /starlight|magic/i.test(document.getElementById('lab-stt-text')?.textContent ?? '')
        );
      },
      null,
      { timeout: 60000 },
    );
    const autoResult = await autoPage.evaluate(() => ({
      state: window.__gaussianLab.getSttState(),
      status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
      lang: document.getElementById('lab-stt-lang')?.textContent?.trim() ?? '',
      text: document.getElementById('lab-stt-text')?.textContent?.trim() ?? '',
    }));
    assert(
      autoResult.state.language === 'en' && autoResult.state.languageP > 0 && /English/.test(autoResult.lang),
      `Language auto-correction did not switch to English: ${JSON.stringify(autoResult)}`,
    );
    assert(
      autoResult.status === 'Speech detected' && /starlight|magic/i.test(autoResult.text),
      `Replayed transcript was not corrected after language switch: ${JSON.stringify(autoResult)}`,
    );
    for (const file of ['tinylid.bin.gz', 'hu-fi-et.tzf.gz', 'en-ru-uk.tzf.gz']) {
      assert(
        sttModelServer.requests.includes(file),
        `Auto STT did not fetch ${file}: ${JSON.stringify(sttModelServer.requests)}`,
      );
    }
    await autoPage.screenshot({ path: join(artifactsDir, 'lab-live-stt-auto.png') });
    await autoPage.click('#lab-live-btn');
    await autoPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(state && !state.active && !state.loading);
      },
      null,
      { timeout: 10000 },
    );
    await autoContext.close();
    console.log('[lab-smoke] auto language detection corrected hu -> en by replaying history.');
  } else {
    console.warn('[lab-smoke] local TinyASR models not found under my_avatars/tinyasr; live STT assertions skipped.');
  }

  // 1d. Local LLM chat: deterministic mock worker for the panel, model
  // selection, progress, streaming reply and unload; WebGPU primary and
  // WASM/no-WebGPU fallback paths.
  // Primary WebGPU path (mock hardware adapter + mock worker).
  const llmWebGpuContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
  });
  await llmWebGpuContext.addInitScript(() => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: {
        requestAdapter: async () => ({
          info: { isFallbackAdapter: false },
          features: { has: (name) => name === 'shader-f16' },
        }),
      },
    });
  });
  const llmWebGpuPage = await llmWebGpuContext.newPage();
  llmWebGpuPage.on('pageerror', (error) => pageErrors.push(`[llm-webgpu] ${error.message}`));
  llmWebGpuPage.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`[llm-webgpu] ${message.text()}`);
  });
  llmWebGpuPage.on('requestfailed', (request) =>
    failedRequests.push(`[llm-webgpu] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
  );
  await llmWebGpuPage.goto(`${baseUrl}/gaussian-lab.html`, { waitUntil: 'domcontentloaded' });
  await llmWebGpuPage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  await llmWebGpuPage.evaluate(installFakeLlmWorker);
  assert(await llmWebGpuPage.locator('#lab-llm').isHidden(), 'Local LLM panel should start hidden.');
  assert((await llmWebGpuPage.locator('#lab-llm-btn').innerText()).trim() === 'Chat', 'Local LLM button label mismatch.');
  await llmWebGpuPage.click('#lab-llm-btn');
  await llmWebGpuPage.waitForFunction(() => window.__gaussianLab?.getLlmState?.().hasWebGpu === true);
  const llmOptions = await llmWebGpuPage.locator('#lab-llm-model option').evaluateAll((options) =>
    options.map((option) => ({ value: option.value, label: option.textContent?.trim() ?? '' })),
  );
  assert(
    llmOptions.map((option) => option.value).join(',') === 'lfm3-1.7b,lfm2.5-1.2b,lfm2.5-350m' &&
      llmOptions[0].label.includes('LFM3-1.7B') &&
      llmOptions[1].label.includes('LFM2.5-1.2B') &&
      llmOptions[2].label.includes('LFM2.5-350M'),
    `Local LLM model options mismatch: ${JSON.stringify(llmOptions)}`,
  );
  const llmInitial = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    selected: document.getElementById('lab-llm-model')?.value,
    loadText: document.getElementById('lab-llm-load-btn')?.textContent?.trim(),
    inputDisabled: document.getElementById('lab-llm-input')?.disabled,
    sendDisabled: document.getElementById('lab-llm-send-btn')?.disabled,
    panelVisible: !document.getElementById('lab-llm')?.hidden,
    pressed: document.getElementById('lab-llm-btn')?.getAttribute('aria-pressed'),
  }));
  assert(
    llmInitial.panelVisible && llmInitial.pressed === 'true' &&
      llmInitial.state.modelId === 'lfm3-1.7b' && llmInitial.selected === 'lfm3-1.7b' &&
      llmInitial.loadText === 'Load' && llmInitial.inputDisabled === true && llmInitial.sendDisabled === true,
    `Local LLM initial WebGPU state mismatch: ${JSON.stringify(llmInitial)}`,
  );
  await llmWebGpuPage.click('#lab-llm-load-btn');
  await llmWebGpuPage.waitForFunction(
    () => /Downloading LFM3-1\.7B.*50%/.test(document.getElementById('lab-llm-status')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  const llmProgress = await llmWebGpuPage.evaluate(() => ({
    status: document.getElementById('lab-llm-status')?.textContent ?? '',
    width: document.getElementById('lab-llm-progress-bar')?.style.width ?? '',
    loadText: document.getElementById('lab-llm-load-btn')?.textContent?.trim(),
    state: window.__gaussianLab.getLlmState(),
  }));
  assert(
    llmProgress.state.loading && llmProgress.status.includes('Downloading LFM3-1.7B') &&
      llmProgress.width === '50%' && llmProgress.loadText === 'Cancel',
    `Local LLM loading/progress state mismatch: ${JSON.stringify(llmProgress)}`,
  );
  await llmWebGpuPage.waitForFunction(() => window.__gaussianLab?.getLlmState?.().loaded === true);
  const llmLoaded = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    status: document.getElementById('lab-llm-status')?.textContent ?? '',
    loadText: document.getElementById('lab-llm-load-btn')?.textContent?.trim(),
    inputDisabled: document.getElementById('lab-llm-input')?.disabled,
    sendDisabled: document.getElementById('lab-llm-send-btn')?.disabled,
    log: document.getElementById('lab-llm-log')?.textContent ?? '',
  }));
  assert(
    llmLoaded.state.loaded && llmLoaded.state.backend === 'webgpu' &&
      llmLoaded.state.activeModelId === 'lfm3-1.7b' &&
      llmLoaded.status.includes('Ready') && llmLoaded.loadText === 'Unload' &&
      llmLoaded.inputDisabled === false && llmLoaded.sendDisabled === false &&
      llmLoaded.log.includes('LFM3-1.7B'),
    `Local LLM loaded state mismatch: ${JSON.stringify(llmLoaded)}`,
  );
  await llmWebGpuPage.fill('#lab-llm-input', 'Hello test');
  await llmWebGpuPage.click('#lab-llm-send-btn');
  await llmWebGpuPage.waitForFunction(
    () =>
      window.__gaussianLab?.getLlmState?.().messages.some(
        (message) => message.role === 'assistant' && message.content.includes('Mock lfm3-1.7b: Hello test'),
      ),
    null,
    { timeout: 5000 },
  );
  const llmReply = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    messages: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => ({
      className: el.className,
      text: el.textContent ?? '',
    })),
  }));
  assert(
    llmReply.state.messages.length === 2 &&
      llmReply.state.messages[0].role === 'user' && llmReply.state.messages[0].content === 'Hello test' &&
      llmReply.state.messages[1].role === 'assistant' &&
      llmReply.state.messages[1].content === 'Mock lfm3-1.7b: Hello test' &&
      !llmReply.state.generating &&
      llmReply.messages.length === 2 &&
      llmReply.messages[1].className.includes('is-assistant'),
    `Local LLM streaming reply mismatch: ${JSON.stringify(llmReply)}`,
  );
  await llmWebGpuPage.screenshot({ path: join(artifactsDir, 'lab-llm.png') });
  await llmWebGpuPage.click('#lab-llm-load-btn');
  await llmWebGpuPage.waitForFunction(() => window.__gaussianLab?.getLlmState?.().loaded === false);
  const llmUnloaded = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    loadText: document.getElementById('lab-llm-load-btn')?.textContent?.trim(),
    inputDisabled: document.getElementById('lab-llm-input')?.disabled,
    selectDisabled: document.getElementById('lab-llm-model')?.disabled,
  }));
  assert(
    !llmUnloaded.state.loaded && llmUnloaded.loadText === 'Load' &&
      llmUnloaded.inputDisabled === true && llmUnloaded.selectDisabled === false,
    `Local LLM unload state mismatch: ${JSON.stringify(llmUnloaded)}`,
  );
  await llmWebGpuContext.close();

  // No-WebGPU fallback path: default model becomes LFM2.5-350M on WASM and
  // also loads/replies through the mock worker.
  const llmWasmContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
  });
  const llmWasmPage = await llmWasmContext.newPage();
  llmWasmPage.on('pageerror', (error) => pageErrors.push(`[llm-wasm] ${error.message}`));
  llmWasmPage.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`[llm-wasm] ${message.text()}`);
  });
  llmWasmPage.on('requestfailed', (request) =>
    failedRequests.push(`[llm-wasm] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
  );
  await llmWasmPage.goto(`${baseUrl}/gaussian-lab.html?llmBackend=wasm`, { waitUntil: 'domcontentloaded' });
  await llmWasmPage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  await llmWasmPage.evaluate(installFakeLlmWorker);
  await llmWasmPage.click('#lab-llm-btn');
  await llmWasmPage.waitForFunction(() => window.__gaussianLab?.getLlmState?.().hasWebGpu === false);
  const llmFallback = await llmWasmPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    selected: document.getElementById('lab-llm-model')?.value,
    status: document.getElementById('lab-llm-status')?.textContent ?? '',
  }));
  assert(
    llmFallback.state.modelId === 'lfm2.5-350m' && llmFallback.selected === 'lfm2.5-350m' &&
      /Model loads from Hugging Face/.test(llmFallback.status),
    `No-WebGPU local LLM fallback selection mismatch: ${JSON.stringify(llmFallback)}`,
  );
  await llmWasmPage.click('#lab-llm-load-btn');
  await llmWasmPage.waitForFunction(() => window.__gaussianLab?.getLlmState?.().loaded === true);
  const llmFallbackLoaded = await llmWasmPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    status: document.getElementById('lab-llm-status')?.textContent ?? '',
  }));
  assert(
    llmFallbackLoaded.state.activeModelId === 'lfm2.5-350m' &&
      llmFallbackLoaded.state.backend === 'wasm' &&
      llmFallbackLoaded.status.includes('LFM2.5-350M') && llmFallbackLoaded.status.includes('WASM'),
    `No-WebGPU local LLM fallback load mismatch: ${JSON.stringify(llmFallbackLoaded)}`,
  );
  await llmWasmPage.fill('#lab-llm-input', 'Fallback');
  await llmWasmPage.click('#lab-llm-send-btn');
  await llmWasmPage.waitForFunction(
    () =>
      window.__gaussianLab?.getLlmState?.().messages.some(
        (message) => message.role === 'assistant' && message.content.includes('Mock lfm2.5-350m: Fallback'),
      ),
    null,
    { timeout: 5000 },
  );
  await llmWasmPage.screenshot({ path: join(artifactsDir, 'lab-llm-fallback.png') });
  await llmWasmContext.close();
  console.log('[lab-smoke] local LLM panel works with mocked WebGPU and WASM fallback workers.');

  // 2. Smile button drives real ARKit smile blendshapes.
  await page.click('#lab-smile-btn');
  await page.waitForFunction(
    () => (window.__gaussianLab?.getExpressionData().mouthSmileLeft ?? 0) > 0.95,
    null,
    { timeout: 10000 },
  );
  assert((await page.locator('#lab-smile-btn').getAttribute('aria-pressed')) === 'true', 'Smile toggle did not turn on.');
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(artifactsDir, 'lab-smile.png') });
  await page.click('#lab-smile-btn');
  await page.waitForFunction(
    () => (window.__gaussianLab?.getExpressionData().mouthSmileLeft ?? 1) < 0.12,
    null,
    { timeout: 8000 },
  );

  // 3. Talk button drives jaw/mouth blendshapes and switches the rig to Responding.
  await page.click('#lab-talk-btn');
  await page.waitForFunction(
    () => {
      const lab = window.__gaussianLab;
      return (lab?.getExpressionData().jawOpen ?? 0) > 0.12 && lab?.renderer?.getChatState?.() === 'Responding';
    },
    null,
    { timeout: 10000 },
  );
  await page.screenshot({ path: join(artifactsDir, 'lab-talk.png') });
  await page.click('#lab-talk-btn');
  await page.waitForFunction(
    () => {
      const lab = window.__gaussianLab;
      return (lab?.getExpressionData().jawOpen ?? 1) < 0.1 && lab?.renderer?.getChatState?.() === 'Idle';
    },
    null,
    { timeout: 8000 },
  );

  // 4. Blink button produces a blink pulse.
  await page.click('#lab-blink-btn');
  await page.waitForFunction(
    () => (window.__gaussianLab?.getExpressionData().eyeBlinkLeft ?? 0) > 0.15,
    null,
    { timeout: 8000 },
  );

  // 5. Drag turns only the head (camera/body stay stationary); wheel zoom and
  // Reset view still work.
  const cameraState = () => page.evaluate(() => {
    const viewer = window.__gaussianLab.renderer.viewer;
    return {
      position: viewer.camera.position.toArray(),
      target: window.__gaussianLab.controls.target.toArray(),
    };
  });
  const beforeDrag = await cameraState();
  const headBefore = await page.evaluate(() => window.__gaussianLab.getHeadRotation());
  await page.mouse.move(640, 360);
  await page.mouse.down();
  await page.mouse.move(790, 410, { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction(
    () => {
      const head = window.__gaussianLab?.getHeadRotation?.();
      return head && head.targetYaw > 0.3 && head.targetPitch > 0.08;
    },
    null,
    { timeout: 5000 },
  );
  await page.waitForFunction(
    () => {
      const pose = window.__gaussianLab?.getNeckPose?.();
      return pose && pose.head && pose.head[1] > 0.14;
    },
    null,
    { timeout: 5000 },
  );
  const afterDrag = await cameraState();
  const headAfter = await page.evaluate(() => ({
    rotation: window.__gaussianLab.getHeadRotation(),
    pose: window.__gaussianLab.getNeckPose(),
  }));
  assert(
    Math.abs(headBefore.yaw) < 0.001 && Math.abs(headBefore.pitch) < 0.001,
    `Head should start neutral before drag: ${JSON.stringify(headBefore)}`,
  );
  assert(
    Math.abs(afterDrag.position[0] - beforeDrag.position[0]) < 0.002 &&
      Math.abs(afterDrag.position[1] - beforeDrag.position[1]) < 0.002 &&
      Math.abs(afterDrag.position[2] - beforeDrag.position[2]) < 0.002,
    `Dragging on the main page must keep the camera/body stationary: ${JSON.stringify({ beforeDrag, afterDrag })}`,
  );
  assert(
    Math.abs(afterDrag.target[0] - beforeDrag.target[0]) < 0.002 &&
      Math.abs(afterDrag.target[1] - beforeDrag.target[1]) < 0.002 &&
      Math.abs(afterDrag.target[2] - beforeDrag.target[2]) < 0.002,
    `Head drag should not orbit the camera target: ${JSON.stringify({ beforeDrag, afterDrag })}`,
  );
  assert(
    headAfter.rotation.yaw > 0.2 && headAfter.rotation.pitch > 0.05,
    `Head drag did not turn the head: ${JSON.stringify(headAfter.rotation)}`,
  );
  assert(
    Array.isArray(headAfter.pose?.head) && headAfter.pose.head[1] > 0.14,
    `Head drag did not drive the neck/head pose: ${JSON.stringify(headAfter.pose)}`,
  );
  await page.screenshot({ path: join(artifactsDir, 'lab-head-turn.png') });

  await page.mouse.move(640, 360);
  await page.mouse.wheel(0, -320);
  await page.waitForTimeout(700);
  const afterZoom = await cameraState();
  assert(afterZoom.position[2] < beforeDrag.position[2] - 0.02, 'Wheel zoom did not move the camera closer.');
  await page.click('#lab-reset-btn');
  await page.waitForTimeout(700);
  const afterReset = await cameraState();
  const resetHead = await page.evaluate(() => window.__gaussianLab.getHeadRotation());
  assert(
    Math.abs(afterReset.position[0]) < 0.08 && Math.abs(afterReset.position[2] - 0.62) < 0.08,
    `Reset view did not restore the camera: ${JSON.stringify(afterReset.position)}`,
  );
  assert(
    Math.abs(resetHead.yaw) < 0.01 && Math.abs(resetHead.pitch) < 0.01 &&
      Math.abs(resetHead.targetYaw) < 0.01 && Math.abs(resetHead.targetPitch) < 0.01,
    `Reset view did not reset the head turn: ${JSON.stringify(resetHead)}`,
  );

  // 6. Main page exposes avatar interaction only — no background/lighting
  // scene-editing controls. Presets still drive rendering internally.
  const bgState = () => page.evaluate(() => window.__gaussianLab.getBackground());
  const lightState = () => page.evaluate(() => window.__gaussianLab.getLighting());
  const sceneControls = await page.evaluate(() => ({
    removedIds: [
      'lab-bg-btn',
      'lab-bg-panel',
      'lab-bg-file',
      'lab-bg-tabs',
      'lab-light-btn',
      'lab-light-panel',
      'lab-light-color',
    ].filter((id) => document.getElementById(id) !== null),
    dockLabels: Array.from(document.querySelectorAll('.lab-dock button')).map((button) => button.textContent?.trim() ?? ''),
  }));
  assert(
    sceneControls.removedIds.length === 0,
    `Main page should not contain background/lighting editor controls: ${sceneControls.removedIds.join(', ')}`,
  );
  assert(
    !sceneControls.dockLabels.some((label) => /lighting|background/i.test(label)),
    `Main page dock should not offer scene editing: ${JSON.stringify(sceneControls.dockLabels)}`,
  );
  const initialBg = await bgState();
  const initialLighting = await lightState();
  assert(
    initialBg.mode === 'studio' && !initialBg.hasSceneBackground,
    `Default Studio background state mismatch: ${JSON.stringify(initialBg)}`,
  );
  assert(
    initialLighting.color.toLowerCase() === '#fff4e6' &&
      Math.abs(initialLighting.intensity - 0.28) < 0.01 &&
      Math.abs(initialLighting.brightness - 1) < 0.01 &&
      initialLighting.shaderLighting === true,
    `Default lighting state mismatch: ${JSON.stringify(initialLighting)}`,
  );
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(artifactsDir, 'lab-main.png') });

  // 7. Camera face-position following (eyes + slight head) using Track face.
  if (fakeCamera) {
    await page.click('#lab-track-face-btn');
    await page.waitForFunction(
      () => /Camera following your face/.test(document.querySelector('#lab-status')?.textContent ?? ''),
      null,
      { timeout: 45000 },
    );
    assert(await page.locator('#lab-preview').isVisible(), 'Camera preview should be visible while tracking.');
    assert((await page.locator('#lab-preview-state').innerText()).trim() === 'Tracking', 'Preview should report Tracking.');
    const trackingState = () => page.evaluate(() => window.__gaussianLab.getTrackingState());
    const tracking = await page.evaluate(() => {
      const lab = window.__gaussianLab;
      const weights = lab.getExpressionData();
      const maxSmile = Math.max(weights.mouthSmileLeft ?? 0, weights.mouthSmileRight ?? 0);
      return {
        tracking: lab.isTracking(),
        state: lab.getTrackingState(),
        maxSmile,
        pose: lab.getNeckPose(),
        recenterDisabled: document.getElementById('lab-recenter-btn')?.disabled,
      };
    });
    assert(tracking.tracking === true && tracking.state.tracking === true, 'Lab did not report active camera tracking.');
    assert(tracking.state.faceDetected && tracking.state.faceSampleValid, `Face position not tracked: ${JSON.stringify(tracking.state)}`);
    assert(tracking.state.recenterEnabled === true && tracking.recenterDisabled === false, 'Recenter should be enabled while tracking.');
    assert(tracking.maxSmile < 0.05, `Camera should not copy facial expressions; maxSmile=${tracking.maxSmile}`);
    assert(tracking.pose && Array.isArray(tracking.pose.head), 'Neck pose was not driven while tracking.');
    assert(
      Math.abs(tracking.state.face.x - tracking.state.baseline.x) < 0.08 &&
        Math.abs(tracking.state.face.y - tracking.state.baseline.y) < 0.08,
      `Neutral face position drifted: ${JSON.stringify(tracking.state)}`,
    );

    // The fake feed starts centered, then moves the face around the frame.
    // Capture the state inside the predicate so smoothing lag cannot flip the
    // sign between waitForFunction resolving and the next evaluate().
    const yawHandle = await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getTrackingState?.();
        if (!state) return false;
        const aligned =
          Math.abs(state.offset.x) > 0.04 &&
          Math.abs(state.gaze.yawDeg) > 1.5 &&
          Math.abs(state.head.yaw) > 0.001 &&
          Math.sign(state.gaze.yawDeg) === Math.sign(state.offset.x) &&
          Math.sign(state.head.yaw) === Math.sign(state.offset.x);
        return aligned ? state : false;
      },
      null,
      { timeout: 15000 },
    );
    const yawState = await yawHandle.jsonValue();
    assert(
      Math.sign(yawState.gaze.yawDeg) === Math.sign(yawState.offset.x) &&
        Math.sign(yawState.head.yaw) === Math.sign(yawState.offset.x) &&
        Math.abs(yawState.head.yaw) > 0.001,
      `Horizontal follow direction mismatch: ${JSON.stringify(yawState)}`,
    );
    const pitchHandle = await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getTrackingState?.();
        if (!state) return false;
        const aligned =
          Math.abs(state.offset.y) > 0.03 &&
          Math.abs(state.gaze.pitchDeg) > 0.6 &&
          Math.sign(state.gaze.pitchDeg) === -Math.sign(state.offset.y) &&
          Math.sign(state.head.pitch) === Math.sign(state.offset.y);
        return aligned ? state : false;
      },
      null,
      { timeout: 15000 },
    );
    const pitchState = await pitchHandle.jsonValue();
    assert(
      Math.sign(pitchState.gaze.pitchDeg) === -Math.sign(pitchState.offset.y) &&
        Math.sign(pitchState.head.pitch) === Math.sign(pitchState.offset.y),
      `Vertical follow direction mismatch: ${JSON.stringify(pitchState)}`,
    );
    await page.screenshot({ path: join(artifactsDir, 'lab-follow.png') });

    // Recenter sets the current face position as the new neutral center.
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getTrackingState?.();
        return state && (Math.abs(state.offset.x) > 0.04 || Math.abs(state.offset.y) > 0.04);
      },
      null,
      { timeout: 15000 },
    );
    const recenterResult = await page.evaluate(async () => {
      const lab = window.__gaussianLab;
      const clickNow = () => {
        const before = lab.getTrackingState();
        document.getElementById('lab-recenter-btn').click();
        const after = lab.getTrackingState();
        return { before, after };
      };
      // Click on a frame where the moving face is clearly off-neutral so the
      // baseline shift is deterministic (the synthetic feed keeps moving).
      for (let i = 0; i < 360; i += 1) {
        const state = lab?.getTrackingState?.();
        if (state && (Math.abs(state.offset.x) > 0.04 || Math.abs(state.offset.y) > 0.04)) {
          return clickNow();
        }
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return clickNow();
    });
    const { before: beforeRecenter, after: afterRecenter } = recenterResult;
    assert(
      Math.abs(afterRecenter.baseline.x - beforeRecenter.face.x) < 0.001 &&
        Math.abs(afterRecenter.baseline.y - beforeRecenter.face.y) < 0.001 &&
        Math.abs(afterRecenter.offset.x) < 0.001 &&
        Math.abs(afterRecenter.offset.y) < 0.001,
      `Recenter did not update the neutral position: before=${JSON.stringify(beforeRecenter)} after=${JSON.stringify(afterRecenter)}`,
    );
    assert(
      Math.abs(afterRecenter.baseline.x - beforeRecenter.baseline.x) > 0.01 ||
        Math.abs(afterRecenter.baseline.y - beforeRecenter.baseline.y) > 0.01,
      `Recenter baseline did not move from the old neutral: ${JSON.stringify(recenterResult)}`,
    );
    await page.waitForFunction(
      () => /recentered/.test(document.querySelector('#lab-status')?.textContent ?? ''),
      null,
      { timeout: 3000 },
    );

    // Manual expressions still work while the camera follows the face.
    await page.click('#lab-smile-btn');
    await page.waitForFunction(
      () => (window.__gaussianLab?.getExpressionData().mouthSmileLeft ?? 0) > 0.9,
      null,
      { timeout: 10000 },
    );
    await page.click('#lab-smile-btn');
    await page.waitForFunction(
      () => (window.__gaussianLab?.getExpressionData().mouthSmileLeft ?? 1) < 0.12,
      null,
      { timeout: 8000 },
    );

    // Copy face emotion is an independent toggle sharing the same camera.
    await page.click('#lab-copy-emotion-btn');
    const copiedEmotion = await page.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const state = lab?.getTrackingState?.();
        if (!state?.emotionActive) return false;
        const weights = lab.getExpressionData();
        const names = [
          'mouthSmileLeft', 'mouthSmileRight', 'mouthFrownLeft', 'mouthFrownRight',
          'eyeBlinkLeft', 'eyeBlinkRight', 'jawOpen', 'browInnerUp',
          'eyeSquintLeft', 'eyeSquintRight', 'mouthPucker', 'mouthStretchLeft', 'mouthStretchRight',
        ];
        const max = Math.max(...names.map((name) => weights[name] ?? 0));
        return max > 0.08 ? { max, state } : false;
      },
      null,
      { timeout: 10000 },
    );
    const copiedState = await copiedEmotion.jsonValue();
    assert(copiedState.state.trackFace && copiedState.state.copyEmotion, 'Both camera toggles should stay active.');
    const gazeBypass = await page.evaluate(() => window.__gaussianLab.renderer.getGazeOffset?.() === null);
    assert(gazeBypass, 'Renderer look-at should yield to copied eyeLook channels while Copy face emotion is active.');
    assert(
      Number.isFinite(copiedState.state.pose?.roll) && Number.isFinite(copiedState.state.copyHead?.yaw),
      `Head pose copy state missing: ${JSON.stringify(copiedState.state)}`,
    );
    assert(
      (await page.locator('#lab-track-face-btn').getAttribute('aria-pressed')) === 'true' &&
        (await page.locator('#lab-copy-emotion-btn').getAttribute('aria-pressed')) === 'true',
      'Camera toggle buttons should report pressed state.',
    );
    assert(await page.locator('#lab-preview').isVisible(), 'Camera preview should stay visible while copying expressions.');

    // Turning Track face off keeps the shared camera alive for Copy face emotion.
    await page.click('#lab-track-face-btn');
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getTrackingState?.();
        return state && !state.trackFace && state.cameraOn && state.copyEmotion;
      },
      null,
      { timeout: 5000 },
    );
    const emotionOnly = await page.evaluate(() => ({
      tracking: window.__gaussianLab.isTracking(),
      copying: window.__gaussianLab.isCopyingEmotion(),
      state: window.__gaussianLab.getTrackingState(),
      recenterDisabled: document.getElementById('lab-recenter-btn')?.disabled,
    }));
    assert(!emotionOnly.tracking && emotionOnly.state.trackFace === false, 'Track face should turn off independently.');
    assert(emotionOnly.copying && emotionOnly.state.emotionActive, 'Copy face emotion should keep running without Track face.');
    assert(emotionOnly.recenterDisabled === true, 'Recenter should be disabled when only Copy face emotion is on.');
    assert(await page.locator('#lab-preview').isVisible(), 'Camera preview should remain visible for Copy face emotion.');

    // Turning the second toggle off stops the shared camera.
    await page.click('#lab-copy-emotion-btn');
    await page.waitForFunction(
      () => document.querySelector('#lab-preview')?.hasAttribute('hidden') === true,
      null,
      { timeout: 5000 },
    );
    const stopped = await page.evaluate(() => ({
      tracking: window.__gaussianLab.isTracking(),
      copying: window.__gaussianLab.isCopyingEmotion(),
      recenterDisabled: document.getElementById('lab-recenter-btn')?.disabled,
      state: window.__gaussianLab.getTrackingState(),
    }));
    assert(!stopped.tracking && stopped.state.tracking === false, 'Tracking should stop after turning off both camera toggles.');
    assert(!stopped.copying && stopped.state.copyEmotion === false && !stopped.state.cameraOn, 'Camera should stop after both toggles are off.');
    assert(stopped.recenterDisabled === true && stopped.state.recenterEnabled === false, 'Recenter should be disabled after camera stops.');
    console.log(
      `[lab-smoke] face follow active; yaw=${yawState.gaze.yawDeg.toFixed(1)}° pitch=${pitchState.gaze.pitchDeg.toFixed(1)}°; emotion copy max=${copiedState.max.toFixed(2)}`,
    );
  }

  // 8. Unknown ?avatar= ids fall back to the manifest default (only one avatar is published).
  const fallbackPage = await context.newPage();
  fallbackPage.on('pageerror', (error) => pageErrors.push(`[fallback] ${error.message}`));
  await fallbackPage.goto(`${baseUrl}/gaussian-lab.html?avatar=not-a-real-avatar`, { waitUntil: 'domcontentloaded' });
  await fallbackPage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  const fallbackInfo = await fallbackPage.evaluate(() => ({
    avatar: window.__gaussianLab?.avatar,
    splats: window.__gaussianLab?.renderer?.viewer?.gaussianSplatCount,
  }));
  assert(
    fallbackInfo.avatar === 'elf-me-01-refined' && fallbackInfo.splats === 20018,
    `Unknown avatar did not fall back to default: ${JSON.stringify(fallbackInfo)}`,
  );
  await fallbackPage.close();

  // 9. Mobile layout fits without horizontal overflow.
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  mobilePage = await mobileContext.newPage();
  mobilePage.on('pageerror', (error) => pageErrors.push(`[mobile] ${error.message}`));
  await mobilePage.goto(`${baseUrl}/gaussian-lab.html`, { waitUntil: 'domcontentloaded' });
  await mobilePage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  await mobilePage.waitForTimeout(1000);
  const mobileLayout = await mobilePage.evaluate(() => {
    const watermark = document.getElementById('lab-watermark');
    const disclosure = document.querySelector('.lab-disclosure');
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      dockWidth: document.querySelector('.lab-dock')?.getBoundingClientRect().width ?? 0,
      watermarkVisible: Boolean(watermark && !watermark.hidden && watermark.getBoundingClientRect().width > 0),
      disclosureVisible: Boolean(disclosure && disclosure.getBoundingClientRect().width > 0),
    };
  });
  assert(
    mobileLayout.scrollWidth <= mobileLayout.innerWidth + 1,
    `Mobile layout overflows horizontally: ${JSON.stringify(mobileLayout)}`,
  );
  assert(mobileLayout.dockWidth <= mobileLayout.innerWidth, 'Mobile control dock is wider than the viewport.');
  assert(mobileLayout.watermarkVisible, 'AI Generated badge should stay visible on mobile.');
  assert(mobileLayout.disclosureVisible, 'Non-commercial disclosure should stay visible on mobile.');
  await mobilePage.screenshot({ path: join(artifactsDir, 'lab-mobile.png') });

  assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(' | ')}`);
  assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`);
  assert(failedRequests.length === 0, `Failed requests: ${failedRequests.join(' | ')}`);

  console.log('[lab-smoke] PASS — elf-me-01-refined 20k splats, manifest, notices/watermark, clean main page (no scene editor controls), buttons, live speech detection + auto language correction, local LLM chat mock, head-turn drag (camera fixed), wheel zoom, reset, face-follow tracking + recenter, mobile layout.');
} catch (error) {
  if (page) {
    try {
      await page.screenshot({ path: join(artifactsDir, 'lab-failure.png') });
    } catch {
      // Ignore screenshot errors during failure handling.
    }
  }
  console.error('[lab-smoke] FAIL —', error instanceof Error ? error.message : error);
  if (pageErrors.length) console.error('[lab-smoke] page errors:', pageErrors);
  if (consoleErrors.length) console.error('[lab-smoke] console errors:', consoleErrors);
  if (failedRequests.length) console.error('[lab-smoke] failed requests:', failedRequests);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await previewServer?.close().catch(() => {});
  await sttModelServer?.close().catch(() => {});
}
