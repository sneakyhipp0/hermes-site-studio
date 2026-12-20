// Read-only health check of a website's domain, for the launch checklist.
//   node domaincheck.mjs <domain>
// Looks up (never changes): who it is registered with (RDAP), its name servers, where the bare
// domain and www point (Vercel or elsewhere), whether https works on both with a valid
// certificate and where each ends up (catching redirect loops like www <-> bare), and its email
// records (MX, SPF, DMARC). Prints JSON: { domain, registrar, nameservers, dnsHost, web, email,
// findings: [{ level: ok|warn|bad, title, detail, fix }] }. Only GETs the home page ("/").
import { Resolver } from 'node:dns/promises';
// Public DNS servers: what visitors and Google see (and this PC's own DNS may not answer these lookups).
const dns = new Resolver({ timeout: 5000, tries: 2 });
dns.setServers(['1.1.1.1', '8.8.8.8', '9.9.9.9']);
import { fetchOnce, isPhp, publicHost, safeLookup } from './reference.mjs';
import tls from 'node:tls';

const VERCEL_IPS = new Set(['76.76.21.21', '76.76.21.22', '76.76.21.9', '76.76.21.61', '76.76.21.93', '76.76.21.98', '76.76.21.123', '76.76.21.142', '76.76.21.164', '76.76.21.241']);
const isVercelIp = ip => VERCEL_IPS.has(ip) || /^76\.76\.21\./.test(ip) || /^216\.198\.79\./.test(ip) || /^64\.29\.17\./.test(ip);
const isVercelName = n => /(^|\.)vercel-dns(-\d+)?\.com\.?$/i.test(n) || /\.vercel-dns-\d+\.com\.?$/i.test(n) || /(^|\.)vercel\.app\.?$/i.test(n);

const domain = String(process.argv[2] || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
// A domain name only: never an IP address (that would connect straight to it, this PC's network included).
if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*[a-z0-9]$/.test(domain) || /^[\d.]+$/.test(domain)) { console.log(JSON.stringify({ error: 'Type a domain name, like example.com (not an IP address).' })); process.exit(1); }

const settle = p => p.then(v => v, () => null);
const findings = [];
const add = (level, title, detail = '', fix = '') => findings.push({ level, title, detail, fix });

async function registrar() {
  try {
    // The registry for this ending (.com, .co.uk...) from IANA's official list, then the domain there.
    const boot = await (await fetch('https://data.iana.org/rdap/dns.json', { signal: AbortSignal.timeout(15000) })).json();
    const labels = domain.split('.');
    let base = null;
    for (let i = 1; i < labels.length && !base; i++) {
      const tld = labels.slice(i).join('.');
      base = (boot.services || []).find(([tlds]) => tlds.includes(tld))?.[1]?.[0] || null;
    }
    if (!base) return null;
    const r = await fetch(`${base.replace(/\/?$/, '/')}domain/${domain}`, { signal: AbortSignal.timeout(15000), headers: { accept: 'application/rdap+json' } });
    if (!r.ok) return null;
    const j = await r.json();
    const ent = (j.entities || []).find(e => (e.roles || []).includes('registrar'));
    const vcard = ent?.vcardArray?.[1] || [];
    const fn = vcard.find(x => x[0] === 'fn')?.[3];
    const exp = (j.events || []).find(e => e.eventAction === 'expiration')?.eventDate;
    return { name: fn || null, expires: exp || null };
  } catch { return null; }
}

// An address as it may be shown or saved: scheme, host and path only (no user, query or fragment,
// where a signed token could sit).
const plainUrl = u => `${u.protocol}//${u.host}${u.pathname}`;

/**
 * Follows the redirects from https://<host>/ by hand (up to 8), noting each step and any loop.
 * Only public addresses are ever contacted (Studio's own checked lookup, so a name cannot point
 * at this PC or its network), never a .php address, and only https: a step to http is reported,
 * not followed.
 */
async function webChain(host) {
  const steps = [], seen = new Set();
  let url = new URL(`https://${host}/`);
  for (let i = 0; i < 8; i++) {
    const key = plainUrl(url);
    const full = url.href.split('#')[0]; // loops are judged on the whole address (only the plain form is shown or saved)
    if (seen.has(full)) return { steps, loop: true };
    seen.add(full);
    if (url.protocol !== 'https:') { steps.push({ url: key, error: 'it sends visitors to an insecure http address' }); return { steps, loop: false }; }
    if (isPhp(url)) { steps.push({ url: key, error: 'it sends visitors to a .php page (not opened by Studio)' }); return { steps, loop: false }; }
    const pub = await publicHost(url.hostname);
    if (pub !== true) { steps.push({ url: key, error: pub === null ? 'it has no web address (DNS) record' : 'it points at a private address, so Studio did not open it' }); return { steps, loop: false }; }
    let res;
    try {
      const r = await fetchOnce(url.href, { headers: { 'user-agent': 'SiteStudioDomainCheck/1.0' }, timeout: 15000, maxBytes: 300_000, deadline: Date.now() + 20000 });
      res = { status: r.status, location: r.headers.location || null };
    } catch (e) {
      const code = `${e.code || ''} ${e.message || ''}`;
      res = { error: e.code === 'CERT_HAS_EXPIRED' ? 'its certificate has expired' : /CERT|SSL|TLS|altname/i.test(code) ? `its certificate is not valid for ${url.host}`
        : /too large/.test(code) ? 'the page is very large' : e.code === 'EPRIVATE' ? 'it points at a private address' : `it did not answer (${(e.code || e.message || 'error').toString().slice(0, 60)})` };
    }
    steps.push({ url: key, status: res.status, error: res.error });
    if (!res.error && res.status >= 300 && res.status < 400 && !res.location) { steps.at(-1).error = 'it redirects without saying where to'; return { steps, loop: false }; }
    if (res.error || !(res.status >= 300 && res.status < 400)) return { steps, loop: false };
    try { url = new URL(res.location, url); } catch { steps.push({ url: key, error: 'its redirect address is broken' }); return { steps, loop: false }; }
  }
  return { steps, loop: true };
}

