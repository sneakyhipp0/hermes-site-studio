// The New-site wizard's old-site import: read a client's current website so the wizard can be
// pre-filled from what it publicly says, and list its page addresses for redirects.
//   node oldsite.mjs crawl  <url> <outDir>                 writes outDir/site.json (+ outDir/logo.png), prints a summary
//   node oldsite.mjs verify <site.json> <proposal.json>    keeps only what the pages really say, prints { found, dropped }
// Safe like reference.mjs (it uses the same checks): one page at a time with a pause, names
// itself, public addresses only, at most MAX_PAGES pages. Pages ending in .php are listed for
// redirects but never opened. robots.txt is not read (owner decision, 2026-11-28).
import fs from 'node:fs';
import path from 'node:path';
import { checkUrl, fetchOnce, guardedContext, isPhp, openBrowser, visit } from './reference.mjs';

const MAX_PAGES = 25;
const MAX_PHOTOS = 20;            // photos carried over (the wizard takes up to 20)
const MAX_PHOTO = 8 * 1024 * 1024; // bytes per photo (the wizard's limit)
const MAX_PHOTOS_TOTAL = 30 * 1024 * 1024;
const MAX_TRIES = 40; // page visits tried in all, including ones that fail
// Owner rule: never send a request to a .php address (some hosts ban visitors that do).
export const noPhp = u => (isPhp(u) ? 'Studio never opens .php addresses.' : null);
const mayFetch = async u => !noPhp(u);
const PAUSE = 800;
const SKIP_EXT = /\.(jpe?g|png|gif|webp|svg|ico|css|js|pdf|xml|txt|json|zip|mp4|mp3|woff2?|ttf|php|aspx?|cgi)$/i;
const SKIP_PATH = /^\/(wp-(content|includes|admin|json)|feed|cdn-cgi|_next|xmlrpc|cart|checkout|my-account|login|wp-login|tag|author)(\/|$)/i;
const bareHost = h => h.toLowerCase().replace(/^www\./, '');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- reading pages -------------------------------------------------------------

