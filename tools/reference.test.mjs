// node --test reference.test.mjs
// Local servers stand in for websites: 127.0.0.1 plays a public site, "localhost" plays a
// private address that must never be reached, whatever the page or its redirects try.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { checkUrl, galleryLinks, hooks, isPhp, measureSite } from './reference.mjs';

const privateHits = [];
const robotsHits = [];
const phpHits = [];
const servers = [];
let A, B, C, D, R;
const listen = handler => new Promise(res => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => { servers.push(s); res(s.address().port); }); });
const html = (r, body) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end(`<!doctype html><html><body>${body}</body></html>`); };

before(async () => {
  B = await listen((q, r) => { privateHits.push(q.url); r.end('secret'); });
  const priv = p => `http://localhost:${B}${p}`;
  A = await listen((q, r) => {
    const u = q.url;
    if (u === '/robots.txt') { robotsHits.push(u); return r.end('User-agent: *\nDisallow: /\n'); }
    if (/\.php/i.test(u)) { phpHits.push(u); return html(r, 'php'); }
    if (u === '/to-php') { r.writeHead(302, { location: '/contact.php' }); return r.end(); }
    if (u === '/php-img') return html(r, '<h1>P</h1><img src="/logo.php" width="300" height="200"><img src="/a%2ephp" width="10" height="10">');
    if (u === '/start') { r.writeHead(302, { location: priv('/secret') }); return r.end(); }
    if (u === '/hop') { r.writeHead(301, { location: '/final' }); return r.end(); }
    if (u === '/to-private-path') { r.writeHead(302, { location: '/private' }); return r.end(); }
    if (u === '/redir-img') { r.writeHead(302, { location: priv('/img2') }); return r.end(); }
    if (u === '/final' || u === '/private') return html(r, '<header><nav><a href="/">Home</a></nav></header><h1>Hello</h1>');
    if (u === '/page') return html(r, `<h1 style="text-transform:uppercase">Page</h1>
      <img src="${priv('/img')}" width="300" height="200"><img src="/redir-img" width="300" height="200">
      <iframe src="${priv('/frame')}"></iframe>
      <script>fetch('${priv('/xhr')}').catch(() => {}); new Image().src = '${priv('/beacon')}';</script>`);
    if (u === '/webrtc') return html(r, `<h1>Call</h1><script>
      const go = PC => { try { const pc = new PC({ iceServers: [{ urls: 'stun:127.0.0.2:${A}' }, { urls: 'turn:127.0.0.2:${A}?transport=udp', username: 'u', credential: 'p' }] }); pc.createDataChannel('x'); pc.createOffer().then(o => pc.setLocalDescription(o)); } catch {} };
      go(window.RTCPeerConnection);
      const f = document.createElement('iframe'); document.body.appendChild(f); go(f.contentWindow.RTCPeerConnection);
      go(f.contentWindow.webkitRTCPeerConnection);
    </script>`);
    if (u === '/rebind-page') return html(r, `<h1>Page</h1><img src="http://rebind-img.test:${A}/img" width="300" height="200">`);
    if (u === '/gallery') return html(r, `<a href="http://127.0.0.1:${C}/">one</a><a href="${priv('/listed')}">bad</a><a href="https://twitter.com/x">social</a>`);
    r.writeHead(404); r.end();
  });
  C = await listen((q, r) => (q.url === '/robots.txt' ? (r.writeHead(503), r.end()) : html(r, '<h1>C</h1>')));
  D = await listen((q, r) => (q.url === '/robots.txt' ? (r.writeHead(302, { location: priv('/robots.txt') }), r.end()) : html(r, '<h1>D</h1>')));
  // A second "private" server on another loopback address, same port as A: a rebinding
  // name first says 127.0.0.1 (public here), then 127.0.0.2 (private here).
  R = await new Promise((res, rej) => { const s = http.createServer((q, r) => { privateHits.push('R' + q.url); r.end('<h1>R</h1>'); }); s.on('error', rej); s.listen(A, '127.0.0.2', () => { servers.push(s); res(A); }); });
  hooks.privateIp = ip => ip !== '127.0.0.1';
  const asked = new Map();
  hooks.resolve = async h => {
    const n = (asked.get(h) ?? 0) + 1; asked.set(h, n);
    if (h === 'pub.test') return ['127.0.0.1'];
    if (h.startsWith('rebind')) return [n === 1 ? '127.0.0.1' : '127.0.0.2'];
    return ['203.0.113.9']; // anything else: pretend public but unreachable
  };
});
after(() => { for (const s of servers) s.close(); });

