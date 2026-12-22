// usage: node socialcard.mjs <card.json> <out.jpg>
// Renders one square branded picture (1080x1080 JPEG, the format every platform takes) for a social post: the site's
// colours, a short headline, an optional second line and the business name and phone. With "photo" (a local picture
// file) the picture fills the square instead, with the business name and phone on a slim strip. kind "profile" makes a
// square profile picture (the "logo" file centred, or the name's initials). An out path ending in .png saves a PNG. card.json:
//   { "headline", "sub", "name", "phone", "colors": { "brand", "dark", "action", "soft" }, "kind": "tip", "photo"? }
// All text is set with textContent (never as HTML). Prints {"ok":true,"out":...} on the last line.
import { chromium } from 'playwright';
import fs from 'node:fs';

const [cardFile, out] = process.argv.slice(2);
const card = JSON.parse(fs.readFileSync(cardFile, 'utf8'));
const hex = v => (/^#[0-9a-fA-F]{6}$/.test(v || '') ? v : null);
const c = { brand: hex(card.colors?.brand) || '#1d6a86', dark: hex(card.colors?.dark) || '#0e2a36',
  action: hex(card.colors?.action) || '#b8461d', soft: hex(card.colors?.soft) || '#e8f3f6' };
const LABEL = { tip: 'Quick tip', interactive: 'Your turn', offer: 'Good to know', proof: 'From our customers', showcase: 'Recent work', trend: 'Right now' };

const browser = await chromium.launch({ ...(process.env.SITE_STUDIO_BROWSER === 'chromium' ? {} : { channel: process.env.SITE_STUDIO_BROWSER || 'msedge' }) });
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 1080 }, deviceScaleFactor: 1 });
  await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0}
    body{width:1080px;height:1080px;font-family:"Segoe UI",system-ui,sans-serif;background:${c.dark};color:#fff;overflow:hidden}
    .wrap{position:relative;height:100%;padding:96px 90px;display:flex;flex-direction:column}
    .band{position:absolute;inset:auto -120px -260px auto;width:760px;height:760px;border-radius:50%;background:${c.brand};opacity:.55}
    .band2{position:absolute;left:-180px;top:-220px;width:520px;height:520px;border-radius:50%;background:${c.action};opacity:.35}
    .label{position:relative;display:inline-block;align-self:flex-start;background:${c.action};color:#fff;font-weight:700;font-size:34px;letter-spacing:.02em;padding:14px 28px;border-radius:999px}
    h1{position:relative;margin-top:70px;font-size:92px;line-height:1.05;font-weight:800;letter-spacing:-.01em}
    p{position:relative;margin-top:36px;font-size:44px;line-height:1.3;color:${c.soft}}
    .foot{position:relative;margin-top:auto;display:flex;justify-content:space-between;align-items:flex-end;gap:30px;font-size:38px;font-weight:700}
    .phone{background:#fff;color:${c.dark};padding:16px 30px;border-radius:18px;white-space:nowrap}
  </style></head><body><div class="wrap"><div class="band"></div><div class="band2"></div>
    <span class="label" id="l"></span><h1 id="h"></h1><p id="s"></p>
    <div class="foot"><span id="n"></span><span class="phone" id="ph"></span></div></div></body></html>`);
  await page.evaluate(t => {
    const set = (id, v) => { const el = document.getElementById(id); if (v) el.textContent = v; else el.remove(); };
    set('l', t.label); set('h', t.headline); set('s', t.sub); set('n', t.name); set('ph', t.phone);
    const h = document.getElementById('h');   // long headlines shrink to fit
    for (let size = 92; h && h.scrollHeight > 420 && size > 52; size -= 6) h.style.fontSize = `${size}px`;
  }, { label: LABEL[card.kind] || '', headline: String(card.headline || '').slice(0, 90), sub: String(card.sub || '').slice(0, 160),
       name: String(card.name || '').slice(0, 60), phone: String(card.phone || '').slice(0, 30) });
  if (card.photo) {
    const ext = String(card.photo).split('.').pop().toLowerCase();
    const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif' }[ext];
    if (!mime) throw new Error('unsupported picture type');
    const data = fs.readFileSync(card.photo).toString('base64');
    await page.evaluate(src => {
      document.body.innerHTML = '';
      const img = document.createElement('img');
      img.src = src;
      img.style.cssText = 'position:absolute;inset:0;width:1080px;height:1080px;object-fit:cover';
      document.body.appendChild(img);
      return img.decode();
    }, `data:${mime};base64,${data}`);
    await page.evaluate(t => {
      const bar = document.createElement('div');
      bar.style.cssText = `position:absolute;left:0;right:0;bottom:0;display:flex;justify-content:space-between;align-items:center;gap:24px;padding:26px 44px;background:${t.dark}e6;color:#fff;font:700 36px "Segoe UI",system-ui,sans-serif`;
      const n = document.createElement('span'); n.textContent = t.name;
      const ph = document.createElement('span'); ph.textContent = t.phone;
      bar.append(n, ph);
      if (t.name || t.phone) document.body.appendChild(bar);
    }, { dark: c.dark, name: String(card.name || '').slice(0, 60), phone: String(card.phone || '').slice(0, 30) });
  }
  if (card.kind === 'profile') {   // a square profile picture: the logo on a soft background, or the initials in brand colours
    let src = null;
    if (card.logo) {
      const ext = String(card.logo).split('.').pop().toLowerCase();
      const mime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif' }[ext];
      if (mime) src = `data:${mime};base64,${fs.readFileSync(card.logo).toString('base64')}`;
    }
    await page.evaluate(t => {
      document.body.innerHTML = '';
      document.body.style.cssText = `width:1080px;height:1080px;margin:0;display:flex;align-items:center;justify-content:center;background:${t.src ? '#ffffff' : t.brand}`;
      if (t.src) {
        const img = document.createElement('img');
        img.src = t.src;
        img.style.cssText = 'width:84%;height:84%;object-fit:contain';
        document.body.appendChild(img);
        return img.decode().catch(() => {});
      }
      const d = document.createElement('div');
      d.textContent = t.initials;
      d.style.cssText = `font:800 380px/1 "Segoe UI",system-ui,sans-serif;color:#fff;letter-spacing:-.02em`;
      document.body.appendChild(d);
      return null;
    }, { src, brand: c.brand, initials: String(card.name || '').split(/\s+/).filter(w => /[A-Za-z0-9]/.test(w[0] || '')).slice(0, 2).map(w => w[0].toUpperCase()).join('') || '★' });
  }
  const png = /\.png$/i.test(out);
  await page.screenshot({ path: out, ...(png ? { type: 'png' } : { type: 'jpeg', quality: 88 }) });
  console.log(JSON.stringify({ ok: true, out }));
} finally {
  await browser.close();
}