function certificate(host) {
  return new Promise(resolve => {
    // The same checked lookup: only a public address is connected to.
    const s = tls.connect({ host, port: 443, servername: host, timeout: 15000, lookup: safeLookup }, () => {
      const c = s.getPeerCertificate();
      resolve({ valid: s.authorized, why: s.authorizationError ? String(s.authorizationError) : null, until: c?.valid_to || null, issuer: c?.issuer?.O || null });
      s.end();
    });
    s.on('timeout', () => { s.destroy(); resolve(null); });
    s.on('error', () => resolve(null));
  });
}

const [reg, ns, a, aaaa, cname, wwwA, wwwCname, mx, txt, dmarc, certBare, certWww] = await Promise.all([
  registrar(), settle(dns.resolveNs(domain)), settle(dns.resolve4(domain)), settle(dns.resolve6(domain)), settle(dns.resolveCname(domain)),
  settle(dns.resolve4(`www.${domain}`)), settle(dns.resolveCname(`www.${domain}`)), settle(dns.resolveMx(domain)),
  settle(dns.resolveTxt(domain)), settle(dns.resolveTxt(`_dmarc.${domain}`)), certificate(domain), certificate(`www.${domain}`),
]);

if (!ns && !a && !cname && !mx) {
  add('bad', 'The domain does not answer', `No DNS records were found for ${domain}.`, 'Check the spelling. If it is right, the domain may have expired or never been set up: log in to the registrar and check it is active.');
  console.log(JSON.stringify({ domain, registrar: reg, findings }));
  process.exit(0);
}

const dnsHost = (ns || []).some(isVercelName) ? 'Vercel' : (ns || []).some(n => /cloudflare\.com\.?$/i.test(n)) ? 'Cloudflare'
  : (ns || []).some(n => /domaincontrol\.com\.?$/i.test(n)) ? 'GoDaddy' : (ns || []).some(n => /registrar-servers\.com\.?$/i.test(n)) ? 'Namecheap'
  : (ns || []).some(n => /googledomains\.com|squarespacedns\.com/i.test(n)) ? 'Squarespace (Google Domains)' : (ns || []).length ? 'another provider' : 'unknown';
const where = { GoDaddy: 'GoDaddy → My Products → the domain → DNS', Namecheap: 'Namecheap → Domain List → Manage → Advanced DNS', Cloudflare: 'Cloudflare → the domain → DNS → Records', Vercel: 'Vercel → the project → Settings → Domains', 'Squarespace (Google Domains)': 'Squarespace → Domains → the domain → DNS' }[dnsHost] || "the DNS settings at the company that runs the domain's name servers";

// Where the website points
const bareVercel = (a || []).some(isVercelIp) || (cname || []).some(isVercelName);
const wwwVercel = (wwwA || []).some(isVercelIp) || (wwwCname || []).some(isVercelName);
if (bareVercel && wwwVercel) add('ok', 'Both addresses point at Vercel', `${domain} and www.${domain} reach Vercel, where the new site is hosted.`);
else {
  if (!bareVercel) add('warn', `${domain} does not point at Vercel yet`, a?.length ? `It points at ${a.join(', ')}.` : 'It has no web address record.',
    dnsHost === 'Vercel' ? 'Add the domain to the project in Vercel (Settings → Domains).' : `In ${where}: set the A record for @ (the bare domain) to 76.76.21.21, and delete any other A records for @. Do this only when the new site is ready to replace the old one.`);
  if (!wwwVercel) add('warn', `www.${domain} does not point at Vercel yet`, wwwCname?.length ? `It points at ${wwwCname.join(', ')}.` : wwwA?.length ? `It points at ${wwwA.join(', ')}.` : 'It has no record.',
    dnsHost === 'Vercel' ? 'Add www to the project in Vercel (Settings → Domains).' : `In ${where}: set a CNAME record for www to cname.vercel-dns.com. Do this only when the new site is ready to replace the old one.`);
}
if (aaaa?.length && bareVercel) add('warn', 'An old IPv6 (AAAA) record is still there', `${domain} also has ${aaaa.join(', ')}; some visitors may reach the old host.`, `In ${where}: delete the AAAA records for @.`);

