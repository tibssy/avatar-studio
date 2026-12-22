import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
await import('../scripts/copy-mediapipe-assets.mjs');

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

let previewServer;
let browser;
let page;
let mobilePage;
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];

try {
  const fakeCamera = makeFakeCameraVideo();
  if (!fakeCamera) console.warn('[lab-smoke] ffmpeg not found; camera feed assertions will be skipped.');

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
      ...(fakeCamera ? [`--use-file-for-fake-video-capture=${fakeCamera}`] : []),
    ],
    ...(executablePath ? { executablePath } : {}),
  };
  browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    permissions: ['camera'],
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
      avatars: lab?.avatars,
      splats: lab?.renderer?.viewer?.gaussianSplatCount,
      rendererLoaded: Boolean(lab?.renderer),
      expressionChannels: Object.keys(lab?.getExpressionData() ?? {}).length,
      irisOcclusionLeft: lab?.renderer?.irisOcclusionConfig?.left_iris?.length ?? 0,
      irisOcclusionRight: lab?.renderer?.irisOcclusionConfig?.right_iris?.length ?? 0,
      watermarkText: watermark?.textContent?.trim() ?? '',
      watermarkVisible: Boolean(watermark && !watermark.hidden && watermark.getBoundingClientRect().width > 0),
      disclosureText: disclosure?.textContent?.trim() ?? '',
      disclosureVisible: Boolean(disclosure && disclosure.getBoundingClientRect().width > 0),
      noticesHref: noticesLink?.getAttribute('href') ?? '',
    };
  });
  assert(labInfo.avatar === 'elf-me-01-refined', `Default avatar should be elf-me-01-refined, got ${labInfo.avatar}`);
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
  assert(labInfo.watermarkText === 'AI Generated' && labInfo.watermarkVisible, `AI Generated badge missing: ${JSON.stringify(labInfo)}`);
  assert(
    labInfo.disclosureVisible && /Non-commercial/i.test(labInfo.disclosureText) && /AI-generated/i.test(labInfo.disclosureText),
    `Research disclosure missing: ${JSON.stringify(labInfo)}`,
  );
  assert(labInfo.noticesHref === './notices.html', `Notices link mismatch: ${labInfo.noticesHref}`);
  const noticesResponse = await page.request.get(`${baseUrl}/notices.html`);
  assert(noticesResponse.ok(), `notices.html failed to load: HTTP ${noticesResponse.status()}`);
  const noticesHtml = await noticesResponse.text();
  assert(noticesHtml.includes('CC BY-NC 4.0') && noticesHtml.includes('Elf me 01'), 'notices.html is missing licence or avatar information.');
  await page.waitForTimeout(1200);
  await page.screenshot({ path: join(artifactsDir, 'lab-desktop.png') });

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

  // 5. Orbit drag + wheel zoom + reset view.
  const cameraState = () => page.evaluate(() => {
    const viewer = window.__gaussianLab.renderer.viewer;
    return {
      position: viewer.camera.position.toArray(),
      target: window.__gaussianLab.controls.target.toArray(),
    };
  });
  const beforeOrbit = await cameraState();
  await page.mouse.move(640, 360);
  await page.mouse.down();
  await page.mouse.move(790, 360, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(900);
  const afterOrbit = await cameraState();
  assert(
    Math.abs(afterOrbit.position[0] - beforeOrbit.position[0]) > 0.08,
    `Orbit drag did not move the camera: ${JSON.stringify(afterOrbit.position)}`,
  );
  await page.mouse.move(640, 360);
  await page.mouse.wheel(0, -320);
  await page.waitForTimeout(700);
  const afterZoom = await cameraState();
  assert(afterZoom.position[2] < afterOrbit.position[2] - 0.02, 'Wheel zoom did not move the camera closer.');
  await page.screenshot({ path: join(artifactsDir, 'lab-orbit.png') });
  await page.click('#lab-reset-btn');
  await page.waitForTimeout(900);
  const afterReset = await cameraState();
  assert(
    Math.abs(afterReset.position[0]) < 0.08 && Math.abs(afterReset.position[2] - 0.62) < 0.08,
    `Reset view did not restore the camera: ${JSON.stringify(afterReset.position)}`,
  );

  // 6. Background selector (Studio / Gradient / Image) and lighting controls.
  const bgState = () => page.evaluate(() => window.__gaussianLab.getBackground());
  const lightState = () => page.evaluate(() => window.__gaussianLab.getLighting());
  await page.click('#lab-bg-btn');
  assert(await page.locator('#lab-bg-panel').isVisible(), 'Background panel should open.');
  const bgTabCount = await page.locator('#lab-bg-panel .lab-bg-tab').count();
  assert(bgTabCount === 3, `Expected 3 background tabs (Studio, Gradient, Image), got ${bgTabCount}`);
  await page.click('#lab-bg-panel .lab-bg-tab[data-bg="gradient"]');
  await page.click('.lab-swatch[data-label="Sunset"]');
  await page.waitForFunction(
    () => {
      const bg = window.__gaussianLab.getBackground();
      return bg.mode === 'gradient' && bg.hasSceneBackground && bg.textureReady;
    },
    null,
    { timeout: 10000 },
  );
  await page.waitForTimeout(600);
  await page.screenshot({ path: join(artifactsDir, 'lab-bg-gradient.png') });
  await page.click('#lab-bg-panel .lab-bg-tab[data-bg="image"]');
  await page.setInputFiles('#lab-bg-file', resolve(root, 'tests/fixtures/source-portrait.jpg'));
  await page.waitForFunction(
    () => {
      const bg = window.__gaussianLab.getBackground();
      return bg.mode === 'image' && bg.hasSceneBackground && bg.textureReady;
    },
    null,
    { timeout: 10000 },
  );
  await page.waitForTimeout(700);
  await page.screenshot({ path: join(artifactsDir, 'lab-bg-image.png') });
  await page.click('#lab-bg-panel .lab-bg-tab[data-bg="studio"]');
  await page.waitForFunction(
    () => {
      const bg = window.__gaussianLab.getBackground();
      return bg.mode === 'studio' && !bg.hasSceneBackground;
    },
    null,
    { timeout: 10000 },
  );
  await page.click('#lab-bg-close');
  assert(await page.locator('#lab-bg-panel').isHidden(), 'Background panel should close.');
  assert((await bgState()).mode === 'studio', 'Studio background should be restored.');

  await page.click('#lab-light-btn');
  assert(await page.locator('#lab-light-panel').isVisible(), 'Lighting panel should open.');
  assert(await page.locator('#lab-bg-panel').isHidden(), 'Opening lighting should close the background panel.');
  await page.click('.lab-light-swatch[data-color="#ffb36b"]');
  await page.evaluate(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('lab-light-brightness', '1.2');
    set('lab-light-intensity', '0.65');
    set('lab-light-x', '72');
    set('lab-light-y', '24');
    set('lab-light-z', '82');
  });
  const lighting = await lightState();
  assert(lighting.color.toLowerCase() === '#ffb36b', `Light color did not update: ${JSON.stringify(lighting)}`);
  assert(Math.abs(lighting.intensity - 0.65) < 0.01 && Math.abs(lighting.brightness - 1.2) < 0.01, `Lighting sliders did not update: ${JSON.stringify(lighting)}`);
  assert(Math.round(lighting.x) === 72 && Math.round(lighting.y) === 24 && Math.round(lighting.z) === 82, `Light position did not update: ${JSON.stringify(lighting)}`);
  assert(lighting.canvasFilter === 'brightness(1.2)', `Canvas brightness filter mismatch: ${lighting.canvasFilter}`);
  assert(lighting.shaderLighting === true, 'Dynamic face relighting shader was not installed.');
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(artifactsDir, 'lab-lighting.png') });
  await page.click('#lab-light-reset');
  const resetLighting = await lightState();
  assert(
    resetLighting.color.toLowerCase() === '#fff4e6' && Math.abs(resetLighting.intensity - 0.28) < 0.01
      && Math.abs(resetLighting.z - 68) < 0.01 && resetLighting.canvasFilter === '' && resetLighting.shaderLighting === true,
    `Lighting reset failed: ${JSON.stringify(resetLighting)}`,
  );
  await page.click('#lab-light-close');
  assert(await page.locator('#lab-light-panel').isHidden(), 'Lighting panel should close.');

  // 7. Camera tracking with a fake webcam feed (MediaPipe blendshapes + head pose).
  if (fakeCamera) {
    await page.click('#lab-camera-btn');
    await page.waitForFunction(
      () => /Camera driving your avatar/.test(document.querySelector('#lab-status')?.textContent ?? ''),
      null,
      { timeout: 45000 },
    );
    assert(await page.locator('#lab-preview').isVisible(), 'Camera preview should be visible while tracking.');
    assert((await page.locator('#lab-preview-state').innerText()).trim() === 'Tracking', 'Preview should report Tracking.');
    const tracking = await page.evaluate(() => {
      const lab = window.__gaussianLab;
      const weights = lab.getExpressionData();
      const maxSmile = Math.max(weights.mouthSmileLeft ?? 0, weights.mouthSmileRight ?? 0);
      return { tracking: lab.isTracking(), maxSmile, pose: lab.getNeckPose() };
    });
    assert(tracking.tracking === true, 'Lab did not report active camera tracking.');
    assert(tracking.pose && Array.isArray(tracking.pose.head), 'Neck pose was not driven while tracking.');
    console.log(`[lab-smoke] camera tracking active; maxSmile=${tracking.maxSmile.toFixed(3)}`);
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(artifactsDir, 'lab-camera.png') });
    await page.click('#lab-camera-btn');
    await page.waitForFunction(
      () => document.querySelector('#lab-preview')?.hasAttribute('hidden') === true,
      null,
      { timeout: 5000 },
    );
    assert(!(await page.evaluate(() => window.__gaussianLab.isTracking())), 'Tracking should stop after Stop camera.');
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

  console.log('[lab-smoke] PASS — elf-me-01-refined 20k splats, manifest, notices/watermark, backgrounds (gradient/image/studio), lighting controls, buttons, orbit, reset, camera tracking, mobile layout.');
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
}
