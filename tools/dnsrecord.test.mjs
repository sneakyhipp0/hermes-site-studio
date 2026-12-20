// One DNS record at a time: what a change does, and what stops it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, relName, webPlan } from './dnsrecord.mjs';

const D = 'example-biz.com';
const HELD = [
  { id: 'sys1', name: '@', type: 'ALIAS', value: 'cname.vercel-dns.com', default: true },
  { id: 'sys2', name: '@', type: 'CAA', value: '0 issue "letsencrypt.org"', default: true },
  { id: 'mx1', name: '@', type: 'MX', value: 'aspmx.l.google.com', priority: 1, ttl: 3600 },
  { id: 'mx2', name: '@', type: 'MX', value: 'alt1.aspmx.l.google.com', priority: 5, ttl: 3600 },
  { id: 'spf', name: '@', type: 'TXT', value: 'v=spf1 include:_spf.google.com ~all', ttl: 3600 },
  { id: 'shop', name: 'shop', type: 'CNAME', value: 'shops.myshopify.com', ttl: 3600 },
];
const run = (op, record, id, held = HELD) => check({ domain: D, op, record, id, held });

test('names are kept relative to the domain', () => {
  assert.equal(relName('', D), '@');
  assert.equal(relName('Example-Biz.com.', D), '@');
  assert.equal(relName('mail.example-biz.com', D), 'mail');
  assert.equal(relName('_dmarc', D), '_dmarc');
});

test('adding a DMARC record: before is empty, after has it, flagged as email', () => {
  const r = run('add', { name: '_dmarc', type: 'txt', value: '"v=DMARC1; p=none"' });
  assert.deepEqual(r.blocks, []);
  assert.equal(r.record.value, 'v=DMARC1; p=none'); // pasted quotes taken off
  assert.equal(r.record.ttl, 60);
  assert.deepEqual(r.beforeText, []);
  assert.deepEqual(r.afterText, ['v=DMARC1; p=none  (TTL 60s)']);
  assert.ok(r.email);
});

test('changing an MX keeps name and type and shows the whole set before and after', () => {
  const r = run('change', { value: 'ALT2.aspmx.l.google.com.', priority: 5 }, 'mx2');
  assert.deepEqual(r.blocks, []);
  assert.deepEqual(r.beforeText, ['1 aspmx.l.google.com  (TTL 3600s)', '5 alt1.aspmx.l.google.com  (TTL 3600s)']);
  assert.deepEqual(r.afterText, ['1 aspmx.l.google.com  (TTL 3600s)', '5 alt2.aspmx.l.google.com  (TTL 3600s)']);
  assert.equal(r.record.ttl, 3600); // the record's own TTL is kept
});

test('removing the last MX warns that mail stops', () => {
  const one = HELD.filter(r => r.id !== 'mx2');
  const r = run('remove', {}, 'mx1', one);
  assert.deepEqual(r.blocks, []);
  assert.deepEqual(r.afterText, []);
  assert.ok(r.warnings.some(w => /no longer delivered/.test(w)));
});

test('a second SPF rule, a duplicate and a no-op change are refused', () => {
  assert.ok(run('add', { name: '@', type: 'TXT', value: 'v=spf1 include:sendgrid.net ~all' }).blocks.some(b => /two email-sender/.test(b)));
  assert.ok(run('add', { name: '@', type: 'MX', value: 'aspmx.l.google.com', priority: 1 }).blocks.some(b => /already has exactly/.test(b)));
  assert.ok(run('change', { value: 'aspmx.l.google.com', priority: 1, ttl: 3600 }, 'mx1').blocks.some(b => /Nothing would change/.test(b)));
});

test('CNAME rules: alone on its name, never on the domain itself', () => {
  assert.ok(run('add', { name: 'shop', type: 'TXT', value: 'hello' }).blocks.some(b => /is a CNAME/.test(b)));
  assert.ok(run('add', { name: '@', type: 'CNAME', value: 'x.example.net' }).blocks.length);
  assert.ok(run('add', { name: 'mail', type: 'CNAME', value: '1.2.3.4' }).blocks.some(b => /full server name/.test(b)));
  assert.deepEqual(run('add', { name: 'mail', type: 'CNAME', value: 'ghs.googlehosted.com' }).blocks, []);
});

