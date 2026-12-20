// usage: node replay.mjs <baseUrl> <recording.json> <outDir>
// Replays a Site Studio bug recording in a fresh browser at the owner's width:
// films it (video.webm), saves a frame after every step (step-NN.png) and
// collects page errors, console errors and failed requests. Writes
// <outDir>/result.json and prints it on the last line.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [baseUrl, recFile, outDir] = process.argv.slice(2);
const rec = JSON.parse(fs.readFileSync(recFile, 'utf8'));
fs.mkdirSync(outDir, { recursive: true });
const width = Math.max(320, Math.min(1920, Number(rec.width) || 1024));
const height = Math.max(480, Math.min(1200, Number(rec.height) || 900));
const steps = Array.isArray(rec.steps) ? rec.steps.slice(0, 80) : [];
const MAX_WAIT = 1500;          // cap on the pause between steps (keeps timing-sensitive bugs, skips idle time)
const STEP_TIMEOUT = 6000;
const MASK = { password: 'Test-Pw-1!', card: '4242424242424242' };

const started = Date.now();
const stamp = () => Date.now() - started;
const issues = [];
const browser = await chromium.launch({ ...(process.env.SITE_STUDIO_BROWSER === 'chromium' ? {} : { channel: process.env.SITE_STUDIO_BROWSER || 'msedge' }) });
const context = await browser.newContext({
  viewport: { width, height },
  recordVideo: { dir: outDir, size: { width: Math.min(width, 1280), height: Math.round(Math.min(width, 1280) * height / width) } },
  serviceWorkers: 'block',
});
// Replays never leave the previewed site. Other origins may only serve static
// files (images, fonts, styles, scripts, media) via GET; everything else to
// them is blocked. Redirects that slip past routing are caught by the
// main-frame check below, which stops the replay.
const baseOrigin = new URL(baseUrl).origin;
const STATIC = new Set(['image', 'font', 'stylesheet', 'script', 'media']);
await context.route('**/*', route => {
  const r = route.request();
  let origin = '';
  try { origin = new URL(r.url()).origin; } catch { /* data: etc. */ }
  if (origin && origin !== 'null' && origin !== baseOrigin
      && (r.isNavigationRequest() || r.method() !== 'GET' || !STATIC.has(r.resourceType()))) {
    issues.push({ t: Date.now() - started, kind: 'blocked', text: `left the previewed site: ${r.method()} ${r.url().slice(0, 200)}` });
    return route.abort('blockedbyclient');
  }
  return route.continue();
});
const page = await context.newPage();
let escaped = null;
page.on('framenavigated', f => {
  if (f !== page.mainFrame()) return;
  let o = '';
  try { o = new URL(f.url()).origin; } catch { /* about:blank etc. */ }
  if (o && o !== 'null' && o !== baseOrigin && !escaped) {
    escaped = f.url();
    issues.push({ t: Date.now() - started, kind: 'blocked', text: `the page went to another site (${f.url().slice(0, 200)}); replay stopped` });
    page.goto('about:blank').catch(() => {});
  }
});

const isNoise = url => /\/_next\/webpack-hmr|__nextjs|hot-update|favicon/.test(url || '');
page.on('pageerror', e => issues.push({ t: stamp(), kind: 'page error', text: String(e.message || e).slice(0, 500) }));
page.on('console', m => { if (m.type() === 'error' && !/^Failed to load resource/.test(m.text())) issues.push({ t: stamp(), kind: 'console error', text: m.text().slice(0, 500) }); });
page.on('requestfailed', r => { if (!isNoise(r.url())) issues.push({ t: stamp(), kind: 'request failed', text: `${r.method()} ${r.url().slice(0, 200)} (${r.failure()?.errorText || 'failed'})` }); });
page.on('response', r => { if (r.status() >= 400 && !isNoise(r.url())) issues.push({ t: stamp(), kind: `HTTP ${r.status()}`, text: `${r.request().method()} ${r.url().slice(0, 200)}` }); });

const url = p => {
  const path = typeof p === 'string' && p.startsWith('/') && !p.startsWith('//') && !p.startsWith('/\\') ? p : '/';
  return new URL(path, baseUrl).toString();
};
const samePath = (a, b) => (a || '/').replace(/\/$/, '') === (b || '/').replace(/\/$/, '');
const currentPath = () => { try { return new URL(page.url()).pathname + new URL(page.url()).search; } catch { return ''; } };

async function settle() {
  await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(350);
}

async function target(step) {
  if (step.selector) {
    const loc = page.locator(step.selector).first();
    if (await loc.count().catch(() => 0)) return loc;
  }
  // Fallback: the visible text / accessible name the owner saw.
  if (step.text) {
    const loc = page.getByText(step.text, { exact: false }).first();
    if (await loc.count().catch(() => 0)) return loc;
  }
  return null;
}

