import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { existsSync as exists, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
mkdirSync(resolve(root, 'test-artifacts'), { recursive: true });
process.env.VITE_SUPABASE_URL = 'https://test.supabase.co';
process.env.VITE_SUPABASE_ANON_KEY = 'test-publishable-key';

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
    if (!exists(cacheRoot)) continue;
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

let server;
let browser;
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];

try {
  await build({ root, logLevel: 'warn' });
  server = await preview({
    root,
    logLevel: 'warn',
    preview: { host: '127.0.0.1', port: 4182, strictPort: false },
  });
  const address = server.httpServer.address();
  const port = address && typeof address === 'object' ? address.port : 4182;
  const origin = `http://127.0.0.1:${port}`;

  const executablePath = findChromiumExecutable();
  browser = await chromium.launch({
    headless: true,
    args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=swiftshader'],
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });

  let uploadedZip = null;
  const patches = [];
  let row = {
    id: 'elf-me-01-refined-v2',
    label: 'Elf me 01 v2',
    subtitle: 'LAM-20K · elf-me-01 refined v2 · Blender edit · 20,018 Gaussians · 4.1 MB ZIP',
    url: `${origin}/avatars/elf-me-01-refined.zip`,
    storage_path: 'elf-editor-test.zip',
    published: true,
    is_default: false,
    is_favorite: false,
    thumbnail_url: null,
    background: { mode: 'studio' },
    lighting: { color: '#fff4e6', intensity: 0.28, brightness: 1.0, x: 32, y: 22, z: 68 },
  };
  await context.route('**/rest/v1/rpc/is_admin', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: 'true' }),
  );
  await context.route('**/rest/v1/rpc/get_avatar_manifest', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        default: 'elf-me-01-refined-v2',
        avatars: [{ id: 'elf-me-01-refined-v2', label: row.label, subtitle: row.subtitle, url: `${origin}/avatars/elf-me-01-refined.zip` }],
      }),
    }),
  );
  await context.route('**/rest/v1/avatars**', async (route) => {
    const request = route.request();
    if (request.method() === 'PATCH') {
      const body = JSON.parse(request.postData() || '{}');
      patches.push(body);
      row = { ...row, ...body };
      await route.fulfill({ status: 204, body: '' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(row) });
  });
  await context.route('**/storage/v1/object/avatars/**', async (route) => {
    uploadedZip = Buffer.from(route.request().postDataBuffer() ?? []);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ Key: 'avatars/elf-editor-test.zip' }),
    });
  });
  let uploadedBackground = null;
  await context.route('**/storage/v1/object/backgrounds/**', async (route) => {
    uploadedBackground = Buffer.from(route.request().postDataBuffer() ?? []);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ Key: 'backgrounds/bg.jpg' }),
    });
  });
  await context.route('**/storage/v1/object/thumbnails/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );
  await context.route('**/storage/v1/object/public/backgrounds/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'image/jpeg',
      body: readFileSync(resolve(root, 'tests/fixtures/source-portrait.jpg')),
    }),
  );
  await context.addInitScript(() => {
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

  const page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('requestfailed', (request) => failedRequests.push(`${request.url()} — ${request.failure()?.errorText ?? 'failed'}`));

  await page.goto(`${origin}/avatar-editor.html?avatar=elf-me-01-refined-v2`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__avatarEditor?.getState?.().loaded === true, null, { timeout: 30000 });
  const initial = await page.evaluate(() => window.__avatarEditor.getState());
  assert(initial.splats === 20018, `Expected 20,018 splats, got ${initial.splats}`);
  assert(initial.editedCount === 0, `Expected clean initial state, got ${initial.editedCount}`);
  assert(initial.storagePath === 'elf-editor-test.zip', `Unexpected storage path: ${initial.storagePath}`);
  assert(initial.neighborsReady === false, 'Neighbor graph should be built lazily after load.');
  const removedUi = await page.evaluate(() => ({
    ids: ['ed-bg-tabs', 'ed-bg-file', 'ed-bg-preview', 'ed-light-color', 'ed-light-brightness', 'ed-light-reset'].filter(
      (id) => document.getElementById(id) !== null,
    ),
    saveDisabled: document.getElementById('ed-save')?.disabled === true,
  }));
  assert(removedUi.ids.length === 0, `Avatar editor should not expose background/lighting controls: ${removedUi.ids.join(', ')}`);
  assert(removedUi.saveDisabled, 'Save should be disabled until there are sculpt edits.');

  const box = await page.locator('#ed-viewport').boundingBox();
  assert(box && box.width > 200 && box.height > 200, `Viewport has no size: ${JSON.stringify(box)}`);
  const cx = box.x + box.width * 0.5;
  const cy = box.y + box.height * 0.48;
  const state = () => page.evaluate(() => window.__avatarEditor.getState());

  // Elevate brush: hold to raise the surface, undo/redo, smooth, push, reset.
  await page.click('.ed-tool[data-tool="elevate"]');
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForTimeout(450);
  await page.mouse.up();
  await page.waitForTimeout(150);
  const elevated = await state();
  assert(elevated.tool === 'elevate' && elevated.editedCount > 0, `Elevate did not edit splats: ${JSON.stringify(elevated)}`);
  assert(elevated.undoDepth === 1 && elevated.redoDepth === 0, `Undo/redo state mismatch after elevate: ${JSON.stringify(elevated)}`);

  await page.click('#ed-undo');
  const undone = await state();
  assert(undone.editedCount === 0 && undone.undoDepth === 0 && undone.redoDepth === 1, `Undo failed: ${JSON.stringify(undone)}`);
  await page.click('#ed-redo');
  const redone = await state();
  assert(redone.editedCount === elevated.editedCount && redone.undoDepth === 1 && redone.redoDepth === 0, `Redo failed: ${JSON.stringify(redone)}`);

  await page.click('.ed-tool[data-tool="smooth"]');
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.waitForTimeout(260);
  await page.mouse.up();
  await page.waitForTimeout(150);
  const smoothed = await state();
  assert(smoothed.undoDepth === 2 && smoothed.message.includes('applied'), `Smooth failed: ${JSON.stringify(smoothed)}`);
  assert(smoothed.neighborsReady === true, 'Smooth brush should initialize the lazy neighbor graph.');

  await page.click('.ed-tool[data-tool="flatten"]');
  await page.mouse.move(cx - 18, cy + 12);
  await page.mouse.down();
  await page.waitForTimeout(220);
  await page.mouse.up();
  await page.waitForTimeout(150);
  const flattened = await state();
  assert(flattened.tool === 'flatten' && flattened.undoDepth === 3 && flattened.message.includes('applied'), `Flatten failed: ${JSON.stringify(flattened)}`);

  await page.click('.ed-tool[data-tool="push"]');
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 40, cy - 18, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const pushed = await state();
  assert(pushed.undoDepth === 4 && pushed.editedCount > 0, `Push failed: ${JSON.stringify(pushed)}`);

  await page.click('#ed-reset');
  const reset = await state();
  assert(reset.editedCount === 0, `Reset failed: ${JSON.stringify(reset)}`);
  await page.click('#ed-undo');
  const undoReset = await state();
  assert(undoReset.editedCount === pushed.editedCount, `Undo reset failed: ${JSON.stringify(undoReset)}`);

  // Face width slider: stretch/slim facial splats with soft falloff,
  // restoring correctly through undo/redo/reset and saving into the ZIP.
  const faceWidthIndices = {
    cheekR: 11988,
    cheekL: 15145,
    eyeR: 10170,
    earR: 31,
    backHead: 7249,
    hatTop: 7447,
    neck: 3228,
  };
  const readFaceWidth = () =>
    page.evaluate((indices) => {
      const slider = document.getElementById('ed-face-width');
      const out = document.getElementById('ed-face-width-out');
      const editor = window.__avatarEditor;
      return {
        state: editor.getState(),
        sliderValue: slider?.value ?? '',
        sliderDisabled: slider?.disabled ?? true,
        sliderMin: slider?.min ?? '',
        sliderMax: slider?.max ?? '',
        out: out?.textContent ?? '',
        message: document.getElementById('ed-message')?.textContent ?? '',
        centers: Object.fromEntries(
          Object.entries(indices).map(([name, index]) => [name, editor.getCenter(index)]),
        ),
      };
    }, faceWidthIndices);
  const setFaceWidth = (percent) =>
    page.evaluate((value) => {
      const input = document.getElementById('ed-face-width');
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, percent);
  const assertCenterClose = (actual, expected, label) => {
    assert(
      actual && expected && actual.every((value, index) => Math.abs(value - expected[index]) < 1e-5),
      `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  };
  const faceInitial = await readFaceWidth();
  assert(
    faceInitial.sliderValue === '100' &&
      faceInitial.out === '100%' &&
      !faceInitial.sliderDisabled &&
      faceInitial.sliderMin === '80' &&
      faceInitial.sliderMax === '120' &&
      faceInitial.state.faceWidth === 1,
    `Face width slider initial state mismatch: ${JSON.stringify({ slider: faceInitial.sliderValue, out: faceInitial.out, disabled: faceInitial.sliderDisabled, state: faceInitial.state.faceWidth })}`,
  );

  await setFaceWidth(115);
  const faceRounder = await readFaceWidth();
  assert(
    faceRounder.state.faceWidth === 1.15 &&
      faceRounder.sliderValue === '115' &&
      faceRounder.out === '115%' &&
      faceRounder.state.editedCount > 15000 &&
      /rounder/.test(faceRounder.message),
    `Face width widening failed: ${JSON.stringify({ width: faceRounder.state.faceWidth, edited: faceRounder.state.editedCount, out: faceRounder.out, message: faceRounder.message })}`,
  );
  for (const name of ['cheekR', 'cheekL', 'eyeR', 'earR', 'backHead']) {
    const before = faceInitial.centers[name];
    const after = faceRounder.centers[name];
    assert(
      Math.abs(after[0] - before[0] * 1.15) < 1e-5 &&
        Math.abs(after[1] - before[1]) < 1e-5 &&
        Math.abs(after[2] - before[2]) < 1e-5,
      `Face splat ${name} did not widen by 15% around x=0: before=${JSON.stringify(before)}, after=${JSON.stringify(after)}`,
    );
  }
  for (const name of ['hatTop', 'neck']) {
    assertCenterClose(faceRounder.centers[name], faceInitial.centers[name], `Face falloff should leave ${name} untouched`);
  }

  await page.click('#ed-undo');
  const faceUndo = await readFaceWidth();
  assert(
    faceUndo.state.faceWidth === 1 &&
      faceUndo.sliderValue === '100' &&
      faceUndo.out === '100%' &&
      faceUndo.state.editedCount === undoReset.editedCount,
    `Undo face width failed: ${JSON.stringify({ width: faceUndo.state.faceWidth, slider: faceUndo.sliderValue, edited: faceUndo.state.editedCount })}`,
  );
  assertCenterClose(faceUndo.centers.cheekR, faceInitial.centers.cheekR, 'Undo should restore the widened cheek');

  await page.click('#ed-redo');
  const faceRedo = await readFaceWidth();
  assert(
    faceRedo.state.faceWidth === 1.15 &&
      faceRedo.sliderValue === '115' &&
      Math.abs(faceRedo.centers.cheekR[0] - faceInitial.centers.cheekR[0] * 1.15) < 1e-5,
    `Redo face width failed: ${JSON.stringify({ width: faceRedo.state.faceWidth, slider: faceRedo.sliderValue, cheek: faceRedo.centers.cheekR })}`,
  );

  await setFaceWidth(85);
  const faceSlimmer = await readFaceWidth();
  assert(
    faceSlimmer.state.faceWidth === 0.85 &&
      faceSlimmer.out === '85%' &&
      /slimmer/.test(faceSlimmer.message) &&
      Math.abs(faceSlimmer.centers.cheekR[0] - faceInitial.centers.cheekR[0] * 0.85) < 1e-5,
    `Face width slimming failed: ${JSON.stringify({ width: faceSlimmer.state.faceWidth, out: faceSlimmer.out, message: faceSlimmer.message, cheek: faceSlimmer.centers.cheekR })}`,
  );
  await page.click('#ed-undo');
  const faceBackToRounder = await readFaceWidth();
  assert(
    faceBackToRounder.state.faceWidth === 1.15 &&
      Math.abs(faceBackToRounder.centers.cheekR[0] - faceInitial.centers.cheekR[0] * 1.15) < 1e-5,
    `Undo slim face width failed: ${JSON.stringify({ width: faceBackToRounder.state.faceWidth, cheek: faceBackToRounder.centers.cheekR })}`,
  );

  await page.click('#ed-reset');
  const faceReset = await readFaceWidth();
  assert(
    faceReset.state.faceWidth === 1 &&
      faceReset.sliderValue === '100' &&
      faceReset.out === '100%' &&
      faceReset.state.editedCount === 0,
    `Reset should clear the face width slider: ${JSON.stringify({ width: faceReset.state.faceWidth, slider: faceReset.sliderValue, edited: faceReset.state.editedCount })}`,
  );
  await page.click('#ed-undo');
  const faceAfterResetUndo = await readFaceWidth();
  assert(
    faceAfterResetUndo.state.faceWidth === 1.15 &&
      faceAfterResetUndo.sliderValue === '115' &&
      Math.abs(faceAfterResetUndo.centers.cheekR[0] - faceInitial.centers.cheekR[0] * 1.15) < 1e-5,
    `Undo reset should restore face width: ${JSON.stringify({ width: faceAfterResetUndo.state.faceWidth, slider: faceAfterResetUndo.sliderValue, cheek: faceAfterResetUndo.centers.cheekR })}`,
  );

  // Eraser brush: hides splats under the drag by setting their opacity logit,
  // and works with undo/redo and saving.
  await page.click('.ed-tool[data-tool="eraser"]');
  const preEraser = await page.evaluate(() => ({
    state: window.__avatarEditor.getState(),
    strengthDisabled: document.getElementById('ed-strength')?.disabled ?? false,
    depthDisabled: document.getElementById('ed-depth')?.disabled ?? false,
    hasEraserButton: Boolean(document.querySelector('.ed-tool[data-tool="eraser"]')),
  }));
  assert(
    preEraser.hasEraserButton &&
      preEraser.state.tool === 'eraser' &&
      preEraser.state.erasedCount === 0 &&
      preEraser.strengthDisabled === true &&
      preEraser.depthDisabled === true,
    `Eraser tool state mismatch: ${JSON.stringify({ tool: preEraser.state.tool, erased: preEraser.state.erasedCount, strengthDisabled: preEraser.strengthDisabled, depthDisabled: preEraser.depthDisabled, hasButton: preEraser.hasEraserButton })}`,
  );
  await page.mouse.move(cx + 28, cy - 18);
  await page.mouse.down();
  await page.mouse.move(cx + 28, cy + 22, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(180);
  const erased = await page.evaluate(() => {
    const editor = window.__avatarEditor;
    const state = editor.getState();
    const erasedIndices = editor.findErasedIndices();
    return {
      state,
      erasedIndices,
      opacity: erasedIndices.length > 0 ? editor.getOpacity(erasedIndices[0]) : null,
    };
  });
  assert(
    erased.state.erasedCount > 0 &&
      erased.erasedIndices.length === erased.state.erasedCount &&
      erased.state.editedCount >= preEraser.state.editedCount &&
      /Splats erased/.test(erased.state.message),
    `Eraser did not erase splats: ${JSON.stringify({ erased: erased.state.erasedCount, indices: erased.erasedIndices.length, edited: erased.state.editedCount, message: erased.state.message })}`,
  );
  assert(
    erased.opacity && erased.opacity.logit <= -29.9 && erased.opacity.opacity < 0.01,
    `Erased splat opacity was not hidden: ${JSON.stringify(erased.opacity)}`,
  );
  const erasedIndex = erased.erasedIndices[0];

  await page.click('#ed-undo');
  const eraserUndo = await page.evaluate((index) => ({
    state: window.__avatarEditor.getState(),
    opacity: window.__avatarEditor.getOpacity(index),
  }), erasedIndex);
  assert(
    eraserUndo.state.erasedCount === 0 &&
      eraserUndo.state.editedCount === preEraser.state.editedCount &&
      eraserUndo.opacity &&
      eraserUndo.opacity.logit > -29 &&
      eraserUndo.opacity.opacity > 0.01,
    `Undo eraser failed: ${JSON.stringify({ erased: eraserUndo.state.erasedCount, edited: eraserUndo.state.editedCount, opacity: eraserUndo.opacity })}`,
  );

  await page.click('#ed-redo');
  const eraserRedo = await page.evaluate((index) => ({
    state: window.__avatarEditor.getState(),
    opacity: window.__avatarEditor.getOpacity(index),
  }), erasedIndex);
  assert(
    eraserRedo.state.erasedCount === erased.state.erasedCount &&
      eraserRedo.state.editedCount === erased.state.editedCount &&
      eraserRedo.opacity &&
      eraserRedo.opacity.logit <= -29.9,
    `Redo eraser failed: ${JSON.stringify({ erased: eraserRedo.state.erasedCount, edited: eraserRedo.state.editedCount, opacity: eraserRedo.opacity })}`,
  );

  // Blur brush: enlarges Gaussian scales on the selected splats and updates
  // the preview size; undo/redo restores them.
  await page.click('.ed-tool[data-tool="blur"]');
  await page.mouse.move(cx - 16, cy + 6);
  await page.mouse.down();
  await page.waitForTimeout(320);
  await page.mouse.up();
  await page.waitForTimeout(140);
  const blurred = await page.evaluate(() => {
    const editor = window.__avatarEditor;
    const editorState = editor.getState();
    const blurredIndices = editor.findBlurredIndices();
    return {
      state: editorState,
      blurredIndices,
      scale: blurredIndices.length > 0 ? editor.getScale(blurredIndices[0]) : null,
    };
  });
  assert(
    blurred.state.tool === 'blur' &&
      blurred.blurredIndices.length > 0 &&
      blurred.state.blurredCount === blurred.blurredIndices.length &&
      blurred.scale &&
      blurred.scale.size > 0.0005,
    `Blur brush did not enlarge splats: ${JSON.stringify({ tool: blurred.state.tool, count: blurred.state.blurredCount, indices: blurred.blurredIndices.length, scale: blurred.scale })}`,
  );
  const blurredIndex = blurred.blurredIndices[0];
  const blurredScale = blurred.scale;
  await page.click('#ed-undo');
  const blurUndo = await state();
  assert(blurUndo.blurredCount === 0, `Undo blur failed: ${JSON.stringify(blurUndo)}`);
  await page.click('#ed-redo');
  const blurRedo = await page.evaluate((index) => ({
    state: window.__avatarEditor.getState(),
    scale: window.__avatarEditor.getScale(index),
  }), blurredIndex);
  assert(
    blurRedo.state.blurredCount === blurred.state.blurredCount &&
      blurRedo.scale &&
      Math.abs(blurRedo.scale.scale0 - blurredScale.scale0) < 1e-5,
    `Redo blur failed: ${JSON.stringify({ count: blurRedo.state.blurredCount, scale: blurRedo.scale })}`,
  );

  // Transparent brush: each click reduces opacity by the configured small
  // percentage step (default 5%), and repeated clicks fade further.
  await page.click('.ed-tool[data-tool="transparent"]');
  const transparencyUi = await page.evaluate(() => ({
    tool: window.__avatarEditor.getState().tool,
    stepRowHidden: document.getElementById('ed-transparency-step-row')?.hidden ?? true,
    stepValue: document.getElementById('ed-transparency-step')?.value ?? '',
    stepOut: document.getElementById('ed-transparency-step-out')?.textContent ?? '',
    strengthDisabled: document.getElementById('ed-strength')?.disabled ?? false,
    depthDisabled: document.getElementById('ed-depth')?.disabled ?? false,
    hasButton: Boolean(document.querySelector('.ed-tool[data-tool="transparent"]')),
  }));
  assert(
    transparencyUi.hasButton &&
      transparencyUi.tool === 'transparent' &&
      transparencyUi.stepRowHidden === false &&
      transparencyUi.stepValue === '5' &&
      transparencyUi.stepOut === '5%' &&
      transparencyUi.strengthDisabled === true &&
      transparencyUi.depthDisabled === false,
    `Transparent tool UI mismatch: ${JSON.stringify(transparencyUi)}`,
  );
  await page.mouse.click(cx, cy);
  await page.waitForTimeout(140);
  const fadedOnce = await page.evaluate(() => {
    const editor = window.__avatarEditor;
    const editorState = editor.getState();
    const fadedIndices = editor.findFadedIndices();
    const first = fadedIndices.length > 0 ? fadedIndices[0] : null;
    return {
      state: editorState,
      fadedIndices,
      opacity: first !== null ? editor.getOpacity(first) : null,
      baseline: first !== null ? editor.getBaselineOpacity(first) : null,
    };
  });
  assert(
    fadedOnce.state.fadedCount > 0 &&
      fadedOnce.fadedIndices.length === fadedOnce.state.fadedCount &&
      fadedOnce.opacity &&
      fadedOnce.baseline,
    `Transparent brush did not fade splats: ${JSON.stringify({ count: fadedOnce.state.fadedCount, indices: fadedOnce.fadedIndices.length, opacity: fadedOnce.opacity })}`,
  );
  const fadedIndex = fadedOnce.fadedIndices[0];
  const firstDrop = fadedOnce.baseline.opacity - fadedOnce.opacity.opacity;
  assert(
    firstDrop > 0.0001 && firstDrop <= 0.0505,
    `Fade step should be a few percent (5% max): ${JSON.stringify({ firstDrop })}`,
  );
  await page.mouse.click(cx, cy);
  await page.waitForTimeout(140);
  const fadedTwice = await page.evaluate((index) => ({
    state: window.__avatarEditor.getState(),
    opacity: window.__avatarEditor.getOpacity(index),
  }), fadedIndex);
  const secondDrop = fadedOnce.opacity.opacity - fadedTwice.opacity.opacity;
  assert(
    secondDrop > 0.0001 &&
      secondDrop <= 0.055 &&
      Math.abs(secondDrop - firstDrop) < 0.01 &&
      /Splats faded/.test(fadedTwice.state.message),
    `Second fade step mismatch: ${JSON.stringify({ firstDrop, secondDrop, message: fadedTwice.state.message })}`,
  );
  await page.click('#ed-undo');
  const fadeUndo = await page.evaluate((index) => ({
    state: window.__avatarEditor.getState(),
    opacity: window.__avatarEditor.getOpacity(index),
  }), fadedIndex);
  assert(
    fadeUndo.state.fadedCount > 0 &&
      fadeUndo.opacity &&
      Math.abs(fadeUndo.opacity.opacity - fadedOnce.opacity.opacity) < 1e-4,
    `Undo transparent brush failed: ${JSON.stringify({ count: fadeUndo.state.fadedCount, opacity: fadeUndo.opacity, expected: fadedOnce.opacity })}`,
  );
  await page.click('#ed-redo');
  const fadeRedo = await page.evaluate((index) => ({
    state: window.__avatarEditor.getState(),
    opacity: window.__avatarEditor.getOpacity(index),
  }), fadedIndex);
  assert(
    fadeRedo.state.fadedCount > 0 &&
      fadeRedo.opacity &&
      Math.abs(fadeRedo.opacity.opacity - fadedTwice.opacity.opacity) < 1e-4,
    `Redo transparent brush failed: ${JSON.stringify({ count: fadeRedo.state.fadedCount, opacity: fadeRedo.opacity, expected: fadedTwice.opacity })}`,
  );

  // Apply one more brush stroke and save (mock Supabase storage + row update).
  await page.click('.ed-tool[data-tool="elevate"]');
  await page.mouse.move(cx - 10, cy + 15);
  await page.mouse.down();
  await page.waitForTimeout(260);
  await page.mouse.up();
  await page.waitForTimeout(120);
  await page.click('#ed-save');
  await page.waitForFunction(
    () => /Saved to database/.test(window.__avatarEditor.getState().message),
    null,
    { timeout: 60000 },
  );
  const savedEditorState = await readFaceWidth();
  assert(
    savedEditorState.state.faceWidth === 1 &&
      savedEditorState.sliderValue === '100' &&
      savedEditorState.out === '100%' &&
      savedEditorState.state.editedCount === 0 &&
      savedEditorState.state.erasedCount >= erased.state.erasedCount &&
      savedEditorState.state.blurredCount === 0 &&
      savedEditorState.state.fadedCount === 0 &&
      !savedEditorState.sliderDisabled,
    `Save should bake and neutralize the face width slider and keep erased splats hidden: ${JSON.stringify({ width: savedEditorState.state.faceWidth, slider: savedEditorState.sliderValue, out: savedEditorState.out, edited: savedEditorState.state.editedCount, erased: savedEditorState.state.erasedCount, expectedErased: erased.state.erasedCount, blurred: savedEditorState.state.blurredCount, faded: savedEditorState.state.fadedCount, disabled: savedEditorState.sliderDisabled })}`,
  );
  assert(uploadedZip && uploadedZip.length > 3_000_000, `Edited ZIP was not uploaded or is too small: ${uploadedZip?.length}`);
  assert(!uploadedBackground, 'Avatar sculpt editor must not upload background images.');
  const savedPatch = patches.find((patch) => 'storage_path' in patch);
  assert(savedPatch, `No avatars UPDATE was sent: ${JSON.stringify(patches)}`);
  assert(
    Object.keys(savedPatch).sort().join(',') === 'storage_path,url',
    `Avatar editor should only update url/storage_path: ${JSON.stringify(savedPatch)}`,
  );
  assert(savedPatch.storage_path === 'elf-editor-test.zip', `Unexpected storage path: ${JSON.stringify(savedPatch)}`);
  const savedUrl = new URL(savedPatch.url);
  assert(
    savedUrl.pathname.endsWith('/avatars/elf-editor-test.zip') && savedUrl.searchParams.has('v'),
    `Saved ZIP URL must be cache-busted with a version query: ${savedPatch.url}`,
  );

  const savedZip = await JSZip.loadAsync(uploadedZip);
  const names = Object.keys(savedZip.files).filter((name) => !savedZip.files[name].dir).sort();
  assert(names.includes('elf-editor-test/offset.ply'), `Saved ZIP missing offset.ply: ${names.join(', ')}`);
  for (const required of ['skin.glb', 'animation.glb', 'vertex_order.json', 'iris_occlusion.json']) {
    assert(names.includes(`elf-editor-test/${required}`), `Saved ZIP missing ${required}`);
  }
  const originalZip = await JSZip.loadAsync(readFileSync(resolve(root, 'public/avatars/elf-me-01-refined.zip')));
  const originalPly = await originalZip.file('elf-me-01-refined/offset.ply').async('uint8array');
  const savedPly = await savedZip.file('elf-editor-test/offset.ply').async('uint8array');
  assert(savedPly.length === originalPly.length, `Edited PLY size changed: ${savedPly.length} vs ${originalPly.length}`);
  const headerEnd = Buffer.from(savedPly).indexOf(Buffer.from('end_header\n')) + 'end_header\n'.length;
  let changedRows = 0;
  for (let rowIndex = 0; rowIndex < 20018; rowIndex += 1) {
    const offset = headerEnd + rowIndex * 68;
    if (Buffer.compare(Buffer.from(savedPly.subarray(offset, offset + 12)), Buffer.from(originalPly.subarray(offset, offset + 12))) !== 0) {
      changedRows += 1;
    }
  }
  assert(changedRows > 15000 && changedRows < 20018, `Saved PLY should rewrite edited rows only, got ${changedRows} changed rows.`);
  const unchangedRowIndices = [7447, 3228];
  for (const rowIndex of unchangedRowIndices) {
    const offset = headerEnd + rowIndex * 68;
    assert(
      Buffer.compare(Buffer.from(savedPly.subarray(offset, offset + 12)), Buffer.from(originalPly.subarray(offset, offset + 12))) === 0,
      `Row ${rowIndex} should remain byte-identical after face-width falloff.`,
    );
  }
  const faceRowOffset = headerEnd + 11988 * 68;
  assert(
    Buffer.compare(Buffer.from(savedPly.subarray(faceRowOffset, faceRowOffset + 12)), Buffer.from(originalPly.subarray(faceRowOffset, faceRowOffset + 12))) !== 0,
    'Face-width slider edit was not baked into the saved offset.ply.',
  );
  const savedView = new DataView(savedPly.buffer, savedPly.byteOffset, savedPly.byteLength);
  const originalView = new DataView(originalPly.buffer, originalPly.byteOffset, originalPly.byteLength);
  const erasedRowOffset = headerEnd + erasedIndex * 68;
  const savedOpacityLogit = savedView.getFloat32(erasedRowOffset + 36, true);
  const originalOpacityLogit = originalView.getFloat32(erasedRowOffset + 36, true);
  assert(
    savedOpacityLogit <= -29.9 && Math.abs(originalOpacityLogit - savedOpacityLogit) > 1,
    `Erased splat opacity was not baked into offset.ply: original=${originalOpacityLogit}, saved=${savedOpacityLogit}`,
  );
  const blurredRowOffset = headerEnd + blurredIndex * 68;
  assert(
    savedView.getFloat32(blurredRowOffset + 40, true) >
      originalView.getFloat32(blurredRowOffset + 40, true) + 0.001 &&
      savedView.getFloat32(blurredRowOffset + 44, true) >
        originalView.getFloat32(blurredRowOffset + 44, true) + 0.001,
    `Blurred splat scale was not baked into offset.ply: original=${originalView.getFloat32(blurredRowOffset + 40, true)}, saved=${savedView.getFloat32(blurredRowOffset + 40, true)}`,
  );
  const fadedRowOffset = headerEnd + fadedIndex * 68;
  assert(
    savedView.getFloat32(fadedRowOffset + 36, true) <
      originalView.getFloat32(fadedRowOffset + 36, true) - 0.01,
    `Transparent splat opacity was not baked into offset.ply: original=${originalView.getFloat32(fadedRowOffset + 36, true)}, saved=${savedView.getFloat32(fadedRowOffset + 36, true)}`,
  );
  const savedSkin = await savedZip.file('elf-editor-test/skin.glb').async('uint8array');
  const originalSkin = await originalZip.file('elf-me-01-refined/skin.glb').async('uint8array');
  assert(savedSkin.length === originalSkin.length, 'Rig skin.glb size changed.');
  assert(Buffer.compare(Buffer.from(savedSkin), Buffer.from(originalSkin)) === 0, 'Rig skin.glb must remain untouched.');

  assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(' | ')}`);
  assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`);
  assert(failedRequests.length === 0, `Failed requests: ${failedRequests.join(' | ')}`);
  console.log(`[editor-smoke] PASS — 20,018 splats, Elevate/Push/Smooth/Flatten/Blur/Transparent/Eraser, face-width slider, undo/redo/reset, background/lighting UI removed, ${changedRows} edited offsets, ZIP repack + versioned URL save (${(uploadedZip.length / 1e6).toFixed(2)} MB).`);
} catch (error) {
  console.error('[editor-smoke] FAIL —', error instanceof Error ? error.message : error);
  if (pageErrors.length) console.error('[editor-smoke] page errors:', pageErrors);
  if (consoleErrors.length) console.error('[editor-smoke] console errors:', consoleErrors);
  if (failedRequests.length) console.error('[editor-smoke] failed requests:', failedRequests);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
}
