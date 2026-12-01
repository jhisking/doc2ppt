// PDF 한 페이지를 "개별 편집 가능한 객체"들로 복원
//  - 이미지: 하나하나 별도 그림(클리핑 반영)
//  - 단색 사각형/원/선/다각형: PPT 도형
//  - 글자(문자 윤곽이 경로로 들어있는 PDF): 윤곽만 따로 그려 OCR → 텍스트 상자
//  - 그 외 복잡한 벡터(그라데이션, 로고, 아이콘…): 서로 가까운 것끼리 묶어 개별 그림
import { pdfjsLib } from './pdfjs.js';
import { parseOps, inter } from './pdfobjects.js';
import { rasterToLines } from './raster.js';
import { aborted } from './ocrlayout.js';
import { defaultDBs, matchLine } from './glyphmatch.js';
import { segPoints, bboxOf } from './pdfobjects.js';

const OPS = pdfjsLib.OPS;

/** 지정한 연산(i)만 그리는 렌더 (상태 연산은 항상 실행). 영역(bbox, pt)만 잘라 scale 배로 */
async function renderSubset(page, ol, isPaint, allowed, region, scale, canvas) {
  const vp0 = page.getViewport({ scale });
  const vp = page.getViewport({ scale, offsetX: -region.x * scale, offsetY: -region.y * scale });
  canvas.width = Math.max(1, Math.ceil(region.w * scale)); canvas.height = Math.max(1, Math.ceil(region.h * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  void vp0;
  await page.render({
    canvasContext: ctx, viewport: vp, background: 'rgba(0,0,0,0)',
    operationsFilter: i => !isPaint[i] || allowed.has(i),
  }).promise;
  return canvas;
}

const hasAlpha = ctx => { const d = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data; for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true; return false; };
const blank = ctx => { const d = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data; for (let i = 3; i < d.length; i += 4) if (d[i] > 8) return false; return true; };

/* ---------- 도형 판별 ---------- */
function subpaths(segs) {
  const out = []; let cur = null;
  for (const s of segs) { if (s.c === 0) { cur = [s]; out.push(cur); } else if (cur) cur.push(s); }
  return out;
}
const near = (a, b, t) => Math.abs(a - b) <= t;
function asRect(o) {
  const sp = subpaths(o.segs); if (sp.length !== 1) return null;
  const pts = sp[0].filter(s => s.c === 0 || s.c === 1).map(s => s.p);
  if (sp[0].some(s => s.c === 2 || s.c === 3)) return null;
  const u = pts.length === 5 && near(pts[0][0], pts[4][0], .01) && near(pts[0][1], pts[4][1], .01) ? pts.slice(0, 4) : pts;
  if (u.length !== 4) return null;
  const b = o.bbox, t = Math.max(.25, Math.min(b.w, b.h) * .02);
  const ok = u.every(p => (near(p[0], b.x, t) || near(p[0], b.x + b.w, t)) && (near(p[1], b.y, t) || near(p[1], b.y + b.h, t)));
  return ok ? b : null;
}
function asEllipse(o) {
  const sp = subpaths(o.segs); if (sp.length !== 1) return null;
  const cs = sp[0].filter(s => s.c === 2); if (cs.length !== 4 || sp[0].some(s => s.c === 1 || s.c === 3)) return null;
  const b = o.bbox; if (b.w < 6 || b.h < 6) return null;
  const t = Math.max(.5, Math.min(b.w, b.h) * .03);
  const ends = cs.map(s => s.p.slice(4));
  const ok = ends.every(p => (near(p[0], b.x + b.w / 2, t) && (near(p[1], b.y, t) || near(p[1], b.y + b.h, t))) || (near(p[1], b.y + b.h / 2, t) && (near(p[0], b.x, t) || near(p[0], b.x + b.w, t))));
  return ok ? b : null;
}
function asLine(o) {
  if (o.fill || !o.stroke) return null;
  const sp = subpaths(o.segs); if (sp.length !== 1) return null;
  const pts = sp[0].filter(s => s.c === 0 || s.c === 1).map(s => s.p);
  if (pts.length !== 2 || sp[0].some(s => s.c === 2 || s.c === 3)) return null;
  return pts;
}
const isGlyphRun = (o, allowPattern = false) => {
  if (!o.fill || o.stroke || (o.pattern && !allowPattern)) return false;
  const b = o.bbox;
  if (b.h < 1.5 || b.w < 1.5) return false;
  const sp = subpaths(o.segs), curves = o.segs.some(s => s.c === 2 || s.c === 3);
  if (!curves && sp.length < 2) return false;
  const bbs = sp.map(s => bboxOf(segPoints(s)));
  const widths = bbs.map(q => q.w), heights = bbs.map(q => q.h).sort((x, y) => x - y);
  const medH = heights[heights.length >> 1];
  // 문단 전체가 하나의 경로인 경우(여러 줄)도 허용: 작은 컨투어가 많이 모여 있으면 글자
  if (b.h > 90 && !(sp.length >= 8 && medH < 28)) return false;
  // 글자 윤곽은 작은 컨투어 여러 개로 이뤄진다. 컨투어 하나가 전체 폭의 대부분을 차지하는 긴 도형(버튼 테두리·막대)은 글자가 아니다.
  const maxW = Math.max(...widths);
  if (b.w > b.h * 2.2 && maxW > b.w * 0.7) return false;
  // 모서리 둥근 사각형(버튼) 형태: 컨투어 1~2개가 영역을 채우면 도형
  if (sp.length <= 2 && b.w > b.h * 1.5 && b.h > 14) return false;
  return true;
};

/** 글자 윤곽 덩어리의 박스를 잉크 투영으로 줄/칸 단위로 분할 (검정=잉크) */
function splitBox(ctx, box) {
  const x0 = Math.max(0, Math.floor(box.x)), y0 = Math.max(0, Math.floor(box.y));
  const w = Math.min(ctx.canvas.width - x0, Math.ceil(box.w)), h = Math.min(ctx.canvas.height - y0, Math.ceil(box.h));
  if (w < 2 || h < 2) return [];
  const d = ctx.getImageData(x0, y0, w, h).data, ink = (x, y) => d[(y * w + x) * 4] < 140;
  const rows = new Uint8Array(h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(x, y)) { rows[y] = 1; break; }
  const bands = []; let s = -1;
  for (let y = 0; y <= h; y++) { if (y < h && rows[y]) { if (s < 0) s = y; } else if (s >= 0) { bands.push([s, y - 1]); s = -1; } }
  // 가까운 밴드 병합(자모·점 분리 방지)
  const merged = [];
  for (const b of bands) { const l = merged[merged.length - 1]; if (l && b[0] - l[1] < Math.max(3, (l[1] - l[0]) * 0.3)) l[1] = b[1]; else merged.push([...b]); }
  const out = [];
  for (const [ya, yb] of merged) {
    const bh = yb - ya + 1; if (bh < 4) continue;
    const cols = new Uint8Array(w);
    for (let x = 0; x < w; x++) for (let y = ya; y <= yb; y++) if (ink(x, y)) { cols[x] = 1; break; }
    let xs = -1, last = -1; const segs = [];
    for (let x = 0; x <= w; x++) {
      if (x < w && cols[x]) { if (xs < 0) xs = x; last = x; }
      else if (xs >= 0 && (x === w || x - last > bh * 4)) { segs.push([xs, last]); xs = -1; }
    }
    for (const [xa, xb] of segs) if (xb - xa >= 3) out.push({ x: x0 + xa, y: y0 + ya, w: xb - xa + 1, h: bh });
  }
  return out;
}

/**
 * 글자 윤곽(컨투어) → 줄/조각(세그먼트).
 *  - 같은 줄: 세로 중심이 겹침 / 한 세그먼트: 간격이 좁고 색·크기가 같음 (색·크기가 다르면 별도 텍스트 상자)
 *  - 반환 세그먼트: {x,y,w,h (px), pieces:[컨투어 박스], col}
 */
function buildLines(glyphs, S) {
  const cs = [];
  for (const g of glyphs) for (const sp of subpaths(g.segs)) {
    const b = bboxOf(segPoints(sp));
    cs.push({ x: b.x * S, y: b.y * S, w: b.w * S, h: b.h * S, col: g.pattern ? 'P' : (g.fill || '').toLowerCase() });
  }
  // 바깥 윤곽만(ㅇ·o 의 속 구멍처럼 다른 윤곽 안에 든 것은 제외)
  const outer = cs.filter((b, i) => !cs.some((o, j) => j !== i && b.x >= o.x - 1 && b.y >= o.y - 1 && b.x + b.w <= o.x + o.w + 1 && b.y + b.h <= o.y + o.h + 1 && (o.w * o.h > b.w * b.h * 1.2)));
  if (!outer.length) return [];
  const hs = outer.map(b => b.h).sort((x, y) => x - y);
  const p75 = hs[Math.min(hs.length - 1, Math.floor(hs.length * 0.75))], med = p75 * 0.8;   // '큰 조각' 기준: 상위 높이의 대부분
  const BIG = med * 0.7;
  const tall = outer.filter(b => b.h >= BIG).sort((p, q) => (p.y + p.h / 2) - (q.y + q.h / 2));
  const rows = [];
  for (const b of tall) {
    const cy = b.y + b.h / 2;
    const r = rows.find(r => cy >= r.y0 - 0.15 * r.h && cy <= r.y1 + 0.15 * r.h && Math.min(b.h, r.h) > 0.5 * Math.max(b.h, r.h));
    if (r) { r.items.push(b); r.y0 = Math.min(r.y0, b.y); r.y1 = Math.max(r.y1, b.y + b.h); r.h = r.y1 - r.y0; }
    else rows.push({ items: [b], y0: b.y, y1: b.y + b.h, h: b.h });
  }
  for (const b of outer) {            // 작은 조각(쉼표·점·자모 일부)은 가장 가까운 줄에 붙인다
    if (b.h >= BIG) continue;
    const cy = b.y + b.h / 2; let best = null, bd = 1e9;
    for (const r of rows) { const d = cy < r.y0 ? r.y0 - cy : cy > r.y1 ? cy - r.y1 : 0; if (d < bd) { bd = d; best = r; } }
    if (best && bd < best.h * 0.6) best.items.push(b);
  }
  const segs = [];
  for (const r of rows) {
    r.items.sort((p, q) => p.x - q.x);
    let cur = null;
    for (const b of r.items) {
      const full = b.h >= r.h * 0.72 && b.w >= b.h * 0.45;   // 괄호 같은 가늘고 긴 조각은 크기 비교에서 제외
      if (cur) {
        const gap = b.x - (cur.x + cur.w);
        const sameCol = !full || !cur.col || cur.col === b.col || cur.col === 'P' || b.col === 'P';
        // 높이가 거의 같은 이웃은 단어 간격·쉼표까지 같은 줄로 보고, 크기(또는 색)가 다르면 좁은 간격에서도 분리
        const ratio = full && cur.fullH ? Math.max(b.h, cur.fullH) / Math.min(b.h, cur.fullH) : 1;
        const limit = (ratio > 1.3 || !sameCol) ? r.h * 0.3 : r.h * 1.1;
        if (gap <= limit) {
          const x1 = Math.max(cur.x + cur.w, b.x + b.w), y0 = Math.min(cur.y, b.y), y1 = Math.max(cur.y + cur.h, b.y + b.h);
          cur.x = Math.min(cur.x, b.x); cur.w = x1 - cur.x; cur.y = y0; cur.h = y1 - y0; cur.pieces.push(b);
          if (full) { cur.fullH = Math.max(cur.fullH || 0, b.h); if (!cur.col || cur.col === 'P') cur.col = b.col; }
          continue;
        }
        segs.push(cur);
      }
      cur = { x: b.x, y: b.y, w: b.w, h: b.h, pieces: [b], col: full ? b.col : '', fullH: full ? b.h : 0 };
    }
    if (cur) segs.push(cur);
  }
  return segs.filter(s => s.w >= 4 && s.h >= 4);
}

/* ---------- 군집화 ---------- */
function cluster(list, gap) {
  const parent = list.map((_, i) => i), find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const near2 = (a, b) => a.x - gap < b.x + b.w && b.x - gap < a.x + a.w && a.y - gap < b.y + b.h && b.y - gap < a.y + a.h;
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (near2(list[i].bb, list[j].bb)) parent[find(i)] = find(j);
  const groups = new Map();
  list.forEach((o, i) => { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)).push(o); });
  return [...groups.values()];
}
const unionBox = bbs => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const b of bbs) { x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h); } return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; };

