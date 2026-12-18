/* =====================================================================
   Saved CVs. Every finished optimisation is kept here, so the user
   uploads a CV once and then just keeps pasting job descriptions: each
   run becomes its own entry with a page thumbnail, an open button and a
   cross to delete it. Storage is localStorage on this device only.
   Exposes window.Library
   ===================================================================== */
(function () {
  'use strict';
  const RB = window.RB;
  const KEY = 'atsResumeBuilder.library';
  const MAX = 25;                 // keeps the panel usable and well inside the storage quota
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = n => `<svg class="ic" aria-hidden="true"><use href="#i-${n}"></use></svg>`;

  /* ---------------- storage ---------------- */
  function read() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
      const items = raw && Array.isArray(raw.items) ? raw.items : [];
      return items.filter(it => it && it.id && it.state);
    } catch (e) { return []; }
  }
  /* Dropping the oldest entries is the right answer to a full quota: the
     resume being worked on matters more than a months-old run. */
  function write(items) {
    let rest = items.slice(0, MAX);
    for (;;) {
      try { localStorage.setItem(KEY, JSON.stringify({ v: 1, items: rest })); return true; }
      catch (e) {
        if (rest.length <= 1) { try { localStorage.removeItem(KEY); } catch (e2) { /* ignore */ } return false; }
        rest = rest.slice(0, rest.length - 1);
      }
    }
  }

  function list() { return read(); }
  function count() { return read().length; }
  function get(id) { return read().find(it => it.id === id) || null; }
  function remove(id) { const items = read().filter(it => it.id !== id); write(items); return items; }
  function clear() { try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ } return []; }

  /* Newest first. A re-run for the same posting replaces its entry rather
     than piling up near-identical cards. */
  function add(entry) {
    const items = read();
    const it = {
      id: 'cv_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      role: String(entry.role || '').slice(0, 80),
      company: String(entry.company || '').slice(0, 60),
      jd: String(entry.jd || '').slice(0, 4000),
      jdKey: jdKey(entry.jd),
      state: entry.state,
      at: Date.now(),
      provider: String(entry.provider || ''),
      changes: Number(entry.changes) || 0
    };
    const next = [it].concat(items.filter(o => o.jdKey !== it.jdKey));
    write(next);
    return it;
  }
  function has(jd) { const k = jdKey(jd); return !!k && read().some(o => o.jdKey === k); }
  function jdKey(jd) { return String(jd || '').replace(/\s+/g, ' ').trim().slice(0, 300).toLowerCase(); }

  /* ---------------- naming a run ----------------
     The AI already returns the posting's own job title; when it does not,
     fall back to the kind of line a posting usually opens with. */
  const NOISE = /^(about|who we are|overview|summary|responsibilities|requirements|qualifications|what you|the role|job description|benefits|apply)\b/i;
  function roleFromJd(jd) {
    const lines = String(jd || '').split('\n').map(s => s.trim()).filter(Boolean);
    for (const l of lines.slice(0, 12)) {
      const m = l.match(/^(?:job\s*title|position|role)\s*[:\-–]\s*(.+)$/i);
      if (m) return m[1].trim().slice(0, 80);
    }
    for (const l of lines.slice(0, 6)) {
      if (l.length > 70 || NOISE.test(l)) continue;
      if (/[.!?]$/.test(l)) continue;
      if (/[a-z]/i.test(l)) return l.replace(/\s*[|–-]\s*.*$/, '').trim().slice(0, 80);
    }
    return 'Tailored CV';
  }
  function companyFromJd(jd) {
    const head = String(jd || '').slice(0, 1200);
    const tidy = v => v.trim().replace(/[.,;:\s]+$/, '').slice(0, 60);
    let m = head.match(/^[ \t]*(?:company|employer|organisation|organization)[ \t]*[:\-–][ \t]*(.+)$/im);
    if (m) return tidy(m[1]);
    // Stay on one line: "at Acme Robotics." must not run into the next line.
    m = head.match(/\bat[ \t]+([A-Z][\w&.'-]*(?:[ \t]+[A-Z][\w&.'-]*){0,3})/);
    if (m) return tidy(m[1]);
    return '';
  }

  /* ---------------- rendering ---------------- */
  let root = null, emit = null, io = null;

  function when(ts) {
    const d = new Date(ts);
    const days = Math.floor((Date.now() - ts) / 86400000);
    if (days <= 0) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (days === 1) return 'Yesterday';
    if (days < 7) return days + ' days ago';
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  }

  function cardHtml(it) {
    const sub = [it.company, when(it.at)].filter(Boolean).join(' · ');
    const label = it.role || 'Tailored CV';
    return `<article class="lib-card" data-id="${esc(it.id)}">
      <button type="button" class="lib-open" data-lib-open="${esc(it.id)}" title="Open ${esc(label)}">
        <span class="lib-thumb" data-thumb="${esc(it.id)}"><span class="lib-thumb-skel"></span></span>
        <span class="lib-meta"><b>${esc(label)}</b><small>${esc(sub)}</small></span>
      </button>
      <button type="button" class="lib-del" data-lib-del="${esc(it.id)}" title="Delete this CV" aria-label="Delete ${esc(label)}">${icon('x')}</button>
    </article>`;
  }

  /* Thumbnails are real resume pages scaled down, so the card shows what the
     PDF will look like. They are built only when scrolled into view - a dozen
     full resume renders on every repaint would undo the speed work. */
  function paintThumb(host, it) {
    if (!host || !it || host.dataset.done === '1') return;
    // Width is zero while the panel is still hidden; leave the skeleton and
    // let the next pass draw it, or the whole card lays out at the wrong size.
    const w = host.clientWidth;
    if (!w) return;
    host.dataset.done = '1';
    const s = it.state && it.state.settings ? it.state.settings : {};
    const paper = s.paper === 'a4' ? 'a4' : 'letter';
    const pageW = paper === 'a4' ? 210 / 25.4 * 96 : 8.5 * 96;
    const pageH = paper === 'a4' ? 297 / 25.4 * 96 : 11 * 96;
    const scale = w / pageW;
    const page = document.createElement('div');
    page.className = 'page lib-page';
    page.dataset.paper = paper;
    page.style.setProperty('--r-font', RB.FONT_STACKS[s.font] || s.font || '');
    page.style.setProperty('--r-fs', (s.fontSize || 10.5) + 'pt');
    page.style.setProperty('--r-lh', s.lineHeight || 1.35);
    page.style.setProperty('--r-gap', s.sectionGap || 1);
    page.style.setProperty('--r-accent', s.accent || '#1f3a5f');
    page.style.setProperty('--r-margin', (s.margin == null ? 0.6 : s.margin) + 'in');
    page.style.transform = `scale(${scale})`;
    try { page.innerHTML = window.Preview.render(RB.normalize(it.state)); } catch (e) { page.innerHTML = ''; }
    host.innerHTML = '';
    // An explicit height, rather than aspect-ratio alone: the card must have
    // its final size the moment it is laid out, or the grid row keeps the
    // skeleton's height and the title underneath is clipped away.
    host.style.height = Math.round(pageH * scale) + 'px';
    host.appendChild(page);
  }

  function observeThumbs(items) {
    if (io) io.disconnect();
    const byId = {};
    items.forEach(it => { byId[it.id] = it; });
    const hosts = [...root.querySelectorAll('[data-thumb]')].filter(h => h.dataset.done !== '1');
    if (!hosts.length) return;
    if (!('IntersectionObserver' in window)) { hosts.forEach(h => paintThumb(h, byId[h.dataset.thumb])); return; }
    io = new IntersectionObserver(entries => {
      entries.forEach(en => {
        if (!en.isIntersecting) return;
        paintThumb(en.target, byId[en.target.dataset.thumb]);
        if (en.target.dataset.done === '1') io.unobserve(en.target);
      });
    }, { root: root.querySelector('.lib-list'), rootMargin: '200px' });
    hosts.forEach(h => io.observe(h));
  }

  /* Keyed update, not innerHTML: a card that is already on screen keeps the
     thumbnail it has already drawn. Rebuilding the list on every save meant
     re-rendering every saved resume each time one was added, which got
     slower the more the user had - the opposite of the point. */
  function render() {
    if (!root) return;
    const items = read();
    const listEl = root.querySelector('#libList');
    const foot = root.querySelector('#libFoot');
    const countEl = root.querySelector('#libCount');
    if (countEl) countEl.textContent = items.length;
    if (foot) foot.hidden = !items.length;
    if (!listEl) return;
    if (!items.length) {
      listEl.innerHTML = `<div class="lib-empty">${icon('file-text')}<b>No saved CVs yet</b><span>Each job description you paste produces a CV, and it is kept here so you never have to upload again.</span></div>`;
      if (io) { io.disconnect(); io = null; }
      if (emit) emit('count', { count: 0 });
      return;
    }
    const empty = listEl.querySelector('.lib-empty'); if (empty) empty.remove();
    const have = {};
    [...listEl.querySelectorAll('.lib-card')].forEach(el => { have[el.dataset.id] = el; });
    const frag = document.createDocumentFragment();
    items.forEach(it => {
      let el = have[it.id];
      if (el) delete have[it.id];
      else { const tmp = document.createElement('div'); tmp.innerHTML = cardHtml(it); el = tmp.firstElementChild; }
      frag.appendChild(el);          // moves the existing node, keeping its thumbnail
    });
    Object.keys(have).forEach(id => have[id].remove());
    listEl.appendChild(frag);
    observeThumbs(items);
    if (emit) emit('count', { count: items.length });
  }

  function init(el, cb) {
    root = el; emit = cb || null;
    root.addEventListener('click', e => {
      const del = e.target.closest('[data-lib-del]');
      if (del) { e.preventDefault(); emit && emit('delete', { id: del.dataset.libDel }); return; }
      const open = e.target.closest('[data-lib-open]');
      if (open) { e.preventDefault(); emit && emit('open', { id: open.dataset.libOpen }); return; }
      if (e.target.closest('#libClear')) { emit && emit('clear'); return; }
      if (e.target.closest('#libClose')) { emit && emit('close'); return; }
    });
    render();
  }

  window.Library = { init, render, list, count, get, add, remove, clear, has, roleFromJd, companyFromJd, MAX };
})();
