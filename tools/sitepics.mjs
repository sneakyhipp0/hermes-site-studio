// Screenshots of a site's pages to share with someone (the owner's client, say).
//   node sitepics.mjs <baseUrl> <outDir> <pages.json> <sizes> <hideBanner 0|1>
// pages.json: ["/", "/about", ...]; sizes: "desktop", "phone" or "desktop,phone".
// Each page is shown at full length (scrolled first, so lazy photos load) and saved as
// NN-<page>-<size>.png. Prints, as it goes: "shot i/n <page> <size>", "file <name>" for each picture
// saved and "skip <page> (<size>): <why>" for each one that could not be taken; then a JSON line.
// Only pages of the site itself (the base address) are opened, redirects included; each page has
// its own time limit, and very long pages are cut off at MAX_HEIGHT.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const SIZES = { desktop: { width: 1440, height: 900, scale: 1 }, phone: { width: 390, height: 844, scale: 2 } };
const MAX_HEIGHT = 16000;       // CSS pixels kept of a page (a phone picture is twice that in pixels)
const PAGE_LIMIT = 90_000;      // ms for one page, whatever it does
const [base, outDir, pagesFile, sizesArg, hide] = process.argv.slice(2);
const origin = new URL(base).origin;
const pages = JSON.parse(fs.readFileSync(pagesFile, 'utf8')).slice(0, 80);
const sizes = String(sizesArg || 'desktop').split(',').filter(s => SIZES[s]);
fs.mkdirSync(outDir, { recursive: true });
const slug = p => (p === '/' ? 'home' : p.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-+|-+$/g, '').slice(0, 60) || 'page');
// The Studio preview banner (owner questions) and Next.js's own dev badge are not part of the site.
const HIDE = `[data-preview-notice], div[role="note"].bg-highlight, nextjs-portal { display: none !important; }`;
let timer = null;
const limit = (ms, why) => new Promise((_, no) => { timer = setTimeout(() => no(new Error(why)), ms); });

const browser = await chromium.launch({ ...(process.env.SITE_STUDIO_BROWSER === 'chromium' ? {} : { channel: process.env.SITE_STUDIO_BROWSER || 'msedge' }) });
const files = [], failed = [];
let n = 0;
const total = pages.length * sizes.length;
try {
  for (const size of sizes) {
    const s = SIZES[size];
    const context = await browser.newContext({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.scale, isMobile: size === 'phone', hasTouch: size === 'phone', serviceWorkers: 'block' });
    // The page itself must be on the site; other files (fonts, say) may load. Redirects are never
    // handed to the browser (it would follow them unchecked): the page's address is worked out
    // beforehand (finalAddress), and a page load that answers with a redirect anyway is refused.
    await context.route('**/*', async route => {
      const req = route.request();
      if (!(req.isNavigationRequest() && !req.frame().parentFrame())) return route.continue();
      if (new URL(req.url()).origin !== origin) return route.abort('blockedbyclient');
      try {
        const resp = await route.fetch({ maxRedirects: 0 });
        if (resp.status() >= 300 && resp.status() < 400) return route.abort('blockedbyclient');
        return route.fulfill({ response: resp });
      } catch { return route.abort('failed').catch(() => {}); }
    });
    // Follows a page's redirects one step at a time, checking each: every address must be on the site.
    const finalAddress = async start => {
      let url = new URL(start);
      for (let hop = 0; hop < 6; hop++) {
        if (url.origin !== origin) throw new Error('it leads to another website');
        const r = await context.request.fetch(url.href, { maxRedirects: 0, timeout: 30000 });
        const loc = r.headers()['location'];
        await r.dispose();
        if (!(r.status() >= 300 && r.status() < 400 && loc)) return url.href;
        url = new URL(loc, url);
      }
      throw new Error('it redirects too many times');
    };
    for (const [i, p] of pages.entries()) {
      n++;
      console.log(`shot ${n}/${total} ${p} ${size}`);
      const page = await context.newPage();
      const work = (async () => {
        const target = new URL(p, base);
        if (target.origin !== origin) throw new Error('not a page of this site');
        await page.goto(await finalAddress(target.href), { waitUntil: 'networkidle', timeout: 60000 });
        if (new URL(page.url()).origin !== origin) throw new Error('it leads to another website');
        if (hide === '1') await page.addStyleTag({ content: HIDE });
        const h = await page.evaluate(() => document.body.scrollHeight);
        for (let y = 0; y < Math.min(h, MAX_HEIGHT); y += 500) { await page.evaluate(v => scrollTo(0, v), y); await page.waitForTimeout(80); }
        await page.evaluate(() => scrollTo(0, 0));
        // Bars pinned to the screen (a sticky header, a phone "Call now" bar) would be painted
        // once in the middle of a full-length picture: they go back into the page's flow instead.
        await page.evaluate(() => {
          for (const el of document.querySelectorAll('body *')) {
            const pos = getComputedStyle(el).position;
            if (pos === 'fixed' || pos === 'sticky') el.style.setProperty('position', pos === 'fixed' ? 'relative' : 'static', 'important');
          }
        });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(400);
        const height = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
        const name = `${String(i + 1).padStart(2, '0')}-${slug(p)}-${size}.png`;
        // A fixed-size clip, so a page that is (or grows) enormous cannot make a giant picture.
        await page.screenshot({ path: path.join(outDir, name), fullPage: true, animations: 'disabled',
          clip: { x: 0, y: 0, width: s.width, height: Math.min(height, MAX_HEIGHT) } });
        return { name, cut: height > MAX_HEIGHT };
      })();
      try {
        const r = await Promise.race([work, limit(PAGE_LIMIT, 'the page took too long')]);
        files.push(r.name);
        console.log(`file ${r.name}`);
        if (r.cut) console.log(`skip ${p} (${size}): only the first ${MAX_HEIGHT}px of this very long page`);
      } catch (e) {
        const why = String(e.message || e).split('\n')[0].slice(0, 120);
        failed.push({ page: p, size, why });
        console.log(`skip ${p} (${size}): ${why}`);
      } finally {
        clearTimeout(timer);
        work.catch(() => {});
        await page.close({ runBeforeUnload: false }).catch(() => {});
      }
    }
    await context.close().catch(() => {});
  }
} finally { await browser.close().catch(() => {}); }
console.log(JSON.stringify({ files: files.length, failed: failed.length }));
