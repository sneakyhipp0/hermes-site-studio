// usage: node check.mjs <baseUrl> <outDir> [path=/]
// Page acceptance: overflow + gutters at 6 widths, tap targets, axe, keyboard focus, screenshots.
import { chromium } from 'playwright';
import fs from 'node:fs';
const [base, out, path = '/'] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const axeSrc = fs.readFileSync(new URL('./node_modules/axe-core/axe.min.js', import.meta.url), 'utf8');
const browser = await chromium.launch({ ...(process.env.SITE_STUDIO_BROWSER === 'chromium' ? {} : { channel: process.env.SITE_STUDIO_BROWSER || 'msedge' }) });
const report = { widths: [], axe: [], focus: null };
for (const w of [320, 360, 390, 768, 1024, 1440]) {
  const page = await browser.newPage({ viewport: { width: w, height: 900 } });
  await page.goto(base + path, { waitUntil: 'networkidle' });
  const h = await page.evaluate(() => document.body.scrollHeight);
  for (let y = 0; y < h; y += 450) { await page.evaluate(v => scrollTo(0, v), y); await page.waitForTimeout(80); }
  await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(300);
  const m = await page.evaluate(() => {
    const vw = innerWidth;
    const overflow = document.documentElement.scrollWidth - vw;
    const small = [];
    for (const el of document.querySelectorAll('a[href], button, input, select, textarea')) {
      const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      // Visually hidden until focused (e.g. a skip link): not a tap target while hidden.
      if (!r.width || r.width <= 1 || r.height <= 1 || cs.visibility === 'hidden' || cs.display === 'none') continue;
      const inline = el.tagName === 'A' && el.closest('p') && cs.display === 'inline';
      if (!inline && r.height < 44) small.push(`${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    // Content clipped (or scrolled) inside a box that itself fits the screen, such as a
    // scrolling-text strip, is not off screen; the page overflow above still catches real problems.
    const clipped = e => { for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) { const st = getComputedStyle(a); if (/hidden|clip|auto|scroll/.test(st.overflowX)) { const r = a.getBoundingClientRect(); if (r.left >= -1 && r.right <= vw + 1) return true; } } return false; };
    const offscreen = [...document.querySelectorAll('main *')].filter(e => { const r = e.getBoundingClientRect(); return r.width && (r.right > vw + 1 || r.left < -1) && getComputedStyle(e).position !== 'fixed' && !clipped(e); }).length;
    const imgs = [...document.images].map(i => ({ src: i.currentSrc.split('/').pop().split('?')[0].slice(0, 60), ok: i.complete && i.naturalWidth > 0 }));
    return { overflow, offscreen, small, imgs };
  });
  report.widths.push({ width: w, ...m });
  if (w === 390 || w === 1440) await page.screenshot({ path: `${out}/home-${w}.png`, fullPage: true });
  if (w === 390 || w === 1440) {
    await page.addScriptTag({ content: axeSrc });
    const r = await page.evaluate(async () => (await axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa'] })).violations.map(v => ({ id: v.id, impact: v.impact, n: v.nodes.length, sample: v.nodes[0]?.target?.join(' ') })));
    report.axe.push({ width: w, violations: r });
  }
  if (w === 1440) {
    const stops = [];
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      stops.push(await page.evaluate(() => { const a = document.activeElement; const cs = getComputedStyle(a);
        return `${a.tagName.toLowerCase()}:${(a.textContent || '').trim().slice(0, 24)} outline=${cs.outlineStyle !== 'none' && cs.outlineWidth !== '0px' ? cs.outlineWidth : (cs.boxShadow !== 'none' ? 'shadow' : 'NONE')}`; }));
    }
    report.focus = stops;
  }
  await page.close();
}
await browser.close();
fs.writeFileSync(`${out}/check.json`, JSON.stringify(report, null, 2));
for (const r of report.widths) console.log(`${r.width}px overflow=${r.overflow} offscreen=${r.offscreen} small-targets=${r.small.length} images-broken=${r.imgs.filter(i => !i.ok).length}${r.small.length ? '  e.g. ' + r.small.slice(0, 3).join(' | ') : ''}`);
for (const a of report.axe) console.log(`axe ${a.width}px: ${a.violations.length ? a.violations.map(v => `${v.id}(${v.impact},${v.n}) ${v.sample}`).join('; ') : 'no violations'}`);
console.log('focus:', report.focus.filter(s => s.includes('NONE')).length ? report.focus.join(' | ') : `visible focus on all ${report.focus.length} tab stops`);