// Runs in the page: its words, headings, contact links, structured data, links, logo and photos.
// The logo element is marked (data-ss-logo) so a picture of it can be taken when it is not a
// plain picture file (an SVG drawn into the page, say).
function readPage() {
  const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  const meta = n => document.querySelector(`meta[name="${n}"],meta[property="${n}"]`)?.getAttribute('content') || '';
  const links = [...document.querySelectorAll('a[href]')].map(a => a.href).filter(h => /^https?:/.test(h)).slice(0, 400);
  const imgs = [...document.querySelectorAll('img')].filter(i => i.currentSrc || i.src);
  const shown = e => { const r = e.getBoundingClientRect(); return r.width >= 40 && r.height >= 16; };
  const looksLogo = e => /logo/i.test([e.currentSrc || e.src || '', e.alt || '', e.getAttribute('aria-label') || '', String(e.className?.baseVal ?? e.className ?? ''), e.id, e.closest('[class*=logo],[id*=logo]') ? 'logo' : ''].join(' '));
  const inHeader = e => !!e.closest('header,nav,[class*=header],[id*=header]');
  const top = e => { const r = e.getBoundingClientRect(); return r.top + window.scrollY < 220 && r.width >= 40; };
  const marks = [...imgs, ...document.querySelectorAll('svg')].filter(shown);
  const home = e => e.closest('a[href]') && new URL(e.closest('a[href]').href, location.href).pathname.replace(/\/+$/, '') === '';
  const logo = marks.find(e => looksLogo(e) && inHeader(e)) || marks.find(e => inHeader(e) && home(e) && top(e))
    || imgs.find(e => looksLogo(e) && shown(e)) || imgs.find(e => top(e) && inHeader(e));
  document.querySelectorAll('[data-ss-logo]').forEach(e => e.removeAttribute('data-ss-logo'));
  if (logo) logo.setAttribute('data-ss-logo', '1');
  // Job photos: real pictures (not the logo, icons or tiny images), at their largest linked size.
  // A picture address: Next.js image-service addresses are unwrapped to the original file; other
  // addresses without a picture extension are allowed too (their type is checked on download).
  const imageUrl = v => {
    if (!v) return null;
    try {
      let u = new URL(v, location.href);
      if (/\/_next\/image\/?$/.test(u.pathname) && u.searchParams.get('url')) u = new URL(u.searchParams.get('url'), location.href);
      if (!/^https?:$/.test(u.protocol) || /\.(svg|gif|ico|html?|php\d*)$/i.test(u.pathname)) return null;
      return u.href;
    } catch { return null; }
  };
  const largest = set => (set || '').split(',').map(x => x.trim().split(/\s+/)).map(([u, w]) => ({ u, w: parseFloat(w) || 0 })).sort((a, b) => b.w - a.w)[0]?.u;
  const size = i => [i.naturalWidth || +i.getAttribute('width') || 0, i.naturalHeight || +i.getAttribute('height') || 0];
  const photos = imgs.filter(i => i !== logo && !looksLogo(i)).map(i => {
    const [w, h] = size(i);
    if (Math.max(w, h) < 300 || Math.min(w, h) < 180) return null;
    // The full-size version: on the picture itself, or on a link or button wrapped around it (galleries).
    const wrap = i.closest('[data-full],[data-large],[data-zoom],[data-original],[data-image],[data-href],[data-lightbox],a[href]');
    const fromWrap = wrap && wrap !== i ? ['data-full', 'data-large', 'data-zoom', 'data-original', 'data-image', 'data-href', 'href'].map(k => wrap.getAttribute(k)) : [];
    const srcs = [...new Set([i.dataset.full, i.dataset.large, i.dataset.zoom, i.dataset.original, ...fromWrap,
      largest(i.getAttribute('srcset') || i.dataset.srcset), i.dataset.src, i.currentSrc, i.getAttribute('src')].map(imageUrl).filter(Boolean))];
    // The picture as shown is always the last resort, so a link to a page never loses the photo.
    const shownSrc = imageUrl(i.currentSrc || i.getAttribute('src'));
    // The section the photo sits in (a labelled gallery strip like "Timber photos", or the nearest
    // heading before it): used to put it on the matching service page.
    const labelled = i.parentElement?.closest('[aria-label]')?.getAttribute('aria-label');
    const heading = document.evaluate('preceding::*[self::h2 or self::h3 or self::h4][1]', i, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    const group = clip(labelled || heading?.innerText || '', 80);
    return srcs.length ? { src: shownSrc || srcs[0], srcs, alt: clip(i.alt || i.closest('figure')?.querySelector('figcaption')?.innerText, 200), group, w, h } : null;
  }).filter(Boolean).slice(0, 60);
  return {
    title: clip(document.title, 200),
    description: clip(meta('description') || meta('og:description'), 400),
    siteName: clip(meta('og:site_name'), 120),
    headings: [...document.querySelectorAll('h1,h2,h3')].map(h => clip(h.innerText, 160)).filter(Boolean).slice(0, 30),
    text: clip(document.body?.innerText, 9000),
    tel: [...new Set([...document.querySelectorAll('a[href^="tel:"]')].map(a => a.getAttribute('href').slice(4)))].slice(0, 5),
    mailto: [...new Set([...document.querySelectorAll('a[href^="mailto:"]')].map(a => a.getAttribute('href').slice(7).split('?')[0]))].slice(0, 5),
    jsonld: [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => s.textContent).join('\n').slice(0, 20000),
    links,
    logo: logo ? { src: logo.tagName === 'IMG' ? logo.currentSrc || logo.src : null, alt: clip(logo.alt || logo.getAttribute('aria-label') || '', 120) } : null,
    photos,
  };
}

/** Addresses listed in the site's sitemap (one level of sitemap index). */
async function sitemapUrls(origin, site) {
  const out = [], seen = new Set();
  const get = async url => {
    if (seen.has(url) || seen.size > 6) return '';
    seen.add(url);
    let u; try { u = new URL(url); } catch { return ''; }
    // Only the site's own sitemaps.
    if (bareHost(u.hostname) !== site || !/^https?:$/.test(u.protocol) || !(await mayFetch(u))) return '';
    try {
      const r = await fetchOnce(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SiteStudioReference/1.0)' }, timeout: 15000 });
      return r.status === 200 ? r.body.toString('utf8').slice(0, 2_000_000) : '';
    } catch { return ''; }
  };
  for (const start of [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`]) {
    const xml = await get(start);
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => m[1].replace(/&amp;/g, '&'));
    if (/<sitemapindex/i.test(xml)) {
      for (const child of locs.filter(l => !/(image|video|tag|author)/i.test(l)).slice(0, 5)) {
        const x = await get(child);
        out.push(...[...x.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => m[1].replace(/&amp;/g, '&')));
      }
    } else out.push(...locs);
    if (out.length) break;
  }
  return out.slice(0, 500);
}

/** A picture from a public address (redirects followed and checked hop by hop; never .php). */
async function getPicture(src, maxBytes, deadline = Date.now() + 60_000) {
  let url = src, r;
  for (let hop = 0; hop < 4; hop++) {
    // The address check (a name lookup) counts against the same deadline as the download.
    const left = deadline - Date.now();
    if (left <= 0) return null;
    let timer;
    const u = await Promise.race([checkUrl(url), new Promise((_, no) => { timer = setTimeout(() => no(new Error('Timeout')), left); })]).finally(() => clearTimeout(timer));
    if (!(await mayFetch(u))) return null; // the .php rule, every hop
    r = await fetchOnce(u.href, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; SiteStudioReference/1.0)', accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5' }, timeout: 20000, maxBytes, deadline });
    if (r.status >= 300 && r.status < 400 && r.headers.location) { url = new URL(r.headers.location, u).href; continue; }
    break;
  }
  if (!r || r.status !== 200 || r.body.length > maxBytes || r.body.length < 100) return null;
  return { body: r.body, type: String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase() };
}
const PHOTO_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/avif': 'avif' };

/** The job photos as files (photo name from the old address), with their descriptions. */
async function savePhotos(found, outDir) {
  const out = [], names = new Set();
  let total = 0, tries = 0;
  const until = Date.now() + 120_000; // photos never hold up the import for more than two minutes
  for (const p of found) {
    // Stop once the photo count, the size budget, the number of downloads or the time is used up.
    if (out.length >= MAX_PHOTOS || MAX_PHOTOS_TOTAL - total < 20_000 || tries >= 60 || Date.now() > until) break;
    // The best addresses first (full size); the picture as shown is always tried last.
    let pic = null, from = null;
    for (const src of [...new Set([...(p.srcs || []).slice(0, 3), p.src])]) {
      if (tries++ >= 60 || Date.now() > until) break;
      // Never more than the room left in the budget is downloaded.
      try { pic = await getPicture(src, Math.min(MAX_PHOTO, MAX_PHOTOS_TOTAL - total), until); } catch { pic = null; }
      if (pic && PHOTO_EXT[pic.type]) { from = src; break; }
      pic = null;
    }
    const ext = pic && PHOTO_EXT[pic.type];
    if (!ext || total + pic.body.length > MAX_PHOTOS_TOTAL) continue;
    p.src = from;
    let base = (new URL(p.src).pathname.split('/').pop() || 'photo').replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'photo';
    // Never the logo's name, and never a name Windows keeps for devices (con, nul, com1...).
    if (base === 'logo' || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(base)) base = `photo-${base}`;
    let name = `${base}.${ext}`;
    for (let n = 2; names.has(name); n++) name = `${base}-${n}.${ext}`;
    try { fs.writeFileSync(path.join(outDir, name), pic.body); } catch { continue; } // one bad photo never loses the import
    names.add(name);
    total += pic.body.length;
    out.push({ file: name, alt: p.alt, group: p.group || '', src: p.src, page: p.page });
    await sleep(150);
  }
  return out;
}

/**
 * A picture of the logo exactly as the site shows it, taken in a sharp (2x) view with the
 * backgrounds behind it made see-through: for logos drawn into the page (SVG) or that cannot
 * be downloaded as a file.
 */
async function shootLogo(session, pageUrl, outDir) {
  const context = await guardedContext(session, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  try {
    const page = await visit({ context, state: session.state }, await checkUrl(pageUrl));
    await page.evaluate(readPage);
    const el = page.locator('[data-ss-logo]').first();
    if (!(await el.count())) return null;
    await el.evaluate(e => { for (let x = e; x; x = x.parentElement) { x.style.setProperty('background', 'transparent', 'important'); x.style.setProperty('box-shadow', 'none', 'important'); } });
    // A logo is small: anything bigger than 1200 x 600 (2400 x 1200 pixels in the picture) is not
    // captured, so an odd page cannot make the picture huge.
    const box = await el.boundingBox();
    if (!box || box.width < 20 || box.height < 10 || box.width > 1200 || box.height > 600) return null;
    // A fixed-size clip of the page, measured once: the picture cannot grow after the check,
    // whatever the logo or the page's scripts do.
    await el.scrollIntoViewIfNeeded().catch(() => {});
    const at = await el.boundingBox();
    if (!at || at.width > 1200 || at.height > 600) return null;
    const clip = { x: Math.max(0, at.x), y: Math.max(0, at.y), width: Math.min(at.width, 1200), height: Math.min(at.height, 600) };
    await page.screenshot({ path: path.join(outDir, 'logo.png'), omitBackground: true, clip });
    return 'logo.png';
  } catch { return null; } finally { await context.close().catch(() => {}); }
}

/** A logo picture file as PNG/JPG/WebP bytes (SVG and GIF are drawn to PNG in the browser). */
async function saveLogo(session, src, outDir) {
  const r = await getPicture(src, 3_000_000);
  if (!r) return null;
  const type = r.type;
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[type];
  if (ext) { fs.writeFileSync(path.join(outDir, `logo.${ext}`), r.body); return `logo.${ext}`; }
  if (type !== 'image/svg+xml' && type !== 'image/gif') return null;
  // Drawn from a data: address on a blank page with scripts off, so the picture cannot run anything.
  const ctx = await session.browser.newContext({ javaScriptEnabled: false, viewport: { width: 900, height: 400 } });
  try {
    const page = await ctx.newPage();
    await page.route('**/*', route => (/^data:/.test(route.request().url()) ? route.continue() : route.abort()));
    await page.setContent(`<body style="margin:0;background:transparent"><img id="l" style="max-width:800px;max-height:300px" src="data:${type};base64,${r.body.toString('base64')}"></body>`);
    const box = await page.locator('#l').boundingBox();
    if (!box || box.width < 10 || box.height < 10) return null;
    await page.locator('#l').screenshot({ path: path.join(outDir, 'logo.png'), omitBackground: true });
    return 'logo.png';
  } catch { return null; } finally { await ctx.close(); }
}

export async function crawl(rawUrl, outDir) {
  const start = await checkUrl(rawUrl);
  fs.mkdirSync(outDir, { recursive: true });
  if (noPhp(start)) throw new Error(noPhp(start));
  const session = await openBrowser();
  session.state.refuse = noPhp; // every request the browser makes, redirects included (reference.mjs also refuses .php itself)
  const pages = [], listed = new Map(), queued = [], seen = new Set();
  let origin = null, site = null, logo = null, note = '', homeUrl = null;
  const photoList = [], photoSeen = new Set();
  let photos = [];
  const sameSite = u => site && bareHost(u.hostname) === site;
  const list = (u, title = '') => { const p = u.pathname.replace(/\/+$/, '') || '/'; if (!listed.has(p) || title) listed.set(p, title || listed.get(p) || ''); };
  const want = u => sameSite(u) && /^https?:$/.test(u.protocol) && !SKIP_EXT.test(u.pathname) && !SKIP_PATH.test(u.pathname) && !u.search;
  const enqueue = href => {
    let u; try { u = new URL(href); } catch { return; }
    u.hash = '';
    if (!sameSite(u)) return;
    list(u);
    const key = u.pathname.replace(/\/+$/, '') || '/';
    if (want(u) && !seen.has(key)) { seen.add(key); queued.push(u.href); }
  };
  try {
    for (let i = 0; pages.length < MAX_PAGES && i < MAX_TRIES; i++) {
      if (i > 0) await sleep(PAUSE); // the pause comes before every attempt after the first, failed ones included
      const href = i === 0 ? start.href : queued.shift();
      if (!href) break;
      let page;
      try {
        page = await visit(session, i === 0 ? start : await checkUrl(href));
      } catch (e) {
        if (i === 0) throw e; // the home page must open; other pages are skipped
        continue;
      }
      try {
        const at = new URL(page.url());
        if (i === 0) {
          origin = at.origin; site = bareHost(at.hostname);
          seen.add(at.pathname.replace(/\/+$/, '') || '/');
        } else if (!sameSite(at)) continue;
        const d = await page.evaluate(readPage);
        pages.push({ url: at.href, path: at.pathname.replace(/\/+$/, '') || '/', title: d.title, description: d.description, siteName: d.siteName,
          headings: d.headings, text: d.text, tel: d.tel, mailto: d.mailto, jsonld: d.jsonld });
        list(at, d.title);
        for (const l of d.links) enqueue(l);
        for (const ph of d.photos || []) if (!photoSeen.has(ph.src)) { photoSeen.add(ph.src); photoList.push({ ...ph, page: at.pathname }); }
        if (i === 0) {
          homeUrl = at.href;
          if (d.logo) logo = { src: d.logo.src, alt: d.logo.alt };
          // Sitemap pages first (shortest addresses first): usually the site's main pages.
          const sm = (await sitemapUrls(origin, site)).sort((a, b) => a.length - b.length);
          for (const l of sm) enqueue(l);
          queued.sort((a, b) => new URL(a).pathname.split('/').length - new URL(b).pathname.split('/').length);
        }
      } finally { await page.close().catch(() => {}); }
    }
    if (logo) {
      try { logo.file = logo.src ? await saveLogo(session, logo.src, outDir) : null; } catch { logo.file = null; }
      if (!logo.file) { try { logo.file = await shootLogo(session, homeUrl, outDir); logo.captured = !!logo.file; } catch { logo.file = null; } }
      if (!logo.file) { note = 'The logo could not be carried over; add it by hand.'; logo = null; }
    }
    // Biggest pictures first: usually the job photos rather than small extras.
    photoList.sort((a, b) => b.w * b.h - a.w * a.h);
    photos = await savePhotos(photoList, outDir);
  } finally { await session.browser.close().catch(() => {}); }
  if (queued.length) note = (note ? note + ' ' : '') + `Read the first ${pages.length} pages; ${queued.length} more were listed for redirects but not read.`;
  const out = { site: origin, pages, oldPages: [...listed].map(([p, title]) => ({ path: p, title })).slice(0, 500), logo, photos, note };
  fs.writeFileSync(path.join(outDir, 'site.json'), JSON.stringify(out));
  return { site: origin, pagesRead: pages.length, oldPages: out.oldPages.length, logo: logo?.file || null, photos: photos.length, note };
}

// ---- keeping only what the pages say ------------------------------------------------

const loose = t => String(t ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '');
const digits = t => String(t ?? '').replace(/\D/g, '');

/**
 * The agent's reading of the pages, checked against the pages themselves: every value must be
 * written there (names, phone, email, towns, services, years and licence numbers as they appear;
 * the about text and reviews word for word). Returns { found, dropped: [why] }.
 */
export function verify(site, p, trades = []) {
  const pages = Array.isArray(site?.pages) ? site.pages : [];
  const corpus = pages.map(x => [x.title, x.description, x.siteName, ...(x.headings || []), x.text, x.jsonld, ...(x.tel || []), ...(x.mailto || [])].join('\n')).join('\n');
  const L = loose(corpus), D = pages.map(x => digits([x.text, x.jsonld, ...(x.tel || [])].join(' '))).join('|');
  const has = v => typeof v === 'string' && loose(v).length >= 2 && L.includes(loose(v));
  const dropped = [], found = {};
  const str = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');
  const keep = (k, v, ok, why) => { if (!v) return; if (ok) found[k] = v; else dropped.push(`${k}: "${String(v).slice(0, 80)}" (${why})`); };
  const q = p && typeof p === 'object' ? p : {};

  keep('name', str(q.name, 120), has(q.name), 'not on the pages');
  // What they do: ordinary words only, said as that exact phrase (whole words, in order) in one
  // place on one page, not stitched together from separate places.
  const what = str(q.tradeLabel, 60);
  const plainWords = /^[\p{L}\p{N}]+(?:[ \-–—·,&/]+[\p{L}\p{N}]+)*$/u.test(what); // just words and ordinary separators, nothing else kept
  const tokens = what.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const phrase = tokens.length ? new RegExp(`(^|[^\\p{L}\\p{N}])${tokens.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\-–—·,&/]+')}($|[^\\p{L}\\p{N}])`, 'iu') : null;
  const said = !!phrase && pages.some(x => [x.title, x.description, x.siteName, x.text, ...(x.headings || [])].some(t => typeof t === 'string' && phrase.test(t)));
  keep('tradeLabel', what, what.length >= 3 && plainWords && said, 'not said that way on the pages');
  const ph = digits(q.phone).replace(/^1(?=\d{10}$)/, '');
  keep('phone', ph.length === 10 ? str(q.phone, 30) : str(q.phone, 30), ph.length === 10 && D.includes(ph), 'not on the pages as a 10-digit number');
  const em = str(q.email, 120).toLowerCase();
  keep('email', em, /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em) && corpus.toLowerCase().includes(em), 'not on the pages');
  keep('city', str(q.city, 80), has(q.city), 'not on the pages');
  const region = str(q.region, 2).toUpperCase();
  keep('region', region, /^[A-Z]{2}$/.test(region) && new RegExp(`\\b${region}\\b`).test(corpus), 'not on the pages');
  // Hours: copied as a whole, or every time (8am, 5:30 pm) and every day name in them is on the pages.
  const hours = str(q.hours, 120);
  const lower = corpus.toLowerCase();
  const times = (hours.match(/\d{1,2}(:\d{2})?\s*(a\.?m\.?|p\.?m\.?)?/gi) || []).map(loose);
  const days = (hours.toLowerCase().match(/mon|tue|wed|thu|fri|sat|sun|daily|every day|24\s*\/\s*7|24 hours/g) || []);
  keep('hours', hours, !!hours && (L.includes(loose(hours))
    || (times.length > 0 && days.length > 0 && times.every(t => L.includes(t)) && days.every(d => lower.includes(d)))), 'not stated on the pages');
  // Year started: only with "since", "established" or "founded" next to it on a page.
  const since = /^\d{4}$/.test(String(q.since ?? '')) ? String(q.since) : '';
  keep('since', since, !!since && new RegExp(`(since|established|founded|est\\.?|serving [^.]{0,40}since)\\s*(in\\s*)?${since}|${since}[^.]{0,20}(founded|established)`, 'i').test(corpus), 'the pages do not say they started that year');
  const lic = str(q.licenseNumber, 40);
  keep('licenseNumber', lic, loose(lic).length >= 4 && /\d/.test(lic) && L.includes(loose(lic)), 'not on the pages');
  if (typeof q.trade === 'string' && trades.includes(q.trade)) found.trade = q.trade;
  const dom = str(site?.site, 200).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  // A free hosting address (workers.dev, vercel.app...) is not the business's own domain.
  const hosted = /(^|\.)(workers\.dev|pages\.dev|vercel\.app|netlify\.app|github\.io|wixsite\.com|squarespace\.com|godaddysites\.com|weebly\.com|wordpress\.com|webflow\.io|myshopify\.com|square\.site|carrd\.co|framer\.(website|app))$/i;
  if (dom && !hosted.test(dom)) found.domain = dom;

  // Services and towns: their names must be on the pages; a service's line must be copied from them.
  found.services = [];
  for (const s of (Array.isArray(q.services) ? q.services : []).slice(0, 20)) {
    const name = str(s?.name, 80), short = str(s?.short, 200);
    if (!name) continue;
    if (!has(name)) { dropped.push(`service "${name}" (not on the pages)`); continue; }
    found.services.push({ name, short: short && has(short) ? short : '', page: str(s?.page, 300) });
  }
  found.areas = [];
  for (const a of (Array.isArray(q.areas) ? q.areas : []).slice(0, 40)) {
    const n = str(a, 60);
    if (n && has(n)) found.areas.push(n); else if (n) dropped.push(`town "${n}" (not on the pages)`);
  }
  // Their About text and reviews: word for word from the pages.
  const about = typeof q.about === 'string' ? q.about.split(/\n+/).map(x => str(x, 1500)).filter(Boolean).slice(0, 4) : [];
  let room = 3900;
  const aboutOk = about.filter(x => loose(x).length >= 30 && L.includes(loose(x))).filter(x => (room -= x.length + 1) >= 0);
  if (about.length && aboutOk.length < about.length) dropped.push(`${about.length - aboutOk.length} about paragraph(s) (not copied word for word from the pages)`);
  if (aboutOk.length) found.about = aboutOk.join('\n');
  found.reviews = [];
  for (const r of (Array.isArray(q.reviews) ? q.reviews : []).slice(0, 30)) {
    const text = str(r?.text, 2000), name = str(r?.name, 80);
    if (!text || !name) continue;
    if (!(loose(text).length >= 15 && L.includes(loose(text)) && has(name))) { dropped.push(`a review by "${name}" (not on the pages word for word)`); continue; }
    const date = str(r?.date, 40), source = str(r?.source, 60);
    found.reviews.push({ name, text, date: date && has(date) ? date : '', source: source && has(source) ? source : '', page: str(r?.page, 300) });
  }
  return { found, dropped };
}

// ---- CLI ----------------------------------------------------------------------

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const [mode, a, b, c] = process.argv.slice(2);
  try {
    let out;
    if (mode === 'crawl' && a && b) out = await crawl(a, b);
    else if (mode === 'verify' && a && b) out = verify(JSON.parse(fs.readFileSync(a, 'utf8')), JSON.parse(fs.readFileSync(b, 'utf8')), c ? c.split(',') : []);
    else { console.error('usage: node oldsite.mjs crawl <url> <outDir> | verify <site.json> <proposal.json> [trade,ids]'); process.exit(64); }
    console.log(JSON.stringify(out));
  } catch (e) {
    const msg = /Timeout/i.test(e.message) ? 'The website took too long to load.' : /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/i.test(e.message) ? 'Could not reach that website.' : e.message.split('\n')[0];
    console.log(JSON.stringify({ error: msg }));
    process.exit(1);
  }
}
