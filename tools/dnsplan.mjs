// Moving a domain's DNS to Vercel safely: read what it has today, and work out what Vercel must
// hold before the name servers are switched (so email and everything else keeps working).
//   node dnsplan.mjs parse <zonefile> <domain>         records from a zone file (GoDaddy: DNS → Export zone file)
//   node dnsplan.mjs discover <domain>                 the common records, found with public DNS lookups
//   node dnsplan.mjs plan <domain> <records.json> <vercel.json>   what to copy, what Vercel already has, what is left (and why)
//   node dnsplan.mjs compare <domain> <records.json>   every record set: each Vercel name server and today's live DNS, side by side
//   node dnsplan.mjs dnssec <domain>                   whether DNSSEC is on at the registrar (a DS record at the parent)
// Prints one JSON line. Read-only: it never changes anything anywhere.
import { Resolver } from 'node:dns/promises';
import fs from 'node:fs';

export const pub = new Resolver({ timeout: 5000, tries: 2 });
pub.setServers(['1.1.1.1', '8.8.8.8']);
const settle = p => p.then(v => v, () => null);
const lc = s => String(s ?? '').toLowerCase();
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*[a-z0-9]$/;
const TYPES = new Set(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'CAA', 'NS', 'SOA']);

// ---- reading a zone file (BIND format) ------------------------------------------------------
// A small lexer: quoted strings (with \" \\ and \DDD escapes), parentheses and ; comments only
// count outside quotes, and a record may continue over lines inside ( ).
function lex(text) {
  const records = [];   // [{ tokens: [{ v, q }], indented }]
  let cur = null, depth = 0;
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    let i = 0;
    if (depth === 0) { cur = { tokens: [], indented: /^[ \t]/.test(line) }; records.push(cur); }
    while (i < line.length) {
      const ch = line[i];
      if (ch === ';') break;
      if (ch === ' ' || ch === '\t') { i++; continue; }
      if (ch === '(') { depth++; i++; continue; }
      if (ch === ')') {
        if (depth === 0) throw new Error(`The zone file has a ")" with no "(" before it (line ${lines.indexOf(line) + 1}). Export it again.`);
        depth--; i++; continue;
      }
      if (ch === '"') {
        let v = ''; i++;
        while (i < line.length && line[i] !== '"') {
          if (line[i] === '\\' && i + 1 < line.length) {
            const d = line.slice(i + 1, i + 4);
            if (/^\d{3}$/.test(d)) { v += String.fromCharCode(Number(d)); i += 4; } else { v += line[i + 1]; i += 2; }
          } else v += line[i++];
        }
        if (i >= line.length) throw new Error(`The zone file has a quote that is never closed (line ${lines.indexOf(line) + 1}). Export it again.`);
        i++; // closing quote
        cur.tokens.push({ v, q: true });
        continue;
      }
      let v = '';
      while (i < line.length && !' \t;()"'.includes(line[i])) {
        if (line[i] === '\\' && i + 1 < line.length) {
          const d = line.slice(i + 1, i + 4);
          if (/^\d{3}$/.test(d)) { v += String.fromCharCode(Number(d)); i += 4; } else { v += line[i + 1]; i += 2; }
        } else v += line[i++];
      }
      cur.tokens.push({ v, q: false });
    }
  }
  if (depth) throw new Error('The zone file has a "(" that is never closed, so the records after it cannot be read. Export it again.');
  return records.filter(r => r.tokens.length);
}

