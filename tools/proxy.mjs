// Site Studio preview proxy (local only, bound to 127.0.0.1).
//
//   node proxy.mjs <listenPort> <targetPort> [mediaRoot]
//       Local project: forwards to the project's dev server.
//   node proxy.mjs <listenPort> <https://origin> [mediaRoot] [connectIp]
//       Server project (e.g. WordPress staging): forwards to the origin, optionally
//       connecting straight to connectIp (e.g. over a private network, bypassing the CDN).
//
// Either way it removes the headers that forbid embedding (X-Frame-Options, CSP
// frame-ancestors) so the Studio page can show the preview, and injects the
// element picker / bug recorder. Real visitors never go through this.
//
// It answers ONLY on secret host names <token>.localhost given in the STUDIO_HOSTS
// environment variable (owner preview, bot replays), so other web pages open in the
// browser cannot read an unpublished site or borrow a session.
//
// Server mode extras, because the Studio's preview frame is sandboxed (opaque
// origin: the browser keeps no cookies or storage for it):
//   * cookies are kept HERE, in memory only, one jar per secret host, and
//     attached to upstream requests, so logging in, the cart and the product
//     customizer work;
//   * localStorage/sessionStorage/document.cookie get in-page stand-ins;
//   * absolute links to the origin are rewritten to this proxy.
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PICKER_PATH = '/__site-studio/picker.js';
const COOKIE_PATH = '/__site-studio/cookie';
const PICKER_FILE = fileURLToPath(new URL('./picker.js', import.meta.url));
const PICKER_TAG = `<script src="${PICKER_PATH}" async></script>`;

const args = process.argv.slice(2);
const listenPort = Number(args[0]);
const REMOTE = /^https?:\/\//i.test(args[1] || '') ? new URL(args[1]) : null;
const targetPort = REMOTE ? null : Number(args[1]);
// Optional: the project's bug-recordings folder, so the Studio can show replay frames and video.
const MEDIA_ROOT = args[2] ? path.resolve(args[2]) : null;
const CONNECT = REMOTE ? (args[3] || REMOTE.hostname) : null;
const HOST = '127.0.0.1';
const LOCAL = `http://${HOST}:${listenPort}`;
const TOKENS = new Set((process.env.STUDIO_HOSTS || '').split(',').map(x => x.trim()).filter(x => /^[a-z0-9]{24}$/.test(x)));
if (!TOKENS.size) { console.error('STUDIO_HOSTS is missing'); process.exit(2); }
// Which secret host a request came in on, or null.
function tokenOf(req) {
  const m = /^([a-z0-9]{24})\.localhost(?::(\d+))?$/.exec(String(req.headers.host || '').toLowerCase());
  return m && TOKENS.has(m[1]) && (!m[2] || Number(m[2]) === listenPort) ? m[1] : null;
}
const baseFor = token => `http://${token}.localhost:${listenPort}`;
const MEDIA_PREFIX = '/__site-studio/media/';
const MEDIA_TYPES = { '.png': 'image/png', '.webm': 'video/webm', '.json': 'application/json' };

function serveMedia(req, res) {
  let parts;
  try { parts = decodeURIComponent(req.url.split('?')[0].slice(MEDIA_PREFIX.length)).split('/'); }
  catch { res.writeHead(400); return res.end(); }
  const safe = MEDIA_ROOT && parts.length === 3 && parts.every(x => /^[A-Za-z0-9_.-]{1,80}$/.test(x) && x !== '..' && x !== '.');
  const file = safe ? path.join(MEDIA_ROOT, ...parts) : null;
  const type = file && MEDIA_TYPES[path.extname(file).toLowerCase()];
  if (!type || !file.startsWith(MEDIA_ROOT + path.sep)) { res.writeHead(404); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end(); }
    const base = { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'accept-ranges': 'bytes' };
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    const stream = opts => fs.createReadStream(file, opts).on('error', () => res.destroy()).pipe(res);
    if (m) {
      let start = m[1] ? Number(m[1]) : NaN, end = m[2] ? Number(m[2]) : NaN;
      if (isNaN(start) && !isNaN(end)) { start = Math.max(0, st.size - end); end = st.size - 1; }   // suffix range
      if (isNaN(start)) start = 0;
      if (isNaN(end) || end >= st.size) end = st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      return stream({ start, end });
    }
    res.writeHead(200, { ...base, 'content-length': st.size });
    stream();
  });
}

