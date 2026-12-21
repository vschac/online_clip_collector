// Clip Collector — frontend. Vanilla JS, no build step.
import { GLOSSARY } from './glossary.js';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;
const LS = {
  get(k, d) { try { const v = localStorage.getItem('cc.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('cc.' + k, JSON.stringify(v)); } catch {} },
};
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

async function api(path, body) {
  const opts = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
  return j;
}

// ───────────── state ─────────────
const S = {
  tree: null, cur: LS.get('cur', ''), files: [], view: [], sel: new Set(), anchor: null, focus: null,
  jobs: new Map(), inbox: [], presets: [], caps: {}, config: { pinned: [], autoConvert: {}, osc: {} }, bookmarklet: '',
  collapsed: new Set(LS.get('collapsed', [])), newRefs: new Set(), pendingSelect: null, filesSig: '',
};

// ───────────── formatting ─────────────
function fmtDur(s) {
  if (!s) return '';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
}
function fmtSize(n) { const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`; }
function fmtFps(f) { return f ? (Number.isInteger(f) ? f : f.toFixed(2)) + 'fps' : ''; }
const media = f => `/media?ref=${enc(f.ref)}`;
const proxy = f => `/proxy?ref=${enc(f.ref)}`;
const thumb = f => `/thumb?ref=${enc(f.ref)}&v=${Math.round(f.mtime)}`;
const absToRef = abs => {
  const root = S.config.libraryRoot;
  return abs.startsWith(root + '/') ? 'lib:' + abs.slice(root.length + 1) : null;
};
const relDir = ref => { const p = ref.slice(4); const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); };
const srcHost = url => { try { const h = new URL(url).hostname.replace(/^www\./, ''); return /youtu/.test(h) ? 'youtube' : /pinterest|pin\.it/.test(h) ? 'pinterest' : h; } catch { return ''; } };
const presetLabel = key => (S.presets.find(p => p.key === key) || {}).label || key;
const folderLabel = rel => '/' + rel;

// ───────────── toasts & menu ─────────────
function toast(msg, kind = '', ms = 2600) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'err' ? Math.max(ms, 5000) : ms);
}
const fail = e => toast(e.message || String(e), 'err');

const menu = $('#menu');
function showMenu(items, x, y) {
  menu.innerHTML = '';
  for (const it of items) {
    if (it === 'sep') { menu.insertAdjacentHTML('beforeend', '<div class="sep"></div>'); continue; }
    if (it.lbl) { menu.insertAdjacentHTML('beforeend', `<div class="lbl">${esc(it.lbl)}</div>`); continue; }
    const d = document.createElement('div');
    d.className = 'mi' + (it.on ? ' on' : '') + (it.dis ? ' dis' : '');
    d.innerHTML = `<span>${esc(it.label)}</span>${it.k ? `<span class="k">${esc(it.k)}</span>` : ''}`;
    if (it.title) d.title = it.title;
    d.onclick = () => { hideMenu(); it.act && Promise.resolve(it.act()).catch(fail); };
    menu.append(d);
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(6, Math.min(x, innerWidth - r.width - 6)) + 'px';
  menu.style.top = Math.max(6, Math.min(y, innerHeight - r.height - 6)) + 'px';
}
function hideMenu() { menu.hidden = true; }
document.addEventListener('mousedown', e => { if (!menu.hidden && !menu.contains(e.target)) hideMenu(); });
window.addEventListener('blur', hideMenu);

// Cancel buttons are type=button so Enter submits the primary action, not Cancel.
$$('[data-close]').forEach(b => { b.onclick = () => b.closest('dialog').close('cancel'); });

function askText(title, value = '', selectStem = false) {
  const dlg = $('#promptDlg'), inp = $('#promptInput');
  $('#promptTitle').textContent = title;
  inp.value = value;
  dlg.returnValue = '';
  dlg.showModal();
  inp.focus();
  const dot = value.lastIndexOf('.');
  if (selectStem && dot > 0) inp.setSelectionRange(0, dot); else inp.select();
  return new Promise(res => dlg.addEventListener('close', () => res(dlg.returnValue === 'ok' && inp.value.trim() ? inp.value.trim() : null), { once: true }));
}

// ───────────── tree ─────────────
function flatFolders(n = S.tree, out = []) { if (!n) return out; out.push(n.rel); n.children.forEach(c => flatFolders(c, out)); return out; }
function findNode(rel, n = S.tree) { if (!n) return null; if (n.rel === rel) return n; for (const c of n.children) { const f = findNode(rel, c); if (f) return f; } return null; }

function renderTree() {
  if (!S.tree) return;
  const rootName = (S.config.libraryRoot || 'library').split('/').pop();
  const out = [];
  const walk = (n, depth) => {
    const kids = n.children.length, open = !S.collapsed.has(n.rel);
    const key = S.config.pinned.indexOf(n.rel);
    const auto = S.config.autoConvert[n.rel];
    out.push(`<div class="node${n.rel === S.cur ? ' cur' : ''}" data-rel="${esc(n.rel)}" style="--depth:${depth}">`
      + (key >= 0 ? `<kbd class="key" title="Press ${key + 1} to open this folder, or to move selected clips here">${key + 1}</kbd>` : '')
      + `<span class="tw">${kids ? (open ? '▾' : '▸') : ''}</span>`
      + `<span class="nm">${esc(n.rel ? n.name : rootName)}</span>`
      + (auto ? `<span class="auto" title="Files filed here auto-convert to ${esc(presetLabel(auto))}">→${esc(presetLabel(auto))}</span>` : '')
      + `<span class="ct" title="${n.count} file${n.count === 1 ? '' : 's'} in this folder">${n.count || ''}</span><button class="icon sm more" title="Folder options">⋯</button></div>`);
    if (kids && open) n.children.forEach(c => walk(c, depth + 1));
  };
  walk(S.tree, 0);
  $('#tree').innerHTML = out.join('');
}

const tree = $('#tree');
tree.addEventListener('click', e => {
  const node = e.target.closest('.node'); if (!node) return;
  const rel = node.dataset.rel;
  if (e.target.closest('.more')) { const r = e.target.getBoundingClientRect(); return folderMenu(rel, r.left, r.bottom + 2); }
  if (e.target.closest('.tw') && findNode(rel)?.children.length) {
    S.collapsed.has(rel) ? S.collapsed.delete(rel) : S.collapsed.add(rel);
    LS.set('collapsed', [...S.collapsed]);
    return renderTree();
  }
  navigate(rel);
});
tree.addEventListener('contextmenu', e => {
  const node = e.target.closest('.node'); if (!node) return;
  e.preventDefault(); folderMenu(node.dataset.rel, e.clientX, e.clientY);
});

function folderMenu(rel, x, y) {
  const key = S.config.pinned.indexOf(rel);
  const auto = S.config.autoConvert[rel] || '';
  const items = [
    { label: 'New subfolder…', k: 'N', act: () => newFolder(rel) },
    { label: key >= 0 ? 'Change hotkey…' : 'Assign hotkey…', k: key >= 0 ? String(key + 1) : '', act: () => keyMenu(rel, x, y) },
    { label: 'Reveal in Finder', act: () => api('/api/reveal-folder', { rel }) },
    { label: 'Send folder path to TD', act: () => api('/api/td', { rel }).then(() => toast('Sent to TD', 'ok')) },
    { label: 'Copy folder path', act: () => copyText(S.config.libraryRoot + (rel ? '/' + rel : '')) },
  ];
  if (rel) items.push({ label: 'Rename…', act: () => renameFolder(rel) }, { label: 'Move folder to Trash', act: () => trashFolder(rel) });
  items.push('sep', { lbl: 'Auto-convert files filed here' }, { label: 'Off', on: !auto, act: () => setAuto(rel, '') });
  for (const p of S.presets.filter(p => p.kind !== 'image')) items.push({ label: p.label, on: auto === p.key, dis: !p.available, title: p.hint, act: () => setAuto(rel, p.key) });
  showMenu(items, x, y);
}

function keyMenu(rel, x, y) {
  const cur = S.config.pinned.indexOf(rel);
  const items = [{ lbl: `Hotkey for ${folderLabel(rel)}` }];
  for (let i = 0; i < 9; i++) {
    const owner = S.config.pinned[i];
    items.push({ label: owner == null ? '(free)' : owner === rel ? folderLabel(owner) : `${folderLabel(owner)} — replace`, k: String(i + 1), on: i === cur, act: () => assignKey(rel, i + 1) });
  }
  if (cur >= 0) items.push('sep', { label: 'Remove hotkey', act: () => assignKey(rel, 0) });
  showMenu(items, x, y);
}
async function assignKey(rel, key) { S.config = { ...S.config, ...(await api('/api/config', { assignKey: { rel, key } })) }; renderTree(); }
async function setAuto(rel, preset) {
  S.config = { ...S.config, ...(await api('/api/config', { autoConvert: { [rel]: preset } })) };
  renderTree();
  if (preset) toast(`Clips filed into ${folderLabel(rel)} will auto-convert to ${presetLabel(preset)}`, 'ok');
}
async function newFolder(parent = S.cur) {
  const name = await askText(`New folder in ${folderLabel(parent)}`);
  if (!name) return;
  const { rel } = await api('/api/mkdir', { rel: parent ? `${parent}/${name}` : name });
  S.collapsed.delete(parent);
  await refreshTree();
  navigate(rel);
}
async function renameFolder(rel) {
  const old = rel.split('/').pop();
  const name = await askText('Rename folder', old);
  if (!name || name === old) return;
  const { ref } = await api('/api/rename', { ref: 'lib:' + rel, name });
  const nrel = ref.slice(4);
  const fix = r => r === rel || r.startsWith(rel + '/') ? nrel + r.slice(rel.length) : r;
  if (S.cur === rel || S.cur.startsWith(rel + '/')) S.cur = fix(S.cur);
  await refreshTree(); navigate(S.cur);
}
async function trashFolder(rel) {
  const n = findNode(rel);
  if (!confirm(`Move folder "${rel}"${n && n.count ? ` and its ${n.count} file(s)` : ''} to the Trash?`)) return;
  await api('/api/trash-folder', { rel });
  if (S.cur === rel || S.cur.startsWith(rel + '/')) S.cur = rel.split('/').slice(0, -1).join('/');
  await refreshTree(); navigate(S.cur);
}

async function refreshTree() {
  const { tree, pinned } = await api('/api/tree');
  const was = S.config.pinned;
  S.tree = tree; S.config.pinned = pinned;
  pinned.forEach((rel, i) => { if (rel != null && was[i] == null && !was.includes(rel)) toast(`${folderLabel(rel)} got hotkey ${i + 1}`, 'ok'); });
  if (!findNode(S.cur)) S.cur = '';
  renderTree();
}
const refreshTreeSoon = debounce(() => refreshTree().catch(() => {}), 250);

const rememberFolder = debounce(rel => api('/api/config', { lastFolder: rel }).catch(() => {}), 600);
function navigate(rel) {
  if (rel !== S.cur) { S.sel.clear(); S.anchor = S.focus = null; }
  S.cur = rel; LS.set('cur', rel);
  // Expand ancestors so the current folder is visible.
  const parts = rel ? rel.split('/') : [];
  for (let i = 0; i < parts.length; i++) S.collapsed.delete(parts.slice(0, i).join('/'));
  renderTree(); renderCrumbs();
  $('#destLabel').textContent = folderLabel(rel);
  $('#dropHint b').textContent = folderLabel(rel);
  rememberFolder(rel);
  loadFiles();
}

function renderCrumbs() {
  const rootName = (S.config.libraryRoot || 'library').split('/').pop();
  const parts = S.cur ? S.cur.split('/') : [];
  let acc = '';
  const html = [`<a data-rel="">${esc(rootName)}</a>`];
  for (const p of parts) { acc = acc ? `${acc}/${p}` : p; html.push(`<span class="sep">/</span><a data-rel="${esc(acc)}">${esc(p)}</a>`); }
  const total = S.files.reduce((a, f) => a + f.size, 0);
  html.push(`<span class="meta">${S.files.length} file${S.files.length === 1 ? '' : 's'}${total ? ' · ' + fmtSize(total) : ''}</span>`);
  $('#crumbs').innerHTML = html.join('');
}
$('#crumbs').addEventListener('click', e => { const a = e.target.closest('a'); if (a) navigate(a.dataset.rel); });

// ───────────── files grid ─────────────
let loadSeq = 0;
async function loadFiles() {
  const seq = ++loadSeq, rel = S.cur;
  if (!S.files.length || S.filesDir !== rel) $('#grid').innerHTML = '<div class="empty">Loading…</div>';
  try {
    const { files } = await api(`/api/files?dir=${enc(rel)}`);
    if (seq !== loadSeq) return;
    S.files = files; S.filesDir = rel;
    const live = new Set(files.map(f => f.ref));
    for (const r of [...S.sel]) if (!live.has(r)) S.sel.delete(r);
    if (S.pendingSelect) { S.sel = new Set(S.pendingSelect.filter(r => live.has(r))); S.focus = [...S.sel][0] || null; S.pendingSelect = null; }
    renderGrid(); renderCrumbs();
  } catch (e) {
    if (seq !== loadSeq) return;
    if (/outside|ENOENT|not found/i.test(e.message) && rel) return navigate('');
    $('#grid').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}
const loadFilesSoon = debounce(loadFiles, 250);

function computeView() {
  const q = $('#filter').value.trim().toLowerCase(), kind = $('#kind').value, sort = $('#sort').value;
  let v = S.files.filter(f => (!kind || f.kind === kind) && (!q || f.name.toLowerCase().includes(q) || (f.codecLabel || '').toLowerCase().includes(q) || (f.source || '').toLowerCase().includes(q)));
  const cmp = {
    mtime: (a, b) => b.mtime - a.mtime,
    name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
    size: (a, b) => b.size - a.size,
    dur: (a, b) => (b.dur || 0) - (a.dur || 0),
  }[sort];
  return v.sort(cmp);
}

function badges(f) {
  const b = [];
  if (f.codecLabel) b.push(`<span class="b codec${f.codec === 'hap' ? ' hap' : ''}">${esc(f.codecLabel)}</span>`);
  if (f.w) b.push(`<span class="b">${f.w}×${f.h}</span>`);
  if (f.kind === 'video' && f.fps) b.push(`<span class="b">${fmtFps(f.fps)}</span>`);
  if (f.alpha) b.push('<span class="b alpha" title="Has an alpha channel">α</span>');
  if (f.vfr) b.push('<span class="b vfr" title="Variable frame rate — stutters and seeks badly in TD. Any video preset fixes it.">VFR</span>');
  if (f.kind === 'video' && !f.audio) b.push('<span class="b" title="No audio track">mute</span>');
  const h = srcHost(f.source);
  if (h) b.push(`<span class="b src" title="${esc(f.source)}">${esc(h)}</span>`);
  return b.join('');
}

function cardHTML(f) {
  const cls = ['card', S.sel.has(f.ref) && 'sel', S.focus === f.ref && 'focus', S.newRefs.has(f.ref) && 'new'].filter(Boolean).join(' ');
  const visual = f.kind === 'video' || f.kind === 'image';
  return `<div class="${cls}" data-ref="${esc(f.ref)}" draggable="true">
    <div class="th">${visual ? `<img loading="lazy" decoding="async" src="${thumb(f)}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'ph',textContent:'no preview'}))">` : `<span class="ph">${esc(f.kind === 'audio' ? '♪ audio' : (f.name.split('.').pop() || 'file'))}</span>`}
      ${f.dur ? `<span class="dur">${fmtDur(f.dur)}</span>` : ''}<span class="chk">✓</span><span class="scrub"></span></div>
    <div class="info"><div class="nm2" title="${esc(f.name)}">${esc(f.name)}</div><div class="badges">${badges(f)}<span class="b">${fmtSize(f.size)}</span></div></div>
  </div>`;
}

function renderGrid() {
  endHover();
  S.view = computeView();
  const grid = $('#grid');
  if (!S.view.length) {
    grid.innerHTML = S.files.length ? '<div class="empty">Nothing matches the filter.</div>'
      : `<div class="empty">This folder is empty. Paste a link (⌘V), drop files here, or file something from the Inbox.</div>`;
  } else grid.innerHTML = S.view.map(cardHTML).join('');
  S.newRefs.clear();
  updateSelUI();
}

function updateSelUI() {
  for (const c of $$('#grid .card')) {
    c.classList.toggle('sel', S.sel.has(c.dataset.ref));
    c.classList.toggle('focus', S.focus === c.dataset.ref && S.sel.size > 1);
  }
  const n = S.sel.size;
  $('#selbar').hidden = !n;
  $('#selCount').textContent = `${n} selected`;
}
const fileByRef = ref => S.files.find(f => f.ref === ref) || S.inbox.find(f => f.ref === ref);
const selFiles = () => [...S.sel].map(fileByRef).filter(Boolean);

const grid = $('#grid');
grid.addEventListener('click', e => {
  const card = e.target.closest('.card');
  if (!card) { if (e.target === grid) { S.sel.clear(); updateSelUI(); } return; }
  const ref = card.dataset.ref;
  if (e.shiftKey && S.anchor) {
    const refs = S.view.map(f => f.ref), a = refs.indexOf(S.anchor), b = refs.indexOf(ref);
    if (!e.metaKey) S.sel.clear();
    refs.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(r => S.sel.add(r));
  } else if (e.metaKey || e.ctrlKey || e.target.closest('.chk')) {
    S.sel.has(ref) ? S.sel.delete(ref) : S.sel.add(ref);
    S.anchor = ref;
  } else {
    S.sel = new Set([ref]); S.anchor = ref;
  }
  S.focus = ref;
  updateSelUI();
});
grid.addEventListener('dblclick', e => { const c = e.target.closest('.card'); if (c) openPreview(c.dataset.ref); });
grid.addEventListener('contextmenu', e => {
  const c = e.target.closest('.card'); if (!c) return;
  e.preventDefault();
  if (!S.sel.has(c.dataset.ref)) { S.sel = new Set([c.dataset.ref]); S.anchor = S.focus = c.dataset.ref; updateSelUI(); }
  showMenu([
    { label: 'Preview', k: 'Space', act: () => openPreview(c.dataset.ref) },
    { label: 'Convert…', k: 'C', act: () => openConvert() },
    { label: 'Move to…', k: 'M', act: () => moveMenu(e.clientX, e.clientY) },
    { label: 'Rename…', k: '↵', act: rename },
    'sep',
    { label: 'Reveal in Finder', k: 'R', act: reveal },
    { label: 'Open in default app', act: () => Promise.all(selFiles().map(f => api('/api/open', { ref: f.ref }))) },
    { label: 'Copy path', k: '⌘⇧C', act: copyPaths },
    { label: 'Send to TD', k: 'T', act: sendTD },
    'sep',
    { label: 'Move to Trash', k: '⌫', act: trash },
  ], e.clientX, e.clientY);
});

// Hover scrub: move the mouse across a thumbnail to scrub through the clip.
let hover = null;
function startHover(card) {
  const f = fileByRef(card.dataset.ref);
  if (!f || f.kind !== 'video') return;
  const th = $('.th', card);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  hover = { card, f, v, th, want: null, ready: false, timer: 0 };
  const go = () => {
    if (hover?.v !== v) return;
    if (!f.playable) th.insertAdjacentHTML('beforeend', '<span class="spin">building preview…</span>');
    v.src = f.playable ? media(f) : proxy(f);
    th.append(v);
  };
  // Proxies cost an encode, so only ask for one when the pointer rests for a moment.
  hover.timer = setTimeout(go, f.playable ? 60 : 350);
  v.addEventListener('loadedmetadata', () => { hover && hover.v === v && (hover.ready = true, $('.spin', th)?.remove(), seek()); });
  v.addEventListener('seeked', () => seek());
  v.addEventListener('error', () => { $('.spin', th)?.remove(); v.remove(); });
}
function seek() {
  if (!hover || !hover.ready || hover.v.seeking || hover.want == null) return;
  const d = hover.v.duration;
  if (isFinite(d) && d > 0) hover.v.currentTime = Math.min(d - 0.05, hover.want * d);
  hover.want = null;
}
function endHover() {
  if (!hover) return;
  clearTimeout(hover.timer);
  hover.v.removeAttribute('src'); hover.v.load(); hover.v.remove();
  $('.spin', hover.th)?.remove();
  const sb = $('.scrub', hover.th); if (sb) sb.style.width = '0';
  hover = null;
}
grid.addEventListener('mouseover', e => {
  const card = e.target.closest('.card');
  if (card === hover?.card) return;
  endHover();
  if (card) startHover(card);
});
grid.addEventListener('mouseleave', endHover);
grid.addEventListener('mousemove', e => {
  if (!hover) return;
  const r = hover.th.getBoundingClientRect();
  if (e.clientY > r.bottom) return;
  const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  hover.want = frac;
  const sb = $('.scrub', hover.th); if (sb) sb.style.width = frac * 100 + '%';
  seek();
});

// Drag clips (or inbox items) onto folders.
const DRAG_T = 'application/x-clip-refs';
document.addEventListener('dragstart', e => {
  const card = e.target.closest?.('.card, .ib');
  if (!card) return;
  let refs;
  if (card.classList.contains('card')) {
    if (!S.sel.has(card.dataset.ref)) { S.sel = new Set([card.dataset.ref]); S.anchor = S.focus = card.dataset.ref; updateSelUI(); }
    refs = [...S.sel];
  } else refs = [card.dataset.ref];
  e.dataTransfer.setData(DRAG_T, JSON.stringify(refs));
  e.dataTransfer.setData('text/plain', refs.map(r => fileByRef(r)?.path).filter(Boolean).join('\n'));
  e.dataTransfer.effectAllowed = 'copyMove';
  setDragGhost(e, card, refs);
  endHover();
});
// A small chip (thumbnail + name or count) instead of the browser's full-size card snapshot.
function setDragGhost(e, card, refs) {
  const g = document.createElement('div');
  g.className = 'drag-ghost';
  const img = $('img', card);
  if (img?.complete && img.naturalWidth) g.append(Object.assign(img.cloneNode(), { className: '', loading: 'eager' }));
  const label = refs.length > 1 ? `${refs.length} clips` : (fileByRef(refs[0])?.name || $('.nm2', card)?.textContent || 'clip');
  g.append(Object.assign(document.createElement('span'), { textContent: label }));
  document.body.append(g);
  e.dataTransfer.setDragImage(g, 14, 14);
  setTimeout(() => g.remove());
}
const isInternal = e => e.dataTransfer.types.includes(DRAG_T);
const isFiles = e => e.dataTransfer.types.includes('Files');
tree.addEventListener('dragover', e => {
  const node = e.target.closest('.node');
  if (!node || !(isInternal(e) || isFiles(e))) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = isInternal(e) ? 'move' : 'copy';
  $$('.node.drop').forEach(n => n !== node && n.classList.remove('drop'));
  node.classList.add('drop');
});
tree.addEventListener('dragleave', e => { const n = e.target.closest('.node'); if (n && !n.contains(e.relatedTarget)) n.classList.remove('drop'); });
tree.addEventListener('drop', e => {
  const node = e.target.closest('.node'); if (!node) return;
  e.preventDefault();
  node.classList.remove('drop');
  const rel = node.dataset.rel;
  if (isInternal(e)) moveTo(JSON.parse(e.dataTransfer.getData(DRAG_T)), rel).catch(fail);
  else uploadFiles(e.dataTransfer, rel);
});

let dragDepth = 0;
const center = $('#center');
center.addEventListener('dragenter', e => { if (!isFiles(e) || isInternal(e)) return; dragDepth++; $('#dropHint').classList.add('on'); });
center.addEventListener('dragleave', e => { if (!isFiles(e) || isInternal(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $('#dropHint').classList.remove('on'); } });
center.addEventListener('dragover', e => { if (isFiles(e) && !isInternal(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
center.addEventListener('drop', e => {
  if (!isFiles(e) || isInternal(e)) return;
  e.preventDefault(); dragDepth = 0; $('#dropHint').classList.remove('on');
  uploadFiles(e.dataTransfer, S.cur);
});
document.addEventListener('dragover', e => { if (isFiles(e)) e.preventDefault(); }); // never navigate away on a stray drop
document.addEventListener('drop', e => { if (isFiles(e)) e.preventDefault(); });

async function uploadFiles(dt, rel) {
  const items = [...(dt.items || [])];
  const files = [];
  for (let i = 0; i < dt.files.length; i++) {
    const entry = items[i]?.webkitGetAsEntry?.();
    if (entry?.isDirectory) { toast(`Skipped folder "${entry.name}" — drop the files inside it instead`, 'err'); continue; }
    files.push(dt.files[i]);
  }
  if (!files.length) return;
  toast(`Copying ${files.length} file${files.length > 1 ? 's' : ''} into ${folderLabel(rel)}…`);
  const refs = [];
  for (const f of files) {
    try {
      const { ref } = await fetch(`/api/upload?dir=${enc(rel)}&name=${enc(f.name || `pasted-${Date.now()}.png`)}`, { method: 'POST', body: f })
        .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error); return j; });
      refs.push(ref);
    } catch (e) { toast(`${f.name}: ${e.message}`, 'err'); }
  }
  refs.forEach(r => S.newRefs.add(r));
  if (rel === S.cur) { S.pendingSelect = refs; loadFiles(); }
  if (refs.length) toast(`Added ${refs.length} file${refs.length > 1 ? 's' : ''}`, 'ok');
}

// ───────────── actions ─────────────
async function moveTo(refs, rel) {
  if (!refs.length) return;
  const { moved } = await api('/api/move', { refs, dest: rel });
  moved.forEach(r => S.newRefs.add(r));
  refs.forEach(r => S.sel.delete(r));
  const auto = S.config.autoConvert[rel];
  toast(`Moved ${moved.length} → ${folderLabel(rel)}${auto ? ` · converting to ${presetLabel(auto)}` : ''}`, 'ok');
  loadFiles();
  return moved;
}
function moveMenu(x, y) {
  const refs = [...S.sel]; if (!refs.length) return;
  if (x == null) { const r = $('#selbar').getBoundingClientRect(); x = r.left + r.width / 2 - 100; y = r.top - 10; }
  const items = [{ label: 'New folder…', act: async () => {
    const name = await askText(`New folder in ${folderLabel(S.cur)}`); if (!name) return;
    const { rel } = await api('/api/mkdir', { rel: S.cur ? `${S.cur}/${name}` : name });
    await moveTo(refs, rel); refreshTree();
  } }, 'sep'];
  for (const rel of flatFolders()) {
    const k = S.config.pinned.indexOf(rel);
    items.push({ label: folderLabel(rel), k: k >= 0 ? String(k + 1) : '', dis: rel === S.cur && refs.every(r => r.startsWith('lib:')), act: () => moveTo(refs, rel) });
  }
  showMenu(items, x, Math.max(10, y - Math.min(items.length * 26, innerHeight * 0.7)));
}
async function rename() {
  const files = selFiles(); if (!files.length) return;
  if (files.length === 1) {
    const f = files[0];
    const name = await askText('Rename', f.name, true);
    if (!name || name === f.name) return;
    const { ref } = await api('/api/rename', { ref: f.ref, name });
    S.pendingSelect = [ref];
  } else {
    const base = await askText(`Rename ${files.length} files — base name (numbered _01, _02…)`, files[0].name.replace(/\.[^.]+$/, '').replace(/[_ -]*\d+$/, ''));
    if (!base) return;
    const pad = String(files.length).length < 2 ? 2 : String(files.length).length;
    const sorted = files.slice().sort((a, b) => S.view.indexOf(a) - S.view.indexOf(b));
    const refs = [];
    for (let i = 0; i < sorted.length; i++) {
      const f = sorted[i], ext = f.name.includes('.') ? f.name.slice(f.name.lastIndexOf('.')) : '';
      try { refs.push((await api('/api/rename', { ref: f.ref, name: `${base}_${String(i + 1).padStart(pad, '0')}${ext}` })).ref); } catch (e) { toast(`${f.name}: ${e.message}`, 'err'); }
    }
    S.pendingSelect = refs;
  }
  loadFiles();
}
const reveal = () => { const f = selFiles()[0]; if (f) return api('/api/reveal', { ref: f.ref }); };
async function copyText(t) { await navigator.clipboard.writeText(t); toast('Copied path' + (t.includes('\n') ? 's' : ''), 'ok', 1400); }
const copyPaths = () => copyText(selFiles().map(f => f.path).join('\n'));
async function sendTD() {
  const refs = [...S.sel]; if (!refs.length) return;
  await api('/api/td', { refs });
  toast(`Sent ${refs.length} to TouchDesigner (${S.config.osc.host}:${S.config.osc.port})`, 'ok');
}
async function trash() {
  const refs = [...S.sel]; if (!refs.length) return;
  await api('/api/trash', { refs });
  S.sel.clear();
  toast(`Moved ${refs.length} to the Trash`, 'ok');
  loadFiles();
}

$('#selbar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const act = b.dataset.act;
  const r = b.getBoundingClientRect();
  ({
    convert: () => openConvert(), move: () => moveMenu(r.left, r.top), rename, reveal, copy: copyPaths, td: sendTD, trash,
    clear: () => { S.sel.clear(); updateSelUI(); },
  })[act]?.().catch?.(fail);
});

// ───────────── convert dialog ─────────────
let convRefs = [], convPreset = LS.get('preset', '');
function openConvert(refs = [...S.sel]) {
  if (!refs.length) return toast('Select some clips first');
  convRefs = refs;
  const files = refs.map(fileByRef).filter(Boolean);
  const kinds = new Set(files.map(f => f.kind));
  const fits = p => p.kind === 'video' ? kinds.has('video') : p.kind === 'audio' ? kinds.has('video') || kinds.has('audio') : kinds.has('image');
  const groups = {};
  for (const p of S.presets) (groups[p.group] ||= []).push(p);
  $('#presets').innerHTML = Object.entries(groups).map(([g, ps]) => `<div class="pg"><h4>${esc(g)}</h4><div class="items">${ps.map(p =>
    `<button type="button" class="preset${p.available ? '' : ' na'}" data-key="${p.key}" ${p.available && fits(p) ? '' : 'disabled'} title="${esc(p.hint || p.desc)}"><b>${esc(p.label)}</b><span>${esc(p.available ? p.desc : p.hint)}</span></button>`).join('')}</div></div>`).join('');
  const opts = LS.get('convOpts', {});
  const form = $('#convertDlg form');
  form.fps.value = opts.fps || 'source'; form.width.value = opts.width || ''; form.crop.value = opts.crop || ''; form.audio.checked = opts.audio !== false;
  // Trimming applies to a single video or audio clip; times come from the preview's in/out points.
  const one = files.length === 1 && (files[0].kind === 'video' || files[0].kind === 'audio') ? files[0] : null;
  $('#trimOpt').hidden = !one;
  const t = one && trims.get(one.ref);
  form.start.value = t ? fmtT(t.in) : ''; form.end.value = t && t.out != null ? fmtT(t.out) : '';
  form.start.setCustomValidity(''); form.end.setCustomValidity('');
  $('#convCount').textContent = `${files.length} file${files.length > 1 ? 's' : ''}`;
  const usable = $$('#presets .preset:not([disabled])').map(b => b.dataset.key);
  pickPreset(usable.includes(convPreset) ? convPreset : usable[0] || '');
  $('#convertDlg').returnValue = '';
  $('#convertDlg').showModal();
}
function pickPreset(key) {
  convPreset = key;
  $$('#presets .preset').forEach(b => b.classList.toggle('on', b.dataset.key === key));
  $('#convGo').disabled = !key;
}
$('#presets').addEventListener('click', e => { const b = e.target.closest('.preset'); if (b && !b.disabled) pickPreset(b.dataset.key); });
$('#presets').addEventListener('dblclick', e => { const b = e.target.closest('.preset'); if (b && !b.disabled) { pickPreset(b.dataset.key); $('#convertDlg').close('go'); } });
// Check the trim times before the dialog closes, so a typo keeps it open.
function readTrim() {
  const form = $('#convertDlg form');
  if ($('#trimOpt').hidden) return null;
  const a = parseT(form.start.value), b = parseT(form.end.value), d = fileByRef(convRefs[0])?.dur || Infinity;
  form.start.setCustomValidity(Number.isNaN(a) ? 'Use seconds or m:ss.ms, e.g. 0:12.5' : a >= d ? 'Start is past the end of the clip' : '');
  form.end.setCustomValidity(Number.isNaN(b) ? 'Use seconds or m:ss.ms, e.g. 0:18' : b != null && b <= (a || 0) ? 'End must be after start' : '');
  return form.start.validity.valid && form.end.validity.valid ? { start: a || 0, end: b } : undefined;
}
$('#convertDlg form').addEventListener('input', e => { if (e.target.name === 'start' || e.target.name === 'end') e.target.setCustomValidity(''); });
$('#convertDlg form').addEventListener('submit', e => {
  if (e.submitter?.value !== 'go' || readTrim() !== undefined) return;
  e.preventDefault();
  const form = $('#convertDlg form');
  (form.start.validity.valid ? form.end : form.start).reportValidity();
});
$('#convertDlg').addEventListener('close', async () => {
  if ($('#convertDlg').returnValue !== 'go' || !convPreset) return;
  const form = $('#convertDlg form');
  const opts = { fps: form.fps.value, width: form.width.value, crop: form.crop.value, audio: form.audio.checked };
  LS.set('convOpts', opts); LS.set('preset', convPreset);
  const trim = readTrim();
  if (trim && (trim.start > 0 || trim.end != null)) {
    Object.assign(opts, trim);
    trims.set(convRefs[0], { in: trim.start, out: trim.end });
  } else if (trim) trims.delete(convRefs[0]);
  const p = S.presets.find(x => x.key === convPreset);
  const ok = f => p.kind === 'video' ? f.kind === 'video' : p.kind === 'audio' ? f.kind === 'video' || f.kind === 'audio' : f.kind === 'image';
  const files = convRefs.map(fileByRef).filter(Boolean);
  const refs = files.filter(ok).map(f => f.ref);
  try {
    if (!refs.length) throw new Error(`None of the selected files can be converted with ${p.label}`);
    await api('/api/convert', { refs, preset: convPreset, opts });
    toast(`Converting ${refs.length} → ${p.label}${refs.length < files.length ? ` (skipped ${files.length - refs.length} of the wrong type)` : ''}`, 'ok');
  } catch (e) { fail(e); }
});

// ───────────── preview ─────────────
let previewRef = null;
function openPreview(ref) {
  const f = fileByRef(ref); if (!f) return;
  previewRef = ref; trimUI = null;
  const browserImg = /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(f.name);
  const stage = f.kind === 'video' ? `<video src="${f.playable ? media(f) : proxy(f)}" controls autoplay loop muted playsinline></video>`
    : f.kind === 'image' ? `<img src="${browserImg ? media(f) : thumb(f)}" alt="">`
    : f.kind === 'audio' ? `<audio src="${media(f)}" controls autoplay></audio>` : '<span class="ph">no preview</span>';
  const GLOSS_ROW = { Codec: 'codec', 'Frame rate': 'fps', 'Pixel fmt': 'pixfmt', Alpha: 'alpha', Audio: 'mute' };
  const row = (k, v) => v ? `<dt>${GLOSS_ROW[k] ? `<a data-gloss="${GLOSS_ROW[k]}" title="What is this?">${k}</a>` : k}</dt><dd>${v}</dd>` : '';
  const trimmable = (f.kind === 'video' || f.kind === 'audio') && f.dur > 0;
  $('#previewBody').innerHTML = `<div class="main"><div class="stage">${stage}</div>${trimmable ? TRIM_BAR : ''}</div><div class="side">
    <h2>${esc(f.name)}</h2>
    <dl>
      ${row('Codec', esc(f.codecLabel))}${row('Size', f.w ? `${f.w}×${f.h}` : '')}
      ${row('Frame rate', f.fps ? `${fmtFps(f.fps)}${f.vfr ? ' <span class="b vfr">VFR</span>' : ''}` : '')}
      ${row('Duration', fmtDur(f.dur))}${row('Pixel fmt', esc(f.pix))}${row('Alpha', f.alpha ? 'yes' : '')}
      ${row('Audio', f.kind === 'video' ? (f.audio ? 'yes' : 'none') : '')}${row('File size', fmtSize(f.size))}
      ${row('Added', new Date(f.mtime).toLocaleString())}
      ${row('Source', f.source ? `<a href="${esc(f.source)}" target="_blank" rel="noreferrer">${esc(f.source)}</a>` : '')}
      ${row('Path', esc(f.path))}
    </dl>
    ${f.kind === 'video' && !f.playable ? '<p class="note">Your browser can’t play this codec, so this is a 480p preview copy.</p>' : ''}
    <div class="row">
      <button data-p="convert">Convert…</button><button data-p="reveal">Reveal</button><button data-p="copy">Copy path</button>
      <button data-p="td">Send to TD</button><button data-p="open">Open</button>
    </div>
    <p class="note">← → previous / next · ${trimmable ? '<kbd>I</kbd> <kbd>O</kbd> trim in / out · <kbd>,</kbd> <kbd>.</kbd> step a frame · ' : ''}Esc to close</p>
  </div>`;
  if (trimmable) setupTrim(f);
  const dlg = $('#previewDlg');
  if (!dlg.open) dlg.showModal();
}
$('#previewBody').addEventListener('click', e => {
  const b = e.target.closest('button[data-p]'); if (!b) return;
  const ref = previewRef, f = fileByRef(ref);
  const p = b.dataset.p;
  if (p === 'convert') { $('#previewDlg').close(); openConvert([ref]); }
  else if (p === 'trimonly') trimOnly(ref).catch(fail);
  else if (p === 'trim') { const has = trims.has(ref); $('#previewDlg').close(); openConvert([ref]); if (!has) toast('Set an in or out point first (I / O), or type the times here'); }
  else if (p === 'reveal') api('/api/reveal', { ref }).catch(fail);
  else if (p === 'copy') copyText(f.path).catch(fail);
  else if (p === 'td') api('/api/td', { refs: [ref] }).then(() => toast('Sent to TD', 'ok')).catch(fail);
  else if (p === 'open') api('/api/open', { ref }).catch(fail);
});
$('#previewDlg').addEventListener('close', () => { trimUI = null; $('#previewBody').innerHTML = ''; previewRef = null; });
$('#previewDlg').addEventListener('click', e => { if (e.target === $('#previewDlg')) $('#previewDlg').close(); });
$('#previewDlg').addEventListener('keydown', e => {
  if (e.key === 'T' && e.shiftKey && trimUI) { e.preventDefault(); trimOnly(previewRef).catch(fail); return; }
  if (trimUI && !e.metaKey && !e.ctrlKey && !e.altKey && trimUI.key(e.key.toLowerCase())) { e.preventDefault(); return; }
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const list = S.view.length && S.view.some(f => f.ref === previewRef) ? S.view : S.inbox;
  const i = list.findIndex(f => f.ref === previewRef);
  const n = list[i + (e.key === 'ArrowRight' ? 1 : -1)];
  if (n) { e.preventDefault(); openPreview(n.ref); if (list === S.view) { S.sel = new Set([n.ref]); S.anchor = S.focus = n.ref; updateSelUI(); } }
});

// ───────────── trim ─────────────
// In/out points per clip, in seconds (out null = to the end). Kept for the session so the
// Convert dialog (C) picks them up after the preview is closed.
const trims = new Map();
let trimUI = null;
const fmtT = s => { const m = Math.floor(s / 60); return `${m}:${(s - m * 60).toFixed(3).padStart(6, '0')}`; };
// "12.5", "1:02.25" or "1:02:03" → seconds; '' → null; anything else → NaN.
function parseT(str) {
  str = String(str ?? '').trim();
  if (!str) return null;
  if (!/^(\d+:){0,2}\d+(\.\d*)?$/.test(str)) return NaN;
  return str.split(':').reduce((a, p) => a * 60 + Number(p), 0);
}
const TRIM_BAR = `<div class="trim">
  <div class="track" title="Drag the handles to set in / out. Click to seek."><div class="range"></div><div class="head"></div><span class="hd in"></span><span class="hd out"></span></div>
  <div class="tr-row">
    <button type="button" data-tr="in" title="Set in point at the current frame (I)">In <kbd>I</kbd></button>
    <span class="tc t-in"></span><span class="dash">–</span><span class="tc t-out"></span>
    <button type="button" data-tr="out" title="Set out point at the current frame (O)">Out <kbd>O</kbd></button>
    <span class="len"></span>
    <button type="button" data-tr="clear" class="clr" title="Use the whole clip">Clear</button>
    <span class="grow"></span>
    <button type="button" data-p="trimonly" title="Cut out the in–out range and keep the format (Shift+T)">Trim <kbd>⇧T</kbd></button>
    <button type="button" data-p="trim" class="primary" title="Cut out the in–out range and convert it">Trim &amp; convert…</button>
  </div>
</div>`;
// Cut the in–out range out into name_trim.ext, keeping the format (the server picks copy or same-codec re-encode).
async function trimOnly(ref) {
  const t = trims.get(ref);
  if (!t) return toast('Set an in or out point first: open the preview (Space) and press I / O');
  await api('/api/convert', { refs: [ref], preset: 'trim', opts: { start: t.in, end: t.out } });
  toast(`Trimming ${fmtT(t.in)}–${t.out == null ? 'end' : fmtT(t.out)}`, 'ok');
}
function setupTrim(f) {
  const v = $('#previewBody .stage video, #previewBody .stage audio'), bar = $('#previewBody .trim');
  const track = $('.track', bar);
  const dur = () => v.duration > 0 && isFinite(v.duration) ? v.duration : f.dur;
  const get = () => trims.get(f.ref) || { in: 0, out: null };
  const frame = 1 / (f.fps || 30);
  function set(a, b) {
    const d = dur();
    a = Math.max(0, Math.min(a, d - frame));
    if (b != null && (b >= d - 0.001 || b <= a)) b = null;
    if (!a && b == null) trims.delete(f.ref); else trims.set(f.ref, { in: a, out: b });
    v.loop = !trims.has(f.ref);
    draw();
  }
  function draw() {
    const d = dur(), t = get(), out = t.out ?? d, pct = x => `${(x / d) * 100}%`;
    $('.range', bar).style.left = pct(t.in); $('.range', bar).style.right = `${100 - (out / d) * 100}%`;
    $('.hd.in', bar).style.left = pct(t.in); $('.hd.out', bar).style.left = pct(out);
    $('.t-in', bar).textContent = fmtT(t.in); $('.t-out', bar).textContent = fmtT(out);
    $('.len', bar).textContent = trims.has(f.ref) ? `${fmtT(out - t.in)} of ${fmtT(d)}` : 'whole clip';
    bar.classList.toggle('on', trims.has(f.ref));
    drawHead();
  }
  const drawHead = () => { $('.head', bar).style.left = `${(v.currentTime / dur()) * 100}%`; };
  const setIn = () => { const t = get(), c = v.currentTime; set(c, t.out != null && t.out <= c ? null : t.out); };
  const setOut = () => { const t = get(), c = v.currentTime; set(t.in >= c ? 0 : t.in, c); };
  const step = n => { v.pause(); v.currentTime = Math.max(0, Math.min(dur(), v.currentTime + n * frame)); };

  // Play only the trimmed range while it plays; scrubbing outside it while paused is fine.
  const keepInRange = () => {
    const t = get();
    if (!v.paused && t.out != null && v.currentTime >= t.out) v.currentTime = t.in;
    drawHead();
  };
  const tick = () => {
    if (!bar.isConnected) return;
    keepInRange();
    v.requestVideoFrameCallback ? v.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
  };
  v.addEventListener('ended', () => { if (trims.has(f.ref)) { v.currentTime = get().in; v.play(); } });
  v.addEventListener('loadedmetadata', draw);
  v.addEventListener('timeupdate', keepInRange);
  v.addEventListener('play', () => { const t = get(); if (v.currentTime < t.in || (t.out != null && v.currentTime >= t.out)) v.currentTime = t.in; });
  if (trims.has(f.ref)) { v.loop = false; v.currentTime = get().in; }

  track.addEventListener('pointerdown', e => {
    const r = track.getBoundingClientRect(), d = dur(), t = get();
    const at = x => Math.max(0, Math.min(1, (x - r.left) / r.width)) * d;
    const px = x => (x / d) * r.width + r.left;
    const which = Math.abs(e.clientX - px(t.in)) < 7 ? 'in' : Math.abs(e.clientX - px(t.out ?? d)) < 7 ? 'out' : 'seek';
    const wasPlaying = !v.paused;
    if (which !== 'seek') v.pause();
    const move = ev => {
      const x = at(ev.clientX), cur = get();
      if (which === 'in') set(Math.min(x, (cur.out ?? d) - frame), cur.out);
      else if (which === 'out') set(cur.in, Math.max(x, cur.in + frame));
      v.currentTime = which === 'in' ? get().in : which === 'out' ? (get().out ?? d) : x;
      drawHead();
    };
    move(e);
    track.setPointerCapture(e.pointerId);
    track.onpointermove = move;
    track.onpointerup = () => { track.onpointermove = track.onpointerup = null; if (which !== 'seek' && wasPlaying) { v.currentTime = get().in; v.play(); } };
  });
  bar.addEventListener('click', e => {
    const b = e.target.closest('button[data-tr]'); if (!b) return;
    b.blur();
    ({ in: setIn, out: setOut, clear: () => set(0, null) })[b.dataset.tr]();
  });
  trimUI = { key: k => { const fn = { i: setIn, o: setOut, ',': () => step(-1), '.': () => step(1) }[k]; if (fn) fn(); return !!fn; } };
  draw();
  tick();
}

// ───────────── jobs ─────────────
function jobHTML(j) {
  const pct = Math.round((j.progress || 0) * 100);
  const lane = j.kind === 'convert' ? 'convert' : j.kind === 'update' ? 'update' : 'download';
  const st = j.status === 'running' ? (j.progress ? `${pct}%` : '…') : j.status;
  let detail = j.detail || '';
  if (j.status === 'running' && j.kind === 'convert' && j.speed) detail = `${detail} · ${j.speed}`;
  if (j.status === 'done') detail = j.outputs.length ? `${j.outputs.length} file${j.outputs.length > 1 ? 's' : ''} → ${folderLabel(j.dest ?? relDir(absToRef(j.outputs[0]) || 'lib:'))}` : (j.detail || 'done');
  if (j.status === 'queued') detail = j.kind === 'download' ? `→ ${folderLabel(j.dest || '')}` : 'waiting for encoder';
  const btns = [];
  if (j.status === 'done' && j.outputs.length && absToRef(j.outputs[0])) btns.push('<button data-j="show">show</button>');
  if (j.status === 'queued' || j.status === 'running') btns.push('<button data-j="cancel">cancel</button>');
  if ((j.status === 'error' || j.status === 'canceled') && j.kind !== 'update') btns.push('<button data-j="retry">retry</button>');
  btns.push('<button data-j="log">log</button>');
  return `<div class="t"><span class="lane">${lane}</span><span class="tt" title="${esc(j.url || j.title)}">${esc(j.title)}</span><span class="st">${esc(st)}</span></div>
    <div class="bar"><i style="width:${j.status === 'done' ? 100 : pct}%"></i></div>
    <div class="d"><span class="dt" title="${esc(detail)}">${esc(detail)}</span>${btns.join('')}</div>`;
}
function renderJob(j) {
  const box = $('#jobs');
  let el = box.querySelector(`.job[data-id="${j.id}"]`);
  if (!el) {
    $('.empty', box)?.remove();
    el = document.createElement('div');
    el.dataset.id = j.id;
    const after = [...box.children].find(c => +c.dataset.id < j.id);
    box.insertBefore(el, after || null);
  }
  el.className = `job ${j.status}`;
  el.innerHTML = jobHTML(j);
  updateJobCount();
}
function renderJobs() {
  $('#jobs').innerHTML = S.jobs.size ? '' : '<div class="empty">No jobs yet.</div>';
  [...S.jobs.values()].sort((a, b) => a.id - b.id).forEach(renderJob);
  updateJobCount();
}
function updateJobCount() {
  const active = [...S.jobs.values()].filter(j => j.status === 'running' || j.status === 'queued').length;
  $('#jobCount').textContent = active ? `${active} active` : '';
  document.title = active ? `(${active}) Clip Collector` : 'Clip Collector';
}
function onJob(j) {
  const prev = S.jobs.get(j.id);
  S.jobs.set(j.id, j);
  renderJob(j);
  if (prev && prev.status !== j.status) {
    if (j.status === 'done') {
      const refs = j.outputs.map(absToRef).filter(Boolean);
      refs.forEach(r => S.newRefs.add(r));
      if (j.kind !== 'update') toast(`${j.preset === 'trim' ? 'Trimmed' : j.kind === 'convert' ? 'Converted' : 'Downloaded'}: ${j.title}`, 'ok');
      else toast(`yt-dlp: ${j.detail}`, 'ok');
      if (refs.some(r => relDir(r) === S.cur)) loadFilesSoon();
    } else if (j.status === 'error') toast(`Failed: ${j.title} — ${j.detail}`, 'err');
  }
}
$('#jobs').addEventListener('click', async e => {
  const b = e.target.closest('button[data-j]'); if (!b) return;
  const id = +b.closest('.job').dataset.id, j = S.jobs.get(id);
  try {
    if (b.dataset.j === 'cancel') await api('/api/cancel', { id });
    if (b.dataset.j === 'retry') await api('/api/retry', { id });
    if (b.dataset.j === 'show') {
      const refs = j.outputs.map(absToRef).filter(Boolean);
      S.pendingSelect = refs;
      const dir = relDir(refs[0]);
      if (dir === S.cur) loadFiles(); else navigate(dir);
      S.pendingSelect = refs;
    }
    if (b.dataset.j === 'log') {
      const { log } = await api(`/api/job-log?id=${id}`);
      $('#logBody').textContent = log.join('\n') || '(empty)';
      $('#logDlg').showModal();
    }
  } catch (err) { fail(err); }
});
$('#logCopy').onclick = () => navigator.clipboard.writeText($('#logBody').textContent).then(() => toast('Copied log', 'ok', 1200));
$('#clearJobs').onclick = () => api('/api/clear-jobs', {}).catch(fail);

// ───────────── inbox ─────────────
function renderInbox() {
  const box = $('#inbox');
  $('#inboxCount').textContent = S.inbox.length || '';
  $('#fileAll').hidden = !S.inbox.length;
  if (!S.inbox.length) { box.innerHTML = '<div class="empty">New screen recordings and screenshots on your Desktop show up here, ready to file.</div>'; return; }
  box.innerHTML = S.inbox.map(f => `<div class="ib" data-ref="${esc(f.ref)}" draggable="true" title="${esc(f.path)}">
    <img src="${thumb(f)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
    <div class="m"><div class="nm2">${esc(f.name)}</div><div class="badges">${f.dur ? `<span class="b">${fmtDur(f.dur)}</span>` : ''}${f.w ? `<span class="b">${f.w}×${f.h}</span>` : ''}${f.vfr ? '<span class="b vfr">VFR</span>' : ''}<span class="b">${fmtSize(f.size)}</span></div></div>
    <div class="acts"><button data-i="file" title="Move into the current folder">File here</button>${f.kind === 'video' ? '<button data-i="conv" title="Move into the current folder, then pick a conversion">File + convert</button>' : ''}</div>
  </div>`).join('');
}
$('#inbox').addEventListener('click', async e => {
  const item = e.target.closest('.ib'); if (!item) return;
  const ref = item.dataset.ref, b = e.target.closest('button[data-i]');
  try {
    if (!b) return openPreview(ref);
    const moved = await moveTo([ref], S.cur);
    if (b.dataset.i === 'conv' && moved?.length) {
      await loadFiles();
      openConvert(moved);
    }
  } catch (err) { fail(err); }
});
$('#fileAll').onclick = () => moveTo(S.inbox.map(f => f.ref), S.cur).catch(fail);

// ───────────── download bar ─────────────
const URL_RE = /https?:\/\/[^\s"'<>]+/g;
async function queueUrls(urls, quality = $('#quality').value) {
  if (!urls.length) return;
  const mode = $('#mode').value;
  await api('/api/download', { urls, dest: S.cur, quality, mode });
  toast(`Queued ${urls.length} link${urls.length > 1 ? 's' : ''}${quality === 'mp3' ? ' as MP3' : ''} → ${folderLabel(S.cur)}`, 'ok');
}
// The MP3 button (or Shift+Enter in the link box): audio only, as MP3, whatever the quality menu says.
function grabMp3() {
  const raw = $('#url').value;
  const urls = raw.match(URL_RE) || (raw.trim() ? [raw.trim()] : []);
  if (!urls.length) return toast('Paste a link into the box first');
  queueUrls(urls, 'mp3').then(() => { $('#url').value = ''; }).catch(fail);
}
$('#mp3Btn').onclick = grabMp3;
$('#url').addEventListener('keydown', e => { if (e.key === 'Enter' && e.shiftKey && !e.altKey) { e.preventDefault(); grabMp3(); } });
$('#grab').addEventListener('submit', e => {
  e.preventDefault();
  const raw = $('#url').value;
  const urls = raw.match(URL_RE) || (raw.trim() ? [raw.trim()] : []);
  queueUrls(urls).then(() => { $('#url').value = ''; }).catch(fail);
});
for (const id of ['quality', 'mode']) { const el = $('#' + id); el.value = LS.get(id, el.value); el.onchange = () => LS.set(id, el.value); }

document.addEventListener('paste', e => {
  if (e.target.closest?.('input, textarea, select') || $('dialog[open]')) return;
  const files = e.clipboardData.files;
  if (files && files.length) { e.preventDefault(); return uploadFiles(e.clipboardData, S.cur); }
  const urls = (e.clipboardData.getData('text') || '').match(URL_RE);
  if (urls) { e.preventDefault(); queueUrls([...new Set(urls)]).catch(fail); }
  else toast('Clipboard has no link');
});

// ───────────── clips: download only parts of a long video ─────────────
// The dialog reads the video's length (and chapters) first, generates a list of time ranges,
// lets you edit it, then queues one yt-dlp job that fetches just those ranges.
const CL = { info: null, clips: [], seq: 0 };
const clipsForm = $('#clipsDlg form');
const r1 = x => Math.round(x * 10) / 10;
const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
// Seconds → "1:02:03", "2:03" or "2:03.5".
function fmtClock(s) {
  s = r1(s);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s - Math.floor(s / 60) * 60;
  const sec = (Number.isInteger(x) ? String(x) : x.toFixed(1)).padStart(Number.isInteger(x) ? 2 : 4, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
const folderFor = title => String(title || '').replace(/[\/\\:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'clips';
const QUALITY_LABEL = () => $('#quality').selectedOptions[0]?.textContent || '';

async function openClips() {
  const raw = $('#url').value;
  const urls = [...new Set(raw.match(URL_RE) || [])];
  if (urls.length !== 1) return toast(urls.length ? 'Clips work on one video at a time: leave a single link in the box' : 'Paste a video link into the box first');
  const seq = ++CL.seq;
  CL.info = null; CL.clips = [];
  const g = LS.get('clipGen', {});
  clipsForm.count.value = g.count || 10; clipsForm.len.value = g.len || 10;
  clipsForm.skipStart.value = g.skipStart ?? 2; clipsForm.skipEnd.value = g.skipEnd ?? 2;
  clipsForm.ownFolder.checked = g.ownFolder !== false; clipsForm.folder.disabled = !clipsForm.ownFolder.checked;
  $('#clipsTitle').textContent = '';
  $('#clipsLoading').textContent = 'Reading the video…';
  $('#clipsLoading').hidden = false; $('#clipsBody').hidden = true; $('#clipsErr').hidden = true;
  $('#clipsGo').disabled = true; $('#clipsGo').textContent = 'Download';
  $('#clipsDlg').returnValue = '';
  $('#clipsDlg').showModal();
  let info;
  try { info = await api('/api/video-info', { url: urls[0] }); }
  catch (e) { if (seq === CL.seq) { $('#clipsLoading').hidden = true; clipsErr(e.message); } return; }
  if (seq !== CL.seq || !$('#clipsDlg').open) return;
  CL.info = info;
  $('#clipsTitle').textContent = `${info.title} · ${fmtClock(info.duration)}`;
  $('#clipsTitle').title = info.url;
  const hasCh = info.chapters.length >= 2;
  const chOpt = clipsForm.spread.querySelector('[value=chapters]');
  chOpt.hidden = chOpt.disabled = !hasCh;
  chOpt.textContent = hasCh ? `one per chapter (${info.chapters.length})` : 'one per chapter';
  clipsForm.spread.value = g.spread === 'chapters' && !hasCh ? 'even' : g.spread || 'even';
  clipsForm.folder.value = folderFor(info.title);
  $('#clipsQuality').textContent = QUALITY_LABEL();
  $('#clipsLoading').hidden = true; $('#clipsBody').hidden = false;
  generateClips();
}
function clipsErr(msg) { const el = $('#clipsErr'); el.textContent = msg || ''; el.hidden = !msg; }

// Build the list from the settings at the top. Evenly: one clip in the middle of each of N equal
// slices of the video (minus the skipped start and end). Random: one random spot per slice, so
// clips never bunch up. Chapters: the middle of each chapter (N of them, spread over the list).
function generateClips() {
  const info = CL.info; if (!info) return;
  const f = clipsForm, D = info.duration, spread = f.spread.value;
  const N = clamp(Math.round(+f.count.value) || 1, 1, 100);
  const L = clamp(+f.len.value || 10, 0.5, D);
  const skipS = clamp(+f.skipStart.value || 0, 0, 45), skipE = clamp(+f.skipEnd.value || 0, 0, 45);
  LS.set('clipGen', { count: N, len: +f.len.value || 10, spread, skipStart: skipS, skipEnd: skipE, ownFolder: f.ownFolder.checked });
  $$('.skip', f).forEach(el => el.classList.toggle('off', spread === 'chapters'));
  f.skipStart.disabled = f.skipEnd.disabled = spread === 'chapters';
  $('#clipsReroll').hidden = spread !== 'random';
  let clips = [];
  if (spread === 'chapters') {
    const chs = info.chapters, n = Math.min(N, chs.length);
    for (let i = 0; i < n; i++) {
      const c = chs[n === chs.length ? i : Math.floor((i + 0.5) * chs.length / n)];
      const len = Math.min(L, c.end - c.start);
      const start = clamp((c.start + c.end) / 2 - len / 2, c.start, c.end - len);
      clips.push({ start: r1(start), end: r1(start + len), label: c.title });
    }
  } else {
    const a = D * skipS / 100, span = D * (1 - skipE / 100) - a, slice = span / N;
    for (let i = 0; i < N; i++) {
      const start = spread === 'random' ? a + i * slice + Math.random() * Math.max(slice - L, 0) : a + (i + 0.5) * slice - L / 2;
      const s = clamp(start, 0, D - L);
      clips.push({ start: r1(s), end: r1(Math.min(s + L, D)) });
    }
  }
  CL.clips = clips;
  renderClips();
}

function renderClips() {
  $('#clipsList').innerHTML = CL.clips.map((c, i) => `<div class="crow" data-i="${i}">
    <span class="ix">${i + 1}</span>
    <input class="tt" data-f="start" value="${fmtClock(c.start)}" spellcheck="false" aria-label="Clip ${i + 1} start">
    <span class="dash">–</span>
    <input class="tt" data-f="end" value="${fmtClock(c.end)}" spellcheck="false" aria-label="Clip ${i + 1} end">
    <span class="len"></span>
    <span class="lbl" title="${esc(c.label || '')}">${esc(c.label || '')}</span>
    <button type="button" class="icon sm" data-x title="Remove this clip">✕</button>
  </div>`).join('');
  updateClips();
}

// Re-check every row and redraw the timeline and the summary. Returns the clips if all are valid.
function updateClips() {
  const D = CL.info?.duration || 0;
  const rows = $$('#clipsList .crow');
  const seen = new Map();
  let ok = rows.length > 0;
  rows.forEach((row, i) => {
    const c = CL.clips[i], [si, ei] = $$('input', row);
    const a = parseT(si.value), b = parseT(ei.value);
    let es = '', ee = '';
    if (a == null || Number.isNaN(a)) es = 'Use h:mm:ss, m:ss or seconds';
    else if (a >= D) es = `Past the end of the video (${fmtClock(D)})`;
    else if (seen.has(Math.floor(a))) es = `Clip ${seen.get(Math.floor(a)) + 1} starts in the same second`;
    if (b == null || Number.isNaN(b)) ee = 'Use h:mm:ss, m:ss or seconds';
    else if (!es && b <= a) ee = 'End must be after start';
    else if (b > D + 0.05) ee = `Past the end of the video (${fmtClock(D)})`;
    si.setCustomValidity(es); ei.setCustomValidity(ee);
    si.title = es; ei.title = ee;
    if (!es) { seen.set(Math.floor(a), i); c.start = a; }
    if (!ee) c.end = Math.min(b, D);
    c.bad = !!(es || ee);
    if (c.bad) ok = false;
    $('.len', row).textContent = c.bad ? '' : `${r1(c.end - c.start)} s`;
  });
  // Timeline: chapter ticks, skipped ends shaded, one mark per clip.
  const pct = x => `${(x / D * 100).toFixed(3)}%`, f = clipsForm;
  const shade = f.spread.value === 'chapters' ? '' :
    `<span class="skipz" style="left:0;width:${clamp(+f.skipStart.value || 0, 0, 45)}%"></span><span class="skipz" style="right:0;width:${clamp(+f.skipEnd.value || 0, 0, 45)}%"></span>`;
  const ticks = (CL.info?.chapters || []).slice(1).map(c => `<span class="tick" style="left:${pct(c.start)}" title="${esc(c.title)} · ${fmtClock(c.start)}"></span>`).join('');
  const marks = CL.clips.map((c, i) => c.bad ? '' :
    `<span class="mk" data-i="${i}" style="left:${pct(c.start)};width:${pct(c.end - c.start)}" title="${i + 1}: ${fmtClock(c.start)}–${fmtClock(c.end)}"></span>`).join('');
  $('#clipsTimeline').innerHTML = shade + ticks + marks;
  const good = CL.clips.filter(c => !c.bad), total = good.reduce((s, c) => s + c.end - c.start, 0);
  const overlap = good.slice().sort((x, y) => x.start - y.start).some((c, i, a) => i && c.start < a[i - 1].end - 0.05);
  $('#clipsSum').innerHTML = CL.clips.length ? `${CL.clips.length} clip${CL.clips.length > 1 ? 's' : ''} · ${fmtClock(total)} in all${overlap ? ' · <span class="warn">some clips overlap</span>' : ''}` : '';
  const n = CL.clips.length;
  $('#clipsGo').disabled = !ok;
  $('#clipsGo').textContent = n ? `Download ${n} clip${n > 1 ? 's' : ''}` : 'Download';
  return ok ? CL.clips : null;
}

$('#clipsBtn').onclick = () => openClips().catch(fail);
$('#url').addEventListener('keydown', e => { if (e.key === 'Enter' && e.altKey) { e.preventDefault(); openClips().catch(fail); } });
$('.gen', clipsForm).addEventListener('input', debounce(generateClips, 250));
$('.gen', clipsForm).addEventListener('change', generateClips);
// Enter in a settings field applies it instead of submitting the dialog.
$('.gen', clipsForm).addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); generateClips(); } });
$('#clipsReroll').onclick = generateClips;
$('#clipsList').addEventListener('input', updateClips);
$('#clipsList').addEventListener('change', e => { // tidy the typed time once the field is left
  const inp = e.target.closest('input'); if (!inp || inp.validationMessage) return;
  const c = CL.clips[+inp.closest('.crow').dataset.i];
  inp.value = fmtClock(c[inp.dataset.f]);
});
$('#clipsList').addEventListener('click', e => {
  const x = e.target.closest('[data-x]'); if (!x) return;
  CL.clips.splice(+x.closest('.crow').dataset.i, 1);
  renderClips();
});
$('#clipsTimeline').addEventListener('click', e => {
  const mk = e.target.closest('.mk'); if (!mk) return;
  const inp = $(`#clipsList .crow[data-i="${mk.dataset.i}"] input`);
  inp.scrollIntoView({ block: 'nearest' }); inp.focus(); inp.select();
});
$('#clipsAdd').onclick = () => {
  const D = CL.info?.duration; if (!D) return;
  const L = clamp(+clipsForm.len.value || 10, 0.5, D);
  // Put the new clip in the middle of the biggest stretch no clip covers yet.
  const sorted = CL.clips.filter(c => !c.bad).sort((x, y) => x.start - y.start);
  let gap = [0, D, -1], at = 0;
  for (const c of [...sorted, { start: D, end: D }]) {
    if (c.start - at > gap[2]) gap = [at, c.start, c.start - at];
    at = Math.max(at, c.end);
  }
  const start = r1(clamp((gap[0] + gap[1]) / 2 - L / 2, 0, D - L));
  CL.clips.push({ start, end: r1(Math.min(start + L, D)) });
  renderClips();
  const inp = $('#clipsList .crow:last-child input'); inp.focus(); inp.select();
};
clipsForm.ownFolder.onchange = () => { clipsForm.folder.disabled = !clipsForm.ownFolder.checked; LS.set('clipGen', { ...LS.get('clipGen', {}), ownFolder: clipsForm.ownFolder.checked }); };
clipsForm.addEventListener('submit', e => {
  if (e.submitter?.value !== 'go' || updateClips()) return;
  e.preventDefault();
  $('#clipsList input:invalid')?.reportValidity();
});
$('#clipsDlg').addEventListener('close', async () => {
  if ($('#clipsDlg').returnValue !== 'go' || !CL.info) return;
  const clips = updateClips(); if (!clips) return;
  const own = clipsForm.ownFolder.checked && clipsForm.folder.value.trim();
  const sections = clips.map(c => ({ start: c.start, end: c.end }));
  try {
    const { jobs } = await api('/api/download', { urls: [CL.info.url], dest: S.cur, quality: $('#quality').value, sections, subfolder: own || undefined });
    const where = folderLabel(S.cur ? (own ? `${S.cur}/${own}` : S.cur) : own || '');
    toast(`Queued ${sections.length} clip${sections.length > 1 ? 's' : ''} → ${where}`, 'ok');
    if (jobs?.length) $('#url').value = '';
  } catch (err) { fail(err); }
});

// ───────────── keyboard ─────────────
function moveFocus(dx, dy, extend) {
  const cards = $$('#grid .card'); if (!cards.length) return;
  let i = cards.findIndex(c => c.dataset.ref === S.focus);
  if (i < 0) i = 0;
  else {
    const top = cards[0].offsetTop, cols = Math.max(1, cards.findIndex(c => c.offsetTop !== top) < 0 ? cards.length : cards.findIndex(c => c.offsetTop !== top));
    i = Math.max(0, Math.min(cards.length - 1, i + dx + dy * cols));
  }
  const ref = cards[i].dataset.ref;
  if (extend) S.sel.add(ref); else { S.sel = new Set([ref]); S.anchor = ref; }
  S.focus = ref;
  updateSelUI();
  cards[i].scrollIntoView({ block: 'nearest' });
  if ($('#previewDlg').open) openPreview(ref);
}
document.addEventListener('keydown', e => {
  if (e.target.closest?.('input, textarea, select') || $('dialog[open]')) {
    if (e.key === 'Escape' && e.target === $('#filter')) { $('#filter').value = ''; $('#filter').blur(); renderGrid(); }
    return;
  }
  if (!menu.hidden) { if (e.key === 'Escape') hideMenu(); return; }
  const k = e.key, mod = e.metaKey || e.ctrlKey;
  const run = fn => { e.preventDefault(); Promise.resolve(fn()).catch(fail); };
  if (mod && k === 'a') return run(() => { S.view.forEach(f => S.sel.add(f.ref)); updateSelUI(); });
  if (mod && e.shiftKey && k.toLowerCase() === 'c') return run(copyPaths);
  if (mod || e.altKey) return;
  if (/^[1-9]$/.test(k)) {
    const rel = S.config.pinned[+k - 1];
    if (rel == null) return run(() => toast(`No folder on hotkey ${k}. Use ⋯ → Assign hotkey on a folder`));
    return run(() => S.sel.size ? moveTo([...S.sel], rel) : navigate(rel));
  }
  switch (k) {
    case 'Escape': return run(() => { S.sel.clear(); updateSelUI(); });
    case ' ': return run(() => { const r = S.focus && S.sel.has(S.focus) ? S.focus : [...S.sel][0]; if (r) openPreview(r); });
    case 'Enter': return run(rename);
    case 'Backspace': case 'Delete': return run(trash);
    case 'ArrowLeft': return run(() => moveFocus(-1, 0, e.shiftKey));
    case 'ArrowRight': return run(() => moveFocus(1, 0, e.shiftKey));
    case 'ArrowUp': return run(() => moveFocus(0, -1, e.shiftKey));
    case 'ArrowDown': return run(() => moveFocus(0, 1, e.shiftKey));
    case 'c': return run(() => openConvert());
    case 'm': return run(() => moveMenu());
    case 'r': return run(reveal);
    case 't': return run(sendTD);
    case 'T': return run(() => S.sel.size === 1 ? trimOnly([...S.sel][0]) : toast('Select one clip to trim'));
    case 'n': return run(() => newFolder(S.cur));
    case '/': return run(() => $('#filter').focus());
    case '?': return run(() => openGlossary());
    case ',': return run(openSettings);
  }
});

$('#filter').addEventListener('input', debounce(renderGrid, 120));
for (const id of ['kind', 'sort']) { const el = $('#' + id); el.value = LS.get(id, el.value); el.onchange = () => { LS.set(id, el.value); renderGrid(); }; }
const zoom = $('#zoom');
zoom.value = LS.get('zoom', 200);
const applyZoom = () => { document.documentElement.style.setProperty('--card', zoom.value + 'px'); LS.set('zoom', +zoom.value); };
zoom.oninput = applyZoom; applyZoom();
$('#newFolder').onclick = () => newFolder(S.cur).catch(fail);

// ───────────── settings ─────────────
function renderCaps() {
  const c = S.caps;
  const chip = (name, ok, hint) => `<span class="cap ${ok ? 'ok' : 'no'}" title="${esc(hint)}">${name}${ok ? '' : ' ✕'}</span>`;
  $('#caps').innerHTML = [
    chip('yt-dlp', c.ytdlp, c.ytdlp ? `yt-dlp ${c.ytdlp}` : 'yt-dlp missing: brew install yt-dlp'),
    chip('gallery-dl', c.galleryDl, c.galleryDl ? `gallery-dl ${c.galleryDl}` : 'Needed for Pinterest boards & image pins: brew install gallery-dl'),
    chip('HAP', c.hap, c.hap ? 'HAP encoder available' : 'Your ffmpeg has no HAP encoder: brew install ffmpeg-full, then restart'),
  ].join('');
}
$('#caps').onclick = () => openSettings();

function openSettings() {
  const f = $('#settingsForm'), c = S.config;
  f.oscEnabled.checked = !!c.osc.enabled; f.oscHost.value = c.osc.host || ''; f.oscPort.value = c.osc.port || ''; f.oscAddress.value = c.osc.address || '';
  f.cookies.value = c.cookiesFromBrowser || '';
  $('#bookmarklet').href = S.bookmarklet;
  const cap = S.caps;
  const tool = (n, v, fix) => `<div class="tool"><span class="n">${n}</span><span class="v ${v ? '' : 'no'}">${esc(v || 'missing — ' + fix)}</span></div>`;
  $('#toolList').innerHTML = tool('yt-dlp', cap.ytdlp, 'brew install yt-dlp') + tool('gallery-dl', cap.galleryDl, 'brew install gallery-dl')
    + tool('ffmpeg', cap.ffmpeg && cap.ffmpeg.replace(/ Copyright.*/, ''), 'brew install ffmpeg') + tool('HAP', cap.hap ? 'encoder available' : '', 'brew install ffmpeg-full')
    + tool('sips', cap.sips ? 'available' : '', 'part of macOS');
  f.libraryRoot.value = tildePath(c.libraryRoot);
  renderWatchList((c.watchDirs || []).map(tildePath));
  $('#settingsErr').hidden = true;
  $('#settingsDlg').returnValue = '';
  $('#settingsDlg').showModal();
}
$('#settingsBtn').onclick = openSettings;
$('#bookmarklet').onclick = e => { e.preventDefault(); toast('Drag this button to your bookmarks bar'); };
function oscFromForm() {
  const f = $('#settingsForm');
  return { enabled: f.oscEnabled.checked, host: f.oscHost.value.trim(), port: +f.oscPort.value, address: f.oscAddress.value.trim() };
}
// Show paths under the home folder as ~/… (the server reports absolute paths).
const tildePath = p => S.config.home && p && (p === S.config.home || p.startsWith(S.config.home + '/')) ? '~' + p.slice(S.config.home.length) : (p || '');
function renderWatchList(dirs) {
  $('#watchList').innerHTML = dirs.map(d => `<div class="pathrow"><input type="text" spellcheck="false" value="${esc(d)}" placeholder="~/Desktop"><button type="button" data-pick="watch">Choose…</button><button type="button" class="rm" title="Stop watching this folder">✕</button></div>`).join('');
}
const watchInputs = () => $$('#watchList input').map(i => i.value.trim()).filter(Boolean);
$('#addWatch').onclick = () => { renderWatchList([...watchInputs(), '']); $$('#watchList input').pop().focus(); };
$('#settingsForm').addEventListener('click', async e => {
  const rm = e.target.closest('#watchList .rm');
  if (rm) { rm.closest('.pathrow').remove(); return; }
  const pick = e.target.closest('[data-pick]'); if (!pick) return;
  const input = $('input', pick.closest('.pathrow'));
  pick.disabled = true;
  try {
    const { path } = await api('/api/pick-folder', { start: input.value, prompt: pick.dataset.pick === 'lib' ? 'Choose the Clip Collector library folder' : 'Choose a folder to watch for screen recordings' });
    if (path) input.value = path;
  } catch (err) { fail(err); } finally { pick.disabled = false; }
});
async function saveSettings() {
  const f = $('#settingsForm');
  const body = { osc: oscFromForm(), cookiesFromBrowser: f.cookies.value };
  const lib = f.libraryRoot.value.trim(), watch = watchInputs();
  if (lib && lib !== tildePath(S.config.libraryRoot)) body.libraryRoot = lib;
  if (watch.join('\n') !== (S.config.watchDirs || []).map(tildePath).join('\n')) body.watchDirs = watch;
  S.config = { ...S.config, ...(await api('/api/config', body)) };
}
// Save before closing, so a bad path keeps the dialog open with the error shown.
$('#settingsForm').addEventListener('submit', async e => {
  if (e.submitter?.value !== 'save') return;
  e.preventDefault();
  try { await saveSettings(); $('#settingsDlg').close('save'); toast('Settings saved', 'ok'); }
  catch (err) { const box = $('#settingsErr'); box.textContent = err.message; box.hidden = false; }
});
$('#oscTest').onclick = async () => {
  try { await saveSettings(); const { ok } = await api('/api/osc-test', {}); toast(ok ? `Test message sent to ${S.config.osc.host}:${S.config.osc.port}` : 'OSC is disabled', ok ? 'ok' : 'err'); }
  catch (e) { fail(e); }
};
$('#recheck').onclick = async () => {
  try { const r = await api('/api/recheck', {}); S.presets = r.presets; S.caps = r.caps; renderCaps(); openSettings(); toast('Tools re-checked', 'ok'); }
  catch (e) { fail(e); }
};
$('#updYt').onclick = () => api('/api/update-ytdlp', {}).then(() => toast('Updating yt-dlp — see Jobs')).catch(fail);

// ───────────── glossary ─────────────
const glossLink = html => html.replace(/\[\[([\w-]+)\|([^\]]+)\]\]/g, '<a data-term="$1">$2</a>');
const glossText = html => html.replace(/\[\[[\w-]+\|([^\]]+)\]\]/g, '$1').replace(/<[^>]+>/g, '');
let glossBuilt = false;
function buildGlossary() {
  if (glossBuilt) return;
  glossBuilt = true;
  $('#glossNav').innerHTML = GLOSSARY.map(s => `<a href="#gs-${s.id}" data-sec="${s.id}">${esc(s.title)}</a>`).join('');
  $('#glossList').innerHTML = GLOSSARY.map(s => `<section id="gs-${s.id}" data-sec="${s.id}"><h3>${esc(s.title)}</h3><dl>`
    + s.items.map(it => `<div class="gt" id="g-${it.id}" data-search="${esc((it.t + ' ' + (it.aka || '') + ' ' + glossText(it.d)).toLowerCase())}"><dt>${esc(it.t)}</dt><dd>${glossLink(it.d)}</dd></div>`).join('')
    + '</dl></section>').join('') + '<div class="none" hidden>No matching terms.</div>';
}
function filterGlossary(q) {
  q = q.trim().toLowerCase();
  let any = false;
  for (const sec of $$('#glossList section')) {
    let n = 0;
    for (const t of $$('.gt', sec)) { const hit = !q || t.dataset.search.includes(q); t.hidden = !hit; n += hit; }
    sec.hidden = !n; any ||= !!n;
    $(`#glossNav a[data-sec="${sec.dataset.sec}"]`).classList.toggle('empty', !n);
  }
  $('#glossList .none').hidden = any;
}
// Open the glossary, optionally scrolled to a term ("hap") or a section ("presets").
function openGlossary(id) {
  buildGlossary();
  const dlg = $('#glossDlg');
  if (!dlg.open) { $('#glossSearch').value = ''; filterGlossary(''); dlg.showModal(); }
  if (!id) { $('#glossList').scrollTop = 0; return $('#glossSearch').focus(); }
  const el = $(`#g-${id}`) || $(`#gs-${id}`);
  if (!el) return;
  if (el.hidden || el.closest('section').hidden) { $('#glossSearch').value = ''; filterGlossary(''); }
  glossScrollTo(el);
  if (el.classList.contains('gt')) { el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200); }
}
// Sections scroll to their heading; terms land just below the sticky section heading.
function glossScrollTo(el) { $('#glossList').scrollTop = el.offsetTop - (el.tagName === 'SECTION' ? 0 : 40); }
$('#glossBtn').onclick = () => openGlossary();
$('#glossSearch').addEventListener('input', e => filterGlossary(e.target.value));
$('#glossNav').addEventListener('click', e => {
  const a = e.target.closest('a[data-sec]'); if (!a) return;
  e.preventDefault(); glossScrollTo($(`#gs-${a.dataset.sec}`));
});
$('#glossList').addEventListener('click', e => { const a = e.target.closest('a[data-term]'); if (a) openGlossary(a.dataset.term); });
// Any element with data-gloss="<id>" anywhere in the app opens the glossary there.
document.addEventListener('click', e => { const g = e.target.closest('[data-gloss]'); if (g) { e.preventDefault(); openGlossary(g.dataset.gloss); } });