/**
 * @param page pdf.js page
 * @param {{ textLines?:Array|null, langs:string, log?:Function, erase?:boolean }} opt
 * @returns {{ width:number, height:number, bgColor:string, items:Array, stats:object }}
 */
export async function reconstructPage(page, opt) {
  const log = opt.log || (() => {});
  const vp = page.getViewport({ scale: 1 }), W = vp.width, H = vp.height, pageArea = W * H;
  const ol = await page.getOperatorList();
  const { objs, isPaint } = parseOps(ol, vp.transform);
  const clipOf = o => (o.clip ? inter(o.clip, { x: 0, y: 0, w: W, h: H }) : { x: 0, y: 0, w: W, h: H });
  const items = [], rasters = [], glyphs = [];
  let bgColor = 'FFFFFF';
  const used = new Set();   // 이미 처리해 배경에서 제외할 연산 인덱스
  const textOps = objs.filter(o => o.kind === 'text').map(o => o.i);
  const hasTextLayer = !!(opt.textLines && opt.textLines.length);

  for (const o of objs) {
    if (o.kind === 'text') continue;
    if (o.kind === 'path') {
      const b = o.bbox, c = clipOf(o);
      if (o.fill && !o.stroke && !o.pattern && !o.smask && b.w * b.h >= pageArea * 0.97 && o.fa >= 0.99) { bgColor = o.fill.slice(1).toUpperCase(); used.add(o.i); continue; }
      if (c.w < 0.2 || c.h < 0.2) { used.add(o.i); continue; }
      if (!asRect(o) && isGlyphRun(o, true) && !asEllipse(o)) { glyphs.push(o); continue; } // 패턴(그라데이션) 색 글자도 글자로
      if (o.pattern || o.smask) { rasters.push({ ops: [o.i], bb: inter(b, c), kind: 'complex' }); continue; }
      const clippedInside = b.x >= c.x - .5 && b.y >= c.y - .5 && b.x + b.w <= c.x + c.w + .5 && b.y + b.h <= c.y + c.h + .5;
      const rect = asRect(o);
      if (rect) {
        const r = inter(rect, c);
        items.push({ type: 'rect', z: o.i, ...r, fill: o.fill, fa: o.fa, stroke: o.stroke, lw: o.lw, sa: o.sa }); used.add(o.i); continue;
      }
      // 글자 윤곽: 클립이 있어도(PowerPoint 출력은 글자마다 클립 사각형을 둔다) 글자 후보로 본다
      if (isGlyphRun(o) && !asEllipse(o)) { glyphs.push(o); continue; }
      if (!clippedInside) { rasters.push({ ops: [o.i], bb: inter(b, c), kind: 'complex' }); continue; }
      const el = asEllipse(o);
      if (el) { items.push({ type: 'ellipse', z: o.i, ...el, fill: o.fill, fa: o.fa, stroke: o.stroke, lw: o.lw, sa: o.sa }); used.add(o.i); continue; }
      const ln = asLine(o);
      if (ln) { items.push({ type: 'line', z: o.i, x1: ln[0][0], y1: ln[0][1], x2: ln[1][0], y2: ln[1][1], stroke: o.stroke, lw: o.lw, sa: o.sa }); used.add(o.i); continue; }
      if (!hasTextLayer && isGlyphRun(o)) { glyphs.push(o); continue; }
      if ((o.fill || o.stroke) && o.segs.length <= 120) {
        items.push({ type: 'poly', z: o.i, bbox: b, segs: o.segs, fill: o.fill, fa: o.fa, stroke: o.stroke, lw: o.lw, sa: o.sa }); used.add(o.i); continue;
      }
      rasters.push({ ops: [o.i], bb: inter(b, c), kind: 'complex' });
    } else if (o.kind === 'image') {
      const bb = o.bbox && inter(o.bbox, clipOf(o));
      if (bb && bb.w > 0.3 && bb.h > 0.3) rasters.push({ ops: [o.i], bb, kind: 'image', px: o.pw });
      else used.add(o.i);
    } else {
      const bb = o.bbox && inter(o.bbox, clipOf(o));
      if (bb && bb.w > 0.3 && bb.h > 0.3) rasters.push({ ops: [o.i], bb, kind: 'complex' });
    }
  }

  /* --- 글자 복원 --- */
  let ocrStat = null;
  if (glyphs.length) {
    log('글자 윤곽 분석 중', 0.1);
    const S = Math.max(2, Math.min(4, 2400 / Math.max(W, H)));
    const allowed = new Set(glyphs.map(g => g.i));
    const color = document.createElement('canvas');
    await renderSubset(page, ol, isPaint, allowed, { x: 0, y: 0, w: W, h: H }, S, color);
    const cctx = color.getContext('2d', { willReadFrequently: true });
    // OCR용: 잉크=검정, 배경=흰색
    const bw = document.createElement('canvas'); bw.width = color.width; bw.height = color.height;
    const bctx = bw.getContext('2d', { willReadFrequently: true });
    const src = cctx.getImageData(0, 0, color.width, color.height), out = bctx.createImageData(color.width, color.height);
    for (let i = 0; i < src.data.length; i += 4) { const v = 255 - src.data[i + 3]; out.data[i] = out.data[i + 1] = out.data[i + 2] = v; out.data[i + 3] = 255; }
    bctx.putImageData(out, 0, 0);
    opt.debug?.({ bw, color, glyphs });
    const segs = buildLines(glyphs, S);
    log('글자 모양 비교 중', 0.3);
    const dbs = defaultDBs();
    for (const sg of segs) {
      aborted(opt.signal);
      if (!sg.pieces.length || sg.pieces.length > 200) continue;
      const m = matchLine(bctx, sg.pieces, dbs, sg.h);
      if (m) { sg.cands = [m.text]; sg.trusted = m.dist < 0.3; sg.tdist = m.dist; }
    }
    ocrStat = await rasterToLines(bw, opt.langs, (m, p) => log(m, p), { noGrid: true, segments: segs, signal: opt.signal });
    const accepted = ocrStat.lines;
    // 글자 색: 컬러 레이어에서 잉크 픽셀 평균
    for (const l of accepted) {
      const x = Math.max(0, Math.floor(l.ink.x)), y = Math.max(0, Math.floor(l.ink.y)), w = Math.min(color.width - x, Math.ceil(l.ink.w)), h = Math.min(color.height - y, Math.ceil(l.ink.h));
      if (w < 1 || h < 1) continue;
      const d = cctx.getImageData(x, y, w, h).data; let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
      if (n) l.fg = [r / n, g / n, b / n].map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
      l.bg = bgColor;
    }
    // 어떤 글자 윤곽이 받아들여진 텍스트에 포함되는가
    const rects = accepted.map(l => ({ x: l.ink.x / S - 1.5, y: l.ink.y / S - 1.5, w: l.ink.w / S + 3, h: l.ink.h / S + 3 }));
    const covered = new Set();
    for (const g of glyphs) {
      const b = g.bbox; let cov = 0;
      for (const r of rects) { const it = inter(b, r); if (it.w > 0 && it.h > 0) cov += it.w * it.h; }
      if (cov >= b.w * b.h * 0.5) covered.add(g.i);
    }
    accepted.forEach((l, li) => {
      // 이 줄과 겹치는 글자 윤곽들 중 가장 이른 연산 순서 = 이 줄의 z
      const zs = glyphs.filter(g => covered.has(g.i)).filter(g => { const it = inter(g.bbox, rects[li]); return it.w > 0 && it.h > 0; }).map(g => g.i);
      items.push({ type: 'text', z: Math.min(...(zs.length ? zs : [1e8])), line: l, S });
    });
    for (const g of glyphs) { if (covered.has(g.i)) used.add(g.i); else rasters.push({ ops: [g.i], bb: inter(g.bbox, clipOf(g)), kind: 'glyph' }); }
  }
  if (hasTextLayer) for (const i of textOps) used.add(i);   // 텍스트는 별도 텍스트 상자로 만든다

  /* --- 그림 객체 만들기 --- */
  // 이미지는 개별, 그 외 복잡한 벡터는 가까운 것끼리 묶음
  const big = r => r.bb.w * r.bb.h > pageArea * 0.35;
  const imgs = rasters.filter(r => r.kind === 'image'), others = rasters.filter(r => r.kind !== 'image');
  const groups = [...imgs.map(r => [r]), ...cluster(others.filter(r => !big(r)), 2.5), ...others.filter(big).map(r => [r])];
  let k = 0;
  for (const grp of groups) {
    aborted(opt.signal);
    const ops = grp.flatMap(r => r.ops), bb0 = unionBox(grp.map(r => r.bb));
    const bb = inter(bb0, { x: 0, y: 0, w: W, h: H });
    if (bb.w < 0.5 || bb.h < 0.5) continue;
    let scale = grp[0].kind === 'image' && grp[0].px ? Math.max(1.5, Math.min(3.5, grp[0].px / Math.max(1, bb.w))) : 2;
    scale = Math.min(scale, 2400 / Math.max(bb.w, bb.h), Math.sqrt(2.5e6 / Math.max(1, bb.w * bb.h)));
    const cv = document.createElement('canvas');
    await renderSubset(page, ol, isPaint, new Set(ops), bb, scale, cv);
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (blank(ctx)) { ops.forEach(i => used.add(i)); continue; }
    const png = hasAlpha(ctx);
    items.push({ type: 'picture', z: Math.min(...ops), x: bb.x, y: bb.y, w: bb.w, h: bb.h, data: cv.toDataURL(png ? 'image/png' : 'image/jpeg', 0.86), kind: grp[0].kind });
    ops.forEach(i => used.add(i)); k++;
    if (k % 10 === 0) log(`그림 객체 ${k}개 추출`, 0.6);
  }

  items.sort((a, b) => a.z - b.z);
  return {
    width: W, height: H, bgColor, items,
    debugOcr: ocrStat && ocrStat.debug, stats: { shapes: items.filter(i => ['rect', 'ellipse', 'line', 'poly'].includes(i.type)).length, pictures: items.filter(i => i.type === 'picture').length, texts: items.filter(i => i.type === 'text').length, ocr: ocrStat && { total: ocrStat.total, accepted: ocrStat.accepted } },
  };
}
export { buildLines, subpaths };
