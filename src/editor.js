// Acrobat 스타일 PDF 편집기: 렌더링은 pdf.js, 저장은 pdf-lib (전부 브라우저 내)
import { PDFDocument, PDFName, StandardFonts, rgb, pushGraphicsState, popGraphicsState, concatTransformationMatrix, LineCapStyle } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { openPdf, renderPage } from './pdfjs.js';
import { pdfPageLines, analyzeBox, pdfLineModel } from './convert.js';
import { reconstructPage } from './reconstruct.js';
import { toParagraphs } from './textmerge.js';
import { cancelOcr } from './ocrlayout.js';
import { matchFont } from './fonts.js';
import { $, $$, download, toast, baseName } from './util.js';

const CSS_FONT = {
  sans: 'Helvetica, Arial, "Malgun Gothic", "Apple SD Gothic Neo", sans-serif',
  serif: '"Times New Roman", Times, Batang, "Apple Myungjo", serif',
  mono: '"Courier New", Courier, monospace',
};
const NANUM = {
  r: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/nanumgothic/NanumGothic-Regular.ttf',
  b: 'https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/nanumgothic/NanumGothic-Bold.ttf',
};
const nanumCache = {};
async function nanumBytes(bold) {
  const k = bold ? 'b' : 'r';
  if (!nanumCache[k]) nanumCache[k] = fetch(NANUM[k]).then(r => { if (!r.ok) throw new Error('font'); return r.arrayBuffer(); });
  return nanumCache[k];
}

const S = {
  name: 'document.pdf', bytes: null, doc: null, pages: [], images: {}, els: [], lines: {},
  zoom: 1.1, tool: 'select', sel: null, cur: 0, hist: [], hi: -1, uid: 1, editing: null, dirty: false,
  objMode: true, style: { color: '#e11d48', size: 18, sw: 2, font: 'sans', bold: false, italic: false, fill: null, fillc: '#ffe14d', hl: '#ffe14d' },
};
const T = { highlight: '#ffe14d' };
const RECTLIKE = ['rect', 'ellipse', 'highlight', 'whiteout', 'redact', 'image'];
const DRAG_TOOLS = ['rect', 'ellipse', 'line', 'arrow', 'highlight', 'whiteout', 'redact', 'draw'];

/* ============ 기하 ============ */
const polyPts = o => o.segs.flatMap(s => (s.p ? s.p.reduce((a, v, i) => (i % 2 ? (a[a.length - 1].push(v), a) : (a.push([v]), a)), []) : []));
function bbox(o) {
  if (o.type === 'poly') { const p = polyPts(o), xs = p.map(q => q[0]), ys = p.map(q => q[1]), x = Math.min(...xs), y = Math.min(...ys); return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y }; }
  if (RECTLIKE.includes(o.type)) return { x: o.x, y: o.y, w: o.w, h: o.h };
  if (o.type === 'text') return { x: o.x, y: o.y, w: o.w || o._w || 20, h: o._h || o.size * 1.2 };
  if (o.type === 'line' || o.type === 'arrow') {
    const x = Math.min(o.x1, o.x2), y = Math.min(o.y1, o.y2);
    return { x, y, w: Math.abs(o.x2 - o.x1), h: Math.abs(o.y2 - o.y1) };
  }
  const xs = o.pts.map(p => p[0]), ys = o.pts.map(p => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}
function setBBox(o, nb) {
  const ob = bbox(o);
  if (RECTLIKE.includes(o.type)) { Object.assign(o, { x: nb.x, y: nb.y, w: Math.max(4, nb.w), h: Math.max(4, nb.h) }); return; }
  if (o.type === 'text') { o.x = nb.x; o.y = nb.y; o.w = Math.max(20, nb.w); return; }
  const sx = ob.w ? nb.w / ob.w : 1, sy = ob.h ? nb.h / ob.h : 1;
  if (o.type === 'poly') { for (const s of o.segs) if (s.p) s.p = s.p.map((v, i) => (i % 2 ? nb.y + (v - ob.y) * sy : nb.x + (v - ob.x) * sx)); return; }
  const mx = x => nb.x + (x - ob.x) * sx, my = y => nb.y + (y - ob.y) * sy;
  if (o.type === 'line' || o.type === 'arrow') { [o.x1, o.y1, o.x2, o.y2] = [mx(o.x1), my(o.y1), mx(o.x2), my(o.y2)]; }
  else o.pts = o.pts.map(p => [mx(p[0]), my(p[1])]);
}
function moveBy(o, dx, dy) {
  if (o.type === 'poly') { for (const s of o.segs) if (s.p) s.p = s.p.map((v, i) => v + (i % 2 ? dy : dx)); return; }
  if ('x' in o) { o.x += dx; o.y += dy; }
  if ('x1' in o) { o.x1 += dx; o.y1 += dy; o.x2 += dx; o.y2 += dy; }
  if (o.pts) o.pts = o.pts.map(p => [p[0] + dx, p[1] + dy]);
}
const baseOff = o => o.size * (0.3465 + (o.lh || 1.2) / 2);          // 첫 줄 기준선 위치(상자 위 기준)
const isDecomp = pi => !!S.pages[pi]?.ann.some(a => a.type === '__decomp');
const find = (pi, id) => S.pages[pi]?.ann.find(o => o.id === id);
const selObj = () => S.sel && find(S.sel.pi, S.sel.id);

