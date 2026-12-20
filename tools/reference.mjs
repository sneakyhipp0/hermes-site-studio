// Reference sites for "Remix design": look at another website's style, or list the
// websites a gallery page links to. Only style is measured; nothing is copied.
//   node reference.mjs site <url> <outDir>    writes outDir/signals.json and outDir/shot.png, prints the signals
//   node reference.mjs gallery <url>          prints { links: [{ url, text }], note }
// One page at a time, names itself in the user agent, never visits private or local addresses
// and never sends a request to a .php address. It does not read robots.txt: the owner decides
// which websites Studio reads (owner decision, 2026-11-28).
import { chromium } from 'playwright';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';

const AGENT_TOKEN = 'SiteStudioReference';
const TIMEOUT = 30000;

// ---- safety -------------------------------------------------------------------

const PRIVATE4 = [[0, 8], [10, 8], [100.64, 10], [127, 8], [169.254, 16], [172.16, 12], [192.168, 16], [198.18, 15], [224, 4], [240, 4]];
function privateIp(ip) {
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
    return v === '::1' || v === '::' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff');
  }
  const n = ip.split('.').map(Number).reduce((a, b) => a * 256 + b, 0);
  return PRIVATE4.some(([base, bits]) => {
    const parts = String(base).split('.').map(Number); while (parts.length < 4) parts.push(0);
    const b = parts.reduce((a, x) => a * 256 + x, 0);
    const mask = bits === 0 ? 0 : (2 ** 32 - 2 ** (32 - bits));
    return (n & mask) >>> 0 === (b & mask) >>> 0;
  });
}
const localName = h => h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.');

// Tests swap in their own name lookup and private-address rule, to stand up local
// "public" and "private" servers and a name that changes its answer (DNS rebinding).
export const hooks = {
  resolve: h => dns.lookup(h, { all: true }).then(a => a.map(x => x.address)),
  privateIp,
};

// A quick early check, for clear messages. It is NOT what keeps connections safe:
// a name can answer differently later, so every connection checks again (safeLookup).
export function publicHost(hostname) {
  const h = String(hostname).replace(/^\[|\]$/g, '').toLowerCase();
  if (!h || localName(h)) return Promise.resolve(false);
  if (net.isIP(h)) return Promise.resolve(!hooks.privateIp(h));
  return hooks.resolve(h).then(a => a.length > 0 && !a.some(x => hooks.privateIp(x)), () => null);
}

// The name lookup used for every connection Studio makes: the address actually connected
// to is the one checked here, so a name cannot pass the check and then point somewhere private.
export function safeLookup(hostname, options, cb) {
  if (localName(String(hostname).toLowerCase())) return cb(Object.assign(new Error('private address'), { code: 'EPRIVATE' }));
  hooks.resolve(hostname).then(addrs => {
    if (!addrs.length || addrs.some(a => hooks.privateIp(a))) return cb(Object.assign(new Error('private address'), { code: 'EPRIVATE' }));
    const list = addrs.map(a => ({ address: a, family: net.isIPv6(a) ? 6 : 4 }));
    if (options && options.all) cb(null, list); else cb(null, list[0].address, list[0].family);
  }, e => cb(e));
}

