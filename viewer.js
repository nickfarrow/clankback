'use strict';
const D = window.DATA, files = D.files, comments = D.comments || {}, viewed = new Set(D.viewed || []);
let view = (D.prefs && D.prefs.view) || 'unified', finished = false, focusRow = null, drag = null, activeFile = 0;
const $ = (s, r) => (r || document).querySelector(s), $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const esc = s => s.replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
// A small markdown subset, GitHub-style: code, bold, italics, links, bullets, headings.
// A bare link ends before trailing punctuation, so a sentence's full stop is not part of it.
// Code spans and links are split out in one pass and never scanned by the other rules: a rule that rescans an href can close it early.
const inline = s => s
  .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  .replace(/(^|[\s(])[_*]([^_*\n]+)[_*](?=[\s.,;:!?)]|$)/g, '$1<i>$2</i>')
  .replace(/(^|\n)[-*] /g, '$1• ')
  .replace(/<[^>]*>|(?<![\w\/])([a-z0-9]{5})(?![\w\/])/g, (m, id) => id && comments[id] ? '<a class="ref" data-id="' + id + '" title="' + esc(where(comments[id]) + ': ' + comments[id].text.slice(0, 80).replace(/\s+/g, ' ')) + '">' + id + '</a>' : m);  // a thread id becomes a link to that thread
const link = (href, text) => '<a href="' + href + '" target="_blank" rel="noopener">' + text + '</a>';
const fmt = s => esc(s).split(/(```[^\n]*\n[\s\S]*?```\n?|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)`]+\)|(?<=^|[\s(])https?:\/\/[^\s<)`]*[^\s<)`.,;:!?])/g).map((p, i) => i % 2
  ? p.startsWith('```') ? '<pre>' + p.replace(/^```[^\n]*\n/, '').replace(/```\n?$/, '').replace(/\n$/, '') + '</pre>'
    : p[0] === '`' ? '<code>' + p.slice(1, -1) + '</code>'
    : p[0] === '[' ? link(p.slice(p.indexOf('](') + 2, -1), p.slice(1, p.indexOf('](')).replace(/`([^`\n]+)`/g, '<code>$1</code>'))
    : link(p, p)
  : inline(p)).join('')
  // A heading takes its whole line, links and code included, so it is marked once the line is built; never inside a code block.
  .split(/(<pre>[\s\S]*?<\/pre>)/).map((p, i) => i % 2 ? p : p.replace(/(^|\n)#{1,4} ([^\n]+)/g, '$1<span class="h">$2</span>')).join('');
const el = (tag, attrs, html) => { const e = document.createElement(tag); if (attrs) for (const k in attrs) { if (k === 'class') e.className = attrs[k]; else if (k.startsWith('on')) e.addEventListener(k.slice(2), attrs[k]); else e.setAttribute(k, attrs[k]); } if (html != null) e.innerHTML = html; return e; };
const uid = () => { let id; do { id = Math.random().toString(36).slice(2, 7); } while (comments[id]); return id; };

async function post(path, body) {
  const r = await fetch(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body || {})});
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error(j.error || 'error ' + r.status), {status: r.status}); }
  return await r.json();
}
// Writes that fail because the daemon is gone wait in localStorage (the port is per review, so the origin is too) and replay when it is back.
// A write the daemon refuses (4xx) is not kept: it would fail the same way every time. A server error is retried once, at the next poll.
const QKEY = 'clankback:queue', queue = (() => { try { return JSON.parse(localStorage.getItem(QKEY)) || []; } catch (e) { return []; } })();
const saveQueue = () => { try { localStorage.setItem(QKEY, JSON.stringify(queue)); } catch (e) {} };
async function api(path, body) {
  try {
    return await post(path, body);
  } catch (e) {
    if (finished) return;
    if (e.status && e.status < 500) { toast('clankback refused that change: ' + e.message); return; }  // a 5xx may pass on retry, so it is queued like an outage
    if (path !== '/beat' && path !== '/bye') { queue.push({path, body}); saveQueue(); }
    if (e.status) { toast('clankback hit an error saving that. It will try again: ' + e.message); return; }
    banner('clankback is not running. Your comments are kept in this tab and saved once you re-run /clankback.');
  }
}
async function flushQueue() {  // in order; stop while the daemon is unreachable and try again next poll; drop a write it refuses
  const n = queue.length; let refused = 0;
  while (queue.length) {
    try { await post(queue[0].path, queue[0].body); } catch (e) { if (!e.status) throw e; refused++; }
    queue.shift(); saveQueue();
  }
  if (n) { banner(''); toast('clankback is back. ' + (n - refused) + ' queued change' + (n - refused === 1 ? '' : 's') + ' saved' + (refused ? ', ' + refused + ' refused' : '') + '.'); }
}
let diffRev = D.diff_rev;
function banner(msg) { const b = $('#banner'); b.textContent = msg; b.hidden = !msg; }
async function reloadDiff(quiet) {  // the working tree changed (or a thread arrived on a file with no section): re-render in place, keep scroll and drafts
  let r; try { r = await (await fetch('/data')).json(); } catch (e) { return; }
  if (!r || !r.files) return;
  diffRev = r.diff_rev;
  const main = $('#main'), top = main.scrollTop;
  const keep = composer && {...composerAt, text: composer.querySelector('textarea').value}; composer = composerAt = null;
  const wasRendered = new Set(rendered);
  keepInput(() => {
    files.splice(0, files.length, ...r.files); addOrphans(); rendered.clear();
    buildSidebar(); buildFiles();
    wasRendered.forEach(i => { if (i < files.length) renderFile(i); });
    if (keep) reopenComposer(keep);  // inside, so a thread box you were typing in gets its focus back from the composer
  });
  main.scrollTop = top; refreshCount();
  if (!quiet) toast('The files changed on disk. Diff reloaded.');
}

// ---------------------------------------------------------------- syntax highlighting
const KW = {
  js: 'async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if implements import in instanceof interface let new null of package private protected public return static super switch this throw true try type typeof undefined var void while with yield as declare namespace readonly abstract satisfies keyof infer never unknown any string number boolean',
  py: 'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield self cls print match case',
  rs: 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while u8 u16 u32 u64 u128 i8 i16 i32 i64 i128 usize isize f32 f64 bool str String Vec Option Some None Result Ok Err Box',
  go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false string int int64 uint byte error bool float64 make new len cap append',
  c: 'auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class namespace template typename public private protected virtual override new delete this nullptr true false bool using constexpr',
  java: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null var val fun when object data override sealed open let guard func struct protocol extension',
  sh: 'if then else elif fi for while until do done case esac in function return exit export local readonly set unset shift source echo true false',
  rb: 'alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require attr_accessor puts',
  sql: 'select from where and or not in is null as join left right inner outer on group by order having limit offset insert into values update set delete create table index view drop alter add primary key foreign references unique default int integer text varchar boolean date timestamp begin commit rollback with union all distinct exists between like case when then else end',
  css: 'important inherit initial unset none auto flex grid block inline absolute relative fixed sticky',
};
const LANGS = {
  js: {kw: KW.js, lc: '//', bc: true}, jsx: 'js', ts: 'js', tsx: 'js', mjs: 'js', cjs: 'js', json: {kw: 'true false null', lc: null},
  py: {kw: KW.py, lc: '#'}, pyi: 'py', rs: {kw: KW.rs, lc: '//', bc: true}, go: {kw: KW.go, lc: '//', bc: true},
  c: {kw: KW.c, lc: '//', bc: true}, h: 'c', cpp: 'c', cc: 'c', hpp: 'c', cs: 'c', m: 'c',
  java: {kw: KW.java, lc: '//', bc: true}, kt: 'java', kts: 'java', swift: 'java', dart: 'java', scala: 'java',
  sh: {kw: KW.sh, lc: '#'}, bash: 'sh', zsh: 'sh', fish: 'sh', rb: {kw: KW.rb, lc: '#'}, sql: {kw: KW.sql, lc: '--', bc: true},
  css: {kw: KW.css, lc: null, bc: true}, scss: 'css', less: 'css', yaml: {kw: 'true false null yes no', lc: '#'}, yml: 'yaml',
  toml: 'yaml', ini: 'yaml', conf: 'yaml', html: {kw: '', lc: null, tag: true}, xml: 'html', svg: 'html', vue: 'html', svelte: 'html',
  nix: {kw: 'let in with rec inherit if then else true false null', lc: '#', bc: true}, lua: {kw: 'and break do else elseif end false for function if in local nil not or repeat return then true until while', lc: '--'},
};
const langCache = {};
function langFor(path) {
  const ext = (path.match(/\.([A-Za-z0-9]+)$/) || [, ''])[1].toLowerCase();
  const base = path.split('/').pop().toLowerCase();
  let key = ext || (/^(makefile|dockerfile)$/.test(base) ? 'sh' : '');
  let l = LANGS[key]; while (typeof l === 'string') l = LANGS[l];
  if (!l) return null;
  if (!langCache[key]) {
    const parts = [];
    if (l.lc) parts.push('(' + l.lc.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&') + '.*)'); else parts.push('(\\0)');
    parts.push(l.bc ? '(\\/\\*.*?(?:\\*\\/|$))' : '(\\0)');
    parts.push('("(?:[^"\\\\]|\\\\.)*"?|\'(?:[^\'\\\\]|\\\\.)*\'?|`(?:[^`\\\\]|\\\\.)*`?)');
    parts.push('(\\b\\d[\\w.]*|#[0-9a-fA-F]{3,8}\\b)');
    parts.push(l.tag ? '(<\\/?[\\w:-]+|\\/?>)' : '(\\0)');
    parts.push('([A-Za-z_$][\\w$]*)');
    langCache[key] = {re: new RegExp(parts.join('|'), 'g'), kw: new Set(l.kw.split(' ').filter(Boolean))};
  }
  return langCache[key];
}
function tokenize(s, lang) {  // -> [{t, c}] segments
  if (!lang) return [{t: s, c: ''}];
  const out = []; let last = 0, m; lang.re.lastIndex = 0;
  while ((m = lang.re.exec(s))) {
    if (m.index > last) out.push({t: s.slice(last, m.index), c: ''});
    let c = '';
    if (m[1] != null || m[2] != null) c = 'hl-c';
    else if (m[3] != null) c = 'hl-s';
    else if (m[4] != null) c = 'hl-n';
    else if (m[5] != null) c = 'hl-k';
    else if (m[6] != null) { const w = m[6]; c = lang.kw.has(w) ? 'hl-k' : (s[lang.re.lastIndex] === '(' ? 'hl-f' : (/^[A-Z]/.test(w) && /[a-z]/.test(w) ? 'hl-t' : '')); }
    out.push({t: m[0], c}); last = lang.re.lastIndex;
    if (m[0] === '') lang.re.lastIndex++;
  }
  if (last < s.length) out.push({t: s.slice(last), c: ''});
  return out;
}
function renderCode(s, lang, marks) {  // marks: sorted [start,end) char ranges to <mark>
  const segs = tokenize(s, lang); let html = '', pos = 0, mi = 0;
  const wrap = (t, c, marked) => { let h = esc(t); if (c) h = '<span class="' + c + '">' + h + '</span>'; return marked ? '<mark>' + h + '</mark>' : h; };
  for (const seg of segs) {
    let start = pos, end = pos + seg.t.length;
    while (start < end) {
      while (mi < (marks || []).length && marks[mi][1] <= start) mi++;
      const mk = marks && marks[mi];
      if (mk && mk[0] <= start) { const e = Math.min(end, mk[1]); html += wrap(s.slice(start, e), seg.c, true); start = e; }
      else { const e = mk ? Math.min(end, mk[0]) : end; html += wrap(s.slice(start, e), seg.c, false); start = e; }
    }
    pos = end;
  }
  return html || '';
}

