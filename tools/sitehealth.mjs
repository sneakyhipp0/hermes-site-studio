// Read-only health check of a live website, for Site Health.
//   node sitehealth.mjs <https://address> [--gentle] [--no-speed]
// Looks (never changes): whether the home page answers and how fast, the padlock (SSL) and how long
// it has left, the pages in its sitemap (or found by following its own links) and the links and
// pictures on them, how much the home page makes a phone download, and (with a key) Google's own
// PageSpeed score, measured by Google's computers, not this PC.
// Owner rules: only Studio's own checked requests are sent from this PC (no browser runs here);
// only public addresses (reference.mjs's checked lookup); never a .php address (isPhp, before every
// request and every redirect step); robots.txt is neither read nor obeyed. Any 429 from the site
// stops all further requests to it; --gentle (a server that bans fast visitors) also stops at a 403
// (unless the home page, asked once straight after, still opens: then only that address is blocked),
// asks fewer pages and sends ONE request to the site at a time with a pause.
// Prints JSON on the last line: { url, finalUrl, pages, findings: [{ group, level, title, detail, fix, items }] }.
import tls from 'node:tls';
import { fetchOnce, isPhp, publicHost, safeLookup } from './reference.mjs';

const out = obj => { console.log(JSON.stringify(obj)); process.exit(0); };
// Anything unexpected ends with a plain message (never the internal error, which can quote addresses).
process.on('uncaughtException', () => out({ error: 'The check stopped unexpectedly. Try again.' }));
process.on('unhandledRejection', () => out({ error: 'The check stopped unexpectedly. Try again.' }));

const args = process.argv.slice(2);
const gentle = args.includes('--gentle');
const noSpeed = args.includes('--no-speed');
const raw = args.find(a => !a.startsWith('--')) || '';
let base;
try { base = new URL(raw); } catch { out({ error: 'That is not a web address.' }); }
if (base.protocol !== 'https:' || base.username || base.password) out({ error: 'Site Health checks https addresses only.' });
base = new URL(`https://${base.host}/`);

const UA = 'SiteStudioHealth/1.0';
const LIMIT = gentle ? { pages: 15, links: 60, external: 15, gap: 1500, conc: 1, sitemap: 500, assets: 25 } : { pages: 60, links: 400, external: 40, gap: 0, conc: 6, sitemap: 5000, assets: 80 };
const T0 = Date.now();
const STOP_AT = T0 + (gentle ? 220000 : 170000); // the site's own checks end here; what was checked is reported
const left = () => STOP_AT - Date.now();
const late = () => left() <= 0;
const findings = [];
const add = (group, level, title, detail = '', fix = '', items = undefined) => findings.push({ group, level, title, detail, fix, ...(items?.length ? { items: items.slice(0, 30) } : {}) });
const sleep = ms => new Promise(r => setTimeout(r, ms));
// The site's own names: the address checked and its www/bare twin (nothing else is "the site").
const bare = base.hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
const siteHosts = new Set([bare, `www.${bare}`]);
const hostOf = u => u.hostname.toLowerCase().replace(/\.+$/, ''); // example.com. is example.com
const mine = u => siteHosts.has(hostOf(u)) && u.port === base.port;
// How an address is shown or saved: no query or fragment, and any part of the path that may be a
// key or token as "…": anything after a word like reset/token/invite, anything with =, UUIDs, long
// hex, JWT shapes, and long mixes of letters and digits unless they read as words (a page slug).
const SENSITIVE = /^(reset|reset-password|password|token|tokens|invite|invites|invitation|verify|verification|confirm|confirmation|activate|activation|unsubscribe|magic|magic-link|auth|login|signin|sign-in|key|keys|secret|share|s|t|download|dl|session|order|orders|account|accounts|user|users)$/i;
// A page or picture name made of words (plain numbers, years and sizes like 1920x1080 are neutral).
const wordy = d => { const parts = d.replace(/\.\w{2,5}$/, '').split(/[-_.~ ]+/).filter(Boolean); const counted = parts.filter(x => !/^(\d{1,5}|\d{2,5}x\d{2,5}|\d{1,2}x)$/i.test(x));
  return parts.length >= 2 && counted.length >= 1 && counted.filter(x => /^[a-z]+$/i.test(x)).length / counted.length >= 0.6 && parts.every(x => x.length <= 15); };
const secretish = seg => { const d = dec(seg);
  return /[=]/.test(d) || /^[0-9a-f]{16,}$/i.test(d) || /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/i.test(d)
    || /^[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}$/.test(d) || (d.length >= 16 && /\d/.test(d) && /[a-z]/i.test(d) && !wordy(d)) || (d.length >= 24 && !wordy(d)); };
