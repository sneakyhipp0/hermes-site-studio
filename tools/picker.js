// Site Studio element picker. Injected by tools/proxy.mjs into the LOCAL
// preview only (never the real site). Talks to the Studio page through
// postMessage; the Studio checks event.source, so only this frame is heard.
(() => {
  if (window.parent === window || window.__siteStudioPicker) return;
  window.__siteStudioPicker = true;

  const TAG = 'site-studio-picker';
  const RED = '#e5484d', GREEN = '#2da44e';
  let picking = false, multi = false, stay = false, hover = null, marks = [], changes = [], focus = null, ui = null;

  const send = msg => window.parent.postMessage({ source: TAG, ...msg }, '*');

  // ---------------------------------------------------------------- overlay
  function mount() {
    if (ui && ui.host.isConnected) return ui;
    const host = document.createElement('div');
    host.setAttribute('data-site-studio', '');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      .box{position:fixed;box-sizing:border-box;border:2px solid ${RED};background:rgba(229,72,77,.08);border-radius:2px}
      .mark{position:fixed;box-sizing:border-box;border:2px dashed ${RED};border-radius:2px}
      .tag{position:fixed;font:600 11px/1.4 system-ui,sans-serif;color:#fff;background:${RED};padding:1px 6px;border-radius:3px;white-space:nowrap;max-width:60vw;overflow:hidden;text-overflow:ellipsis}
      .num{position:fixed;font:700 11px/18px system-ui,sans-serif;color:#fff;background:${RED};min-width:18px;height:18px;text-align:center;border-radius:9px;padding:0 4px;box-sizing:border-box}
      .chg{position:fixed;box-sizing:border-box;border:2px solid ${GREEN};background:rgba(45,164,78,.10);border-radius:3px;box-shadow:0 0 0 2px rgba(45,164,78,.25)}
      .chg.dim{opacity:.35;box-shadow:none}
      .chg.on{border-width:3px;background:rgba(45,164,78,.16);box-shadow:0 0 0 4px rgba(45,164,78,.35),0 0 18px rgba(45,164,78,.55)}
      .chgtag.dim{opacity:.45}
      .chgtag{position:fixed;font:600 10px/1.4 system-ui,sans-serif;color:#fff;background:${GREEN};padding:0 5px;border-radius:3px;white-space:nowrap;max-width:40vw;overflow:hidden;text-overflow:ellipsis}
    </style><div id="changes"></div><div id="marks"></div><div id="hover" hidden><div class="box"></div><div class="tag"></div></div>`;
    document.documentElement.appendChild(host);
    ui = { host, root, marks: root.getElementById('marks'), changes: root.getElementById('changes'), hover: root.getElementById('hover') };
    return ui;
  }

  const place = (el, r) => Object.assign(el.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });

  function drawHover() {
    const u = mount();
    if (!picking || !hover || !hover.isConnected) { u.hover.hidden = true; return; }
    const r = hover.getBoundingClientRect();
    u.hover.hidden = false;
    place(u.hover.firstElementChild, r);
    const tag = u.hover.lastElementChild;
    tag.textContent = `${describe(hover)} · ${Math.round(r.width)}×${Math.round(r.height)}`;
    tag.style.left = Math.max(0, r.left) + 'px';
    tag.style.top = (r.top > 20 ? r.top - 20 : r.bottom + 2) + 'px';
  }

  function drawMarks() {
    if (!marks.length && !ui) return;
    const u = mount();
    u.marks.textContent = '';
    for (const m of marks) {
      let el = null;
      try { el = document.querySelector(m.selector); } catch { /* bad selector */ }
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const box = document.createElement('div'); box.className = 'mark'; place(box, r);
      const num = document.createElement('div'); num.className = 'num'; num.textContent = m.n;
      num.style.left = Math.max(0, r.left - 9) + 'px'; num.style.top = Math.max(0, r.top - 9) + 'px';
      u.marks.append(box, num);
    }
  }

  // What an edit changed (from the Studio's sidebar): green outlines with a short label.
  function drawChanges() {
    if (!changes.length && !ui) return;
    const u = mount();
    u.changes.textContent = '';
    const seen = [];
    changes.forEach((c, i) => {
      const el = findChange(c);
      seen[i] = !!el;
      if (!el) return;
      const r = el.getBoundingClientRect();
      // one change picked out (stepping through them in the sidebar): it stands out, the others fade
      const cls = focus === null ? '' : focus === i ? ' on' : ' dim';
      const box = document.createElement('div'); box.className = 'chg' + cls; place(box, { left: r.left - 3, top: r.top - 3, width: r.width + 6, height: r.height + 6 });
      u.changes.append(box);
      const text = changes.length > 1 ? `${i + 1}. ${c.label || ''}`.trim() : c.label || '';  // numbered like the sidebar's "2 of 5"
      if (!text) return;
      const tag = document.createElement('div'); tag.className = 'chgtag' + cls; tag.textContent = text;
      tag.style.left = Math.max(0, r.left - 3) + 'px'; tag.style.top = (r.top > 16 ? r.top - 17 : r.bottom + 4) + 'px';
      u.changes.append(tag);
    });
    reportSeen(seen);
  }
  // the element a change is on, if it is on the page now and takes up room (not hidden, e.g. in a closed menu)
  function findChange(c) {
    let el = null;
    try { el = document.querySelector(c.selector); } catch { /* bad selector */ }
    if (!el) return null;
    // another element in that place now (a later edit added one before it): not this change
    if (typeof c.fp === 'string' && fingerprint(el) !== c.fp) return null;
    const r = el.getBoundingClientRect();
    return r.width || r.height ? el : null;
  }
  // what an element shows, made the same way as tools/pagemap.mjs makes it
  function fingerprint(el) {
    const clip = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);
    return JSON.stringify([el.tagName.toLowerCase(), clip(el.textContent, 80), clip(el.getAttribute('aria-label') || el.getAttribute('alt') || '', 80),
      (el.getAttribute('src') || '').slice(0, 200)]);
  }
  // which changes can be seen; sent again whenever that changes (another width, a menu opened), without scrolling
  let seenSent = '';
  function reportSeen(seen) {
    const key = JSON.stringify([seen, focus]);
    if (!changes.length || key === seenSent) return;
    seenSent = key;
    send({ type: 'changes-shown', found: seen.filter(Boolean).length, total: changes.length, seen, at: focus });
  }
  // `at`: the one to bring into view and pick out (stepping through them), or none: the first one found
  function showChanges(list, at) {
    changes = Array.isArray(list) ? list.filter(c => c && typeof c.selector === 'string').slice(0, 20) : [];
    focus = Number.isInteger(at) && at >= 0 && at < changes.length ? at : null;
    const seen = changes.map(c => !!findChange(c));
    const target = focus !== null ? (seen[focus] ? focus : -1) : seen.indexOf(true);
    if (target >= 0) findChange(changes[target]).scrollIntoView({ block: 'center', behavior: 'smooth' });
    redraw();
    seenSent = '';
    reportSeen(seen);
  }

  let raf = 0;
  const redraw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => { drawChanges(); drawMarks(); drawHover(); }); };
  addEventListener('scroll', redraw, true);
  addEventListener('resize', redraw);
  new MutationObserver(() => { if (marks.length || changes.length) redraw(); }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'open'] });

  // ------------------------------------------------------------ describing
  const clip = (s, n) => (s || '').replace(/\s+/g, ' ').trim().slice(0, n);

  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const name = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') ||
      (el.tagName === 'INPUT' ? el.getAttribute('placeholder') || el.getAttribute('name') : '') || clip(el.innerText, 48);
    const kind = { a: 'link', button: 'button', img: 'image', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading',
      p: 'text', li: 'list item', ul: 'list', ol: 'list', input: 'field', textarea: 'field', select: 'field', section: 'section',
      header: 'header', footer: 'footer', nav: 'nav', form: 'form', svg: 'icon', label: 'label' }[tag] || tag;
    return name ? `${kind} "${clip(name, 48)}"` : kind;
  }

  function selectorFor(el) {
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && document.querySelectorAll('#' + el.id).length === 1) return '#' + el.id;
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      if (n !== el && n.id && /^[A-Za-z][\w-]*$/.test(n.id) && document.querySelectorAll('#' + n.id).length === 1) { parts.unshift('#' + n.id); break; }
      let part = n.tagName.toLowerCase();
      const sibs = n.parentElement ? [...n.parentElement.children].filter(c => c.tagName === n.tagName) : [];
      if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(n) + 1})`;
      parts.unshift(part);
    }
    return parts.join(' > ');
  }

  function landmark(el) {
    const sec = el.closest('section,header,footer,nav,main,aside,form,article');
    if (!sec) return '';
    const kind = sec.tagName.toLowerCase();
    const label = sec.getAttribute('aria-label') || sec.id ||
      clip(sec.querySelector('h1,h2,h3')?.innerText, 60);
    return label ? `${kind} "${label}"` : kind;
  }

  const STYLE_KEYS = ['display', 'position', 'width', 'height', 'margin', 'padding', 'gap', 'font-family', 'font-size',
    'font-weight', 'line-height', 'letter-spacing', 'text-align', 'text-transform', 'color', 'background-color',
    'background-image', 'border', 'border-radius', 'box-shadow', 'opacity'];

  function info(el) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const styles = {};
    for (const k of STYLE_KEYS) {
      const v = cs.getPropertyValue(k);
      if (v && v !== 'none' && v !== 'normal' && v !== '0px' && v !== 'auto' && v !== 'rgba(0, 0, 0, 0)') styles[k] = clip(v, 160);
    }
    let html = el.outerHTML;
    if (html.length > 1500) html = html.slice(0, 1500) + ' …';
    // The element's OWN text (not its children's) is the best clue for finding it in the source.
    const own = clip([...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' '), 120);
    return {
      selector: selectorFor(el),
      label: describe(el),
      tag: el.tagName.toLowerCase(),
      text: clip(el.innerText, 300),
      ownText: own,
      src: el.getAttribute('src') || el.querySelector?.('img')?.getAttribute('src') || '',
      href: el.getAttribute('href') || '',
      landmark: landmark(el),
      html,
      styles,
      rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), w: Math.round(r.width), h: Math.round(r.height) },
      viewport: { w: innerWidth, h: innerHeight },
      path: location.pathname
    };
  }

  // ------------------------------------------------------------- picking
  const ours = el => !!(el && el.closest && el.closest('[data-site-studio]'));

  function setPicking(on, keepMulti) {
    picking = !!on;
    if (!keepMulti) multi = false;
    document.documentElement.style.cursor = picking ? 'crosshair' : '';
    if (!picking) hover = null;
    drawHover();
  }

  const block = e => { if (picking) { e.preventDefault(); e.stopImmediatePropagation(); } };
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick', 'contextmenu', 'submit']) addEventListener(t, block, true);

  addEventListener('mousemove', e => {
    if (!picking) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el && !ours(el) && el !== hover) { hover = el; drawHover(); }
  }, true);

  addEventListener('click', e => {
    if (!picking) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const el = hover || document.elementFromPoint(e.clientX, e.clientY);
    if (!el || ours(el)) return;
    send({ type: 'picked', element: info(el) });
    if (!e.shiftKey && !stay) { setPicking(false); send({ type: 'pick-ended' }); }
  }, true);

  addEventListener('keydown', e => {
    if (!picking) return;
    if (e.key === 'Escape') { e.preventDefault(); setPicking(false); send({ type: 'pick-ended' }); }
    else if (e.key === 'ArrowUp' && hover?.parentElement && hover.parentElement !== document.documentElement) { e.preventDefault(); hover = hover.parentElement; drawHover(); }
    else if (e.key === 'ArrowDown' && hover?.firstElementChild) { e.preventDefault(); hover = hover.firstElementChild; drawHover(); }
  }, true);

  // ------------------------------------------------------------- recording
  // Steps go to the Studio page as they happen (it keeps the recording, so a
  // full page load in the middle of it loses nothing). Values typed into
  // password or card fields are never sent.
  let recording = false;
  const pending = new Map();      // element -> timer for debounced typing
  let scrollTimer = 0, scrollTarget = null;

  const step = s => {
    if (!recording) return;
    if (s.type !== 'input' && s.type !== 'scroll') flushAll();   // keep typing in order with what follows it
    send({ type: 'rec-step', step: { ...s, at: Date.now(), path: location.pathname + location.search } });
  };
  // Only scrolls the owner caused count (not scroll resets from page changes).
  let lastIntent = 0;
  for (const t of ['wheel', 'touchmove', 'pointerdown']) addEventListener(t, () => { lastIntent = Date.now(); }, { capture: true, passive: true });
  addEventListener('keydown', e => { if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key) && !isText(e.target)) lastIntent = Date.now(); }, true);

  function fieldSelector(el) {
    const name = el.getAttribute('name');
    if (name && /^[\w\-\[\].:]+$/.test(name)) {
      const sel = `${el.tagName.toLowerCase()}[name="${name}"]`;
      try { if (document.querySelectorAll(sel).length === 1) return sel; } catch { /* fall through */ }
    }
    return selectorFor(el);
  }
  const fieldLabel = el => {
    const lab = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    const wrap = el.closest('label');
    const labText = l => l && clip((l.innerText || '').split(/\r?\n/)[0].replace(/\*$/, ''), 40);
    const name = el.getAttribute('aria-label') || labText(lab) || labText(wrap) || el.getAttribute('placeholder') || el.getAttribute('name') || el.type || 'field';
    return `field "${clip(name, 40)}"`;
  };
  // Once a field looks sensitive it STAYS masked (a "show password" toggle that
  // switches it to type=text must not reveal it). Checked on focus, on every
  // keystroke and when the value is recorded.
  const sensitiveKind = new WeakMap();
  const masked = el => {
    if (!el || el.nodeType !== 1) return '';
    if (sensitiveKind.has(el)) return sensitiveKind.get(el);
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).filter(Boolean);
    const nm = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'),
      el.getAttribute('data-elements-stable-field-name')].join(' ').toLowerCase();
    let kind = '';
    if ((el.getAttribute('type') || '').toLowerCase() === 'password' || ac.some(t => /^(current-password|new-password|one-time-code)$/.test(t))
      || /pass(word|wd|code)|\bpwd\b|\botp\b|one.?time|\bpin\b/.test(nm)) kind = 'password';
    else if (ac.some(t => t.startsWith('cc-')) || /card|ccnum|cc.?num|cc.?exp|cvc|cvv|\bcsc\b|security.?code|expir/.test(nm)) kind = 'card';
    if (kind) sensitiveKind.set(el, kind);
    return kind;
  };
  addEventListener('focusin', e => { if (recording) masked(e.target); }, true);
  const isText = el => el && ((el.tagName === 'INPUT' && !/^(checkbox|radio|file|submit|button|reset|image|range|color)$/i.test(el.type)) || el.tagName === 'TEXTAREA' || el.isContentEditable);

  function flushTyping(el) {
    const t = pending.get(el);
    if (t === undefined) return;
    clearTimeout(t); pending.delete(el);
    const m = masked(el);
    step({ type: 'input', selector: fieldSelector(el), label: fieldLabel(el), ...(m ? { masked: m } : { value: el.isContentEditable ? el.innerText : el.value }) });
  }
  const flushAll = () => { for (const el of [...pending.keys()]) flushTyping(el); };

  addEventListener('click', e => {
    if (!recording || picking) return;
    const raw = e.target;
    if (!raw || raw.nodeType !== 1 || ours(raw)) return;
    if (isText(raw) || /^(SELECT|OPTION)$/.test(raw.tagName) || (raw.tagName === 'INPUT' && /^(checkbox|radio|file)$/i.test(raw.type))) return;
    flushAll();
    const el = raw.closest('a,button,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[onclick]') || raw;
    const r = el.getBoundingClientRect();
    step({ type: 'click', selector: selectorFor(el), label: describe(el), text: clip(el.innerText || el.getAttribute('aria-label') || '', 60),
      fx: r.width ? (e.clientX - r.left) / r.width : 0.5, fy: r.height ? (e.clientY - r.top) / r.height : 0.5 });
  }, true);

  addEventListener('input', e => {
    const el = e.target;
    if (!recording || !isText(el)) return;
    masked(el);   // decide sensitivity now, before any type toggle
    clearTimeout(pending.get(el));
    pending.set(el, setTimeout(() => flushTyping(el), 700));
  }, true);
  addEventListener('blur', e => { if (recording && pending.has(e.target)) flushTyping(e.target); }, true);

  addEventListener('change', e => {
    const el = e.target;
    if (!recording || !el || ours(el)) return;
    if (el.tagName === 'SELECT') {
      const m = masked(el);
      step({ type: 'select', selector: fieldSelector(el), label: fieldLabel(el), ...(m ? { masked: m } : { value: el.value }) });
    }
    else if (el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type)) step({ type: 'check', selector: fieldSelector(el), label: fieldLabel(el), checked: el.checked });
    else if (el.tagName === 'INPUT' && el.type === 'file') step({ type: 'upload', selector: fieldSelector(el), label: fieldLabel(el), files: [...(el.files || [])].map(f => f.name).join(', ') });
    else if (isText(el)) flushTyping(el);
  }, true);

  addEventListener('keydown', e => {
    if (!recording || picking) return;
    const special = ['Enter', 'Escape', 'Tab'].includes(e.key) || (!isText(e.target) && /^(Arrow\w+| )$/.test(e.key));
    if (!special) return;
    if (isText(e.target)) flushTyping(e.target);
    step({ type: 'key', key: e.key === ' ' ? 'Space' : (e.shiftKey && e.key === 'Tab' ? 'Shift+Tab' : e.key) });
  }, true);

  addEventListener('scroll', e => {
    if (!recording || Date.now() - lastIntent > 1200) return;
    scrollTarget = e.target === document || e.target === document.documentElement || e.target === document.body ? null : e.target;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      const el = scrollTarget;
      if (el && !el.isConnected) return;
      if (el && el.nodeType === 1 && !ours(el)) step({ type: 'scroll', selector: selectorFor(el), label: describe(el), x: Math.round(el.scrollLeft), y: Math.round(el.scrollTop) });
      else step({ type: 'scroll', x: Math.round(scrollX), y: Math.round(scrollY) });
    }, 350);
  }, true);

  // In-app navigation (no page load): report the new path.
  for (const fn of ['pushState', 'replaceState']) {
    const orig = history[fn];
    history[fn] = function (...args) {
      const before = location.pathname + location.search;
      const out = orig.apply(this, args);
      const now = location.pathname + location.search;
      if (recording && now !== before) send({ type: 'rec-nav', path: now });
      return out;
    };
  }
  addEventListener('popstate', () => { if (recording) send({ type: 'rec-nav', path: location.pathname + location.search }); });

  // Errors the page reports while recording.
  addEventListener('error', e => { if (recording && e.message) step({ type: 'error', text: clip(e.message, 300) }); });
  addEventListener('unhandledrejection', e => { if (recording) step({ type: 'error', text: clip(String(e.reason && (e.reason.message || e.reason)), 300) }); });
  const origError = console.error;
  console.error = function (...args) {
    if (recording) { try { step({ type: 'error', text: clip(args.map(a => (a && a.message) || String(a)).join(' '), 300) }); } catch { /* ignore */ } }
    return origError.apply(this, args);
  };
  addEventListener('pagehide', () => { if (recording) flushAll(); });

  addEventListener('message', e => {
    if (e.source !== window.parent) return;
    const d = e.data;
    if (!d || d.source !== 'site-studio') return;
    if (d.type === 'pick') { stay = !!d.stay; setPicking(d.on); }
    else if (d.type === 'changes') showChanges(d.items, d.at);
    else if (d.type === 'marks') { marks = Array.isArray(d.items) ? d.items.slice(0, 12) : []; redraw(); }
    else if (d.type === 'record') { if (!d.on) flushAll(); recording = !!d.on; }
    else if (d.type === 'flush') { flushAll(); send({ type: 'rec-flushed' }); }
  });

  send({ type: 'ready', path: location.pathname });
})();