/** Records of `domain` from a zone file: names relative to the domain (@ for the domain itself). */
export function parseZone(text, domain) {
  const dom = lc(domain).replace(/\.$/, '');
  let origin = `${dom}.`, ttl = 3600, last = null;
  const out = [], skipped = [];
  const absName = n => (n === '@' ? origin : n.endsWith('.') ? lc(n) : `${lc(n)}.${origin}`);
  const relName = abs => (abs === `${dom}.` ? '@' : abs.endsWith(`.${dom}.`) ? abs.slice(0, -(dom.length + 2)) : null);
  const target = v => (v === '.' ? '.' : absName(v).replace(/\.$/, ''));
  for (const { tokens, indented } of lex(text)) {
    const t0 = tokens[0].v;
    if (!tokens[0].q && /^\$ORIGIN$/i.test(t0)) { origin = tokens[1] ? absName(tokens[1].v) : origin; continue; }
    if (!tokens[0].q && /^\$TTL$/i.test(t0)) { ttl = Number(tokens[1]?.v) || ttl; continue; }
    if (!tokens[0].q && /^\$/.test(t0)) { skipped.push(`${t0} (not supported)`); continue; }
    let i = 0, owner;
    if (indented) owner = last; else { owner = absName(tokens[i++].v); last = owner; }
    if (!owner) continue;
    let rttl = ttl;
    for (let k = 0; k < 2 && i < tokens.length; k++) {
      if (/^\d+$/.test(tokens[i].v)) rttl = Number(tokens[i++].v);
      else if (/^(IN|CH|HS)$/i.test(tokens[i].v)) i++;
    }
    const type = (tokens[i++]?.v || '').toUpperCase();
    const rest = tokens.slice(i);
    const name = relName(owner);
    if (!TYPES.has(type)) { skipped.push(`${name ?? owner} ${type || '?'} (a record type Studio does not copy: copy it by hand)`); continue; }
    if (name == null) { skipped.push(`${owner} ${type} (not part of ${dom})`); continue; }
    const rec = { name, type, ttl: rttl };
    if (type === 'MX') Object.assign(rec, { priority: Number(rest[0]?.v), value: target(rest[1]?.v || '') });
    else if (type === 'SRV') Object.assign(rec, { priority: Number(rest[0]?.v), weight: Number(rest[1]?.v), port: Number(rest[2]?.v), value: target(rest[3]?.v || '') });
    else if (type === 'TXT') rec.value = rest.map(t => t.v).join('');   // exact bytes: TXT is case-sensitive
    else if (type === 'CAA') rec.value = `${rest[0]?.v} ${lc(rest[1]?.v)} "${rest.slice(2).map(t => t.v).join('')}"`;
    else if (type === 'CNAME' || type === 'NS') rec.value = target(rest[0]?.v || '');
    else rec.value = rest.map(t => t.v).join(' ');
    out.push(rec);
  }
  if (!out.length && skipped.some(s => s.includes(`not part of ${dom}`))) throw new Error(`That zone file is for another domain, not ${dom}.`);
  return { records: out, skipped };
}

// ---- finding the common records with public DNS (when there is no zone file) --------------
const COMMON = ['', 'www', '_dmarc', 'mail', 'webmail', 'email', 'autodiscover', 'lyncdiscover', 'sip', 'enterpriseregistration', 'enterpriseenrollment',
  'ftp', 'shop', 'store', 'blog', 'm', 'calendar', 'docs', 'drive', 'sites', 'start', 'portal', 'app', 'api', 'booking', 'em', 'send', 'bounce', 'click', 'links',
  'google._domainkey', 'selector1._domainkey', 'selector2._domainkey', 'k1._domainkey', 'k2._domainkey', 's1._domainkey', 's2._domainkey',
  'default._domainkey', 'mail._domainkey', 'resend._domainkey', 'dkim._domainkey', 'mandrill._domainkey', 'mxvault._domainkey', 'protonmail._domainkey'];
const SRV = ['_sip._tls', '_sipfederationtls._tcp', '_autodiscover._tcp', '_caldavs._tcp', '_carddavs._tcp', '_imaps._tcp', '_submission._tcp'];
const caaText = c => { const tag = Object.keys(c).find(k => k !== 'critical'); return `${c.critical || 0} ${lc(tag)} "${c[tag]}"`; };

export async function discover(domain) {
  const records = [], unresolved = [];
  const host = n => (n ? `${n}.${domain}` : domain);
  const add = (name, type, value, extra = {}) => records.push({ name: name || '@', type, ttl: 3600, value, ...extra });
  // [] when the name/type truly has nothing; a failed lookup is retried once, then listed as
  // unresolved (it blocks "ready to switch": a record might be missing from the plan).
  const look = async (fn, h, what) => {
    for (let t = 0; t < 2; t++) {
      try { return await pub[fn](h); } catch (e) { if (e.code === 'ENODATA' || e.code === 'ENOTFOUND') return []; }
    }
    unresolved.push(what);
    return [];
  };
  await Promise.all(COMMON.map(async n => {
    const h = host(n), nm = n || '@';
    const cname = await look('resolveCname', h, `${nm} CNAME`);
    if (cname.length) { add(n, 'CNAME', lc(cname[0])); return; } // a name with a CNAME has nothing else
    const [a, aaaa, txt] = await Promise.all([look('resolve4', h, `${nm} A`), look('resolve6', h, `${nm} AAAA`), look('resolveTxt', h, `${nm} TXT`)]);
    for (const v of a) add(n, 'A', v);
    for (const v of aaaa) add(n, 'AAAA', v);
    for (const v of txt) add(n, 'TXT', v.join(''));
    if (!n) {
      for (const m of await look('resolveMx', h, '@ MX')) add(n, 'MX', lc(m.exchange) || '.', { priority: m.priority });
      for (const c of await look('resolveCaa', h, '@ CAA')) add(n, 'CAA', caaText(c));
    }
  }));
  await Promise.all(SRV.map(async n => {
    for (const s of await look('resolveSrv', host(n), `${n} SRV`)) add(n, 'SRV', lc(s.name) || '.', { priority: s.priority, weight: s.weight, port: s.port });
  }));
  const order = r => `${r.name === '@' ? '' : r.name}|${r.type}|${r.value}`;
  return { records: records.sort((x, y) => order(x).localeCompare(order(y))), skipped: [], unresolved: unresolved.sort(),
    note: 'Found with public lookups of the usual names. Records on other names cannot be seen this way: export the zone file from the current DNS provider to be sure nothing is missed.' };
}