/* ============ 문서 로드 / 히스토리 ============ */
async function loadBytes(bytes, { keepAnn = null, push = true } = {}) {
  S.bytes = bytes;
  S.doc = await openPdf(bytes);
  S.pages = [];
  for (let i = 1; i <= S.doc.numPages; i++) {
    const p = await S.doc.getPage(i); const v = p.getViewport({ scale: 1 });
    S.pages.push({ w: v.width, h: v.height, ann: keepAnn?.[i - 1] || [] });
  }
  S.lines = {}; S.sel = null; S.cur = Math.min(S.cur, S.pages.length - 1);
  buildPages(); buildThumbs();
  if (push) pushHist(true);
  updateUi();
}
const snapAnn = () => JSON.stringify(S.pages.map(p => p.ann));
function pushHist(reset = false) {
  if (reset && S.hi < 0) S.hist = [];
  S.hist = S.hist.slice(0, S.hi + 1);
  S.hist.push({ bytes: S.bytes, ann: snapAnn() });
  if (S.hist.length > 60) S.hist.shift();
  S.hi = S.hist.length - 1; S.dirty = true; updateUi();
}
async function restore(i) {
  if (i < 0 || i >= S.hist.length) return;
  S.hi = i; const s = S.hist[i];
  const ann = JSON.parse(s.ann);
  if (s.bytes !== S.bytes) await loadBytes(s.bytes, { keepAnn: ann, push: false });
  else { S.pages.forEach((p, k) => (p.ann = ann[k] || [])); S.sel = null; S.pages.forEach((_, k) => drawLayer(k)); }
  updateUi();
  S.els.forEach((e, k) => e.rendered && enqueueDecomp(k));   // 분해 이전 시점으로 돌아간 페이지는 다시 분해
}
function updateUi() {
  $('#ed-empty').hidden = !!S.bytes;
  $('#ed-undo').disabled = S.hi <= 0; $('#ed-redo').disabled = S.hi >= S.hist.length - 1;
  $('#ed-zoomv').textContent = Math.round(S.zoom * 100) + '%';
  $('#ed-pageinfo').textContent = S.bytes ? `${S.cur + 1} / ${S.pages.length}` : '';
  $$('[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === S.tool));
  $('#ed-pages').dataset.mode = S.tool;
  const o = selObj();
  $('#ed-del').disabled = !o;
  // 모바일: 선택/도구 사용 중이 아니면 속성·확대 줄을 접어 화면을 넓게 사용
  if (matchMedia('(max-width: 760px)').matches && !S.userMore) $('.ed-bar').classList.toggle('collapsed', !(o || S.editing || ['text', 'rect', 'ellipse', 'line', 'arrow', 'highlight', 'draw'].includes(S.tool)));
  $$('#thumbs .th').forEach((t, i) => t.classList.toggle('cur', i === S.cur));
  if (o) {
    $('#p-color').value = toHex(o.type === 'text' ? o.color : (o.stroke || o.color || S.style.color));
    if (o.type === 'text') $('#p-size').value = o.size;
    else if (o.sw) $('#p-size').value = o.sw;
    $('#p-fillc').value = toHex(o.fill || ((o.type === 'whiteout' || o.type === 'highlight') ? o.color : S.style.fillc));
    if (o.type === 'text') { $('#p-font').value = o.font || 'sans'; }
    $('#p-bold').classList.toggle('on', !!(o.type === 'text' ? o.bold : S.style.bold));
    $('#p-italic').classList.toggle('on', !!(o.type === 'text' ? o.italic : S.style.italic));
    $('#p-fill').classList.toggle('on', !!o.fill);
  } else {
    $('#p-fill').classList.toggle('on', !!S.style.fill);
  }
}
const toHex = c => (/^#[0-9a-f]{6}$/i.test(c) ? c : '#000000');

/* ============ 페이지 렌더링 ============ */
let io = null;
function buildPages() {
  const host = $('#ed-pages'); host.replaceChildren(); S.els = [];
  io?.disconnect();
  io = new IntersectionObserver(es => es.forEach(en => { if (en.isIntersecting) { io.unobserve(en.target); renderCanvas(+en.target.dataset.i); } }), { root: $('#ed-scroll'), rootMargin: '800px 0px' });
  const z = S.zoom;
  S.pages.forEach((p, i) => {
    const w = document.createElement('div'); w.className = 'pg'; w.dataset.i = i;
    w.style.width = p.w * z + 'px'; w.style.height = p.h * z + 'px';
    w.innerHTML = '<canvas class="base"></canvas><div class="layer"><svg class="ov"></svg><div class="txts"></div><div class="finds"></div><div class="selbox" hidden><i class="handle" data-h="1"></i></div></div><span class="pn"></span>';
    w.querySelector('.pn').textContent = i + 1;
    host.appendChild(w);
    const el = { w, canvas: w.querySelector('canvas'), svg: w.querySelector('svg'), txts: w.querySelector('.txts'), selbox: w.querySelector('.selbox'), finds: w.querySelector('.finds'), layer: w.querySelector('.layer') };
    S.els[i] = el; bindLayer(i, el); drawLayer(i); io.observe(w);
  });
}
async function renderCanvas(i) {
  const el = S.els[i]; if (!el) return;
  const page = await S.doc.getPage(i + 1);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const c = el.canvas;
  await renderPage(page, S.zoom * dpr, c);
  c.style.width = '100%'; c.style.height = '100%';
  if (S.els[i]) { S.els[i].rendered = true; enqueueDecomp(i); }
}
async function buildThumbs() {
  const host = $('#thumbs'); host.replaceChildren();
  for (let i = 0; i < S.pages.length; i++) {
    const t = document.createElement('button'); t.className = 'th'; t.title = `${i + 1}쪽`;
    t.innerHTML = `<canvas></canvas><span>${i + 1}</span>`;
    t.onclick = () => { S.cur = i; S.els[i].w.scrollIntoView({ block: 'start', behavior: 'smooth' }); updateUi(); $('#ed-app').classList.remove('side-open'); };
    host.appendChild(t);
  }
  for (let i = 0; i < S.pages.length; i++) {
    const c = host.children[i]?.querySelector('canvas'); if (!c) return;
    const page = await S.doc.getPage(i + 1);
    await renderPage(page, 130 / S.pages[i].w, c);
  }
}

/* ============ 주석 레이어 그리기 ============ */
const esc = s => String(s).replace(/"/g, '&quot;');
let raf = {};
const redraw = pi => { cancelAnimationFrame(raf[pi]); raf[pi] = requestAnimationFrame(() => drawLayer(pi)); };
function drawLayer(pi) {
  const el = S.els[pi]; if (!el) return;
  const z = S.zoom, ann = S.pages[pi].ann; let svg = '';
  el.txts.replaceChildren();
  const dec = ann.find(a => a.type === '__decomp');
  el.w.classList.toggle('decomp', !!dec); el.w.style.background = dec ? dec.bg : '';
  for (const o of ann) {
    if (o.type === '__decomp') continue;
    const pe = o.lock ? 'none' : (o.fill || !o.src ? 'all' : 'stroke');
    const id = (o.lock ? '' : `data-id="${o.id}" `) + `pointer-events="${pe}"`;
    const stk = o.stroke ? `stroke="${o.stroke}" stroke-width="${(o.sw || 1) * z}" stroke-opacity="${o.sa ?? 1}"` : 'stroke="none"';
    const fil = `fill="${o.fill || 'none'}" fill-opacity="${o.fa ?? 1}"`;
    switch (o.type) {
      case 'rect': svg += `<rect ${id} x="${o.x * z}" y="${o.y * z}" width="${o.w * z}" height="${o.h * z}" ${fil} ${stk}/>`; break;
      case 'poly': svg += `<path ${id} d="${o.segs.map(s => (s.c === 0 ? 'M' + s.p[0] * z + ' ' + s.p[1] * z : s.c === 1 ? 'L' + s.p[0] * z + ' ' + s.p[1] * z : s.c === 2 ? 'C' + s.p.map(v => v * z).join(' ') : s.c === 3 ? 'Q' + s.p.map(v => v * z).join(' ') : 'Z')).join(' ')}" fill-rule="evenodd" ${fil} ${stk} stroke-linejoin="round"/>`; break;
      case 'ellipse': svg += `<ellipse ${id} cx="${(o.x + o.w / 2) * z}" cy="${(o.y + o.h / 2) * z}" rx="${o.w / 2 * z}" ry="${o.h / 2 * z}" ${fil} ${stk}/>`; break;
      case 'highlight': svg += `<rect ${id} x="${o.x * z}" y="${o.y * z}" width="${o.w * z}" height="${o.h * z}" fill="${o.color}" style="mix-blend-mode:multiply" opacity=".55"/>`; break;
      case 'whiteout': svg += `<rect ${id} x="${o.x * z}" y="${o.y * z}" width="${o.w * z}" height="${o.h * z}" fill="${o.color}"/>`; break;
      case 'redact': svg += `<rect ${id} x="${o.x * z}" y="${o.y * z}" width="${o.w * z}" height="${o.h * z}" fill="#000" stroke="#f43" stroke-dasharray="4 3"/>`; break;
      case 'image': svg += `<image ${id} href="${S.images[o.img]}" x="${o.x * z}" y="${o.y * z}" width="${o.w * z}" height="${o.h * z}" preserveAspectRatio="none"/>`; break;
      case 'line': case 'arrow': {
        svg += `<line ${id} x1="${o.x1 * z}" y1="${o.y1 * z}" x2="${o.x2 * z}" y2="${o.y2 * z}" stroke="${o.stroke}" stroke-width="${o.sw * z}" stroke-linecap="round"/>`;
        if (o.type === 'arrow') { const hd = arrowHead(o); svg += `<polyline ${id} points="${hd.map(p => p[0] * z + ',' + p[1] * z).join(' ')}" fill="none" stroke="${o.stroke}" stroke-width="${o.sw * z}" stroke-linecap="round" stroke-linejoin="round"/>`; }
        break;
      }
      case 'draw': svg += `<polyline ${id} points="${o.pts.map(p => p[0] * z + ',' + p[1] * z).join(' ')}" fill="none" stroke="${o.stroke}" stroke-width="${o.sw * z}" stroke-linecap="round" stroke-linejoin="round"/>`; break;
      case 'text': {
        const d = document.createElement('div'); d.className = 'txt'; d.dataset.id = o.id;
        Object.assign(d.style, {
          left: o.x * z + 'px', top: o.y * z + 'px', fontSize: o.size * z + 'px', color: o.color, fontFamily: CSS_FONT[o.font] || CSS_FONT.sans,
          fontWeight: o.bold ? '700' : '400', fontStyle: o.italic ? 'italic' : 'normal', lineHeight: String(o.lh || 1.2),
          width: o.w ? o.w * z + 'px' : 'auto', whiteSpace: o.w ? 'pre-wrap' : 'pre', wordBreak: o.w ? 'break-all' : 'normal',
        });
        d.textContent = o.text;
        el.txts.appendChild(d);
        o._w = d.offsetWidth / z; o._h = d.offsetHeight / z;
        if (S.editing === o.id) { d.contentEditable = 'plaintext-only'; if (d.contentEditable !== 'plaintext-only') d.contentEditable = 'true'; d.classList.add('editing'); setTimeout(() => focusEnd(d), 0); bindEdit(d, o, pi); }
        break;
      }
    }
  }
  el.svg.innerHTML = svg;
  el.svg.setAttribute('width', S.pages[pi].w * z); el.svg.setAttribute('height', S.pages[pi].h * z);
  // 선택 박스
  const o = S.sel && S.sel.pi === pi ? find(pi, S.sel.id) : null;
  if (o) { const b = bbox(o); Object.assign(el.selbox.style, { left: b.x * z - 3 + 'px', top: b.y * z - 3 + 'px', width: b.w * z + 6 + 'px', height: b.h * z + 6 + 'px' }); el.selbox.hidden = false; }
  else el.selbox.hidden = true;
  // 검색 결과
  el.finds.replaceChildren();
  for (const f of S.finds || []) if (f.pi === pi) {
    const d = document.createElement('div'); Object.assign(d.style, { left: f.x * z + 'px', top: f.y * z + 'px', width: f.w * z + 'px', height: f.h * z + 'px' }); el.finds.appendChild(d);
  }
}
function arrowHead(o) {
  const a = Math.atan2(o.y2 - o.y1, o.x2 - o.x1), L = 8 + o.sw * 2.2;
  return [[o.x2 - L * Math.cos(a - 0.45), o.y2 - L * Math.sin(a - 0.45)], [o.x2, o.y2], [o.x2 - L * Math.cos(a + 0.45), o.y2 - L * Math.sin(a + 0.45)]];
}
function focusEnd(d) {
  d.focus(); const r = document.createRange(); r.selectNodeContents(d); r.collapse(false);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
}
function bindEdit(d, o, pi) {
  d.onblur = () => {
    S.editing = null; o.text = d.innerText.replace(/\n$/, '');
    if (!o.text.trim()) { S.pages[pi].ann = S.pages[pi].ann.filter(x => x !== o); S.sel = null; }
    drawLayer(pi); pushHist();
  };
  d.oninput = () => { o.text = d.innerText; };
  d.onkeydown = e => { if (e.key === 'Escape') d.blur(); e.stopPropagation(); };
}

/* ============ 포인터 상호작용 ============ */
function ptOf(e, el) { const r = el.layer.getBoundingClientRect(); return [(e.clientX - r.left) / S.zoom, (e.clientY - r.top) / S.zoom]; }
function newObj(type, x, y) {
  const st = S.style, id = S.uid++;
  switch (type) {
    case 'rect': case 'ellipse': return { id, type, x, y, w: 0, h: 0, stroke: st.color, sw: st.sw, fill: st.fill ? st.fillc : null };
    case 'line': case 'arrow': return { id, type, x1: x, y1: y, x2: x, y2: y, stroke: st.color, sw: st.sw };
    case 'highlight': return { id, type, x, y, w: 0, h: 0, color: st.hl };
    case 'whiteout': return { id, type, x, y, w: 0, h: 0, color: '#ffffff' };
    case 'redact': return { id, type, x, y, w: 0, h: 0 };
    case 'draw': return { id, type, pts: [[x, y]], stroke: st.color, sw: st.sw };
  }
}
function bindLayer(pi, el) {
  let st = null;
  const L = el.layer;
  L.addEventListener('pointerdown', async e => {
    if (e.target.closest('.txt.editing')) return;
    S.cur = pi; updateUi();
    const [x, y] = ptOf(e, el);
    const ann = S.pages[pi].ann;
    const tool = S.tool === 'edittext' && isDecomp(pi) ? 'select' : S.tool;   // 객체로 분해된 페이지는 글자도 객체이므로 바로 선택·수정
    if (e.target.dataset.h) { // 리사이즈
      const o = selObj(); if (!o) return;
      st = { mode: 'resize', o, b0: bbox(o), x, y }; L.setPointerCapture(e.pointerId); e.preventDefault(); return;
    }
    if (tool === 'select') {
      const id = +(e.target.closest('[data-id]')?.dataset.id || 0);
      const o = id && find(pi, id);
      const prev = S.sel; S.sel = o ? { pi, id } : null;
      if (prev && prev.pi !== pi) drawLayer(prev.pi);
      if (o) { st = { mode: 'move', o, x, y, moved: false, wasSel: !!prev && prev.pi === pi && prev.id === id }; L.setPointerCapture(e.pointerId); }
      drawLayer(pi); updateUi();
      if (!o) hoverClear();
      return;
    }
    if (tool === 'text') {
      const o = { id: S.uid++, type: 'text', x, y: y - S.style.size * 0.6, text: '텍스트', ...pick(S.style, ['color', 'size', 'font', 'bold', 'italic']) };
      ann.push(o); S.sel = { pi, id: o.id }; S.editing = o.id; S.tool = 'select'; drawLayer(pi); updateUi();
      setTimeout(() => { const d = el.txts.querySelector(`[data-id="${o.id}"]`); if (d) { const r = document.createRange(); r.selectNodeContents(d); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } }, 20);
      e.preventDefault(); return;
    }
    if (tool === 'edittext') { e.preventDefault(); await editExistingText(pi, x, y, el); return; }
    if (DRAG_TOOLS.includes(tool)) {
      const o = newObj(tool, x, y); ann.push(o); S.sel = null;
      st = { mode: 'create', o, x, y }; L.setPointerCapture(e.pointerId); e.preventDefault();
    }
  });
  L.addEventListener('pointermove', e => {
    if (!st) return;
    const [x, y] = ptOf(e, el), o = st.o;
    if (st.mode === 'move') { const dx = x - st.x, dy = y - st.y; if (Math.abs(dx) + Math.abs(dy) > 0.2) { st.moved = true; moveBy(o, dx, dy); st.x = x; st.y = y; } }
    else if (st.mode === 'resize') {
      const b = st.b0; let w = Math.max(4, b.w + (x - st.x)), h = Math.max(4, b.h + (y - st.y));
      if (o.type === 'image') h = w * b.h / b.w;
      setBBox(o, { x: b.x, y: b.y, w, h });
    } else if (st.mode === 'create') {
      if (o.type === 'draw') { const l = o.pts[o.pts.length - 1]; if (Math.hypot(l[0] - x, l[1] - y) > 1.2) o.pts.push([x, y]); }
      else if (o.type === 'line' || o.type === 'arrow') { o.x2 = x; o.y2 = y; if (e.shiftKey) { const a = Math.round(Math.atan2(y - o.y1, x - o.x1) / (Math.PI / 4)) * Math.PI / 4, d = Math.hypot(x - o.x1, y - o.y1); o.x2 = o.x1 + d * Math.cos(a); o.y2 = o.y1 + d * Math.sin(a); } }
      else { o.w = Math.abs(x - st.x); o.h = Math.abs(y - st.y); o.x = Math.min(x, st.x); o.y = Math.min(y, st.y); }
    }
    redraw(pi);
  });
  const end = e => {
    if (!st) return; const o = st.o;
    try { L.releasePointerCapture(e.pointerId); } catch { /* 이미 해제됨 */ }
    // 이미 선택된 텍스트를 움직임 없이 다시 누르면(탭) 바로 편집 모드로 → 터치 기기에서도 수정 가능
    if (st.mode === 'move' && !st.moved && st.wasSel && o.type === 'text' && e.type === 'pointerup') { st = null; S.editing = o.id; drawLayer(pi); updateUi(); return; }
    if (st.mode === 'create') {
      const b = bbox(o), tiny = o.type !== 'draw' ? (b.w < 3 && b.h < 3) : o.pts.length < 2;
      if (tiny) S.pages[pi].ann = S.pages[pi].ann.filter(x => x !== o);
      else { if (o.type === 'draw' && o.pts.length < 2) o.pts.push([o.pts[0][0] + .1, o.pts[0][1]]); S.sel = { pi, id: o.id }; pushHist(); }
    } else if (st.mode === 'resize' || st.moved) pushHist();
    st = null; drawLayer(pi); updateUi();
  };
  L.addEventListener('pointerup', end); L.addEventListener('pointercancel', end);
  // 더블클릭: 포인터 캡처 때문에 e.target이 레이어가 되므로 좌표로 텍스트를 찾는다. 추가한 텍스트 → 편집, 원본 PDF 글자 → 수정 모드
  L.addEventListener('dblclick', async e => {
    const [x, y] = ptOf(e, el);
    const o = [...S.pages[pi].ann].reverse().find(a => a.type === 'text' && hitText(a, x, y));
    if (o) { S.sel = { pi, id: o.id }; S.editing = o.id; drawLayer(pi); updateUi(); return; }
    if (S.tool === 'select' && !isDecomp(pi)) await editExistingText(pi, x, y, el, true);
  });
  // 글자수정 도구: 마우스를 올리면 수정 가능한 PDF 글자 줄을 표시
  let hoverBusy = false;
  L.addEventListener('pointermove', async e => {
    if (S.tool !== 'edittext' || isDecomp(pi) || st || hoverBusy || e.pointerType === 'touch') return;
    hoverBusy = true;
    try { const [x, y] = ptOf(e, el), ln = await findLine(pi, x, y); showHover(el, ln); } finally { hoverBusy = false; }
  });
  L.addEventListener('pointerleave', () => showHover(el, null));
}
const hitText = (o, x, y) => { const b = bbox(o); return x >= b.x - 3 && x <= b.x + b.w + 3 && y >= b.y - 3 && y <= b.y + b.h + 3; };
function showHover(el, ln) {
  let h = el.layer.querySelector('.hover');
  if (!ln) { h?.remove(); return; }
  if (!h) { h = document.createElement('div'); h.className = 'hover'; el.layer.appendChild(h); }
  const z = S.zoom; Object.assign(h.style, { left: (ln.x - 2) * z + 'px', top: (ln.y - 1) * z + 'px', width: (ln.w + 4) * z + 'px', height: (ln.h + 2) * z + 'px' });
}
const hoverClear = () => S.els.forEach(e => e.layer.querySelector('.hover')?.remove());
const pick = (o, ks) => Object.fromEntries(ks.map(k => [k, o[k]]));

async function pageLines(pi) {
  if (!S.lines[pi]) { const p = await S.doc.getPage(pi + 1); S.lines[pi] = await pdfPageLines(p, p.getViewport({ scale: 1 }), S.doc); }
  return S.lines[pi];
}
/** 기존 PDF 글자를 클릭 → 흰 박스로 덮고 같은 위치에 편집 가능한 텍스트 생성 */
async function findLine(pi, x, y) {
  const lines = await pageLines(pi), ann = S.pages[pi].ann;
  // 이미 흰 박스로 덮어 수정한 줄은 제외
  return lines.find(l => x >= l.x - 3 && x <= l.x + l.w + 3 && y >= l.y - 2 && y <= l.y + l.h + 2 &&
    !ann.some(a => a.type === 'whiteout' && a.srcLine === l.text + '@' + (l.x | 0) + ',' + (l.y | 0)));
}
async function editExistingText(pi, x, y, el, silent = false) {
  const ln = await findLine(pi, x, y);
  if (!ln) { if (!silent) toast('이 위치에는 수정할 수 있는 PDF 글자가 없습니다. 스캔·이미지 PDF는 [📊 PPT로 변환]의 OCR을 쓰거나, [⬜ 지우개]로 가린 뒤 [T 텍스트]로 새로 쓰세요.', 5000); return; }
  let bg = 'FFFFFF', fg = '000000';
  const c = el.canvas;
  if (c.width > 10) {
    const k = c.width / S.pages[pi].w;
    const a = analyzeBox(c.getContext('2d', { willReadFrequently: true }), { x: ln.x * k, y: ln.y * k, w: ln.w * k, h: ln.h * k }, c.width, c.height);
    bg = a.bg; fg = a.fg;
  }
  const m = matchFont(ln.fontName, ln.text, { kind: ln.cssKind });
  const px = 1.5, ann = S.pages[pi].ann;
  ann.push({ id: S.uid++, type: 'whiteout', x: ln.x - px, y: ln.y - px, w: ln.w + px * 2 + 1, h: ln.h + px * 2, color: '#' + bg, srcLine: ln.text + '@' + (ln.x | 0) + ',' + (ln.y | 0) });
  const t = { id: S.uid++, type: 'text', x: ln.x, y: ln.base - ln.size * 0.95, text: ln.text, color: '#' + fg, size: +ln.size.toFixed(1), font: m.kind, bold: ln.bold, italic: ln.italic };
  ann.push(t); S.sel = { pi, id: t.id }; S.editing = t.id; S.tool = 'select'; drawLayer(pi); updateUi();
}

/* ============ PDF → 객체 분해 (그림·도형·글자를 개별 객체로) ============ */
const DQ = { queue: [], running: false, ctl: null };
const setStatus = msg => { const e = $('#ed-status'); if (e) e.textContent = msg; };
function enqueueDecomp(pi) {
  if (!S.objMode || !S.bytes || isDecomp(pi) || DQ.queue.includes(pi)) return;
  DQ.queue.push(pi); runDecomp();
}
async function runDecomp() {
  if (DQ.running) return; DQ.running = true;
  while (DQ.queue.length && S.objMode) {
    const pi = DQ.queue.shift(), token = S.bytes;
    if (isDecomp(pi) || !S.pages[pi]) continue;
    setStatus(`🧩 ${pi + 1}쪽 객체 분석 중… (대기 ${DQ.queue.length})`);
    try {
      DQ.ctl = new AbortController();
      const objs = await decomposePage(pi, DQ.ctl.signal);
      if (S.bytes === token && S.pages[pi] && !isDecomp(pi)) { S.pages[pi].ann.unshift(...objs); patchHist(pi, objs, token); drawLayer(pi); updateUi(); }
    } catch (e) { if (e?.name !== 'AbortError') console.warn('객체 분해 실패', pi + 1, e); }
  }
  DQ.running = false; DQ.ctl = null;
  setStatus(S.objMode && S.pages.length ? '🧩 객체 편집 준비됨' : '');
}
/** 분해 결과를 같은 문서 상태의 모든 실행 취소 기록에도 넣어, 되돌려도 분해가 풀리지 않게 한다 */
function patchHist(pi, objs, token) {
  for (const s of S.hist) {
    if (s.bytes !== token) continue;
    const ann = JSON.parse(s.ann);
    if (!ann[pi] || ann[pi].some(a => a.type === '__decomp')) continue;
    ann[pi] = [...JSON.parse(JSON.stringify(objs)), ...ann[pi]]; s.ann = JSON.stringify(ann);
  }
}
async function decomposePage(pi, signal) {
  const page = await S.doc.getPage(pi + 1);
  const cv = document.createElement('canvas'), vp = await renderPage(page, 2, cv), ctx = cv.getContext('2d', { willReadFrequently: true });
  const pl = await pdfPageLines(page, vp);
  const hasText = pl.reduce((s, l) => s + l.text.length, 0) >= 5;
  const res = await reconstructPage(page, { textLines: hasText ? pl : null, langs: $('#cv-lang')?.value || 'kor+eng', signal, log: () => {} });
  const W = res.width, H = res.height, big = (x, y, w, h) => w * h >= W * H * 0.85;
  const objs = [], lines = [];
  for (const it of res.items) {
    const id = S.uid++, z = it.z;
    if (it.type === 'picture') { const key = 'i' + S.uid++; S.images[key] = it.data; objs.push({ id, type: 'image', img: key, x: it.x, y: it.y, w: it.w, h: it.h, z, src: true, lock: big(it.x, it.y, it.w, it.h) }); }
    else if (it.type === 'rect' || it.type === 'ellipse') objs.push({ id, type: it.type, x: it.x, y: it.y, w: Math.max(0.5, it.w), h: Math.max(0.5, it.h), fill: it.fill || null, fa: it.fa, stroke: it.stroke || null, sw: it.lw || 0, sa: it.sa, z, src: true, lock: !!it.fill && big(it.x, it.y, it.w, it.h) });
    else if (it.type === 'line') objs.push({ id, type: 'line', x1: it.x1, y1: it.y1, x2: it.x2, y2: it.y2, stroke: it.stroke, sw: it.lw || 1, sa: it.sa, z, src: true });
    else if (it.type === 'poly') objs.push({ id, type: 'poly', segs: it.segs, fill: it.fill || null, fa: it.fa, stroke: it.stroke || null, sw: it.lw || 0, sa: it.sa, z, src: true });
    else if (it.type === 'text') lines.push({ ...it.line, z, S: it.S });
  }
  if (hasText) for (const l of pl) lines.push({ ...pdfLineModel(l, ctx, cv.width, cv.height), z: 1e9, S: 2 });
  const pt = l => ({ ...l, originX: l.originX / l.S, baselineY: l.baselineY / l.S, sizePx: l.sizePx / l.S, spacingPx: (l.spacingPx || 0) / l.S, ink: { x: l.ink.x / l.S, y: l.ink.y / l.S, w: l.ink.w / l.S, h: l.ink.h / l.S }, runs: undefined });
  for (const p of toParagraphs(lines.map(pt))) {
    const size = p.sizePx, n = p.lines.length, lh = n > 1 ? Math.max(0.8, Math.min(3, p.pitchPx / size)) : 1.2;
    const xs = p.lines.map(l => l.ink.x), cs = p.lines.map(l => l.ink.x + l.ink.w / 2), sp = a => Math.max(...a) - Math.min(...a);
    const centered = n > 1 && sp(xs) > size * 0.6 && sp(cs) < sp(xs) * 0.5;
    const mk = (text, x, base, count) => ({ id: S.uid++, type: 'text', x, y: base - size * (0.3465 + (count > 1 ? lh : 1.2) / 2), text, size: +size.toFixed(2), lh: count > 1 ? +lh.toFixed(3) : 1.2, color: '#' + p.fg, font: p.kind || 'sans', bold: !!p.bold, italic: !!p.italic, z: p.z, src: true });
    if (centered) p.lines.forEach(l => objs.push(mk(l.text, l.originX, l.baselineY, 1)));
    else objs.push(mk(p.text, Math.min(...p.lines.map(l => l.originX)), p.baselineY, n));
  }
  objs.sort((a, b) => a.z - b.z);
  return [{ id: S.uid++, type: '__decomp', bg: '#' + res.bgColor }, ...objs];
}

/* ============ 내보내기 (pdf-lib) ============ */
const hexRgb = h => { const n = parseInt(toHex(h).slice(1), 16); return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };
const STD = {
  sans: ['Helvetica', 'HelveticaBold', 'HelveticaOblique', 'HelveticaBoldOblique'],
  serif: ['TimesRoman', 'TimesRomanBold', 'TimesRomanItalic', 'TimesRomanBoldItalic'],
  mono: ['Courier', 'CourierBold', 'CourierOblique', 'CourierBoldOblique'],
};
async function getFont(doc, cache, o) {
  const std = STD[o.font] || STD.sans, key = `${o.font}|${o.bold}|${o.italic}`;
  if (!cache[key]) cache[key] = await doc.embedFont(StandardFonts[std[o.bold && o.italic ? 3 : o.bold ? 1 : o.italic ? 2 : 0]]);
  try { cache[key].encodeText(o.text); return cache[key]; } catch { /* 한글 등 → Nanum */ }
  const nk = 'nanum' + (o.bold ? 'B' : 'R');
  if (!cache[nk]) cache[nk] = await doc.embedFont(await nanumBytes(o.bold), { subset: false });
  return cache[nk];
}
function wrapText(font, text, size, maxW) {
  const out = [];
  for (const para of text.split('\n')) {
    if (!maxW) { out.push(para); continue; }
    let cur = '';
    for (const ch of para) {
      if (cur && font.widthOfTextAtSize(cur + ch, size) > maxW) { out.push(cur); cur = ch; } else cur += ch;
    }
    out.push(cur);
  }
  return out;
}
function matrixFor(rot, w0, h0) {
  switch (rot) { case 90: return [0, 1, -1, 0, w0, 0]; case 180: return [-1, 0, 0, -1, w0, h0]; case 270: return [0, -1, 1, 0, 0, h0]; default: return [1, 0, 0, 1, 0, 0]; }
}
export async function exportPdf() {
  const doc = await PDFDocument.load(S.bytes, { ignoreEncryption: true });
  doc.registerFontkit(fontkit);
  const pages = doc.getPages(), fcache = {}, icache = {}, redactPages = [];
  for (let pi = 0; pi < S.pages.length; pi++) {
    const ann = S.pages[pi].ann; if (!ann.length) continue;
    const page = pages[pi], rot = ((page.getRotation().angle % 360) + 360) % 360, { width: w0, height: h0 } = page.getSize();
    const H = rot === 90 || rot === 270 ? w0 : h0, Wd = rot === 90 || rot === 270 ? h0 : w0;
    const dec = ann.find(a => a.type === '__decomp');
    if (dec) page.node.set(PDFName.of('Contents'), doc.context.obj([]));   // 객체로 분해된 페이지: 원본 내용을 제거하고 객체로 다시 구성
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...matrixFor(rot, w0, h0)));
    const Y = y => H - y; // 화면(top-left) → 위쪽이 +인 화면 좌표
    if (dec && dec.bg && dec.bg.toLowerCase() !== '#ffffff') page.drawRectangle({ x: 0, y: 0, width: Wd, height: H, color: hexRgb(dec.bg) });
    for (const o of ann) {
      switch (o.type) {
        case '__decomp': break;
        case 'poly': {
          const d = o.segs.map(s => (s.c === 0 ? 'M' + s.p[0] + ' ' + s.p[1] : s.c === 1 ? 'L' + s.p[0] + ' ' + s.p[1] : s.c === 2 ? 'C' + s.p.join(' ') : s.c === 3 ? 'Q' + s.p.join(' ') : 'Z')).join(' ');
          page.drawSvgPath(d, { x: 0, y: H, color: o.fill ? hexRgb(o.fill) : undefined, opacity: o.fa ?? 1, borderColor: o.stroke ? hexRgb(o.stroke) : undefined, borderWidth: o.stroke ? (o.sw || 1) : 0, borderOpacity: o.sa ?? 1 });
          break;
        }
        case 'rect': page.drawRectangle({ x: o.x, y: Y(o.y + o.h), width: o.w, height: o.h, borderColor: o.stroke ? hexRgb(o.stroke) : undefined, borderWidth: o.stroke ? (o.sw || 1) : 0, color: o.fill ? hexRgb(o.fill) : undefined, opacity: o.fa ?? 1, borderOpacity: o.sa ?? 1 }); break;
        case 'ellipse': page.drawEllipse({ x: o.x + o.w / 2, y: Y(o.y + o.h / 2), xScale: o.w / 2, yScale: o.h / 2, borderColor: o.stroke ? hexRgb(o.stroke) : undefined, borderWidth: o.stroke ? (o.sw || 1) : 0, color: o.fill ? hexRgb(o.fill) : undefined, opacity: o.fa ?? 1, borderOpacity: o.sa ?? 1 }); break;
        case 'highlight': page.drawRectangle({ x: o.x, y: Y(o.y + o.h), width: o.w, height: o.h, color: hexRgb(o.color), opacity: 0.4 }); break;
        case 'whiteout': page.drawRectangle({ x: o.x, y: Y(o.y + o.h), width: o.w, height: o.h, color: hexRgb(o.color) }); break;
        case 'redact': page.drawRectangle({ x: o.x, y: Y(o.y + o.h), width: o.w, height: o.h, color: rgb(0, 0, 0) }); if (!redactPages.includes(pi)) redactPages.push(pi); break;
        case 'line': case 'arrow': {
          const ln = (a, b, c, d) => page.drawLine({ start: { x: a, y: Y(b) }, end: { x: c, y: Y(d) }, thickness: o.sw || 1, color: hexRgb(o.stroke), opacity: o.sa ?? 1, lineCap: LineCapStyle.Round });
          ln(o.x1, o.y1, o.x2, o.y2);
          if (o.type === 'arrow') { const h = arrowHead(o); ln(h[0][0], h[0][1], h[1][0], h[1][1]); ln(h[1][0], h[1][1], h[2][0], h[2][1]); }
          break;
        }
        case 'draw': for (let i = 1; i < o.pts.length; i++) page.drawLine({ start: { x: o.pts[i - 1][0], y: Y(o.pts[i - 1][1]) }, end: { x: o.pts[i][0], y: Y(o.pts[i][1]) }, thickness: o.sw, color: hexRgb(o.stroke), lineCap: LineCapStyle.Round }); break;
        case 'image': {
          if (!icache[o.img]) { const u = S.images[o.img]; const b = Uint8Array.from(atob(u.split(',')[1]), c => c.charCodeAt(0)); icache[o.img] = u.startsWith('data:image/png') ? await doc.embedPng(b) : await doc.embedJpg(b); }
          page.drawImage(icache[o.img], { x: o.x, y: Y(o.y + o.h), width: o.w, height: o.h }); break;
        }
        case 'text': {
          const font = await getFont(doc, fcache, o), lines = wrapText(font, o.text, o.size, o.w);
          lines.forEach((t, i) => { if (t) page.drawText(t, { x: o.x, y: Y(o.y + baseOff(o) + i * o.size * (o.lh || 1.2)), size: o.size, font, color: hexRgb(o.color) }); });
        }
      }
    }
    page.pushOperators(popGraphicsState());
  }
  let out = await doc.save();
  if (redactPages.length) out = await rasterizeRedacted(out, redactPages);
  return out;
}
/** 교정(redact)된 페이지는 이미지로 변환해 아래 글자가 실제로 지워지도록 함 */
async function rasterizeRedacted(bytes, idx) {
  const pj = await openPdf(bytes), src = await PDFDocument.load(bytes), dst = await PDFDocument.create();
  for (let i = 0; i < src.getPageCount(); i++) {
    if (!idx.includes(i)) { const [p] = await dst.copyPages(src, [i]); dst.addPage(p); continue; }
    const page = await pj.getPage(i + 1), c = document.createElement('canvas');
    const vp = await renderPage(page, 3, c);
    const img = await dst.embedJpg(Uint8Array.from(atob(c.toDataURL('image/jpeg', 0.92).split(',')[1]), ch => ch.charCodeAt(0)));
    const w = vp.width / 3, h = vp.height / 3, np = dst.addPage([w, h]); np.drawImage(img, { x: 0, y: 0, width: w, height: h });
  }
  return dst.save();
}

/* ============ 페이지 작업 ============ */
/** 페이지 구조 변경. 추가한 주석(텍스트·도형 등)은 PDF에 굽지 않고 페이지와 함께 이동·복제되어 계속 편집할 수 있다. */
async function pageOp(fn, annFn, msg) {
  if (!S.bytes) return;
  try {
    const d = await PDFDocument.load(S.bytes, { ignoreEncryption: true });
    const r = await fn(d); const out = await d.save();
    const arr = S.pages.map(p => JSON.parse(JSON.stringify(p.ann)));
    const ann = annFn ? annFn(arr) : arr;
    if (typeof r === 'number') S.cur = r;
    await loadBytes(out, { keepAnn: ann });
    if (msg) toast(msg);
  } catch (e) { console.error(e); toast('작업 실패: ' + e.message); }
}
/** 페이지를 90°(cw=true: 오른쪽) 돌릴 때 그 페이지 주석의 좌표 변환 (W,H = 돌리기 전 화면 크기) */
function rotateAnn(list, cw, W, H) {
  const P = (x, y) => (cw ? [H - y, x] : [y, W - x]);
  for (const o of list) {
    if (RECTLIKE.includes(o.type)) {
      const [x0, y0] = P(o.x, o.y), [x1, y1] = P(o.x + o.w, o.y + o.h);
      const nb = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
      if (o.type === 'image' || o.type === 'highlight' || o.type === 'whiteout' || o.type === 'redact' || o.type === 'rect' || o.type === 'ellipse') Object.assign(o, nb);
    } else if (o.type === 'text') {
      const b = bbox(o), [cx, cy] = P(b.x + b.w / 2, b.y + b.h / 2); o.x = cx - b.w / 2; o.y = cy - b.h / 2; // 글자는 세우고 위치만 이동
    } else if ('x1' in o) { [o.x1, o.y1] = P(o.x1, o.y1); [o.x2, o.y2] = P(o.x2, o.y2); }
    else if (o.pts) o.pts = o.pts.map(p => P(p[0], p[1]));
  }
}
const reId = list => list.map(o => ({ ...o, id: S.uid++ }));
function parseRange(s, n) {
  const set = new Set();
  for (const part of s.split(',')) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/); if (!m) continue;
    const a = +m[1], b = +(m[2] || m[1]);
    for (let i = Math.max(1, Math.min(a, b)); i <= Math.min(n, Math.max(a, b)); i++) set.add(i - 1);
  }
  return [...set].sort((a, b) => a - b);
}

