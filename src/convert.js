// 이미지 / PDF → 편집 가능한 PPTX 변환 엔진 (전부 브라우저 안에서 실행)
import PptxGenJS from 'pptxgenjs';
import { createWorker } from 'tesseract.js';
import { openPdf, renderPage, pdfjsLib } from './pdfjs.js';
import { matchFont, cleanName, styleFromName } from './fonts.js';
import { bestVisualFont } from './fontmatch.js';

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

/* ---------- 색상 분석 ---------- */
const hex = (r, g, b) => [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
const median = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1] ?? 0; };

/** 박스 주변 링의 중앙값 = 배경색, 박스 안에서 배경과 가장 먼 픽셀들의 평균 = 글자색 */
export function analyzeBox(ctx, box, W, H) {
  const pad = Math.max(2, Math.round(box.h * 0.25));
  const x0 = Math.max(0, Math.floor(box.x - pad)), y0 = Math.max(0, Math.floor(box.y - pad));
  const x1 = Math.min(W, Math.ceil(box.x + box.w + pad)), y1 = Math.min(H, Math.ceil(box.y + box.h + pad));
  const w = x1 - x0, h = y1 - y0;
  if (w < 2 || h < 2) return { bg: 'FFFFFF', fg: '000000', ink: 0 };
  const d = ctx.getImageData(x0, y0, w, h).data;
  const bx0 = box.x - x0, by0 = box.y - y0, bx1 = bx0 + box.w, by1 = by0 + box.h;
  const R = [], G = [], B = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x >= bx0 && x < bx1 && y >= by0 && y < by1) continue; // 링만
    const i = (y * w + x) * 4; R.push(d[i]); G.push(d[i + 1]); B.push(d[i + 2]);
  }
  let br, bg, bb;
  if (R.length < 8) { // 링이 없으면 박스 가장자리 사용
    br = d[0]; bg = d[1]; bb = d[2];
  } else { br = median(R); bg = median(G); bb = median(B); }
  const px = [];
  const ix0 = Math.max(0, Math.floor(bx0)), iy0 = Math.max(0, Math.floor(by0));
  const ix1 = Math.min(w, Math.ceil(bx1)), iy1 = Math.min(h, Math.ceil(by1));
  for (let y = iy0; y < iy1; y++) for (let x = ix0; x < ix1; x++) {
    const i = (y * w + x) * 4;
    const dist = Math.abs(d[i] - br) + Math.abs(d[i + 1] - bg) + Math.abs(d[i + 2] - bb);
    px.push([dist, d[i], d[i + 1], d[i + 2]]);
  }
  if (!px.length) return { bg: hex(br, bg, bb), fg: '000000', ink: 0 };
  px.sort((a, b) => b[0] - a[0]);
  const n = Math.max(3, Math.round(px.length * 0.03));
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < n; i++) { r += px[i][1]; g += px[i][2]; b += px[i][3]; }
  const maxDist = px[0][0];
  const ink = px.filter(p => p[0] > maxDist * 0.5).length / px.length; // 획 밀도 → 굵기 추정
  let fg = hex(r / n, g / n, b / n);
  if (maxDist < 60) fg = (br + bg + bb) / 3 > 128 ? '000000' : 'FFFFFF'; // 대비가 약하면 안전한 색
  return { bg: hex(br, bg, bb), fg, ink };
}

/** 글자 영역을 배경색으로 지워 "글자 없는 배경 이미지" 생성 */
export function eraseText(ctx, items, W, H) {
  for (const it of items) {
    const p = Math.max(1, Math.round(it.h * 0.08));
    ctx.fillStyle = '#' + it.bg;
    ctx.fillRect(Math.floor(it.x - p), Math.floor(it.y - p), Math.ceil(it.w + p * 2), Math.ceil(it.h + p * 2));
  }
}

/* ---------- OCR ---------- */
let worker = null, workerLangs = '';
export async function ocr(canvas, langs, onProgress) {
  if (!worker || workerLangs !== langs) {
    if (worker) await worker.terminate();
    worker = await createWorker(langs.split('+'), 1, {
      logger: m => onProgress?.(m.status, m.progress ?? 0),
    });
    workerLangs = langs;
  }
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const lines = [];
  for (const blk of data.blocks || []) for (const par of blk.paragraphs || []) for (const ln of par.lines || []) {
    const words = (ln.words || []).filter(w => w.text.trim() && w.confidence > 30);
    if (!words.length) continue;
    let text = (ln.text || words.map(w => w.text).join(' ')).replace(/\s+/g, ' ');
    text = text.trim();
    if (!text) continue;
    const syms = words.flatMap(w => w.symbols || []);
    const frac = k => syms.length ? syms.filter(s => s[k]).length / syms.length : 0;
    const x = Math.min(...words.map(w => w.bbox.x0)), y = Math.min(...words.map(w => w.bbox.y0));
    const x1 = Math.max(...words.map(w => w.bbox.x1)), y1 = Math.max(...words.map(w => w.bbox.y1));
    lines.push({
      text, x, y, w: x1 - x, h: y1 - y,
      bold: frac('is_bold') > 0.5, italic: frac('is_italic') > 0.5,
      fontName: words[0].font_name || '',
      conf: ln.confidence,
    });
  }
  return lines;
}

