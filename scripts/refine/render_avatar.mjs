// Render a deterministic neutral front view of a lab avatar for refinement.
// Usage: node scripts/refine/render_avatar.mjs <avatar-slug> <out.png> [baseUrl]
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

function findChromium() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache', 'ms-playwright')].filter(Boolean);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSync(root).filter((e) => /^chromium-\d+$/.test(e)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      for (const bin of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const p = join(root, dir, bin);
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined;
}

const [slug, out, baseUrl = 'http://127.0.0.1:5173'] = process.argv.slice(2);
if (!slug || !out) {
  console.error('Usage: node scripts/refine/render_avatar.mjs <avatar-slug> <out.png> [baseUrl]');
  process.exit(2);
}

const browser = await chromium.launch({
  headless: true,
  executablePath: findChromium(),
  args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=swiftshader'],
});
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  await page.goto(`${baseUrl}/gaussian-lab.html?avatar=${slug}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => /^Ready in /.test(document.querySelector('#lab-progress')?.textContent ?? ''),
    null,
    { timeout: 60000 },
  );
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const lab = window.__gaussianLab;
    const renderer = lab.renderer;
    renderer.getChatState = () => 'Idle';
    renderer.getExpressionData = () => ({});
    renderer.getNeckPose = () => null;
    if (renderer.mixer) {
      renderer.mixer.timeScale = 0;
      renderer.mixer.setTime(0);
    }
    renderer.viewer.camera.position.set(0, 1.70, 0.62);
    lab.controls.target.set(0, 1.67, 0);
    lab.controls.update();
  });
  await page.waitForTimeout(350);
  await page.screenshot({ path: out });
} finally {
  await browser.close();
}