test('Vercel\'s own records and the website\'s addresses are not changed here', () => {
  assert.ok(run('remove', {}, 'sys2').blocks.some(b => /Vercel's own/.test(b)));
  assert.ok(run('add', { name: 'www', type: 'A', value: '76.76.21.21' }).blocks.some(b => /website's own address/.test(b)));
  assert.ok(run('remove', {}, 'gone').blocks.some(b => /not in Vercel any more/.test(b)));
});

test('a "no mail" record is priority 0 and must stand alone', () => {
  assert.ok(run('add', { name: '@', type: 'MX', value: '.' }).blocks.some(b => /only MX/.test(b)));
  const r = run('add', { name: '@', type: 'MX', value: '.', priority: 10 }, undefined, HELD.filter(x => x.type !== 'MX'));
  assert.deepEqual(r.blocks, []);
  assert.equal(r.record.priority, 0);
  assert.deepEqual(r.afterText, ['0 .  (TTL 60s)']);
});

test('values are checked by type', () => {
  assert.ok(run('add', { name: 'x', type: 'A', value: '300.1.1.1' }).blocks.length);
  assert.ok(run('add', { name: 'x', type: 'A', value: '192.168.1.5' }).warnings.some(w => /private/.test(w)));
  assert.equal(run('add', { name: 'x', type: 'AAAA', value: '2001:0DB8::0001' }).record.value, '2001:db8::1');
  assert.ok(run('add', { name: '_sip._tls', type: 'SRV', value: 'sipdir.online.lync.com', priority: 100, weight: 1 }).blocks.some(b => /port/.test(b)));
  assert.ok(run('add', { name: 'sip', type: 'SRV', value: 'a.b.com', port: 443 }).blocks.some(b => /service and protocol/.test(b)));
  assert.equal(run('add', { name: 'x', type: 'CAA', value: '0 ISSUE sectigo.com' }).record.value, '0 issue "sectigo.com"');
  assert.ok(run('add', { name: 'x', type: 'NS', value: 'ns1.other.net' }).blocks.length);
  assert.ok(run('add', { name: 'x', type: 'A', value: '1.2.3.4', ttl: 5 }).blocks.some(b => /TTL/.test(b)));
  assert.ok(run('add', { name: 'bad name!', type: 'A', value: '1.2.3.4' }).blocks.length);
});

test('an undo puts a held value back exactly (no tidying of quotes or spaces)', () => {
  const r = check({ domain: D, op: 'add', record: { name: 'x', type: 'TXT', value: '"literal quotes" ', ttl: 300 }, held: HELD, canonical: true });
  assert.deepEqual(r.blocks, []);
  assert.equal(r.record.value, '"literal quotes" ');
  assert.equal(r.record.ttl, 300);
});

test('a TTL-only change shows the TTL before and after', () => {
  const r = check({ domain: D, op: 'change', record: { value: 'shops.myshopify.com', ttl: 86400 }, id: 'shop', held: HELD });
  assert.deepEqual(r.blocks, []);
  assert.deepEqual([r.beforeText, r.afterText], [['shops.myshopify.com  (TTL 3600s)'], ['shops.myshopify.com  (TTL 86400s)']]);
});

// ---- Cloudflare ----------------------------------------------------------------------------------
const CF = [
  { id: 'a1', name: '@', type: 'A', value: '192.0.2.10', ttl: 1, proxied: true },
  { id: 'a6', name: '@', type: 'AAAA', value: '2001:db8::10', ttl: 1, proxied: true },
  { id: 'w1', name: 'www', type: 'CNAME', value: 'example-biz.com', ttl: 1, proxied: true },
  { id: 'mx', name: '@', type: 'MX', value: 'aspmx.l.google.com', priority: 1, ttl: 3600, proxied: false },
  { id: 'wt', name: '@', type: 'TXT', value: 'site-verification=abc', ttl: 1, proxied: false },
];
const VERCEL = { '@': [{ type: 'A', value: '76.76.21.21', ttl: 1, proxied: false }], www: [{ type: 'CNAME', value: 'cname.vercel-dns.com', ttl: 1, proxied: false }] };

test('cloudflare: auto TTL by default, proxy kept on a change, off on an add', () => {
  const add = check({ domain: D, op: 'add', record: { name: 'shop', type: 'CNAME', value: 'shops.myshopify.com' }, held: CF, provider: 'cloudflare' });
  assert.deepEqual(add.blocks, []);
  assert.equal(add.record.ttl, 1);
  assert.equal(add.record.proxied, false);
  assert.match(add.afterText[0], /TTL auto/);
  const vercelAdd = check({ domain: D, op: 'add', record: { name: 'shop', type: 'CNAME', value: 'shops.myshopify.com' }, held: [] });
  assert.equal(vercelAdd.record.ttl, 60);
  assert.equal(vercelAdd.record.proxied, undefined);
});

test('cloudflare: the website records are left to the website action', () => {
  const out = check({ domain: D, op: 'change', id: 'a1', record: { value: '76.76.21.21' }, held: CF, provider: 'cloudflare' });
  assert.ok(out.blocks.some(b => /Point the website at Vercel/.test(b)));
  const txt = check({ domain: D, op: 'add', record: { name: '@', type: 'TXT', value: 'hello', proxied: true }, held: CF, provider: 'cloudflare' });
  assert.ok(txt.blocks.some(b => /proxy/.test(b)));
});

test('cloudflare: a CNAME on the domain itself is allowed beside mail records, not beside an address', () => {
  const held = CF.filter(r => r.name !== '@' || r.type === 'MX');
  const ok = check({ domain: D, op: 'add', record: { name: '@', type: 'CNAME', value: 'cname.vercel-dns.com' }, held, provider: 'cloudflare', allowWeb: true });
  assert.deepEqual(ok.blocks, []);
  const clash = check({ domain: D, op: 'add', record: { name: '@', type: 'CNAME', value: 'cname.vercel-dns.com' }, held: CF, provider: 'cloudflare', allowWeb: true });
  assert.ok(clash.blocks.some(b => /address record/.test(b)));
  const vercel = check({ domain: D, op: 'add', record: { name: '@', type: 'CNAME', value: 'x.example.net' }, held: [], allowWeb: true });
  assert.ok(vercel.blocks.some(b => /cannot have a CNAME/.test(b)));
});

const apply = (held, ops) => {
  let sim = held.map(r => ({ ...r })), k = 0;
  for (const o of ops) {
    if (o.op === 'add') sim.push({ ...o.record, id: `n${k++}` });
    else if (o.op === 'remove') sim = sim.filter(r => r.id !== o.id);
    else sim = sim.map(r => (r.id === o.id ? { ...o.record, id: r.id } : r));
  }
  return sim;
};
const webOf = (list, n) => list.filter(r => r.name === n && ['A', 'AAAA', 'CNAME'].includes(r.type)).map(r => `${r.type} ${r.value} ${r.ttl} ${!!r.proxied}`).sort();

test('website: pointed at Vercel in place, the extra address removed, the proxy off', () => {
  const out = webPlan({ domain: D, held: CF, desired: VERCEL });
  assert.deepEqual(out.blocks, []);
  assert.deepEqual(out.ops.map(o => `${o.op} ${o.id ?? o.record.type}`), ['change a1', 'change w1', 'remove a6']);
  const after = apply(CF, out.ops);
  assert.deepEqual(webOf(after, '@'), ['A 76.76.21.21 1 false']);
  assert.deepEqual(webOf(after, 'www'), ['CNAME cname.vercel-dns.com 1 false']);
  assert.equal(after.filter(r => r.type === 'MX' || r.type === 'TXT').length, 2); // email and other records untouched
  // and back exactly as it was
  const back = webPlan({ domain: D, held: after, desired: { '@': CF.filter(r => r.name === '@' && ['A', 'AAAA'].includes(r.type)), www: CF.filter(r => r.name === 'www' && r.type === 'CNAME') } });
  assert.deepEqual(back.blocks, []);
  const restored = apply(after, back.ops);
  assert.deepEqual(webOf(restored, '@'), webOf(CF, '@'));
  assert.deepEqual(webOf(restored, 'www'), webOf(CF, 'www'));
});

test('website: a flattened CNAME is replaced by the address; www addresses by the CNAME', () => {
  const held = [
    { id: 'c', name: '@', type: 'CNAME', value: 'old-host.example.net', ttl: 1, proxied: true },
    { id: 'w4', name: 'www', type: 'A', value: '192.0.2.20', ttl: 300, proxied: false },
    { id: 'w5', name: 'www', type: 'A', value: '192.0.2.21', ttl: 300, proxied: false },
  ];
  const out = webPlan({ domain: D, held, desired: VERCEL });
  assert.deepEqual(out.blocks, []);
  assert.deepEqual(out.ops.map(o => o.op), ['remove', 'remove', 'remove', 'add', 'add']);
  const after = apply(held, out.ops);
  assert.deepEqual(webOf(after, '@'), ['A 76.76.21.21 1 false']);
  assert.deepEqual(webOf(after, 'www'), ['CNAME cname.vercel-dns.com 1 false']);
});

test('website: nothing to do when it is already right; refused when www has other records for a CNAME', () => {
  const done = apply(CF, webPlan({ domain: D, held: CF, desired: VERCEL }).ops);
  const again = webPlan({ domain: D, held: done, desired: VERCEL });
  assert.equal(again.nothing, true);
  const withTxt = [{ id: 'w4', name: 'www', type: 'A', value: '192.0.2.20', ttl: 300 }, { id: 'wt', name: 'www', type: 'TXT', value: 'x', ttl: 300 }];
  const out = webPlan({ domain: D, held: withTxt, desired: { www: VERCEL.www } });
  assert.ok(out.blocks.some(b => /only record/.test(b)));
});