const agents = { 'http:': new http.Agent({ keepAlive: true, maxSockets: 6 }), 'https:': new https.Agent({ keepAlive: true, maxSockets: 6 }) };
const MAX_BODY = 25 * 1024 * 1024;
const DROP_REQ = new Set(['host', 'content-length', 'accept-encoding', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade']);
const DROP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);

/** One HTTP request (no redirects followed), connecting only to checked public addresses. */
// maxBytes limits both what is downloaded and what it unpacks to (a small compressed reply can
// expand to gigabytes).
// deadline (a Date.now() time) ends the request then, however slowly the server keeps sending.
// onHeaders(status, rawHeaders) is called as soon as the reply starts (before its body arrives).
export function fetchOnce(url, { method = 'GET', headers = {}, body = null, timeout = 20000, maxBytes = MAX_BODY, deadline = null, onHeaders = null } = {}) {
  const limit = Math.min(maxBytes, MAX_BODY);
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('Only http and https'));
    // IP literals skip name lookup, so they are checked here.
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && hooks.privateIp(host)) return reject(Object.assign(new Error('private address'), { code: 'EPRIVATE' }));
    const h = {};
    for (const [k, v] of Object.entries(headers)) if (!k.startsWith(':') && !DROP_REQ.has(k.toLowerCase())) h[k] = v;
    h['accept-encoding'] = 'gzip, deflate, br';
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers: h, lookup: safeLookup, agent: agents[u.protocol], timeout }, res => {
      const chunks = []; let size = 0;
      if (onHeaders) { try { onHeaders(res.statusCode, res.headers); } catch { /* the caller's own problem */ } }
      // A reply cut short still says what the server answered (status), for callers that only need that.
      const tooLarge = () => Object.assign(new Error('too large'), { status: res.statusCode, location: res.headers.location || null });
      res.on('data', c => { size += c.length; if (size > limit) req.destroy(tooLarge()); else chunks.push(c); });
      res.on('error', reject);
      res.on('end', () => {
        let buf = Buffer.concat(chunks), undecoded = false;
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          const z = { maxOutputLength: limit };
          if (enc === 'gzip' || enc === 'x-gzip') buf = zlib.gunzipSync(buf, z);
          else if (enc === 'br') buf = zlib.brotliDecompressSync(buf, z);
          else if (enc === 'deflate') { try { buf = zlib.inflateSync(buf, z); } catch (e) { if (e instanceof RangeError) throw e; buf = zlib.inflateRawSync(buf, z); } }
        } catch (e) {
          if (e instanceof RangeError || e?.code === 'ERR_BUFFER_TOO_LARGE') return reject(tooLarge());
          undecoded = true; /* otherwise keep as is, and say it could not be unpacked */
        }
        const out = {};
        for (const [k, v] of Object.entries(res.headers)) if (!DROP_RES.has(k)) out[k] = Array.isArray(v) ? v.join(k === 'set-cookie' ? '\n' : ', ') : String(v);
        resolve({ status: res.statusCode, headers: out, body: buf, wire: size, ...(undecoded ? { undecoded: true } : {}) });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    if (deadline) {
      const t = setTimeout(() => req.destroy(new Error('Timeout')), Math.max(0, deadline - Date.now()));
      req.on('close', () => clearTimeout(t));
    }
    req.on('error', reject);
    if (body?.length) req.write(body);
    req.end();
  });
}

export async function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new Error('That is not a web address. Paste a full link like https://example.com'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https links can be used.');
  if (u.username || u.password) throw new Error('Links with a username or password cannot be used.');
  const ok = await publicHost(u.hostname);
  if (ok === null) throw new Error(`Could not find the website ${u.hostname}.`);
  if (!ok) throw new Error('Only public websites can be used as references.');
  u.hash = '';
  return u;
}

/**
 * Owner rule: never send a request to a .php address (some hosts ban visitors that do). Checks the
 * path as servers read it: percent-decoded, any case, and with extra path after the file
 * (/contact.php/details, /a.php;x).
 */
export function isPhp(u) {
  // Percent-encoded plain characters are decoded one by one (so a broken encoding elsewhere in
  // the address cannot hide a .php), up to three times for double encoding.
  let p = String(u.pathname || '');
  for (let i = 0; i < 3; i++) { const d = p.replace(/%([0-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16))); if (d === p) break; p = d; }
  return /\.php\d*(?=[\/;\\]|$)/i.test(p);
}

const refusal = (state, u) => (isPhp(u) ? 'Studio never opens .php addresses.' : state.refuse?.(u) || null);

// ---- browser ------------------------------------------------------------------

