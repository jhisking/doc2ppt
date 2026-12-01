// 이미지 / PDF → 편집 가능한 PPTX 변환 엔진 (전부 브라우저 안에서 실행)
import PptxGenJS from 'pptxgenjs';
import { openPdf, renderPage, pdfjsLib } from './pdfjs.js';
import { matchFont, cleanName, styleFromName } from './fonts.js';
import { fitText, fontMetrics } from './fontmatch.js';
import { analyzeBox, eraseInk } from './color.js';
import { rasterToLines, eraseAccepted } from './raster.js';
import { composite, similarity, composeItems } from './compose.js';
import { reconstructPage } from './reconstruct.js';
import { aborted } from './ocrlayout.js';
import { toParagraphs, runsOf } from './textmerge.js';

export { analyzeBox };
const MAX_SIDE = 2800;

/* ---------- 이미지 로딩 (EXIF 회전 반영) ---------- */
export async function fileToCanvas(file) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { bmp = await createImageBitmap(file); }
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  return c;
}

/* ---------- PDF → 줄 단위 텍스트(원본 글꼴 정보 포함) ---------- */
export async function pdfPageLines(page, viewport) {
  const tc = await page.getTextContent();
  const fontInfo = {};
  const getFont = async id => {
    if (fontInfo[id]) return fontInfo[id];
    let real = '', bold = false, italic = false;
    try {
      const f = await new Promise(res => { try { page.commonObjs.get(id, res); } catch { res(null); } });
      if (f) { real = f.name || ''; bold = !!f.bold; italic = !!f.italic; }
    } catch { /* noop */ }
    const css = tc.styles[id]?.fontFamily || '';
    return (fontInfo[id] = { real, css, bold, italic });
  };
  const items = [];
  for (const it of tc.items) {
    if (!it.str) continue;
    const m = pdfjsLib.Util.transform(viewport.transform, it.transform);
    const size = Math.hypot(m[2], m[3]);
    if (Math.abs(Math.atan2(m[1], m[0])) > 0.05) continue; // 회전 텍스트는 배경에 남김
    items.push({ str: it.str, x: m[4], base: m[5], w: it.width * viewport.scale, size, f: await getFont(it.fontName) });
  }
  items.sort((a, b) => a.base - b.base || a.x - b.x);
  const rows = [];
  for (const it of items) {
    const last = rows[rows.length - 1];
    const ok = last && Math.abs(last.base - it.base) < it.size * 0.3 && it.x - (last.x + last.w) < it.size * 0.8 &&
      it.x - (last.x + last.w) > -it.size * 0.5 && Math.abs(last.size - it.size) < it.size * 0.15 && last.f === it.f;
    if (ok) {
      const gap = it.x - (last.x + last.w);
      const needSpace = gap > it.size * 0.15 && !last.str.endsWith(' ') && !it.str.startsWith(' ');
      last.str += (needSpace ? ' ' : '') + it.str; last.w = it.x + it.w - last.x;
    } else rows.push({ ...it });
  }
  return rows.filter(r => r.str.trim()).map(r => {
    const raw = r.f.real || r.f.css, st = styleFromName(raw);
    return {
      text: r.str.replace(/\s+$/, ''),
      x: r.x, y: r.base - r.size * 0.88, w: r.w, h: r.size * 1.15, size: r.size, base: r.base,
      bold: st.bold || r.f.bold, italic: st.italic || r.f.italic,
      fontName: cleanName(raw) || raw, cssKind: /serif/.test(r.f.css) && !/sans/.test(r.f.css) ? 'serif' : /mono/.test(r.f.css) ? 'mono' : null,
    };
  });
}