async function frame(i) {
  const file = path.join(outDir, `step-${String(i).padStart(2, '0')}.png`);
  await page.screenshot({ path: file }).catch(() => {});
  return fs.existsSync(file) ? file : null;
}

const results = [];
const startPath = rec.startPath || steps.find(s => s.path)?.path || '/';
let ok = true;
try {
  await page.goto(url(startPath), { waitUntil: 'networkidle', timeout: 45000 }).catch(() => page.waitForTimeout(1500));
} catch (e) {
  issues.push({ t: stamp(), kind: 'load failed', text: String(e.message || e).slice(0, 300) });
}
results.push({ i: 0, type: 'open', label: `Open ${startPath}`, ok: true, shot: await frame(0) });

let lastT = 0;
for (const [n, step] of steps.entries()) {
  const i = n + 1;
  if (escaped) { results.push({ i, type: step.type, label: step.label || step.type, ok: false, note: 'Not run: the replay had left the previewed site.' }); ok = false; continue; }
  const gap = Math.max(0, Math.min(MAX_WAIT, (Number(step.t) || 0) - lastT));
  lastT = Number(step.t) || lastT;
  if (gap) await page.waitForTimeout(gap);
  const r = { i, type: step.type, label: step.label || step.type, ok: true };
  try {
    switch (step.type) {
      case 'click': {
        const loc = await target(step);
        if (!loc) throw new Error(`could not find ${step.label || step.selector}`);
        const box = await loc.boundingBox().catch(() => null);
        const position = box && step.fx != null ? { x: Math.max(1, Math.min(box.width - 1, step.fx * box.width)), y: Math.max(1, Math.min(box.height - 1, step.fy * box.height)) } : undefined;
        await loc.click({ position, timeout: STEP_TIMEOUT, noWaitAfter: true });
        break;
      }
      case 'input': {
        const loc = await target(step);
        if (!loc) throw new Error(`could not find ${step.label || step.selector}`);
        const value = step.masked ? MASK[step.masked] || 'masked' : String(step.value ?? '');
        await loc.fill(value, { timeout: STEP_TIMEOUT });
        break;
      }
      case 'select': {
        if (step.masked) { r.note = 'Choice in a sensitive field was not recorded; skipped.'; break; }
        const loc = await target(step);
        if (!loc) throw new Error(`could not find ${step.label || step.selector}`);
        await loc.selectOption(String(step.value ?? ''), { timeout: STEP_TIMEOUT });
        break;
      }
      case 'check': {
        const loc = await target(step);
        if (!loc) throw new Error(`could not find ${step.label || step.selector}`);
        await loc.setChecked(!!step.checked, { timeout: STEP_TIMEOUT });
        break;
      }
      case 'key':
        await page.keyboard.press(step.key);
        break;
      case 'scroll':
        if (step.selector) {
          await page.locator(step.selector).first().evaluate((el, s) => { el.scrollTo(s.x, s.y); }, { x: step.x || 0, y: step.y || 0 }).catch(() => {});
        } else {
          await page.evaluate(s => scrollTo(s.x, s.y), { x: step.x || 0, y: step.y || 0 });
        }
        break;
      case 'navigate':
        // Usually caused by the previous click; only load it ourselves if that did not happen.
        if (!samePath(currentPath(), step.path)) {
          await page.waitForURL(u => samePath(new URL(u).pathname + new URL(u).search, step.path), { timeout: 4000 }).catch(() => {});
          if (!samePath(currentPath(), step.path)) await page.goto(url(step.path), { waitUntil: 'domcontentloaded', timeout: 30000 });
        }
        break;
      case 'upload':
        r.ok = false; r.note = 'File uploads cannot be replayed (the file is not recorded); skipped.';
        break;
      case 'error':
        r.note = `During recording the page reported: ${step.text}`;
        break;
      default:
        r.note = 'Unknown step; skipped.';
    }
  } catch (e) {
    r.ok = false; ok = false;
    r.error = String(e.message || e).split('\n')[0].slice(0, 300);
  }
  await settle();
  r.path = currentPath();
  if (step.type !== 'error') r.shot = await frame(i);
  results.push(r);
}

await page.waitForTimeout(800);
const finalShot = path.join(outDir, 'final.png');
await page.screenshot({ path: finalShot, fullPage: false }).catch(() => {});
const video = page.video();
await context.close();
let videoFile = null;
if (video) {
  try {
    const src = await video.path();
    videoFile = path.join(outDir, 'video.webm');
    fs.renameSync(src, videoFile);
  } catch { videoFile = null; }
}
await browser.close();

const result = {
  baseUrl, width, height, startPath, allStepsRan: ok,
  steps: results, issues: issues.slice(0, 60),
  video: videoFile, final: fs.existsSync(finalShot) ? finalShot : null, ms: stamp(),
};
fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ ok, issues: result.issues.length, steps: results.length, video: videoFile }));