/* ---------- PDF → 줄 단위 텍스트(원본 글꼴 정보 포함) ---------- */
export async function pdfPageLines(page, viewport, doc) {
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
    if (!it.str || !it.str.trim() && it.str.length === 0) continue;
    const m = pdfjsLib.Util.transform(viewport.transform, it.transform);
    const size = Math.hypot(m[2], m[3]);           // 화면(px) 기준 글자 크기
    const rot = Math.atan2(m[1], m[0]);
    if (Math.abs(rot) > 0.05) continue;            // 회전 텍스트는 배경에 남김
    const f = await getFont(it.fontName);
    items.push({ str: it.str, x: m[4], base: m[5], w: it.width * viewport.scale, size, f });
  }
  // 같은 기준선 + 같은 글꼴 + 가까운 항목을 한 줄로 병합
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
    const raw = r.f.real || r.f.css;
    const st = styleFromName(raw);
    return {
      text: r.str.replace(/\s+$/, ''),
      x: r.x, y: r.base - r.size * 0.88, w: r.w, h: r.size * 1.15, size: r.size, base: r.base,
      bold: st.bold || r.f.bold, italic: st.italic || r.f.italic,
      fontName: cleanName(raw) || raw, cssKind: /serif/.test(r.f.css) && !/sans/.test(r.f.css) ? 'serif' : /mono/.test(r.f.css) ? 'mono' : null,
    };
  });
}