function cleanResponseHeaders(headers) {
  const h = { ...headers };
  delete h['x-frame-options'];
  delete h['content-security-policy'];
  delete h['content-security-policy-report-only'];
  // The sandboxed frame's origin is "null"; allow its font/script fetches.
  h['access-control-allow-origin'] = '*';
  return h;
}

function injectPicker(html) {
  if (html.includes(PICKER_PATH)) return html;
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, PICKER_TAG + '</head>') : html + PICKER_TAG;
}

// ------------------------------------------------------------ server mode
const jars = new Map();  // token -> Map(name -> { value, httpOnly })
const jarFor = token => { if (!jars.has(token)) jars.set(token, new Map()); return jars.get(token); };

function storeCookie(jar, line) {
  const [pair, ...attrs] = String(line).split(';');
  const i = pair.indexOf('=');
  if (i < 1) return;
  const name = pair.slice(0, i).trim();
  const value = pair.slice(i + 1).trim();
  let expired = false, httpOnly = false;
  for (const a of attrs) {
    const [k, v = ''] = a.split('=');
    const key = k.trim().toLowerCase();
    if (key === 'max-age' && Number(v) <= 0) expired = true;
    if (key === 'expires' && Date.parse(v.trim()) < Date.now()) expired = true;
    if (key === 'httponly') httpOnly = true;
  }
  if (expired || value === 'deleted') jar.delete(name);
  else jar.set(name, { value, httpOnly });
}

const cookieHeader = jar => [...jar].map(([k, v]) => `${k}=${v.value}`).join('; ');
const scriptCookies = jar => Object.fromEntries([...jar].filter(([, v]) => !v.httpOnly).map(([k, v]) => [k, v.value]));

