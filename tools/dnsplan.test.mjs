// Moving DNS to Vercel: reading a zone file, and what gets copied.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseZone, plan } from './dnsplan.mjs';

const ZONE = [
  '; GoDaddy export', '$ORIGIN example-biz.com.', '$TTL 3600',
  '@ 3600 IN SOA ns65.domaincontrol.com. dns.jomax.net. (', ' 2026113001 28800 7200', ' 604800 3600 )',
  '@ 600 IN A 76.223.105.230', 'www 3600 IN CNAME @', '_domainconnect 3600 IN CNAME _domainconnect.gd.domaincontrol.com.',
  'email 3600 IN CNAME email.secureserver.net.', '@ 3600 IN MX 1 aspmx.l.google.com.', '@ 3600 IN MX 5 alt1.aspmx.l.google.com.',
  '@ 3600 IN TXT "v=spf1 include:_spf.google.com ~all" ; a comment', 'google._domainkey 3600 IN TXT "v=DKIM1; k=rsa; p=AB" "CD;EF"',
  '_sip._tls 3600 IN SRV 100 1 443 sipdir.online.lync.com.', '@ 3600 IN NS ns65.domaincontrol.com.', 'other.net. 3600 IN A 1.2.3.4',
].join('\n');

test('a GoDaddy zone file is read: names relative to the domain, multi-part TXT joined, comments ignored', () => {
  const { records, skipped } = parseZone(ZONE, 'example-biz.com');
  const find = (n, t) => records.filter(r => r.name === n && r.type === t);
  assert.deepEqual(find('@', 'MX').map(r => [r.priority, r.value]), [[1, 'aspmx.l.google.com'], [5, 'alt1.aspmx.l.google.com']]);
  assert.equal(find('google._domainkey', 'TXT')[0].value, 'v=DKIM1; k=rsa; p=ABCD;EF');
  assert.equal(find('@', 'TXT')[0].value, 'v=spf1 include:_spf.google.com ~all');
  assert.equal(find('www', 'CNAME')[0].value, 'example-biz.com');
  assert.deepEqual(find('_sip._tls', 'SRV').map(r => [r.priority, r.weight, r.port, r.value]), [[100, 1, 443, 'sipdir.online.lync.com']]);
  assert.ok(skipped.some(s => s.includes('other.net')), 'a name outside the domain is not taken');
});

test('the plan copies email and other records, and leaves the website, name servers and GoDaddy records to Vercel', () => {
  const { records } = parseZone(ZONE, 'example-biz.com');
  const p = plan('example-biz.com', records, [{ name: '@', type: 'MX', value: 'aspmx.l.google.com', priority: 1 }]);
  const act = (n, t) => p.items.filter(i => i.name === n && i.type === t).map(i => i.action);
  assert.deepEqual(act('@', 'A'), ['replace']);
  assert.deepEqual(act('www', 'CNAME'), ['replace']);
  assert.deepEqual(act('_domainconnect', 'CNAME'), ['replace']);
  assert.deepEqual(act('@', 'NS'), ['replace']);
  assert.deepEqual(act('@', 'MX'), ['have', 'copy'], 'what Vercel already has is not added twice');
  assert.deepEqual(act('email', 'CNAME'), ['copy']);
  assert.deepEqual(act('google._domainkey', 'TXT'), ['copy']);
  assert.ok(p.items.find(i => i.name === 'google._domainkey').email);
  assert.deepEqual(p.nameservers, ['ns1.vercel-dns.com', 'ns2.vercel-dns.com']);
});

test('zone file details: $ORIGIN sections, TXT escapes and parentheses, null MX, priority 0, other domains', () => {
  const z = ['$ORIGIN example.com.', String.raw`@ IN TXT "hello(world)" "a\"b;c" "x\032y"`, '@ IN MX 0 mx.example.net.',
    '$ORIGIN branch.example.com.', '@ IN MX 10 mail', 'sub IN A 1.2.3.4', '$ORIGIN example.com.', 'nomail IN MX 0 .'].join('\n');
  const { records } = parseZone(z, 'example.com');
  const r = (n, t) => records.filter(x => x.name === n && x.type === t);
  assert.equal(r('@', 'TXT')[0].value, 'hello(world)a"b;cx y');
  assert.deepEqual(r('@', 'MX').map(x => [x.priority, x.value]), [[0, 'mx.example.net']]);
  assert.deepEqual(r('branch', 'MX').map(x => [x.priority, x.value]), [[10, 'mail.branch.example.com']]);
  assert.equal(r('sub.branch', 'A')[0].value, '1.2.3.4');
  assert.equal(r('nomail', 'MX')[0].value, '.');
  assert.throws(() => parseZone('$ORIGIN other.org.\n@ IN A 1.1.1.1', 'example.com'), /another domain/);
});

test('record identity keeps every field: TXT case, SRV weight and port, MX priority', () => {
  const p = plan('example.com', [
    { name: 'k._domainkey', type: 'TXT', value: 'p=AbC' }, { name: '_sip._tls', type: 'SRV', value: 't.example.net', priority: 1, weight: 1, port: 443 },
    { name: '@', type: 'MX', value: 'mx.example.net', priority: 0 }],
  [{ name: 'k._domainkey', type: 'TXT', value: 'p=abc' }, { name: '_sip._tls', type: 'SRV', value: 't.example.net', priority: 1, weight: 1, port: 80 },
    { name: '@', type: 'MX', value: 'mx.example.net', priority: 10 }]);
  assert.deepEqual(p.items.map(i => i.action), ['copy', 'copy', 'copy']);
});

