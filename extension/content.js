'use strict';
// Fox Bridge content script: runs in every frame. Builds the page tree, resolves
// refs, and simulates pointer and keyboard input inside the page. Firefox gives
// extensions no debugger API, so these events are untrusted (isTrusted = false).

(() => {
  if (globalThis.__foxBridgeLoaded) return; // injected again by executeScript
  globalThis.__foxBridgeLoaded = true;

  // ---- refs ----------------------------------------------------------------------

  let prefix = '';
  let nextRef = 1;
  const refOf = new WeakMap();
  const byRef = new Map(); // strong refs keep the Xray wrappers (and so refOf keys) stable

  function refFor(el) {
    let r = refOf.get(el);
    if (!r) {
      r = `${prefix}ref_${nextRef++}`;
      refOf.set(el, r);
      byRef.set(r, el);
    }
    return r;
  }

  function resolveRef(ref) {
    const el = byRef.get(ref);
    if (!el) throw new Error(`Unknown ref ${ref}. Call read_page or find to get current refs.`);
    if (!el.isConnected) throw new Error(`${ref} is no longer on the page (it changed). Call read_page or find again.`);
    return el;
  }

  function pruneRefs() {
    for (const [r, el] of byRef) {
      if (!el.isConnected) {
        byRef.delete(r);
        refOf.delete(el);
      }
    }
  }

  // ---- roles and names --------------------------------------------------------------

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const cut = (s, n = 150) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  const INPUT_ROLES = {
    button: 'button', submit: 'button', reset: 'button', image: 'button', file: 'button', color: 'button',
    checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox',
  };
  const INTERACTIVE = new Set([
    'button', 'link', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'slider',
    'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem',
  ]);
  const NAME_FROM_CONTENT = new Set([
    'button', 'link', 'heading', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem',
    'cell', 'columnheader', 'rowheader', 'switch', 'checkbox', 'radio', 'label', 'legend', 'tooltip', 'clickable',
  ]);
  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title', 'fox-bridge-overlay']);

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit) return explicit;
    switch (el.localName) {
      case 'a':
      case 'area':
        return el.hasAttribute('href') ? 'link' : '';
      case 'button':
      case 'summary':
        return 'button';
      case 'input': {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        return t === 'hidden' ? '' : INPUT_ROLES[t] || 'textbox';
      }
      case 'textarea':
        return 'textbox';
      case 'select':
        return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'option':
        return 'option';
      case 'img':
        return el.getAttribute('alt') === '' ? '' : 'img';
      case 'svg':
        return el.hasAttribute('aria-label') ? 'img' : '';
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
        return 'heading';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'aside':
        return 'complementary';
      case 'header':
        return el.closest('article,aside,main,nav,section') ? '' : 'banner';
      case 'footer':
        return el.closest('article,aside,main,nav,section') ? '' : 'contentinfo';
      case 'form':
        return 'form';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'th':
        return 'columnheader';
      case 'td':
        return 'cell';
      case 'ul':
      case 'ol':
        return 'list';
      case 'li':
        return 'listitem';
      case 'dialog':
        return 'dialog';
      case 'details':
      case 'fieldset':
        return 'group';
      case 'legend':
        return 'legend';
      case 'section':
        return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : '';
      case 'article':
        return 'article';
      case 'label':
        return 'label';
      case 'iframe':
      case 'frame':
        return 'iframe';
      case 'progress':
        return 'progressbar';
      case 'video':
        return 'video';
      case 'audio':
        return 'audio';
      default:
        break;
    }
    if (el.hasAttribute('contenteditable') && el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) {
      return 'textbox';
    }
    return '';
  }

  function isInteractive(el, role) {
    if (INTERACTIVE.has(role)) return true;
    if (el.hasAttribute('onclick')) return true;
    if (el.hasAttribute('tabindex') && el.tabIndex >= 0 && role !== 'iframe') return true;
    return false;
  }

  function contentText(el) {
    let t = clean(el.innerText != null ? el.innerText : el.textContent);
    if (!t) {
      const img = el.querySelector('img[alt]:not([alt=""]), [aria-label]');
      if (img) t = clean(img.getAttribute('alt') || img.getAttribute('aria-label'));
    }
    return t;
  }

  function nameOf(el, role) {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = clean(
        by.split(/\s+/).map((id) => {
          const n = el.ownerDocument.getElementById(id);
          return n ? n.textContent : '';
        }).join(' '),
      );
      if (t) return cut(t);
    }
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return cut(clean(al));
    const tag = el.localName;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') return cut(clean(el.value || t));
      if (t === 'image') return cut(clean(el.alt || el.value || 'image'));
      if (el.labels && el.labels.length) {
        const l = clean(Array.from(el.labels).map((x) => x.textContent).join(' '));
        if (l) return cut(l);
      }
      return cut(clean(el.getAttribute('placeholder') || el.title || ''));
    }
    if (tag === 'img' || tag === 'area') return cut(clean(el.getAttribute('alt') || el.title || ''));
    if (tag === 'iframe' || tag === 'frame') return cut(clean(el.title || el.name || ''));
    if (NAME_FROM_CONTENT.has(role)) return cut(contentText(el), 120);
    return cut(clean(el.title || ''));
  }

  function shortUrl(href) {
    try {
      const u = new URL(href, location.href);
      return u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
    } catch {
      return href;
    }
  }

  // Firefox marks fields its password manager (or form autofill) filled.
  function isAutofilled(el) {
    for (const sel of [':autofill', ':-moz-autofill']) {
      try {
        if (el.matches(sel)) return true;
      } catch {}
    }
    return false;
  }

  function extras(el, role, name) {
    const out = [];
    const tag = el.localName;
    if (role === 'heading') out.push(`level=${tag[1] || el.getAttribute('aria-level') || '?'}`);
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (!['text', 'checkbox', 'radio', 'button', 'submit'].includes(t)) out.push(`type=${t}`);
      if (t === 'checkbox' || t === 'radio') out.push(el.checked ? 'checked' : 'unchecked');
      else if (t === 'password') out.push(el.value ? 'value=(hidden)' : 'value=""');
      if (isAutofilled(el)) out.push('autofilled');
      else if (!['button', 'submit', 'reset', 'image', 'file'].includes(t)) out.push(`value=${JSON.stringify(cut(el.value || '', 80))}`);
      const ph = el.getAttribute('placeholder');
      if (ph && clean(ph) !== name) out.push(`placeholder=${JSON.stringify(cut(clean(ph), 60))}`);
    } else if (tag === 'textarea') {
      out.push(`value=${JSON.stringify(cut(el.value || '', 80))}`);
    } else if (tag === 'select') {
      const sel = Array.from(el.selectedOptions || []).map((o) => clean(o.text));
      out.push(`selected=${JSON.stringify(sel.join(', '))}`);
      out.push(`options=${el.options.length}`);
    } else if (role === 'textbox' && el.isContentEditable) {
      out.push(`value=${JSON.stringify(cut(clean(el.innerText), 80))}`);
    }
    const ac = el.getAttribute('aria-checked');
    if (ac && tag !== 'input') out.push(ac === 'true' ? 'checked' : 'unchecked');
    const ex = el.getAttribute('aria-expanded');
    if (ex) out.push(ex === 'true' ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-selected') === 'true') out.push('selected');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.push('disabled');
    if (el.required) out.push('required');
    if (el.readOnly) out.push('readonly');
    if (role === 'link' && el.getAttribute('href')) out.push(`href=${shortUrl(el.getAttribute('href'))}`);
    if (!role || role === 'clickable') {
      const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean)[0];
      out.push(`<${tag}${el.id ? '#' + el.id : ''}${cls ? '.' + cls : ''}>`);
    }
    return out;
  }

  // ---- tree -------------------------------------------------------------------------

  function kids(el) {
    const sr = el.openOrClosedShadowRoot || el.shadowRoot;
    if (sr) return Array.from(sr.childNodes);
    if (el.localName === 'slot') {
      const a = el.assignedNodes({ flatten: true });
      return a.length ? a : Array.from(el.childNodes);
    }
    return Array.from(el.childNodes);
  }

  function boxless(el) {
    if (typeof el.checkVisibility !== 'function') {
      return getComputedStyle(el).display === 'none';
    }
    if (el.checkVisibility()) return false;
    return getComputedStyle(el).display !== 'contents';
  }

  function shown(el) {
    if (typeof el.checkVisibility !== 'function') return getComputedStyle(el).visibility !== 'hidden';
    return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true });
  }

  // Walks the flat tree (shadow roots included) and returns entries to print.
  function collect(root, { filter, depth = 40, wantText = filter === 'all' }) {
    const entries = [];
    const visit = (node, level, inNamed) => {
      if (entries.length > 20000) return;
      if (node.nodeType === 3) {
        if (!wantText || inNamed) return;
        const t = clean(node.nodeValue);
        if (t) entries.push({ kind: 'text', level, text: cut(t, 300), el: node.parentElement });
        return;
      }
      if (node.nodeType !== 1) {
        if (node.nodeType === 11) for (const c of node.childNodes) visit(c, level, inNamed);
        return;
      }
      const el = node;
      if (SKIP.has(el.localName) || el.hasAttribute('data-fox-bridge')) return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      if (boxless(el)) return;
      const role = roleOf(el);
      const interactive = isInteractive(el, role);
      let childLevel = level;
      let named = inNamed;
      const listable = filter === 'all' ? (role && role !== 'none' && role !== 'presentation' && role !== 'generic') || interactive : interactive;
      if (listable && shown(el)) {
        const r = role && role !== 'none' && role !== 'presentation' ? role : 'clickable';
        const name = nameOf(el, r);
        entries.push({ kind: 'el', level, el, role: r, name });
        childLevel = level + 1;
        if (NAME_FROM_CONTENT.has(r) && name) named = true;
      }
      if (childLevel > depth) return;
      if (el.localName === 'iframe' || el.localName === 'frame') return; // each frame reports itself
      for (const c of kids(el)) visit(c, childLevel, named);
    };
    visit(root, 0, false);
    return entries;
  }

  function entryLine(e, vh, vw) {
    if (e.kind === 'text') return `text ${JSON.stringify(e.text)}`;
    let s = e.role;
    if (e.name) s += ` ${JSON.stringify(e.name)}`;
    s += ` [${refFor(e.el)}]`;
    const x = extras(e.el, e.role, e.name);
    const r = e.el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) x.push('offscreen');
    if (x.length) s += ' ' + x.join(' ');
    return s;
  }

  function tree({ filter = 'all', depth, refId, maxChars = 50000 }) {
    pruneRefs();
    const root = refId ? resolveRef(refId) : document.body || document.documentElement;
    if (!root) return { text: '' };
    const entries = collect(root, { filter, depth });
    const vh = innerHeight;
    const vw = innerWidth;
    const lines = [];
    let size = 0;
    for (const e of entries) {
      const line = `${filter === 'all' ? '  '.repeat(e.level) : ''}- ${entryLine(e, vh, vw)}`;
      size += line.length + 1;
      if (size > maxChars) {
        lines.push('… (truncated: pass ref_id, depth or filter "interactive" to narrow)');
        break;
      }
      lines.push(line);
    }
    return { text: lines.join('\n') };
  }

  // Natural-language-ish matching: "search bar", "login button", "email field".
  // Words that name a kind of control pick roles; the rest must appear in the element's
  // role, name, text, id, title, placeholder or value. Best matches first.
  const ROLE_WORDS = {
    button: ['button'], btn: ['button'], link: ['link'], links: ['link'], checkbox: ['checkbox'], radio: ['radio'],
    field: ['textbox', 'searchbox', 'combobox'], input: ['textbox', 'searchbox', 'combobox'], box: ['textbox', 'searchbox', 'combobox', 'checkbox'],
    bar: ['textbox', 'searchbox', 'combobox', 'navigation', 'toolbar', 'tablist'], textbox: ['textbox'], textarea: ['textbox'],
    dropdown: ['combobox', 'listbox'], select: ['combobox', 'listbox'], combobox: ['combobox'], menu: ['menu', 'menubar', 'menuitem'],
    tab: ['tab'], tabs: ['tab', 'tablist'], image: ['img'], icon: ['img', 'button'], logo: ['img', 'link'], heading: ['heading'],
    title: ['heading'], dialog: ['dialog'], slider: ['slider'], switch: ['switch', 'checkbox'], toggle: ['switch', 'checkbox', 'button'],
  };
  const STOP_WORDS = new Set(['the', 'a', 'an', 'to', 'of', 'for', 'on', 'in', 'with', 'and', 'or', 'that', 'this', 'which', 'containing', 'named', 'called', 'labeled', 'labelled']);
  const norm = (s) =>
    ` ${String(s).toLowerCase()} `
      .replace(/\b(log|sign)[\s-]?in\b|\blogin\b|\bsignin\b/g, ' signin ')
      .replace(/\b(log|sign)[\s-]?out\b|\blogout\b|\bsignout\b/g, ' signout ')
      .replace(/\b(sign[\s-]?up|register)\b/g, ' signup ')
      .replace(/\be-?mail\b/g, ' email ')
      .replace(/\s+/g, ' ');

  function find({ query, limit = 20 }) {
    pruneRefs();
    const root = document.body || document.documentElement;
    if (!root) return { matches: [] };
    const q = norm(query).trim();
    const words = q.split(/[^\p{L}\p{N}_@.-]+/u).filter(Boolean);
    const roles = new Set();
    const terms = [];
    for (const w of words) {
      if (ROLE_WORDS[w]) ROLE_WORDS[w].forEach((r) => roles.add(r));
      else if (!STOP_WORDS.has(w)) terms.push(w);
    }
    const entries = collect(root, { filter: 'all', depth: 200, wantText: true });
    const vh = innerHeight;
    const vw = innerWidth;
    const scored = [];
    const seen = new Set();
    let order = 0;
    for (const e of entries) {
      order++;
      const target = e.el;
      if (!target || seen.has(target)) continue;
      const line = e.kind === 'text' ? null : entryLine(e, vh, vw);
      const hay =
        e.kind === 'text'
          ? norm(e.text)
          : norm(`${line} ${target.id || ''} ${target.getAttribute('title') || ''} ${target.getAttribute('aria-label') || ''} ${target.getAttribute('name') || ''}`);
      let score = 0;
      if (hay.includes(q)) score += 6;
      let hits = 0;
      for (const t of terms) if (hay.includes(t)) hits++;
      if (terms.length && !hits && !hay.includes(q)) continue;
      score += hits * 2 + (terms.length && hits === terms.length ? 3 : 0);
      if (roles.size) {
        if (e.kind !== 'text' && roles.has(e.role)) score += 4;
        else if (!terms.length) continue;
      }
      if (e.kind !== 'text' && isInteractive(target, e.role)) score += 1;
      if (score <= 0) continue;
      seen.add(target);
      const text =
        e.kind === 'text'
          ? `- text ${JSON.stringify(e.text)} in <${target.localName}${target.id ? '#' + target.id : ''}> [${refFor(target)}]`
          : `- ${line}`;
      scored.push({ score, order, text });
    }
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    return { matches: scored.slice(0, limit).map((s) => s.text), total: scored.length };
  }

  function describeEl(el) {
    if (!el || el.nodeType !== 1) return 'the page';
    let s = `<${el.localName}${el.id ? '#' + el.id : ''}`;
    const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    s += '>';
    const role = roleOf(el) || 'clickable';
    const name = nameOf(el, role) || cut(clean(el.innerText || ''), 60);
    if (name) s += ` ${JSON.stringify(cut(name, 80))}`;
    const r = refOf.get(el);
    if (r) s += ` [${r}]`;
    return s;
  }

  // ---- presence: Claude's cursor, the working glow, the Stop button and banners ------
  // Everything lives in one closed shadow root, so the page can't see or restyle it.
  // Only trusted (real user) clicks on its buttons count.

  const TOP = window === window.top;
  const ACCENT = '#d97757';
  const SVGNS = 'http://www.w3.org/2000/svg';
  const STYLE = `
    .glow { position: fixed; inset: 0; pointer-events: none; opacity: 0; transition: opacity .35s;
      box-shadow: inset 0 0 0 2px rgba(217,119,87,.95), inset 0 0 26px 6px rgba(217,119,87,.42); }
    .glow.on { opacity: 1; animation: breathe 2.4s ease-in-out infinite; }
    @keyframes breathe { 50% { box-shadow: inset 0 0 0 2px rgba(217,119,87,.7), inset 0 0 40px 10px rgba(217,119,87,.26); } }
    .pill { position: fixed; left: 50%; bottom: 18px; transform: translate(-50%, 8px); display: flex; align-items: center; gap: 10px;
      max-width: 80vw; padding: 6px 6px 6px 12px; border-radius: 999px; background: #262624; color: #faf9f5;
      font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 6px 24px rgba(0,0,0,.28);
      opacity: 0; pointer-events: none; transition: opacity .25s, transform .25s; }
    .pill.on { opacity: 1; transform: translate(-50%, 0); pointer-events: auto; }
    .spark { width: 9px; height: 9px; border-radius: 50%; background: ${ACCENT}; flex: none; animation: blink 1.2s ease-in-out infinite; }
    @keyframes blink { 50% { opacity: .35; } }
    .txt { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button { font: 600 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif; border: 0; border-radius: 999px; padding: 7px 12px; cursor: pointer; }
    .stop { background: #faf9f5; color: #262624; flex: none; }
    .stop:hover { background: #fff; }
    .cursor { position: fixed; left: 0; top: 0; pointer-events: none; opacity: 0; transition: opacity .2s; will-change: transform; }
    .cursor.on { opacity: 1; }
    .cursor.glide { transition: transform .24s cubic-bezier(.2,.7,.2,1), opacity .2s; }
    .tag { position: absolute; left: 15px; top: 19px; padding: 2px 7px; border-radius: 999px; background: ${ACCENT}; color: #fff;
      font: 600 11px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; white-space: nowrap; }
    .ripple { position: fixed; width: 30px; height: 30px; margin: -15px 0 0 -15px; border-radius: 50%; border: 2px solid ${ACCENT};
      background: rgba(217,119,87,.18); pointer-events: none; animation: ripple .55s ease-out forwards; }
    @keyframes ripple { from { transform: scale(.35); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
    .trail { position: fixed; left: 0; top: 0; width: 100vw; height: 100vh; pointer-events: none; animation: fade 1.2s ease-out forwards; }
    @keyframes fade { 0%, 60% { opacity: 1; } to { opacity: 0; } }
    .mark { position: fixed; pointer-events: none; border: 2px solid ${ACCENT}; border-radius: 6px; box-shadow: 0 0 0 4px rgba(217,119,87,.22);
      animation: fade 1.1s ease-out forwards; }
    .hl { position: fixed; pointer-events: none; border: 3px solid ${ACCENT}; border-radius: 8px; box-shadow: 0 0 0 6px rgba(217,119,87,.3); }
    .card { position: fixed; top: 16px; left: 50%; transform: translateX(-50%); width: min(460px, calc(100vw - 32px)); box-sizing: border-box;
      padding: 14px 16px; border-radius: 12px; background: #262624; color: #faf9f5; pointer-events: auto;
      font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 10px 40px rgba(0,0,0,.35); border: 1px solid rgba(217,119,87,.7); }
    .card .title { display: flex; gap: 8px; align-items: center; margin: 0 0 6px; font-weight: 600; }
    .card .msg { margin: 0 0 12px; white-space: pre-wrap; word-break: break-word; }
    .card .btns { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
    .card .primary { background: ${ACCENT}; color: #fff; }
    .card .secondary { background: #3a3936; color: #faf9f5; }
    .hidden { display: none !important; }
  `;

  const presence = { label: '', hidden: false, idleTimer: 0, cursorAt: null, cursorTimer: 0, banner: null, hlTimer: 0 };
  let ov = null;

  function el(tag, cls, parent) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (parent) parent.append(n);
    return n;
  }

  function svg(tag, attrs, parent) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    if (parent) parent.append(n);
    return n;
  }

  function buildOverlay() {
    const host = document.createElement('fox-bridge-overlay');
    host.setAttribute('data-fox-bridge', '');
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:block;';
    const root = host.attachShadow({ mode: 'closed' });
    el('style', '', root).textContent = STYLE;
    const glow = el('div', 'glow', root);
    const hl = el('div', 'hl hidden', root);
    const pill = el('div', 'pill', root);
    el('span', 'spark', pill);
    const txt = el('span', 'txt', pill);
    const stop = el('button', 'stop', pill);
    stop.type = 'button';
    stop.textContent = 'Stop Claude';
    stop.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      txt.textContent = 'Stopped. Resume from the Fox Bridge toolbar button.';
      browser.runtime.sendMessage({ type: 'presence:stop' }).catch(() => {});
    });
    const cursor = el('div', 'cursor', root);
    const arrow = svg('svg', { width: 22, height: 26, viewBox: '0 0 22 26' }, cursor);
    svg('path', { d: 'M2 1.5 L2 20 L7.2 15.3 L10.8 23.4 L14.2 21.9 L10.6 14 L17.4 14 Z', fill: ACCENT, stroke: '#fff', 'stroke-width': 1.6, 'stroke-linejoin': 'round' }, arrow);
    el('span', 'tag', cursor).textContent = 'Claude';
    const card = el('div', 'card hidden', root);
    const title = el('div', 'title', card);
    el('span', 'spark', title);
    const titleText = el('span', '', title);
    const msg = el('div', 'msg', card);
    const btns = el('div', 'btns', card);
    return { host, root, glow, hl, pill, txt, cursor, card, titleText, msg, btns };
  }

  function overlay() {
    if (!ov) ov = buildOverlay();
    if (!ov.host.isConnected) {
      const parent = document.documentElement || document.body;
      if (parent) parent.appendChild(ov.host);
      else document.addEventListener('DOMContentLoaded', () => overlay(), { once: true });
    }
    ov.host.style.display = presence.hidden ? 'none' : 'block';
    return ov;
  }

  const calm = () => document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches;

  // A session acted on this tab: glow and the Stop pill (top frame), for a few seconds.
  function showActive(label, summary) {
    if (label != null) presence.label = String(label);
    const o = overlay();
    if (TOP) {
      o.glow.classList.add('on');
      o.pill.classList.add('on');
      const who = presence.label ? `Claude · ${presence.label}` : 'Claude';
      o.txt.textContent = summary
        ? `${who}: ${String(summary).slice(0, 90)}`
        : `Claude is working${presence.label ? ` · ${presence.label}` : ''}`;
    }
    clearTimeout(presence.idleTimer);
    presence.idleTimer = setTimeout(goIdle, 5000);
  }

  function goIdle() {
    if (!ov) return;
    ov.glow.classList.remove('on');
    ov.pill.classList.remove('on');
    ov.cursor.classList.remove('on');
    presence.cursorAt = null;
    setTimeout(() => {
      if (ov && !presence.banner && !ov.glow.classList.contains('on') && ov.host.isConnected) ov.host.remove();
    }, 500);
  }

  // ---- the flashing dot on the tab ------------------------------------------------
  // Shows in Firefox's tab strip which tab Claude is working in. The background page
  // sends two versions of the tab's icon, with and without the dot, and swapping them
  // makes it flash (Firefox shows an animated icon as a still). Where the site's policy
  // refuses our icons, a dot in front of the title flashes instead.
  const DOT_MARK = /^[●○] /;
  const dot = { link: null, frames: null, restore: '', pageIcon: '', timer: 0, drop: 0, on: false, title: null, shown: '' };
  const steady = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function pageIconHref() {
    const links = [...document.querySelectorAll('link[rel~="icon" i]')].filter((l) => l !== dot.link);
    return links.length ? links[links.length - 1].href : '';
  }

  function dotTick() {
    dot.on = steady() || !dot.on;
    if (dot.frames) dot.link.href = dot.frames[dot.on ? 0 : 1];
    if (dot.title != null) {
      if (document.title !== dot.shown) dot.title = document.title.replace(DOT_MARK, ''); // the page changed it
      document.title = dot.shown = `${dot.on ? '●' : '○'} ${dot.title}`;
    }
  }

  function dotStart({ frames, restore, inTitle }) {
    if (!TOP || !document.head) return;
    clearTimeout(dot.drop);
    clearInterval(dot.timer);
    if (inTitle) {
      if (dot.link) dot.link.remove();
      dot.link = dot.frames = null;
      if (dot.title == null) dot.title = document.title;
      dot.shown = document.title;
    } else {
      if (!dot.link || !dot.link.isConnected) {
        dot.link = document.createElement('link');
        dot.link.rel = 'icon';
        dot.link.type = 'image/png';
        dot.link.setAttribute('data-fox-bridge', '');
        dot.pageIcon = pageIconHref();
        dot.frames = frames;
        dot.link.href = frames[0];
        document.head.append(dot.link);
      }
      dot.frames = frames;
      dot.restore = restore;
    }
    dot.on = false;
    dotTick();
    dot.timer = setInterval(dotTick, 700);
  }

  function dotStop(now) {
    clearInterval(dot.timer);
    clearTimeout(dot.drop);
    if (dot.title != null) {
      if (document.title === dot.shown) document.title = dot.title;
      dot.title = null;
    }
    if (!dot.link) return;
    const link = dot.link;
    dot.frames = null;
    // Give the tab the site's icon back: the one it had, or a newer one the page set.
    const current = pageIconHref();
    link.href = current && current !== dot.pageIcon ? current : dot.restore;
    const drop = () => {
      link.remove();
      if (dot.link === link) dot.link = null;
    };
    if (now) drop();
    else dot.drop = setTimeout(drop, 1500); // Firefox reads the link a moment later
  }
  window.addEventListener('pagehide', () => dotStop(true));

  // Screenshots and GIF frames show the page without the overlay.
  function setHidden(h) {
    presence.hidden = !!h;
    if (ov) ov.host.style.display = h ? 'none' : 'block';
  }

  async function moveCursor(x, y, { wait = true } = {}) {
    try {
      const o = overlay();
      const c = o.cursor;
      const glide = presence.cursorAt && !calm();
      c.classList.toggle('glide', !!glide);
      c.style.transform = `translate(${Math.round(x - 2)}px, ${Math.round(y - 1)}px)`;
      c.classList.add('on');
      presence.cursorAt = { x, y };
      clearTimeout(presence.cursorTimer);
      presence.cursorTimer = setTimeout(() => ov && ov.cursor.classList.remove('on'), 6000);
      if (glide && wait) await new Promise((r) => setTimeout(r, 260));
    } catch {
      // The cue is cosmetic.
    }
  }

  function ripple(x, y) {
    try {
      const r = el('div', 'ripple', overlay().root);
      r.style.left = `${x}px`;
      r.style.top = `${y}px`;
      setTimeout(() => r.remove(), 700);
    } catch {}
  }

  function trail(x1, y1, x2, y2) {
    try {
      const s = svg('svg', { class: 'trail' }, overlay().root);
      const defs = svg('defs', {}, s);
      const m = svg('marker', { id: 'fzh', markerWidth: 8, markerHeight: 8, refX: 6, refY: 4, orient: 'auto' }, defs);
      svg('path', { d: 'M0,0 L8,4 L0,8 Z', fill: ACCENT }, m);
      svg('line', { x1, y1, x2, y2, stroke: ACCENT, 'stroke-width': 3, 'stroke-dasharray': '6 5', 'marker-end': 'url(#fzh)' }, s);
      setTimeout(() => s.remove(), 1300);
    } catch {}
  }

  // Typing, keys, form_input and uploads: outline the element and park the cursor there.
  function markElement(target) {
    try {
      if (!target || target.nodeType !== 1 || target === document.body || target === document.documentElement) return;
      const r = target.getBoundingClientRect();
      if (!r.width && !r.height) return;
      const m = el('div', 'mark', overlay().root);
      Object.assign(m.style, { left: `${r.left - 3}px`, top: `${r.top - 3}px`, width: `${r.width + 2}px`, height: `${r.height + 2}px` });
      setTimeout(() => m.remove(), 1200);
      moveCursor(r.left + Math.min(14, r.width / 2), r.top + r.height / 2, { wait: false });
    } catch {}
  }

  // A request to the user (help with a step, or permission for a site), shown at the
  // top of the tab until answered. The background page re-shows it after a navigation.
  function showBanner(spec) {
    if (!TOP) return { text: 'Banners show in the top frame only.' };
    presence.banner = spec;
    const o = overlay();
    o.titleText.textContent = spec.title || 'Claude needs you';
    o.msg.textContent = spec.message || '';
    o.btns.replaceChildren(
      ...(spec.buttons || []).map((b) => {
        const btn = el('button', b.primary ? 'primary' : 'secondary');
        btn.type = 'button';
        btn.textContent = b.label;
        btn.addEventListener('click', (e) => {
          if (!e.isTrusted) return;
          browser.runtime.sendMessage({ type: 'banner:answer', id: spec.id, button: b.id }).catch(() => {});
          hideBanner(spec.id);
        });
        return btn;
      }),
    );
    o.card.classList.remove('hidden');
    clearInterval(presence.hlTimer);
    o.hl.classList.add('hidden');
    let target = null;
    try {
      if (spec.ref) target = resolveRef(spec.ref);
    } catch {}
    if (target) {
      if (innerHeight > 0) target.scrollIntoView({ block: 'center', behavior: 'instant' });
      const place = () => {
        if (!target.isConnected) return o.hl.classList.add('hidden');
        const r = target.getBoundingClientRect();
        Object.assign(o.hl.style, { left: `${r.left - 6}px`, top: `${r.top - 6}px`, width: `${r.width + 6}px`, height: `${r.height + 6}px` });
        o.hl.classList.remove('hidden');
      };
      place();
      presence.hlTimer = setInterval(place, 250);
    }
    return { text: 'shown' };
  }

  function hideBanner(id) {
    if (!presence.banner || (id && presence.banner.id !== id)) return;
    presence.banner = null;
    clearInterval(presence.hlTimer);
    if (!ov) return;
    ov.card.classList.add('hidden');
    ov.hl.classList.add('hidden');
  }

  // ---- pointer ----------------------------------------------------------------------

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    while (el) {
      const sr = el.openOrClosedShadowRoot || el.shadowRoot;
      if (!sr) break;
      const inner = sr.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  const isFrame = (el) => !!el && (el.localName === 'iframe' || el.localName === 'frame');

  function frameOffset(frameEl) {
    const r = frameEl.getBoundingClientRect();
    const cs = getComputedStyle(frameEl);
    return {
      x: r.left + frameEl.clientLeft + parseFloat(cs.paddingLeft || '0'),
      y: r.top + frameEl.clientTop + parseFloat(cs.paddingTop || '0'),
    };
  }

  function frameIdOf(frameEl) {
    try {
      const id = browser.runtime.getFrameId(frameEl);
      return id >= 0 ? id : null;
    } catch {
      return null;
    }
  }

  function delegate(frameEl, patch) {
    const frameId = frameIdOf(frameEl);
    return frameId == null ? null : { delegate: { frameId, patch } };
  }

  function mods(m) {
    const s = String(m || '').toLowerCase();
    return {
      ctrlKey: /ctrl|control/.test(s),
      shiftKey: /shift/.test(s),
      altKey: /alt|option/.test(s),
      metaKey: /meta|cmd|command|win|super/.test(s),
    };
  }

  function fireMouse(el, type, x, y, extra = {}) {
    const noBubble = type.endsWith('enter') || type.endsWith('leave');
    const init = {
      bubbles: !noBubble,
      cancelable: !noBubble,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x + (window.mozInnerScreenX || 0),
      screenY: y + (window.mozInnerScreenY || 0),
      button: 0,
      buttons: 0,
      detail: 1,
      ...extra,
    };
    if (type.startsWith('pointer')) {
      Object.assign(init, { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, pressure: init.buttons ? 0.5 : 0 });
      return el.dispatchEvent(new PointerEvent(type, init));
    }
    return el.dispatchEvent(new MouseEvent(type, init));
  }

  let hovered = null;
  function hoverTo(el, x, y, m) {
    if (hovered !== el) {
      const prev = hovered && hovered.isConnected ? hovered : null;
      if (prev) {
        fireMouse(prev, 'pointerout', x, y, { ...m, relatedTarget: el });
        fireMouse(prev, 'mouseout', x, y, { ...m, relatedTarget: el });
        for (let n = prev; n && !n.contains(el); n = n.parentElement) {
          fireMouse(n, 'pointerleave', x, y, m);
          fireMouse(n, 'mouseleave', x, y, m);
        }
      }
      fireMouse(el, 'pointerover', x, y, { ...m, relatedTarget: prev });
      fireMouse(el, 'mouseover', x, y, { ...m, relatedTarget: prev });
      const chain = [];
      for (let n = el; n && !(prev && n.contains(prev)); n = n.parentElement) chain.unshift(n);
      for (const n of chain) {
        fireMouse(n, 'pointerenter', x, y, m);
        fireMouse(n, 'mouseenter', x, y, m);
      }
    }
    fireMouse(el, 'pointermove', x, y, m);
    fireMouse(el, 'mousemove', x, y, m);
    hovered = el;
  }

  const FOCUSABLE = 'a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable=""], [contenteditable="true"]';

  function focusFor(el, x, y) {
    let target = null;
    for (let n = el; n; n = n.parentElement || (n.getRootNode && n.getRootNode().host)) {
      if (n.nodeType === 1 && n.matches(FOCUSABLE) && !n.disabled) {
        target = n;
        break;
      }
      if (n.nodeType === 1 && n.isContentEditable) {
        target = n;
        break;
      }
    }
    if (!target) {
      const a = document.activeElement;
      if (a && a !== document.body && a.blur) a.blur();
      return;
    }
    if (document.activeElement !== target) target.focus({ preventScroll: true });
    if (target.isContentEditable && document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(x, y);
      if (pos && target.contains(pos.offsetNode)) {
        const sel = getSelection();
        sel.removeAllRanges();
        const range = document.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.collapse(true);
        sel.addRange(range);
      }
    }
  }

  function selectAllIn(el) {
    if (el.localName === 'input' || el.localName === 'textarea') {
      try {
        el.select();
        return;
      } catch {}
    }
    const block = el.closest('p,li,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,div') || el;
    const range = document.createRange();
    range.selectNodeContents(block);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function clickSeq(el, x, y, m, button, count) {
    const buttonsDown = button === 2 ? 2 : 1;
    hoverTo(el, x, y, m);
    let clickAllowed = true;
    for (let i = 1; i <= count; i++) {
      const pd = fireMouse(el, 'pointerdown', x, y, { ...m, button, buttons: buttonsDown, detail: i });
      let md = true;
      if (pd) md = fireMouse(el, 'mousedown', x, y, { ...m, button, buttons: buttonsDown, detail: i });
      if (i === 1 && md && button === 0) focusFor(el, x, y);
      fireMouse(el, 'pointerup', x, y, { ...m, button, detail: i });
      if (pd) fireMouse(el, 'mouseup', x, y, { ...m, button, detail: i });
      if (button === 0) clickAllowed = fireMouse(el, 'click', x, y, { ...m, button, detail: i }) && clickAllowed;
      else if (button === 2) fireMouse(el, 'contextmenu', x, y, { ...m, button, detail: i });
    }
    if (count === 2 && button === 0) fireMouse(el, 'dblclick', x, y, { ...m, detail: 2 });
    return clickAllowed;
  }

  // Synthetic clicks can't open new windows (Firefox treats them as pop-ups), so
  // links that would open one are handed to the background page instead.
  function newTabLink(el, m) {
    const a = el.closest && el.closest('a[href]');
    if (!a) return null;
    const target = (a.getAttribute('target') || '').toLowerCase();
    const wantsNew = (target && target !== '_self' && target !== '_parent' && target !== '_top') || m.ctrlKey || m.metaKey || m.shiftKey;
    if (!wantsNew) return null;
    const href = a.href;
    return /^https?:/i.test(href) ? { anchor: a, href } : null;
  }

  async function pointer({ action, x, y, ref, modifiers }) {
    let el;
    let px = x;
    let py = y;
    if (ref) {
      el = resolveRef(ref);
      // An unpainted background tab has a 0x0 viewport; centring there only scrolls the
      // element out of view for the next screenshot, and the events reach it anyway.
      if (innerHeight > 0) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      px = r.left + r.width / 2;
      py = r.top + r.height / 2;
    } else {
      if (x == null || y == null) return { error: 'coordinate or ref is required' };
      el = deepElementFromPoint(px, py);
      if (!el) return { error: `Nothing at (${Math.round(x)}, ${Math.round(y)}): the point is outside the page.` };
    }
    if (isFrame(el)) {
      const o = frameOffset(el);
      const d = delegate(el, { x: px - o.x, y: py - o.y, ref: undefined });
      if (d) return d;
    }
    const m = mods(modifiers);
    await moveCursor(px, py);
    if (!el.isConnected) return { error: `The element at (${Math.round(px)}, ${Math.round(py)}) went away before the click.` };
    if (action !== 'hover') ripple(px, py);
    const at = `at (${Math.round(px)}, ${Math.round(py)})`;
    if (action === 'hover') {
      hoverTo(el, px, py, m);
      return { text: `Hovered ${describeEl(el)} ${at}. (CSS :hover styles don't apply to simulated input.)` };
    }
    if (action === 'right_click') {
      clickSeq(el, px, py, m, 2, 1);
      return { text: `Right-clicked ${describeEl(el)} ${at}.` };
    }
    const count = action === 'double_click' ? 2 : action === 'triple_click' ? 3 : 1;
    const link = count === 1 ? newTabLink(el, m) : null;
    let blocker = null;
    if (link) {
      // Runs after the page's own handlers; if none cancelled the click, open the tab ourselves.
      blocker = (e) => {
        if (!e.defaultPrevented) {
          e.preventDefault();
          blocker.open = true;
        }
      };
      window.addEventListener('click', blocker, { once: true });
    }
    // Checked before clicking: a button often disables itself once clicked, while its
    // request runs. Class names such as "disabled" don't count, only the real state.
    const off = el.matches(':disabled') || !!el.closest('[aria-disabled="true"]');
    clickSeq(el, px, py, m, 0, count);
    if (blocker) window.removeEventListener('click', blocker);
    if (count === 3) selectAllIn(el);
    const verb = count === 1 ? 'Clicked' : count === 2 ? 'Double-clicked' : 'Triple-clicked';
    const out = { text: `${verb} ${describeEl(el)} ${at}.${off ? ' The element is disabled, so the click probably did nothing.' : ''}` };
    if (blocker && blocker.open) out.openTab = link.href;
    return out;
  }

  async function drag({ x1, y1, x2, y2 }) {
    const src = deepElementFromPoint(x1, y1);
    if (!src) return { error: 'Nothing at the start point.' };
    if (isFrame(src)) {
      const o = frameOffset(src);
      const d = delegate(src, { x1: x1 - o.x, y1: y1 - o.y, x2: x2 - o.x, y2: y2 - o.y });
      if (d) return d;
    }
    await moveCursor(x1, y1);
    ripple(x1, y1);
    hoverTo(src, x1, y1, {});
    fireMouse(src, 'pointerdown', x1, y1, { buttons: 1 });
    fireMouse(src, 'mousedown', x1, y1, { buttons: 1 });
    const draggable = src.closest('[draggable="true"]') || (src.localName === 'img' ? src : null) || src.closest('a[href]');
    const dt = draggable ? pageTransfer([]) : null;
    if (draggable) draggable.dispatchEvent(dragEvent('dragstart', { bubbles: true, cancelable: true, composed: true, clientX: x1, clientY: y1, dataTransfer: dt }));
    let over = src;
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      const x = x1 + ((x2 - x1) * i) / steps;
      const y = y1 + ((y2 - y1) * i) / steps;
      const under = deepElementFromPoint(x, y) || over;
      fireMouse(under, 'pointermove', x, y, { buttons: 1 });
      fireMouse(under, 'mousemove', x, y, { buttons: 1 });
      if (dt) {
        if (under !== over) under.dispatchEvent(dragEvent('dragenter', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt }));
        under.dispatchEvent(dragEvent('dragover', { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt }));
      }
      over = under;
    }
    if (dt) {
      over.dispatchEvent(dragEvent('drop', { bubbles: true, cancelable: true, composed: true, clientX: x2, clientY: y2, dataTransfer: dt }));
      draggable.dispatchEvent(dragEvent('dragend', { bubbles: true, composed: true, clientX: x2, clientY: y2, dataTransfer: dt }));
    }
    fireMouse(over, 'pointerup', x2, y2);
    fireMouse(over, 'mouseup', x2, y2);
    trail(x1, y1, x2, y2);
    moveCursor(x2, y2, { wait: false });
    return { text: `Dragged from ${describeEl(src)} to ${describeEl(over)}.` };
  }

  // ---- keyboard ---------------------------------------------------------------------

  function deepActive() {
    let a = document.activeElement;
    while (a) {
      const sr = a.openOrClosedShadowRoot || a.shadowRoot;
      if (!sr || !sr.activeElement) break;
      a = sr.activeElement;
    }
    return a;
  }

  const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number', '']);
  function isTextField(el) {
    if (!el) return false;
    if (el.localName === 'textarea') return !el.readOnly && !el.disabled;
    if (el.localName === 'input') {
      return TEXT_INPUTS.has((el.getAttribute('type') || '').toLowerCase()) && !el.readOnly && !el.disabled;
    }
    return false;
  }
  const isEditable = (el) => !!el && (isTextField(el) || el.isContentEditable);

  const NAMED_KEYS = {
    enter: ['Enter', 'Enter', 13], return: ['Enter', 'Enter', 13], tab: ['Tab', 'Tab', 9],
    backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], del: ['Delete', 'Delete', 46],
    escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], space: [' ', 'Space', 32],
    arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38],
    arrowdown: ['ArrowDown', 'ArrowDown', 40], down: ['ArrowDown', 'ArrowDown', 40],
    arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37],
    arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39],
    home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33],
    pagedown: ['PageDown', 'PageDown', 34], insert: ['Insert', 'Insert', 45],
  };
  for (let i = 1; i <= 12; i++) NAMED_KEYS[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];

  function keyInfo(name) {
    const lower = name.toLowerCase();
    if (NAMED_KEYS[lower]) {
      const [key, code, keyCode] = NAMED_KEYS[lower];
      return { key, code, keyCode, charCode: key === ' ' ? 32 : key === 'Enter' ? 13 : 0, printable: key === ' ' };
    }
    const ch = name;
    const up = ch.toUpperCase();
    let code = '';
    let keyCode = 0;
    if (/^[a-z]$/i.test(ch)) {
      code = `Key${up}`;
      keyCode = up.charCodeAt(0);
    } else if (/^[0-9]$/.test(ch)) {
      code = `Digit${ch}`;
      keyCode = ch.charCodeAt(0);
    }
    return { key: ch, code, keyCode, charCode: ch.codePointAt(0) || 0, printable: [...ch].length === 1 };
  }

  function fireKey(el, type, k, m = {}) {
    const target = el || document.body || document.documentElement;
    return target.dispatchEvent(
      new KeyboardEvent(type, {
        key: k.key,
        code: k.code,
        keyCode: type === 'keypress' ? 0 : k.keyCode,
        charCode: type === 'keypress' ? k.charCode : 0,
        which: type === 'keypress' ? k.charCode : k.keyCode,
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        ...m,
      }),
    );
  }

  function insertText(el, s) {
    try {
      if (document.execCommand('insertText', false, s)) return true;
    } catch {}
    if (el && (el.localName === 'input' || el.localName === 'textarea')) {
      try {
        const start = el.selectionStart ?? el.value.length;
        const end = el.selectionEnd ?? start;
        el.setRangeText(s, start, end, 'end');
      } catch {
        el.value += s; // input types without a selection (email, number)
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: s }));
      return true;
    }
    return false;
  }

  function tabbables() {
    return Array.from(document.querySelectorAll(FOCUSABLE)).filter(
      (e) => !e.disabled && e.tabIndex >= 0 && e.type !== 'hidden' && !boxless(e),
    );
  }

  function moveFocus(el, backwards) {
    const list = tabbables();
    if (!list.length) return null;
    let i = list.indexOf(el);
    i = i < 0 ? (backwards ? list.length - 1 : 0) : (i + (backwards ? -1 : 1) + list.length) % list.length;
    list[i].focus();
    return list[i];
  }

  function scrollPage(dy, dx = 0) {
    (document.scrollingElement || document.documentElement).scrollBy({ top: dy, left: dx, behavior: 'instant' });
  }

  function moveCaret(el, k, m) {
    if (!isTextField(el) || el.selectionStart == null) return false;
    const len = el.value.length;
    let { selectionStart: s, selectionEnd: e } = el;
    const dir = el.selectionDirection === 'backward' ? 'backward' : 'forward';
    let focus = dir === 'backward' ? s : e;
    if (k.key === 'ArrowLeft') focus = Math.max(0, focus - 1);
    else if (k.key === 'ArrowRight') focus = Math.min(len, focus + 1);
    else if (k.key === 'Home') focus = 0;
    else if (k.key === 'End') focus = len;
    else return false;
    if (m.shiftKey) {
      const anchor = dir === 'backward' ? e : s;
      el.setSelectionRange(Math.min(anchor, focus), Math.max(anchor, focus), focus < anchor ? 'backward' : 'forward');
    } else {
      el.setSelectionRange(focus, focus);
    }
    return true;
  }

  // The browser's own reaction to a key that the page didn't cancel.
  function defaultAction(el, k, m) {
    const ctrl = m.ctrlKey || m.metaKey;
    const editable = isEditable(el);
    const key = k.key;
    if (ctrl) {
      const lower = key.toLowerCase();
      if (lower === 'a') {
        if (isTextField(el)) el.select();
        else if (editable) document.execCommand('selectAll');
        else selectAllIn(document.body);
        return 'selected all';
      }
      if (lower === 'z') return document.execCommand(m.shiftKey ? 'redo' : 'undo') ? (m.shiftKey ? 'redo' : 'undo') : '';
      if (lower === 'y') return document.execCommand('redo') ? 'redo' : '';
      if (lower === 'c' || lower === 'x' || lower === 'v') return 'clipboard keys are not simulated; use type to enter text';
      return '';
    }
    switch (key) {
      case 'Enter': {
        if (el && el.localName === 'textarea') return insertText(el, '\n') ? 'new line' : '';
        if (el && el.isContentEditable) return document.execCommand('insertParagraph') ? 'new paragraph' : '';
        if (el && el.localName === 'input' && el.form) {
          el.form.requestSubmit();
          return 'submitted the form';
        }
        if (el && el.matches && el.matches('a[href], button, summary, [role="button"], [role="link"]')) {
          el.click();
          return `activated ${describeEl(el)}`;
        }
        return '';
      }
      case ' ': {
        if (editable) return insertText(el, ' ') ? 'typed a space' : '';
        if (el && el.matches && el.matches('button, summary, input[type=checkbox], input[type=radio], input[type=button], input[type=submit], [role="button"], [role="checkbox"]')) {
          el.click();
          return `activated ${describeEl(el)}`;
        }
        scrollPage(innerHeight * 0.85 * (m.shiftKey ? -1 : 1));
        return 'scrolled';
      }
      case 'Tab': {
        const next = moveFocus(el, m.shiftKey);
        return next ? `focus moved to ${describeEl(next)}` : '';
      }
      case 'Backspace':
        return editable && document.execCommand('delete') ? 'deleted' : '';
      case 'Delete':
        return editable && document.execCommand('forwardDelete') ? 'deleted' : '';
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'Home':
      case 'End':
        if (moveCaret(el, k, m)) return 'moved the caret';
        if (el && el.isContentEditable) {
          const dir = key === 'ArrowLeft' || key === 'Home' ? 'backward' : 'forward';
          getSelection().modify(m.shiftKey ? 'extend' : 'move', dir, key === 'Home' || key === 'End' ? 'lineboundary' : 'character');
          return 'moved the caret';
        }
        if (key === 'Home') scrollPage(-1e9);
        else if (key === 'End') scrollPage(1e9);
        else scrollPage(0, key === 'ArrowLeft' ? -40 : 40);
        return 'scrolled';
      case 'ArrowUp':
      case 'ArrowDown': {
        const down = key === 'ArrowDown';
        if (el && el.localName === 'select' && !el.multiple) {
          const i = Math.min(el.options.length - 1, Math.max(0, el.selectedIndex + (down ? 1 : -1)));
          if (i !== el.selectedIndex) {
            el.selectedIndex = i;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          return 'changed the selection';
        }
        if (el && el.isContentEditable) {
          getSelection().modify(m.shiftKey ? 'extend' : 'move', down ? 'forward' : 'backward', 'line');
          return 'moved the caret';
        }
        if (editable) return '';
        scrollPage(down ? 40 : -40);
        return 'scrolled';
      }
      case 'PageUp':
      case 'PageDown':
        scrollPage(innerHeight * 0.85 * (key === 'PageDown' ? 1 : -1));
        return 'scrolled';
      default:
        if (k.printable && editable) return insertText(el, key) ? `typed ${JSON.stringify(key)}` : '';
        return '';
    }
  }

  function parseCombo(combo) {
    const parts = combo.split('+');
    let keyName = parts.pop();
    if (keyName === '' && parts.length) {
      parts.pop();
      keyName = '+';
    }
    return { keyName, m: mods(parts.join('+')) };
  }

  function pressCombo(combo) {
    const { keyName, m } = parseCombo(combo);
    const el = deepActive();
    const k = keyInfo(keyName);
    const ok = fireKey(el, 'keydown', k, m);
    let effect = '';
    if (ok) {
      if (k.printable || k.key === 'Enter') fireKey(el, 'keypress', k, m);
      effect = defaultAction(el, k, m);
    }
    fireKey(el, 'keyup', k, m);
    return `${combo}${ok ? (effect ? ` (${effect})` : '') : ' (the page handled it)'}`;
  }

  function frameDelegateForFocus() {
    const a = deepActive();
    return isFrame(a) ? delegate(a, {}) : null;
  }

  function keys({ keys: seq, repeat = 1 }) {
    const d = frameDelegateForFocus();
    if (d) return d;
    markElement(deepActive());
    const done = [];
    for (let r = 0; r < Math.min(repeat, 100); r++) {
      for (const combo of String(seq).trim().split(/\s+/)) if (combo) done.push(pressCombo(combo));
    }
    return { text: `Pressed ${done.join(', ')} on ${describeEl(deepActive())}.` };
  }

  function typeText({ text }) {
    const d = frameDelegateForFocus();
    if (d) return d;
    markElement(deepActive());
    let el = deepActive();
    const target = el;
    const editable = isEditable(el);
    let count = 0;
    const bulk = text.length > 200;
    for (const part of text.split(/(\n)/)) {
      if (part === '\n') {
        pressCombo('Enter');
        el = deepActive();
        count++;
        continue;
      }
      if (!part) continue;
      if (bulk) {
        insertText(el, part);
        count += part.length;
        continue;
      }
      for (const ch of part) {
        const k = keyInfo(ch);
        const ok = fireKey(el, 'keydown', k);
        if (ok) {
          fireKey(el, 'keypress', k);
          if (isEditable(el)) insertText(el, ch);
        }
        fireKey(el, 'keyup', k);
        count++;
      }
    }
    const note = editable ? '' : ' No editable element had focus, so only key events were sent: click the field first.';
    return { text: `Typed ${count} characters into ${describeEl(target)}.${note}` };
  }

  // ---- scrolling ------------------------------------------------------------------

  function canScroll(n, dx, dy) {
    if (dy > 0) return n.scrollTop + n.clientHeight < n.scrollHeight - 1;
    if (dy < 0) return n.scrollTop > 0;
    if (dx > 0) return n.scrollLeft + n.clientWidth < n.scrollWidth - 1;
    if (dx < 0) return n.scrollLeft > 0;
    return false;
  }

  function scrollableAncestor(el, dx, dy) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement || (n.getRootNode && n.getRootNode().host)) {
      if (n === document.body || n === document.documentElement) break;
      const cs = getComputedStyle(n);
      const sy = /(auto|scroll|overlay)/.test(cs.overflowY);
      const sx = /(auto|scroll|overlay)/.test(cs.overflowX);
      if ((dy && sy && canScroll(n, 0, dy)) || (dx && sx && canScroll(n, dx, 0))) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  function scroll({ x, y, ref, direction, amount, noDelegate }) {
    let el;
    if (ref) el = resolveRef(ref);
    else if (x != null && y != null) el = deepElementFromPoint(x, y);
    if (!ref && !noDelegate && el && isFrame(el)) {
      const o = frameOffset(el);
      const d = delegate(el, { x: x - o.x, y: y - o.y });
      if (d) return d;
    }
    const px = Math.max(1, Number(amount) || 3) * 100;
    const dx = direction === 'left' ? -px : direction === 'right' ? px : 0;
    const dy = direction === 'up' ? -px : direction === 'down' ? px : 0;
    const wx = x != null ? x : innerWidth / 2;
    const wy = y != null ? y : innerHeight / 2;
    const target = el || document.body || document.documentElement;
    moveCursor(wx, wy, { wait: false });
    const notCancelled = target.dispatchEvent(
      new WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, view: window, clientX: wx, clientY: wy, deltaX: dx, deltaY: dy, deltaMode: 0 }),
    );
    if (!notCancelled) return { text: `Sent a ${direction} wheel to ${describeEl(target)}; the page handled it.` };
    const sc = scrollableAncestor(target, dx, dy);
    const before = [sc.scrollLeft, sc.scrollTop];
    sc.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    const moved = sc.scrollLeft !== before[0] || sc.scrollTop !== before[1];
    const what = sc === document.scrollingElement || sc === document.documentElement ? 'the page' : describeEl(sc);
    if (!moved) return { text: `${what} can't scroll further ${direction}.`, cantScroll: true };
    return {
      text: `Scrolled ${what} ${direction}; now at x=${Math.round(sc.scrollLeft)}, y=${Math.round(sc.scrollTop)} of ${sc.scrollWidth}x${sc.scrollHeight}.`,
    };
  }

  // ---- forms ----------------------------------------------------------------------

  function truthy(v) {
    return v === true || /^(true|on|yes|1|checked)$/i.test(String(v));
  }

  function formInput({ ref, value }) {
    const el = resolveRef(ref);
    const tag = el.localName;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (innerHeight > 0) el.scrollIntoView({ block: 'center', behavior: 'instant' });
    markElement(el);
    if (tag === 'select') {
      const want = (Array.isArray(value) ? value : [value]).map((v) => String(v));
      let hits = 0;
      for (const o of el.options) {
        const match = want.some((w) => o.value === w || clean(o.text).toLowerCase() === w.toLowerCase());
        if (el.multiple) o.selected = match;
        else if (match && !hits) el.selectedIndex = o.index;
        if (match) hits++;
      }
      if (!hits) {
        const opts = Array.from(el.options).slice(0, 40).map((o) => clean(o.text)).join(' | ');
        return { error: `No option matches ${JSON.stringify(value)}. Options: ${opts}` };
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { text: `Selected ${JSON.stringify(Array.from(el.selectedOptions).map((o) => clean(o.text)).join(', '))} in ${describeEl(el)}.` };
    }
    if (type === 'checkbox' || type === 'radio') {
      if (el.checked !== truthy(value)) el.click(); // fires click, input and change like a real click
      return { text: `${describeEl(el)} is now ${el.checked ? 'checked' : 'unchecked'}.` };
    }
    if (type === 'file') return { error: 'Use file_upload for file inputs.' };
    if (tag === 'input' || tag === 'textarea') {
      el.focus();
      // Through the Xray wrapper this is the native setter, so framework value
      // trackers (React) notice the change when the input event arrives.
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { text: `Set ${describeEl(el)} to ${type === 'password' ? '(hidden)' : JSON.stringify(cut(el.value, 200))}.` };
    }
    if (el.isContentEditable) {
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      insertText(el, String(value));
      return { text: `Set ${describeEl(el)} to ${JSON.stringify(cut(clean(el.innerText), 200))}.` };
    }
    const role = el.getAttribute('role');
    if (role === 'checkbox' || role === 'switch' || role === 'radio') {
      const on = el.getAttribute('aria-checked') === 'true';
      if (on !== truthy(value)) {
        const r = el.getBoundingClientRect();
        clickSeq(el, r.left + r.width / 2, r.top + r.height / 2, {}, 0, 1);
      }
      return { text: `${describeEl(el)} is now ${el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked'}.` };
    }
    return { error: `${describeEl(el)} is not a form field. Click it and use computer type instead.` };
  }

  function findFileInput(el) {
    if (el.localName === 'input' && el.type === 'file') return el;
    const inside = el.querySelector && el.querySelector('input[type=file]');
    if (inside) return inside;
    const label = el.closest('label');
    if (label && label.control && label.control.type === 'file') return label.control;
    let n = el.parentElement;
    for (let i = 0; n && i < 4; i++, n = n.parentElement) {
      const f = n.querySelector('input[type=file]');
      if (f) return f;
    }
    const all = document.querySelectorAll('input[type=file]');
    return all.length === 1 ? all[0] : null;
  }

  function transferOf(files) {
    const dt = new DataTransfer();
    for (const f of files || []) {
      const bin = atob(f.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.type || 'application/octet-stream' }));
    }
    return dt;
  }

  function upload({ ref, files }) {
    const el = resolveRef(ref);
    const input = findFileInput(el);
    if (!input) return { error: `No file input at or near ${describeEl(el)}.` };
    input.files = transferOf(files).files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    markElement(input.offsetParent ? input : el);
    return { text: `Attached ${(files || []).map((f) => f.name).join(', ')} to ${describeEl(input)}.` };
  }

  // Drag events the page can read. Firefox hides the files of a DataTransfer made in
  // the content script from the page, so the transfer and the events are made in the
  // page's compartment (this works under a strict CSP too: nothing is evaluated).
  function pageTransfer(files) {
    try {
      const win = window.wrappedJSObject;
      const dt = new win.DataTransfer();
      for (const f of files || []) {
        const bin = atob(f.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new win.File(cloneInto([bytes], window), f.name, cloneInto({ type: f.type || 'application/octet-stream' }, window)));
      }
      return dt;
    } catch {
      return transferOf(files);
    }
  }

  function dragEvent(type, init) {
    try {
      return new window.wrappedJSObject.DragEvent(type, cloneInto(init, window, { wrapReflectors: true }));
    } catch {
      return new DragEvent(type, init);
    }
  }

  // Drag-and-drop of files onto a drop target (upload_image with a coordinate).
  async function dropFiles({ x, y, files }) {
    const target = deepElementFromPoint(x, y);
    if (!target) return { error: `Nothing at (${Math.round(x)}, ${Math.round(y)}) to drop on.` };
    if (isFrame(target)) {
      const o = frameOffset(target);
      const d = delegate(target, { x: x - o.x, y: y - o.y });
      if (d) return d;
    }
    await moveCursor(x, y);
    const dt = pageTransfer(files);
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt };
    target.dispatchEvent(dragEvent('dragenter', init));
    target.dispatchEvent(dragEvent('dragover', init));
    const accepted = !target.dispatchEvent(dragEvent('drop', init));
    ripple(x, y);
    const names = (files || []).map((f) => f.name).join(', ');
    return {
      text: `Dropped ${names} on ${describeEl(target)} at (${Math.round(x)}, ${Math.round(y)}).${accepted ? '' : ' The page did not cancel the drop event, so it may not accept dropped files there.'}`,
    };
  }

  // ---- text, eval, console --------------------------------------------------------

  function pageText({ maxChars = 50000 }) {
    const root = document.querySelector('article') || document.querySelector('main, [role="main"]') || document.body;
    let t = (root && root.innerText) || '';
    if (root !== document.body && t.length < 200 && document.body) t = document.body.innerText;
    t = t.replace(/\n{3,}/g, '\n\n').trim();
    const more = t.length > maxChars ? '\n… (truncated)' : '';
    return { text: `${dot.title ?? document.title}\n${location.href}\n\n${t.slice(0, maxChars)}${more}` };
  }

  function evalPage({ code, serializer, runner }) {
    return new Promise((resolve) => {
      const evt = `fox-bridge-eval-${Math.random().toString(36).slice(2)}`;
      let started = false;
      const onStart = () => {
        started = true;
      };
      const onDone = (e) => {
        cleanup();
        let r;
        try {
          r = JSON.parse(e.detail);
        } catch {
          r = { ok: false, error: 'The result could not be read.' };
        }
        resolve(r);
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve({ ok: false, error: 'The script did not finish within 30 s.' });
      }, 30000);
      function cleanup() {
        clearTimeout(timer);
        document.removeEventListener(`${evt}-start`, onStart);
        document.removeEventListener(evt, onDone);
      }
      document.addEventListener(`${evt}-start`, onStart);
      document.addEventListener(evt, onDone);
      const src = `(async () => {
        document.dispatchEvent(new CustomEvent(${JSON.stringify(`${evt}-start`)}));
        const __src = ${JSON.stringify(code)};
        const __ser = ${serializer};
        const __run = ${runner};
        let r;
        try {
          let v = await __run(__src, (s) => (0, eval)(s));
          if (v && typeof v.then === 'function') v = await v;
          r = { ok: true, value: __ser(v) };
        } catch (e) { r = { ok: false, error: String(e && e.message ? e.name + ': ' + e.message : e) }; }
        document.dispatchEvent(new CustomEvent(${JSON.stringify(evt)}, { detail: JSON.stringify(r) }));
      })()`;
      try {
        window.eval(src); // runs in the page's context (Firefox content scripts only)
      } catch (e) {
        cleanup();
        resolve({ blocked: true, error: String(e) });
        return;
      }
      if (!started) {
        cleanup();
        resolve({ blocked: true, error: 'Content-Security-Policy' });
      }
    });
  }

  const logs = [];
  let capturing = false;

  function fmtArg(a) {
    try {
      if (a === null || a === undefined) return String(a);
      const t = typeof a;
      if (t === 'string') return a;
      if (t !== 'object' && t !== 'function') return String(a);
      if (t === 'function') return `[function ${a.name || ''}]`;
      if (a.nodeType === 1) return `<${a.localName}${a.id ? '#' + a.id : ''}>`;
      if (typeof a.message === 'string' && typeof a.stack === 'string') return `${a.name || 'Error'}: ${a.message}`;
      const s = JSON.stringify(a);
      return s === undefined ? String(a) : s.slice(0, 2000);
    } catch {
      try {
        return String(a);
      } catch {
        return '[object]';
      }
    }
  }

  function record(level, args) {
    logs.push({ t: Date.now(), level, text: args.map(fmtArg).join(' ').slice(0, 4000) });
    if (logs.length > 1000) logs.splice(0, logs.length - 1000);
  }

  // Wrapping console makes DevTools attribute log lines to this script, so it
  // only happens in tabs a Claude Code session uses.
  function startCapture() {
    if (capturing) return;
    capturing = true;
    try {
      const pageConsole = window.wrappedJSObject.console;
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        const orig = pageConsole[level];
        exportFunction(
          function (...args) {
            record(level, args);
            // Spread, not apply(): the page can't read an array made in this compartment.
            return orig.call(pageConsole, ...args);
          },
          pageConsole,
          { defineAs: level },
        );
      }
    } catch (e) {
      record('warn', [`[Fox Bridge] could not hook console: ${e}`]);
    }
  }

  // The background page sets the flag from webNavigation.onCommitted in tabs a
  // session uses, which usually lands before the page's own scripts run.
  globalThis.__foxBridgeStartCapture = startCapture;
  if (globalThis.__foxBridgeCaptureWanted) startCapture();

  window.addEventListener(
    'error',
    (e) => {
      if (e.target && e.target.nodeType === 1) return; // resource errors show in the network log
      record('exception', [`${e.message} (${e.filename}:${e.lineno}:${e.colno})`]);
    },
    true,
  );
  window.addEventListener('unhandledrejection', (e) => record('exception', [`Unhandled rejection: ${fmtArg(e.reason)}`]));

  browser.runtime
    .sendMessage({ type: 'content:hello' })
    .then((r) => {
      if (r && r.capture) startCapture();
    })
    .catch(() => {});

  // ---- dispatch -------------------------------------------------------------------

  async function handle(msg) {
    switch (msg.op) {
      case 'viewport':
        if (msg.hideOverlay) setHidden(true);
        return { width: innerWidth, height: innerHeight, scrollX, scrollY, dpr: devicePixelRatio };
      case 'presence':
        showActive(msg.label, msg.summary);
        return { ok: true };
      case 'dot_on':
        dotStart(msg);
        return { ok: true };
      case 'dot_off':
        dotStop();
        return { ok: true };
      case 'presence_hide':
        setHidden(true);
        return { ok: true };
      case 'presence_show':
        setHidden(false);
        return { ok: true };
      case 'banner_show':
        return showBanner(msg.spec);
      case 'banner_hide':
        hideBanner(msg.id);
        return { ok: true };
      case 'drop_files':
        return dropFiles(msg);
      case 'capture':
        startCapture();
        return { ok: true };
      case 'tree':
        return tree(msg);
      case 'find':
        return find(msg);
      case 'pointer':
        return pointer(msg);
      case 'drag':
        return drag(msg);
      case 'type':
        return typeText(msg);
      case 'key':
        return keys(msg);
      case 'scroll':
        return scroll(msg);
      case 'scroll_to': {
        const el = resolveRef(msg.ref);
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        return { text: `Scrolled ${describeEl(el)} into view.` };
      }
      case 'form_input':
        return formInput(msg);
      case 'upload':
        return upload(msg);
      case 'text':
        return pageText(msg);
      case 'eval_page':
        return evalPage(msg);
      case 'console': {
        const wasCapturing = capturing;
        startCapture();
        const entries = logs.slice();
        if (msg.clear) logs.length = 0;
        return { entries, wasCapturing };
      }
      default:
        return { error: `Unknown page command: ${msg.op}` };
    }
  }

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.op) return undefined;
    if (typeof msg.prefix === 'string') prefix = msg.prefix;
    return handle(msg).catch((e) => ({ error: String((e && e.message) || e) }));
  });
})();
