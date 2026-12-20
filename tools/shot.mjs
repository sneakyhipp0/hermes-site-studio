// usage: node shot.mjs <url> <width> <out.png> [elements.json]
// Screenshot of what the owner is looking at: scrolls first so lazy images load.
// With elements.json ([{selector}], from the Studio's element picker) it also
// draws a numbered red box on each picked element and saves a close-up of each
// as <out>-el<N>.png. Prints a JSON summary on the last line.
import { chromium } from 'playwright';
import fs from 'node:fs';
const [url, width, out, elementsFile] = process.argv.slice(2);
const elements = elementsFile ? JSON.parse(fs.readFileSync(elementsFile, 'utf8')) : [];
const browser = await chromium.launch({ ...(process.env.SITE_STUDIO_BROWSER === 'chromium' ? {} : { channel: process.env.SITE_STUDIO_BROWSER || 'msedge' }) });
const page = await browser.newPage({ viewport: { width: Number(width), height: 900 } });
await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
const h = await page.evaluate(() => document.body.scrollHeight);
for (let y = 0; y < Math.min(h, 12000); y += 450) { await page.evaluate(v => scrollTo(0, v), y); await page.waitForTimeout(60); }
await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(300);

const found = [];
if (elements.length) {
  const boxes = await page.evaluate(sels => sels.map((sel, i) => {
    let el = null;
    try { el = document.querySelector(sel); } catch { /* invalid selector */ }
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return null;
    const x = r.left + scrollX, y = r.top + scrollY;
    const box = document.createElement('div');
    box.style.cssText = `position:absolute;left:${x - 3}px;top:${y - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;border:3px solid #e5484d;box-sizing:border-box;z-index:2147483647;pointer-events:none;border-radius:3px`;
    const num = document.createElement('div');
    num.textContent = String(i + 1);
    num.style.cssText = `position:absolute;left:${Math.max(0, x - 14)}px;top:${Math.max(0, y - 14)}px;min-width:24px;height:24px;padding:0 6px;box-sizing:border-box;border-radius:12px;background:#e5484d;color:#fff;font:700 14px/24px system-ui,sans-serif;text-align:center;z-index:2147483647;pointer-events:none`;
    document.body.append(box, num);
    return { x, y, w: r.width, h: r.height };
  }), elements.map(e => e.selector));
  const pageW = await page.evaluate(() => document.documentElement.scrollWidth);
  const pageH = await page.evaluate(() => document.documentElement.scrollHeight);
  for (const [i, b] of boxes.entries()) {
    if (!b) { found.push(null); continue; }
    const pad = 40;
    const x = Math.max(0, b.x - pad), y = Math.max(0, b.y - pad);
    const clip = { x, y, width: Math.min(pageW - x, b.w + pad * 2), height: Math.min(pageH - y, Math.min(b.h, 1600) + pad * 2) };
    const file = out.replace(/\.png$/i, `-el${i + 1}.png`);
    await page.screenshot({ path: file, clip, fullPage: true });
    found.push(file);
  }
}
await page.screenshot({ path: out, fullPage: true });
await browser.close();
console.log(JSON.stringify({ shot: out, elements: found }));
