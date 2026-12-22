// Hourly "is the site up?" check (Site Studio, run by plugin_api.health_uptime).
//
//   node uptime.mjs <url> [<url> ...]   →  one JSON line: [{url, ok, status, ms, error?, final?}]
//
// Read-only and light: one GET per address through reference.mjs's guarded fetch (public addresses only,
// checked at connect time), at most 3 redirects and only within the same site (www or not), never a .php
// address, never a host in STUDIO_PROTECTED_HOSTS, and only the first 256 KB of a page is read.
// "ok" = the site answered with a page (2xx after redirects). A 4xx/5xx answer or no answer is not ok;
// "network" marks failures where no server answered at all (the caller uses it to tell a PC that is
// offline from a site that is down).
import { fetchOnce, isPhp } from './reference.mjs';

const UA = 'SiteStudio-UpCheck/1.0 (+owner site monitor)';
const MAX_BYTES = 256 * 1024;
const protectedHosts = new Set((process.env.STUDIO_PROTECTED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean));
const bare = h => h.toLowerCase().replace(/^www\./, '');

async function check(start) {
  const t0 = Date.now();
  let url;
  try { url = new URL(start); } catch { return { url: start, ok: false, status: null, ms: 0, error: 'not an address', network: false }; }
  if (url.protocol !== 'https:') return { url: start, ok: false, status: null, ms: 0, error: 'only https addresses are checked', network: false };
  const site = bare(url.hostname);
  for (let hop = 0; hop <= 3; hop++) {
    if (protectedHosts.has(url.hostname.toLowerCase()) || protectedHosts.has(site)) return { url: start, ok: false, status: null, ms: 0, error: 'protected server site: not contacted', network: false, skipped: true };
    if (isPhp(url)) return { url: start, ok: false, status: null, ms: Date.now() - t0, error: 'redirects to a .php address (not followed)', network: false };
    let r;
    try {
      r = await fetchOnce(url.href, { headers: { 'user-agent': UA, accept: 'text/html,*/*' }, timeout: 15000, maxBytes: MAX_BYTES, deadline: t0 + 30000 });
    } catch (e) {
      if (e && e.status) r = { status: e.status, headers: { location: e.location || '' } };   // cut off after 256 KB: the status still counts
      else return { url: start, ok: false, status: null, ms: Date.now() - t0, error: String(e?.code || e?.message || e).slice(0, 120), network: true };
    }
    const s = r.status;
    if (s >= 300 && s < 400 && r.headers?.location) {
      let next;
      try { next = new URL(r.headers.location, url); } catch { return { url: start, ok: false, status: s, ms: Date.now() - t0, error: 'bad redirect', network: false }; }
      if (next.protocol !== 'https:' || bare(next.hostname) !== site) return { url: start, ok: false, status: s, ms: Date.now() - t0, error: `redirects to another site (${next.hostname})`, network: false };
      url = next;
      continue;
    }
    const ok = s >= 200 && s < 300;
    return { url: start, ok, status: s, ms: Date.now() - t0, ...(ok ? {} : { error: `answered ${s}` }), network: false, ...(url.href !== start ? { final: url.href } : {}) };
  }
  return { url: start, ok: false, status: null, ms: Date.now() - t0, error: 'too many redirects', network: false };
}

const urls = process.argv.slice(2);
const out = [];
for (const u of urls) out.push(await check(u));   // one at a time: gentle
process.stdout.write(JSON.stringify(out) + '\n');
