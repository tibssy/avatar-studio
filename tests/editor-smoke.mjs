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

  await page.goto(`${origin}/editor.html?avatar=elf-me-01-refined-v2`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__avatarEditor?.getState?.().loaded === true, null, { timeout: 30000 });
  const initial = await page.evaluate(() => window.__avatarEditor.getState());
  assert(initial.splats === 20018, `Expected 20,018 splats, got ${initial.splats}`);
  assert(initial.editedCount === 0, `Expected clean initial state, got ${initial.editedCount}`);
  assert(initial.storagePath === 'elf-editor-test.zip', `Unexpected storage path: ${initial.storagePath}`);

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

  // Appearance controls: gradient + lighting + uploaded background image.
  await page.click('#ed-bg-tabs .ed-tab[data-bg-mode="gradient"]');
  await page.click('.ed-swatch[data-from="#052e2b"]');
  await page.click('.ed-swatch[data-light-color="#ffb36b"]');
  await page.evaluate(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('ed-light-brightness', '1.1');
    set('ed-light-intensity', '0.6');
    set('ed-light-x', '70');
  });
  const appearance = await state();
  assert(
    appearance.background.mode === 'gradient' &&
      appearance.background.from === '#052e2b' &&
      appearance.background.to === '#0ea5e9' &&
      appearance.lighting.color.toLowerCase() === '#ffb36b' &&
      Math.abs(appearance.lighting.intensity - 0.6) < 0.01 &&
      Math.abs(appearance.lighting.brightness - 1.1) < 0.01 &&
      Math.round(appearance.lighting.x) === 70,
    `Editor appearance controls did not update: ${JSON.stringify({ bg: appearance.background, light: appearance.lighting })}`,
  );
  await page.setInputFiles('#ed-bg-file', resolve(root, 'tests/fixtures/source-portrait.jpg'));
  await page.waitForFunction(() => {
    const s = window.__avatarEditor.getState();
    return s.background.mode === 'image' && s.hasPendingBackground === true;
  }, null, { timeout: 5000 });

  // Ghost edges: soft transparent background image edges with radius/blur/margin.
  await page.check('#ed-bg-ghost-enabled');
  await page.evaluate(() => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('ed-bg-ghost-radius', '24');
    set('ed-bg-ghost-blur', '14');
    set('ed-bg-ghost-margin', '8');
  });
  await page.waitForFunction(() => {
    const s = window.__avatarEditor.getState();
    if (!s.ghost?.enabled || s.background.mode !== 'image') return false;
    if (Math.round(s.ghost.radius) !== 24 || Math.round(s.ghost.blur) !== 14 || Math.round(s.ghost.margin) !== 8) return false;
    const c = document.getElementById('ed-bg-preview');
    if (!c || c.width < 10) return false;
    const ctx = c.getContext('2d');
    const center = ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data[3];
    const corner = ctx.getImageData(2, 2, 1, 1).data[3];
    return center > 200 && corner < 30;
  }, null, { timeout: 10000 });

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
  assert(uploadedZip && uploadedZip.length > 3_000_000, `Edited ZIP was not uploaded or is too small: ${uploadedZip?.length}`);
  assert(uploadedBackground && uploadedBackground.length > 0, `Background image was not uploaded: ${uploadedBackground?.length}`);
  const savedPatch = patches.find((patch) => 'background' in patch || 'storage_path' in patch);
  assert(savedPatch, `No avatars UPDATE was sent: ${JSON.stringify(patches)}`);
  assert(savedPatch.storage_path === 'elf-editor-test.zip' && String(savedPatch.url).endsWith('/avatars/elf-editor-test.zip'), `Unexpected row update: ${JSON.stringify(savedPatch)}`);
  assert(
    savedPatch.background?.mode === 'image' &&
      String(savedPatch.background?.url).includes('/storage/v1/object/public/backgrounds/') &&
      savedPatch.background?.ghost?.enabled === true &&
      Math.round(savedPatch.background?.ghost?.radius) === 24 &&
      Math.round(savedPatch.background?.ghost?.blur) === 14 &&
      Math.round(savedPatch.background?.ghost?.margin) === 8 &&
      savedPatch.lighting?.color?.toLowerCase() === '#ffb36b' &&
      Math.abs(savedPatch.lighting?.intensity - 0.6) < 0.01 &&
      Math.abs(savedPatch.lighting?.brightness - 1.1) < 0.01 &&
      Math.round(savedPatch.lighting?.x) === 70,
    `Unexpected background/lighting save payload: ${JSON.stringify(savedPatch)}`,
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
  assert(changedRows > 0 && changedRows < 8000, `Saved PLY should only rewrite edited rows, got ${changedRows} changed rows.`);
  const savedSkin = await savedZip.file('elf-editor-test/skin.glb').async('uint8array');
  const originalSkin = await originalZip.file('elf-me-01-refined/skin.glb').async('uint8array');
  assert(savedSkin.length === originalSkin.length, 'Rig skin.glb size changed.');
  assert(Buffer.compare(Buffer.from(savedSkin), Buffer.from(originalSkin)) === 0, 'Rig skin.glb must remain untouched.');

  assert(pageErrors.length === 0, `Page errors: ${pageErrors.join(' | ')}`);
  assert(consoleErrors.length === 0, `Console errors: ${consoleErrors.join(' | ')}`);
  assert(failedRequests.length === 0, `Failed requests: ${failedRequests.join(' | ')}`);
  console.log(`[editor-smoke] PASS — 20,018 splats, Elevate/Push/Smooth/Flatten, undo/redo/reset, background/lighting/image upload + ghost edges, ${changedRows} edited offsets, ZIP repack + Supabase save (${(uploadedZip.length / 1e6).toFixed(2)} MB).`);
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