// Decoded up to three times; when the whole string is not valid (a stray %ZZ), each valid %xx is
// decoded on its own, so one broken escape cannot keep the rest hidden from the checks below.
const dec1 = d => { try { return decodeURIComponent(d); } catch { return d.replace(/%[0-9a-f]{2}/gi, m => String.fromCharCode(parseInt(m.slice(1), 16))); } };
const dec = s => { let d = s; for (let i = 0; i < 3; i++) { const n = dec1(d); if (n === d) break; d = n; } return d; };
// The path is decoded first, so an encoded slash (%2F) separates segments like a real one.
const safePath = p => { const segs = dec(p).split(/[/\\]/); return segs.map((s, i) => (s && (secretish(s) || (i > 0 && SENSITIVE.test(segs[i - 1]))) ? '…' : s)).join('/'); };
const show = u => `${mine(u) && u.protocol === 'https:' ? '' : `${u.protocol}//${u.host}`}${safePath(u.pathname)}${u.search ? '?…' : ''}`;
const key = u => `${u.protocol}//${u.host}${u.pathname}${u.search}`; // identity keeps the query
const isRobots = u => { const segs = dec(u.pathname).split(/[\\/]+/).map(s => s.replace(/;.*$/, '')).filter(Boolean); return segs.length > 0 && segs[segs.length - 1].toLowerCase() === 'robots.txt'; };
// Server sites (e.g. a WordPress host with fail2ban) that another site may link to: never contacted as
// someone else's link (they are only ever checked on their own, gently).
const norm = h => String(h || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
// The project's own page addresses (from its code), so a domain showing some other website is caught
// before it is crawled. Empty: not known (a server site, or pages made from data), so not compared.
let EXPECT = [];
try { EXPECT = (JSON.parse(process.env.STUDIO_EXPECT_PAGES || '[]') || []).map(p => String(p).toLowerCase().replace(/\/+$/, '') || '/'); } catch { EXPECT = []; }
// Page names nearly every small site has: they say nothing about WHICH site it is, so they are not compared.
const COMMON_PAGE = /^\/(about(-us)?|contact(-us)?|privacy(-policy)?|terms(-of-service|-and-conditions)?|cookies?(-policy)?|faqs?|blog|news|home|accessibility|sitemap)$/;
const PROTECTED = new Set(String(process.env.STUDIO_PROTECTED_HOSTS || '').split(',').map(norm).filter(Boolean));
const protectedHost = u => PROTECTED.has(norm(u.hostname));
// a protected server site is only ever checked gently, whichever project asks
if (protectedHost(base) && !gentle) out({ error: 'This address is a server site that is only checked gently. Check it from its own project.' });
let refused = null; // the site said stop (429, or 403 in gentle mode): nothing more is sent to it
// Gentle mode: a 403 on one address is not taken as a ban straight away. Before anything else is sent,
// the home page is asked once, straight after: if it still opens, only that address is blocked (a server rule) and the
// check goes on. The home page itself answering 403, a second 403 while confirming, or more than
// MAX_BLOCKED blocked addresses still stop everything at once.
let suspect = null, confirming = false;
let homeAt = null; // where the home page really answered (after its redirects), once known
const blocked = [], blockedKeys = new Set(); // shown addresses, and their identities (asked again later: not counted twice)
const MAX_BLOCKED = 3;

// One request; redirects are reported, not followed. A refusal is noted the moment the reply
// starts (even if its body never arrives). Every request to the site goes through one queue in
// gentle mode, and the refusal and the time are checked right before each one is sent.
let gate = Promise.resolve();
async function send(u, { maxBytes, timeout, own, until }) {
  const t0 = Date.now();
  let status = null, len = null, type = '', location = null, answeredMs = null;
  const onHeaders = (st, h) => {
    status = st; len = Number(h['content-length']) || null; type = String(h['content-type'] || ''); location = h.location || null; answeredMs = Date.now() - t0;
    if (own && st === 429) refused = refused || st;
    else if (own && gentle && st === 403 && !blockedKeys.has(key(u))) {
      if (confirming || blocked.length >= MAX_BLOCKED || key(u) === key(base) || (homeAt && key(u) === key(homeAt))) refused = refused || st;
      else if (!suspect) suspect = u;
    }
  };
  const budget = Math.max(500, Math.min(timeout, (until ?? Infinity) - Date.now()));
  try {
    const r = await fetchOnce(u.href, { headers: { 'user-agent': UA, accept: '*/*' }, timeout: budget, maxBytes, deadline: Date.now() + budget, onHeaders });
    return { status: r.status, ms: answeredMs ?? Date.now() - t0, location: r.headers.location || null, type: r.headers['content-type'] || '', body: r.body, bytes: r.wire, len, undecoded: !!r.undecoded, // undecoded: it could not be unpacked, so it was not read
      robotsTag: String(r.headers['x-robots-tag'] || '') }; // what the page's answer tells search engines (e.g. noindex), read for the Google checks
  } catch (e) {
    // the answer arrived but its body did not finish: the status, type and redirect are kept, and it is marked cut
    if (status) { const big = /too large/.test(String(e.message)); return { status, ms: answeredMs, location, cut: !big, truncated: big, type, body: Buffer.alloc(0), bytes: null, len }; }
    const code = `${e.code || ''} ${e.message || ''}`;
    return { error: e.code === 'CERT_HAS_EXPIRED' ? 'its certificate has expired' : /CERT|SSL|TLS|altname/i.test(code) ? 'its certificate is not valid'
      : e.code === 'EPRIVATE' ? 'it points at a private address' : e.code === 'ENOTFOUND' ? 'the address does not exist' : /Timeout/i.test(code) ? 'no answer in time'
      : 'no answer', ms: Date.now() - t0 };
  }
}
// until: the absolute time after which nothing more is sent for this check (the site's own
// requests never go past STOP_AT).
function ask(url, { maxBytes = 3_000_000, timeout = 15000, until = STOP_AT } = {}) {
  const u = new URL(url);
  if (isPhp(u)) return Promise.resolve({ skipped: 'php' });
  if (isRobots(u)) return Promise.resolve({ skipped: 'robots' });
  if (!mine(u) && protectedHost(u)) return Promise.resolve({ skipped: 'protected' });
  if (!mine(u)) return Date.now() >= until ? Promise.resolve({ skipped: 'time' }) : send(u, { maxBytes, timeout, own: false, until });
  const stop = Math.min(until, STOP_AT);
  const turn = async () => {
    if (refused) return { skipped: 'refused' };
    if (Date.now() >= stop) return { skipped: 'time' };
    if (LIMIT.gap) { await sleep(LIMIT.gap); if (refused) return { skipped: 'refused' }; if (Date.now() >= stop) return { skipped: 'time' }; }
    const r = await send(u, { maxBytes, timeout, own: true, until: stop });
    // a 403 is settled before its answer is used, so a ban is never reported as a broken page or file
    if (suspect && !refused) await confirmHome(stop);
    return r;
  };
  if (!gentle) return turn();
  const run = gate.then(turn);
  gate = run.catch(() => {});
  return run;
}

// After a 403 on one address (gentle mode): one request for the home page, waiting the usual gap first.
// It opens: that address alone is blocked. Anything else (403, 429, a redirect, an error, a cut answer,
// no time left): stop. It asks where the home page really is, so a ban on www is not hidden by the bare
// domain's redirect.
async function confirmHome(stop) {
  const s = suspect; suspect = null;
  if (LIMIT.gap) await sleep(LIMIT.gap);
  if (refused) return;
  if (Date.now() >= stop) { refused = 403; return; }
  confirming = true;
  let r;
  try { r = await send(homeAt || base, { maxBytes: 300_000, timeout: 15000, own: true, until: stop }); } finally { confirming = false; }
  if (!refused && r.status >= 200 && r.status < 300 && !r.error && !r.cut) { blockedKeys.add(key(s)); blocked.push(show(s)); }
  else refused = refused || (r.status === 429 ? 429 : 403);
}

// Follows up to 5 redirects by hand, each step checked like a first request (never .php, never
// robots.txt, public only, the time limit). onSite: the site's own pages: a step off the site or to
// plain http is reported, not followed.
async function follow(url, opts = {}) {
  let u = new URL(url), viaHttp = false, waited = 0; // viaHttp: some step was plain http; waited: ms over all steps
  for (let i = 0; i < 6; i++) {
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'its address is not a web address', url: u, viaHttp };
    if (u.protocol === 'http:') viaHttp = true;
    if (opts.onSite && u.protocol !== 'https:' && i > 0) return { error: 'it sends visitors to an insecure http address', url: u, insecure: true, viaHttp };
    if (opts.onSite && !mine(u)) return { offsite: u, url: u, viaHttp };
    const r = await ask(u.href, opts);
    waited += r.ms || 0;
    if (r.status >= 300 && r.status < 400 && !r.location && !r.skipped && !r.error) return { ...r, ms: waited, error: 'it redirects without saying where to', url: u, viaHttp };
    if (r.skipped || r.error || !(r.status >= 300 && r.status < 400)) return { ...r, ms: waited, url: u, viaHttp };
    try { u = new URL(r.location, u); u.hash = ''; } catch { return { error: 'its redirect address is broken', url: u, viaHttp }; }
  }
  return { error: 'it redirects too many times', url: u, viaHttp };
}

function certificate(host) {
  return new Promise(resolve => {
    const s = tls.connect({ host, port: Number(base.port) || 443, servername: host, timeout: 15000, lookup: safeLookup }, () => {
      const c = s.getPeerCertificate();
      resolve({ valid: s.authorized, why: s.authorizationError ? String(s.authorizationError) : null, until: c?.valid_to || null, issuer: c?.issuer?.O || null });
      s.end();
    });
    s.on('timeout', () => { s.destroy(); resolve(null); });
    s.on('error', () => resolve(null));
  });
}