// ---- the plan ---------------------------------------------------------------------------------
/** One record's identity, by type: every field that matters (TXT exactly as it is). */
/** IPv6 in its one short form (2001:0db8::0001 and 2001:db8::1 are the same address). */
export const ip6 = v => { try { return new URL(`http://[${String(v).trim()}]/`).hostname.slice(1, -1); } catch { return lc(String(v)); } };
const plain = (type, v) => (type === 'AAAA' ? ip6(v) : lc(String(v)).replace(/\.$/, ''));
export const recKey = r => {
  // TXT and CAA values keep their case (a CAA's flags and tag are normalised when it is read)
  const v = r.type === 'TXT' || r.type === 'CAA' ? String(r.value) : plain(r.type, r.value);
  const extra = r.type === 'MX' ? `|${r.priority}` : r.type === 'SRV' ? `|${r.priority}|${r.weight}|${r.port}` : '';
  return `${r.name || '@'}|${r.type}|${v}${extra}`;
};

/**
 * records: today's records; vercel: what Vercel DNS already holds for the domain.
 * action: copy (Vercel needs it), have (Vercel already has it), replace (Vercel provides its own:
 * the website, name servers, certificate rules) or manual (Studio cannot copy it: blocks the switch
 * until the owner has dealt with it).
 */
/**
 * Whether an SPF rule's "a" or "exists" mechanism may depend on a website address that moves to
 * Vercel: bare "a", any CIDR form (a/24, a//64, a/24//64), a:<name> or exists:<name> naming one,
 * or any macro (%{d}…), which Studio does not try to expand: when unsure, it says yes.
 */
export function spfUsesWeb(spf, self, webNames) {
  for (const term of String(spf).split(/\s+/).slice(1)) {
    const m = /^[+\-~?]?(a|exists)(?=$|[:/])(?::([^/]*))?/i.exec(term);
    if (!m) continue;
    const name = m[2] ?? (m[1].toLowerCase() === 'a' ? self : '');
    if (name.includes('%')) return true;
    if (webNames.has(lc(name).replace(/\.$/, ''))) return true;
  }
  return false;
}