// ───────────── live updates ─────────────
let es, wasDown = false;
function connect() {
  es = new EventSource('/api/events');
  es.onopen = () => { $('.brand .dot').classList.remove('off'); if (wasDown) { wasDown = false; boot(); } };
  es.onerror = () => { $('.brand .dot').classList.add('off'); wasDown = true; };
  es.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'job') onJob(m.job);
    else if (m.type === 'jobgone') { S.jobs.delete(m.id); $(`#jobs .job[data-id="${m.id}"]`)?.remove(); if (!S.jobs.size) renderJobs(); updateJobCount(); }
    else if (m.type === 'inbox') { S.inbox = m.items; renderInbox(); }
    else if (m.type === 'library') boot();
    else if (m.type === 'fs') {
      refreshTreeSoon();
      if (m.dirs.some(d => d === S.cur)) loadFilesSoon();
    }
  };
}

async function boot() {
  try {
    const st = await api('/api/state');
    Object.assign(S, { tree: st.tree, inbox: st.inbox, presets: st.presets, caps: st.caps, config: st.config, bookmarklet: st.bookmarklet });
    S.jobs = new Map(st.jobs.map(j => [j.id, j]));
    if (!findNode(S.cur)) S.cur = '';
    renderCaps(); renderJobs(); renderInbox();
    navigate(S.cur);
  } catch (e) {
    $('#grid').innerHTML = `<div class="empty">Can't reach the server: ${esc(e.message)}. Is <code>node server.js</code> running?</div>`;
  }
}
boot().then(connect);
