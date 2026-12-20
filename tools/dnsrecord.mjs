// One DNS record at a time, in Vercel DNS or Cloudflare: checks a change and says exactly what it
// does before anything is changed (the record set before and after, what would stop it, what to watch for).
//   node dnsrecord.mjs check <input.json>     {domain, op: add|change|remove, record, id, held, provider}
//   node dnsrecord.mjs web <input.json>       {domain, held, desired: {'@': [...], www: [...]}, provider}
//                                             the changes that make the website's own records exactly "desired"
//   node dnsrecord.mjs look <domain> <name> <type> [ns1,ns2]  what those name servers (Vercel's by
//                                             default) and public DNS answer now
// Prints one JSON line. Read-only: it never changes anything anywhere.
import fs from 'node:fs';
import net from 'node:net';
import { recKey, ip6, ask, vercelServers, nsServers, pub } from './dnsplan.mjs';

export const EDITABLE = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'CAA'];
const lc = s => String(s ?? '').toLowerCase();
const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*[a-z0-9]$/;

/** The name as Vercel keeps it: "@" for the domain itself, otherwise relative to it. */
export function relName(raw, domain) {
  const n = lc(String(raw ?? '').trim()).replace(/\.$/, '');
  if (n === '' || n === '@' || n === domain) return '@';
  return n.endsWith(`.${domain}`) ? n.slice(0, -domain.length - 1) : n;
}
const nameOk = n => n === '@' || (n.split('.').every((l, i) => LABEL.test(l) || (i === 0 && l === '*')) && n.length < 200);
/** A server name (not an address): letters, digits, hyphens, at least two parts. */
const hostOk = h => !net.isIP(h) && h.length <= 253 && h.split('.').length >= 2 && h.split('.').every(l => LABEL.test(l));
const host = v => lc(String(v ?? '').trim()).replace(/\.$/, '');
const intIn = (v, lo, hi, dflt) => {
  if (v === '' || v == null) return dflt;
  const n = Number(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : NaN;
};
const privateV4 = ip => /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const isSpf = r => r.type === 'TXT' && /^v=spf1(\s|$)/i.test(String(r.value));
export const isEmail = r => r.type === 'MX' || isSpf(r) || String(r.name).split('.').some(l => l === '_dmarc' || l === '_domainkey')
  || /^(autodiscover|_autodiscover)(\.|$)/.test(r.name);
const show = r => (r.type === 'MX' ? `${r.priority} ${r.value || '.'}` : r.type === 'SRV' ? `${r.priority} ${r.weight} ${r.port} ${r.value || '.'}` : String(r.value));

const showTtl = r => `${show(r)}${r.ttl === 1 ? '  (TTL auto)' : r.ttl != null ? `  (TTL ${r.ttl}s)` : ''}${r.proxied ? '  (proxied by Cloudflare)' : ''}`;
const WEB = ['A', 'AAAA', 'CNAME', 'ALIAS'];

/** The typed-in value, checked and in the form Vercel keeps (blocks says what is wrong). */
function readValue(type, record, blocks, warnings, canonical = false) {
  const raw = canonical ? String(record.value ?? '') : String(record.value ?? '').trim();
  const out = { value: raw };
  if (type === 'A') {
    if (!net.isIPv4(raw)) blocks.push('An A record\'s value is an IPv4 address, like 76.76.21.21.');
    else if (privateV4(raw)) warnings.push(`${raw} is a private or local address: it cannot be reached from the internet.`);
  } else if (type === 'AAAA') {
    if (!net.isIPv6(raw)) blocks.push('An AAAA record\'s value is an IPv6 address, like 2606:4700::6810:84e5.');
    else out.value = ip6(raw);
  } else if (type === 'CNAME') {
    out.value = host(raw);
    if (!hostOk(out.value)) blocks.push('A CNAME points at a full server name, like shops.myshopify.com (not an address).');
  } else if (type === 'MX') {
    const v = host(raw);
    out.value = v === '' ? '.' : v;
    out.priority = out.value === '.' ? 0 : intIn(record.priority, 0, 65535, 10); // a "no mail" record is always priority 0
    if (out.value !== '.' && !hostOk(v)) blocks.push('An MX record points at the mail server\'s full name, like aspmx.l.google.com (not an address), or "." for "no mail here".');
    if (Number.isNaN(out.priority)) blocks.push('The priority is a whole number from 0 to 65535.');
  } else if (type === 'SRV') {
    const v = host(raw);
    out.value = v === '' ? '.' : v;
    out.priority = intIn(record.priority, 0, 65535, 0);
    out.weight = intIn(record.weight, 0, 65535, 0);
    out.port = intIn(record.port, 0, 65535, NaN);
    if (out.value !== '.' && !hostOk(v)) blocks.push('An SRV record points at a full server name (not an address), or "." for "not offered here".');
    if ([out.priority, out.weight, out.port].some(Number.isNaN)) blocks.push('Priority, weight and port are whole numbers from 0 to 65535 (the port is needed).');
  } else if (type === 'TXT') {
    let v = raw;
    if (!canonical && /^"[^"]*"$/.test(v)) v = v.slice(1, -1); // pasted with the quotes some providers show
    out.value = v;
    if (!v) blocks.push('A TXT record needs some text.');
    else if (/[\r\n]/.test(v)) blocks.push('A TXT record is one line of text.');
    else if (v.length > 2000) blocks.push('That text is too long for one record (2000 characters at most).');
  } else if (type === 'CAA') {
    const m = /^(\d{1,3})\s+(issue|issuewild|iodef)\s+(?:"([^"]*)"|(\S+))$/i.exec(raw);
    if (!m || Number(m[1]) > 255) blocks.push('A CAA record looks like: 0 issue "letsencrypt.org".');
    else out.value = `${Number(m[1])} ${lc(m[2])} "${m[3] ?? m[4]}"`;
  }
  return out;
}

