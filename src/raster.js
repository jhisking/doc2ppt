// 이미지(사진·스캔)의 글자를 "검증된" 텍스트 상자로 바꾸는 파이프라인
//  1) 여러 설정으로 OCR(확대/전처리, PSM 3·6·11) → 단어
//  2) 표 선 검출 → 셀 단위 세그먼트로 분할
//  3) 세그먼트마다 후보 텍스트(여러 OCR 결과)×글꼴×굵기를 직접 그려 원본과 비교 → 가장 일치하는 조합 선택
//  4) 일치도가 낮으면 변환하지 않고 원본 픽셀로 남김 (쓰레기 글자 방지)
//  5) 채택된 글자 픽셀만 배경에서 지움 (표 선은 보존)
import { ocrWords, groupSegments, ocrCrops, aborted } from './ocrlayout.js';
import { analyzeBox, eraseInk, detectGrid } from './color.js';
import { fitText } from './fontmatch.js';

const overlap = (a, b) => {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return 0;
  const i = (x1 - x0) * (y1 - y0); return i / Math.min(a.w * a.h, b.w * b.h);
};
/** 자주 틀리는 패턴의 교정 후보 (최종 선택은 픽셀 비교가 결정) */
function variants(t) {
  const out = [];
  if (/~/.test(t)) { const v = t.replace(/(\d{4})(\d{2})(?!\d)/g, '$1.$2'); if (v !== t) out.push(v); }
  const v2 = t.replace(/\s+/g, ' ').replace(/\s*([~])\s*/g, '$1'); if (v2 !== t) out.push(v2);
  return out;
}
export const ACCEPT = 0.28;
export const ACCEPT_CLEAN = 0.27; // 이 점수 미만이면 원본 픽셀 유지