/* ---------- 텍스트 폭 측정으로 자간 보정 ---------- */
const mctx = document.createElement('canvas').getContext('2d');
function charSpacingFor(text, face, bold, italic, sizePt, targetPt) {
  mctx.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}100px "${face}", sans-serif`;
  const natural = mctx.measureText(text).width * sizePt / 100;
  const n = [...text].length;
  if (n < 2) return 0;
  const cs = (targetPt - natural) / (n - 1);
  return Math.max(-1.5, Math.min(6, +cs.toFixed(2)));
}

/* ---------- 메인: 소스(이미지/PDF) → 페이지 모델 → PPTX ---------- */
/**
 * @param {File[]} files  이미지 또는 PDF
 * @param {{langs:string, mode:'auto'|'ocr', erase:boolean, onProgress:(msg:string,p:number)=>void, preview:(canvas,i)=>void}} opt
 */
export async function convertFiles(files, opt) {
  const pages = []; // {canvas(배경), widthIn, lines:[...], bg}
  const log = opt.onProgress || (() => {});
  let fileIdx = 0;
  for (const file of files) {
    fileIdx++;
    const tag = `[${fileIdx}/${files.length}] ${file.name}`;
    if (/pdf$/i.test(file.type) || /\.pdf$/i.test(file.name)) {
      const doc = await openPdf(new Uint8Array(await file.arrayBuffer()));
      for (let p = 1; p <= doc.numPages; p++) {
        log(`${tag} - PDF ${p}/${doc.numPages}쪽 분석`, 0);
        const page = await doc.getPage(p);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(3, MAX_SIDE / Math.max(base.width, base.height));
        const canvas = document.createElement('canvas');
        const vp = await renderPage(page, scale, canvas);
        let lines = opt.mode === 'ocr' ? [] : await pdfPageLines(page, vp, doc);
        let source = 'PDF 텍스트';
        const chars = lines.reduce((s, l) => s + l.text.length, 0);
        if (chars < 5) { // 스캔본 → OCR
          source = 'OCR';
          lines = await ocr(canvas, opt.langs, (s, pr) => log(`${tag} - ${p}쪽 OCR: ${s}`, pr));
        }
        pages.push({ canvas, widthIn: base.width / 72, heightIn: base.height / 72, lines, source, pxPerIn: canvas.width / (base.width / 72) });
        page.cleanup();
      }
    } else {
      log(`${tag} - 이미지 불러오는 중`, 0);
      const canvas = await fileToCanvas(file);
      const lines = await ocr(canvas, opt.langs, (s, pr) => log(`${tag} - OCR: ${s}`, pr));
      // 슬라이드 폭 13.333in 기준
      const widthIn = 13.333, heightIn = widthIn * canvas.height / canvas.width;
      pages.push({ canvas, widthIn, heightIn, lines, source: 'OCR', pxPerIn: canvas.width / widthIn });
    }
  }

  // 글자 스타일/색 분석 + 배경에서 글자 제거
  const fontReport = new Map();
  pages.forEach((pg, i) => {
    log(`${i + 1}/${pages.length}쪽 글꼴·색상 분석`, i / pages.length);
    const ctx = pg.canvas.getContext('2d', { willReadFrequently: true });
    const W = pg.canvas.width, H = pg.canvas.height;
    for (const ln of pg.lines) {
      Object.assign(ln, analyzeBox(ctx, ln, W, H));
      const ptPerPx = 72 / pg.pxPerIn;
      if (ln.size) ln.sizePt = ln.size * ptPerPx;
      else {
        // OCR: 줄 높이 ≈ 글자 높이(ascender~descender) → 폰트 크기 ≈ 높이 / 1.0 ~ 1.15
        const hasDesc = /[gjpqyQ,;()]|[ㄱ-힯]/.test(ln.text);
        ln.sizePt = ln.h * ptPerPx / (hasDesc ? 1.12 : 0.95);
      }
      const m = matchFont(ln.fontName, ln.text, { kind: ln.cssKind });
      ln.face = m.face; ln.kind = m.kind;
      // 이미지(OCR)이거나 이름으로 못 찾은 글꼴 → 글자 모양을 직접 비교해 가장 비슷한 글꼴 선택
      if ((!ln.size || !m.known) && ln.text.replace(/\s/g, '').length >= 2) {
        const vf = bestVisualFont(ctx, ln, ln.bg, ln.text);
        if (vf && vf.score > 0.2) { ln.face = vf.face; ln.kind = vf.kind; ln.bold = vf.bold || (ln.size ? ln.bold : false); ln.vscore = vf.score; }
      }
      if (!ln.size) { // OCR: 선택한 글꼴로 폭을 맞춰 크기 역산 (높이 기반 추정보다 정확)
        mctx.font = `${ln.italic ? 'italic ' : ''}${ln.bold ? 'bold ' : ''}100px "${ln.face}", sans-serif`;
        const nat = mctx.measureText(ln.text).width;
        if (nat > 0) { const est = (ln.w * ptPerPx) / nat * 100; if (est > ln.sizePt * 0.6 && est < ln.sizePt * 1.6) ln.sizePt = est; }
      }
      const key = `${ln.fontName || '(알 수 없음)'} → ${m.face}`;
      fontReport.set(key, (fontReport.get(key) || 0) + 1);
    }
    if (opt.erase !== false) eraseText(ctx, pg.lines, W, H);
    opt.preview?.(pg.canvas, i);
  });

  const blob = await buildPptx(pages, opt);
  return { blob, pages: pages.length, lines: pages.reduce((s, p) => s + p.lines.length, 0), fonts: [...fontReport].map(([k, v]) => ({ k, v })) };
}

async function buildPptx(pages, opt) {
  const pptx = new PptxGenJS();
  pptx.title = 'Converted by doc2ppt';
  const first = pages[0];
  pptx.defineLayout({ name: 'SRC', width: first.widthIn, height: first.heightIn });
  pptx.layout = 'SRC';
  for (const pg of pages) {
    const slide = pptx.addSlide();
    // 슬라이드 크기가 페이지마다 다를 수 있으므로 첫 페이지 크기에 맞춰 contain
    const k = Math.min(first.widthIn / pg.widthIn, first.heightIn / pg.heightIn);
    const ox = (first.widthIn - pg.widthIn * k) / 2, oy = (first.heightIn - pg.heightIn * k) / 2;
    const bgData = pg.canvas.toDataURL('image/jpeg', 0.88);
    slide.addImage({ data: bgData, x: ox, y: oy, w: pg.widthIn * k, h: pg.heightIn * k });
    const inPerPx = 1 / pg.pxPerIn;
    for (const ln of pg.lines) {
      const sizePt = Math.max(4, ln.sizePt * k);
      const wIn = ln.w * inPerPx * k;
      const cs = charSpacingFor(ln.text, ln.face, ln.bold, ln.italic, sizePt, wIn * 72);
      const hIn = sizePt * 1.25 / 72;
      const topIn = ln.base != null ? (ln.base * inPerPx * k) - sizePt * 0.92 / 72 : (ln.y * inPerPx * k) - (hIn - ln.h * inPerPx * k) / 2;
      slide.addText(ln.text, {
        x: ox + ln.x * inPerPx * k, y: oy + topIn, w: wIn + 0.15, h: hIn,
        fontFace: ln.face, fontSize: +sizePt.toFixed(1), color: ln.fg, bold: ln.bold, italic: ln.italic,
        margin: 0, wrap: false, valign: 'top', align: 'left', charSpacing: cs, lineSpacingMultiple: 1,
      });
    }
  }
  return pptx.write({ outputType: 'blob' });
}