export function plan(domain, records, vercel, skipped = []) {
  const have = new Set((vercel || []).map(recKey));
  const items = [];
  const dom = lc(domain).replace(/\.$/, '');
  // The website's addresses (@ and www) go to Vercel with the switch. A mail or other record that
  // points at those names would follow them there, so it cannot simply be copied.
  const webNames = new Set((records || []).filter(r => ['@', 'www', ''].includes(r.name || '@') && ['A', 'AAAA', 'CNAME'].includes(r.type))
    .map(r => (!r.name || r.name === '@' ? dom : `www.${dom}`)));
  for (const r0 of records || []) {
    const r = { ...r0, name: r0.name || '@' };
    let action = 'copy', why = '', verify = true;
    const web = (r.name === '@' || r.name === 'www');
    const target = lc(String(r.value || '')).replace(/\.$/, '');
    if (r.type === 'SOA' || (r.type === 'NS' && r.name === '@')) { action = 'replace'; why = 'The name servers become Vercel\'s with the switch.'; }
    else if (r.type === 'NS') { action = 'manual'; why = 'This part of the domain is run by other name servers: set this up in Vercel by hand (vercel dns add) before switching.'; }
    else if (r.type === 'CNAME' && r.name === '@') { action = 'manual'; why = 'A CNAME on the domain itself cannot be copied: decide with the owner.'; }
    else if (web && ['A', 'AAAA', 'CNAME'].includes(r.type)) { action = 'replace'; why = 'The website: Vercel points this at the new site itself.'; }
    else if (['MX', 'SRV', 'CNAME'].includes(r.type) && webNames.has(target)) {
      action = 'manual'; verify = false;
      why = `Points at ${target}, which becomes the new website on Vercel: ${r.type === 'MX' ? 'mail' : 'this'} would go there after the switch. Ask the mail or service provider for its own server name and change this record to that first.`;
    }
    else if (r.type === 'TXT' && /^v=spf1\b/i.test(r.value) && spfUsesWeb(r.value, r.name === '@' ? dom : `${r.name}.${dom}`, webNames)) {
      action = 'manual'; verify = false;
      why = 'This email-sender (SPF) rule trusts the website\'s address ("a"), which changes to Vercel with the switch: mail sent from today\'s server could start failing. Replace "a" with the sending server\'s own address (ip4:… or the provider\'s include:…) at today\'s DNS first, then make the plan again.';
    }
    else if (r.type === 'CAA' && r.name === '@') { action = 'replace'; why = 'Vercel sets the certificate (CAA) records itself.'; }
    else if (/^_domainconnect$/.test(r.name)) { action = 'replace'; why = 'GoDaddy\'s own record (Domain Connect); not needed off GoDaddy.'; }
    else if (r.type === 'TXT' && r.value.length > 2000) { action = 'manual'; why = 'Too long to copy safely: copy it by hand.'; }
    else if (r.type === 'SRV' && (r.value === '.' || !r.value)) { action = 'manual'; why = 'A "service not offered here" (SRV to .) record: add it by hand if still wanted.'; }
    else if (r.type === 'MX' && (r.value === '.' || !r.value)) { action = 'manual'; why = 'A "no mail" (null MX) record: add it by hand if still wanted.'; }
    else if (have.has(recKey(r))) { action = 'have'; why = 'Vercel already has this.'; }
    const email = r.type === 'MX' || /_domainkey|_dmarc/.test(r.name) || (r.type === 'TXT' && /^v=spf1/i.test(r.value)) || /^(autodiscover|_autodiscover)/.test(r.name);
    items.push({ ...r, action, why, email, ...(action === 'manual' ? { verify } : {}) });
  }
  // No mail (MX) record: mail for the domain goes to its own address, which becomes Vercel's.
  const apex = (records || []).filter(r => (r.name || '@') === '@');
  if (apex.some(r => ['A', 'AAAA', 'CNAME'].includes(r.type)) && !apex.some(r => r.type === 'MX')) {
    items.push({ name: '@', type: 'MX', value: '', implicit: true, action: 'manual', verify: true, email: true,
      why: `${dom} has no mail (MX) record, so any mail to it goes to the website's address, which becomes Vercel's with the switch. In Vercel, add the MX record of the mail service that should receive it; if no mail is received at this domain, add a "no mail" MX record (priority 0, value .) instead.` });
  }
  return { domain, items, skipped, copy: items.filter(i => i.action === 'copy').length,
    manual: items.filter(i => i.action === 'manual').length + skipped.length,
    email: items.filter(i => i.email && ['copy', 'have'].includes(i.action)).length,
    nameservers: ['ns1.vercel-dns.com', 'ns2.vercel-dns.com'] };
}

// ---- after setting up: each Vercel name server and today's live DNS, record set by record set ----
const norm = (type, x) => {
  if (type === 'MX') return `${x.priority} ${lc(x.exchange) || '.'}`;
  if (type === 'SRV') return `${x.priority} ${x.weight} ${x.port} ${lc(x.name) || '.'}`;
  if (type === 'TXT') return x.join('');
  if (type === 'CAA') return caaText(x);
  if (type === 'AAAA') return ip6(x);
  return lc(String(x)).replace(/\.$/, '');
};
const want = r => (r.type === 'MX' ? `${r.priority} ${lc(r.value) || '.'}` : r.type === 'SRV' ? `${r.priority} ${r.weight} ${r.port} ${lc(r.value) || '.'}`
  : r.type === 'TXT' || r.type === 'CAA' ? r.value : plain(r.type, r.value));