export async function rasterToLines(canvas, langs, log = () => {}, { noGrid = false, segments = null, signal = null } = {}) {
  const W = canvas.width, H = canvas.height, ctx = canvas.getContext('2d', { willReadFrequently: true });
  const grid = noGrid ? new Uint8Array(W * H) : detectGrid(ctx, W, H);
  const isGrid = (x, y) => x >= 0 && y >= 0 && x < W && y < H && grid[y * W + x] === 1;
  let base;
  if (segments) {
    // 깨끗한 글자 레이어: 글자 윤곽 덩어리 자체가 줄/칸 경계
    base = segments.map(s => ({ ...s, conf: 90, n: 1, cands: new Set(s.cands || []) }));
  } else {
    const scale = Math.max(1, Math.min(4, Math.round(2400 / Math.max(W, H))));
    const cfgs = [{ scale, psm: '3' }, { scale, psm: '6' }, { scale, psm: '11' }];
    const runs = [];
    for (let i = 0; i < cfgs.length; i++) {
      aborted(signal);
      log(`글자 인식 ${i + 1}/${cfgs.length} (확대 ${scale}배, 모드 ${cfgs[i].psm})`, i / cfgs.length);
      runs.push(groupSegments(await ocrWords(canvas, langs, { ...cfgs[i], signal }), isGrid));
    }
    // 기본 세그먼트 = 가장 많이 찾은 실행 + 다른 실행에서만 보이는 영역
    runs.sort((a, b) => b.length - a.length);
    base = runs[0].map(s => ({ ...s, cands: new Set([s.text]) }));
    for (const run of runs.slice(1)) for (const s of run) {
      const hit = base.filter(b => overlap(b, s) > 0.5);
      if (hit.length === 1 && overlap(hit[0], s) > 0.7 && Math.abs(hit[0].w - s.w) < Math.max(hit[0].w, s.w) * 0.35) hit[0].cands.add(s.text);
      else if (!hit.length) base.push({ ...s, cands: new Set([s.text]) });
    }
  }

  const addCands = (seg, texts) => {
    for (const t of texts) if (t) { seg.cands.add(t); for (const v of variants(t)) seg.cands.add(v); }
    // 점(.)은 픽셀 비교로 구분이 어려우므로, 기간 표기(YYYY.MM~YYYY.MM)가 가능하면 점 있는 형태를 우선
    if ([...seg.cands].some(t => /~/.test(t) && /\d{4}\.\d{2}/.test(t))) for (const t of [...seg.cands]) if (/~/.test(t) && /\d{6}/.test(t)) seg.cands.delete(t);
  };
  base.forEach(b => addCands(b, [...b.cands]));

  log('후보 글꼴·텍스트 비교 검증 중', 0.5);
  const fits = [];
  for (const seg of base) {
    const box = { x: seg.x - 1, y: seg.y - 1, w: seg.w + 2, h: seg.h + 2 };
    fits.push({ seg, box, col: analyzeBox(ctx, box, W, H), fit: null });
  }
  const refit = f => { f.fit = fitText(ctx, f.box, f.col.bg, [...f.seg.cands], { grid, W }); };
  fits.forEach(refit);
  // 단계적 재인식: 일치가 낮은 세그먼트만 한 줄씩 잘라 재인식(속도 절약), 그래도 낮으면 다른 배율로 한 번 더
  const stages = segments ? [[2, 1, '줄 단위 재인식'], [0.5, 1.6, '확대 재인식'], [0.5, 0.7, '축소 재인식']] : [[0.5, 1, '줄 단위 재인식'], [0.36, 1.6, '확대 재인식']];
  for (const [thr, mul, label] of stages) {
    const weak = fits.filter(f => !f.fit || (f.fit.score < thr && !(f.seg.trusted && f.fit.score >= 0.4)));
    if (!weak.length) continue;
    log(`${label} (${weak.length}곳)`, 0.6);
    aborted(signal);
    const texts = await ocrCrops(canvas, weak.map(f => f.seg), langs, { scaleMul: mul, signal });
    weak.forEach((f, i) => { addCands(f.seg, [texts[i]]); refit(f); });
  }
  const live = fits.filter(f => f.fit);
  // 문서 전체에서 가장 흔한 글꼴 = 우세 글꼴. 쓰레기 글자에 맞춰 이상한 글꼴이 뽑히는 것을 막기 위해 우세 글꼴을 기본으로 사용
  const tally = {};
  const anyKo = live.some(f => /[가-힯]/.test(f.fit.text));
  for (const f of live) if (f.fit.score > 0.3 && (!anyKo || /[가-힯]/.test(f.fit.text))) tally[f.fit.face] = (tally[f.fit.face] || 0) + f.fit.score;
  const domFace = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const choose = f => {
    const texts = [...f.seg.cands];
    if (f.seg.trusted && f.seg.cands.size) {
      const tt = [...f.seg.cands][0];   // 템플릿 매칭 결과가 첫 번째 후보
      const tf = fitText(ctx, f.box, f.col.bg, [tt], { grid, W, only: domFace || undefined });
      if (tf && tf.score >= f.fit.score - 0.08) return tf;
    }
    if (!domFace) return f.fit;
    const dom = fitText(ctx, f.box, f.col.bg, texts, { grid, W, only: domFace });
    if (!dom) return f.fit;
    const longText = texts.some(t => t.replace(/\s/g, '').length >= 4);
    return longText && f.fit.score > dom.score + 0.15 ? f.fit : dom;
  };
  const lines = [];
  let sum = 0, nAcc = 0;
  for (const f of live) {
    const fit = choose(f);
    if (!fit || fit.score < (segments ? ACCEPT_CLEAN : ACCEPT)) continue;
    const core = fit.text.replace(/\s/g, '');
    if (/^[^0-9A-Za-z가-힣ぁ-ヿ一-鿿]{1,2}$/.test(core)) continue;   // 기호·구두점만 있는 조각(아이콘 오인식)은 글자로 보지 않음
    if (core.length === 1 && (!/[0-9가-힣]/.test(core) || fit.score < 0.6)) continue;
    nAcc++; sum += fit.score;
    lines.push({
      text: fit.text, face: fit.face, kind: fit.kind, bold: fit.bold, italic: false, fg: f.col.fg, bg: f.col.bg,
      originX: fit.originX, baselineY: fit.baselineY, sizePx: fit.sizePx, spacingPx: fit.spacingPx,
      ink: fit.ink, score: fit.score, raster: true,
    });
  }
  return { lines, grid, total: base.length, accepted: nAcc, meanScore: nAcc ? sum / nAcc : 0, debug: fits.map(f => ({ x: f.seg.x | 0, y: f.seg.y | 0, w: f.seg.w | 0, h: f.seg.h | 0, cands: [...f.seg.cands], score: f.fit && +f.fit.score.toFixed(2), text: f.fit && f.fit.text, iou: f.fit && +f.fit.iou.toFixed(2), asp: f.fit && +f.fit.aspect.toFixed(2) })) };
}

/** 채택된 글자만 배경에서 지움 */
export function eraseAccepted(ctx, lines, W, H, grid) {
  for (const l of lines) {
    const p = 1;
    eraseInk(ctx, { x: l.ink.x - p, y: l.ink.y - p, w: l.ink.w + p * 2, h: l.ink.h + p * 2 }, l.bg, W, H, grid);
  }
}