// ---------------------------------------------------------------- word-level diff
function wordDiff(a, b) {
  const ta = a.match(/\w+|\s+|[^\w\s]/g) || [], tb = b.match(/\w+|\s+|[^\w\s]/g) || [];
  if (ta.length * tb.length > 250000) return null;
  const n = ta.length, m = tb.length, L = Array.from({length: n + 1}, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = ta[i] === tb[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ma = [], mb = []; let i = 0, j = 0, pa = 0, pb = 0, same = 0;
  const push = (arr, s, e) => { if (arr.length && arr[arr.length - 1][1] === s) arr[arr.length - 1][1] = e; else arr.push([s, e]); };
  while (i < n && j < m) {
    if (ta[i] === tb[j]) { same += ta[i].length; pa += ta[i].length; pb += tb[j].length; i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) { push(ma, pa, pa + ta[i].length); pa += ta[i].length; i++; }
    else { push(mb, pb, pb + tb[j].length); pb += tb[j].length; j++; }
  }
  while (i < n) { push(ma, pa, pa + ta[i].length); pa += ta[i].length; i++; }
  while (j < m) { push(mb, pb, pb + tb[j].length); pb += tb[j].length; j++; }
  if (same < 0.4 * Math.max(a.length, b.length)) return null;
  return [ma, mb];
}
function computeMarks(h) {  // marks per line index in hunk
  if (h._marks) return h._marks;
  const marks = h._marks = {}; const ls = h.lines; let i = 0;
  while (i < ls.length) {
    if (ls[i][0] !== '-') { i++; continue; }
    let d = i; while (d < ls.length && ls[d][0] === '-') d++;
    let a = d; while (a < ls.length && ls[a][0] === '+') a++;
    const nd = d - i, na = a - d;
    for (let k = 0; k < Math.min(nd, na); k++) {
      const r = wordDiff(ls[i + k][1], ls[d + k][1]);
      if (r) { marks[i + k] = r[0]; marks[d + k] = r[1]; }
    }
    i = a;
  }
  return marks;
}

// ---------------------------------------------------------------- sidebar
const badge = f => f.binary ? 'B' : {added: 'A', deleted: 'D', renamed: 'R', copied: 'C', mode: 'M'}[f.status] || '';
const badgeEl = f => badge(f) ? [el('span', {class: 'badge ' + badge(f)}, badge(f))] : [];
const counts = f => (f.adds ? '<span class="a">+' + f.adds + '</span> ' : '') + (f.dels ? '<span class="d">-' + f.dels + '</span>' : '');
function addOrphans() {  // a commented file that is no longer in the diff still gets a section, so its threads stay reachable
  Object.values(comments).forEach(c => { if (fileIndex(c.file) < 0) files.push({path: c.file, status: 'gone', orphan: true, hunks: [], adds: 0, dels: 0}); });
}
function buildSidebar() {
  const ul = $('#filelist'); ul.innerHTML = '';
  files.forEach((f, i) => {
    const li = el('li', {'data-f': i, class: viewed.has(f.path) ? 'viewed' : '', title: f.path});
    li.append(el('input', {type: 'checkbox', title: 'Viewed'}), ...badgeEl(f),
      el('span', {class: 'name'}, esc(f.path)), el('span', {class: 'cnt'}, counts(f)));
    li.querySelector('input').checked = viewed.has(f.path);
    li.querySelector('input').onclick = e => { e.stopPropagation(); setViewed(i, e.target.checked); };
    li.onclick = () => jumpToFile(i);
    ul.append(li);
  });
  let ta = 0, td = 0, n = 0; files.forEach(f => { ta += f.adds; td += f.dels; n += f.orphan ? 0 : 1; });
  $('#stats').innerHTML = n + ' file' + (n === 1 ? '' : 's') + ' <span class="a">+' + ta + '</span> <span class="d">-' + td + '</span>';
  $('#target').innerHTML = '<span>' + esc(D.target) + '</span>'; $('#target').title = D.target;
  $('#filter').oninput = e => { const q = e.target.value.toLowerCase(); $$('#filelist li').forEach(li => li.hidden = q && !files[+li.dataset.f].path.toLowerCase().includes(q)); };
}
function setViewed(i, on) {
  const f = files[i]; on ? viewed.add(f.path) : viewed.delete(f.path);
  const li = $('#filelist li[data-f="' + i + '"]'); li.classList.toggle('viewed', on); li.querySelector('input').checked = on;
  const sec = $('#file-' + i); if (sec) { sec.querySelector('.fhead input').checked = on; sec.classList.toggle('collapsed', on); }
  api('/viewed', {path: f.path, viewed: on});
}
function setActive(i) { activeFile = i; $$('#filelist li').forEach(li => li.classList.toggle('active', +li.dataset.f === i)); }

// ---------------------------------------------------------------- files & diff tables
const rendered = new Set();
function buildFiles() {
  const main = $('#main'); main.innerHTML = '';
  files.forEach((f, i) => {
    const sec = el('section', {class: 'file' + (viewed.has(f.path) ? ' collapsed' : ''), id: 'file-' + i});
    const head = el('div', {class: 'fhead'});
    const nm = f.status === 'renamed' || f.status === 'copied' ? '<span class="old">' + esc(f.old_path) + ' → </span>' + esc(f.path) : esc(f.path);
    head.append(el('button', {class: 'tog', title: 'Collapse'}, '▾'), ...badgeEl(f), el('span', {class: 'path'}, nm),
      el('span', {class: 'cnt'}, counts(f)));
    const lab = el('label'); const cb = el('input', {type: 'checkbox'}); cb.checked = viewed.has(f.path); cb.onchange = () => setViewed(i, cb.checked); lab.append(cb, 'Viewed'); head.append(lab);
    head.querySelector('.tog').onclick = () => sec.classList.toggle('collapsed');
    const nlines = f.hunks.reduce((a, h) => a + h.lines.length + 2, 0);
    const body = el('div', {class: 'fbody'}); body.append(el('div', {class: 'placeholder', style: 'min-height:' + Math.min(nlines * 20, 20000) + 'px'}, '…'));
    sec.append(head, body); main.append(sec);
  });
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) renderFile(+e.target.id.slice(5)); }), {root: main, rootMargin: '1000px 0px'});
  $$('#main .file').forEach(s => io.observe(s));
  main.onscroll = throttle(() => { const top = main.getBoundingClientRect().top; for (const s of $$('#main .file')) { const r = s.getBoundingClientRect(); if (r.bottom > top + 40) { setActive(+s.id.slice(5)); break; } } }, 150);
}
function throttle(fn, ms) { let t = 0; return () => { const n = Date.now(); if (n - t > ms) { t = n; fn(); } }; }
function renderFile(i, force) {
  if (rendered.has(i) && !force) return;
  rendered.add(i);
  const f = files[i], body = $('#file-' + i + ' .fbody'); body.innerHTML = '';
  if (f.binary) { body.append(el('div', {class: 'note'}, 'Binary file' + (f.status === 'added' ? ' added' : f.status === 'deleted' ? ' deleted' : ' changed') + '.')); return; }
  if (f.status === 'mode') { body.append(el('div', {class: 'note'}, 'Mode changed ' + f.old_mode + ' → ' + f.new_mode + '.')); return; }
  if (f.orphan) {  // one row to hang the threads on
    const tbl = el('table', {class: 'diff'}), tb = el('tbody'); body.append(tbl);
    tbl.innerHTML = view === 'split' ? '<colgroup><col class="cn"><col><col class="cn"><col></colgroup>' : '<colgroup><col class="cn"><col class="cn"><col></colgroup>'; tbl.append(tb);
    tb.append(el('tr', {class: 'hunk'}, '<td colspan="' + (view === 'split' ? 4 : 3) + '">' + (Object.values(comments).every(c => c.file !== f.path || c.gh) ? 'Not in this diff. These threads are on the pull request.' : 'No longer in the diff. These threads refer to an earlier version of the file.') + '</td>'));
    Object.values(comments).forEach(c => { if (c.file === f.path) mountThread(c); });
    return;
  }
  if (!f.hunks.length) { body.append(el('div', {class: 'note'}, (f.status === 'renamed' ? 'Renamed without changes' + (f.similarity ? ' (similarity ' + f.similarity + ')' : '') : f.status === 'added' ? 'Empty file added' : 'No content changes') + (f.old_mode && f.new_mode && f.old_mode !== f.new_mode ? '; mode ' + f.old_mode + ' → ' + f.new_mode : '') + '.')); return; }
  const tbl = el('table', {class: 'diff'}), tb = el('tbody'); body.append(tbl);
  const lang = langFor(f.path), cols = view === 'split' ? 4 : 3;
  tbl.innerHTML = view === 'split' ? '<colgroup><col class="cn"><col><col class="cn"><col></colgroup>' : '<colgroup><col class="cn"><col class="cn"><col></colgroup>';
  tbl.append(tb);
  if (f.old_mode && f.new_mode && f.old_mode !== f.new_mode) tb.append(el('tr', {class: 'hunk'}, '<td colspan="' + cols + '">mode ' + f.old_mode + ' → ' + f.new_mode + '</td>'));
  f.hunks.forEach((h, hi) => {
    const prev = f.hunks[hi - 1];
    const gapFrom = prev ? prev.new_start + prev.new_count : 1, gapTo = h.new_start - 1;
    if (gapTo >= gapFrom && D.expandable && f.status !== 'deleted') tb.append(gapRow(i, gapFrom, gapTo, h.new_start - h.old_start, cols, hi === 0 ? 'up' : 'both'));
    const hr = el('tr', {class: 'hunk', 'data-f': i, 'data-h': hi}, '<td colspan="' + cols + '">@@ -' + h.old_start + ',' + h.old_count + ' +' + h.new_start + ',' + h.new_count + ' @@<span class="section">' + esc(h.section || '') + '</span></td>');
    tb.append(hr);
    (view === 'split' ? splitRows : unifiedRows)(f, i, h, hi, lang).forEach(r => tb.append(r));
    if (hi === f.hunks.length - 1 && D.expandable && f.status !== 'deleted') {
      const last = h.new_start + h.new_count;
      tb.append(gapRow(i, last, -1, (h.new_start + h.new_count) - (h.old_start + h.old_count), cols, 'down'));
    }
  });
  Object.values(comments).forEach(c => { if (c.file === f.path) mountThread(c); });
}
function lineRow(f, fi, h, hi, li, lang, marks) {
  const l = h.lines[li], t = l[0], cls = t === '+' ? 'add' : t === '-' ? 'del' : 'ctx';
  const tr = el('tr', {class: 'line ' + cls, 'data-f': fi, 'data-h': hi, 'data-i': li});
  const code = '<td class="code" data-p="' + (t === ' ' ? '' : t) + '">' + renderCode(l[1], lang, marks[li]) + (l[4] ? '<span class="nonl" title="No newline at end of file">⏎✗</span>' : '') + '</td>';
  tr.innerHTML = '<td class="num">' + (l[2] ?? '') + '</td><td class="num g" data-side="' + (t === '-' ? 'old' : 'new') + '">' + (l[3] ?? '') + '<span class="gb" title="Add a comment (drag for a range)">+</span></td>' + code;
  return tr;
}
function unifiedRows(f, fi, h, hi, lang) { const marks = computeMarks(h); return h.lines.map((_, li) => lineRow(f, fi, h, hi, li, lang, marks)); }
function splitRows(f, fi, h, hi, lang) {
  const marks = computeMarks(h), rows = [], ls = h.lines;
  const cell = (li, side) => {
    if (li == null) return '<td class="num"></td><td class="code empty"></td>';
    const l = ls[li], t = l[0], k = t === '+' ? ' add' : t === '-' ? ' del' : '';
    return '<td class="num g' + k + '" data-side="' + side + '" data-i="' + li + '">' + ((side === 'old' ? l[2] : l[3]) ?? '') + '<span class="gb">+</span></td><td class="code' + k + '" data-i="' + li + '" data-p="' + (t === ' ' ? '' : t) + '">' + renderCode(l[1], lang, marks[li]) + (l[4] ? '<span class="nonl">⏎✗</span>' : '') + '</td>';
  };
  const mk = (a, b) => { const tr = el('tr', {class: 'line split', 'data-f': fi, 'data-h': hi, 'data-i': b ?? a}); tr.dataset.a = a ?? ''; tr.dataset.b = b ?? ''; tr.innerHTML = cell(a, 'old') + cell(b, 'new'); return tr; };
  let i = 0;
  while (i < ls.length) {
    if (ls[i][0] === ' ') { rows.push(mk(i, i)); i++; continue; }
    let d = i; while (d < ls.length && ls[d][0] === '-') d++;
    let a = d; while (a < ls.length && ls[a][0] === '+') a++;
    for (let k = 0; k < Math.max(d - i, a - d); k++) rows.push(mk(k < d - i ? i + k : null, k < a - d ? d + k : null));
    i = a;
  }
  return rows;
}
function gapRow(fi, from, to, delta, cols, kind) {
  const tr = el('tr', {class: 'hunk gap', 'data-from': from, 'data-to': to, 'data-delta': delta});
  const btn = (k, label) => '<button class="xp" data-k="' + k + '">' + label + '</button>';
  const n = to < 0 ? '' : ' (' + (to - from + 1) + ' lines)';
  tr.innerHTML = '<td colspan="' + cols + '">' + (kind !== 'down' ? btn('up', '⇡ 20') : '') + (kind !== 'up' ? btn('down', '⇣ 20') : '') + btn('all', 'expand all' + n) + '</td>';
  tr.onclick = e => { const k = e.target.dataset.k; if (k) expandGap(fi, tr, k); };
  return tr;
}
async function expandGap(fi, tr, k) {
  let from = +tr.dataset.from, to = +tr.dataset.to; const delta = +tr.dataset.delta;
  let qf = from, qt = to;
  if (k === 'up') qf = to < 0 ? from : Math.max(from, to - 19);
  else if (k === 'down') qt = to < 0 ? from + 19 : Math.min(to, from + 19);
  const r = await fetch('/lines?f=' + fi + '&from=' + qf + '&to=' + qt).then(x => x.json()).catch(() => null);
  if (!r || r.error) { banner(r && r.error ? 'Cannot show more lines: ' + r.error : 'Cannot reach clankback.'); return; }
  const lang = langFor(files[fi].path), cols = view === 'split' ? 4 : 3;
  const frag = document.createDocumentFragment();
  r.lines.forEach((s, j) => {
    const n = r.from + j, o = n - delta, c = renderCode(s, lang, null);
    const tr2 = el('tr', {class: 'ctx x'});
    tr2.innerHTML = view === 'split' ? '<td class="num">' + o + '</td><td class="code">' + c + '</td><td class="num">' + n + '</td><td class="code">' + c + '</td>' : '<td class="num">' + o + '</td><td class="num">' + n + '</td><td class="code">' + c + '</td>';
    frag.append(tr2);
  });
  const got = r.lines.length, eof = r.from + got - 1 >= r.total;
  if (k === 'up') { tr.after(frag); to = qf - 1; }
  else { tr.before(frag); from = r.from + got; }
  if (to < 0 && eof) to = from - 1;
  if (got === 0 || (to >= 0 && from > to)) { tr.remove(); return; }
  tr.dataset.from = from; tr.dataset.to = to;
  const btn = tr.querySelector('[data-k="all"]'); if (btn && to >= 0) btn.textContent = 'expand all (' + (to - from + 1) + ' lines)';
}