test('records Studio cannot copy are marked manual (they block the switch), with what was skipped', () => {
  const p = plan('example.com', [{ name: 'shop', type: 'NS', value: 'ns.other.net' }, { name: '@', type: 'TXT', value: 'x'.repeat(2100) }], [], ['@ HINFO (a record type Studio does not copy: copy it by hand)']);
  assert.deepEqual(p.items.map(i => i.action), ['manual', 'manual']);
  assert.equal(p.manual, 3);
});

test('an apex CNAME is set up by hand, and unquoted \DDD escapes are decoded', () => {
  const p = plan('example.com', [{ name: '@', type: 'CNAME', value: 'other.example.net' }, { name: '@', type: 'MX', value: 'mx.example.net', priority: 10 }], []);
  assert.deepEqual(p.items.map(i => i.action), ['manual', 'copy']);
  const { records } = parseZone(String.raw`x IN TXT hello\032world`, 'example.com');
  assert.equal(records[0].value, 'hello world');
});

test('CAA values keep their case in record identity', () => {
  const p = plan('example.com', [{ name: 'shop', type: 'CAA', value: '0 iodef "mailto:Security@example.com"' }],
    [{ name: 'shop', type: 'CAA', value: '0 iodef "mailto:security@example.com"' }]);
  assert.deepEqual(p.items.map(i => i.action), ['copy']);
});

test('IPv6 addresses written two ways are the same record', () => {
  const p = plan('example.com', [{ name: 'api', type: 'AAAA', value: '2001:0DB8:0000:0000:0000:0000:0000:0001' }], [{ name: 'api', type: 'AAAA', value: '2001:db8::1' }]);
  assert.deepEqual(p.items.map(i => i.action), ['have']);
});

test('an SRV record pointing at . (service not offered) is kept as . and set up by hand', () => {
  const { records } = parseZone('_sip._tls IN SRV 0 0 0 .', 'example.com');
  assert.equal(records[0].value, '.');
  assert.deepEqual(plan('example.com', records, []).items.map(i => i.action), ['manual']);
  assert.deepEqual(plan('example.com', [{ name: '_sip._tls', type: 'SRV', value: '', priority: 0, weight: 0, port: 0 }], []).items.map(i => i.action), ['manual']);
});

test('a mail record pointing at the website address cannot be copied as is', () => {
  const p = plan('example.com', [{ name: '@', type: 'A', value: '192.0.2.10' }, { name: '@', type: 'MX', value: 'example.com', priority: 10 },
    { name: 'mail', type: 'CNAME', value: 'www.example.com' }, { name: 'www', type: 'CNAME', value: 'example.com' }], []);
  const act = (n, t) => p.items.find(i => i.name === n && i.type === t);
  assert.equal(act('@', 'MX').action, 'manual');
  assert.equal(act('@', 'MX').verify, false);
  assert.equal(act('mail', 'CNAME').action, 'manual');
  assert.equal(plan('example.com', [{ name: '_sip._tls', type: 'SRV', value: '.', priority: 0, weight: 0, port: 0 }], []).items[0].verify, true);
});

test('an SPF rule that trusts the website address cannot be copied as is', () => {
  const recs = v => plan('example.com', [{ name: '@', type: 'A', value: '192.0.2.10' }, { name: '@', type: 'TXT', value: v }], []).items[1].action;
  assert.equal(recs('v=spf1 a -all'), 'manual');
  assert.equal(recs('v=spf1 +a/24 ~all'), 'manual');
  assert.equal(recs('v=spf1 a:www.example.com -all'), 'copy'); // www has no record here
  assert.equal(recs('v=spf1 include:_spf.google.com ip4:192.0.2.10 -all'), 'copy');
  assert.equal(recs('v=spf1 a:example.com -all'), 'manual');
});

test('SPF "a" in every written form, and macros, need a look by hand', () => {
  const recs = v => plan('example.com', [{ name: '@', type: 'AAAA', value: '2001:db8::1' }, { name: '@', type: 'TXT', value: v }], []).items[1].action;
  for (const v of ['v=spf1 a//64 -all', 'v=spf1 a/24//64 -all', 'v=spf1 a:%{d} -all', 'v=spf1 exists:example.com -all', 'v=spf1 ?a -all'])
    assert.equal(recs(v), 'manual', v);
  for (const v of ['v=spf1 all', 'v=spf1 include:_spf.google.com -all', 'v=spf1 a:mail.other.net -all'])
    assert.equal(recs(v), 'copy', v);
});

test('a domain with a website address but no mail record needs its mail sorted first', () => {
  const p = plan('example.com', [{ name: '@', type: 'A', value: '192.0.2.10' }, { name: '@', type: 'TXT', value: 'v=spf1 ip4:192.0.2.10 -all' }], []);
  const mx = p.items.find(i => i.implicit);
  assert.equal(mx?.action, 'manual');
  assert.equal(p.manual, 1);
  assert.ok(!plan('example.com', [{ name: '@', type: 'A', value: '192.0.2.10' }, { name: '@', type: 'MX', value: 'mx.example.net', priority: 10 }], []).items.some(i => i.implicit));
});

test('a broken zone file is refused, not half read', () => {
  assert.throws(() => parseZone('@ IN SOA a. b. ( 1 2 3 4 5\n@ IN A 1.2.3.4\n@ IN MX 10 mx.example.net.', 'example.com'), /never closed/);
  assert.throws(() => parseZone('@ IN TXT "open\n@ IN A 1.2.3.4', 'example.com'), /never closed/);
  assert.throws(() => parseZone('@ IN A 1.2.3.4 )', 'example.com'), /no "\("/);
});