// HTML/XML character references in attribute values and sitemap addresses: numeric (&#38; &#x26;)
// and the named ones that turn up in addresses.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', sol: '/', colon: ':', quest: '?', equals: '=', num: '#', percnt: '%', plus: '+', comma: ',', period: '.', lowbar: '_', hyphen: '-' };
const decode = s => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, r) => {
  if (r[0] === '#') { const n = r[1] === 'x' || r[1] === 'X' ? parseInt(r.slice(2), 16) : parseInt(r.slice(1), 10); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m; }
  return NAMED[r.toLowerCase()] ?? m;
});
const attrOf = (attrs, n) => {
  const re = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  n = n.toLowerCase();
  for (let a; (a = re.exec(String(attrs)));) if (a[1].toLowerCase() === n) return a[2] ?? a[3] ?? a[4] ?? null; // the first one counts, as in browsers
  return null;
};
const toUrl = (href, pageUrl) => { try { const u = new URL(decode(href.trim()), pageUrl); u.hash = ''; return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; } };
// The page's real markup: comments removed, and the insides of script, style, template, textarea and
// noscript emptied (their opening tags, e.g. <script src>, stay), so text that only looks like a tag
// in there is not taken for a link, picture or <base>.
const markup = html => {
  let h = String(html).replace(/<!--[\s\S]*?(-->|$)/g, '').replace(/<(script|style|textarea|noscript)\b((?:"[^"]*"|'[^']*'|[^'">])*)>[\s\S]*?(<\/\1\s*>|$)/gi, '<$1$2></$1>');
  // <template> can nest: the innermost ones are removed first, until none is left (an unclosed one runs to the end)
  for (let i = 0; i < 50; i++) { const n = h.replace(/<template\b(?:"[^"]*"|'[^']*'|[^'">])*>(?:(?!<template\b)[\s\S])*?<\/template\s*>/gi, ''); if (n === h) break; h = n; }
  return h.replace(/<template\b[\s\S]*$/i, '');
};
// Where the page's relative addresses start: its first <base href> (resolved against the page), else the page.
function baseOf(html, pageUrl) {
  const m = [...markup(html).matchAll(/<base\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)].find(x => attrOf(x[1], 'href') != null); // the first <base> that has an href
  const href = m && attrOf(m[1], 'href');
  if (href) { try { const u = new URL(decode(href.trim()), pageUrl); if (/^https?:$/.test(u.protocol)) return u.href; } catch { /* ignore a broken base */ } }
  return pageUrl.href;
}
let linksCut = false; // a page had more links than are read: coverage is not complete
// The picture a script swaps in later (WordPress lazy loading: data-src / data-srcset / data-lazy-*).
const lazyReal = attrs => { const ss = attrOf(attrs, 'data-srcset') ?? attrOf(attrs, 'data-lazy-srcset'); return [attrOf(attrs, 'data-src') ?? attrOf(attrs, 'data-lazy-src'), ss ? pickFor(attrs, ss, attrOf(attrs, 'data-sizes') != null ? 'data-sizes' : 'sizes') : null]; };
let pickUnsure = false; // which picture a phone loads could not be worked out (so the one checked may be the wrong one)
const malformed = new Set(); // pages with a link or picture whose web address is malformed (e.g. "https://")
let malformedHit = false;
function linksOf(html, pageUrl) {
  html = markup(html);
  const found = [];
  const re = /<(a|img|link|script|source|video|audio|iframe|object|embed|image|use)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (found.length >= 2000) { linksCut = true; break; }
    const tag = m[1].toLowerCase(), attrs = m[2];
    if (tag === 'link' && !/\b(icon|apple-touch-icon|manifest|stylesheet|preload|modulepreload)\b/i.test(attrOf(attrs, 'rel') || '')) continue;
    // pictures: the plain src, and the srcset candidate a phone would load (it may differ, and be the broken one)
    const vs = tag === 'image' || tag === 'use' ? [attrOf(attrs, 'href') ?? attrOf(attrs, 'xlink:href')] : tag === 'a' ? [attrOf(attrs, 'href')] : tag === 'link' ? [attrOf(attrs, 'href'), pickFor(attrs, attrOf(attrs, 'imagesrcset') || '', 'imagesizes')] : tag === 'object' ? [attrOf(attrs, 'data')] : tag === 'video' || tag === 'audio' ? [attrOf(attrs, 'src'), attrOf(attrs, 'poster')]
      : [attrOf(attrs, 'src'), tag === 'img' || tag === 'source' ? pickFor(attrs) : null, ...lazyReal(attrs)];
    for (const v of vs) {
      if (!v || /^\s*(#|mailto:|tel:|sms:|javascript:|data:|blob:)/i.test(v)) continue;
      const u = toUrl(v, pageUrl);
      if (u) found.push({ url: u, kind: tag === 'a' ? 'link' : 'file' });
      else if (/^\s*https?:/i.test(v) || !/^\s*[a-z][\w+.-]*:/i.test(v)) malformedHit = true; // a web address that cannot be read (readLinks notes the page)
    }
  }
  return found;
}
// What a phone downloads for the page: pictures (the srcset size a phone picks), scripts,
// stylesheets and preloaded files.
// An estimate for a typical phone: 390 CSS pixels wide at 2x (so about 828 image pixels wide).
const PHONE = { width: 390, dpr: 2 };
// srcset candidates: "url 828w", "url 2x" or a bare url (commas separate candidates; a url itself may
// contain commas only when the candidate has no descriptor, as the HTML standard reads it).
function candidates(set) {
  const out = [];
  let i = 0;
  const n = set.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(set[i])) i++;
    if (i >= n) break;
    let j = i;
    while (j < n && !/\s/.test(set[j])) j++;
    let url = set.slice(i, j), desc = '';
    i = j;
    if (url.endsWith(',')) url = url.replace(/,+$/, '');
    else {
      let depth = 0, k = i;
      while (k < n && !(set[k] === ',' && depth === 0)) { if (set[k] === '(') depth++; else if (set[k] === ')') depth = Math.max(0, depth - 1); k++; }
      desc = set.slice(i, k).trim();
      i = k + 1;
    }
    if (!url) continue;
    const w = desc.match(/^(\d+)w$/i), x = desc.match(/^([\d.]+)x$/i);
    out.push({ url, w: w ? Number(w[1]) : null, x: x ? Number(x[1]) : desc ? null : 1 });
  }
  return out;
}
function pick(set, slot = PHONE.width) { // slot: the CSS pixels the picture takes on the phone
  const c = candidates(set);
  if (!c.length) return null;
  const want = slot * PHONE.dpr;
  const ws = c.filter(x => x.w);
  if (ws.length) return (ws.filter(x => x.w >= want).sort((a, b) => a.w - b.w)[0] || ws.sort((a, b) => b.w - a.w)[0]).url;
  const xs = c.filter(x => x.x);
  return (xs.filter(x => x.x >= PHONE.dpr).sort((a, b) => a.x - b.x)[0] || xs.sort((a, b) => b.x - a.x)[0] || c[0]).url;
}
// Does a <source media="..."> apply on the phone? Only min-/max-width in px are understood; anything
// else is treated as not applying (the next source, or the <img>, is used instead).
const mediaFits = media => {
  if (!media) return true;
  const WIDTH = /\(\s*(min|max)-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)/gi;
  const parts = [...media.matchAll(WIDTH)];
  const rest = media.replace(WIDTH, '').replace(/\b(and|only|screen|all)\b/gi, '').trim();
  if (rest || /,|\bnot\b|\bor\b/i.test(media)) { assetsCut = true; pickUnsure = true; return false; } // a condition Studio cannot judge: the pick may be wrong
  if (!parts.length) return true;
  return parts.every(([, k, v]) => (k.toLowerCase() === 'min' ? PHONE.width >= Number(v) : PHONE.width <= Number(v)));
};
const slotPx = z => {
  for (const part of String(z).split(',')) {
    const t = part.trim();
    if (!t) continue;
    const mm = t.match(/^(\(.*\))\s+(\S+)$/);
    if (mm && !mediaFits(mm[1])) continue; // an entry for wider screens: its size does not matter on the phone
    const m = (mm ? mm[2] : t).match(/^(\d+(?:\.\d+)?)(vw|px|r?em)$/i);
    if (!m) return null;
    const n = Number(m[1]), unit = m[2].toLowerCase();
    return unit === 'vw' ? PHONE.width * n / 100 : unit === 'px' ? n : n * 16; // rem/em: 16px
  }
  return PHONE.width; // no entry applies: the default is the full width
};
// The srcset file a phone downloads for this tag, using its sizes when the candidates are widths.
const pickFor = (attrs, set = attrOf(attrs, 'srcset') || '', sizesName = 'sizes') => {
  const z = attrOf(attrs, sizesName);
  if (z == null || !candidates(set).some(c => c.w)) return pick(set);
  const slot = slotPx(z);
  if (slot == null) { assetsCut = true; pickUnsure = true; return pick(set); } // not worked out: the pick may be wrong, so not measured for sure
  return pick(set, slot);
};
const typeFits = t => !t || /^image\/(avif|webp|jpe?g|png|gif|svg\+xml)$/i.test(t.trim());
let assetsCut = false; // the home page had more files than are read: some were never measured
function assetsOf(html, pageUrl) {
  html = markup(html);
  const found = new Map();
  const addOne = (v, kind) => { if (!v || /^\s*(data:|blob:)/i.test(v)) return; const u = toUrl(v, pageUrl); if (u && u.protocol !== 'https:') assetsCut = true; /* an http file is not measured */ if (u && u.protocol === 'https:') { const k = key(u), was = found.get(k); if (!was || /scrolled/.test(was.kind) && !/scrolled/.test(kind)) found.set(k, { url: u, kind }); } }; // a file loaded before scrolling anywhere on the page counts as such
  const lazy = attrs => ((attrOf(attrs, 'loading') || '').toLowerCase() === 'lazy' ? 'picture (loads when scrolled to)' : 'picture');
  // <picture>: the first <source> that fits the phone, else its <img> (only one of them is downloaded)
  const rest = html.replace(/<picture\b[^>]*>([\s\S]*?)<\/picture>/gi, (_, inner) => {
    const img = inner.match(/<img\b((?:"[^"]*"|'[^']*'|[^'">])*)>/i)?.[1] || '';
    let v = null;
    for (const s of inner.matchAll(/<source\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)) {
      const a = s[1];
      if (mediaFits(attrOf(a, 'media')) && typeFits(attrOf(a, 'type'))) { v = pickFor(a) || attrOf(a, 'src'); if (v) break; }
    }
    v = v || pickFor(img) || attrOf(img, 'src');
    addOne(v, lazy(img));
    const [ls, lss] = lazyReal(img); // a picture a script swaps in later, inside <picture> too
    if (lss || ls) addOne(lss || ls, 'picture (loads when scrolled to)');
    return '';
  });
  const re = /<(img|script|link|video|audio|iframe|object|embed|image|use)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  let m;
  while ((m = re.exec(rest))) {
    if (found.size >= 400) { assetsCut = true; break; }
    const tag = m[1].toLowerCase(), attrs = m[2];
    if (tag === 'script') addOne(attrOf(attrs, 'src'), 'script');
    else if (tag === 'video' || tag === 'audio') { assetsCut = true; addOne(attrOf(attrs, 'poster'), 'picture'); } // its media is not measured
    else if (tag === 'iframe' || tag === 'object' || tag === 'embed') { if (attrOf(attrs, 'src') != null || attrOf(attrs, 'srcdoc') != null || attrOf(attrs, 'data') != null) assetsCut = true; } // what an embed downloads is not measured
    else if (tag === 'link') {
      const rel = (attrOf(attrs, 'rel') || '').toLowerCase(), as = (attrOf(attrs, 'as') || '').toLowerCase();
      if (/\b(stylesheet|preload|modulepreload)\b/.test(rel) && as !== 'document')
        addOne((as === 'image' && pickFor(attrs, attrOf(attrs, 'imagesrcset') || '', 'imagesizes')) || attrOf(attrs, 'href'), /\bstylesheet\b/.test(rel) ? 'style' : as === 'font' ? 'font' : as === 'image' ? 'picture' : /\bmodulepreload\b/.test(rel) || as === 'script' ? 'script' : 'file');
    } else if (tag === 'image' || tag === 'use') { const h = attrOf(attrs, 'href') ?? attrOf(attrs, 'xlink:href'); if (h && !/^\s*#/.test(h)) addOne(h, tag === 'image' ? 'picture' : 'file'); } // "#icon": a part of this page
    else {
      addOne(pickFor(attrs) || attrOf(attrs, 'src'), lazy(attrs));
      const [ls, lss] = lazyReal(attrs);
      if (lss || ls) addOne(lss || ls, 'picture (loads when scrolled to)'); // swapped in by a script as the visitor scrolls
    }
  }
  return [...found.values()];
}

// ---- 1. the home page and the padlock -----------------------------------------------------
const pub = await publicHost(base.hostname);
if (pub !== true) out({ error: pub === null ? `${base.host} has no web address (DNS) record.` : `${base.host} points at a private address, so Studio did not open it.` });
const [home, cert0] = await Promise.all([follow(base.href, { onSite: true }), certificate(base.hostname)]);
if (home.cut && home.status === 200) home.error = 'stops loading partway (the page never finishes arriving)';
const up = !home.error && !home.skipped && !home.offsite && home.status < 400;
if (up) homeAt = home.url;
const site = up ? new URL(`https://${home.url.host}/`) : base; // where the site lives (bare domain or www)
// both padlocks when the address visitors type redirects to another host: the worse one counts
let cert = cert0;
// (also when that page then fails: an expired padlock there is often why)
if (home.url && home.url.protocol === 'https:' && !home.offsite && mine(home.url) && home.url.hostname !== base.hostname) {
  const c2 = await certificate(home.url.hostname);
  cert = !cert0 || !c2 ? null : !c2.valid ? c2 : !cert0.valid ? cert0 : (Date.parse(c2.until || '') || Infinity) < (Date.parse(cert0.until || '') || Infinity) ? c2 : cert0;
}

if (home.offsite) add('up', 'bad', `${base.host} sends visitors to another website`, `It redirects to ${home.offsite.protocol}//${home.offsite.host}, not to the site.`, 'The domain may have been parked or pointed elsewhere: check Launch checklist → Domain health, and the domain\'s settings at the registrar.');
else if (home.error || home.skipped || home.undecoded) add('up', 'bad', `${base.host} does not open`, `It ${home.error || (home.undecoded ? 'answers with a page that cannot be unpacked (broken compression)' : home.skipped === 'php' ? 'sends visitors to a .php page (not opened by Studio)' : 'was not opened')}.`, home.insecure ? 'It drops the padlock on the way: fix the redirect at the host so it stays on https://.' : 'Check the domain still points at the site (Launch checklist → Domain health), and that the last publish worked (below). If it was working before, look at the hosting dashboard for an outage.');
else if (home.status >= 400) add('up', 'bad', `${base.host} shows an error page`, `It answers with error ${home.status}.`, home.status === 404 ? 'The home page is missing: publish the site again (Push for preview, then Go live).' : home.status >= 500 ? 'The site crashed while loading: check the last publish below, and the hosting logs (Vercel → the project → Logs).' : refused ? 'The site refused Studio: its security may be blocking automated visits. Try again in an hour; if it keeps happening, check the server\'s firewall (fail2ban) for this PC\'s address.' : 'Open it in a browser to see the message.');
else add('up', home.ms > 3000 ? 'warn' : 'ok', home.ms > 3000 ? 'The site is up, but slow to answer' : 'The site is up', `https://${home.url.host}${safePath(home.url.pathname)} answered in ${(home.ms / 1000).toFixed(1)} seconds.`, home.ms > 3000 ? 'Over 3 seconds before the page even starts loading: something slow runs on the server for every visit (a slow outside request or database), or the hosting plan is too small.' : '');

if (!cert) add('secure', 'bad', 'The padlock (SSL) could not be checked', `Studio could not open a secure connection to ${base.host}.`, 'Open the site in a browser: if it warns "not secure", the certificate needs fixing at the host (Vercel → the project → Settings → Domains shows its state).');
else {
  const days = cert.until ? Math.floor((Date.parse(cert.until) - Date.now()) / 864e5) : null;
  if (!cert.valid) add('secure', 'bad', 'The padlock (SSL) is not valid', `Visitors see a "not secure" warning (${cert.why || 'invalid certificate'}).`, 'At the host: Vercel → the project → Settings → Domains shows the certificate state; re-add the domain there if it says it failed. For a WordPress host, renew it in the hosting panel (SSL / Let\'s Encrypt).');
  else if (days != null && days < 7) add('secure', 'bad', `The padlock (SSL) runs out in ${days} day${days === 1 ? '' : 's'}`, `Certificate from ${cert.issuer || 'unknown'}, valid until ${cert.until}.`, 'It should renew by itself before this; when it has not, renew it at the host now (Vercel → Settings → Domains, or the hosting panel\'s SSL section).');
  else if (days != null && days < 20) add('secure', 'warn', `The padlock (SSL) runs out in ${days} days`, `Certificate from ${cert.issuer || 'unknown'}, valid until ${cert.until}. It normally renews by itself about a month before.`, 'Check again in a few days. If the date has not moved, renew it at the host.');
  else add('secure', 'ok', 'The padlock (SSL) is valid', `Certificate from ${cert.issuer || 'unknown'}${days != null ? `, ${days} days left (it renews by itself)` : ''}.`);
}

// ---- 2. the pages, and the links and pictures on them ---------------------------------------
const EXT_UNTIL = STOP_AT + 30000; // other websites' links and files: at most 30 s more
const pages = new Map(); // key → { shown, status, ms, error, offsite, skipped }
const queue = [], queued = new Set();
let capped = false; // more pages were listed or found than Studio takes in (or a sitemap could not be read)
let gaps = false; // a page or link was left out or not read (a .php or excluded address, a non-HTML answer, ...)
const NOT_PAGE = /\.(jpe?g|png|gif|webp|avif|svg|ico|pdf|zip|mp4|webm|css|js|xml|txt|json|woff2?)$/i;
const enqueue = u => {
  const k = key(u);
  if (!mine(u) || pages.has(k) || queued.has(k) || NOT_PAGE.test(u.pathname)) return;
  if (u.protocol !== 'https:' || isPhp(u) || isRobots(u) || u.pathname.startsWith('/_next/') || u.pathname.startsWith('/wp-')) { gaps = true; return; } // a page of the site Studio does not open
  if (queued.size >= LIMIT.sitemap) { capped = true; return; }
  queued.add(k); queue.push(new URL(k));
};
let fromSitemap = false, listed = 0;
const foreign = []; // sitemap entries on another website: reported, never contacted
// <loc> entries, plain or wrapped in CDATA, with or without a namespace prefix (no external entities
// are ever read). Any <loc> that cannot be read this way marks the sitemap as not fully read.
const locsOf = body => {
  const text = String(body);
  const all = [...text.matchAll(/<(?:[\w-]+:)?loc\b[^>]*>\s*(?:<!\[CDATA\[\s*([\s\S]*?)\s*\]\]>|([^<]*?))\s*<\/(?:[\w-]+:)?loc\s*>/gi)]
    .map(x => (x[1] ?? decode(x[2] || '')).trim()).filter(Boolean);
  const tags = (text.match(/<(?:[\w-]+:)?loc\b/gi) || []).length;
  if (all.length < tags || all.length > LIMIT.sitemap) { capped = true; smSure = false; } // entries left unread: its findings are not the whole story
  return all.slice(0, LIMIT.sitemap);
};
const parse = s => { try { const u = new URL(s); u.hash = ''; return u; } catch { return null; } };
const links = new Map(); // key → { url, kind, external, on: Set(page) }
const note = (u, kind, page) => {
  const k = key(u);
  if (!links.has(k)) { if (links.size >= 3000) { capped = true; return; } links.set(k, { url: u, kind, external: !mine(u), on: new Set() }); }
  if (kind === 'file') links.get(k).kind = 'file';
  links.get(k).on.add(show(page));
};
const mixed = new Set();
const readLinks = (html, pageUrl, shown) => {
  malformedHit = false;
  for (const l of linksOf(html, baseOf(html, pageUrl))) {
    if (l.url.protocol === 'http:' && l.kind === 'file') mixed.add(`${shown}: ${l.url.protocol}//${l.url.host}${safePath(l.url.pathname)}`);
    note(l.url, l.kind, pageUrl);
    if (!fromSitemap && l.kind === 'link') enqueue(l.url);
  }
  if (malformedHit) malformed.add(shown);
};
// ---- what Google reads from each page (no extra requests: the pages the check opens anyway) ----------
// title, description, "do not list this page" (noindex: a robots/googlebot meta tag or the X-Robots-Tag
// header), the canonical address the page names as its real one; for the home page also its business
// details for Google (JSON-LD) and its phone / Google links. Python turns these into findings.
const seoPages = [];
let seoHome = null;
const text1 = s => decode(String(s ?? '')).replace(/\s+/g, ' ').trim().slice(0, 300);
const NOT_BOT = /^(max-snippet|max-image-preview|max-video-preview|unavailable_after|indexifembedded)$/i;
const noindexMeta = v => String(v || '').split(',').some(x => /^\s*(noindex|none)\s*$/i.test(x));
// X-Robots-Tag: "noindex, nofollow", or per crawler: "googlebot: noindex" / "otherbot: noindex" (only Google's count)
const noindexHeader = v => {
  let bot = null;
  for (const raw of String(v || '').split(/[,\n]/)) {
    let tok = raw.trim();
    const m = tok.match(/^([a-z0-9_-]+)\s*:\s*(.*)$/i);
    if (m && !NOT_BOT.test(m[1])) { bot = m[1].toLowerCase(); tok = m[2].trim(); }
    if (/^(noindex|none)$/i.test(tok) && (bot === null || bot === 'googlebot')) return true;
  }
  return false;
};
const seoOf = (html, pageUrl, shown, robotsTag, isHome) => {
  if (seoPages.length > LIMIT.pages) return;
  const h = String(html);
  const end = h.search(/<\/head\s*>/i);
  const head = markup(end >= 0 ? h.slice(0, end) : h.slice(0, 300000));
  const title = head.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  let description = null, noindex = noindexHeader(robotsTag) ? 'header' : null, canonical = null;
  for (const m of head.matchAll(/<meta\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)) {
    const name = String(attrOf(m[1], 'name') || attrOf(m[1], 'property') || '').toLowerCase().trim();
    const content = attrOf(m[1], 'content');
    if (name === 'description' && description === null) description = text1(content);
    else if ((name === 'robots' || name === 'googlebot') && noindexMeta(decode(content || ''))) noindex = noindex || 'tag';
  }
  for (const m of head.matchAll(/<link\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)) {
    if (canonical || !String(attrOf(m[1], 'rel') || '').toLowerCase().split(/\s+/).includes('canonical')) continue;
    const href = attrOf(m[1], 'href');
    const u = href ? toUrl(href, pageUrl) : null;
    canonical = u ? { host: u.host.toLowerCase(), path: safePath(u.pathname), query: !!u.search, shown: `${u.protocol}//${u.host}${safePath(u.pathname)}${u.search ? '?…' : ''}` } : { broken: true };
  }
  seoPages.push({ page: shown, host: pageUrl.host.toLowerCase(), path: safePath(pageUrl.pathname), title: title ? text1(title[1]) : null, description, noindex, canonical });
  if (isHome && !seoHome) {
    const ld = [];
    for (const m of h.matchAll(/<script\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (String(attrOf(m[1], 'type') || '').trim().toLowerCase() === 'application/ld+json' && ld.length < 20) ld.push(m[2].slice(0, 200000));
    }
    const hrefs = [];
    for (const m of markup(h).matchAll(/<(?:a|link|area)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)) {
      const v = decode(String(attrOf(m[1], 'href') || '')).trim();
      if (v && hrefs.length < 100 && (/^tel:/i.test(v) || /^https:\/\/([a-z0-9-]+\.)*(google\.com|goo\.gl|g\.page|g\.co)(\/|$)/i.test(v))) hrefs.push(v.slice(0, 400));
    }
    seoHome = { page: shown, ld, hrefs };
  }
};
let homeHtml = null;
let smSure = false; // the sitemap was read in full, or there is none (so its findings can be trusted)
// A real sitemap: its root element is <urlset> or <sitemapindex> (after an optional XML declaration and
// comments), not a web page that merely mentions one.
const SM_ROOT = /^﻿?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<\?xml-stylesheet[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<((?:[\w-]+:)?)(urlset|sitemapindex)(?=[\s>/])/i;
const smRoot = body => { // the root's name, only when the document also closes it at the end (complete, not cut off)
  const t = String(body), m = t.match(SM_ROOT);
  if (!m) return null;
  const close = `</${m[1]}${m[2]}`.toLowerCase(), end = t.trimEnd().toLowerCase(), at = end.lastIndexOf(close);
  return at >= 0 && /^\s*>$/.test(end.slice(at + close.length)) ? m[2].toLowerCase() : null;
};
if (up) {
  if (home.status === 200 && !home.cut && !home.truncated && !home.undecoded && /html/i.test(home.type || 'text/html')) homeHtml = String(home.body);
  if (home.truncated) capped = true;
  // Does this address show THIS site? Its home page's links to its own pages should mostly be pages the
  // project has. When almost none are, it is another website: say so and stop (nothing else is opened).
  const expect = EXPECT.filter(p => p !== '/' && !COMMON_PAGE.test(p));
  if (homeHtml && expect.length >= 2) {
    const paths = new Set();
    for (const l of linksOf(homeHtml, baseOf(homeHtml, home.url))) {
      if (l.kind !== 'link' || !mine(l.url) || NOT_PAGE.test(l.url.pathname) || l.url.pathname.startsWith('/_next/')) continue;
      let pth = l.url.pathname;
      try { pth = decodeURIComponent(pth); } catch {}
      pth = pth.toLowerCase().replace(/\/+$/, '') || '/';
      if (pth !== '/' && !COMMON_PAGE.test(pth)) paths.add(pth);
    }
    const known = [...paths].filter(pth => expect.some(e => pth === e || pth.startsWith(e + '/')));
    if (paths.size >= 3 && known.length / paths.size < 0.34) {
      for (let i = findings.length - 1; i >= 0; i--) if (findings[i].group === 'up') findings.splice(i, 1);
      add('up', 'bad', `${base.host} shows another website, not this one`,
        `Its home page links to pages this site does not have (${known.length} of ${paths.size} match, leaving out common ones like About and Contact), so it is showing a different website. Studio checked nothing else there.`,
        'If this domain should show this site: in Vercel, check which project the domain is added to (Vercel → the project → Settings → Domains), and in Launch checklist → Domain health that it points here. If it belongs to another site on purpose, ignore this address.',
        [...paths].filter(pth => !known.includes(pth)).slice(0, 8).map(pth => `not a page of this site: ${safePath(pth)}`));
      out({ url: base.href, finalUrl: show(home.url), gentle, refused, fromSitemap: false, pages: 0, listed: 0, partial: true, otherSite: true,
        unsure: { pages: true, own: true, ext: true, sitemap: true, timing: true, seo: true }, linksChecked: 0, weightMb: null, speed: null, findings });
    }
  }
  const sm = await follow(new URL('/sitemap.xml', site).href, { onSite: true, maxBytes: 3_000_000 });
  if (sm.truncated || sm.cut) capped = true;
  // sure only when there is no sitemap (404/410) or a real one was read (a 200 web page or challenge is neither)
  smSure = !sm.error && !sm.cut && !sm.truncated && !sm.offsite && !sm.skipped && ([404, 410].includes(sm.status) || (sm.status === 200 && !!smRoot(sm.body)));
  if (sm.status === 200 && !sm.cut && !sm.truncated && smRoot(sm.body)) {
    let locs = locsOf(sm.body);
    if (smRoot(sm.body) === 'sitemapindex') {
      const all = [];
      if (locs.length > 5) { capped = true; smSure = false; }
      for (const n of locs.slice(0, 5)) {
        const nu = parse(n);
        if (!nu || !mine(nu) || late()) { capped = true; smSure = false; continue; }
        const r = await follow(nu.href, { onSite: true, maxBytes: 3_000_000 });
        if (r.status === 200 && !r.cut && !r.truncated && smRoot(r.body) === 'urlset') all.push(...locsOf(r.body)); else { capped = true; smSure = false; }
        if (all.length >= LIMIT.sitemap) { capped = true; smSure = false; break; }
      }
      locs = all.slice(0, LIMIT.sitemap);
    }
    for (const l of locs) { const u = parse(l); if (!u) { smSure = false; continue; } if (mine(u)) { if (NOT_PAGE.test(u.pathname)) note(u, 'file', site); else { listed++; enqueue(u); } } else if (foreign.length < 200) foreign.push(`${u.protocol}//${u.host}${safePath(u.pathname)}`); } // checked as listed (a wrong host there is the sitemap's to show)
    fromSitemap = queue.length > 0;
  }
  if (!queue.length) enqueue(site);
  // A sitemap that leaves out the home page: it was opened already, so its links are read now too.
  const hk = key(home.url);
  if (fromSitemap && !queued.has(hk) && !queued.has(key(site))) {
    pages.set(hk, { shown: show(home.url), status: home.status, ms: home.ms, extra: true }); // not one of the sitemap's own entries
    if (homeHtml) { readLinks(homeHtml, home.url, show(home.url)); seoOf(homeHtml, home.url, show(home.url), home.robotsTag, true); } else gaps = true; // the home page could not be read
  }
}
while (queue.length && pages.size < LIMIT.pages && !refused && !late()) {
  const batch = queue.splice(0, Math.min(LIMIT.conc, LIMIT.pages - pages.size));
  await Promise.all(batch.map(async u => {
    const k = key(u);
    if (pages.has(k)) return;
    pages.set(k, { shown: show(u) });
    const r = await follow(u.href, { onSite: true });
    const cut = r.cut && r.status === 200;
    if (r.truncated && r.status === 200) capped = true; // it opened, but its links could not all be read
    pages.set(k, { shown: show(u), status: r.status, ms: r.ms, error: r.error || (cut ? 'it stopped loading partway' : r.undecoded ? 'it could not be unpacked' : undefined), skipped: r.skipped, offsite: r.offsite ? `${r.offsite.protocol}//${r.offsite.host}` : null });
    const readable = r.status === 200 && !cut && !r.undecoded && /html/i.test(r.type || 'text/html');
    if (!r.error && !r.skipped && !r.offsite && r.status < 400 && !readable) gaps = true; // it answered, but not with a page Studio can read
    if (readable) {
      const html = String(r.body);
      if (!homeHtml && r.url.pathname === '/') homeHtml = html;
      readLinks(html, r.url, show(u));
      seoOf(html, r.url, show(u), r.robotsTag, r.url.pathname === '/');
    }
  }));
}
const all = [...pages.values()].filter(p => p.shown && (p.status || p.error || p.offsite || p.skipped));
const stopped = p => p.skipped === 'refused' || p.skipped === 'time' || (refused && (p.status === 403 || p.status === 429));
const tried = all.filter(p => !stopped(p) && !p.offsite && !p.skipped);
const elsewhere = all.filter(p => p.offsite).map(p => `${p.shown} → ${p.offsite}`);
const phpPages = all.filter(p => p.skipped === 'php').map(p => p.shown);
const badPages = tried.filter(p => p.error || p.status >= 400);
const slowPages = tried.filter(p => !p.error && p.ms > 4000);
const total = fromSitemap ? listed : queued.size;
const covered = all.filter(p => !p.extra && !stopped(p)).length; // the sitemap's (or crawl's) own entries that got an answer
const partial = covered < total || capped || late();
if (badPages.length) add('links', 'bad', `${badPages.length} page${badPages.length === 1 ? '' : 's'} do${badPages.length === 1 ? 'es' : ''} not open`, fromSitemap ? 'These are listed in the site\'s sitemap (what Google reads) but show an error.' : 'Other pages link to these, but they show an error.',
  'Point the links at the right page, or remove the links to them. A page removed on purpose should also leave the sitemap.', badPages.map(p => `${p.shown}: ${p.error || `error ${p.status}`}`));
else if (tried.length && !refused) add('links', 'ok', partial ? `${tried.length} page${tried.length === 1 ? '' : 's'} checked: all open` : `All ${tried.length} page${tried.length === 1 ? '' : 's'} open`,
  partial ? `${fromSitemap ? `The sitemap lists ${capped ? 'at least ' : ''}${total}` : `Studio found ${capped ? 'at least ' : ''}${total} by following the site's links`}; it checks ${LIMIT.pages} at most each time${late() ? ', and ran out of time this time' : ''}.` : fromSitemap ? 'Every page in the sitemap loads.' : 'Every page Studio found by following the site\'s own links loads.');
if (slowPages.length) add('speed', 'warn', `${slowPages.length} page${slowPages.length === 1 ? ' is' : 's are'} slow to answer`, 'Over 4 seconds before the server starts answering.', 'Often a slow form, map or database behind the page, or a hosting plan that is too small.', slowPages.map(p => `${p.shown}: ${(p.ms / 1000).toFixed(1)} s`));

// links and pictures: the site's own first (redirects followed, each step checked; links to its own
// pages must stay on the site), then other sites'
const own = [...links.values()].filter(l => !l.external && !pages.has(key(l.url)) && !isPhp(l.url) && !isRobots(l.url));
const ext = [...links.values()].filter(l => l.external && !isPhp(l.url) && !isRobots(l.url));
if ([...links.values()].some(l => isPhp(l.url) || isRobots(l.url))) gaps = true; // links Studio never opens
// with a sitemap, pages it leaves out are only checked to open: their own links and timing are not read
if (fromSitemap && own.some(l => l.kind === 'link' && !NOT_PAGE.test(l.url.pathname))) gaps = true;
const ownList = own.slice(0, LIMIT.links), extList = ext.slice(0, LIMIT.external);
const broken = [], extBroken = [], extUnsure = [];
let ownDone = 0, extOk = 0, extDone = 0;
const check = async l => {
  const page = !l.external && l.kind === 'link';
  const r = await follow(l.url.href, { maxBytes: 300_000, timeout: l.external ? 12000 : 15000, until: l.external ? EXT_UNTIL : STOP_AT, onSite: page });
  const where = [...l.on].slice(0, 3).join(', ');
  if (page && r.offsite) { ownDone++; elsewhere.push(`${show(l.url)} → ${r.offsite.protocol}//${r.offsite.host} (linked on ${where})`); return; }
  if (r.skipped === 'php') { gaps = true; if (!l.external) { ownDone++; phpPages.push(`${show(l.url)} (leads to a .php address; linked on ${where})`); } return; }
  if (r.skipped) return;
  if (!l.external && refused && (r.status === 403 || r.status === 429)) return;
  if (l.kind === 'file' && l.url.protocol === 'https:' && r.viaHttp) mixed.add(`${where}: ${show(l.url)} (redirects to http://)`);
  const label = `${show(l.url)} (${r.error || (r.cut ? 'it stopped loading partway' : r.undecoded ? 'it could not be unpacked' : `error ${r.status}`)}; on ${where})`;
  if (!l.external) { ownDone++; if (r.error || r.cut || r.undecoded || r.status >= 400) broken.push(label); return; }
  extDone++;
  if (r.error && !/no answer/.test(r.error) || r.status === 404 || r.status === 410 || r.status >= 500) extBroken.push(label);
  else if (r.error || r.cut || r.undecoded || r.status >= 400) extUnsure.push(`${show(l.url)} (${r.error ? 'did not answer' : r.cut ? 'stopped answering partway' : `answered ${r.status}: it may refuse automated checks`}; on ${where})`);
  else extOk++;
};
for (let i = 0; i < ownList.length && !refused && !late(); i += LIMIT.conc) await Promise.all(ownList.slice(i, i + LIMIT.conc).map(check));
for (let i = 0; i < extList.length && Date.now() < EXT_UNTIL; i += 4) await Promise.all(extList.slice(i, i + 4).map(check));
const ownMore = own.length > ownDone, extMore = ext.length > extDone;
for (const pg of malformed) broken.push(`a link or picture with a malformed web address (on ${pg})`);
if (broken.length) add('links', 'bad', `${broken.length} broken link${broken.length === 1 ? '' : 's'} or picture${broken.length === 1 ? '' : 's'} on the site`, 'Visitors who click these get an error page, or see an empty space instead of a picture.',
  'Point each one at the right page or picture, or remove it. Usually a page or picture was renamed or removed.', broken);
else if ((ownDone || (!own.length && tried.length)) && !refused) add('links', 'ok', 'No broken links or pictures on the site', `${ownDone} link${ownDone === 1 ? '' : 's'} and file${ownDone === 1 ? '' : 's'} checked${ownMore ? ` of ${own.length} (the rest were not reached this time)` : ''}.`);
if (extBroken.length) add('links', 'bad', `${extBroken.length} link${extBroken.length === 1 ? '' : 's'} to other websites ${extBroken.length === 1 ? 'is' : 'are'} broken`, 'The other website has moved or removed the page.',
  'Update each link to the page\'s new address, or remove it.', extBroken);
else if (extOk) add('links', 'ok', 'Links to other websites work', `${extOk} checked${extMore ? ` of ${ext.length}` : ''}.`);
else if (!ext.length && tried.length && !refused) add('links', 'ok', 'Links to other websites work', 'The pages checked have none.');
if (extUnsure.length) add('links', 'warn', `${extUnsure.length} link${extUnsure.length === 1 ? '' : 's'} to other websites could not be checked`, 'Those sites refuse automated checks or did not answer. They are probably fine.', 'Click them yourself once to be sure.', extUnsure);
if (foreign.length) add('links', 'warn', `${foreign.length} sitemap entr${foreign.length === 1 ? 'y points' : 'ies point'} at another website`, 'The sitemap (what Google reads) lists addresses that are not on this site, often left over from an old domain. Studio did not open them.', 'The sitemap should list only the pages of this site.', foreign);
if (elsewhere.length) add('links', 'warn', `${elsewhere.length} page${elsewhere.length === 1 ? ' sends' : 's send'} visitors to another website`, 'These addresses on the site redirect away from it.', 'If that is not on purpose, the redirect needs fixing (and they should leave the sitemap if they are in it).', elsewhere);
if (phpPages.length) add('links', 'warn', `${phpPages.length} page${phpPages.length === 1 ? '' : 's'} could not be checked`, 'They lead to .php addresses, which Studio never opens (some hosts ban visitors who do).', 'Open them yourself once in a browser to be sure they work.', phpPages);
if (mixed.size) add('secure', 'warn', 'Some files load without the padlock (http://)', 'Browsers may block them, or show the page as not fully secure.', 'These addresses should start with https://.', [...mixed]);

// ---- 3. speed: what a phone downloads for the home page (an estimate), and (with a key) Google's score
let weightMb = null, score = null;
if (up && !noSpeed && homeHtml && !refused) {
  const every = assetsOf(homeHtml, baseOf(homeHtml, home.url));
  const never = every.filter(a => isPhp(a.url) || isRobots(a.url)); // never requested, but still part of what a phone loads
  const found = every.filter(a => !never.includes(a));
  const files = found.slice(0, LIMIT.assets);
  const sizes = [], missed = [...never];
  let reached = 0;
  for (; reached < files.length && !refused; reached += LIMIT.conc) {
    await Promise.all(files.slice(reached, reached + LIMIT.conc).map(async f => {
      const r = await follow(f.url.href, { maxBytes: 15_000_000, until: mine(f.url) ? STOP_AT : EXT_UNTIL });
      const b = !r.cut && (r.len || r.bytes); // a file that broke off is not measured (its advertised size is not trusted)
      if (r.status === 200 && b && !r.undecoded) sizes.push({ ...f, bytes: b }); else missed.push(f);
    }));
  }
  missed.push(...files.slice(reached), ...found.slice(LIMIT.assets)); // not reached (a stop) or past the cap
  if (assetsCut) missed.push({ kind: 'file' }); // files past the 400 read were never even listed
  const htmlBytes = home.bytes || Buffer.byteLength(homeHtml);
  const now = sizes.filter(s => !/scrolled/.test(s.kind));
  const total = htmlBytes + now.reduce((a, s) => a + s.bytes, 0);
  const pics = now.filter(s => s.kind === 'picture').reduce((a, s) => a + s.bytes, 0);
  const js = now.filter(s => s.kind === 'script').reduce((a, s) => a + s.bytes, 0);
  const big = sizes.filter(s => s.kind.startsWith('picture') && s.bytes > 300_000).sort((a, b) => b.bytes - a.bytes);
  const missedPics = missed.filter(f => f.kind === 'picture').length;
  const missedNow = missed.filter(f => !/scrolled/.test(f.kind)).length; // anything loaded before scrolling
  const mb = x => (x / 1e6).toFixed(1);
  weightMb = Number(mb(total));
  // Not every file measured: the total is a lower bound, and missing pictures keep it from being green.
  // (lazy pictures too: a big one that could not be measured this time must not turn this green)
  const lvl = total > 6e6 ? 'bad' : total > 3e6 || big.length || missedNow || missed.length ? 'warn' : 'ok';
  add('speed', lvl, `The home page makes a phone download ${missed.length ? 'at least ' : 'about '}${mb(total)} MB`,
    `${mb(pics)} MB of pictures, ${mb(js)} MB of scripts, before scrolling (an estimate for a typical phone)${missed.length ? `; ${missed.length} file${missed.length === 1 ? '' : 's'} could not be measured${missedPics ? `, ${missedPics} of them picture${missedPics === 1 ? '' : 's'}` : ''}` : ''}. Under 2 MB loads quickly on a phone; over 3 MB feels slow on mobile data.`,
    lvl === 'ok' ? '' : `${big.length ? `${big.length} picture${big.length === 1 ? ' is' : 's are'} over 300 KB (listed). Shrinking them makes the home page lighter on phones; check again after.` : missedPics ? 'Check again later; if pictures still cannot be measured, open the home page on a phone to see whether they load.' : 'Make the home page lighter on phones (smaller pictures, scripts only where needed), then check again.'}`,
    big.map(s => `${show(s.url)}: ${(s.bytes / 1e6).toFixed(2)} MB`));
}
// After every part, so a stop during the link or picture checks is reported too.
if (blocked.length) add('links', 'warn', `The server refuses ${blocked.length === 1 ? '1 file' : `${blocked.length} files`} while the rest of the site opens`,
  `It answered 403 (forbidden) for ${blocked.length === 1 ? 'this address' : 'these addresses'}, but the home page still opened straight after, so Studio carried on. This is usually a server security rule, and real visitors are refused too.`,
  'If a page uses the file (a stylesheet, script or picture), ask for the server rule to let that kind of file through; if nothing uses it, remove the link to it.', blocked);
if (refused) add('links', 'warn', 'The site asked Studio to stop', `It answered ${refused} partway through, so Studio stopped at once (its security may ban visitors who ask for many pages too quickly). ${tried.length} page${tried.length === 1 ? ' was' : 's were'} checked before that; the rest of the pages, links and pictures were not.`, 'Nothing to fix unless real visitors are blocked too. Try "Check again" in an hour.');

const unread = [...pages.values()].some(p => p.skipped || p.offsite);
out({ url: base.href, finalUrl: home.url && !home.offsite ? show(home.url) : null, finalHost: up ? home.url.host : null, gentle, refused, blocked, fromSitemap, pages: tried.length, listed: total, partial,
  // what this check could NOT vouch for, per kind of link (a page that failed was not read, so its links
  // were not either; an external site that refused or timed out was not verified)
  // (!smSure: the sitemap could not be read, so pages it lists may not have been found at all; unread:
  // a page that led to a .php address or another website was not read or timed)
  unsure: { pages: partial || !!refused || linksCut || !smSure || unread || gaps, own: partial || !!refused || linksCut || !smSure || unread || gaps || pickUnsure || ownMore || badPages.length > 0,
    ext: partial || !!refused || linksCut || !smSure || unread || gaps || pickUnsure || ownMore || badPages.length > 0 || extMore || extUnsure.length > 0, sitemap: !smSure,
    timing: partial || !!refused || linksCut || !smSure || unread || gaps || badPages.length > 0, // a page that failed was not timed
    // the pages' Google tags (SEO findings): a page that failed was not read, so its problem cannot be called fixed
    seo: partial || !!refused || linksCut || !smSure || unread || gaps || badPages.length > 0 },
  linksChecked: ownDone + extDone, weightMb, speed: score, findings, seo: { pages: seoPages, home: seoHome } });