export async function openBrowser() {
  // The browser's own sandbox stays on: the visited page is untrusted.
  // WebRTC could send packets straight to any address, around every check here: its
  // network use is switched off, and the feature itself is removed from pages below.
  const browser = await chromium.launch({ ...(process.env.SITE_STUDIO_BROWSER === 'chromium' ? {} : { channel: process.env.SITE_STUDIO_BROWSER || 'msedge' }), chromiumSandbox: true,
    args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp'] });
  const probe = await browser.newPage(); const ua = (await probe.evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome'); await probe.close();
  const session = { browser, ua, state: { blocked: null, redirect: null } };
  session.context = await guardedContext(session, { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 0.5 });
  return session;
}

/** A browser context whose every request goes through the address and .php checks. */
export async function guardedContext({ browser, ua, state }, options) {
  const context = await browser.newContext({ ...options,
    userAgent: `${ua} ${AGENT_TOKEN}/1.0`, acceptDownloads: false, serviceWorkers: 'block', permissions: [] });
  // Runs in every page and frame before the site's own code.
  await context.addInitScript(() => {
    for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCIceCandidate', 'RTCSessionDescription', 'RTCRtpSender', 'RTCRtpReceiver', 'RTCRtpTransceiver', 'RTCDtlsTransport', 'RTCIceTransport', 'RTCSctpTransport', 'WebTransport'])
      try { Object.defineProperty(globalThis, k, { value: undefined, configurable: false, writable: false }); } catch {}
  });
  const safe = async u => /^https?:$/.test(u.protocol) && !u.username && !u.password && (await publicHost(u.hostname)) === true;
  // Every request the page makes is fetched here, after checking that the host resolves only
  // to public addresses. Redirects are never handed to the browser (it would follow them
  // without asking again): a redirect of the page itself is reported to visit(), which checks
  // the new address and opens it; other files are followed here, checking every hop.
  await context.route('**/*', async route => {
    const req = route.request(), url = req.url();
    // Video and audio are not needed to measure a design (and streaming them this way can close the tab).
    if (req.resourceType() === 'media') return route.abort('blockedbyclient');
    if (/^(data|blob):/.test(url)) return route.continue();
    let u; try { u = new URL(url); } catch { return route.abort('blockedbyclient'); }
    if (!(await safe(u))) return route.abort('blockedbyclient');
    const mainNav = req.isNavigationRequest() && !req.frame().parentFrame();
    // Never a .php address (owner rule), on every request; plus any rule of the caller's own.
    const refused = refusal(state, u);
    if (refused) { if (mainNav) state.blocked = refused; return route.abort('blockedbyclient'); }
    try {
      // Fetched by Studio itself (fetchOnce checks the address it connects to), never by the browser.
      let target = u, resp, method = req.method(), body = req.postDataBuffer();
      for (let hop = 0; ; hop++) {
        resp = await fetchOnce(target.href, { method, headers: req.headers(), body });
        const loc = resp.status >= 300 && resp.status < 400 ? resp.headers.location : null;
        if (!loc) break;
        const next = new URL(loc, target);
        if (mainNav) { state.redirect = next.href; return route.abort('blockedbyclient'); }
        if (hop >= 5 || !(await safe(next)) || refusal(state, next)) return route.abort('blockedbyclient');
        target = next;
        if (resp.status !== 307 && resp.status !== 308) { method = 'GET'; body = null; }
      }
      return route.fulfill({ status: resp.status, headers: resp.headers, body: resp.body });
    } catch (e) { return route.abort(e?.code === 'EPRIVATE' ? 'blockedbyclient' : 'failed').catch(() => {}); }
  });
  // Live connections are not needed to measure a design.
  await context.routeWebSocket(/.*/, ws => ws.close());
  return context;
}

export async function visit({ context, state }, start) {
  let page, res, u = start;
  // Follow the page's own redirects one at a time, checking each new address first.
  // Each hop gets a fresh tab, so the blocked hop's error page cannot interfere.
  for (let hop = 0; ; hop++) {
    state.blocked = null; state.redirect = null;
    // Checked here too, for a clear message before anything loads.
    const refused = refusal(state, u);
    if (refused) throw new Error(refused);
    page = await context.newPage();
    page.on('dialog', d => d.dismiss().catch(() => {}));
    try { res = await page.goto(u.href, { waitUntil: 'domcontentloaded', timeout: TIMEOUT }); }
    catch (e) {
      await page.close().catch(() => {});
      if (state.redirect && hop < 5) { u = await checkUrl(state.redirect); continue; }
      throw state.blocked ? new Error(state.blocked) : state.redirect ? new Error('That website redirects too many times.') : e;
    }
    break;
  }
  if (state.blocked) { await page.close().catch(() => {}); throw new Error(state.blocked); }
  if (res && res.status() >= 400) throw new Error(`${u.hostname} answered with error ${res.status()}${res.status() === 403 ? ' (it blocks automated visits)' : ''}.`);
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  return page;
}

// Measured in the page. Kept to style only.
// Bumped when measure() learns something new, so older saved measurements are redone.
export const SIGNALS_VERSION = 3;

function measure() {
  const W = innerWidth, H = innerHeight;
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const hex = v => {
    if (!v || v === 'transparent') return null;
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = v; cx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = cx.getImageData(0, 0, 1, 1).data;
    if (a < 128) return null;
    return '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
  };
  const lum = h => { const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255); return (Math.max(r, g, b) + Math.min(r, g, b)) / 2; };
  const sat = h => { const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255); const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2; return mx === mn ? 0 : (mx - mn) / (1 - Math.abs(2 * l - 1)); };
  const cs = el => getComputedStyle(el);
  const rect = el => el.getBoundingClientRect();
  const visible = el => { const r = rect(el), s = cs(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.1; };
  const ownBg = el => hex(cs(el).backgroundColor);
  const bgOf = el => { for (let e = el; e && e !== document.documentElement; e = e.parentElement) { const c = ownBg(e); if (c) return c; } return hex(cs(document.body).backgroundColor) || '#ffffff'; };
  const hasImageBg = el => /url\(/.test(cs(el).backgroundImage);
  const notes = [];

  // Page and text
  const page = bgOf(document.body), text = hex(cs(document.body).color) || '#222222';

  // Header
  const topThings = [...document.querySelectorAll('header, nav, [role=banner]')].filter(e => visible(e) && rect(e).top < 160);
  const header = topThings[0] ? (topThings[0].closest('header, [role=banner]') || topThings[0]) : null;
  // The header's colour: the biggest strong-coloured strip across the top of the page,
  // else whatever is behind the header.
  const topStrips = [...document.querySelectorAll('body *')].filter(e => { const r = rect(e); return r.top < 170 && r.bottom > 0 && r.width >= W * 0.5 && r.height >= 30 && r.height < 260 && ownBg(e) && visible(e); });
  const strongTop = topStrips.map(e => ({ c: ownBg(e), a: rect(e).width * Math.min(rect(e).height, 170 - rect(e).top) }))
    .filter(x => sat(x.c) > 0.25 && lum(x.c) > 0.12 && lum(x.c) < 0.72).sort((a, b) => b.a - a.a)[0];
  const headerBg = strongTop ? strongTop.c : header ? bgOf(header) : null;
  let headerType = 'simple';
  const strips = [...document.querySelectorAll('body *')].filter(e => { const r = rect(e); return r.top >= -1 && r.top < 8 && r.width >= W * 0.9 && r.height >= 20 && r.height <= 56 && ownBg(e) && visible(e); });
  const strip = strips.find(e => ownBg(e) !== (header ? ownBg(header) : null) && e.querySelector('a, span, p'));
  if (strip && header && rect(header).bottom > rect(strip).bottom + 20) headerType = 'bar';
  else if (header) {
    const logo = header.querySelector('a[href="/"] img, a[href="/"] svg, [class*=logo i] img, [class*=logo i] svg, img[alt*=logo i], a[href="/"], [class*=logo i]');
    if (logo && visible(logo)) { const r = rect(logo); if (Math.abs(r.left + r.width / 2 - W / 2) < W * 0.08) headerType = 'centered'; }
  }

  // Hero: around the first visible h1 (or the first big heading).
  const h1 = [...document.querySelectorAll('h1')].find(visible) || [...document.querySelectorAll('h2')].find(e => visible(e) && rect(e).top < H);
  let hero = null, heroEl = null;
  if (h1) {
    const hr = rect(h1);
    heroEl = h1; while (heroEl.parentElement && heroEl.parentElement !== document.body && rect(heroEl).width < W * 0.9) heroEl = heroEl.parentElement;
    const zone = [heroEl, ...heroEl.querySelectorAll('*')].filter(visible);
    // A photo background, not a small repeating pattern or texture.
    const photoBg = e => hasImageBg(e) && rect(e).width > 200 && rect(e).height > 180
      && (/no-repeat/.test(cs(e).backgroundRepeat) || /cover|contain/.test(cs(e).backgroundSize));
    const big = zone.filter(e => { const r = rect(e); return (e.tagName === 'IMG' || e.tagName === 'PICTURE' || e.tagName === 'VIDEO' || photoBg(e)) && r.width > 200 && r.height > 180; });
    // What is stacked under the headline (the photo is often not inside the text's container).
    const stack = document.elementsFromPoint(Math.min(W - 1, hr.left + hr.width / 2), Math.min(H - 1, Math.max(0, hr.top + hr.height / 2)));
    const behind = [...big, ...stack].find(e => { const r = rect(e); return (e.tagName === 'IMG' || e.tagName === 'PICTURE' || e.tagName === 'VIDEO' || photoBg(e)) && r.width >= W * 0.6 && r.height > 180 && r.left < hr.right && r.right > hr.left && r.top < hr.bottom && r.bottom > hr.top; });
    const beside = big.find(e => { const r = rect(e); return r.width >= W * 0.22 && (r.left >= hr.right - 4 || r.right <= hr.left + 4) && r.top < hr.bottom + 200 && r.bottom > hr.top - 200; });
    let photoBehind = !!behind;
    for (let e = h1; !photoBehind && e && e !== document.body; e = e.parentElement) if (photoBg(e) && rect(e).width >= W * 0.6 && rect(e).height >= 250) photoBehind = true;
    const heroBg = bgOf(h1);
    // Pale tints (mint, cream...) are light backgrounds, not coloured ones.
    const coloured = heroBg !== page && (lum(heroBg) < 0.3 || (sat(heroBg) > 0.25 && lum(heroBg) < 0.72));
    // Our heroes: photo = text over a darkened photo; band = coloured background with a photo
    // beside the text; split = light background with a photo beside; centered = centred text.
    // Text over a full-width photo wins: a smaller picture beside it is part of that hero.
    if (photoBehind) hero = 'photo';
    else if (beside) hero = coloured ? 'band' : 'split';
    else if (coloured) hero = 'band';
    else if (cs(h1).textAlign === 'center' || Math.abs(hr.left + hr.width / 2 - W / 2) < W * 0.06) hero = 'centered';
    else hero = 'split';
  }

  // Buttons and links
  const buttons = [];
  for (const el of document.querySelectorAll('a, button, [role=button], input[type=submit]')) {
    if (!visible(el)) continue;
    const r = rect(el), s = cs(el), bg = ownBg(el);
    if (!bg || r.height < 28 || r.height > 90 || r.width > 420 || (el.textContent || el.value || '').trim().length > 40) continue;
    if (bg === bgOf(el.parentElement)) continue;
    const radius = parseFloat(s.borderTopLeftRadius) || 0;
    buttons.push({ bg, text: hex(s.color), area: Math.round(r.width * r.height), radius, pill: radius >= r.height / 2 - 1, top: r.top < H });
    if (buttons.length > 60) break;
  }
  const links = [];
  for (const a of document.querySelectorAll('main a, article a, p a, section a')) {
    if (!visible(a) || ownBg(a)) continue;
    const c = hex(cs(a).color); if (c && c !== text) links.push(c);
    if (links.length > 30) break;
  }
  const count = list => Object.entries(list.reduce((m, x) => ((m[x] = (m[x] || 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).map(([k]) => k);

  // Cards: three or more look-alike boxes side by side.
  let cardType = null, cardRadius = null;
  const groups = new Map();
  for (const el of document.querySelectorAll('main *, section *, body > div *')) {
    const p = el.parentElement; if (!p || !visible(el)) continue;
    const r = rect(el); if (r.width < 150 || r.width > 620 || r.height < 110) continue;
    const key = p; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(el);
    if (groups.size > 4000) break;
  }
  const cardSets = [...groups.values()].filter(g => g.length >= 3 && new Set(g.map(e => e.className)).size <= 2 && Math.abs(rect(g[0]).top - rect(g[1]).top) < 10);
  const kinds = [], radii = [];
  for (const g of cardSets.slice(0, 6)) for (const el of g.slice(0, 4)) {
    const s = cs(el);
    const shadow = s.boxShadow && s.boxShadow !== 'none';
    const border = parseFloat(s.borderTopWidth) > 0 && hex(s.borderTopColor) && s.borderTopStyle !== 'none';
    const filled = ownBg(el) && ownBg(el) !== bgOf(el.parentElement);
    const kind = shadow ? 'raised' : border ? 'outlined' : filled ? 'flat' : null;
    kinds.push(kind);
    // Corners only mean something on a visible box.
    if (kind) radii.push(parseFloat(s.borderTopLeftRadius) || 0);
  }
  const k = count(kinds.filter(Boolean)); if (k.length) cardType = k[0];
  if (radii.length) cardRadius = radii.sort((a, b) => a - b)[Math.floor(radii.length / 2)];

  // Sections below the hero
  const main = document.querySelector('main') || document.body;
  const secs = [...main.children].filter(e => visible(e) && rect(e).height > 180 && (!heroEl || !e.contains(heroEl)) && !(e.tagName === 'HEADER' || e.tagName === 'FOOTER'));
  const secBgs = secs.slice(0, 12).map(bgOf);
  const nonPage = secBgs.filter(c => c !== page);
  let sections = null;
  if (secBgs.length >= 3) {
    const alternating = secBgs.slice(1).filter((c, i) => c !== secBgs[i]).length >= Math.floor(secBgs.length / 2);
    const lines = secs.filter(e => parseFloat(cs(e).borderTopWidth) > 0 || e.querySelector(':scope > hr')).length;
    sections = nonPage.length >= secBgs.length * 0.6 ? 'tinted' : alternating && nonPage.length ? 'bands' : lines ? 'clean' : nonPage.length ? 'bands' : 'clean';
  }


  // Headline size: the largest text in the first screen and a bit (the h1 is sometimes just the logo).
  let biggestText = 0;
  for (const el of document.querySelectorAll('body *')) {
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length > 2)) continue;
    const r = rect(el); if (r.top > H * 1.2 || r.bottom < 0 || !visible(el)) continue;
    biggestText = Math.max(biggestText, Math.round(parseFloat(cs(el).fontSize) || 0));
  }

  // Fonts
  const famOf = el => (el ? cs(el).fontFamily : '');
  const parts = f => f.split(',').map(x => x.trim().replace(/^["']|["']$/g, ''));
  const headingEls = [h1, ...document.querySelectorAll('h2')].filter(e => e && visible(e)).slice(0, 6);
  const paras = [...document.querySelectorAll('p')].filter(visible).slice(0, 30);
  const bodyFam = count(paras.map(famOf))[0] || famOf(document.body);
  const upper = headingEls.filter(e => cs(e).textTransform === 'uppercase' || (/[A-Za-z]/.test(e.textContent) && e.textContent === e.textContent.toUpperCase())).length;
  // Structure our template has no switch for (Studio grades the match from these).
  const pageH = Math.max(document.documentElement.scrollHeight, H);
  const pics = [...document.querySelectorAll('img, picture, video, svg, canvas, *')].filter(e => {
    if (!(e.tagName === 'IMG' || e.tagName === 'PICTURE' || e.tagName === 'VIDEO' || e.tagName === 'CANVAS' || hasImageBg(e))) return false;
    const r = rect(e); return r.width > 120 && r.height > 120 && visible(e);
  }).slice(0, 400).filter((e, i, all) => !all.some(o => o !== e && o.contains(e)));  // a picture inside another counts once
  const below = heroEl ? rect(heroEl).bottom : H * 0.6;
  const fullBleed = pics.filter(e => { const r = rect(e); return r.top + scrollY >= below - 2 && r.width >= W * 0.95 && r.height >= 260; }).length;
  const firstScreens = pics.map(rect).filter(r => r.top < H * 3 && r.bottom > 0);
  const imageShare = Math.min(1, firstScreens.reduce((a, r) => a + Math.max(0, Math.min(r.right, W) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, H * 3) - Math.max(r.top, 0)), 0) / (W * Math.min(pageH, H * 3)));
  const animated = el => { const st = cs(el); return (st.animationName && st.animationName !== 'none') || /translate|matrix/.test(st.transform) && el.scrollWidth > W; };
  const marquee = [...document.querySelectorAll('body *')].some(e => rect(e).width > W * 1.3 && rect(e).top < pageH && (e.textContent || '').trim().length > 10 && animated(e))
    || !!document.querySelector('marquee');
  const headerEl = header;
  const transparentHeader = !!headerEl && /absolute|fixed/.test(cs(headerEl).position) && !ownBg(headerEl) && !!heroEl && rect(heroEl).top < rect(headerEl).bottom && hero === 'photo';
  const sideMenu = [...document.querySelectorAll('nav, aside')].some(e => { const r = rect(e), p = cs(e).position; return visible(e) && (p === 'fixed' || p === 'sticky') && r.height > H * 0.6 && r.width < W * 0.35; });
  const structure = {
    sideMenu, transparentHeader, marquee, fullBleed, imageShare: Math.round(imageShare * 100) / 100,
    darkPage: lum(page) < 0.3, sections: secs.length, video: !!document.querySelector('video'),
    hugeType: biggestText >= 110, pageScreens: Math.round(pageH / H * 10) / 10,
  };

  const footer = document.querySelector('footer');
  const all = [headerBg, ...secBgs, footer ? bgOf(footer) : null].filter(Boolean);
  return {
    title: document.title.slice(0, 120),
    header: headerType, hero, cards: cardType, sections,
    type: { h1: biggestText, width: W },
    structure,
    radius: { button: buttons.length ? buttons.map(b => b.radius).sort((a, b) => a - b)[Math.floor(buttons.length / 2)] : null, card: cardRadius, pill: buttons.filter(b => b.pill).length > buttons.length / 2 },
    fonts: { heading: parts(famOf(headingEls[0]))[0] || '', headingGeneric: parts(famOf(headingEls[0])).pop() || '', body: parts(bodyFam)[0] || '', bodyGeneric: parts(bodyFam).pop() || '', headingUpper: headingEls.length > 0 && upper > headingEls.length / 2 },
    colors: { page, text, header: headerBg, headings: h1 ? hex(cs(h1).color) : null, links: count(links).slice(0, 4), buttons: buttons.sort((a, b) => (b.top - a.top) || (b.area - a.area)).slice(0, 8).map(({ bg, text, area }) => ({ bg, text, area })), sections: secBgs, footer: footer ? bgOf(footer) : null, darkest: all.sort((a, b) => lum(a) - lum(b))[0] || null },
    notes,
  };
}

// Cookie and newsletter pop-ups hide the design in the screenshot: hide fixed overlays.
const HIDE_OVERLAYS = `[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[id*=gdpr i],[class*=gdpr i],[aria-modal=true],[class*=popup i][style*=fixed],#onetrust-banner-sdk,#CybotCookiebotDialog{display:none!important}`;

async function fullShot(page, file, maxHeight) {
  const h = await page.evaluate(async max => {
    for (let y = 0; y < Math.min(document.documentElement.scrollHeight, max); y += innerHeight * 0.8) { scrollTo(0, y); await new Promise(r => setTimeout(r, 120)); }
    scrollTo(0, 0); await new Promise(r => setTimeout(r, 300));
    return Math.min(document.documentElement.scrollHeight, max);
  }, maxHeight).catch(() => 0);
  await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
  const vp = page.viewportSize();
  await page.screenshot({ path: file, fullPage: true, clip: { x: 0, y: 0, width: vp.width, height: Math.max(h, vp.height) } }).catch(() => {});
}

export async function measureSite(rawUrl, outDir) {
  const u = await checkUrl(rawUrl);
  const session = await openBrowser(); const { browser } = session;
  try {
    const page = await visit(session, u);
    await page.addStyleTag({ content: HIDE_OVERLAYS }).catch(() => {});
    await page.waitForTimeout(800);
    const signals = { v: SIGNALS_VERSION, url: page.url(), measuredAt: new Date().toISOString(), ...(await page.evaluate(measure)) };
    fs.mkdirSync(outDir, { recursive: true });
    await page.screenshot({ path: path.join(outDir, 'shot.png') });
    // The whole page for the design agent: scroll down first so lazy pictures load.
    await fullShot(page, path.join(outDir, 'full.png'), 7000);
    await page.close().catch(() => {});
    // And as a phone shows it.
    try {
      const phone = await guardedContext(session, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      const pp = await visit({ ...session, context: phone }, u);
      await pp.addStyleTag({ content: HIDE_OVERLAYS }).catch(() => {});
      await fullShot(pp, path.join(outDir, 'phone.png'), 6000);
    } catch { /* the phone picture is a bonus; the design does not depend on it */ }
    fs.writeFileSync(path.join(outDir, 'signals.json'), JSON.stringify(signals, null, 2));
    return signals;
  } finally { await browser.close(); }
}

// ---- galleries ----------------------------------------------------------------

// Links that are never a sample design.
const NOT_SITES = /(^|\.)(facebook|fb|twitter|x|instagram|linkedin|youtube|youtu|pinterest|tiktok|github|google|googleapis|gstatic|apple|microsoft|medium|reddit|discord|t|telegram|whatsapp|wa|dribbble|behance|producthunt|patreon|paypal|stripe|gravatar|cloudflare|wordpress|w|bit|mailchimp|substack|threads|bsky|mastodon|vimeo|spotify|amazon|amzn|ko-fi|buymeacoffee|gumroad|typeform|calendly|zoom|wikipedia|archive)\.[a-z.]+$/i;
// Sponsor and tool links that galleries show next to the designs.
const ADS = /^(try\.|go\.|ref\.)|^(www\.)?(webflow\.com|framer\.(com|link)|mobbin\.com|recent\.design|unicornplatform\.com|carrd\.co|wix\.com|squarespace\.com|hostinger\.com|godaddy\.com|envato\.com|themeforest\.net|creativemarket\.com|ui8\.net)$/i;
const siteKey = h => h.replace(/^www\./, '').split('.').slice(-2).join('.');

export async function galleryLinks(rawUrl) {
  const u = await checkUrl(rawUrl);
  const session = await openBrowser(); const { browser } = session;
  try {
    const page = await visit(session, u);
    for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 2500); await page.waitForTimeout(600); }
    const collect = p => p.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => ({ href: a.href, text: (a.textContent || a.getAttribute('aria-label') || a.title || '').trim().replace(/\s+/g, ' ').slice(0, 80) })));
    const home = siteKey(u.hostname);
    const outbound = list => list.filter(l => { try { const h = new URL(l.href).hostname; return /^https?:/.test(l.href) && siteKey(h) !== home && !NOT_SITES.test(h) && !ADS.test(h); } catch { return false; } });
    const seen = new Set(), links = [];
    const add = l => {
      const x = new URL(l.href); x.hash = ''; for (const k of [...x.searchParams.keys()]) if (/^(utm_|ref$|via$|source$)/i.test(k)) x.searchParams.delete(k);
      if (seen.has(x.hostname)) return; seen.add(x.hostname); links.push({ url: x.href, text: l.text });
    };
    const first = await collect(page);
    outbound(first).forEach(add);
    let note = null;
    // Many galleries link each design to their own page first ("/sites/123"), with a "Visit site" link there.
    if (links.length < 6) {
      const internal = first.filter(l => { try { const x = new URL(l.href); return siteKey(x.hostname) === home && x.pathname.split('/').filter(Boolean).length >= 2; } catch { return false; } });
      const bySection = internal.reduce((m, l) => { const s = new URL(l.href).pathname.split('/').filter(Boolean)[0]; (m[s] ||= []).push(l.href); return m; }, {});
      const [, detail = []] = Object.entries(bySection).sort((a, b) => b[1].length - a[1].length)[0] || [];
      for (const href of [...new Set(detail)].slice(0, 12)) {
        try {
          const du = await checkUrl(href);
          const dp = await visit(session, du);
          const out = outbound(await collect(dp));
          const pickLink = out.find(l => /visit|website|live|view site|launch|open site/i.test(l.text)) || out[0];
          if (pickLink) add(pickLink);
          await dp.close();
          await new Promise(r => setTimeout(r, 1500));
        } catch { /* skip that one */ }
      }
      note = 'This gallery links to its own pages first, so Studio opened them to find the real websites.';
    }
    if (!links.length) note = 'No websites were found on that page. It may not be a gallery, or it may only show pictures of designs.';
    // Only websites at public addresses are listed.
    const ok = await Promise.all(links.slice(0, 200).map(l => publicHost(new URL(l.url).hostname).then(v => v === true, () => false)));
    const listed = links.slice(0, 200).filter((_, i) => ok[i]);
    return { links: listed, note: listed.length ? note : 'No websites were found on that page. It may not be a gallery, or it may only show pictures of designs.', title: await page.title().catch(() => '') };
  } finally { await browser.close(); }
}

// ---- CLI ----------------------------------------------------------------------

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const [mode, url, outDir] = process.argv.slice(2);
  try {
    let out;
    if (mode === 'site' && url && outDir) out = await measureSite(url, outDir);
    else if (mode === 'gallery' && url) out = await galleryLinks(url);
    else { console.error('usage: node reference.mjs site <url> <outDir> | gallery <url>'); process.exit(64); }
    console.log(JSON.stringify(out));
  } catch (e) {
    const msg = /Timeout/i.test(e.message) ? 'The website took too long to load.' : /ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/i.test(e.message) ? 'Could not reach that website.' : e.message.split('\n')[0];
    console.log(JSON.stringify({ error: msg }));
    process.exit(1);
  }
}