function variants(local) {
  const o = REMOTE.origin, host = REMOTE.host;
  const localHost = local.replace(/^https?:\/\//, '');
  return [
    [o, local],
    [o.replace(/^https:/, 'http:'), local],
    [o.replace(/\//g, '\\/'), local.replace(/\//g, '\\/')],
    [encodeURIComponent(o), encodeURIComponent(local)],
    [`//${host}`, `//${localHost}`],
  ];
}
const toLocal = (text, local) => variants(local).reduce((t, [a, b]) => t.split(a).join(b), text);
const toRemote = (text, local) => variants(local).reduce((t, [a, b]) => t.split(b).join(a), text);

// In-page stand-ins for what the sandbox blocks. Runs before any site script.
function shimTag(jar) {
  const cookies = JSON.stringify(scriptCookies(jar)).replace(/</g, '\\u003c');
  return `<script>(function(){var C=${cookies};
function mem(){var d={};return{getItem:function(k){return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(i){var x=Object.keys(d)[i];return x===undefined?null:x},get length(){return Object.keys(d).length}}}
['localStorage','sessionStorage'].forEach(function(n){try{window[n].getItem('x')}catch(e){try{Object.defineProperty(window,n,{value:mem(),configurable:true})}catch(e2){}}});
try{document.cookie}catch(e){try{Object.defineProperty(document,'cookie',{configurable:true,get:function(){return Object.keys(C).map(function(k){return k+'='+C[k]}).join('; ')},set:function(v){v=String(v);var p=v.split(';')[0],i=p.indexOf('=');if(i<1)return;var k=p.slice(0,i).trim(),val=p.slice(i+1).trim(),ma=/max-age=(-?\\d+)/i.exec(v),ex=/expires=([^;]+)/i.exec(v);if((ma&&+ma[1]<=0)||(ex&&Date.parse(ex[1])<Date.now()))delete C[k];else C[k]=val;try{fetch('${COOKIE_PATH}',{method:'POST',body:v,keepalive:true})}catch(e3){}}})}catch(e4){}}
})();</script>`;
}

// Some servers send their certificate without the intermediate. Browsers fetch
// it themselves (AIA); Node does not. We fetch it once from the URL the
// certificate names, but only use it if it is a CA certificate SIGNED BY A ROOT
// THIS PC ALREADY TRUSTS, exactly as a browser would accept it. A fake server
// cannot get its own CA trusted this way. Chain + hostname checks stay on.
let agent = REMOTE ? new https.Agent({ keepAlive: true }) : null;
let chainFixed = false;
function fetchBuffer(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    mod.get(url, r => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error(`HTTP ${r.statusCode}`)); }
      const b = []; r.on('data', c => b.push(c)); r.on('end', () => resolve(Buffer.concat(b)));
    }).on('error', reject);
  });
}
async function fixChain() {
  if (chainFixed) return false;
  chainFixed = true;
  const cert = await new Promise((resolve, reject) => {
    const s = tls.connect({ host: CONNECT, port: Number(REMOTE.port) || 443, servername: REMOTE.hostname, rejectUnauthorized: false }, () => {
      const c = s.getPeerCertificate(true); s.end(); resolve(c);
    });
    s.on('error', reject);
  });
  const url = [].concat(cert.infoAccess?.['CA Issuers - URI'] || [])[0];
  if (!url || !/^https?:\/\//.test(url)) return false;
  const inter = new X509Certificate(await fetchBuffer(url));
  // Windows' own trust store too: newer roots (e.g. Let's Encrypt "Root YE") are
  // trusted by Windows before Node's bundled list catches up.
  let system = [];
  try { system = tls.getCACertificates('system'); } catch { /* older Node */ }
  const roots = [...tls.rootCertificates, ...system];
  const now = Date.now();
  const signedByTrustedRoot = roots.some(pem => {
    try {
      const root = new X509Certificate(pem);
      // Issuer name matches a trusted root AND that root's key really signed it.
      // (Not checkIssued(): it also compares key-id metadata, which differs when
      // the OS holds a re-issued copy of the same root key.)
      return root.subject === inter.issuer && root.ca && inter.verify(root.publicKey);
    } catch { return false; }
  });
  if (!inter.ca || !signedByTrustedRoot || Date.parse(inter.validTo) < now || Date.parse(inter.validFrom) > now) {
    console.error('refused intermediate from', url, '(not a valid CA signed by a trusted root)');
    return false;
  }
  agent = new https.Agent({ keepAlive: true, ca: [...roots, inter.toString()] });
  console.log('added intermediate certificate from', url, '-', inter.subject.replace(/\n/g, ', '));
  return true;
}

const TEXT_TYPES = /text\/|javascript|json|xml|svg|x-www-form-urlencoded/i;

function remoteRequest(req, res, token) {
  const jar = jarFor(token);
  const local = baseFor(token);
  const headers = { ...req.headers, host: REMOTE.host, 'accept-encoding': 'identity' };
  delete headers.cookie;
  if (headers.origin) headers.origin = REMOTE.origin;
  if (headers.referer) headers.referer = toRemote(headers.referer, local);
  delete headers['if-none-match'];
  delete headers['if-modified-since'];
  for (const k of Object.keys(headers)) if (k.startsWith('sec-fetch-')) delete headers[k];
  const jarCookies = cookieHeader(jar);
  if (jarCookies) headers.cookie = jarCookies;

  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    let body = Buffer.concat(chunks);
    // Form/JSON posts can carry preview URLs (redirect_to etc.): point them back at the origin.
    if (body.length && TEXT_TYPES.test(req.headers['content-type'] || '')) body = Buffer.from(toRemote(body.toString('utf8'), local), 'utf8');
    if (body.length) headers['content-length'] = String(body.length); else delete headers['content-length'];
    delete headers['transfer-encoding'];
    const send = () => https.request({
      host: CONNECT, port: REMOTE.port || 443, servername: REMOTE.hostname, method: req.method,
      path: toRemote(req.url, local), headers, agent,
    }, upRes => {
      for (const line of [].concat(upRes.headers['set-cookie'] || [])) storeCookie(jar, line);
      const out = cleanResponseHeaders(upRes.headers);
      delete out['set-cookie'];
      delete out['strict-transport-security'];
      if (out.location) {
        out.location = toLocal(String(out.location), local);
        // Never follow a redirect off the previewed site (e.g. to the live shop).
        let dest = null;
        try { dest = new URL(out.location, local + req.url); } catch { /* malformed */ }
        if (!dest || dest.origin !== new URL(local).origin) {
          upRes.resume();
          res.writeHead(409, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(`<!doctype html><body style="font:14px system-ui;padding:2rem;color:#444">Studio stopped a redirect that leaves the staging preview: <code>${String(out.location).replace(/[<&"]/g, c => ({ '<': '&lt;', '&': '&amp;', '"': '&quot;' })[c])}</code>. Open it in your own browser if you meant to go there.</body>`);
        }
      }
      if (process.env.STUDIO_PROXY_LOG) console.log(new Date().toISOString(), req.method, upRes.statusCode, req.url.slice(0, 120));
      const type = upRes.headers['content-type'] || '';
      if (!TEXT_TYPES.test(type) || upRes.headers['content-encoding']) {
        res.writeHead(upRes.statusCode || 502, out);
        return upRes.pipe(res);
      }
      const parts = [];
      upRes.on('data', c => parts.push(c));
      upRes.on('end', () => {
        let text = toLocal(Buffer.concat(parts).toString('utf8'), local);
        if (/text\/html/i.test(type)) {
          const shim = shimTag(jar);
          text = /<head[^>]*>/i.test(text) ? text.replace(/<head[^>]*>/i, m => m + shim) : shim + text;
          text = injectPicker(text);
          out['cache-control'] = 'no-store';
        }
        const buf = Buffer.from(text, 'utf8');
        delete out['transfer-encoding'];
        delete out.etag;
        out['content-length'] = String(buf.length);
        res.writeHead(upRes.statusCode || 200, out);
        res.end(buf);
      });
      upRes.on('error', () => res.destroy());
    });
    const fail = err => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><body style="font:14px system-ui;padding:2rem;color:#666">Could not reach ${REMOTE.host} (${String(err.message).replace(/</g, '&lt;')}).</body>`);
    };
    const go = retry => {
      const up = send();
      up.setTimeout(60000, () => up.destroy(new Error('timeout')));
      up.on('error', err => {
        if (retry && /UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|unable to verify the first certificate|unable to get issuer/i.test(`${err.code} ${err.message}`)) {
          fixChain().then(ok => (ok ? go(false) : fail(err)), () => fail(err));
        } else fail(err);
      });
      up.end(body.length ? body : undefined);
    };
    go(true);
  });
}

// ------------------------------------------------------------- local mode
function localRequestHeaders(headers) {
  const h = { ...headers, host: `${HOST}:${targetPort}` };
  // A sandboxed frame has an opaque origin ("null"), so the dev server treats it
  // as cross-origin and refuses dev resources and the hot-reload socket. It
  // rejects even a 127.0.0.1 Origin it wasn't told about, but allows requests
  // with no Origin/Referer/Sec-Fetch-*, so drop them all.
  delete h.origin;
  delete h.referer;
  for (const k of Object.keys(h)) if (k.startsWith('sec-fetch-')) delete h[k];
  return h;
}

function localRequest(req, res, token) {
  const wantsHtml = req.method === 'GET' && /text\/html/.test(req.headers.accept || '');
  const headers = localRequestHeaders(req.headers);
  if (wantsHtml) {
    // Uncompressed and never a 304, so the picker can be added to the page.
    headers['accept-encoding'] = 'identity';
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  }
  const up = http.request({ host: HOST, port: targetPort, method: req.method, path: req.url, headers }, upRes => {
    if (process.env.STUDIO_PROXY_LOG) console.log(new Date().toISOString(), req.method, upRes.statusCode, req.url.slice(0, 120));
    const out = cleanResponseHeaders(upRes.headers);
    if (out.location) {
      // Redirects stay inside the preview: the dev server's own address maps to
      // this proxy; anything else (e.g. production) is stopped, not followed.
      let dest = null;
      // Resolve relative redirects against the full request URL (not the server root).
      try { dest = new URL(String(out.location), `http://${HOST}:${targetPort}${req.url}`); } catch { /* malformed */ }
      if (dest && (dest.origin === `http://${HOST}:${targetPort}` || dest.origin === `http://localhost:${targetPort}`)) {
        out.location = baseFor(token) + dest.pathname + dest.search + dest.hash;
      } else if (!dest || dest.origin !== baseFor(token)) {
        upRes.resume();
        res.writeHead(409, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(`<!doctype html><body style="font:14px system-ui;padding:2rem;color:#444">Studio stopped a redirect that leaves the preview: <code>${String(out.location).replace(/[<&"]/g, c => ({ '<': '&lt;', '&': '&amp;', '"': '&quot;' })[c])}</code>.</body>`);
      }
    }
    const isHtml = wantsHtml && /text\/html/.test(upRes.headers['content-type'] || '') && !upRes.headers['content-encoding'];
    if (!isHtml) {
      res.writeHead(upRes.statusCode || 502, out);
      upRes.pipe(res);
      return;
    }
    const chunks = [];
    upRes.on('data', c => chunks.push(c));
    upRes.on('end', () => {
      const body = Buffer.from(injectPicker(Buffer.concat(chunks).toString('utf8')), 'utf8');
      delete out['transfer-encoding'];
      delete out.etag;
      out['content-length'] = String(body.length);
      out['cache-control'] = 'no-store';
      res.writeHead(upRes.statusCode || 200, out);
      res.end(body);
    });
    upRes.on('error', () => res.destroy());
  });
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><body style="font:14px system-ui;padding:2rem;color:#666">Preview server is starting or stopped&hellip;</body>');
  });
  req.pipe(up);
}

