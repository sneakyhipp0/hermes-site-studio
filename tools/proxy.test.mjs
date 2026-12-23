// The preview answers only on its secret host name: pages, media, the picker, preflights and the hot-reload socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const T = 'a'.repeat(24), B = 'b'.repeat(24);
const PROXY = fileURLToPath(new URL('./proxy.mjs', import.meta.url));
const free = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const get = (port, host, path = '/', headers = {}, method = 'GET') => new Promise((ok, no) => http.request({ host: '127.0.0.1', port, path, method, headers: { host, ...headers } }, r => {
  let b = ''; r.on('data', c => { b += c; }); r.on('end', () => ok({ status: r.statusCode, body: b, headers: r.headers }));
}).on('error', no).end());
const upgrade = (port, host) => new Promise(ok => { const s = net.connect(port, '127.0.0.1', () => s.write(`GET /_next/hmr HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`)); s.once('data', d => { ok(String(d).split('\r\n')[0]); s.destroy(); }); });

test('local preview', async t => {
  const site = http.createServer((q, r) => { if (q.url === '/go') { r.writeHead(307, { location: '/there' }); return r.end(); } r.writeHead(200, { 'content-type': 'text/html' }); r.end('<head></head>unpublished'); });
  site.on('upgrade', (q, s) => s.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'));
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  const port = await free();
  const p = spawn(process.execPath, [PROXY, String(port), String(site.address().port)], { env: { ...process.env, STUDIO_HOSTS: `${T},${B}` } });
  t.after(() => { p.kill(); site.close(); });
  await new Promise(r => p.stdout.once('data', r));
  const mine = `${T}.localhost:${port}`;
  const ok = await get(port, mine, '/', { accept: 'text/html' });
  assert.equal(ok.status, 200); assert.match(ok.body, /unpublished/); assert.match(ok.body, /picker\.js/);
  assert.equal((await get(port, `${B}.localhost:${port}`)).status, 200);
  assert.equal((await get(port, mine, '/go')).headers.location, `http://${mine}/there`);
  assert.match(await upgrade(port, mine), /101/);
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'evil.example', `${'c'.repeat(24)}.localhost:${port}`, `${T}.localhost.evil.example`, `${T}.localhost:1`]) {
    for (const path of ['/', '/__site-studio/health', '/__site-studio/picker.js', '/__site-studio/media/a/b/c.png']) {
      const r = await get(port, host, path);
      assert.equal(r.status, 403, host + path); assert.equal(r.headers['access-control-allow-origin'], undefined);
    }
    assert.equal((await get(port, host, '/', { 'access-control-request-method': 'GET' }, 'OPTIONS')).status, 403);
    assert.match(await upgrade(port, host), /403/);
  }
});

test('refuses to start without a secret name', async () => {
  const p = spawn(process.execPath, [PROXY, '1', '2'], { env: { ...process.env, STUDIO_HOSTS: '' } });
  assert.equal(await new Promise(r => p.on('exit', r)), 2);
});