/**
 * What one change does. held: every record Vercel holds for the domain ({id, name, type, value,
 * priority, weight, port, ttl, default}). Nothing is changed here.
 */
export function check({ domain, op, record = {}, id, held = [], canonical = false, provider = 'vercel', allowWeb = false }) {
  const dom = lc(domain);
  const cf = provider === 'cloudflare';
  const P = cf ? 'Cloudflare' : 'Vercel';
  const blocks = [], warnings = [];
  const list = (held || []).map(r => ({ ...r, name: r.name || '@' }));
  if (!['add', 'change', 'remove'].includes(op)) return { blocks: ['Choose add, change or remove.'], warnings, before: [], after: [] };
  let cur = null;
  if (op !== 'add') {
    cur = list.find(r => r.id && r.id === id);
    if (!cur) return { blocks: [`That record is not in ${P} any more: look at the list again.`], warnings, before: [], after: [] };
  }
  const type = cur ? cur.type : String(record.type || '').toUpperCase();
  const name = cur ? cur.name : relName(record.name, dom);
  let rec;
  if (op === 'remove') rec = { ...cur };
  else {
    if (!EDITABLE.includes(type)) blocks.push(`Studio changes ${EDITABLE.join(', ')} records.`);
    if (!nameOk(name)) blocks.push('The name is letters, digits and hyphens (parts separated by dots), or @ for the domain itself.');
    // Cloudflare also has "auto" (1): its own short cache time
    const ttl = cf && (record.ttl === 1 || record.ttl === '1' || lc(record.ttl) === 'auto') ? 1 : intIn(record.ttl, 60, 86400, cur?.ttl ?? (cf ? 1 : 60));
    if (Number.isNaN(ttl)) blocks.push(`The TTL is a number of seconds from 60 to 86400${cf ? ', or auto' : ''}.`);
    rec = { name, type, ...readValue(type, record, blocks, warnings, canonical), ttl };
    if (cf && WEB.includes(type)) rec.proxied = record.proxied == null ? !!cur?.proxied : record.proxied === true;
    else if (cf) {
      if (record.proxied === true) blocks.push('Only A, AAAA and CNAME records can go through Cloudflare\'s proxy.');
      rec.proxied = false;
    }
  }
  const where = name === '@' ? dom : `${name}.${dom}`;
  if (cur?.default) blocks.push('This is one of Vercel\'s own records (it keeps the site and its certificate working): change it in Vercel\'s Domains settings instead.');
  if (cur && !EDITABLE.includes(cur.type)) blocks.push(`Studio does not change ${cur.type} records: do that in ${P}.`);
  if (!allowWeb && (name === '@' || name === 'www') && WEB.includes(type))
    blocks.push(cf ? `The website's own address (${where}) is changed with "Point the website at Vercel", which sets it the way Vercel needs.`
      : `The website's own address (${where}) is set by Vercel from the project's Domains settings, not here.`);

  const same = r => r.name === name && r.type === type;
  const before = list.filter(same);
  const others = before.filter(r => r !== cur);
  const after = op === 'remove' ? others : op === 'add' ? [...before, rec] : before.map(r => (r === cur ? rec : r));
  if (op !== 'remove' && others.some(r => recKey(r) === recKey(rec))) blocks.push(`${P} already has exactly this record.`);
  if (op === 'change' && recKey(cur) === recKey(rec) && (cur.ttl ?? null) === rec.ttl && !!cur.proxied === !!rec.proxied) blocks.push('Nothing would change.');

  if (op !== 'remove') {
    const atName = list.filter(r => r.name === name && r !== cur);
    // Cloudflare answers a CNAME on the domain itself with its target's addresses ("flattening"), so there it may sit beside other records
    if (type === 'CNAME' && name === '@' && !cf) blocks.push('The domain itself cannot have a CNAME.');
    else if (cf && name === '@') {
      if (type === 'CNAME' && atName.some(r => WEB.includes(r.type))) blocks.push(`${where} already has an address record: remove it first.`);
      else if (type !== 'CNAME' && WEB.includes(type) && atName.some(r => r.type === 'CNAME')) blocks.push(`${where} is a CNAME: remove it first.`);
    } else if (type === 'CNAME' && atName.length) blocks.push(`${where} already has other records (${[...new Set(atName.map(r => r.type))].join(', ')}): a CNAME has to be the only record on its name.`);
    else if (type !== 'CNAME' && atName.some(r => r.type === 'CNAME')) blocks.push(`${where} is a CNAME, which has to be the only record on its name: change or remove that first.`);
    if (type === 'CNAME' && rec.value === where) blocks.push('A CNAME cannot point at itself.');
    if (type === 'SRV' && !/^_[a-z0-9-]+\._(tcp|udp|tls)(\.|$)/.test(name)) blocks.push('An SRV record\'s name starts with the service and protocol, like _sip._tls.');
    if (type === 'TXT' && /^v=DMARC1/i.test(rec.value) && !/^_dmarc(\.|$)/.test(name)) warnings.push('This looks like a DMARC rule: those go on the name _dmarc.');
    if (type === 'TXT' && /^v=DKIM1/i.test(rec.value) && !/\._domainkey(\.|$)|^_domainkey/.test(name)) warnings.push('This looks like a DKIM key: those go on a name like selector._domainkey.');
    if (['MX', 'SRV'].includes(type) && [dom, `www.${dom}`].includes(rec.value))
      warnings.push(`This points at the website's own address (${rec.value}), which is the website host's: no ${type === 'MX' ? 'mail' : 'service'} server answers there.`);
    if (name.startsWith('*')) warnings.push(`A wildcard: it answers for every name under ${where.slice(2)} that has no records of its own.`);
    if (name !== '@' && name.includes('.') && !name.startsWith('_') && DOMAIN.test(name) && String(record.name || '').includes('.'))
      warnings.push(`This makes ${where}. If you meant another domain, that is set up in its own DNS.`);
    if (type === 'CAA') warnings.push('Certificate rules: Vercel needs letsencrypt.org allowed (issue "letsencrypt.org") for the site\'s certificate.');
  }
  if (type === 'MX' && after.length > 1 && after.some(r => (r.value || '.') === '.'))
    blocks.push('A "no mail" (.) MX record has to be the only MX record.');
  if (type === 'TXT' && after.filter(isSpf).length > 1)
    blocks.push(`${where} would have two email-sender (SPF) rules, and then neither works: put everything in one (change the existing one instead).`);
  if (type === 'MX' && name === '@' && before.length && !after.length)
    warnings.push(`With no mail (MX) record, mail to @${dom} is no longer delivered (senders try the website's address instead).`);
  const email = isEmail(rec);
  if (email) warnings.push('An email record: if it is wrong, email to or from the domain can stop working.');
  return { domain: dom, op, id: cur?.id ?? null, host: where, record: rec, current: cur, before, after, blocks, warnings, email,
    beforeText: before.map(showTtl), afterText: after.map(showTtl) };
}