// ------------------------------------------------------------------ server
const server = http.createServer((req, res) => {
  try { route(req, res); } catch (e) {
    console.error('request error', e && e.message);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

function route(req, res) {
  const token = tokenOf(req);
  if (!token) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('Forbidden'); }
  if (req.url === '/__site-studio/health') { res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); return res.end('ok'); }
  // Answer CORS preflights for the "null"-origin frame.
  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
      'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
      'access-control-max-age': '600',
    });
    return res.end();
  }
  if (req.method === 'GET' && req.url.startsWith(MEDIA_PREFIX)) return serveMedia(req, res);
  // The element picker lives only in this local preview, served from the Studio's tools folder.
  if (req.method === 'GET' && req.url.split('?')[0] === PICKER_PATH) {
    fs.readFile(PICKER_FILE, (err, buf) => {
      res.writeHead(err ? 404 : 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      res.end(err ? '' : buf);
    });
    return;
  }
  if (REMOTE && req.method === 'POST' && req.url === COOKIE_PATH) {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 8192) req.destroy(); });
    req.on('end', () => { storeCookie(jarFor(token), b); res.writeHead(204, { 'access-control-allow-origin': '*' }); res.end(); });
    return;
  }
  return REMOTE ? remoteRequest(req, res, token) : localRequest(req, res, token);
}

if (!REMOTE) {
  server.on('upgrade', (req, socket, head) => {
    if (!tokenOf(req)) return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    const up = net.connect(targetPort, HOST, () => {
      const headers = localRequestHeaders(req.headers);
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(headers)) for (const val of [].concat(v)) raw += `${k}: ${val}\r\n`;
      up.write(raw + '\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
}

server.listen(listenPort, HOST, () => console.log(`proxy ${LOCAL} -> ${REMOTE ? `${REMOTE.origin} via ${CONNECT}` : `${HOST}:${targetPort}`}`));