// ---------------------------------------------------------------- comments
function rowFor(fi, hi, li) {
  return $$('#file-' + fi + ' tr.line[data-h="' + hi + '"]').find(tr => view === 'split' ? (tr.dataset.a == li || tr.dataset.b == li) : +tr.dataset.i === li) || null;
}
function hunkIndex(fi, hash) { return files[fi].hunks.findIndex(h => h.hash === hash); }
function fileIndex(path) { return files.findIndex(f => f.path === path); }
function commentRowAfter(tr) {  // the .crow immediately following tr (create if missing)
  let n = tr.nextElementSibling;
  if (n && n.classList.contains('crow')) return n;
  const cols = view === 'split' ? 4 : 3;
  const cr = el('tr', {class: 'crow'}, '<td colspan="' + cols + '"></td>');
  tr.after(cr); return cr;
}
function where(c) {
  const a = c.line, b = c.end_line;
  return c.side + ' L' + (b != null && b !== a ? Math.min(a, b) + '–' + Math.max(a, b) : a);
}
function anchorRow(fi, line) {  // best row for a line whose hunk is gone: same new line, else the hunk after it, else last
  let row = null;
  if (line != null) files[fi].hunks.some((h, hi) => h.lines.some((l, li) => { if (l[3] === line || (l[3] == null && l[2] === line)) { row = rowFor(fi, hi, li); return true; } }));
  if (row) return row;
  const hs = $$('#file-' + fi + ' tr.hunk:not(.gap)');
  return hs.find(h => (files[fi].hunks[+h.dataset.h] || {}).new_start > (line || 0)) || hs[hs.length - 1] || null;
}
function mountThread(c) {
  const fi = fileIndex(c.file); if (fi < 0) return;
  const hi = hunkIndex(fi, c.hunk);
  const tr = hi >= 0 ? rowFor(fi, hi, Math.max(c.offset, c.end_offset ?? c.offset)) : anchorRow(fi, Math.max(c.line, c.end_line ?? c.line));  // under a range's last line; one imported from GitHub runs upward from it
  if (!tr) return;
  const cr = commentRowAfter(tr), old = $('.thread[data-id="' + c.id + '"]'), t = threadEl(c);
  const was = old && old.querySelector('.tfoot textarea'), ta = t.querySelector('.tfoot textarea');
  if (was && was.value) typed[c.id] = was.value;  // a fold has no reply box, so keep what was typed until it opens again
  if (ta && typed[c.id]) { ta.value = typed[c.id]; delete typed[c.id]; }
  if (old && old.parentElement === cr.firstElementChild) old.replaceWith(t);
  else { if (old) unmountThread(c.id); cr.firstElementChild.append(t); }  // the thread may have followed its line to another row
}
function unmountThread(id) { const t = $('.thread[data-id="' + id + '"]'); if (!t) return; const cr = t.closest('tr.crow'); t.remove(); if (!cr.firstElementChild.children.length) cr.remove(); }
const folded = new Set();  // thread ids shown as a one-line tab (page-local, not saved)
const typed = {};  // reply text by thread id, carried across a redraw or a fold
const postState = {};  // thread id → {busy} while a post is in flight, or {error} after GitHub refused it; kept here so a redraw shows it
const draftSave = {};  // pending draft-box saves by thread id; post, ask and discard cancel them so a late save can't bring a draft back
// The daemon stores GitHub authors as '@login', so a login can't pass for 'you' or 'claude'; older state has bare logins.
const ghAuthor = x => x.gh_id && x.by && x.by !== 'you' && x.by !== 'claude' ? '@' + x.by.replace(/^@/, '') : null;
const PALETTE = ['#e3b341', '#d2a8ff', '#ff9bce', '#56d4dd', '#ffa657', '#a5d6ff'];
function who(x) {  // label, class and colour for whoever wrote a message; each GitHub login keeps one colour
  if (x.by === 'claude') return {name: 'Claude', cls: ' claude', style: ''};
  const g = ghAuthor(x);
  if (!g) return {name: 'You', cls: x.gh_id ? ' mine' : '', style: '', tail: x.gh_id ? ' · on GitHub' : ''};
  let h = 0; for (const ch of g) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return {name: g, cls: ' gh', style: '--who:' + PALETTE[h % PALETTE.length], tail: ' · on GitHub'};
}
const byline = x => { const w = who(x); return '<span class="by">' + esc(w.name) + '</span>' + (w.tail || ''); };
function threadEl(c) {
  const t = el('div', {class: 'thread' + (c.resolved ? ' resolved' : '') + (c.outdated ? ' outdated' : '') + (c.by === 'claude' ? ' claude' : '') + (waiting(c) ? ' waiting' : ''), 'data-id': c.id});
  if (folded.has(c.id)) {
    const n = 1 + (c.replies || []).length, first = c.text.split(/(?<=[.!?])\s|\n/)[0].slice(0, 120);
    t.classList.add('tab'); t.title = 'Expand thread';
    t.innerHTML = '<span class="by' + who(c).cls + '" style="' + who(c).style + '">' + esc(who(c).name) + '</span> · ' + where(c) + (c.kind === 'rewrite' ? ' <span class="tag">rewrite</span>' : '') + ' · ' + n + (unseenIn(c).length ? ' · <span class="q">new</span>' : c.resolved ? ' · <span class="res">resolved</span>' : '') + '<span class="txt">' + fmt(first) + '</span><span class="car down" title="Expand thread"></span>';
    t.onclick = () => { folded.delete(c.id); mountThread(c); refreshCount(); };
    return t;
  }
  const cm = (text, meta, extra, cls, body, style) => '<div class="cmt' + (cls || '') + '"' + (style ? ' style="' + style + '"' : '') + '><div class="meta"><span>' + meta + '</span><span class="grow"></span>' + (extra || '') + '</div>' + (body || '<div class="txt">' + fmt(text) + '</div>') + '</div>';
  const rwBody = c => '<div class="rw"><div class="from">' + esc(c.selected) + '</div><div class="to">' + esc(c.text) + '</div></div>';
  const body = c.kind === 'rewrite' ? rwBody(c) : c.selected ? '<pre class="quote">' + esc(c.selected) + '</pre><div class="txt">' + fmt(c.text) + '</div>' : '';
  const unsent = x => (x.sent ? '' : ' <span class="unsent">· ' + (ghAuthor(x) ? 'not sent to the clanker' : 'unsent') + '</span>') + (x === c && c.outdated ? ' <span class="out">· ' + (c.gh ? 'not in this diff' : 'OUTDATED, line changed since') + '</span>' : '');
  const fold = '<button data-a="fold" class="car up" title="Collapse thread"></button>';
  const onGh = c.gh ? (c.gh.resolved && !c.resolved ? ' · <span class="res">resolved on GitHub</span>' : '') + (c.gh.outdated ? ' · outdated on GitHub' : '') + ' · <a href="' + esc(c.gh.url) + '" target="_blank" rel="noopener">open</a>' : '';
  t.innerHTML = (c.by === 'claude'
      ? cm(c.text, byline(c) + ' · ' + where(c) + (c.resolved ? ' · <span class="res">resolved</span>' : ' · <span class="q">for you to answer or resolve</span>') + unsent(c), fold, ' claude')
      : cm(c.text, byline(c) + ' · ' + where(c) + (c.kind === 'rewrite' ? ' <span class="tag">rewrite</span>' : '') + (c.resolved ? ' · <span class="res">resolved</span>' : '') + onGh + unsent(c), fold, who(c).cls, body, who(c).style)) +
    (c.replies || []).map(r => cm(r.text, byline(r) + (r.by === 'claude' ? '' : unsent(r)), '', who(r).cls, '', who(r).style)).join('') +
    draftEl(c) +
    '<div class="tfoot"><textarea placeholder="Reply…"></textarea><button class="small" data-a="reply">Reply</button><button class="small" data-a="resolve">' + (c.resolved ? 'Unresolve' : 'Resolve') + '</button>' +
    (canDraft(c) ? '<button class="small" data-a="draft" title="Start a comment for GitHub from what you typed here (or from nothing). You can ask the clanker to write or polish it, then post it.">Draft for GitHub</button>' : '') +
    (hasUnsent(c) ? '<button class="small primary" data-a="send" title="Send this thread to the clanker now">Send</button>' : '') + '</div>';
  t.onclick = e => {
    const a = e.target.dataset.a; if (!a) return;
    if (a === 'fold') { folded.add(c.id); mountThread(c); refreshCount(); }
    else if (a === 'resolve') { const ta = t.querySelector('.tfoot textarea'), msg = ta.value.trim(); if (msg) (c.replies = c.replies || []).push({id: uid(), text: msg, created: Date.now() / 1000, by: 'you'}); ta.value = ''; c.resolved = !c.resolved; save(c); }  // a reply typed here queues like Reply; the thread's Send button sends it now
    else if (a === 'send') { e.target.disabled = true; e.target.textContent = 'Sent'; sendThread(c); }
    else if (a === 'reply') { const ta = t.querySelector('.tfoot textarea'); if (!ta.value.trim()) return; (c.replies = c.replies || []).push({id: uid(), text: ta.value.trim(), created: Date.now() / 1000, by: 'you'}); ta.value = ''; save(c); }
    else if (a === 'draft') { const ta = t.querySelector('.tfoot textarea'), text = ta.value.trim(); ta.value = ''; c.draft = {text, claude: null, sent: true}; api('/draft', {id: c.id, text}); mountThread(c); const d = $('.thread[data-id="' + c.id + '"] .dtext'); if (d) d.focus(); }
    else if (a === 'askd') { clearTimeout(draftSave[c.id]); const text = t.querySelector('.dtext').value; c.draft = {...c.draft, text, sent: false}; api('/draft', {id: c.id, text, ask: true}); mountThread(c); toast('The clanker will write the draft. You post it.'); }
    else if (a === 'discard') { if (c.draft.text.trim() && !confirm('Discard this GitHub draft?')) return; clearTimeout(draftSave[c.id]); delete c.draft; api('/draft', {id: c.id, text: null}); mountThread(c); }
    else if (a === 'post') { clearTimeout(draftSave[c.id]); postDraft(c, t); }
  };
  const dt = t.querySelector('.dtext');
  if (dt) dt.oninput = () => { if (postState[c.id] && postState[c.id].error) { delete postState[c.id]; t.querySelector('.draft .err').textContent = ''; } clearTimeout(draftSave[c.id]); draftSave[c.id] = setTimeout(() => { c.draft.text = dt.value; api('/draft', {id: c.id, text: dt.value}); }, 400); };
  t.querySelector('.tfoot textarea').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) t.querySelector('[data-a="reply"]').click(); };
  t.addEventListener('mouseenter', () => markSeen(c), {once: true});
  return t;
}
// A thread can hold one draft for GitHub. It posts as a reply when the thread is on GitHub, else as a new line comment,
// which only a review of the pull request itself can place (its lines are GitHub's lines).
const linked = () => !!(ghInfo && ghInfo.number);
const canPost = c => linked() && (!!(c.gh && c.gh.top) || (D.mode === 'pr' && !c.outdated));
const canDraft = c => !c.draft && canPost(c);
function draftEl(c) {
  const d = c.draft; if (!d) return '';
  const ps = postState[c.id] || {};
  const why = !linked() ? 'This review is not linked to a pull request.' : canPost(c) ? '' : D.mode === 'pr' ? 'This line is no longer in the diff.' : 'A new line comment can only be posted from a review of the pull request itself: /clankback ' + ghInfo.number;
  return '<div class="draft"><div class="meta"><span><span class="by">Draft for GitHub</span>' + (d.sent === false ? ' · <span class="q">the clanker is writing it</span>' : d.claude != null && d.claude === d.text ? ' · written by the clanker' : '') +
    ' · posts as ' + esc((ghInfo && ghInfo.login) || 'you') + '</span></div><textarea class="dtext" placeholder="What should GitHub see?">' + esc(d.text || '') + '</textarea>' +
    '<div class="row"><button class="small primary" data-a="post"' + (why ? ' disabled title="' + esc(why) + '"' : ps.busy ? ' disabled' : '') + '>' + (ps.busy ? 'Posting…' : 'Post to GitHub') + '</button><button class="small" data-a="askd" title="Ask the clanker to write or polish this draft">Ask clanker</button><button class="small" data-a="discard">Discard</button><span class="err">' + esc(ps.error || why) + '</span></div></div>';
}
async function postDraft(c, t) {  // never queued for later: a post happens now, on this click, or not at all
  const text = t.querySelector('.dtext').value; if (!text.trim() || (postState[c.id] || {}).busy) return;
  c.draft.text = text; postState[c.id] = {busy: true}; mountThread(c);  // the text saved first, so a refused post leaves it in the box
  let r; try { await post('/draft', {id: c.id, text}); r = await post('/gh/post', {id: c.id, text}); } catch (e) { r = {error: e.status ? e.message : 'clankback is not running, so nothing was posted.'}; }
  if (r.error) postState[c.id] = {error: r.error}; else delete postState[c.id];
  const now = comments[c.id]; if (now && now.draft && r.error) now.draft.text = text;
  if (now) mountThread(now);  // a poll may have replaced the thread while the post ran
  if (!r.error) { toast('Posted to GitHub.'); poll(); }
}
function save(c) { comments[c.id] = c; mountThread(c); const p = api('/comment', {comment: c}); refreshCount(); return p; }
const unseenIn = c => [c].concat(c.replies || []).filter(x => x.by === 'claude' && x.seen === false);
function markSeen(c) {
  const ids = unseenIn(c).map(x => x.id); if (!ids.length) return;
  unseenIn(c).forEach(x => x.seen = true); api('/seen', {ids}); refreshCount();
}
function claudeThreads(unseenOnly) {
  return Object.values(comments).filter(c => unseenOnly ? unseenIn(c).length : (c.by === 'claude' || (c.replies || []).some(r => r.by === 'claude')))
    .sort((a, b) => (fileIndex(a.file) - fileIndex(b.file)) || (a.line - b.line));
}
let navPos = -1, openPos = -1;
function nextOpen(dir) {
  const list = Object.values(comments).filter(c => !c.resolved).sort((a, b) => (fileIndex(a.file) - fileIndex(b.file)) || (a.line - b.line));
  if (!list.length) return;
  openPos = (openPos + dir + list.length) % list.length; jumpToComment(list[openPos]);
}
function nextFromClaude(dir) {
  let list = claudeThreads(true); if (!list.length) { list = claudeThreads(false); if (!list.length) { toast('Nothing from clanker yet.'); return; } }
  navPos = (navPos + dir + list.length) % list.length; jumpToComment(list[navPos]);
}
function refreshCount() {
  const cs = Object.values(comments), open = cs.filter(c => !c.resolved).length;
  $('#ccount').textContent = cs.length; $('#openBtn').textContent = open + ' open'; $('#openBtn').hidden = !open;
  if (!$('#summary').hidden) buildSummary();
  $('#qcount').textContent = cs.filter(c => unseenIn(c).length).length;
  const rs = cs.filter(c => c.resolved);
  $('#foldBtn').textContent = rs.length && rs.every(c => folded.has(c.id)) ? 'Expand resolved' : 'Collapse resolved';
  const n = cs.filter(c => !c.sent && c.by !== 'claude').length + cs.reduce((a, c) => a + (c.replies || []).filter(r => r.by !== 'claude' && !r.sent).length, 0);
  $$('#sendBtn, #sendBtn2').forEach(b => { b.textContent = 'Send to clanker' + (n ? ' (' + n + ')' : ''); b.disabled = !n; });
}
function foldAll(resolvedOnly) {  // collapse every (resolved) thread to a tab; when they are all tabs, expand them
  const cs = Object.values(comments).filter(c => !resolvedOnly || c.resolved), on = !cs.every(c => folded.has(c.id));
  cs.forEach(c => on ? folded.add(c.id) : folded.delete(c.id));
  $$('.thread').forEach(t => mountThread(comments[t.dataset.id]));
  refreshCount();
}
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(t._t); t._t = setTimeout(() => t.hidden = true, 2500); }
async function send() {
  await api('/send'); toast('Sent to the clanker. Replies appear here as they arrive.');
}
const hasUnsent = c => (!c.sent && c.by !== 'claude') || (c.replies || []).some(r => r.by !== 'claude' && !r.sent);
const waiting = c => { const last = (c.replies || []).length ? c.replies[c.replies.length - 1] : c; return last.by !== 'claude' && !!last.sent && !last.quiet; };  // the clanker has it, resolved or not
async function sendThread(c) {  // one thread only; the top button sends everything
  await api('/send', {id: c.id}); toast('Sent this thread to the clanker.');
}
// A redraw replaces a thread's text boxes: put back what was typed in them, with focus and cursor.
// A draft box that differs from the draft the page last had holds unsaved typing, so it beats the daemon's draft and is saved;
// one that doesn't takes the daemon's draft, which may be the clanker's.
function keepInput(redraw) {
  const act = document.activeElement || document.body, kept = $$('.thread').map(t => {
    const ta = t.querySelector('.tfoot textarea'), dt = t.querySelector('.dtext'), c = comments[t.dataset.id], had = (c && c.draft && c.draft.text) || '';
    return {id: t.dataset.id, el: t, reply: ta && ta.value, draft: dt && dt.value !== had ? dt.value : null,
      focus: act === ta ? '.tfoot textarea' : act === dt ? '.dtext' : null, sel: [act.selectionStart, act.selectionEnd, act.selectionDirection]};
  });
  redraw();
  for (const k of kept) {
    const c = comments[k.id];
    const t = $('.thread[data-id="' + k.id + '"]'); if (!t || t === k.el) continue;  // not redrawn: the box and its pending save are untouched
    const dt = t.querySelector('.dtext');
    if (k.draft != null && dt && c && c.draft && c.draft.text !== k.draft) { clearTimeout(draftSave[k.id]); c.draft.text = dt.value = k.draft; api('/draft', {id: k.id, text: k.draft}); }
    const ta = t.querySelector('.tfoot textarea'); if (ta && k.reply && !ta.value) ta.value = k.reply;
    const f = k.focus && !act.isConnected && t.querySelector(k.focus); if (f) { f.focus(); f.setSelectionRange(...k.sel); }
  }
}
async function poll() {  // pick up replies and resolves made from the terminal
  let r; try { await flushQueue(); r = await (await fetch('/state')).json(); } catch (e) { return; }
  if (!r || !r.comments) return;
  let changed = false, fresh = null;
  keepInput(() => {
    for (const id in r.comments) {
      if (JSON.stringify(r.comments[id]) !== JSON.stringify(comments[id])) {
        const before = comments[id] ? unseenIn(comments[id]).length : 0, fromGh = x => [x].concat(x.replies || []).filter(ghAuthor);
        const arrived = fromGh(r.comments[id]).slice(comments[id] ? fromGh(comments[id]).length : 0).filter(x => !x.quiet);  // a new thread too; not your own posts or resolved threads
        if (arrived.length) toast('New comment from ' + ghAuthor(arrived[arrived.length - 1]) + ' on GitHub.');
        comments[id] = r.comments[id]; mountThread(comments[id]); changed = true;
        if (!fresh && unseenIn(comments[id]).length > before) fresh = comments[id];
      }
    }
    for (const id in comments) if (!r.comments[id]) { delete comments[id]; unmountThread(id); changed = true; }
  });
  if (changed) refreshCount();
  if (fresh && !$('.pointed') && !typing()) jumpToComment(fresh);  // never yank the page while the user types
  if (r.diff_rev && diffRev && r.diff_rev !== diffRev) await reloadDiff();
  else if (Object.values(comments).some(c => fileIndex(c.file) < 0)) await reloadDiff(true);
  if (r.focus && r.focus.seq !== focusSeq) { focusSeq = r.focus.seq; showFocus(r.focus); }
  if (JSON.stringify(r.gh || null) !== JSON.stringify(ghInfo)) {
    const was = linked() + '|' + (ghInfo && ghInfo.login); showGh(r.gh);
    if (was !== linked() + '|' + (ghInfo && ghInfo.login)) keepInput(() => $$('.thread').forEach(t => mountThread(comments[t.dataset.id])));  // draft buttons depend on the link
  }
  if (r.status === 'finished' && !finished) { finished = true; $('#done').hidden = false; }
}
let focusSeq = D.focus && D.focus.seq, ghInfo = null;
function showGh(g) {  // the linked pull request, and whether GitHub is answering
  const had = ghInfo && ghInfo.conversation, ms = (g && g.conversation) || [];
  if (had) { const ids = new Set(had.map(m => m.gh_id)), add = ms.filter(m => !ids.has(m.gh_id) && m.by !== 'you'); if (add.length) toast((add.length > 1 ? add.length + ' new comments' : 'New comment from ' + who(add[0]).name) + ' in the pull request conversation.'); }
  $('#tabConvo').hidden = !(g && g.number); $('#convoCount').textContent = ms.length;
  if (!g || !g.number) { if (sumTab === 'convo') setSumTab('comments'); }
  else if (!$('#summary').hidden && sumTab === 'convo') { ghInfo = g; buildSummary(); }
  ghInfo = g || null; const s = $('#gh'), parts = [];
  if (g && g.number) parts.push('<a href="' + esc(g.url) + '" target="_blank" rel="noopener" title="' + esc(g.repo) + '">' + (D.mode === 'pr' ? 'on GitHub' : 'PR #' + g.number) + '</a>');
  if (g && g.error) parts.push('<span class="err" title="' + esc(g.error) + '">GitHub error since ' + new Date(g.error_since * 1000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'}) + '</span>');
  s.innerHTML = parts.join(''); s.hidden = !parts.length;
}
function showFocus(f) {  // terminal asked us to scroll somewhere
  if (f.id) { if (comments[f.id]) jumpToComment(comments[f.id]); return; }
  const fi = fileIndex(f.file); if (fi < 0) return;
  renderFile(fi); $('#file-' + fi).classList.remove('collapsed'); setActive(fi);
  const target = anchorRow(fi, f.line) || $('#file-' + fi);
  target.scrollIntoView({block: 'center'}); if (target.classList.contains('line')) setFocus(target);
  point(target);
}

let composer = null, composerAt = null;
const typing = () => { const a = document.activeElement; return !!a && a.tagName === 'TEXTAREA'; };
function reopenComposer(k) {  // after a diff reload: same hunk if it survived, else the same line number, else the draft is toasted
  let hi = hunkIndex(k.fi, k.hash), li = k.li, endLi = k.endLi;
  if (hi < 0 && k.fi < files.length) {
    const col = k.side === 'new' ? 3 : 2;
    files[k.fi].hunks.some((h, i) => { const j = h.lines.findIndex(l => l[col] === k.line); if (j >= 0) { hi = i; li = endLi = j; return true; } });
  }
  if (hi >= 0) openComposer(k.fi, hi, li, endLi, k.side, k.text, k.sel);
  else if (k.text) toast('The lines you were commenting on changed. Your draft: ' + k.text);
}
function openComposer(fi, hi, li, endLi, side, draft, sel) {  // sel: {text, rewrite} when opened from a text selection
  closeComposer();
  const h = files[fi].hunks[hi], a = Math.min(li, endLi), b = Math.max(li, endLi);
  const tr = rowFor(fi, hi, b); if (!tr) return;
  const ln = i => { const l = h.lines[i]; return l[3] ?? l[2]; };
  composerAt = {fi, hi, li, endLi, side, hash: h.hash, line: ln(a), sel};
  const rng = side + ' L' + (a === b ? ln(a) : ln(a) + '–' + ln(b));
  const cr = commentRowAfter(tr);
  const rw = sel && sel.rewrite;
  composer = el('div', {class: 'composer'}, rw
    ? '<div class="rng"><span class="tag">rewrite</span> ' + rng + '</div><div class="rw"><div class="from">' + esc(sel.text) + '</div></div><div class="row"><textarea placeholder="What it should say instead. The clanker tidies wording, grammar and fit. (Ctrl+Enter)"></textarea><button class="small primary" data-a="save">Ask for rewrite</button><button class="small" data-a="cancel">Cancel</button></div>'
    : '<div class="rng">Comment on ' + rng + '</div>' + (sel ? '<pre class="quote">' + esc(sel.text) + '</pre>' : '') + '<div class="row"><textarea placeholder="Leave a comment… (Ctrl+Enter to save)"></textarea><button class="small primary" data-a="save">Add comment</button><button class="small" data-a="cancel">Cancel</button></div>');
  cr.firstElementChild.prepend(composer);
  const ta = composer.querySelector('textarea'); if (draft) ta.value = draft; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  const submit = () => {
    const text = ta.value.trim(); if (!text) return;
    const c = {id: uid(), file: files[fi].path, hunk: h.hash, offset: a, end_offset: a === b ? null : b, side, line: ln(a), end_line: a === b ? null : ln(b),
      line_text: h.lines[a][0] + h.lines[a][1], text, created: Date.now() / 1000, resolved: false, replies: []};
    if (sel) { c.selected = sel.text; if (sel.rewrite) c.kind = 'rewrite'; }
    closeComposer(); save(c);
  };
  composer.querySelector('[data-a="save"]').onclick = submit;
  composer.querySelector('[data-a="cancel"]').onclick = closeComposer;
  ta.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit(); if (e.key === 'Escape') closeComposer(); e.stopPropagation(); };
  clearSel();
}
function closeComposer() { if (!composer) return; const cr = composer.closest('tr.crow'); composer.remove(); composer = composerAt = null; if (cr && !cr.firstElementChild.children.length) cr.remove(); }
function clearSel() { $$('tr.sel').forEach(r => r.classList.remove('sel')); }

// gutter click / drag
function gutterInfo(target) {
  const td = target.closest('td.num.g'); if (!td) return null;
  const tr = td.closest('tr.line'); if (!tr) return null;
  const li = view === 'split' ? +td.dataset.i : +tr.dataset.i;
  return {fi: +tr.dataset.f, hi: +tr.dataset.h, li, side: td.dataset.side, tr};
}
document.addEventListener('mousedown', e => {
  const g = gutterInfo(e.target); if (!g || e.button !== 0) return;
  e.preventDefault(); drag = {...g, end: g.li, endSide: g.side}; document.body.style.userSelect = 'none';
  clearSel(); g.tr.classList.add('sel');
});
document.addEventListener('mouseover', e => {
  const tr = e.target.closest && e.target.closest('tr.line'); if (tr) focusRow = tr;
  if (!drag) return;
  const g = gutterInfo(e.target) || (tr && tr.dataset.f == drag.fi && tr.dataset.h == drag.hi ? {fi: +tr.dataset.f, hi: +tr.dataset.h, li: +tr.dataset.i, side: drag.side, tr} : null);
  if (!g || g.fi !== drag.fi || g.hi !== drag.hi) return;
  drag.end = g.li; drag.endSide = g.side;
  const a = Math.min(drag.li, drag.end), b = Math.max(drag.li, drag.end); clearSel();
  $$('#file-' + drag.fi + ' tr.line[data-h="' + drag.hi + '"]').forEach(r => { const i = view === 'split' ? Math.max(+r.dataset.a || -1, +r.dataset.b || -1) : +r.dataset.i; if (i >= a && i <= b) r.classList.add('sel'); });
});
document.addEventListener('mouseup', () => {
  if (!drag) { setTimeout(offerRewrite, 0); return; }
  const d = drag; drag = null; document.body.style.userSelect = '';
  const endLine = files[d.fi].hunks[d.hi].lines[d.end], side = endLine[0] === '-' ? 'old' : endLine[0] === '+' ? 'new' : d.endSide;
  openComposer(d.fi, d.hi, d.li, d.end, side);
});

// Select text in the diff and a Rewrite button appears; it opens the composer in rewrite mode.
let rwSel = null;
function textSelection() {  // {fi, hi, a, b, side, text, rect} for a selection inside one hunk, else null
  const s = window.getSelection(); if (!s || s.isCollapsed || !s.rangeCount) return null;
  const r = s.getRangeAt(0), cell = n => (n.nodeType === 1 ? n : n.parentElement).closest('td.code');
  const c1 = cell(r.startContainer), c2 = cell(r.endContainer); if (!c1 || !c2) return null;
  const t1 = c1.closest('tr.line'), t2 = c2.closest('tr.line');
  if (!t1 || !t2 || t1.dataset.f !== t2.dataset.f || t1.dataset.h !== t2.dataset.h) return null;
  const fi = +t1.dataset.f, hi = +t1.dataset.h, lines = files[fi].hunks[hi].lines;
  const idx = (td, tr) => view === 'split' ? +td.dataset.i : +tr.dataset.i;
  const a = idx(c1, t1), b = idx(c2, t2); if (isNaN(a) || isNaN(b) || a > b) return null;
  const off = (td, node, o) => { const p = document.createRange(); p.selectNodeContents(td); p.setEnd(node, o); return p.toString().length; };
  const start = off(c1, r.startContainer, r.startOffset), end = off(c2, r.endContainer, r.endOffset);
  const side = view === 'split' ? c2.previousElementSibling.dataset.side : (lines[b][0] === '-' ? 'old' : 'new');
  const keep = i => view !== 'split' || (side === 'old' ? lines[i][0] !== '+' : lines[i][0] !== '-');
  let text;
  if (a === b) text = lines[a][1].slice(start, end);
  else {
    const mid = []; for (let i = a + 1; i < b; i++) if (keep(i)) mid.push(lines[i][1]);
    text = [lines[a][1].slice(start), ...mid, lines[b][1].slice(0, end)].join('\n');
  }
  if (!text.trim()) return null;
  return {fi, hi, a, b, side, text, rect: r.getBoundingClientRect()};
}
function offerRewrite() {
  rwSel = textSelection(); const bar = $('#seltools');
  if (!rwSel) { bar.hidden = true; return; }
  bar.hidden = false; bar.style.left = Math.max(8, rwSel.rect.left) + 'px'; bar.style.top = Math.max(8, rwSel.rect.top - 36) + 'px';
}
$('#seltools').onmousedown = e => e.preventDefault();  // keep the selection
$('#seltools').onclick = e => {
  const a = e.target.dataset.a, s = rwSel; $('#seltools').hidden = true; if (!a || !s) return;
  window.getSelection().removeAllRanges(); openComposer(s.fi, s.hi, s.a, s.b, s.side, null, {text: s.text, rewrite: a === 'rewrite'});
};
document.addEventListener('mousedown', e => { if (!e.target.closest('#seltools')) $('#seltools').hidden = true; });
$('#main').addEventListener('scroll', () => { $('#seltools').hidden = true; noteTop(); }, {passive: true});
// Lines wrap, so a resize changes the height of everything above the view and the same scrollTop lands elsewhere.
// Remember the row in the middle of the view, where a jump puts its target, and put it back where it was.
let topRow = null;
function noteTop() {
  const r = $('#main').getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  const a = hit && hit.closest('#main tr, #main .file');
  topRow = a ? {el: a, off: a.getBoundingClientRect().top - r.top} : null;
}
window.addEventListener('resize', () => {
  if (!topRow || !topRow.el.isConnected) return;
  const main = $('#main'); main.scrollTop += topRow.el.getBoundingClientRect().top - main.getBoundingClientRect().top - topRow.off;
});

// ---------------------------------------------------------------- summary / finish
let sumTab = 'comments';
function setSumTab(t) { sumTab = t; $('#tabComments').classList.toggle('on', t === 'comments'); $('#tabConvo').classList.toggle('on', t === 'convo'); $('#clearBtn').hidden = t === 'convo'; buildSummary(); }
const STATES = {APPROVED: ['approved', 'res'], CHANGES_REQUESTED: ['requested changes', 'chg'], DISMISSED: ['review dismissed', ''], COMMENTED: ['reviewed', '']};
function buildConvo(list) {  // the pull request's conversation tab on GitHub, which has no line to sit on
  const ms = (ghInfo && ghInfo.conversation) || [];
  if (!ms.length) list.innerHTML = '<div class="note">No conversation on the pull request yet.</div>';
  ms.forEach(m => {
    const w = who(m), st = m.kind === 'review' ? STATES[m.state] || [esc(m.state.toLowerCase()), ''] : null;
    list.append(el('div', {class: 'sumitem convo' + w.cls, style: w.style},
      '<div class="where"><span class="by">' + esc(w.name) + '</span>' + (st ? ' · <span class="' + st[1] + '">' + st[0] + '</span>' : '') + ' · ' + new Date(m.created * 1000).toLocaleString([], {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'}) +
      ' · <a href="' + esc(m.url) + '" target="_blank" rel="noopener">open</a></div>' + (m.text.trim() ? '<div class="txt">' + fmt(m.text) + '</div>' : '')));
  });
}
function setFold(c, on) { on ? folded.add(c.id) : folded.delete(c.id); mountThread(c); refreshCount(); }  // the same fold as the diff's, so the list and the diff agree
function buildSummary() {
  const list = $('#sumlist'), top = list.scrollTop; list.innerHTML = '';
  if (sumTab === 'convo') { buildConvo(list); list.scrollTop = top; return; }
  const cs = Object.values(comments).sort((a, b) => (fileIndex(a.file) - fileIndex(b.file)) || (a.line - b.line));
  if (!cs.length) list.innerHTML = '<div class="note">No comments yet. Hover a line and click +, or press c.</div>';
  let cur = null;
  cs.forEach(c => {
    if (c.file !== cur) { cur = c.file; list.append(el('h4', null, esc(c.file))); }
    if (folded.has(c.id)) {  // folded in the diff, so one line here too
      const first = c.text.split(/(?<=[.!?])\s|\n/)[0].slice(0, 120);
      const tab = el('div', {class: 'sumitem tab' + (c.outdated ? ' outdated' : '') + (c.resolved ? ' resolved' : ''), title: 'Folded. Click to open the thread.'},
        '<span class="where">' + (c.by === 'claude' || ghAuthor(c) ? esc(who(c).name) + ' · ' : '') + where(c) + (unseenIn(c).length ? ' · <span class="q">new</span>' : c.resolved ? ' · <span class="res">resolved</span>' : '') + '</span><span class="txt">' + fmt(first) + '</span><span class="car down" title="Expand"></span>');
      tab.onclick = e => e.target.closest('a') ? null : e.target.classList.contains('car') ? setFold(c, false) : jumpToComment(c); list.append(tab); return;
    }
    const it = el('div', {class: 'sumitem' + (c.outdated ? ' outdated' : '') + (c.resolved ? ' resolved' : '')},
      '<div class="where">' + (c.by === 'claude' || ghAuthor(c) ? esc(who(c).name) + ' · ' : '') + where(c) + (unseenIn(c).length ? ' · <span class="q">new from clanker</span>' : '') + (c.kind === 'rewrite' ? ' <span class="tag">rewrite</span>' : '') + (c.outdated ? (c.gh ? ' · not in this diff' : ' · OUTDATED') : '') + (c.resolved ? ' · <span class="res">resolved</span>' : '') + (c.replies && c.replies.length ? ' · ' + c.replies.length + ' repl' + (c.replies.length === 1 ? 'y' : 'ies') : '') + '</div>' +
      (c.selected ? '<div class="where">' + esc(c.selected.slice(0, 80)) + '</div>' : c.line_text ? '<div class="where">' + esc(c.line_text.slice(0, 80)) + '</div>' : '') + '<div class="txt">' + fmt(c.text) + '</div><span class="car up" title="Collapse"></span>');
    it.onclick = e => e.target.closest('a') ? null : e.target.classList.contains('car') ? setFold(c, true) : jumpToComment(c); list.append(it);
  });
  list.scrollTop = top;
}
document.addEventListener('click', e => { const a = e.target.closest('a.ref'); if (a && comments[a.dataset.id]) { e.preventDefault(); e.stopPropagation(); jumpToComment(comments[a.dataset.id]); } }, true);
function jumpToComment(c) {
  const fi = fileIndex(c.file); if (fi < 0) return;
  renderFile(fi); $('#file-' + fi).classList.remove('collapsed');
  if (folded.has(c.id)) { folded.delete(c.id); mountThread(c); refreshCount(); }
  const t = $('.thread[data-id="' + c.id + '"]') || $('#file-' + fi);
  t.scrollIntoView({block: 'center'}); point(t);
}
function point(el) {  // blink until the mouse reaches it
  $$('.pointed').forEach(e => e.classList.remove('pointed'));
  el.classList.add('pointed');
  el.addEventListener('mouseenter', () => el.classList.remove('pointed'), {once: true});
}
function toggleSummary(on) { const s = $('#summary'); s.hidden = on == null ? !s.hidden : !on; if (!s.hidden) buildSummary(); }
async function clearAll() {
  const n = Object.keys(comments).length;
  if (!n || !confirm('Delete all ' + n + ' comment' + (n === 1 ? '' : 's') + ' in this review? This cannot be undone.')) return;
  await api('/clear');
  for (const id in comments) { delete comments[id]; unmountThread(id); }
  refreshCount(); buildSummary(); toast('All comments deleted.');
}
async function finish() {
  if (!confirm('Finish the review? Unsent comments go to Claude and the review closes.')) return;
  finished = true; await api('/finish'); $('#done').hidden = false;
}

// ---------------------------------------------------------------- navigation / keys
function jumpToFile(i) { renderFile(i); const s = $('#file-' + i); s.classList.remove('collapsed'); s.scrollIntoView({block: 'start'}); setActive(i); }
function hunkList() { const out = []; files.forEach((f, fi) => f.hunks.forEach((h, hi) => out.push([fi, hi]))); return out; }
let hunkPos = -1;
function gotoHunk(dir) {
  const hs = hunkList(); if (!hs.length) return;
  if (focusRow && focusRow.dataset.h != null) hunkPos = hs.findIndex(x => x[0] === +focusRow.dataset.f && x[1] === +focusRow.dataset.h);
  hunkPos = Math.max(0, Math.min(hs.length - 1, hunkPos + dir));
  const [fi, hi] = hs[hunkPos]; renderFile(fi); $('#file-' + fi).classList.remove('collapsed');
  const hr = $('#file-' + fi + ' tr.hunk[data-h="' + hi + '"]'); if (!hr) return;
  hr.scrollIntoView({block: 'center'}); setFocus(hr.nextElementSibling); setActive(fi);
}
function setFocus(tr) { $$('tr.focus').forEach(r => r.classList.remove('focus')); focusRow = tr; if (tr) tr.classList.add('focus'); }
function moveFocus(dir) {
  const rows = $$('#main tr.line'); if (!rows.length) return;
  let i = focusRow ? rows.indexOf(focusRow) : -1; i = Math.max(0, Math.min(rows.length - 1, i + dir));
  setFocus(rows[i]); rows[i].scrollIntoView({block: 'nearest'});
}
document.addEventListener('keydown', e => {
  const tag = e.target.tagName; if (tag === 'TEXTAREA' || tag === 'INPUT') { if (e.key === 'Escape') e.target.blur(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key;
  if (k === 'j') gotoHunk(1); else if (k === 'k') gotoHunk(-1);
  else if (k === 'n') jumpToFile(Math.min(files.length - 1, activeFile + 1)); else if (k === 'p') jumpToFile(Math.max(0, activeFile - 1));
  else if (k === 'ArrowDown') { moveFocus(1); e.preventDefault(); } else if (k === 'ArrowUp') { moveFocus(-1); e.preventDefault(); }
  else if (k === 'c' && focusRow && focusRow.dataset.h != null) { const li = view === 'split' ? +(focusRow.dataset.b || focusRow.dataset.a) : +focusRow.dataset.i; const l = files[+focusRow.dataset.f].hunks[+focusRow.dataset.h].lines[li]; openComposer(+focusRow.dataset.f, +focusRow.dataset.h, li, li, l[0] === '-' ? 'old' : 'new'); }
  else if (k === '/') { e.preventDefault(); $('#filter').focus(); $('#filter').select(); }
  else if (k === ']') nextFromClaude(1); else if (k === '[') nextFromClaude(-1);
  else if (k === 'v') toggleView(); else if (k === 's') toggleSummary(); else if (k === 'b') toggleSide();
  else if (k === '?') $('#help').hidden = !$('#help').hidden;
  else if (k === 'Escape') { closeComposer(); toggleSummary(false); $('#help').hidden = true; clearSel(); }
  else return;
});
function toggleView() {
  view = view === 'split' ? 'unified' : 'split'; $('#viewToggle').textContent = view === 'split' ? 'Unified' : 'Split';
  api('/prefs', {view}); closeComposer();
  const was = Array.from(rendered); rendered.clear(); was.forEach(i => renderFile(i, true));
}

function toggleSide() { const on = $('#side').classList.toggle('hidden'); api('/prefs', {sidebar: !on}); }

// ---------------------------------------------------------------- init
showGh(D.gh); addOrphans(); buildSidebar(); buildFiles(); refreshCount();
$('#viewToggle').textContent = view === 'split' ? 'Unified' : 'Split';
$('#viewToggle').onclick = toggleView; $('#sideToggle').onclick = toggleSide;
if (D.prefs && D.prefs.sidebar === false) $('#side').classList.add('hidden');
$('#tabComments').onclick = () => setSumTab('comments'); $('#tabConvo').onclick = () => setSumTab('convo');
$('#summaryBtn').onclick = () => toggleSummary(); $('#closeSummary').onclick = () => toggleSummary(false);
$('#claudeBtn').onclick = () => nextFromClaude(1); $('#openBtn').onclick = () => nextOpen(1); $('#foldBtn').onclick = () => foldAll(true); $('#foldAllBtn').onclick = () => foldAll(false);
$('#finishBtn').onclick = finish; $('#sendBtn').onclick = send; $('#sendBtn2').onclick = send; $('#clearBtn').onclick = clearAll;
setInterval(() => { if (!finished) poll(); }, 2000);
if (Object.values(comments).some(c => c.outdated && !c.gh)) banner('Some comments point at code that has changed since. They are marked OUTDATED in the comments list.');
if (Object.keys(comments).length) toggleSummary(true);
setInterval(() => { if (!finished) api('/beat'); }, 5000);
window.addEventListener('pagehide', () => { if (!finished) try { navigator.sendBeacon('/bye', '{}'); } catch (e) {} });