/* ---------- 자간 보정 ---------- */
const mctx = document.createElement('canvas').getContext('2d');
function naturalWidth(text, face, bold, italic, sizePx) {
  mctx.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}100px "${face}", sans-serif`;
  return mctx.measureText(text).width * sizePx / 100;
}

/** PDF 텍스트 줄 → 통일된 라인 모델 */
export function pdfLineModel(ln, ctx, W, H) {
  const col = analyzeBox(ctx, ln, W, H);
  const m = matchFont(ln.fontName, ln.text, { kind: ln.cssKind });
  let face = m.face, kind = m.kind, bold = ln.bold;
  if (!m.known && ln.text.replace(/\s/g, '').length >= 2) { // 이름으로 못 찾은 글꼴 → 모양 비교
    const f = fitText(ctx, ln, col.bg, [ln.text]);
    if (f && f.score > 0.2) { face = f.face; kind = f.kind; bold = f.bold; }
  }
  const nat = naturalWidth(ln.text, face, bold, ln.italic, ln.size);
  const n = [...ln.text].length;
  const spacingPx = n > 1 ? Math.max(-ln.size * 0.15, Math.min(ln.size * 0.5, (ln.w - nat) / (n - 1))) : 0;
  return {
    text: ln.text, face, kind, bold, italic: ln.italic, fg: col.fg, bg: col.bg, fontName: ln.fontName,
    originX: ln.x, baselineY: ln.base, sizePx: ln.size, spacingPx, ink: { x: ln.x, y: ln.y, w: ln.w, h: ln.h },
  };
}

/* ---------- 메인 ---------- */
/**
 * @param {File[]} files  이미지 또는 PDF
 * @param {{langs:string, mode:'auto'|'ocr', erase:boolean, onProgress:(msg:string,p:number)=>void, preview:(info)=>void}} opt
 */
export async function convertFiles(files, opt) {
  const pages = [];
  const log = opt.onProgress || (() => {});
  const doRaster = async (canvas, tag) => {
    const r = await rasterToLines(canvas, opt.langs, (m, p) => log(`${tag} - ${m}`, p), { signal: opt.signal });
    return r;
  };
  let fi = 0;
  for (const file of files) {
    fi++;
    const tag = `[${fi}/${files.length}] ${file.name}`;
    if (/pdf$/i.test(file.type) || /\.pdf$/i.test(file.name)) {
      const doc = await openPdf(new Uint8Array(await file.arrayBuffer()));
      const wanted = parseRange(opt.range, doc.numPages);
      for (const p of wanted) {
        aborted(opt.signal);
        log(`${tag} - PDF ${p}/${doc.numPages}쪽 분석`, 0);
        const page = await doc.getPage(p);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(3, MAX_SIDE / Math.max(base.width, base.height));
        const canvas = document.createElement('canvas');
        const vp = await renderPage(page, scale, canvas);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const orig = cloneCanvas(canvas);
        const pl = opt.mode === 'ocr' ? [] : await pdfPageLines(page, vp);
        const hasText = pl.reduce((s, l) => s + l.text.length, 0) >= 5;
        let recon = null;
        if (opt.mode !== 'flat') {
          try {
            recon = await reconstructPage(page, { textLines: hasText ? pl : null, langs: opt.langs, signal: opt.signal, log: (m, pr) => log(`${tag} - ${p}쪽 ${m}`, pr) });
            if (hasText) for (const l of pl) recon.items.push({ type: 'text', z: 1e9, line: pdfLineModel(l, ctx, canvas.width, canvas.height), S: scale });
          } catch (e) { if (e?.name === 'AbortError') throw e; console.warn('객체 분해 실패, 이미지 방식으로 대체', e); recon = null; }
        }
        if (recon) { pages.push({ recon, scale, canvas, orig, widthIn: base.width / 72, heightIn: base.height / 72, lines: recon.items.filter(i => i.type === 'text').map(i => i.line), source: '객체 분해', pxPerIn: scale * 72 }); page.cleanup(); continue; }
        let lines = [], grid = null, stat = null;
        if (hasText) lines = pl.map(l => pdfLineModel(l, ctx, canvas.width, canvas.height));
        else { stat = await doRaster(canvas, `${tag} - ${p}쪽`); lines = stat.lines; grid = stat.grid; }
        pages.push({ canvas, orig, widthIn: base.width / 72, heightIn: base.height / 72, lines, source: hasText ? 'PDF 텍스트' : 'OCR', grid, stat, pxPerIn: canvas.width / (base.width / 72) });
        page.cleanup();
      }
    } else {
      log(`${tag} - 이미지 불러오는 중`, 0);
      const canvas = await fileToCanvas(file);
      const orig = cloneCanvas(canvas);
      const stat = await doRaster(canvas, tag);
      // 슬라이드 크기: 가로형은 폭 13.333in, 세로형은 높이 11.69in(A4 비율에 가깝게)
      const landscape = canvas.width >= canvas.height;
      const widthIn = landscape ? 13.333 : 11.69 * canvas.width / canvas.height, heightIn = landscape ? 13.333 * canvas.height / canvas.width : 11.69;
      pages.push({ canvas, orig, widthIn, heightIn, lines: stat.lines, source: 'OCR', grid: stat.grid, stat, pxPerIn: canvas.width / widthIn });
    }
  }

  const fontReport = new Map();
  const quality = [];
  for (let i = 0; i < pages.length; i++) {
    aborted(opt.signal);
    const pg = pages[i];
    log(`${i + 1}/${pages.length}쪽 품질 점검`, i / pages.length);
    if (pg.recon) {
      for (const l of pg.lines) { const key = `${l.fontName || '(이미지에서 추정)'} → ${l.face}${l.bold ? ' Bold' : ''}`; fontReport.set(key, (fontReport.get(key) || 0) + 1); }
      const comp = await composeItems(pg.recon, pg.scale), sim = similarity(pg.orig, comp);
      const st = pg.recon.stats;
      quality.push({ ...sim, accepted: st.texts, total: st.texts, shapes: st.shapes, pictures: st.pictures });
      opt.preview?.({ orig: pg.orig, result: comp, index: i, sim, accepted: st.texts, total: st.texts, stats: st });
      continue;
    }
    const ctx = pg.canvas.getContext('2d', { willReadFrequently: true }), W = pg.canvas.width, H = pg.canvas.height;
    if (opt.erase !== false) {
      if (pg.grid) eraseAccepted(ctx, pg.lines, W, H, pg.grid);
      else for (const l of pg.lines) eraseInk(ctx, { x: l.ink.x - 1, y: l.ink.y - 1, w: l.ink.w + 2, h: l.ink.h + 2 }, l.bg, W, H, null);
    }
    for (const l of pg.lines) {
      const key = `${l.fontName || (l.raster ? '(이미지에서 추정)' : '(알 수 없음)')} → ${l.face}${l.bold ? ' Bold' : ''}`;
      fontReport.set(key, (fontReport.get(key) || 0) + 1);
    }
    const comp = composite(pg.canvas, pg.lines);
    const sim = similarity(pg.orig, comp);
    quality.push({ ...sim, accepted: pg.stat ? pg.stat.accepted : pg.lines.length, total: pg.stat ? pg.stat.total : pg.lines.length });
    opt.preview?.({ orig: pg.orig, result: comp, index: i, sim, accepted: quality[i].accepted, total: quality[i].total });
  }

  const blob = await buildPptx(pages);
  return {
    blob, pages: pages.length, lines: pages.reduce((s, p) => s + p.lines.length, 0),
    fonts: [...fontReport].map(([k, v]) => ({ k, v })), quality,
  };
}
const cloneCanvas = c => { const n = document.createElement('canvas'); n.width = c.width; n.height = c.height; n.getContext('2d').drawImage(c, 0, 0); return n; };

async function buildPptx(pages) {
  const pptx = new PptxGenJS();
  pptx.title = 'Converted by doc2ppt';
  const first = pages[0];
  pptx.defineLayout({ name: 'SRC', width: first.widthIn, height: first.heightIn });
  pptx.layout = 'SRC';
  for (const pg of pages) {
    const slide = pptx.addSlide();
    if (pg.recon) { addReconSlide(pptx, slide, pg, first); continue; }
    const k = Math.min(first.widthIn / pg.widthIn, first.heightIn / pg.heightIn);
    const ox = (first.widthIn - pg.widthIn * k) / 2, oy = (first.heightIn - pg.heightIn * k) / 2;
    slide.addImage({ data: pg.canvas.toDataURL('image/jpeg', 0.9), x: ox, y: oy, w: pg.widthIn * k, h: pg.heightIn * k });
    const inPerPx = k / pg.pxPerIn, ptPerPx = 72 * inPerPx;
    for (const p of toParagraphs(pg.lines.map((l, i) => ({ ...l, z: i })))) { addParagraph(slide, p, inPerPx, ox, oy, k); }
    for (const ln of []) {
      const sizePt = Math.max(4, ln.sizePx * ptPerPx);
      const fm = fontMetrics(ln.face, ln.bold);
      const topIn = ln.baselineY * inPerPx - fm.ascent * sizePt / 72;       // PPT는 상자 상단에서 ascent만큼 내려온 곳이 첫 기준선
      const hIn = (fm.ascent + fm.descent) * sizePt / 72;
      const widthPx = ln.ink.w + Math.abs(ln.spacingPx || 0) * 2 + ln.sizePx * 0.5;
      slide.addText(ln.text, {
        x: ox + ln.originX * inPerPx, y: oy + topIn, w: widthPx * inPerPx, h: hIn,
        fontFace: ln.face, fontSize: +sizePt.toFixed(1), color: ln.fg, bold: ln.bold, italic: ln.italic,
        margin: 0, wrap: false, valign: 'top', align: 'left', fit: 'none',
        charSpacing: +Math.max(-3, Math.min(12, (ln.spacingPx || 0) * ptPerPx)).toFixed(2), lineSpacingMultiple: 1,
      });
    }
  }
  // 모바일에서 zip(폴더)으로 열리지 않도록 PowerPoint MIME 형식을 명시한 Blob으로 만든다
  const buf = await pptx.write({ outputType: 'arraybuffer' });
  return new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
}

function parseRange(s, n) {
  if (!s || !s.trim()) return Array.from({ length: n }, (_, i) => i + 1);
  const set = new Set();
  for (const part of s.split(',')) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/); if (!m) continue;
    const a = +m[1], b = +(m[2] || m[1]);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= n) set.add(i);
  }
  return set.size ? [...set].sort((x, y) => x - y) : Array.from({ length: n }, (_, i) => i + 1);
}

/** 복원된 객체(그림·도형·텍스트)를 슬라이드에 개별 객체로 추가 */
function addReconSlide(pptx, slide, pg, first) {
  const r = pg.recon, k = Math.min(first.widthIn / pg.widthIn, first.heightIn / pg.heightIn);
  const ox = (first.widthIn - pg.widthIn * k) / 2, oy = (first.heightIn - pg.heightIn * k) / 2, u = k / 72;  // pt → in
  slide.background = { color: r.bgColor };
  const col = c => (c || '000000').replace('#', '').toUpperCase();
  const tr = a => Math.max(0, Math.min(100, Math.round((1 - (a ?? 1)) * 100)));
  const lineOpt = (stroke, lw, sa) => stroke ? { color: col(stroke), width: Math.max(0.25, lw * k), transparency: tr(sa) } : { type: 'none' };
  // 쪼개진 글자 조각을 문장·문단 단위 텍스트 상자로 병합
  const texts = r.items.filter(i => i.type === 'text');
  const paras = toParagraphs(texts.map(t => ({ ...t.line, z: t.z })));
  const items = [...r.items.filter(i => i.type !== 'text'), ...paras.map(p => ({ type: 'para', z: p.z, para: p, S: texts[0]?.S || 1 }))].sort((a, b) => a.z - b.z);
  for (const it of items) {
    if (it.type === 'para') addParagraph(slide, it.para, k / (it.S * 72), ox, oy, k);
    else if (it.type === 'picture') slide.addImage({ data: it.data, x: ox + it.x * u, y: oy + it.y * u, w: it.w * u, h: it.h * u });
    else if (it.type === 'rect' || it.type === 'ellipse') {
      slide.addShape(it.type === 'rect' ? pptx.ShapeType.rect : pptx.ShapeType.ellipse, {
        x: ox + it.x * u, y: oy + it.y * u, w: Math.max(0.005, it.w * u), h: Math.max(0.005, it.h * u),
        fill: it.fill ? { color: col(it.fill), transparency: tr(it.fa) } : { type: 'none' }, line: lineOpt(it.stroke, it.lw, it.sa),
      });
    } else if (it.type === 'line') {
      const x = Math.min(it.x1, it.x2), y = Math.min(it.y1, it.y2), w = Math.abs(it.x2 - it.x1), h = Math.abs(it.y2 - it.y1);
      slide.addShape(pptx.ShapeType.line, { x: ox + x * u, y: oy + y * u, w: w * u, h: h * u, flipV: (it.x2 - it.x1) * (it.y2 - it.y1) < 0, line: lineOpt(it.stroke, it.lw, it.sa) });
    } else if (it.type === 'poly') {
      const b = it.bbox, pts = [];
      for (const s of it.segs) {
        const P = (x, y) => ({ x: (x - b.x) * u, y: (y - b.y) * u });
        if (s.c === 0) pts.push({ ...P(s.p[0], s.p[1]), moveTo: true });
        else if (s.c === 1) pts.push(P(s.p[0], s.p[1]));
        else if (s.c === 2) pts.push({ ...P(s.p[4], s.p[5]), curve: { type: 'cubic', x1: (s.p[0] - b.x) * u, y1: (s.p[1] - b.y) * u, x2: (s.p[2] - b.x) * u, y2: (s.p[3] - b.y) * u } });
        else if (s.c === 3) pts.push({ ...P(s.p[2], s.p[3]), curve: { type: 'quadratic', x1: (s.p[0] - b.x) * u, y1: (s.p[1] - b.y) * u } });
        else pts.push({ close: true });
      }
      slide.addShape(pptx.ShapeType.custGeom, { x: ox + b.x * u, y: oy + b.y * u, w: Math.max(0.01, b.w * u), h: Math.max(0.01, b.h * u), fill: it.fill ? { color: col(it.fill), transparency: tr(it.fa) } : { type: 'none' }, line: lineOpt(it.stroke, it.lw, it.sa), points: pts });
    } else if (it.type === 'text') {
      const ln = it.line, inPerPx = k / (it.S * 72), ptPerPx = 72 * inPerPx;
      const sizePt = Math.max(4, ln.sizePx * ptPerPx), fm = fontMetrics(ln.face, ln.bold);
      const topIn = ln.baselineY * inPerPx - fm.ascent * sizePt / 72, hIn = (fm.ascent + fm.descent) * sizePt / 72;
      const widthPx = ln.ink.w + Math.abs(ln.spacingPx || 0) * 2 + ln.sizePx * 0.5;
      slide.addText(ln.text, {
        x: ox + ln.originX * inPerPx, y: oy + topIn, w: widthPx * inPerPx, h: hIn, fontFace: ln.face, fontSize: +sizePt.toFixed(1), color: ln.fg,
        bold: ln.bold, italic: ln.italic, margin: 0, wrap: false, valign: 'top', align: 'left', fit: 'none',
        charSpacing: +Math.max(-3, Math.min(12, (ln.spacingPx || 0) * ptPerPx)).toFixed(2), lineSpacingMultiple: 1,
      });
    }
  }
}

/** 문단(여러 줄) 하나를 PPT 텍스트 상자 하나로: 줄은 부드러운 줄바꿈, 줄 간격은 원본에 맞춤 */
function addParagraph(slide, p, inPerPx, ox, oy, k) {
  const ptPerPx = 72 * inPerPx, sizePt = Math.max(4, p.sizePx * ptPerPx), fm = fontMetrics(p.face, p.bold);
  const LH = (fm.ascent + fm.descent) * sizePt;                        // 배수 1.0일 때의 줄 높이(pt)
  const n = p.lines.length, pitchPt = n > 1 ? p.pitchPx * ptPerPx : LH;
  const mult = n > 1 ? Math.max(0.6, Math.min(3, pitchPt / LH)) : 1;
  // 비례 줄간격에서 첫 줄 기준선 = 상자 위 + mult·LH − descent
  const topPt = p.baselineY * ptPerPx - mult * LH + fm.descent * sizePt;
  const heightPt = mult * LH * n;
  const xs = p.lines.map(l => l.ink.x), cs = p.lines.map(l => l.ink.x + l.ink.w / 2);
  const spread = a => Math.max(...a) - Math.min(...a);
  const center = n > 1 && spread(xs) > p.sizePx * 0.6 && spread(cs) < spread(xs) * 0.5;
  const left = center ? p.ink.x : Math.min(...p.lines.map(l => l.originX));
  const widthPx = p.ink.w + Math.abs(p.spacingPx || 0) * 2 + p.sizePx * 0.6;
  const ptOf = r => +Math.max(4, r.sizePx * ptPerPx).toFixed(1);
  const mixed = p.lines.some(l => runsOf(l).length > 1);
  let text;
  if (!mixed && n === 1) text = p.lines[0].text;
  else {
    text = [];
    p.lines.forEach((l, li) => {
      const rs = runsOf(l);
      rs.forEach((r, ri) => text.push({ text: r.text, options: { fontFace: r.face, fontSize: ptOf(r), color: r.fg, bold: r.bold, italic: !!r.italic, breakLine: ri === rs.length - 1 && li < n - 1 } }));
    });
  }
  slide.addText(text, {
    x: ox + left * inPerPx, y: oy + topPt / 72, w: widthPx * inPerPx, h: heightPt / 72,
    fontFace: p.face, fontSize: +sizePt.toFixed(1), color: p.fg, bold: p.bold, italic: p.italic,
    margin: 0, wrap: false, valign: 'top', align: center ? 'center' : 'left', fit: 'none',
    charSpacing: +Math.max(-3, Math.min(12, (p.spacingPx || 0) * ptPerPx)).toFixed(2), lineSpacingMultiple: +mult.toFixed(3),
  });
  void k;
}
