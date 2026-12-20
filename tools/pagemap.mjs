// usage: node pagemap.mjs <url> <width> <out.json>
// What is on a page, for "what did this edit change": every visible element that carries content
// (its own text, an image, a link or button, a field) or a look of its own (a background, a border),
// each with a signature of what it shows and how it looks. Studio takes one before an edit and one
// after it and compares the signatures, so it can outline what changed. Selectors and labels are made
// the same way as the element picker's (tools/picker.js), so the preview can find them again.
// Writes the JSON to <out.json>; prints {"ok":true,"count":N} on the last line.
import { chromium } from 'playwright';
import fs from 'node:fs';
const [url, width, out] = process.argv.slice(2);
const browser = await chromium.launch({ ...(process.env.SITE_STUDIO_BROWSER === 'chromium' ? {} : { channel: process.env.SITE_STUDIO_BROWSER || 'msedge' }) });
try {
  const page = await browser.newPage({ viewport: { width: Number(width) || 1440, height: 900 } });
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
  const h = await page.evaluate(() => document.body.scrollHeight);
  for (let y = 0; y < Math.min(h, 12000); y += 450) { await page.evaluate(v => scrollTo(0, v), y); await page.waitForTimeout(40); }
  await page.evaluate(() => scrollTo(0, 0)); await page.waitForTimeout(300);
  const items = await page.evaluate(() => {
    const clip = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
    function describe(el) {
      const tag = el.tagName.toLowerCase();
      const name = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') ||
        (el.tagName === 'INPUT' ? el.getAttribute('placeholder') || el.getAttribute('name') : '') || clip(el.innerText, 48);
      const kind = { a: 'link', button: 'button', img: 'image', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading',
        p: 'text', li: 'list item', ul: 'list', ol: 'list', input: 'field', textarea: 'field', select: 'field', section: 'section',
        header: 'header', footer: 'footer', nav: 'nav', form: 'form', svg: 'icon', label: 'label' }[tag] || tag;
      return name ? `${kind} "${clip(name, 48)}"` : kind;
    }
    function selectorFor(el) {
      if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) return '#' + el.id;
      const parts = [];
      for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
        if (n !== el && n.id && /^[A-Za-z][\w-]*$/.test(n.id) && document.querySelectorAll('#' + n.id).length === 1) { parts.unshift('#' + n.id); break; }
        let part = n.tagName.toLowerCase();
        const sibs = n.parentElement ? [...n.parentElement.children].filter(c => c.tagName === n.tagName) : [];
        if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(n) + 1})`;
        parts.unshift(part);
      }
      return parts.join(' > ');
    }
    // how it looks, not where it sits: a change elsewhere that moves it must not count
    const LOOK = ['color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight', 'font-style',
      'text-decoration-line', 'text-transform', 'letter-spacing', 'text-align', 'border-top', 'border-right', 'border-bottom',
      'border-left', 'border-radius', 'box-shadow', 'opacity', 'visibility', 'padding-top', 'padding-right', 'padding-bottom',
      'padding-left', 'line-height', 'min-height'];
    const CONTENT = new Set(['IMG', 'SVG', 'VIDEO', 'PICTURE', 'IFRAME', 'INPUT', 'BUTTON', 'A', 'SELECT', 'TEXTAREA', 'CANVAS']);
    const REPLACED = new Set(['IMG', 'SVG', 'VIDEO', 'IFRAME', 'CANVAS', 'INPUT', 'SELECT', 'TEXTAREA']);
    const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'BR', 'WBR']);
    const out = [];
    const all = document.body ? document.body.querySelectorAll('*') : [];
    for (const el of all) {
      if (out.length >= 4000) break;
      if (SKIP.has(el.tagName) || el.closest('[data-site-studio]') || el.closest('svg') && el.tagName.toLowerCase() !== 'svg') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const own = clip([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' '), 160);
      const look = Object.fromEntries(LOOK.map(k => [k, cs.getPropertyValue(k)]));
      const boxed = (look['background-color'] && look['background-color'] !== 'rgba(0, 0, 0, 0)') || (look['background-image'] && look['background-image'] !== 'none')
        || /^[1-9]/.test(look['border-top']) || /^[1-9]/.test(look['border-bottom']) || (look['box-shadow'] && look['box-shadow'] !== 'none');
      if (!own && !CONTENT.has(el.tagName.toUpperCase()) && !boxed) continue;
      const tag = el.tagName.toLowerCase();
      // a button, image or field made bigger or smaller is a visible change; inline links and containers are left
      // out (their size follows the text around them and the layout, which a change elsewhere can move). Images and
      // other replaced elements count even when inline: their size is their own.
      const T = el.tagName.toUpperCase();
      const size = REPLACED.has(T) || (CONTENT.has(T) && cs.display !== 'inline') ? [Math.round(r.width), Math.round(r.height)] : [];
      const what = [tag, own, el.getAttribute('src') || '', el.getAttribute('srcset') ? 'srcset' : '', el.getAttribute('href') || '',
        el.getAttribute('alt') || '', el.getAttribute('aria-label') || '', el.getAttribute('placeholder') || '',
        tag === 'svg' ? clip(el.innerHTML, 300) : '', tag === 'input' || tag === 'textarea' ? el.value || '' : ''];
      out.push({
        sig: JSON.stringify([what, LOOK.map(k => look[k]), size]),
        // what the element shows: the preview checks it before outlining, so a mark never lands on another element
        // that took the same place later (tools/picker.js makes it the same way)
        fp: JSON.stringify([tag, clip(el.textContent, 80), clip(el.getAttribute('aria-label') || el.getAttribute('alt') || '', 80),
          (el.getAttribute('src') || '').slice(0, 200)]),
        selector: selectorFor(el), label: describe(el),
        rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) },
      });
    }
    return out;
  });
  fs.writeFileSync(out, JSON.stringify({ url, width: Number(width) || 1440, items }));
  console.log(JSON.stringify({ ok: true, count: items.length }));
} finally {
  await browser.close();
}
