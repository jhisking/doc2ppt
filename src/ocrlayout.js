// OCR + 레이아웃 분석: 작은 글자도 인식되도록 확대·대비 보정 후, 단어를 셀/문장 단위 세그먼트로 묶는다.
import { createWorker } from 'tesseract.js';

let worker = null, workerLangs = '';
export const BEST = { langPath: 'https://cdn.jsdelivr.net/gh/tesseract-ocr/tessdata_best@4.1.0', gzip: false, cachePath: 'tessdata-best' };
let useBest = false;
export const setBest = v => { useBest = v; };
/** 진행 중인 OCR 작업을 즉시 중단(워커 종료) */
export function cancelOcr() { if (worker) { const w = worker; worker = null; w.terminate().catch(() => {}); } }
/** 진행 중인 약속(Promise)을 중단 신호와 경쟁시킨다 → 워커를 종료해도 영원히 대기하지 않음 */
export const raceAbort = (p, signal) => !signal ? p : new Promise((res, rej) => {
  const err = () => new DOMException('변환이 중단되었습니다', 'AbortError');
  if (signal.aborted) return rej(err());
  const on = () => rej(err()); signal.addEventListener('abort', on, { once: true });
  p.then(v => { signal.removeEventListener('abort', on); res(v); }, e => { signal.removeEventListener('abort', on); rej(e); });
});
export const aborted = s => { if (s?.aborted) throw new DOMException('변환이 중단되었습니다', 'AbortError'); };
async function getWorker(langs, onProgress, signal) {
  if (!worker || workerLangs !== langs + useBest) {
    if (worker) await worker.terminate();
    worker = await raceAbort(createWorker(langs.split('+'), useBest ? 3 : 1, { ...(useBest ? BEST : {}), logger: m => onProgress?.(m.status, m.progress ?? 0) }), signal);
    workerLangs = langs + useBest;
  }
  return worker;
}

/** 작은 글자용 전처리: 확대(양질 보간) + 흑백화 + 대비 늘리기 */
export function preprocess(src, scale) {
  const c = document.createElement('canvas');
  c.width = Math.round(src.width * scale); c.height = Math.round(src.height * scale);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, c.width, c.height);
  const im = x.getImageData(0, 0, c.width, c.height), d = im.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = g; hist[g]++; }
  const n = c.width * c.height; let lo = 0, hi = 255, a = 0;
  for (; lo < 255; lo++) { a += hist[lo]; if (a > n * 0.005) break; }
  a = 0; for (; hi > 0; hi--) { a += hist[hi]; if (a > n * 0.2) break; } // 배경(밝은 쪽)을 흰색으로
  hi = Math.max(hi, lo + 40);
  for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, (d[i] - lo) * 255 / (hi - lo))); d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255; }
  x.putImageData(im, 0, 0);
  return c;
}

/** @returns {Promise<Array<{text,x,y,w,h,conf}>>} 원본 캔버스 좌표계의 단어 목록 */
export async function ocrWords(src, langs, { scale = 3, psm = '3', onProgress, signal } = {}) {
  const w = await getWorker(langs, onProgress, signal);
  await raceAbort(w.setParameters({ tessedit_pageseg_mode: String(psm), preserve_interword_spaces: '1', user_defined_dpi: '300' }), signal);
  const img = preprocess(src, scale);
  const { data } = await raceAbort(w.recognize(img, {}, { blocks: true }), signal);
  const words = [];
  const walk = (o) => {
    for (const b of o.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) for (const wd of l.words || []) {
      const t = (wd.text || '').trim(); if (!t) continue;
      words.push({ text: t, x: wd.bbox.x0 / scale, y: wd.bbox.y0 / scale, w: (wd.bbox.x1 - wd.bbox.x0) / scale, h: (wd.bbox.y1 - wd.bbox.y0) / scale, conf: wd.confidence, line: l.text });
    }
  };
  walk(data);
  return words;
}

/**
 * 단어 → 세그먼트(같은 줄에서 간격이 좁게 이어진 단어 묶음). 표의 셀은 간격이 넓어 자연히 분리된다.
 * 세그먼트 내부 공백은 단어 사이 간격으로 판단.
 */
export function groupSegments(words, isGrid = null) {
  const ws = words.filter(w => w.conf >= 25).sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2));
  // 1) 세로 중심이 겹치는 단어끼리 같은 줄
  const rows = [];
  for (const w of ws) {
    const cy = w.y + w.h / 2;
    const r = rows.find(r => Math.abs(r.cy - cy) < Math.min(r.h, w.h) * 0.55);
    if (r) { r.items.push(w); r.cy = (r.cy * (r.items.length - 1) + cy) / r.items.length; r.h = Math.max(r.h * 0.5, w.h) ; }
    else rows.push({ cy, h: w.h, items: [w] });
  }
  const segs = [];
  for (const r of rows) {
    r.items.sort((a, b) => a.x - b.x);
    let cur = null;
    for (const w of r.items) {
      const hh = Math.max(w.h, cur ? cur.h : 0);
      const gap = cur ? w.x - (cur.x + cur.w) : 0;
      let cut = false;
      if (cur && isGrid) { const yy = Math.round(w.y + w.h / 2); for (let xx = Math.floor(cur.x + cur.w); xx <= Math.ceil(w.x); xx++) if (isGrid(xx, yy)) { cut = true; break; } }
      if (cur && !cut && gap < hh * 1.1) {                    // 같은 세그먼트
        cur.text += (gap > hh * 0.18 ? ' ' : '') + w.text;
        cur.w = w.x + w.w - cur.x; cur.y = Math.min(cur.y, w.y); cur.h = Math.max(cur.y + cur.h, w.y + w.h) - cur.y;
        cur.conf = Math.min(cur.conf, w.conf); cur.n++;
      } else { if (cur) segs.push(cur); cur = { text: w.text, x: w.x, y: w.y, w: w.w, h: w.h, conf: w.conf, n: 1 }; }
    }
    if (cur) segs.push(cur);
  }
  return segs;
}

/** 세그먼트 한 줄만 잘라 확대 후 단일 행 모드(PSM 7)로 재인식 → 후보 텍스트 */
export async function ocrCrops(src, boxes, langs, { scale = 4, scaleMul = 1, onProgress, signal } = {}) {
  const w = await getWorker(langs, undefined, signal);
  await raceAbort(w.setParameters({ tessedit_pageseg_mode: '7', preserve_interword_spaces: '1', user_defined_dpi: '300' }), signal);
  const out = [];
  for (let i = 0; i < boxes.length; i++) {
    aborted(signal);
    const b = boxes[i], pad = Math.max(3, Math.round(b.h * 0.35));
    const x = Math.max(0, Math.floor(b.x - pad)), y = Math.max(0, Math.floor(b.y - pad));
    const cw = Math.min(src.width - x, Math.ceil(b.w + pad * 2)), ch = Math.min(src.height - y, Math.ceil(b.h + pad * 2));
    const crop = document.createElement('canvas'); crop.width = cw; crop.height = ch;
    crop.getContext('2d').drawImage(src, x, y, cw, ch, 0, 0, cw, ch);
    const s = Math.max(2, Math.min(10, Math.round(64 / Math.max(8, b.h) * scaleMul)));
    let text = '';
    try { const { data } = await raceAbort(w.recognize(preprocess(crop, s), {}), signal); text = (data.text || '').replace(/\s+/g, ' ').trim(); } catch (e) { aborted(signal); /* 그 외 오류는 건너뜀 */ }
    out.push(text);
    if (i % 8 === 0) onProgress?.(i / boxes.length);
  }
  return out;
}
