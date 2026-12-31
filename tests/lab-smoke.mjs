import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { startLocalSttModelServer } from './stt-model-server.mjs';
import { installFakeLabWorkers } from './fake-workers.mjs';
import { installControlledMic } from './controlled-mic.mjs';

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
      '--autoplay-policy=no-user-gesture-required',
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

  await page.goto(`${baseUrl}/gaussian-lab.html?bargeIn=0`, { waitUntil: 'domcontentloaded' });

  // 1. Lightweight default avatar bundle loads and renders.
  await page.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  const subtitle = await page.locator('#lab-subtitle').innerText();
  assert(subtitle.includes('LAM-20K'), `Unexpected lab subtitle: ${subtitle}`);
  assert((await page.locator('#lab-splats').count()) === 0, 'Splat count pill should be removed from the top-right area.');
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
      renderStats: lab?.getRenderStats?.() ?? null,
      perfStats: lab?.getPerfStats?.() ?? null,
      shellCulling: lab?.getShellCulling?.() ?? null,
      ghost: lab?.getGhost?.() ?? null,
      fpsLabel: document.getElementById('lab-fps-btn')?.textContent?.trim() ?? '',
      fpsPressed: document.getElementById('lab-fps-btn')?.getAttribute('aria-pressed') ?? '',
      watermarkText: watermark?.textContent?.trim() ?? '',
      watermarkVisible: Boolean(watermark && !watermark.hidden && watermark.getBoundingClientRect().width > 0),
      disclosureText: disclosure?.textContent?.trim() ?? '',
      disclosureVisible: Boolean(disclosure && disclosure.getBoundingClientRect().width > 0),
      noticesHref: noticesLink?.getAttribute('href') ?? '',
      talkText: lab?.getTtsState?.().text ?? '',
    };
  });
  assert(labInfo.avatar === 'elf-me-01-refined', `Default avatar should be elf-me-01-refined, got ${labInfo.avatar}`);
  assert(
    labInfo.talkText === "Hello! It's good to see you. How can I help you today?" &&
      !/magic|starlight|forest|elf/i.test(labInfo.talkText),
    `Default Talk text should be avatar-neutral, got ${JSON.stringify(labInfo.talkText)}`,
  );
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
  assert(
    labInfo.renderStats?.mode === 'idle' &&
      labInfo.renderStats?.effectiveFps === 24 &&
      labInfo.renderStats?.idleFps === 24 &&
      typeof labInfo.perfStats?.frameIntervalP95Ms === 'number' &&
      typeof labInfo.perfStats?.longTasks5s === 'number',
    `Adaptive idle rendering / perf stats mismatch: ${JSON.stringify({ renderStats: labInfo.renderStats, perfStats: labInfo.perfStats })}`,
  );
  assert(
    labInfo.shellCulling?.shaderInstalled === true &&
      labInfo.shellCulling?.enabled === false &&
      labInfo.shellCulling?.threshold === -1,
    `Shell culling should be installed but off by default: ${JSON.stringify(labInfo.shellCulling)}`,
  );
  const shellEnabled = await page.evaluate(() => window.__gaussianLab.setShellCulling(-0.5));
  assert(
    shellEnabled.enabled === true && shellEnabled.threshold === -0.5,
    `Shell culling enable/API mismatch: ${JSON.stringify(shellEnabled)}`,
  );
  await page.evaluate(() => window.__gaussianLab.setShellCulling(false));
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
  assert(
    (await page.locator('#lab-live-btn').getAttribute('aria-label')) === 'Live' &&
      Boolean(await page.locator('#lab-live-btn svg').count()),
    'Live icon button label mismatch.',
  );
  assert(await page.locator('#lab-stt').isHidden(), 'Live speech panel should be hidden before Live is pressed.');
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
    assert(await page.locator('#lab-stt').isVisible(), 'Live speech panel should be visible while listening.');
    await page.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const width = parseFloat(document.getElementById('lab-stt-level-bar')?.style.width ?? '0');
        return state?.active === true && (state?.micLevel ?? 0) > 0.01 && width > 0;
      },
      null,
      { timeout: 20000 },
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
    // Silero VAD end-of-utterance must auto-send the transcript to the local
    // LLM, pause the microphone half-duplex, stream the reply into the left
    // chat log, and drive the (TTS-off procedural) mouth during the reply.
    await page.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        const llm = lab?.getLlmState?.();
        const bubbles = Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => ({
          className: el.className,
          text: el.textContent ?? '',
        }));
        const user = bubbles.find((item) => item.className.includes('is-user'));
        return (
          live?.phase === 'speaking' &&
          stt?.paused === true &&
          stt?.active === true &&
          typeof live?.lastUtterance === 'string' &&
          /starlight|magic/i.test(live.lastUtterance) &&
          llm?.loaded === true &&
          llm?.generating === true &&
          /Mock/.test(live?.lastReply ?? '') &&
          Boolean(user && /starlight|magic/i.test(user.text))
        );
      },
      null,
      { timeout: 20000 },
    );
    const speakingInfo = await page.evaluate(() => ({
      live: window.__gaussianLab.getLiveState(),
      stt: window.__gaussianLab.getSttState(),
      tts: window.__gaussianLab.getTtsState(),
      llm: window.__gaussianLab.getLlmState(),
      status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
    }));
    assert(
      speakingInfo.live.phase === 'speaking' && speakingInfo.stt.paused === true && speakingInfo.stt.active &&
        speakingInfo.stt.transcript === '' && speakingInfo.stt.micLevel === 0,
      `Live reply should pause STT half-duplex and clear the turn transcript: ${JSON.stringify(speakingInfo)}`,
    );
    assert(
      speakingInfo.tts.talking === true && speakingInfo.llm.generating === true && /Speaking|Preparing/.test(speakingInfo.status),
      `Live reply should drive avatar talking state while streaming: ${JSON.stringify(speakingInfo)}`,
    );
    await page.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        const llm = lab?.getLlmState?.();
        const assistant = Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg.is-assistant'))
          .map((el) => el.textContent ?? '')
          .pop();
        return (
          live?.phase === 'listening' &&
          stt?.paused === false &&
          llm?.generating === false &&
          /The starlight is ready\./.test(assistant ?? '') &&
          !lab.getTtsState().talking
        );
      },
      null,
      { timeout: 20000 },
    );
    const sttInfo = await page.evaluate(() => {
      const lab = window.__gaussianLab;
      const log = document.getElementById('lab-llm-log');
      return {
        state: lab.getSttState(),
        live: lab.getLiveState(),
        llm: lab.getLlmState(),
        tts: lab.getTtsState(),
        fake: window.__fakeLabWorkers,
        panelHidden: document.getElementById('lab-stt')?.hidden,
        status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
        lang: document.getElementById('lab-stt-lang')?.textContent?.trim() ?? '',
        text: document.getElementById('lab-stt-text')?.textContent?.trim() ?? '',
        pressed: document.getElementById('lab-live-btn')?.getAttribute('aria-pressed') ?? '',
        speechClass: document.getElementById('lab-stt')?.classList.contains('is-speech') ?? false,
        logInsidePanel: Boolean(log?.closest('#lab-stt')),
        logVisible: Boolean(log && log.getBoundingClientRect().width > 0 && log.getBoundingClientRect().height > 0),
        avatarLabel: lab.avatars?.[0]?.label ?? '',
        bubbles: Array.from(log?.querySelectorAll('.lab-llm-msg') ?? []).map((el) => ({
          className: el.className,
          text: (el.querySelector('.lab-llm-body') ?? el).textContent ?? '',
          author: el.querySelector('.lab-llm-author')?.textContent ?? '',
          strong: Array.from(el.querySelectorAll('strong')).map((node) => node.textContent ?? ''),
          html: el.innerHTML,
        })),
      };
    });
    const expectedReplyRaw = `Mock ${sttInfo.llm.activeModelId}. The **starlight** is ready.`;
    const expectedReplyText = `Mock ${sttInfo.llm.activeModelId}. The starlight is ready.`;
    const liveSystemPrompt = sttInfo.fake.llmSystemPrompts[0] ?? '';
    const liveExpectsEmotionPrompt = sttInfo.llm.activeModelId !== 'lfm2.5-350m';
    assert(
      sttInfo.state.active && sttInfo.state.ready && !sttInfo.state.loading && !sttInfo.state.error &&
        !sttInfo.state.paused,
      `Live STT state mismatch: ${JSON.stringify(sttInfo.state)}`,
    );
    assert(
      sttInfo.state.language === 'en' && sttInfo.state.languageP > 0 && /English/.test(sttInfo.lang),
      `Language detection state/label mismatch: ${JSON.stringify(sttInfo)}`,
    );
    assert(sttInfo.panelHidden === false, `Live speech panel should be visible: ${JSON.stringify(sttInfo)}`);
    assert(
      (sttInfo.status === 'Listening…' || sttInfo.status === 'Speech detected') &&
        sttInfo.text !== sttInfo.live.lastUtterance &&
        !sttInfo.text.includes(sttInfo.live.lastUtterance),
      `Live speech status/cleared transcript mismatch: ${JSON.stringify(sttInfo)}`,
    );
    assert(
      sttInfo.pressed === 'true',
      `Live button indicator mismatch: ${JSON.stringify(sttInfo)}`,
    );
    assert(
      sttInfo.logInsidePanel && sttInfo.logVisible && sttInfo.bubbles.length === 2,
      `Left-side chat log bubbles mismatch: ${JSON.stringify(sttInfo)}`,
    );
    assert(
      sttInfo.bubbles[0].className.includes('is-user') &&
        sttInfo.bubbles[0].text === sttInfo.live.lastUtterance &&
        /starlight|magic/i.test(sttInfo.bubbles[0].text) &&
        sttInfo.bubbles[1].className.includes('is-assistant') &&
        sttInfo.bubbles[1].author === sttInfo.avatarLabel &&
        sttInfo.bubbles[1].author.length > 0 &&
        sttInfo.bubbles[1].text === expectedReplyText &&
        sttInfo.bubbles[1].strong.includes('starlight') &&
        sttInfo.bubbles[1].html.includes('<strong>starlight</strong>') &&
        sttInfo.live.lastReply === expectedReplyRaw &&
        sttInfo.llm.messages.length === 2 &&
        sttInfo.llm.messages[1].content === expectedReplyRaw &&
        sttInfo.llm.messages[1].emotions.map((cue) => cue.emotion).join(',') === 'happy,curious' &&
        !/\[[A-Za-z]/.test(sttInfo.llm.messages[1].content),
      `Streamed LLM reply bubble/markdown/avatar-name mismatch: ${JSON.stringify({ sttInfo, expectedReplyRaw, expectedReplyText })}`,
    );
    assert(
      sttInfo.live.phase === 'listening' && sttInfo.tts.talking === false &&
        sttInfo.fake.llmPrompts.length === 1 && sttInfo.fake.llmPrompts[0] === sttInfo.live.lastUtterance &&
        sttInfo.fake.llmSystemPrompts.length === 1 &&
        /on-device assistant inside Gaussian Avatar Live/.test(liveSystemPrompt) &&
        (liveExpectsEmotionPrompt
          ? /Start every sentence with exactly one tag/.test(liveSystemPrompt) &&
            liveSystemPrompt.includes('Every sentence must have a tag, including later sentences') &&
            ['neutral', 'happy', 'sad', 'angry', 'surprised', 'curious', 'warm'].every((tag) =>
              liveSystemPrompt.includes(`[${tag}]`),
            )
          : !/Start every sentence with exactly one tag/.test(liveSystemPrompt) &&
            !liveSystemPrompt.includes('[happy]')),
      `Live EOU auto-send / default system prompt mismatch: ${JSON.stringify({ live: sttInfo.live, fake: sttInfo.fake, tts: sttInfo.tts })}`,
    );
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
    const cachedStt = await page.evaluate(async () => {
      if (typeof caches === 'undefined') return { available: false, urls: [] };
      const cache = await caches.open('avatar-studio-models-v1');
      const urls = (await cache.keys()).map((request) => request.url);
      return { available: true, urls };
    });
    assert(
      cachedStt.available &&
        ['silero_vad.onnx.gz', 'tinylid.bin.gz', 'en-ru-uk.tzf.gz'].every((name) =>
          cachedStt.urls.some((url) => url.endsWith(`/${name}`)),
        ),
      `TinyASR model assets were not cached in Cache Storage: ${JSON.stringify(cachedStt.urls)}`,
    );
    await page.screenshot({ path: join(artifactsDir, 'lab-live-stt.png') });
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
    const stoppedInfo = await page.evaluate(() => ({
      state: window.__gaussianLab.getSttState(),
      live: window.__gaussianLab.getLiveState(),
      status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
      text: document.getElementById('lab-stt-text')?.textContent?.trim() ?? '',
      pressed: document.getElementById('lab-live-btn')?.getAttribute('aria-pressed') ?? '',
      bubbles: document.querySelectorAll('#lab-llm-log .lab-llm-msg').length,
      llmMessages: window.__gaussianLab.getLlmState().messages.length,
      panelHidden: document.getElementById('lab-stt')?.hidden ?? false,
      levelWidth: document.getElementById('lab-stt-level-bar')?.style.width ?? '',
    }));
    assert(
      !stoppedInfo.state.active && !stoppedInfo.state.loading && !stoppedInfo.state.error &&
        !stoppedInfo.state.paused && stoppedInfo.live.phase === 'idle' && stoppedInfo.pressed === 'false',
      `Live STT did not stop cleanly: ${JSON.stringify(stoppedInfo)}`,
    );
    assert(
      stoppedInfo.status === 'Idle' && stoppedInfo.text === 'Press Live and speak…' &&
        stoppedInfo.bubbles === 0 && stoppedInfo.llmMessages === 0 &&
        stoppedInfo.panelHidden === true && stoppedInfo.levelWidth === '0%',
      `Live STT stopped state/cleared history mismatch: ${JSON.stringify(stoppedInfo)}`,
    );
    console.log('[lab-smoke] live STT detected speech, auto-sent on VAD silence, streamed reply and resumed listening.');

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
    await autoPage.goto(`${baseUrl}/gaussian-lab.html?bargeIn=0`, { waitUntil: 'domcontentloaded' });
    await autoPage.waitForFunction(
      () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await autoPage.evaluate(installFakeLabWorkers, { pocketTts: true, readyDelay: 300 });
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
    await autoPage.waitForFunction(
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
          )
        );
      },
      null,
      { timeout: 30000 },
    );
    const autoResult = await autoPage.evaluate(() => ({
      state: window.__gaussianLab.getSttState(),
      live: window.__gaussianLab.getLiveState(),
      llm: window.__gaussianLab.getLlmState(),
      fake: window.__fakeLabWorkers,
      status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
      lang: document.getElementById('lab-stt-lang')?.textContent?.trim() ?? '',
      text: document.getElementById('lab-stt-text')?.textContent?.trim() ?? '',
      storedLanguage: localStorage.getItem('tinyasr.lang'),
      bubbles: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => (el.querySelector('.lab-llm-body') ?? el).textContent ?? ''),
    }));
    assert(
      autoResult.state.language === 'en' && autoResult.state.languageP > 0 && /English/.test(autoResult.lang),
      `Language auto-correction did not switch to English: ${JSON.stringify(autoResult)}`,
    );
    assert(
      autoResult.storedLanguage === null,
      `Detected STT language must stay session-local: ${JSON.stringify(autoResult.storedLanguage)}`,
    );
    assert(
      (autoResult.status === 'Listening…' || autoResult.status === 'Speech detected') &&
        autoResult.state.active && !autoResult.state.paused &&
        !autoResult.text.includes(autoResult.live.lastUtterance) &&
        autoResult.bubbles.length === 2 &&
        /starlight|magic/i.test(autoResult.bubbles[0]) &&
        /The starlight is ready\./.test(autoResult.bubbles[1]),
      `Replayed transcript was not corrected/cleared after language switch: ${JSON.stringify(autoResult)}`,
    );
    assert(
      autoResult.fake.llmPrompts.length >= 1 &&
        /starlight|magic/i.test(autoResult.fake.llmPrompts[autoResult.fake.llmPrompts.length - 1]) &&
        autoResult.llm.messages[0]?.role === 'user' &&
        /starlight|magic/i.test(autoResult.llm.messages[0].content),
      `Auto-language replay sent the wrong utterance to the LLM: ${JSON.stringify(autoResult)}`,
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
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    // A fresh Live session must start from the browser language again, not
    // the language auto-detected during the previous session.
    await autoPage.click('#lab-live-btn');
    await autoPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(
          state?.ready && state?.active && !state.loading &&
            state.language === 'hu' && state.languageP === 0,
        );
      },
      null,
      { timeout: 30000 },
    );
    const resetSession = await autoPage.evaluate(() => ({
      state: window.__gaussianLab.getSttState(),
      lang: document.getElementById('lab-stt-lang')?.textContent?.trim() ?? '',
      storedLanguage: localStorage.getItem('tinyasr.lang'),
    }));
    assert(
      resetSession.state.language === 'hu' && resetSession.state.languageP === 0 &&
        /Magyar/.test(resetSession.lang) && resetSession.storedLanguage === null,
      `New Live STT session did not reset the detected language: ${JSON.stringify(resetSession)}`,
    );
    await autoPage.click('#lab-live-btn');
    await autoPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    await autoContext.close();
    console.log('[lab-smoke] auto language detection corrected hu -> en and reset to hu for a new session.');

    // 1c2. Live STT -> LLM stream -> streaming TTS: fake PocketTTS worker (built-in Alba)
    // records incremental sentence segments and the mic stays paused until the
    // last audio source ends.
    const ttsContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['microphone'],
      locale: 'en-US',
    });
    await ttsContext.addInitScript(() => {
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
    const ttsPage = await ttsContext.newPage();
    ttsPage.on('pageerror', (error) => pageErrors.push(`[live-tts] ${error.message}`));
    ttsPage.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
      consoleErrors.push(`[live-tts] ${text}`);
    });
    ttsPage.on('requestfailed', (request) =>
      failedRequests.push(`[live-tts] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
    );
    await ttsPage.goto(`${baseUrl}/gaussian-lab.html?tts=pocket&bargeIn=0`, { waitUntil: 'domcontentloaded' });
    await ttsPage.waitForFunction(
      () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await ttsPage.evaluate(installFakeLabWorkers, {
      pocketTts: true,
      readyDelay: 300,
      ttsSegmentSeconds: 0.8,
    });
    await ttsPage.selectOption('#lab-llm-model', 'lfm2.5-1.2b');
    await ttsPage.click('#lab-live-btn');
    await ttsPage.waitForFunction(
      () => {
        const fake = window.__fakeLabWorkers;
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(
          fake && fake.ttsLoads >= 1 && fake.llmPrompts.length === 0 &&
            live?.phase === 'listening',
        );
      },
      null,
      { timeout: 10000 },
    );
    await ttsPage.waitForFunction(
      () => {
        const tts = window.__gaussianLab?.getTtsState?.();
        return tts?.mode === 'playing' && tts?.pocketWebGpu?.active === true;
      },
      null,
      { timeout: 60000 },
    );
    const liveTtsSpeaking = await ttsPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        llm: lab.getLlmState(),
        fake: window.__fakeLabWorkers,
        chatState: lab.renderer.getChatState?.() ?? '',
      };
    });
    assert(
      liveTtsSpeaking.live.phase === 'speaking' && liveTtsSpeaking.stt.paused === true &&
        liveTtsSpeaking.stt.transcript === '',
      `Half-duplex pause / per-turn transcript clearing missing during streaming TTS: ${JSON.stringify(liveTtsSpeaking)}`,
    );
    assert(
      liveTtsSpeaking.tts.configuredEngine === 'pocket' &&
        liveTtsSpeaking.tts.talking === true &&
        liveTtsSpeaking.tts.mode === 'playing' &&
        liveTtsSpeaking.tts.pocketWebGpu.active === true &&
        liveTtsSpeaking.fake.ttsLoads === 1 &&
        liveTtsSpeaking.fake.ttsSegments.length >= 1 &&
        liveTtsSpeaking.fake.ttsVoices.every((voice) => voice === 'alba') &&
        liveTtsSpeaking.chatState === 'Responding',
      `Streaming TTS state mismatch: ${JSON.stringify(liveTtsSpeaking)}`,
    );
    // The second sentence's [curious] text is already streamed while the
    // first sentence's audio is still playing: the expression must stay happy
    // until the TTS audio timeline reaches the second segment.
    await ttsPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const expression = lab?.getExpressionData?.();
        return (
          live?.phase === 'speaking' &&
          live?.emotion === 'happy' &&
          (live?.lastReply ?? '').includes('The **starlight** is ready.') &&
          (expression?.mouthSmileLeft ?? 0) > 0.3 &&
          (expression?.cheekSquintLeft ?? 0) > 0.2
        );
      },
      null,
      { timeout: 10000 },
    );
    const liveTtsHappy = await ttsPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        expression: lab.getExpressionData(),
        fake: window.__fakeLabWorkers,
      };
    });
    assert(
      liveTtsHappy.live.emotion === 'happy' &&
        liveTtsHappy.live.lastReply.includes('The **starlight** is ready.') &&
        !liveTtsHappy.live.emotionHistory.includes('curious') &&
        liveTtsHappy.expression.mouthSmileLeft > 0.3 &&
        liveTtsHappy.expression.mouthSmileRight > 0.3 &&
        liveTtsHappy.expression.cheekSquintLeft > 0.2,
      `PocketTTS first-segment emotion sync mismatch: ${JSON.stringify(liveTtsHappy)}`,
    );
    await ttsPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const expression = lab?.getExpressionData?.();
        return (
          live?.phase === 'speaking' &&
          live?.emotion === 'curious' &&
          (expression?.browOuterUpLeft ?? 0) > 0.15 &&
          (expression?.eyeWideRight ?? 0) > 0.1
        );
      },
      null,
      { timeout: 10000 },
    );
    const liveTtsCurious = await ttsPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        expression: lab.getExpressionData(),
      };
    });
    assert(
      liveTtsCurious.live.emotion === 'curious' &&
        liveTtsCurious.live.emotionHistory.includes('happy') &&
        liveTtsCurious.expression.browOuterUpLeft >
          liveTtsCurious.expression.browOuterUpRight &&
        liveTtsCurious.expression.eyeWideRight > 0.1,
      `PocketTTS second-segment emotion sync mismatch: ${JSON.stringify(liveTtsCurious)}`,
    );
    await ttsPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        const tts = lab?.getTtsState?.();
        const llm = lab?.getLlmState?.();
        return (
          live?.phase === 'listening' &&
          stt?.paused === false &&
          tts?.talking === false &&
          tts?.mode === 'off' &&
          window.__fakeLabWorkers?.ttsSegments?.length >= 2 &&
          llm?.messages?.some(
            (message) => message.role === 'assistant' && /The \*\*starlight\*\* is ready\./.test(message.content),
          )
        );
      },
      null,
      { timeout: 20000 },
    );
    const liveTtsDone = await ttsPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        llm: lab.getLlmState(),
        fake: window.__fakeLabWorkers,
        status: document.getElementById('lab-stt-state')?.textContent?.trim() ?? '',
        bubbles: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => (el.querySelector('.lab-llm-body') ?? el).textContent ?? ''),
      };
    });
    const expectedSegments = [`Mock ${liveTtsDone.llm.activeModelId}.`, 'The starlight is ready.'];
    const expectedTtsReplyText = `Mock ${liveTtsDone.llm.activeModelId}. The starlight is ready.`;
    assert(
      liveTtsDone.fake.ttsSegments.length === 2 &&
        liveTtsDone.fake.ttsSegments[0] === expectedSegments[0] &&
        liveTtsDone.fake.ttsSegments[1] === expectedSegments[1] &&
        liveTtsDone.fake.ttsSegments.every((segment) => !/\[[A-Za-z]/.test(segment)) &&
        liveTtsDone.fake.ttsVoices.every((voice) => voice === 'alba'),
      `Streaming LLM output was not segmented into tag-free TTS chunks: ${JSON.stringify({ fake: liveTtsDone.fake, expectedSegments })}`,
    );
    assert(
      liveTtsDone.live.phase === 'listening' && liveTtsDone.stt.paused === false &&
        liveTtsDone.stt.active === true &&
        liveTtsDone.tts.talking === false &&
        liveTtsDone.bubbles.length === 2 && liveTtsDone.bubbles[1] === expectedTtsReplyText &&
        liveTtsDone.llm.messages[1].content ===
          `Mock ${liveTtsDone.llm.activeModelId}. The **starlight** is ready.` &&
        liveTtsDone.llm.messages[1].emotions.map((cue) => cue.emotion).join(',') === 'happy,curious' &&
        liveTtsDone.live.lastReply === `Mock ${liveTtsDone.llm.activeModelId}. The **starlight** is ready.` &&
        liveTtsDone.live.emotionHistory.filter((emotion) => emotion !== 'neutral').join(',') ===
          'happy,curious' &&
        liveTtsDone.llm.activeModelId === 'lfm2.5-1.2b' &&
        liveTtsDone.fake.llmInits[0] === 'lfm2.5-1.2b' &&
        (liveTtsDone.status === 'Listening…' || liveTtsDone.status === 'Speech detected'),
      `Streaming TTS completion/resume mismatch: ${JSON.stringify(liveTtsDone)}`,
    );
    await ttsPage.screenshot({ path: join(artifactsDir, 'lab-live-tts.png') });
    await ttsPage.click('#lab-live-btn');
    await ttsPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    await ttsContext.close();

    // 1c3. Same Live streaming path through the cloned PocketTTS WebGPU
    // player (fake Pocket worker) to cover the second TTS stream player.
    const pocketContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['microphone'],
      locale: 'en-US',
    });
    await pocketContext.addInitScript(() => {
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
    const pocketPage = await pocketContext.newPage();
    pocketPage.on('pageerror', (error) => pageErrors.push(`[live-pocket] ${error.message}`));
    pocketPage.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
      consoleErrors.push(`[live-pocket] ${text}`);
    });
    pocketPage.on('requestfailed', (request) =>
      failedRequests.push(`[live-pocket] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
    );
    await pocketPage.goto(`${baseUrl}/gaussian-lab.html?pocketBackend=webgpu&bargeIn=0`, { waitUntil: 'domcontentloaded' });
    await pocketPage.waitForFunction(
      () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await pocketPage.evaluate(installFakeLabWorkers, {
      pocketTts: true,
      readyDelay: 300,
      ttsSegmentSeconds: 0.8,
    });
    await pocketPage.evaluate(() => {
      window.__gaussianLab.configurePreviewTts(
        { engine: 'pocket', voice: 'clone:remote-clone' },
        [{ id: 'remote-clone', label: 'Cloned test', url: 'https://example.test/voice.safetensors' }],
      );
    });
    await pocketPage.click('#lab-live-btn');
    await pocketPage.waitForFunction(
      () => {
        const fake = window.__fakeLabWorkers;
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(
          fake && fake.ttsLoads >= 1 && fake.llmPrompts.length === 0 &&
            live?.phase === 'listening',
        );
      },
      null,
      { timeout: 10000 },
    );
    await pocketPage.waitForFunction(
      () => {
        const tts = window.__gaussianLab?.getTtsState?.();
        return tts?.pocketWebGpu?.active === true && tts?.mode === 'playing';
      },
      null,
      { timeout: 60000 },
    );
    const pocketSpeaking = await pocketPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        fake: window.__fakeLabWorkers,
      };
    });
    assert(
      pocketSpeaking.live.phase === 'speaking' && pocketSpeaking.stt.paused === true &&
        pocketSpeaking.stt.transcript === '' &&
        pocketSpeaking.tts.talking === true && pocketSpeaking.tts.clonedVoice?.label === 'Cloned test' &&
        pocketSpeaking.tts.pocketWebGpu.backend === 'webgpu' &&
        pocketSpeaking.tts.pocketWebGpu.active === true &&
        pocketSpeaking.fake.ttsLoads === 1 && pocketSpeaking.fake.ttsSegments.length >= 1 &&
        pocketSpeaking.fake.ttsVoices[0] === 'safetensors',
      `PocketTTS cloned stream state mismatch: ${JSON.stringify(pocketSpeaking)}`,
    );
    await pocketPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const expression = lab?.getExpressionData?.();
        return (
          live?.phase === 'speaking' &&
          live?.emotion === 'happy' &&
          (live?.lastReply ?? '').includes('The **starlight** is ready.') &&
          (expression?.mouthSmileLeft ?? 0) > 0.3 &&
          (expression?.cheekSquintLeft ?? 0) > 0.2
        );
      },
      null,
      { timeout: 10000 },
    );
    const pocketHappy = await pocketPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return { live: lab.getLiveState(), expression: lab.getExpressionData() };
    });
    assert(
      pocketHappy.live.emotion === 'happy' &&
        pocketHappy.live.lastReply.includes('The **starlight** is ready.') &&
        !pocketHappy.live.emotionHistory.includes('curious') &&
        pocketHappy.expression.mouthSmileLeft > 0.3 &&
        pocketHappy.expression.mouthSmileRight > 0.3 &&
        pocketHappy.expression.cheekSquintLeft > 0.2,
      `PocketTTS first-segment emotion sync mismatch: ${JSON.stringify(pocketHappy)}`,
    );
    await pocketPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const expression = lab?.getExpressionData?.();
        return (
          live?.phase === 'speaking' &&
          live?.emotion === 'curious' &&
          (expression?.browOuterUpLeft ?? 0) > 0.15 &&
          (expression?.eyeWideRight ?? 0) > 0.1
        );
      },
      null,
      { timeout: 10000 },
    );
    const pocketCurious = await pocketPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return { live: lab.getLiveState(), expression: lab.getExpressionData() };
    });
    assert(
      pocketCurious.live.emotion === 'curious' &&
        pocketCurious.live.emotionHistory.includes('happy') &&
        pocketCurious.expression.browOuterUpLeft > pocketCurious.expression.browOuterUpRight,
      `PocketTTS second-segment emotion sync mismatch: ${JSON.stringify(pocketCurious)}`,
    );
    await pocketPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        const tts = lab?.getTtsState?.();
        return (
          live?.phase === 'listening' && stt?.paused === false &&
          tts?.talking === false && window.__fakeLabWorkers?.ttsSegments?.length >= 2
        );
      },
      null,
      { timeout: 20000 },
    );
    const pocketDone = await pocketPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        llm: lab.getLlmState(),
        fake: window.__fakeLabWorkers,
      };
    });
    const pocketExpected = [`Mock ${pocketDone.llm.activeModelId}.`, 'The starlight is ready.'];
    assert(
      pocketDone.fake.ttsSegments.length === 2 &&
        pocketDone.fake.ttsSegments[0] === pocketExpected[0] &&
        pocketDone.fake.ttsSegments[1] === pocketExpected[1] &&
        pocketDone.tts.talking === false && pocketDone.stt.paused === false &&
        pocketDone.live.phase === 'listening' && pocketDone.fake.ttsVoices.every((voice) => voice === 'safetensors') &&
        pocketDone.live.emotionHistory.filter((emotion) => emotion !== 'neutral').join(',') ===
          'happy,curious',
      `PocketTTS cloned stream completion mismatch: ${JSON.stringify({ pocketDone, pocketExpected })}`,
    );
    await pocketPage.click('#lab-live-btn');
    await pocketPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    await pocketContext.close();

    // 1c3b. Same Live streaming path through the CPU/WASM PocketTTS engine
    // with one of the hosted built-in voices (Marius).
    const cpuContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['microphone'],
      locale: 'en-US',
    });
    const cpuPage = await cpuContext.newPage();
    cpuPage.on('pageerror', (error) => pageErrors.push(`[live-cpu] ${error.message}`));
    cpuPage.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
      consoleErrors.push(`[live-cpu] ${text}`);
    });
    cpuPage.on('requestfailed', (request) =>
      failedRequests.push(`[live-cpu] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
    );
    await cpuPage.goto(`${baseUrl}/gaussian-lab.html?tts=pocket-cpu&voice=marius&bargeIn=0`, {
      waitUntil: 'domcontentloaded',
    });
    await cpuPage.waitForFunction(
      () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await cpuPage.evaluate(installFakeLabWorkers, {
      pocketTts: true,
      readyDelay: 300,
      ttsSegmentSeconds: 0.8,
    });
    await cpuPage.click('#lab-live-btn');
    await cpuPage.waitForFunction(
      () => {
        const fake = window.__fakeLabWorkers;
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(
          fake && fake.ttsLoads >= 1 && fake.llmPrompts.length === 0 && live?.phase === 'listening',
        );
      },
      null,
      { timeout: 10000 },
    );
    await cpuPage.waitForFunction(
      () => {
        const tts = window.__gaussianLab?.getTtsState?.();
        return tts?.mode === 'playing' && tts?.pocketCpu?.active === true;
      },
      null,
      { timeout: 60000 },
    );
    const cpuSpeaking = await cpuPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        fake: window.__fakeLabWorkers,
      };
    });
    assert(
      cpuSpeaking.live.phase === 'speaking' && cpuSpeaking.stt.paused === true &&
        cpuSpeaking.tts.talking === true && cpuSpeaking.tts.configuredEngine === 'pocket-cpu' &&
        cpuSpeaking.tts.voice === 'marius' && cpuSpeaking.tts.pocketCpu.backend === 'cpu' &&
        cpuSpeaking.tts.pocketCpu.active === true && cpuSpeaking.tts.pocketWebGpu.active === false &&
        cpuSpeaking.fake.ttsWorkers.includes('pocket-cpu') &&
        cpuSpeaking.fake.ttsLoads === 1 &&
        cpuSpeaking.fake.ttsSegments.length >= 1 &&
        cpuSpeaking.fake.ttsVoices.every((voice) => voice === 'marius'),
      `PocketTTS CPU stream state mismatch: ${JSON.stringify(cpuSpeaking)}`,
    );
    await cpuPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const expression = lab?.getExpressionData?.();
        return (
          live?.phase === 'speaking' &&
          live?.emotion === 'happy' &&
          (live?.lastReply ?? '').includes('The **starlight** is ready.') &&
          (expression?.mouthSmileLeft ?? 0) > 0.3 &&
          (expression?.cheekSquintLeft ?? 0) > 0.2
        );
      },
      null,
      { timeout: 10000 },
    );
    await cpuPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const expression = lab?.getExpressionData?.();
        return (
          live?.phase === 'speaking' &&
          live?.emotion === 'curious' &&
          (expression?.browOuterUpLeft ?? 0) > 0.15 &&
          (expression?.eyeWideRight ?? 0) > 0.1
        );
      },
      null,
      { timeout: 10000 },
    );
    await cpuPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        const tts = lab?.getTtsState?.();
        return (
          live?.phase === 'listening' && stt?.paused === false &&
          tts?.talking === false && tts?.mode === 'off' &&
          window.__fakeLabWorkers?.ttsSegments?.length >= 2
        );
      },
      null,
      { timeout: 20000 },
    );
    const cpuDone = await cpuPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        llm: lab.getLlmState(),
        fake: window.__fakeLabWorkers,
      };
    });
    const cpuExpected = [`Mock ${cpuDone.llm.activeModelId}.`, 'The starlight is ready.'];
    assert(
      cpuDone.fake.ttsSegments.length === 2 &&
        cpuDone.fake.ttsSegments[0] === cpuExpected[0] &&
        cpuDone.fake.ttsSegments[1] === cpuExpected[1] &&
        cpuDone.fake.ttsSegments.every((segment) => !/\[[A-Za-z]/.test(segment)) &&
        cpuDone.fake.ttsVoices.every((voice) => voice === 'marius') &&
        cpuDone.tts.voice === 'marius' &&
        cpuDone.tts.talking === false && cpuDone.stt.paused === false &&
        cpuDone.live.phase === 'listening' &&
        cpuDone.live.emotionHistory.filter((emotion) => emotion !== 'neutral').join(',') ===
          'happy,curious',
      `PocketTTS CPU stream completion mismatch: ${JSON.stringify({ cpuDone, cpuExpected })}`,
    );
    await cpuPage.click('#lab-live-btn');
    await cpuPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    // Robot voice effect: configurable per preview, applied to real Web Audio
    // playback, and cleanly removed when switched back to none.
    const robotConfig = await cpuPage.evaluate(() => {
      const lab = window.__gaussianLab;
      const result = lab.configurePreviewTts({
        engine: 'pocket-cpu',
        voice: 'marius',
        text: 'Robot voice check.',
        voiceFx: 'robot',
      });
      return { result, state: lab.getTtsState() };
    });
    assert(
      robotConfig.result?.voiceFx === 'robot' &&
        robotConfig.state.voiceFx === 'robot' &&
        robotConfig.state.pocketCpu.voiceFx === 'robot',
      `Robot voice config mismatch: ${JSON.stringify(robotConfig)}`,
    );
    const robotTest = await cpuPage.evaluate(async () => {
      const lab = window.__gaussianLab;
      const result = await lab.testTtsVoice('Robot voice check.');
      return { result, state: lab.getTtsState() };
    });
    assert(
      robotTest.result?.ok === true &&
        robotTest.state.pocketCpu.voiceFxActive === 'robot' &&
        robotTest.state.pocketCpu.voiceFxNodes >= 12 &&
        robotTest.state.pocketCpu.voiceFxChunks > 0,
      `Robot voice chain did not process PCM chunks: ${JSON.stringify(robotTest)}`,
    );
    const dryConfig = await cpuPage.evaluate(() => {
      const lab = window.__gaussianLab;
      lab.configurePreviewTts({
        engine: 'pocket-cpu',
        voice: 'marius',
        text: 'Robot voice check.',
        voiceFx: 'none',
      });
      return lab.getTtsState();
    });
    assert(
      dryConfig.voiceFx === 'none' &&
        dryConfig.pocketCpu.voiceFx === 'none' &&
        dryConfig.pocketCpu.voiceFxActive === 'none' &&
        dryConfig.pocketCpu.voiceFxNodes === 0 &&
        dryConfig.pocketCpu.voiceFxChunks === 0,
      `Dry voice did not bypass/dispose the effect chain: ${JSON.stringify(dryConfig)}`,
    );
    await cpuContext.close();
    console.log('[lab-smoke] live STT -> streamed LLM -> segmented TTS worked with PocketTTS WebGPU/CPU and cloned voices.');

    // 1c4. Full-duplex barge-in during TTS using browser echo-cancellation
    // constraints and a controlled microphone stream. A second spoken turn
    // while TTS is playing stops playback immediately, then becomes the next turn.
    const bargeTtsContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['microphone'],
      locale: 'en-US',
    });
    await installControlledMic(bargeTtsContext, resolve(root, 'tests/fixtures/stt-speech.wav'));
    const bargeTtsPage = await bargeTtsContext.newPage();
    bargeTtsPage.on('pageerror', (error) => pageErrors.push(`[barge-tts] ${error.message}`));
    bargeTtsPage.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
      consoleErrors.push(`[barge-tts] ${text}`);
    });
    bargeTtsPage.on('requestfailed', (request) =>
      failedRequests.push(`[barge-tts] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
    );
    await bargeTtsPage.goto(`${baseUrl}/gaussian-lab.html?tts=pocket`, { waitUntil: 'domcontentloaded' });
    await bargeTtsPage.waitForFunction(
      () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await bargeTtsPage.evaluate(installFakeLabWorkers, {
      pocketTts: true,
      readyDelay: 300,
      liveReplyDelayMs: 60,
      ttsSegmentSeconds: 2,
    });
    await bargeTtsPage.click('#lab-live-btn');
    await bargeTtsPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(state?.ready && state?.active && !state.loading && window.__testMic?.ready);
      },
      null,
      { timeout: 60000 },
    );
    const micConstraints = await bargeTtsPage.evaluate(() => window.__testMic.constraints);
    assert(
      micConstraints?.echoCancellation === true &&
        micConstraints?.noiseSuppression === true &&
        micConstraints?.autoGainControl === true,
      `Full-duplex capture should request browser echo cancellation: ${JSON.stringify(micConstraints)}`,
    );
    const bargeTtsLive = await bargeTtsPage.evaluate(() => window.__gaussianLab.getLiveState());
    assert(
      bargeTtsLive.bargeIn === true,
      `Barge-in should be enabled by default: ${JSON.stringify(bargeTtsLive)}`,
    );
    await bargeTtsPage.evaluate(() => window.__testMic.play());
    await bargeTtsPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        return (
          lab?.getLiveState?.().phase === 'speaking' &&
          lab?.getTtsState?.().mode === 'playing' &&
          lab?.getTtsState?.().pocketWebGpu?.active === true &&
          window.__fakeLabWorkers?.llmPrompts?.length === 1 &&
          document.querySelectorAll('#lab-llm-log .lab-llm-msg.is-user').length === 1
        );
      },
      null,
      { timeout: 30000 },
    );
    const bargeStartedAt = Date.now();
    await bargeTtsPage.evaluate(() => window.__testMic.play());
    await bargeTtsPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        const tts = lab?.getTtsState?.();
        return (
          live?.phase === 'listening' &&
          live?.bargeIn === true &&
          stt?.paused === false &&
          stt?.active === true &&
          tts?.talking === false &&
          tts?.mode === 'off' &&
          tts?.pocketWebGpu?.active !== true
        );
      },
      null,
      { timeout: 5000 },
    );
    const bargeElapsed = Date.now() - bargeStartedAt;
    const bargeTtsInterrupted = await bargeTtsPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        llm: lab.getLlmState(),
        fake: window.__fakeLabWorkers,
        bubbles: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => ({
          className: el.className,
          text: (el.querySelector('.lab-llm-body') ?? el).textContent ?? '',
        })),
      };
    });
    assert(
      bargeElapsed < 1600,
      `TTS barge-in took too long (${bargeElapsed} ms): ${JSON.stringify(bargeTtsInterrupted)}`,
    );
    assert(
      bargeTtsInterrupted.live.phase === 'listening' &&
        bargeTtsInterrupted.stt.active === true && bargeTtsInterrupted.stt.paused === false &&
        bargeTtsInterrupted.tts.talking === false && bargeTtsInterrupted.tts.mode === 'off' &&
        bargeTtsInterrupted.bubbles.length === 2 &&
        /starlight is ready/i.test(bargeTtsInterrupted.bubbles[1].text),
      `Interrupted TTS/chat state mismatch: ${JSON.stringify(bargeTtsInterrupted)}`,
    );
    await bargeTtsPage.waitForFunction(
      () => window.__fakeLabWorkers?.llmPrompts?.length >= 2,
      null,
      { timeout: 20000 },
    );
    const bargeTtsNext = await bargeTtsPage.evaluate(() => ({
      prompts: window.__fakeLabWorkers.llmPrompts,
      live: window.__gaussianLab.getLiveState(),
      stt: window.__gaussianLab.getSttState(),
    }));
    assert(
      /starlight|magic/i.test(bargeTtsNext.prompts[1]) && bargeTtsNext.live.enabled &&
        bargeTtsNext.live.bargeIn && bargeTtsNext.stt.paused === false,
      `Interrupted turn did not start a new prompt: ${JSON.stringify(bargeTtsNext)}`,
    );
    await bargeTtsPage.click('#lab-live-btn');
    await bargeTtsPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    await bargeTtsContext.close();

    // 1c5. Full-duplex barge-in while the local LLM is still generating:
    // cancellation keeps the model loaded, preserves partial history and lets
    // the following utterance become the next turn.
    const bargeThinkContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      permissions: ['microphone'],
      locale: 'en-US',
    });
    await installControlledMic(bargeThinkContext, resolve(root, 'tests/fixtures/stt-speech.wav'));
    const bargeThinkPage = await bargeThinkContext.newPage();
    bargeThinkPage.on('pageerror', (error) => pageErrors.push(`[barge-think] ${error.message}`));
    bargeThinkPage.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      if (text.includes('Created TensorFlow Lite XNNPACK delegate for CPU')) return;
      consoleErrors.push(`[barge-think] ${text}`);
    });
    bargeThinkPage.on('requestfailed', (request) =>
      failedRequests.push(`[barge-think] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
    );
    await bargeThinkPage.goto(`${baseUrl}/gaussian-lab.html`, { waitUntil: 'domcontentloaded' });
    await bargeThinkPage.waitForFunction(
      () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await bargeThinkPage.evaluate(installFakeLabWorkers, {
      pocketTts: true,
      readyDelay: 300,
      liveReplyDelayMs: 4000,
    });
    await bargeThinkPage.click('#lab-live-btn');
    await bargeThinkPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        return Boolean(state?.ready && state?.active && !state.loading && window.__testMic?.ready);
      },
      null,
      { timeout: 60000 },
    );
    await bargeThinkPage.evaluate(() => window.__testMic.play());
    await bargeThinkPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        return (
          window.__fakeLabWorkers?.llmPrompts?.length === 1 &&
          lab?.getLlmState?.().generating === true &&
          lab?.getLlmState?.().loaded === true &&
          (lab?.getLiveState?.().lastReply ?? '').length > 0
        );
      },
      null,
      { timeout: 30000 },
    );
    const thinkStartedAt = Date.now();
    await bargeThinkPage.evaluate(() => window.__testMic.play());
    await bargeThinkPage.waitForFunction(
      () => {
        const lab = window.__gaussianLab;
        const live = lab?.getLiveState?.();
        const stt = lab?.getSttState?.();
        return (
          window.__fakeLabWorkers?.llmCancelCalls >= 1 &&
          lab?.getLlmState?.().generating === false &&
          lab?.getLlmState?.().loaded === true &&
          lab?.getTtsState?.().talking === false &&
          live?.phase === 'listening' &&
          stt?.paused === false &&
          stt?.active === true
        );
      },
      null,
      { timeout: 5000 },
    );
    const thinkElapsed = Date.now() - thinkStartedAt;
    const bargeThinkInterrupted = await bargeThinkPage.evaluate(() => {
      const lab = window.__gaussianLab;
      return {
        live: lab.getLiveState(),
        stt: lab.getSttState(),
        tts: lab.getTtsState(),
        llm: lab.getLlmState(),
        fake: window.__fakeLabWorkers,
        bubbles: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => ({
          className: el.className,
          text: (el.querySelector('.lab-llm-body') ?? el).textContent ?? '',
        })),
      };
    });
    assert(
      thinkElapsed < 1600 && bargeThinkInterrupted.fake.llmCancelCalls >= 1 &&
        bargeThinkInterrupted.llm.loaded === true &&
        bargeThinkInterrupted.llm.generating === false &&
        bargeThinkInterrupted.llm.messages.length === 2 &&
        bargeThinkInterrupted.llm.messages[1].role === 'assistant' &&
        !/starlight is ready/i.test(bargeThinkInterrupted.llm.messages[1].content) &&
        bargeThinkInterrupted.bubbles.length === 2 &&
        !/starlight is ready/i.test(bargeThinkInterrupted.bubbles[1].text) &&
        bargeThinkInterrupted.live.phase === 'listening' &&
        bargeThinkInterrupted.stt.paused === false &&
        bargeThinkInterrupted.tts.talking === false,
      `Interrupted generation state mismatch: ${JSON.stringify({ thinkElapsed, bargeThinkInterrupted })}`,
    );
    await bargeThinkPage.waitForFunction(
      () => window.__fakeLabWorkers?.llmPrompts?.length >= 2,
      null,
      { timeout: 20000 },
    );
    const bargeThinkNext = await bargeThinkPage.evaluate(() => ({
      prompts: window.__fakeLabWorkers.llmPrompts,
      live: window.__gaussianLab.getLiveState(),
      llm: window.__gaussianLab.getLlmState(),
    }));
    assert(
      /starlight|magic/i.test(bargeThinkNext.prompts[1]) && bargeThinkNext.llm.loaded === true &&
        bargeThinkNext.live.enabled && bargeThinkNext.live.bargeIn,
      `Interrupted generation did not start the next turn: ${JSON.stringify(bargeThinkNext)}`,
    );
    await bargeThinkPage.click('#lab-live-btn');
    await bargeThinkPage.waitForFunction(
      () => {
        const state = window.__gaussianLab?.getSttState?.();
        const live = window.__gaussianLab?.getLiveState?.();
        return Boolean(state && !state.active && !state.loading && live && !live.enabled);
      },
      null,
      { timeout: 10000 },
    );
    await bargeThinkContext.close();
    console.log('[lab-smoke] full-duplex barge-in stopped TTS and cancelled LLM generation with browser AEC constraints.');
  } else {
    console.warn('[lab-smoke] local TinyASR models not found under my_avatars/tinyasr; live STT assertions skipped.');
  }

  // 1d. Live LLM row: model selector, download indicator and left chat log
  // with a deterministic mock worker (WebGPU primary + WASM/no-WebGPU fallback).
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
  await llmWebGpuPage.evaluate(installFakeLabWorkers, { pocketTts: true, readyDelay: 700 });
  const llmLayout = await llmWebGpuPage.evaluate(() => {
    const main = document.querySelector('.lab-dock-main');
    const liveRow = document.querySelector('.lab-dock-live');
    const log = document.getElementById('lab-llm-log');
    const brandRect = document.querySelector('.lab-brand')?.getBoundingClientRect();
    const pillsRect = document.querySelector('.lab-pills')?.getBoundingClientRect();
    const mainRect = main?.getBoundingClientRect();
    const liveRect = liveRow?.getBoundingClientRect();
    const statusEl = document.getElementById('lab-status');
    const statusRect = statusEl?.getBoundingClientRect();
    return {
      mainButtons: Array.from(main?.querySelectorAll('button') ?? []).map(
        (b) => b.textContent?.trim() || b.getAttribute('aria-label')?.trim() || '',
      ),
      mainIconButtons: Array.from(main?.querySelectorAll('.lab-icon-btn') ?? []).map((b) => ({
        id: b.id,
        label: b.getAttribute('aria-label') ?? '',
        svg: Boolean(b.querySelector('svg')),
      })),
      liveButtons: Array.from(liveRow?.querySelectorAll('button') ?? []).map(
        (b) => b.textContent?.trim() || b.getAttribute('aria-label')?.trim() || '',
      ),
      idleButtonExists: document.getElementById('lab-idle-btn') !== null,
      copyEmotionLabel: document.getElementById('lab-copy-emotion-btn')?.getAttribute('aria-label') ?? '',
      trackInLiveRow: Boolean(document.getElementById('lab-track-face-btn')?.closest('.lab-dock-live')),
      progressInBrand: Boolean(document.getElementById('lab-progress')?.closest('.lab-brand')),
      pillsText: document.querySelector('.lab-pills')?.textContent?.trim() ?? '',
      brandText: document.querySelector('.lab-brand')?.textContent?.trim() ?? '',
      statusText: statusEl?.textContent?.trim() ?? '',
      statusInFooter: Boolean(statusEl?.closest('.lab-footer')),
      footerLeftHintExists: Array.from(document.querySelectorAll('.lab-footer > span')).some(
        (el) => !el.classList.contains('lab-disclosure') && /Drag to turn head/.test(el.textContent ?? ''),
      ),
      liveText: document.getElementById('lab-live-btn')?.getAttribute('aria-label') ?? '',
      resetInMain: Boolean(document.getElementById('lab-reset-btn')?.closest('.lab-dock-main')),
      liveInLiveRow: Boolean(document.getElementById('lab-live-btn')?.closest('.lab-dock-live')),
      modelInLiveRow: Boolean(document.getElementById('lab-llm-model')?.closest('.lab-dock-live')),
      downloadInLiveRow: Boolean(document.getElementById('lab-llm-download')?.closest('.lab-dock-live')),
      hasChatButton: document.getElementById('lab-llm-btn') !== null,
      hasOldPanel: document.getElementById('lab-llm') !== null,
      logInsidePanel: Boolean(log?.closest('#lab-stt')),
      downloadText: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
      downloadClass: document.getElementById('lab-llm-download')?.className ?? '',
      downloadBox: (() => {
        const box = document.getElementById('lab-llm-download');
        const text = document.getElementById('lab-llm-download-text');
        if (!box || !text) return null;
        const boxStyle = getComputedStyle(box);
        const textStyle = getComputedStyle(text);
        return {
          justifyContent: boxStyle.justifyContent,
          minWidth: boxStyle.minWidth,
          textMinWidth: textStyle.minWidth,
        };
      })(),
      unloadInRow: Boolean(document.getElementById('lab-llm-unload-btn')?.closest('.lab-dock-live')),
      unloadDisabled: document.getElementById('lab-llm-unload-btn')?.disabled ?? false,
      selected: document.getElementById('lab-llm-model')?.value ?? '',
      selectDisabled: document.getElementById('lab-llm-model')?.disabled ?? false,
      options: Array.from(document.querySelectorAll('#lab-llm-model option')).map((option) => ({
        value: option.value,
        label: option.textContent?.trim() ?? '',
      })),
      pillsTopRight: Boolean(
        pillsRect &&
          pillsRect.top < window.innerHeight * 0.15 &&
          Math.abs(pillsRect.right - (window.innerWidth - 22)) < 6,
      ),
      mainCenteredHorizontally: Boolean(
        mainRect &&
          Math.abs((mainRect.left + mainRect.right) / 2 - window.innerWidth / 2) < 8,
      ),
      mainCenteredTop: Boolean(
        mainRect &&
          Math.abs((mainRect.left + mainRect.right) / 2 - window.innerWidth / 2) < 8 &&
          mainRect.top < window.innerHeight * 0.12,
      ),
      callCenteredBottom: Boolean(
        liveRect &&
          Math.abs((liveRect.left + liveRect.right) / 2 - window.innerWidth / 2) < 8 &&
          liveRect.top > window.innerHeight * 0.65,
      ),
      statusBottomLeft: Boolean(
        statusEl && statusRect &&
          statusRect.left >= 16 && statusRect.left <= 28 &&
          statusRect.bottom > window.innerHeight - 60,
      ),
    };
  });
  assert(!llmLayout.hasChatButton && !llmLayout.hasOldPanel, 'Provisional Chat button/panel should be removed.');
  assert(
    llmLayout.liveText === 'Live' && llmLayout.resetInMain && llmLayout.liveInLiveRow &&
      llmLayout.modelInLiveRow && llmLayout.downloadInLiveRow && llmLayout.logInsidePanel,
    `Live dock row / left chat log layout mismatch: ${JSON.stringify(llmLayout)}`,
  );
  assert(
    !llmLayout.idleButtonExists && llmLayout.copyEmotionLabel === 'Copy face' &&
      llmLayout.mainButtons.join(',') ===
        'Copy face,Smile,Sad,Angry,Surprised,Curious,Warm,Talk,Blink,Recenter face,Reset view' &&
      !llmLayout.mainButtons.includes('Track face') && !llmLayout.mainButtons.includes('Live') &&
      llmLayout.liveButtons.join(',') === 'Track face,Live,0,Gemini API key,Unload model' &&
      llmLayout.trackInLiveRow && llmLayout.unloadInRow && llmLayout.unloadDisabled &&
      llmLayout.mainIconButtons.length === 11 &&
      llmLayout.mainIconButtons.every((button) => button.svg && button.label.length > 0),
    `Grouped icon buttons mismatch: ${JSON.stringify(llmLayout)}`,
  );
  assert(
    llmLayout.pillsTopRight && llmLayout.mainCenteredTop && llmLayout.callCenteredBottom &&
      llmLayout.statusBottomLeft && llmLayout.progressInBrand &&
      llmLayout.pillsText.includes('WebGL2') && llmLayout.pillsText.includes('60 FPS') &&
      !/Ready in/.test(llmLayout.pillsText) && /Ready in/.test(llmLayout.brandText) &&
      llmLayout.statusInFooter && !llmLayout.footerLeftHintExists &&
      llmLayout.statusText === 'Idle motion on · drag to turn head · scroll to zoom' &&
      llmLayout.downloadBox?.justifyContent === 'center' &&
      llmLayout.downloadBox?.minWidth === '120px' &&
      llmLayout.downloadBox?.textMinWidth === '35px',
    `Grouped HUD layout mismatch: ${JSON.stringify(llmLayout)}`,
  );
  assert(
    llmLayout.options.map((option) => option.value).join(',') ===
      'lfm3-1.7b,lfm2.5-1.2b,lfm2.5-350m,gemini-3.5-flash-lite' &&
      llmLayout.options[0].label.includes('LFM3-1.7B') &&
      llmLayout.options[1].label.includes('LFM2.5-1.2B') &&
      llmLayout.options[2].label.includes('LFM2.5-350M') &&
      llmLayout.options[3].label.includes('Gemini 3.5 Flash-Lite') &&
      llmLayout.options[3].label.includes('BYOK'),
    `Live LLM model options mismatch: ${JSON.stringify(llmLayout.options)}`,
  );
  assert(
    llmLayout.downloadText === 'Idle' && !/is-(loading|ready|error)/.test(llmLayout.downloadClass) &&
      llmLayout.selected === 'lfm3-1.7b' && llmLayout.selectDisabled === false,
    `Initial Live LLM row state mismatch: ${JSON.stringify(llmLayout)}`,
  );
  await llmWebGpuPage.evaluate(() => {
    void window.__gaussianLab.loadLlmModel();
  });
  await llmWebGpuPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return state?.hasWebGpu === true && state?.loading === true && Math.abs((state?.progress ?? 0) - 0.5) < 0.01;
    },
    null,
    { timeout: 5000 },
  );
  const llmProgress = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    text: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    width: document.getElementById('lab-llm-download-bar')?.style.width ?? '',
    className: document.getElementById('lab-llm-download')?.className ?? '',
    title: document.getElementById('lab-llm-download')?.title ?? '',
    selectDisabled: document.getElementById('lab-llm-model')?.disabled ?? false,
  }));
  assert(
    llmProgress.state.loading && llmProgress.state.modelId === 'lfm3-1.7b' &&
      llmProgress.text === '50%' && llmProgress.width === '50%' &&
      llmProgress.className.includes('is-loading') && llmProgress.selectDisabled === true &&
      /Downloading LFM3-1\.7B/.test(llmProgress.title),
    `Live LLM download indicator mismatch: ${JSON.stringify(llmProgress)}`,
  );
  await llmWebGpuPage.waitForFunction(() => window.__gaussianLab?.getLlmState?.().loaded === true);
  const llmLoaded = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    text: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    width: document.getElementById('lab-llm-download-bar')?.style.width ?? '',
    className: document.getElementById('lab-llm-download')?.className ?? '',
    title: document.getElementById('lab-llm-download')?.title ?? '',
    selectDisabled: document.getElementById('lab-llm-model')?.disabled ?? false,
    selected: document.getElementById('lab-llm-model')?.value ?? '',
    log: document.getElementById('lab-llm-log')?.textContent ?? '',
    live: window.__gaussianLab.getLiveState(),
    pressed: document.getElementById('lab-live-btn')?.getAttribute('aria-pressed') ?? '',
    unloadDisabled: document.getElementById('lab-llm-unload-btn')?.disabled ?? true,
    unloadTitle: document.getElementById('lab-llm-unload-btn')?.title ?? '',
  }));
  assert(
    llmLoaded.state.loaded && llmLoaded.state.backend === 'webgpu' &&
      llmLoaded.state.activeModelId === 'lfm3-1.7b' && llmLoaded.state.modelId === 'lfm3-1.7b' &&
      llmLoaded.text === 'Ready' && llmLoaded.width === '100%' &&
      llmLoaded.className.includes('is-ready') && llmLoaded.title.includes('Ready') &&
      llmLoaded.selectDisabled === false && llmLoaded.selected === 'lfm3-1.7b' &&
      llmLoaded.log.includes('LFM3-1.7B') && !llmLoaded.live.enabled && llmLoaded.pressed === 'false' &&
      !llmLoaded.unloadDisabled && /Unload/.test(llmLoaded.unloadTitle),
    `Live LLM loaded indicator mismatch: ${JSON.stringify(llmLoaded)}`,
  );
  await llmWebGpuPage.evaluate(() => {
    void window.__gaussianLab.sendLlmMessage('Emotion check');
  });
  await llmWebGpuPage.waitForFunction(
    () =>
      window.__gaussianLab?.getLlmState?.().messages.some(
        (message) =>
          message.role === 'assistant' && message.content.includes('Mock lfm3-1.7b: Emotion check'),
      ),
    null,
    { timeout: 5000 },
  );
  const llmLargePrompt = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    systemPrompt: window.__fakeLabWorkers.llmSystemPrompts.at(-1) ?? '',
  }));
  assert(
    llmLargePrompt.state.activeModelId === 'lfm3-1.7b' &&
      /on-device assistant inside Gaussian Avatar Live/.test(llmLargePrompt.systemPrompt) &&
      /Start every sentence with exactly one tag/.test(llmLargePrompt.systemPrompt) &&
      llmLargePrompt.systemPrompt.includes('Every sentence must have a tag, including later sentences') &&
      ['neutral', 'happy', 'sad', 'angry', 'surprised', 'curious', 'warm'].every((tag) =>
        llmLargePrompt.systemPrompt.includes(`[${tag}]`),
      ),
    `LFM3-1.7B should receive the emotion-tag instruction: ${JSON.stringify(llmLargePrompt)}`,
  );
  await llmWebGpuPage.click('#lab-llm-unload-btn');
  await llmWebGpuPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return state?.loaded === false && state?.activeModelId === null;
    },
    null,
    { timeout: 5000 },
  );
  const llmUnloaded = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    text: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    unloadDisabled: document.getElementById('lab-llm-unload-btn')?.disabled ?? false,
    selected: document.getElementById('lab-llm-model')?.value ?? '',
  }));
  assert(
    !llmUnloaded.state.loaded && llmUnloaded.state.activeModelId === null &&
      llmUnloaded.text === 'Idle' && llmUnloaded.unloadDisabled && llmUnloaded.selected === 'lfm3-1.7b',
    `Live LLM unload button mismatch: ${JSON.stringify(llmUnloaded)}`,
  );
  await llmWebGpuPage.selectOption('#lab-llm-model', 'lfm2.5-1.2b');
  await llmWebGpuPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return state?.modelId === 'lfm2.5-1.2b' && state?.loaded === false;
    },
    null,
    { timeout: 5000 },
  );
  const llmSwitched = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    selected: document.getElementById('lab-llm-model')?.value ?? '',
    text: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    className: document.getElementById('lab-llm-download')?.className ?? '',
    selectDisabled: document.getElementById('lab-llm-model')?.disabled ?? false,
    label: document.querySelector('#lab-llm-model option[value="lfm2.5-1.2b"]')?.textContent?.trim() ?? '',
  }));
  assert(
    llmSwitched.state.modelId === 'lfm2.5-1.2b' && llmSwitched.state.activeModelId === null &&
      llmSwitched.selected === 'lfm2.5-1.2b' && llmSwitched.text === 'Idle' &&
      !/is-(loading|ready|error)/.test(llmSwitched.className) && llmSwitched.selectDisabled === false &&
      llmSwitched.label.includes('LFM2.5-1.2B') && llmSwitched.label.includes('855 MB'),
    `Live LLM model selector switch mismatch: ${JSON.stringify(llmSwitched)}`,
  );
  await llmWebGpuPage.evaluate(() => {
    void window.__gaussianLab.loadLlmModel();
  });
  await llmWebGpuPage.waitForFunction(
    () => window.__gaussianLab?.getLlmState?.().activeModelId === 'lfm2.5-1.2b' &&
      window.__gaussianLab?.getLlmState?.().loaded === true,
    null,
    { timeout: 5000 },
  );
  await llmWebGpuPage.evaluate(() => {
    void window.__gaussianLab.sendLlmMessage('Emotion check');
  });
  await llmWebGpuPage.waitForFunction(
    () =>
      window.__gaussianLab?.getLlmState?.().messages.some(
        (message) =>
          message.role === 'assistant' && message.content.includes('Mock lfm2.5-1.2b: Emotion check'),
      ),
    null,
    { timeout: 5000 },
  );
  const llmMediumPrompt = await llmWebGpuPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    systemPrompt: window.__fakeLabWorkers.llmSystemPrompts.at(-1) ?? '',
  }));
  assert(
    llmMediumPrompt.state.activeModelId === 'lfm2.5-1.2b' &&
      /on-device assistant inside Gaussian Avatar Live/.test(llmMediumPrompt.systemPrompt) &&
      /Start every sentence with exactly one tag/.test(llmMediumPrompt.systemPrompt) &&
      llmMediumPrompt.systemPrompt.includes('Every sentence must have a tag, including later sentences') &&
      ['neutral', 'happy', 'sad', 'angry', 'surprised', 'curious', 'warm'].every((tag) =>
        llmMediumPrompt.systemPrompt.includes(`[${tag}]`),
      ),
    `LFM2.5-1.2B should receive the emotion-tag instruction: ${JSON.stringify(llmMediumPrompt)}`,
  );
  await llmWebGpuPage.screenshot({ path: join(artifactsDir, 'lab-llm-live-row.png') });
  await llmWebGpuContext.close();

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
  await llmWasmPage.evaluate(installFakeLabWorkers, { pocketTts: true, readyDelay: 700 });
  await llmWasmPage.evaluate(() => {
    void window.__gaussianLab.loadLlmModel();
  });
  await llmWasmPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return state?.hasWebGpu === false && state?.modelId === 'lfm2.5-350m' && state?.loading === true;
    },
    null,
    { timeout: 5000 },
  );
  const llmFallback = await llmWasmPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    selected: document.getElementById('lab-llm-model')?.value ?? '',
    text: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    label: document.querySelector('#lab-llm-model option[value="lfm2.5-350m"]')?.textContent?.trim() ?? '',
  }));
  assert(
    llmFallback.state.modelId === 'lfm2.5-350m' && llmFallback.state.modelId === llmFallback.selected &&
      llmFallback.state.loading && /^(\d+%|Loading…)$/.test(llmFallback.text) &&
      llmFallback.label.includes('LFM2.5-350M') && llmFallback.label.includes('490 MB'),
    `No-WebGPU Live LLM fallback selection mismatch: ${JSON.stringify(llmFallback)}`,
  );
  await llmWasmPage.waitForFunction(() => window.__gaussianLab?.getLlmState?.().loaded === true);
  await llmWasmPage.evaluate(() => {
    void window.__gaussianLab.sendLlmMessage('Fallback');
  });
  await llmWasmPage.waitForFunction(
    () => {
      const bubbles = Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg.is-assistant'));
      const lastText = (bubbles[bubbles.length - 1]?.querySelector('.lab-llm-body') ?? bubbles[bubbles.length - 1])?.textContent ?? '';
      return (
        window.__gaussianLab?.getLlmState?.().messages.some(
          (message) => message.role === 'assistant' && message.content.includes('Mock lfm2.5-350m: Fallback'),
        ) && lastText.includes('Mock lfm2.5-350m: Fallback')
      );
    },
    null,
    { timeout: 5000 },
  );
  const llmFallbackLoaded = await llmWasmPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    text: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    className: document.getElementById('lab-llm-download')?.className ?? '',
    bubbles: Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg')).map((el) => (el.querySelector('.lab-llm-body') ?? el).textContent ?? ''),
    systemPrompts: [...window.__fakeLabWorkers.llmSystemPrompts],
  }));
  assert(
    llmFallbackLoaded.state.activeModelId === 'lfm2.5-350m' &&
      llmFallbackLoaded.state.backend === 'wasm' &&
      llmFallbackLoaded.text === 'Ready' && llmFallbackLoaded.className.includes('is-ready') &&
      llmFallbackLoaded.bubbles.length === 2 &&
      llmFallbackLoaded.bubbles[1] === 'Mock lfm2.5-350m: Fallback' &&
      llmFallbackLoaded.systemPrompts.length === 1 &&
      /on-device assistant inside Gaussian Avatar Live/.test(llmFallbackLoaded.systemPrompts[0]) &&
      /Reply with only the words to speak aloud\. Never include stage directions/.test(
        llmFallbackLoaded.systemPrompts[0],
      ) &&
      !/Start every sentence with exactly one tag/.test(llmFallbackLoaded.systemPrompts[0]) &&
      !llmFallbackLoaded.systemPrompts[0].includes('[happy]'),
    `No-WebGPU Live LLM fallback load/reply/system prompt mismatch: ${JSON.stringify(llmFallbackLoaded)}`,
  );
  await llmWasmPage.evaluate(() => {
    void window.__gaussianLab.sendLlmMessage('Markdown');
  });
  await llmWasmPage.waitForFunction(
    () => {
      const bubbles = Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg.is-assistant'));
      const last = bubbles[bubbles.length - 1];
      return (
        window.__gaussianLab?.getLlmState?.().messages.some(
          (message) => message.role === 'assistant' && message.content.includes('## Formatting'),
        ) && last?.querySelector('.lab-llm-body h2')?.textContent === 'Formatting'
      );
    },
    null,
    { timeout: 5000 },
  );
  const markdownBubble = await llmWasmPage.evaluate(() => {
    const bubbles = Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg.is-assistant'));
    const last = bubbles[bubbles.length - 1];
    return {
      avatarLabel: window.__gaussianLab.avatars?.[0]?.label ?? '',
      author: last?.querySelector('.lab-llm-author')?.textContent ?? '',
      heading: last?.querySelector('.lab-llm-body h2')?.textContent ?? '',
      strong: Array.from(last?.querySelectorAll('.lab-llm-body strong') ?? []).map((node) => node.textContent ?? ''),
      inlineCode: last?.querySelector('.lab-llm-body p code')?.textContent ?? '',
      preCode: last?.querySelector('.lab-llm-body pre code')?.textContent ?? '',
      linkHref: last?.querySelector('.lab-llm-body a')?.getAttribute('href') ?? '',
      listItems: last?.querySelectorAll('.lab-llm-body li').length ?? 0,
      scripts: last?.querySelectorAll('script').length ?? 0,
      text: last?.textContent ?? '',
    };
  });
  assert(
    markdownBubble.author === markdownBubble.avatarLabel && markdownBubble.author.length > 0 &&
      markdownBubble.heading === 'Formatting' && markdownBubble.strong.includes('Bold') &&
      markdownBubble.inlineCode === 'code' && markdownBubble.preCode === 'const x = 1;' &&
      markdownBubble.linkHref === 'https://example.com' && markdownBubble.listItems === 2 &&
      markdownBubble.scripts === 0 && markdownBubble.text.includes('<script>alert(1)</script>'),
    `Markdown chat rendering mismatch: ${JSON.stringify(markdownBubble)}`,
  );
  await llmWasmPage.evaluate(() => {
    void window.__gaussianLab.sendLlmMessage('Show stage directions');
  });
  await llmWasmPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return (
        state?.generating === false &&
        state?.messages.some(
          (message) =>
            message.role === 'assistant' &&
            message.content.includes('Fair enough. Let us keep refining together.'),
        )
      );
    },
    null,
    { timeout: 5000 },
  );
  const llmStageDirections = await llmWasmPage.evaluate(() => {
    const state = window.__gaussianLab.getLlmState();
    const last = state.messages.at(-1);
    const bubbles = Array.from(document.querySelectorAll('#lab-llm-log .lab-llm-msg.is-assistant'));
    const lastBubble = bubbles.at(-1)?.querySelector('.lab-llm-body')?.textContent ?? '';
    return {
      content: last?.role === 'assistant' ? last.content : '',
      log: document.getElementById('lab-llm-log')?.textContent ?? '',
      lastBubble,
      emotions: last?.emotions ?? [],
    };
  });
  assert(
    !/\(leans slightly|softly, almost a pause\)/.test(llmStageDirections.content) &&
      !/\(leans slightly|softly, almost a pause\)/.test(llmStageDirections.log) &&
      !/\(leans slightly|softly, almost a pause\)/.test(llmStageDirections.lastBubble) &&
      llmStageDirections.content.includes('Hello! We are still in the early stages.') &&
      llmStageDirections.content.includes('Fair enough. Let us keep refining together.') &&
      llmStageDirections.emotions.length === 0,
    `Smallest-model stage directions leaked into chat: ${JSON.stringify(llmStageDirections)}`,
  );
  await llmWasmPage.screenshot({ path: join(artifactsDir, 'lab-llm-live-row-wasm.png') });
  await llmWasmContext.close();
  console.log('[lab-smoke] local LLM Live row selector/download indicator/left chat log work with mocked WebGPU and WASM fallback workers.');

  // 1e. Optional llama.cpp (wllama) WebGPU backend query/label wiring. The
  // real model/WASM load is covered by manual GPU testing, not this offline
  // smoke test; verify the selector, sizes and initial backend status here.
  const llamacppPage = await context.newPage();
  llamacppPage.on('pageerror', (error) => pageErrors.push(`[llamacpp] ${error.message}`));
  await llamacppPage.goto(
    `${baseUrl}/gaussian-lab.html?llmBackend=wllama&llmModel=lfm2.5-350m`,
    { waitUntil: 'domcontentloaded' },
  );
  await llamacppPage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  const llamacppInfo = await llamacppPage.evaluate(() => ({
    options: Array.from(document.querySelectorAll('#lab-llm-model option')).map((option) => ({
      value: option.value,
      label: option.textContent?.trim() ?? '',
    })),
    selected: document.getElementById('lab-llm-model')?.value ?? '',
    title: document.getElementById('lab-llm-download')?.title ?? '',
    state: window.__gaussianLab.getLlmState(),
  }));
  assert(
    llamacppInfo.options.map((option) => option.value).join(',') ===
      'lfm3-1.7b,lfm2.5-1.2b,lfm2.5-350m,gemini-3.5-flash-lite' &&
      llamacppInfo.options[0].label.includes('1.05 GB') &&
      llamacppInfo.options[1].label.includes('697 MB') &&
      llamacppInfo.options[2].label.includes('219 MB') &&
      llamacppInfo.selected === 'lfm2.5-350m' &&
      /llama\.cpp WebGPU/.test(llamacppInfo.title) &&
      /llama\.cpp WebGPU/.test(llamacppInfo.state.status),
    `llama.cpp WebGPU backend labels/status mismatch: ${JSON.stringify(llamacppInfo)}`,
  );
  await llamacppPage.close();

  // 1f. Optional Gemini cloud BYOK backend: key panel, local-only key storage,
  // key check, OpenAI-compatible SSE streaming, emotion parsing and forgetting.
  const geminiContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US' });
  const geminiPage = await geminiContext.newPage();
  geminiPage.on('pageerror', (error) => pageErrors.push(`[gemini] ${error.message}`));
  geminiPage.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`[gemini] ${message.text()}`);
  });
  geminiPage.on('requestfailed', (request) =>
    failedRequests.push(`[gemini] ${request.url()} — ${request.failure()?.errorText ?? 'failed'}`),
  );
  const geminiRequests = { models: [], chats: [] };
  const geminiCors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type',
  };
  await geminiPage.route('https://generativelanguage.googleapis.com/**', async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: geminiCors });
      return;
    }
    const authorization = request.headers()['authorization'] ?? '';
    if (request.url().includes('/v1beta/openai/models')) {
      geminiRequests.models.push(authorization);
      if (authorization === 'Bearer AIza-test-key') {
        await route.fulfill({
          status: 200,
          headers: { ...geminiCors, 'content-type': 'application/json' },
          body: JSON.stringify({ object: 'list', data: [{ id: 'gemini-3.5-flash-lite' }] }),
        });
      } else {
        await route.fulfill({
          status: 401,
          headers: { ...geminiCors, 'content-type': 'application/json' },
          body: JSON.stringify({ error: { message: 'API key not valid.' } }),
        });
      }
      return;
    }
    if (request.url().includes('/v1beta/openai/chat/completions')) {
      const body = request.postDataJSON();
      geminiRequests.chats.push({ authorization, body });
      const chunks = [
        { choices: [{ delta: { content: '[happy] Hello ' } }] },
        { choices: [{ delta: { content: 'from **Gemini**.' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 4 } },
      ];
      await route.fulfill({
        status: 200,
        headers: { ...geminiCors, 'content-type': 'text/event-stream' },
        body: chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
      });
      return;
    }
    await route.fulfill({ status: 404, headers: geminiCors, body: '' });
  });
  await geminiPage.goto(`${baseUrl}/gaussian-lab.html?bargeIn=0`, { waitUntil: 'domcontentloaded' });
  await geminiPage.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  const geminiInitial = await geminiPage.evaluate(() => ({
    options: Array.from(document.querySelectorAll('#lab-llm-model option')).map((option) => ({
      value: option.value,
      label: option.textContent?.trim() ?? '',
    })),
    keyButtonHidden: document.getElementById('lab-gemini-key-btn')?.hidden ?? true,
    panelHidden: document.getElementById('lab-gemini-panel')?.hidden ?? true,
    keyStored: localStorage.getItem('avatar-studio.gemini-api-key'),
  }));
  assert(
    geminiInitial.options.at(-1)?.value === 'gemini-3.5-flash-lite' &&
      geminiInitial.options.at(-1)?.label === 'Gemini 3.5 Flash-Lite · BYOK' &&
      geminiInitial.keyButtonHidden && geminiInitial.panelHidden && geminiInitial.keyStored === null,
    `Gemini BYOK initial UI mismatch: ${JSON.stringify(geminiInitial)}`,
  );
  await geminiPage.selectOption('#lab-llm-model', 'gemini-3.5-flash-lite');
  await geminiPage.waitForFunction(
    () =>
      document.getElementById('lab-llm-model')?.value === 'gemini-3.5-flash-lite' &&
      document.getElementById('lab-gemini-panel')?.hidden === false &&
      document.getElementById('lab-gemini-key-btn')?.hidden === false &&
      window.__gaussianLab?.getLlmState?.().modelId === 'gemini-3.5-flash-lite',
    null,
    { timeout: 5000 },
  );
  const geminiNoKey = await geminiPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    empty: document.getElementById('lab-llm-log')?.textContent ?? '',
    panelNote: document.getElementById('lab-gemini-key-status')?.textContent ?? '',
  }));
  assert(
    geminiNoKey.state.loaded === false && geminiNoKey.state.backend === null &&
      /Gemini free tier \(BYOK\)/.test(geminiNoKey.state.status) &&
      /BYOK/.test(geminiNoKey.empty) && /key/i.test(geminiNoKey.panelNote),
    `Gemini selected without key mismatch: ${JSON.stringify(geminiNoKey)}`,
  );
  await geminiPage.fill('#lab-gemini-key-input', 'AIza-test-key');
  await geminiPage.click('#lab-gemini-form button[type="submit"]');
  await geminiPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return (
        state?.activeModelId === 'gemini-3.5-flash-lite' &&
        state?.loaded === true &&
        state?.backend === 'gemini' &&
        document.getElementById('lab-gemini-panel')?.hidden === true
      );
    },
    null,
    { timeout: 5000 },
  );
  const geminiLoaded = await geminiPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    text: document.getElementById('lab-llm-download-text')?.textContent?.trim() ?? '',
    stored: localStorage.getItem('avatar-studio.gemini-api-key'),
    selected: document.getElementById('lab-llm-model')?.value ?? '',
    options: Array.from(document.querySelectorAll('#lab-llm-model option')).map((option) => option.textContent?.trim() ?? ''),
  }));
  assert(
    geminiLoaded.state.status === 'Ready · Gemini 3.5 Flash-Lite · Gemini API (BYOK)' &&
      geminiLoaded.text === 'Ready' && geminiLoaded.stored === 'AIza-test-key' &&
      geminiLoaded.selected === 'gemini-3.5-flash-lite' &&
      geminiLoaded.options.includes('Gemini 3.5 Flash-Lite · BYOK') &&
      geminiRequests.models.at(-1) === 'Bearer AIza-test-key',
    `Gemini BYOK key load mismatch: ${JSON.stringify(geminiLoaded)}`,
  );
  const geminiReply = await geminiPage.evaluate(() => window.__gaussianLab.sendLlmMessage('Hello Gemini'));
  await geminiPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return (
        state?.generating === false &&
        state?.messages.some(
          (message) => message.role === 'assistant' && message.content === 'Hello from **Gemini**.',
        )
      );
    },
    null,
    { timeout: 5000 },
  );
  const geminiChat = await geminiPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    log: document.getElementById('lab-llm-log')?.textContent ?? '',
  }));
  const chatRequest = geminiRequests.chats.at(-1);
  assert(
    geminiReply === 'Hello from **Gemini**.' &&
      geminiChat.state.messages.at(-1)?.emotions?.map((cue) => cue.emotion).join(',') === 'happy' &&
      geminiChat.log.includes('Hello from Gemini.') && !/\[happy\]/.test(geminiChat.log) &&
      chatRequest?.authorization === 'Bearer AIza-test-key' &&
      chatRequest?.body?.model === 'gemini-3.5-flash-lite' &&
      chatRequest?.body?.stream === true && chatRequest?.body?.temperature === 0.1 &&
      chatRequest?.body?.max_tokens === 128 &&
      chatRequest?.body?.messages?.[0]?.role === 'system' &&
      /Start every sentence with exactly one tag/.test(chatRequest.body.messages[0].content) &&
      chatRequest?.body?.messages?.at(-1)?.content === 'Hello Gemini',
    `Gemini BYOK streaming reply mismatch: ${JSON.stringify({ geminiReply, geminiChat, chatRequest })}`,
  );
  await geminiPage.click('#lab-gemini-key-btn');
  await geminiPage.waitForFunction(
    () => document.getElementById('lab-gemini-panel')?.hidden === false,
    null,
    { timeout: 5000 },
  );
  await geminiPage.click('#lab-gemini-forget-btn');
  await geminiPage.waitForFunction(
    () => {
      const state = window.__gaussianLab?.getLlmState?.();
      return (
        state?.loaded === false &&
        state?.activeModelId === null &&
        state?.backend === null &&
        localStorage.getItem('avatar-studio.gemini-api-key') === null
      );
    },
    null,
    { timeout: 5000 },
  );
  const geminiForgot = await geminiPage.evaluate(() => ({
    state: window.__gaussianLab.getLlmState(),
    input: document.getElementById('lab-gemini-key-input')?.value ?? '',
    status: document.getElementById('lab-gemini-key-status')?.textContent?.trim() ?? '',
  }));
  assert(
    /Gemini free tier \(BYOK\)/.test(geminiForgot.state.status) &&
      geminiForgot.input === '' && /Key removed/.test(geminiForgot.status),
    `Gemini BYOK forget-key mismatch: ${JSON.stringify(geminiForgot)}`,
  );
  await geminiPage.screenshot({ path: join(artifactsDir, 'lab-llm-gemini-byok.png') });
  await geminiContext.close();

  // 2. Smile button drives the happy ARKit preset and auto-clears.
  await page.click('#lab-smile-btn');
  await page.waitForFunction(
    () => (window.__gaussianLab?.getExpressionData().mouthSmileLeft ?? 0) > 0.6,
    null,
    { timeout: 10000 },
  );
  assert((await page.locator('#lab-smile-btn').getAttribute('aria-pressed')) === 'true', 'Smile toggle did not turn on.');
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(artifactsDir, 'lab-smile.png') });
  await page.waitForFunction(
    () =>
      document.getElementById('lab-smile-btn')?.getAttribute('aria-pressed') === 'false' &&
      (window.__gaussianLab?.getExpressionData().mouthSmileLeft ?? 1) < 0.12,
    null,
    { timeout: 9000 },
  );

  // 2b. Additional manual emotion test buttons drive their ARKit presets.
  const manualEmotionTests = [
    { id: 'lab-sad-btn', channel: 'mouthFrownLeft', min: 0.28 },
    { id: 'lab-angry-btn', channel: 'browDownLeft', min: 0.4 },
    { id: 'lab-surprised-btn', channel: 'eyeWideLeft', min: 0.35 },
    { id: 'lab-curious-btn', channel: 'browOuterUpLeft', min: 0.22 },
    { id: 'lab-warm-btn', channel: 'mouthSmileLeft', min: 0.25 },
  ];
  for (const test of manualEmotionTests) {
    await page.click(`#${test.id}`);
    await page.waitForFunction(
      ({ id, channel, min }) => {
        const lab = window.__gaussianLab;
        const data = lab?.getExpressionData?.() ?? {};
        return (
          document.getElementById(id)?.getAttribute('aria-pressed') === 'true' &&
          (data[channel] ?? 0) > min
        );
      },
      test,
      { timeout: 6000 },
    );
    await page.click(`#${test.id}`);
    await page.waitForFunction(
      ({ id, channel }) => {
        const lab = window.__gaussianLab;
        const data = lab?.getExpressionData?.() ?? {};
        return (
          document.getElementById(id)?.getAttribute('aria-pressed') === 'false' &&
          (data[channel] ?? 1) < 0.12
        );
      },
      test,
      { timeout: 6000 },
    );
  }
  await page.click('#lab-curious-btn');
  await page.waitForFunction(
    () => {
      const weights = window.__gaussianLab?.getExpressionData?.() ?? {};
      return (
        document.getElementById('lab-curious-btn')?.getAttribute('aria-pressed') === 'true' &&
        (weights.browOuterUpLeft ?? 0) > 0.2 &&
        (weights.browOuterUpLeft ?? 0) > (weights.browOuterUpRight ?? 0) + 0.05
      );
    },
    null,
    { timeout: 6000 },
  );
  await page.click('#lab-curious-btn');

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
      () => (window.__gaussianLab?.getExpressionData().mouthSmileLeft ?? 0) > 0.6,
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

  console.log('[lab-smoke] PASS — elf-me-01-refined 20k splats, manifest, notices/watermark, clean main page (no scene editor controls), buttons, live speech detection + auto language correction, Live STT → local LLM → streaming TTS conversation, head-turn drag (camera fixed), wheel zoom, reset, face-follow tracking + recenter, mobile layout.');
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