/**
 * The steps that make the website's own records (A, AAAA, CNAME on @ and www) exactly "desired"
 * ({'@': [{type, value, ttl, proxied}], www: [...]}). Each step is checked as a single change on the
 * records as they will be by then. Nothing is changed here.
 */
export function webPlan({ domain, held = [], desired = {}, provider = 'cloudflare' }) {
  const dom = lc(domain);
  let sim = (held || []).map(r => ({ ...r, name: r.name || '@' }));
  const ops = [], blocks = [], warnings = [];
  const web = (list, n) => list.filter(r => r.name === n && WEB.includes(r.type));
  const fullKey = r => `${recKey(r)}|${r.ttl ?? ''}|${!!r.proxied}`;
  const steps = [];
  for (const n of Object.keys(desired)) {
    if (!['@', 'www'].includes(n) || !Array.isArray(desired[n]) || desired[n].some(w => !WEB.includes(String(w?.type).toUpperCase())))
      return { domain: dom, ops, blocks: ['Only the website\'s own address records (A, AAAA, CNAME on the domain and www) are set here.'], warnings, beforeText: {}, afterText: {} };
  }
  for (const n of ['@', 'www']) {
    if (!desired[n]) continue;
    let cur = web(sim, n), want = desired[n].map(w => ({ ...w, name: n, type: String(w.type).toUpperCase() }));
    const keep = [];
    for (const w of [...want]) { // exactly there already: nothing to do (or only its proxy / TTL)
      const c = cur.find(r => w.id && r.id === w.id && recKey(r) === recKey(w)) || cur.find(r => recKey(r) === recKey(w));
      if (!c) continue;
      cur = cur.filter(r => r !== c); want = want.filter(x => x !== w);
      if (fullKey(c) !== fullKey({ ...w, ttl: w.ttl ?? c.ttl })) steps.push({ op: 'change', id: c.id, record: w });
      else keep.push(c);
    }
    for (const w of [...want]) { // same type: changed in place (no gap); the very same record first (an undo keeps each record's own notes)
      const c = cur.find(r => w.id && r.id === w.id && r.type === w.type) || cur.find(r => r.type === w.type);
      if (!c) continue;
      cur = cur.filter(r => r !== c); want = want.filter(x => x !== w);
      steps.push({ op: 'change', id: c.id, record: w });
    }
    for (const c of cur) steps.push({ op: 'remove', id: c.id });
    for (const w of want) steps.push({ op: 'add', record: w });
  }
  const order = { change: 0, remove: 1, add: 2 };
  steps.sort((a, b) => order[a.op] - order[b.op]);
  const beforeText = {}, afterText = {};
  for (const n of ['@', 'www']) beforeText[n] = web(sim, n).map(r => `${r.type} ${showTtl(r)}`);
  let k = 0;
  for (const st of steps) {
    const out = check({ domain: dom, op: st.op, record: st.record || {}, id: st.id, held: sim, canonical: true, provider, allowWeb: true });
    blocks.push(...out.blocks.map(b => `${out.host || ''} ${out.record?.type || ''}: ${b}`));
    for (const w of out.warnings) if (!warnings.includes(w)) warnings.push(w);
    if (out.blocks.length) break;
    ops.push({ op: st.op, id: out.id, record: out.record, current: out.current, host: out.host });
    if (st.op === 'add') sim = [...sim, { ...out.record, id: `new-${k++}` }];
    else if (st.op === 'remove') sim = sim.filter(r => r.id !== st.id);
    else sim = sim.map(r => (r.id === st.id ? { ...out.record, id: r.id } : r));
  }
  for (const n of ['@', 'www']) afterText[n] = web(sim, n).map(r => `${r.type} ${showTtl(r)}`);
  if (!blocks.length) {
    for (const n of ['@', 'www']) {
      if (!desired[n]) continue;
      const got = web(sim, n).map(fullKey).sort(), want = desired[n].map(w => fullKey({ ...w, name: n, type: String(w.type).toUpperCase(), ttl: w.ttl ?? 1 })).sort();
      if (JSON.stringify(got) !== JSON.stringify(want)) blocks.push(`${n === '@' ? dom : `www.${dom}`} would not end up exactly as intended.`);
    }
  }
  return { domain: dom, ops, blocks, warnings, beforeText, afterText, nothing: !blocks.length && !ops.length };
}