// https on both, and where each ends up
const [bareWeb, wwwWeb] = await Promise.all([webChain(domain), webChain(`www.${domain}`)]);
// Where a chain ends: its last step's host, only when that step is a working page (no error, under 400).
const endOf = c => { const last = c.steps.at(-1); return last && !last.error && last.status < 400 ? new URL(last.url).host : null; };
for (const [host, web, cert] of [[domain, bareWeb, certBare], [`www.${domain}`, wwwWeb, certWww]]) {
  const broken = web.steps.find(s => s.error);
  const last = web.steps.at(-1);
  if (web.loop) add('bad', `${host} redirects in a loop`, web.steps.map(s => `${new URL(s.url).host}${s.status ? ` (${s.status})` : ''}`).join(' → '),
    `Visitors get "too many redirects". Usually the registrar forwards one address to the other while Vercel redirects back. In ${where}: remove any domain forwarding for ${host}, then in Vercel (Settings → Domains) make one address the main one and redirect the other to it.`);
  else if (broken) add('bad', `https://${host} does not work`, `${broken === web.steps[0] ? 'It' : `It redirects to ${broken.url}, which`} ${broken.error.replace(/^it /, '')}.`,
    cert && !cert.valid ? 'The certificate is not right yet: once the domain points at Vercel, Vercel issues one by itself within minutes.' : `Check the records in ${where}.`);
  else if (last && last.status >= 400) add('bad', `https://${host} shows an error page`, `${last.url} answers with error ${last.status}.`,
    'If the domain points at Vercel, check it is added to the project (Vercel → Settings → Domains) and the latest deployment succeeded.');
  if (!web.loop && cert) add(cert.valid ? 'ok' : 'bad', cert.valid ? `${host} has a valid padlock (SSL)` : `${host}'s padlock (SSL) is not valid`, cert.valid ? `Certificate from ${cert.issuer || 'a trusted issuer'}, valid until ${cert.until}.` : `${cert.why}.`, cert.valid ? '' : 'Once the domain points at Vercel, Vercel issues a certificate by itself within minutes.');
}
const ends = [endOf(bareWeb), endOf(wwwWeb)].filter(Boolean);
if (ends.length === 2 && ends[0] === ends[1]) add('ok', `Both addresses end up at ${ends[0]}`, 'Visitors and Google see one address for the site.');
else if (ends.length === 2) add('warn', 'The two addresses show different places', `${domain} ends at ${ends[0]}, www.${domain} at ${ends[1]}.`, 'In Vercel (Settings → Domains), redirect one to the other so the site has one address.');

// Email records (the business's own email; the website does not need them)
const spf = (txt || []).map(r => r.join('')).filter(t => /^v=spf1/i.test(t));
const dmarcRec = (dmarc || []).map(r => r.join('')).find(t => /^v=DMARC1/i.test(t));
const mailHost = (mx || []).some(m => /google\.com|googlemail\.com/i.test(m.exchange)) ? 'Google Workspace' : (mx || []).some(m => /outlook\.com|protection\.outlook/i.test(m.exchange)) ? 'Microsoft 365'
  : (mx || []).some(m => /secureserver\.net/i.test(m.exchange)) ? 'GoDaddy email' : (mx || []).length ? 'another email provider' : null;
if (!mailHost) add('warn', 'No email is set up on this domain', 'There are no MX records, so addresses @' + domain + ' cannot receive mail.', 'Only needed if the business wants email at this domain (e.g. Google Workspace).');
else add('ok', `Email is handled by ${mailHost}`, (mx || []).map(m => m.exchange).join(', '), 'When changing the website records, leave the MX records alone.');
if (mailHost && !spf.length) add('warn', 'No SPF record', 'Mail from this domain is more likely to land in spam.', `In ${where}: add the TXT record ${mailHost} gives for SPF (Google: "v=spf1 include:_spf.google.com ~all").`);
if (spf.length > 1) add('bad', 'More than one SPF record', 'Receiving servers then reject the SPF check.', `In ${where}: merge them into one TXT record starting v=spf1.`);
if (mailHost && !dmarcRec) add('warn', 'No DMARC record', 'Recommended so others cannot easily send mail pretending to be this domain.', `In ${where}: add a TXT record named _dmarc with "v=DMARC1; p=none; rua=mailto:<the business's email>" to start.`);
if (reg?.expires && Date.parse(reg.expires) - Date.now() < 30 * 864e5) add('bad', 'The domain expires within 30 days', `Expiry: ${reg.expires.slice(0, 10)}.`, 'Renew it at the registrar (turn on auto-renew).');

console.log(JSON.stringify({ domain, registrar: reg, nameservers: ns || [], dnsHost, web: { bare: bareWeb, www: wwwWeb }, email: { mailHost, spf, dmarc: dmarcRec || null }, findings }));