export async function ask(res, domain, name, type) {
  const h = name === '@' ? domain : `${name}.${domain}`;
  const f = { MX: 'resolveMx', TXT: 'resolveTxt', CNAME: 'resolveCname', SRV: 'resolveSrv', A: 'resolve4', AAAA: 'resolve6', CAA: 'resolveCaa' }[type];
  if (!f) return null;
  try { return (await res[f](h)).map(x => norm(type, x)).sort(); }
  catch (e) { return e.code === 'ENODATA' || e.code === 'ENOTFOUND' ? [] : null; } // null: no answer at all
}

/** A resolver for each of Vercel's two name servers (asked directly), as [name, resolver]. */
/** A resolver for each of these name servers (those whose address could be found). */
export async function nsServers(names) {
  const ips = await Promise.all(names.map(n => settle(pub.resolve4(n))));
  return names.map((n, i) => [n, ips[i]?.[0]]).filter(([, ip]) => ip).map(([n, ip]) => {
    const r = new Resolver({ timeout: 5000, tries: 2 }); r.setServers([ip]); return [n, r];
  });
}
export const vercelServers = () => nsServers(['ns1.vercel-dns.com', 'ns2.vercel-dns.com']);

export async function compare(domain, records) {
  const servers = await vercelServers();
  if (servers.length < 2) return { rows: [], ready: false, error: 'Vercel\'s name servers could not be reached.' };
  // one row per record set (name + type): what the plan expects, what each Vercel server answers, what is live today
  const groups = new Map();
  for (const r of records) {
    const k = `${r.name}|${r.type}`;
    if (!groups.has(k)) groups.set(k, { name: r.name, type: r.type, expected: new Set(), isNew: false });
    if (r.newOnly) groups.get(k).isNew = true; // added on purpose for the switch: today's DNS does not have it
    if (!r.absent) groups.get(k).expected.add(want(r));
  }
  const rows = [];
  for (const g of groups.values()) {
    const expected = [...g.expected].sort();
    const live = await ask(pub, domain, g.name, g.type);
    const per = [];
    for (const [n, res] of servers) per.push({ server: n, answer: await ask(res, domain, g.name, g.type) });
    const same = a => a && a.length === expected.length && a.every((v, i) => v === expected[i]);
    rows.push({ name: g.name, type: g.type, expected, live, vercel: per,
      vercelOk: per.every(p => same(p.answer)), liveSame: same(live),
      problem: !per.every(p => same(p.answer)) ? 'Vercel does not answer exactly these yet'
        // a record added on purpose: today's DNS must still have none (or already exactly it)
        : g.isNew && !(live && (live.length === 0 || same(live))) ? (live ? 'today\'s live DNS now has its own records here: make the plan again' : 'today\'s live DNS could not be checked here: compare again')
        : !g.isNew && !same(live) ? 'today\'s live DNS has something different here (an extra or changed record): check before switching' : '' });
  }
  return { rows, ready: rows.every(r => !r.problem) }; // nothing to check (a website-only domain) is fine: blockers decide
}

// ---- DNSSEC at the registrar (a DS record at the parent zone) --------------------------------
export async function dnssec(domain) {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=DS`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    const ds = (j.Answer || []).filter(a => a.type === 43);
    return { on: ds.length > 0, known: j.Status === 0 || j.Status === 3 };
  } catch { return { on: false, known: false }; }
}

if (process.argv[1] && process.argv[1].endsWith('dnsplan.mjs')) {
  const [cmd, a, b, c, d] = process.argv.slice(2);
  try {
    let out;
    const domainOk = x0 => { const x = lc(x0); if (!DOMAIN.test(x) || /^[\d.]+$/.test(x)) throw new Error('Type the domain, like example.com'); return x; };
    if (cmd === 'parse') out = parseZone(fs.readFileSync(a, 'utf8').slice(0, 2_000_000), domainOk(b));
    else if (cmd === 'discover') out = await discover(domainOk(a));
    else if (cmd === 'plan') out = plan(domainOk(a), JSON.parse(fs.readFileSync(b, 'utf8')), JSON.parse(fs.readFileSync(c, 'utf8')), d ? JSON.parse(fs.readFileSync(d, 'utf8')) : []);
    else if (cmd === 'compare') out = await compare(domainOk(a), JSON.parse(fs.readFileSync(b, 'utf8')));
    else if (cmd === 'dnssec') out = await dnssec(domainOk(a));
    else throw new Error('Use parse, discover, plan, compare or dnssec.');
    console.log(JSON.stringify(out));
  } catch (e) { console.log(JSON.stringify({ error: e.message })); process.exit(1); }
}