/** What each of these name servers (Vercel's by default) and public DNS answer for one name and type right now. */
export async function look(domain, name, type, names) {
  const servers = names?.length ? await nsServers(names) : await vercelServers();
  const vercel = [];
  for (const [server, res] of servers) vercel.push({ server, answer: await ask(res, domain, name, type) });
  return { name, type, public: await ask(pub, domain, name, type), vercel, servers: vercel };
}

if (process.argv[1] && process.argv[1].endsWith('dnsrecord.mjs')) {
  const [cmd, a, b, c, d] = process.argv.slice(2);
  try {
    let out;
    if (cmd === 'check') out = check(JSON.parse(fs.readFileSync(a, 'utf8')));
    else if (cmd === 'web') out = webPlan(JSON.parse(fs.readFileSync(a, 'utf8')));
    else if (cmd === 'look') {
      const ns = d ? d.split(',').map(x => lc(x).replace(/\.$/, '')) : [];
      if (!DOMAIN.test(lc(a)) || !nameOk(relName(b, lc(a))) || !EDITABLE.includes(String(c)) || ns.some(x => !DOMAIN.test(x)) || ns.length > 4)
        throw new Error('Use: look <domain> <name> <type> [ns1,ns2]');
      out = await look(lc(a), relName(b, lc(a)), c, ns);
    } else throw new Error('Use check, web or look.');
    console.log(JSON.stringify(out));
  } catch (e) { console.log(JSON.stringify({ error: e.message })); process.exit(1); }
}