/* ============ 초기화 / 이벤트 ============ */
async function readImageFile(file) {
  if (file.type === 'image/jpeg') return await new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(file); });
  const bmp = await createImageBitmap(file); const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; c.getContext('2d').drawImage(bmp, 0, 0);
  return c.toDataURL('image/png');
}
function dims(url) { return new Promise(r => { const i = new Image(); i.onload = () => r([i.naturalWidth, i.naturalHeight]); i.src = url; }); }
async function addImageObj(url, maxW = 260) {
  const [iw, ih] = await dims(url); const key = 'i' + S.uid++; S.images[key] = url;
  const w = Math.min(maxW, S.pages[S.cur].w * 0.6), h = w * ih / iw, p = S.pages[S.cur];
  const o = { id: S.uid++, type: 'image', img: key, x: (p.w - w) / 2, y: (p.h - h) / 2, w, h };
  p.ann.push(o); S.sel = { pi: S.cur, id: o.id }; S.tool = 'select'; drawLayer(S.cur); pushHist(); updateUi();
}

export function openPdfBytes(bytes, name) { S.name = name || 'document.pdf'; S.cur = 0; S.hi = -1; return loadBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); }
export async function currentPdfFile() { if (!S.bytes) return null; const b = await exportPdf(); return new File([b], baseName(S.name) + '.pdf', { type: 'application/pdf' }); }

