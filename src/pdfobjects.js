// PDF 연산자 목록 → 개별 객체(이미지·도형·글자 윤곽·텍스트) 분해
import { pdfjsLib } from './pdfjs.js';
const OPS = pdfjsLib.OPS, U = pdfjsLib.Util;

const opSet = names => new Set(names.map(n => OPS[n]).filter(v => v !== undefined));
const FILL_OPS = opSet(['fill', 'eoFill', 'fillStroke', 'eoFillStroke', 'closeFillStroke', 'closeEOFillStroke']);
const STROKE_OPS = opSet(['stroke', 'fillStroke', 'eoFillStroke', 'closeStroke', 'closeFillStroke', 'closeEOFillStroke']);
const PATH_PAINT = new Set([...FILL_OPS, ...STROKE_OPS]);
const IMG_OPS = opSet(['paintImageXObject', 'paintInlineImageXObject', 'paintImageXObjectRepeat']);
const MASK_OPS = opSet(['paintImageMaskXObject', 'paintImageMaskXObjectGroup', 'paintImageMaskXObjectRepeat', 'paintSolidColorImageMask']);
const TEXT_OPS = opSet(['showText', 'showSpacedText', 'nextLineShowText', 'nextLineSetSpacingShowText']);
const SHADE_OPS = opSet(['shadingFill']);

const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const bboxOf = pts => {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const [x, y] of pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};
const inter = (a, b) => {
  if (!a) return b; if (!b) return a;
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
};

/** constructPath 데이터 → 뷰 좌표 세그먼트 목록 */
function decodePath(data, M) {
  const d = data && data[0] !== undefined && typeof data[0] !== 'number' ? data[0] : data;
  const segs = [];
  for (let i = 0; i < d.length;) {
    const c = d[i++];
    if (c === 0 || c === 1) { segs.push({ c, p: apply(M, d[i], d[i + 1]) }); i += 2; }
    else if (c === 2) { segs.push({ c, p: [...apply(M, d[i], d[i + 1]), ...apply(M, d[i + 2], d[i + 3]), ...apply(M, d[i + 4], d[i + 5])] }); i += 6; }
    else if (c === 3) { segs.push({ c, p: [...apply(M, d[i], d[i + 1]), ...apply(M, d[i + 2], d[i + 3])] }); i += 4; }
    else if (c === 4) segs.push({ c });
    else break;
  }
  return segs;
}
const segPoints = segs => segs.flatMap(s => (s.p ? s.p.reduce((a, v, i) => (i % 2 ? (a[a.length - 1].push(v), a) : (a.push([v]), a)), []) : []));

/**
 * @returns {{objs:Array, isPaint:Uint8Array}}
 *  obj: {kind:'path'|'image'|'mask'|'shade'|'text', i, bbox, clip, ...}
 *  좌표는 뷰포트 좌표(scale=1이면 pt, 좌상단 원점)
 */
export function parseOps(ol, viewTransform) {
  const objs = [], n = ol.fnArray.length, isPaint = new Uint8Array(n);
  const clone = s => ({ ...s, ctm: s.ctm.slice() });
  let st = { ctm: [1, 0, 0, 1, 0, 0], fill: '#000000', fillPattern: false, stroke: '#000000', lw: 1, fa: 1, sa: 1, clip: null, smask: false };
  const stack = [];
  let pendingClip = false;
  for (let i = 0; i < n; i++) {
    const fn = ol.fnArray[i], a = ol.argsArray[i];
    if (fn === OPS.save) stack.push(clone(st));
    else if (fn === OPS.restore) { if (stack.length) st = stack.pop(); }
    else if (fn === OPS.transform) st.ctm = U.transform(st.ctm, a);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(clone(st));
      if (a && a[0]) st.ctm = U.transform(st.ctm, a[0]);
      if (a && a[1]) { const M = U.transform(viewTransform, st.ctm); const p = [apply(M, a[1][0], a[1][1]), apply(M, a[1][2], a[1][3])]; st.clip = inter(st.clip, bboxOf(p)); }
    } else if (fn === OPS.paintFormXObjectEnd) { if (stack.length) st = stack.pop(); }
    else if (fn === OPS.setGState) {
      for (const [k, v] of a[0] || []) { if (k === 'ca') st.fa = v; else if (k === 'CA') st.sa = v; else if (k === 'SMask') st.smask = !!v; }
    } else if (fn === OPS.setFillRGBColor) { st.fill = a[0]; st.fillPattern = false; }
    else if (fn === OPS.setStrokeRGBColor) st.stroke = a[0];
    else if (fn === OPS.setFillColorN) { if (typeof a?.[0] === 'string' && a[0][0] === '#') { st.fill = a[0]; st.fillPattern = false; } else st.fillPattern = true; }
    else if (fn === OPS.setStrokeColorN) { if (typeof a?.[0] === 'string' && a[0][0] === '#') st.stroke = a[0]; }
    else if (fn === OPS.setLineWidth) st.lw = a[0];
    else if (fn === OPS.clip || fn === OPS.eoClip) pendingClip = true;
    else if (fn === OPS.constructPath) {
      const M = U.transform(viewTransform, st.ctm), op = a[0], segs = decodePath(a[1], M), pts = segPoints(segs);
      if (!pts.length) continue;
      const bbox = bboxOf(pts);
      if (op === OPS.endPath) { if (pendingClip) { st.clip = inter(st.clip, bbox); pendingClip = false; } continue; }
      if (pendingClip) { st.clip = inter(st.clip, bbox); pendingClip = false; }
      if (!PATH_PAINT.has(op)) continue;
      isPaint[i] = 1;
      const sc = Math.hypot(M[0], M[1]);
      objs.push({
        kind: 'path', i, segs, bbox, clip: st.clip, fill: FILL_OPS.has(op) ? st.fill : null, stroke: STROKE_OPS.has(op) ? st.stroke : null,
        lw: st.lw * sc, fa: st.fa, sa: st.sa, pattern: FILL_OPS.has(op) && st.fillPattern, smask: st.smask,
      });
    } else if (IMG_OPS.has(fn) || MASK_OPS.has(fn)) {
      const M = U.transform(viewTransform, st.ctm);
      const bbox = bboxOf([apply(M, 0, 0), apply(M, 1, 0), apply(M, 0, 1), apply(M, 1, 1)]);
      isPaint[i] = 1;
      objs.push({ kind: IMG_OPS.has(fn) ? 'image' : 'mask', i, bbox, clip: st.clip, pw: a?.[1], ph: a?.[2], smask: st.smask });
    } else if (SHADE_OPS.has(fn)) {
      isPaint[i] = 1; objs.push({ kind: 'shade', i, bbox: st.clip || null, clip: st.clip, smask: st.smask });
    } else if (TEXT_OPS.has(fn)) { isPaint[i] = 1; objs.push({ kind: 'text', i, bbox: null, clip: st.clip }); }
  }
  return { objs, isPaint };
}

export { inter, bboxOf, segPoints };