const out = () => fs.mkdtempSync(path.join(os.tmpdir(), 'refshot-'));
const pub = p => `http://127.0.0.1:${A}${p}`;

test('a pasted private or local address is refused before anything is fetched', async () => {
  await assert.rejects(checkUrl(`http://localhost:${B}/`), /Only public websites/);
  await assert.rejects(checkUrl('file:///C:/Windows/win.ini'), /Only http and https/);
  await assert.rejects(checkUrl('http://user:pw@127.0.0.1/'), /username or password/);
  assert.deepEqual(privateHits, []);
});

test('a page that redirects to a private address is refused and the private server is never reached', async () => {
  await assert.rejects(measureSite(pub('/start'), out()), /Only public websites/);
  assert.deepEqual(privateHits, []);
});

test('public redirects are followed, and the page\'s own private images, frames and requests are blocked', async () => {
  const s = await measureSite(pub('/hop'), out());
  assert.equal(s.url, pub('/final'));
  const page = await measureSite(pub('/page'), out());
  assert.equal(page.fonts.headingUpper, true);
  assert.deepEqual(privateHits, [], 'nothing reached the private server');
});

test('robots.txt is not read: the owner decides which websites Studio reads', async () => {
  assert.equal((await measureSite(pub('/private'), out())).url, pub('/private'));
  await measureSite(`http://127.0.0.1:${C}/`, out());
  await measureSite(`http://127.0.0.1:${D}/`, out());
  assert.deepEqual(robotsHits, [], 'robots.txt was never requested');
  assert.deepEqual(privateHits, []);
});

test('no request is ever sent to a .php address: not the page, its redirects or its pictures', async () => {
  await assert.rejects(measureSite(pub('/contact.php'), out()), /\.php/);
  await assert.rejects(measureSite(pub('/to-php'), out()), /\.php/);
  await measureSite(pub('/php-img'), out());
  assert.deepEqual(phpHits, []);
  for (const p of ['/a.php', '/a.PHP5', '/a%2ephp', '/a.php/x', '/a.php;y', '/contact%2ephp/%FF', '/contact.php%2F%FF', '/a%252ephp']) assert.ok(isPhp(new URL('http://x.test' + p)), p);
  for (const p of ['/', '/php-guide', '/a.php.html']) assert.equal(isPhp(new URL('http://x.test' + p)), false, p);
});

test('DNS rebinding: a name that turns private after the first check is never connected to', async () => {
  // The site itself: passes the first check, then its page connection is refused.
  await assert.rejects(measureSite(`http://rebind-site.test:${A}/final`, out()));
  // An image on a public page whose name turns private.
  const s = await measureSite(pub('/rebind-page'), out());
  assert.equal(s.url, pub('/rebind-page'));
  assert.deepEqual(privateHits, [], 'the rebinding target was never reached');
});

test('WebRTC cannot reach a private address (no packets arrive at a private STUN/TURN server)', async () => {
  const udp = dgram.createSocket('udp4');
  const packets = [];
  await new Promise(res => udp.bind(A, '127.0.0.2', res));
  udp.on('message', (m, from) => packets.push(`${from.address}:${from.port} ${m.length}b`));
  try {
    await measureSite(pub('/webrtc'), out());
    await new Promise(r => setTimeout(r, 1500));
  } finally { udp.close(); }
  assert.deepEqual(packets, []);
});

test('galleries list only public outside websites', async () => {
  const g = await galleryLinks(pub('/gallery'));
  assert.ok(!g.links.some(l => /localhost|twitter/.test(l.url)), JSON.stringify(g.links));
  assert.deepEqual(privateHits, []);
});