export function initEditor({ onToPpt }) {
  const app = $('#ed-app');
  const openFile = async f => {
    if (!f) return;
    try { await openPdfBytes(new Uint8Array(await f.arrayBuffer()), f.name); if (matchMedia('(max-width: 760px)').matches) fit(); toast(`${f.name} 열기 완료 · PDF 글자는 더블클릭(또는 ✎ 글자수정)으로 바로 수정할 수 있어요`, 4500); }
    catch (e) { console.error(e); toast('PDF를 열 수 없습니다: ' + (e.message || e)); }
  };
  $('#ed-open').onchange = e => { openFile(e.target.files[0]); e.target.value = ''; };
  $('#ed-empty-open').onclick = () => $('#ed-open').click();
  const dz = $('#ed-drop');
  ['dragover', 'dragenter'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
  dz.addEventListener('drop', e => openFile([...e.dataTransfer.files].find(f => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name))));

  $('#ed-save').onclick = async () => {
    if (!S.bytes) return toast('먼저 PDF를 여세요');
    try { toast('저장 중…', 8000); const b = await exportPdf(); download(new Blob([b], { type: 'application/pdf' }), baseName(S.name) + '_edited.pdf'); S.dirty = false; toast('저장 완료'); }
    catch (e) { console.error(e); toast('저장 실패: ' + e.message); }
  };
  $('#ed-undo').onclick = () => restore(S.hi - 1);
  $('#ed-redo').onclick = () => restore(S.hi + 1);
  const setZoom = z => { S.zoom = Math.max(0.3, Math.min(4, z)); if (S.bytes) buildPages(); updateUi(); };
  $('#ed-zin').onclick = () => setZoom(S.zoom * 1.15);
  $('#ed-zout').onclick = () => setZoom(S.zoom / 1.15);
  function fit() { if (!S.bytes) return; const mw = Math.max(...S.pages.map(p => p.w)); setZoom(($('#ed-scroll').clientWidth - 20) / mw); }
  $('#ed-fit').onclick = fit;

  $$('[data-tool]').forEach(b => b.onclick = async () => {
    const t = b.dataset.tool;
    if (!S.bytes) return toast('먼저 PDF를 여세요');
    if (t === 'image') { $('#ed-img').click(); return; }
    if (t === 'sign') { openSign(); return; }
    S.tool = t; if (t !== 'select') S.sel = null; S.pages.forEach((_, i) => drawLayer(i)); updateUi();
  });
  $('#ed-img').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await addImageObj(await readImageFile(f)); };

  // 속성
  $('#p-color').oninput = e => {
    const v = e.target.value; S.style.color = v; if (S.tool === 'highlight') S.style.hl = v;
    const o = selObj();
    if (o) { if (o.type === 'text') o.color = v; else if ('stroke' in o) o.stroke = v; else if (o.type === 'highlight') o.color = v; drawLayer(S.sel.pi); }
  };
  $('#p-color').onchange = () => selObj() && pushHist();
  $('#p-size').onchange = e => { const v = +e.target.value || 12; const o = selObj(); if (o?.type === 'text') { o.size = v; S.style.size = v; drawLayer(S.sel.pi); pushHist(); } else { S.style.sw = v; if (o?.sw) { o.sw = v; drawLayer(S.sel.pi); pushHist(); } else S.style.size = v; } };
  $('#p-font').onchange = e => { S.style.font = e.target.value; const o = selObj(); if (o?.type === 'text') { o.font = e.target.value; drawLayer(S.sel.pi); pushHist(); } };
  for (const k of ['bold', 'italic']) $('#p-' + k).onclick = e => { S.style[k] = !S.style[k]; e.currentTarget.classList.toggle('on', S.style[k]); const o = selObj(); if (o?.type === 'text') { o[k] = S.style[k]; drawLayer(S.sel.pi); pushHist(); } };
  $('#p-fill').onclick = () => {
    const o = selObj();
    if (o && (o.type === 'rect' || o.type === 'ellipse' || o.type === 'poly')) { o.fill = o.fill ? null : S.style.fillc; drawLayer(S.sel.pi); pushHist(); updateUi(); }
    else { S.style.fill = S.style.fill ? null : S.style.fillc; updateUi(); toast(S.style.fill ? '새로 그리는 사각형·원이 채워집니다 (채우기 색은 옆 색 상자)' : '새 도형 채우기 끔'); }
  };
  // 채우기 색: 선택한 도형(사각형·원) 채움, 형광펜/지우개 박스 색, 없으면 다음 도형의 기본 채움색
  $('#p-fillc').oninput = e => {
    const v = e.target.value; S.style.fillc = v; const o = selObj();
    if (o && (o.type === 'rect' || o.type === 'ellipse' || o.type === 'poly')) { o.fill = v; drawLayer(S.sel.pi); }
    else if (o && (o.type === 'whiteout' || o.type === 'highlight')) { o.color = v; drawLayer(S.sel.pi); }
    else if (S.style.fill) S.style.fill = v;
    if (!o) S.style.hl = S.tool === 'highlight' ? v : S.style.hl;
    updateUi();
  };
  $('#p-fillc').onchange = () => selObj() && pushHist();
  const del = () => { const o = selObj(); if (!o) return; const a = S.pages[S.sel.pi]; a.ann = a.ann.filter(x => x !== o); const pi = S.sel.pi; S.sel = null; drawLayer(pi); pushHist(); };
  $('#ed-del').onclick = del;

  // 페이지 도구
  $('#pg-rotl').onclick = () => { if (isDecomp(S.cur)) return toast('객체로 분해된 페이지는 회전할 수 없습니다. 🧩 객체 편집을 끄고 PDF를 다시 열면 회전할 수 있어요.', 5000); const i = S.cur, { w, h } = S.pages[i]; pageOp(d => { const p = d.getPage(i); p.setRotation({ type: 'degrees', angle: (p.getRotation().angle + 270) % 360 }); return i; }, arr => { rotateAnn(arr[i], false, w, h); return arr; }); };
  $('#pg-rotr').onclick = () => { if (isDecomp(S.cur)) return toast('객체로 분해된 페이지는 회전할 수 없습니다. 🧩 객체 편집을 끄고 PDF를 다시 열면 회전할 수 있어요.', 5000); const i = S.cur, { w, h } = S.pages[i]; pageOp(d => { const p = d.getPage(i); p.setRotation({ type: 'degrees', angle: (p.getRotation().angle + 90) % 360 }); return i; }, arr => { rotateAnn(arr[i], true, w, h); return arr; }); };
  $('#pg-del').onclick = () => { if (S.pages.length < 2) return toast('마지막 페이지는 삭제할 수 없습니다'); const i = S.cur; pageOp(d => { d.removePage(i); return Math.max(0, i - 1); }, arr => { arr.splice(i, 1); return arr; }, '페이지 삭제'); };
  $('#pg-up').onclick = () => { const i = S.cur; if (i > 0) pageOp(async d => { const p = d.getPage(i); d.removePage(i); d.insertPage(i - 1, p); return i - 1; }, arr => { [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]]; return arr; }); };
  $('#pg-down').onclick = () => { const i = S.cur; if (i < S.pages.length - 1) pageOp(async d => { const p = d.getPage(i); d.removePage(i); d.insertPage(i + 1, p); return i + 1; }, arr => { [arr[i + 1], arr[i]] = [arr[i], arr[i + 1]]; return arr; }); };
  $('#pg-dup').onclick = () => { const i = S.cur; pageOp(async d => { const [p] = await d.copyPages(d, [i]); d.insertPage(i + 1, p); return i + 1; }, arr => { arr.splice(i + 1, 0, reId(arr[i])); return arr; }, '페이지 복제'); };
  $('#pg-blank').onclick = () => { const i = S.cur; pageOp(d => { const pg = d.getPage(i), r = pg.getSize(), rot = ((pg.getRotation().angle % 360) + 360) % 360; const np = d.insertPage(i + 1, rot === 90 || rot === 270 ? [r.height, r.width] : [r.width, r.height]); return i + 1; }, arr => { arr.splice(i + 1, 0, []); return arr; }, '빈 페이지 추가'); };
  $('#pg-merge').onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    let added = 0;
    await pageOp(async d => { for (const f of files) { const s = await PDFDocument.load(await f.arrayBuffer(), { ignoreEncryption: true }); const ps = await d.copyPages(s, s.getPageIndices()); ps.forEach(p => d.addPage(p)); added += ps.length; } }, arr => { for (let k = 0; k < added; k++) arr.push([]); return arr; }, `${files.length}개 PDF 병합`);
  };
  $('#pg-extract').onclick = async () => {
    if (!S.bytes) return;
    const r = prompt(`추출할 페이지 (예: 1-3,5)  전체 ${S.pages.length}쪽`, `${S.cur + 1}`); if (!r) return;
    const idx = parseRange(r, S.pages.length); if (!idx.length) return toast('올바른 범위가 아닙니다');
    const d = await PDFDocument.load(await exportPdf(), { ignoreEncryption: true }), n = await PDFDocument.create();
    (await n.copyPages(d, idx)).forEach(p => n.addPage(p));
    download(new Blob([await n.save()], { type: 'application/pdf' }), `${baseName(S.name)}_p${r.replace(/\s/g, '')}.pdf`);
  };
  $('#pg-split').onclick = async () => {
    if (!S.bytes) return;
    const d = await PDFDocument.load(await exportPdf(), { ignoreEncryption: true });
    for (let i = 0; i < d.getPageCount(); i++) { const n = await PDFDocument.create(); const [p] = await n.copyPages(d, [i]); n.addPage(p); download(new Blob([await n.save()], { type: 'application/pdf' }), `${baseName(S.name)}_${i + 1}.pdf`); await new Promise(r => setTimeout(r, 250)); }
  };
  $('#ed-toppt').onclick = async () => { const f = await currentPdfFile(); if (!f) return toast('먼저 PDF를 여세요'); onToPpt(f); };
  $('#ed-side').onclick = () => app.classList.toggle('side-open');
  $('#ed-obj').onclick = () => {
    S.objMode = !S.objMode; $('#ed-obj').classList.toggle('on', S.objMode);
    if (S.objMode) { S.els.forEach((e, i) => e.rendered && enqueueDecomp(i)); toast('🧩 객체 편집 켬: 페이지를 그림·도형·글자 객체로 분해해 각각 선택·이동·수정할 수 있어요'); }
    else { DQ.queue.length = 0; DQ.ctl?.abort(); cancelOcr(); setStatus(''); toast('객체 편집을 껐습니다 (이미 분해된 페이지는 그대로 유지)'); }
  };
  $('#ed-obj').classList.toggle('on', S.objMode);
  $('#ed-scroll').addEventListener('pointerdown', () => app.classList.remove('side-open'));
  $('#ed-more').onclick = () => { const b = $('.ed-bar'); S.userMore = true; b.classList.toggle('collapsed'); };

  // 찾기
  $('#ed-find').oninput = async e => {
    const q = e.target.value.trim().toLowerCase(); S.finds = [];
    if (q && S.bytes) {
      for (let pi = 0; pi < S.pages.length; pi++) {
        for (const o of S.pages[pi].ann) if (o.type === 'text' && o.text.toLowerCase().includes(q)) { const b = bbox(o); S.finds.push({ pi, x: b.x, y: b.y, w: b.w, h: b.h }); }
        if (isDecomp(pi)) continue;   // 분해된 페이지는 글자 객체로 이미 검색됨
        for (const l of await pageLines(pi)) {
          let i = l.text.toLowerCase().indexOf(q);
          while (i >= 0) { S.finds.push({ pi, x: l.x + l.w * i / l.text.length, y: l.y, w: l.w * q.length / l.text.length, h: l.h }); i = l.text.toLowerCase().indexOf(q, i + 1); }
        }
      }
      if (S.finds[0]) S.els[S.finds[0].pi].w.scrollIntoView({ block: 'start', behavior: 'smooth' });
      toast(`${S.finds.length}건 찾음`);
    }
    S.pages.forEach((_, i) => drawLayer(i));
  };

  // 서명
  const dlg = $('#sign-dlg'), sc = $('#sign-canvas'), sctx = sc.getContext('2d');
  function openSign() { sctx.clearRect(0, 0, sc.width, sc.height); dlg.showModal(); }
  let sd = false;
  sc.onpointerdown = e => { sd = true; sc.setPointerCapture(e.pointerId); const [x, y] = sp(e); sctx.beginPath(); sctx.moveTo(x, y); };
  sc.onpointermove = e => { if (!sd) return; const [x, y] = sp(e); sctx.lineWidth = 4; sctx.lineCap = 'round'; sctx.lineJoin = 'round'; sctx.strokeStyle = $('#sign-color').value; sctx.lineTo(x, y); sctx.stroke(); };
  sc.onpointerup = () => (sd = false);
  const sp = e => { const r = sc.getBoundingClientRect(); return [(e.clientX - r.left) * sc.width / r.width, (e.clientY - r.top) * sc.height / r.height]; };
  $('#sign-clear').onclick = () => sctx.clearRect(0, 0, sc.width, sc.height);
  $('#sign-cancel').onclick = () => dlg.close();
  $('#sign-ok').onclick = async () => {
    const d = sctx.getImageData(0, 0, sc.width, sc.height).data; let x0 = 1e9, y0 = 1e9, x1 = 0, y1 = 0;
    for (let y = 0; y < sc.height; y++) for (let x = 0; x < sc.width; x++) if (d[(y * sc.width + x) * 4 + 3] > 8) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    dlg.close(); if (x1 <= x0) return;
    const c = document.createElement('canvas'); c.width = x1 - x0 + 8; c.height = y1 - y0 + 8; c.getContext('2d').drawImage(sc, x0 - 4, y0 - 4, c.width, c.height, 0, 0, c.width, c.height);
    await addImageObj(c.toDataURL('image/png'), 160);
  };

  // 키보드
  addEventListener('keydown', e => {
    if ($('#view-editor').hidden || S.editing || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); restore(e.shiftKey ? S.hi + 1 : S.hi - 1); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); restore(S.hi + 1); }
    else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); $('#ed-save').click(); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { if (S.sel) { e.preventDefault(); del(); } }
    else if ((e.key === 'Enter' || e.key === 'F2') && selObj()?.type === 'text') { e.preventDefault(); S.editing = S.sel.id; drawLayer(S.sel.pi); }
    else if (e.key === 'Escape') { S.tool = 'select'; S.sel = null; S.pages.forEach((_, i) => drawLayer(i)); updateUi(); }
    else if (S.sel && e.key.startsWith('Arrow')) { e.preventDefault(); const o = selObj(), d = e.shiftKey ? 10 : 1; moveBy(o, e.key === 'ArrowLeft' ? -d : e.key === 'ArrowRight' ? d : 0, e.key === 'ArrowUp' ? -d : e.key === 'ArrowDown' ? d : 0); drawLayer(S.sel.pi); }
  });
  // 스크롤 위치로 현재 페이지 추적
  $('#ed-scroll').addEventListener('scroll', () => {
    const r = $('#ed-scroll').getBoundingClientRect(); let best = S.cur, bd = 1e9;
    S.els.forEach((e, i) => { const b = e.w.getBoundingClientRect(); const d = Math.abs(b.top - r.top - 20); if (d < bd) { bd = d; best = i; } });
    if (best !== S.cur) { S.cur = best; updateUi(); }
  }, { passive: true });
  addEventListener('beforeunload', e => { if (S.dirty && S.hist.length > 1) e.preventDefault(); });
  updateUi();
}
