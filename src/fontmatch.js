// 시각적 글꼴 매칭 + 검증: 원본 글자 이미지와 "후보 텍스트 × 설치된 후보 글꼴 × 굵기"로 직접 그려 본 결과를 비교해
// 가장 일치하는 조합을 고른다. 점수가 낮으면 호출 측에서 변환하지 않고 원본 픽셀로 남긴다.
const LATIN = [
  ['Malgun Gothic', 'sans'], ['Arial', 'sans'], ['Verdana', 'sans'], ['Calibri', 'sans'], ['Segoe UI', 'sans'], ['Tahoma', 'sans'], ['Trebuchet MS', 'sans'],
  ['Times New Roman', 'serif'], ['Georgia', 'serif'], ['Cambria', 'serif'], ['Palatino Linotype', 'serif'], ['Batang', 'serif'],
  ['Courier New', 'mono'], ['Consolas', 'mono'],
];
const KOREAN = [
  ['Malgun Gothic', 'sans'], ['Apple SD Gothic Neo', 'sans'], ['NanumGothic', 'sans'], ['Gulim', 'sans'], ['Dotum', 'sans'],
  ['Batang', 'serif'], ['NanumMyeongjo', 'serif'], ['Gungsuh', 'serif'], ['Apple Myungjo', 'serif'],
];
const probe = document.createElement('canvas').getContext('2d');
const installedCache = {};
export function installed(name, korean) {
  if (name in installedCache) return installedCache[name];
  const s = korean ? '한글한국어가나다' : 'mmmmmmmmmmlliWwiI0O';
  const w = f => { probe.font = `72px ${f}`; return probe.measureText(s).width; };
  const a = w(`"${name}", monospace`), b = w(`"${name}", serif`), c = w(`"${name}", sans-serif`);
  return (installedCache[name] = Math.abs(a - b) < 0.01 && Math.abs(b - c) < 0.01);
}
export const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const GW = 192;

/** 글꼴별 100px 기준 지표 (PPT 배치에 사용) */
const metricCache = {};
export function fontMetrics(face, bold) {
  const k = face + '|' + bold;
  if (!metricCache[k]) {
    probe.font = `${bold ? 'bold ' : ''}100px "${face}", sans-serif`;
    const m = probe.measureText('Hg한');
    metricCache[k] = { ascent: (m.fontBoundingBoxAscent ?? 90) / 100, descent: (m.fontBoundingBoxDescent ?? 25) / 100 };
  }
  return metricCache[k];
}

/** 원본 박스 → 잉크 마스크. 타이트 박스(X0,Y0,TW,TH: 원본 픽셀 좌표) 포함 */
export function maskOf(ctx, box, bgHex, grid = null, GWid = 0) {
  const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
  const w = Math.max(2, Math.ceil(box.w)), h = Math.max(2, Math.ceil(box.h));
  const d = ctx.getImageData(x, y, w, h).data;
  const br = parseInt(bgHex.slice(0, 2), 16), bg = parseInt(bgHex.slice(2, 4), 16), bb = parseInt(bgHex.slice(4, 6), 16);
  const dist = new Float32Array(w * h); let mx = 0;
  for (let i = 0; i < w * h; i++) {
    if (grid && grid[(y + ((i / w) | 0)) * GWid + x + (i % w)]) continue; // 표 선은 글자로 보지 않음
    const v = Math.abs(d[i * 4] - br) + Math.abs(d[i * 4 + 1] - bg) + Math.abs(d[i * 4 + 2] - bb); dist[i] = v; if (v > mx) mx = v;
  }
  if (mx < 60) return null;
  const th = mx * 0.45; let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) if (dist[yy * w + xx] > th) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
  if (x1 < x0 || y1 < y0) return null;
  const tw = x1 - x0 + 1, thh = y1 - y0 + 1;
  const gh = Math.max(8, Math.min(96, Math.round(GW * thh / tw)));
  const m = new Uint8Array(GW * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < GW; gx++) {
    const sx0 = x0 + Math.floor(gx * tw / GW), sx1 = x0 + Math.max(Math.floor((gx + 1) * tw / GW), Math.floor(gx * tw / GW) + 1);
    const sy0 = y0 + Math.floor(gy * thh / gh), sy1 = y0 + Math.max(Math.floor((gy + 1) * thh / gh), Math.floor(gy * thh / gh) + 1);
    let s = 0, n = 0;
    for (let yy = sy0; yy < sy1 && yy < h; yy++) for (let xx = sx0; xx < sx1 && xx < w; xx++) { s += dist[yy * w + xx] > th ? 1 : 0; n++; }
    m[gy * GW + gx] = n && s / n >= 0.3 ? 1 : 0;
  }
  return { m, gh, X0: x + x0, Y0: y + y0, TW: tw, TH: thh };
}
const rc = document.createElement('canvas'); rc.width = GW;
export function renderMask(text, name, weight, gh) {
  rc.height = gh; const c = rc.getContext('2d', { willReadFrequently: true });
  c.clearRect(0, 0, GW, gh); c.fillStyle = '#000'; c.textBaseline = 'alphabetic';
  c.font = `${weight} 100px "${name}"`; const t = c.measureText(text);
  const asc = t.actualBoundingBoxAscent, desc = t.actualBoundingBoxDescent, left = t.actualBoundingBoxLeft, right = t.actualBoundingBoxRight;
  const inkW = left + right, inkH = asc + desc; if (inkW < 1 || inkH < 1) return null;
  c.save(); c.scale(GW / inkW, gh / inkH); c.fillText(text, left, asc); c.restore();
  const d = c.getImageData(0, 0, GW, gh).data, m = new Uint8Array(GW * gh);
  for (let i = 0; i < GW * gh; i++) m[i] = d[i * 4 + 3] > 110 ? 1 : 0;
  return { m, inkW, inkH, asc, left };
}
export function iou(a, b) {
  let i = 0, u = 0;
  for (let k = 0; k < a.length; k++) { const x = a[k], y = b[k]; if (x & y) i++; if (x | y) u++; }
  return u ? i / u : 0;
}
const fill = m => { let n = 0; for (let i = 0; i < m.length; i++) n += m[i]; return n / m.length; };

/**
 * 후보 텍스트들 중 원본 잉크와 가장 잘 맞는 (텍스트, 글꼴, 굵기) 선택.
 * @returns {{text,face,kind,bold,score,iou,aspect,sizePx,spacingPx,baselineY,originX,ink}|null}
 */
export function fitText(ctx, box, bgHex, texts, { prefer = null, grid = null, W = 0, only = null } = {}) {
  const src = maskOf(ctx, box, bgHex, grid, W); if (!src) return null;
  const sf = fill(src.m), arO = src.TW / src.TH;
  let best = null;
  for (const text of texts) {
    if (!text || !text.trim()) continue;
    const ko = HANGUL.test(text);
    let list = (ko ? KOREAN : LATIN).filter(([n]) => installed(n, ko || n === 'Malgun Gothic' || n === 'Batang'));
    if (only) { const hit = [...KOREAN, ...LATIN].find(([n]) => n === only); const okFor = !ko || KOREAN.some(([n]) => n === only); if (hit && okFor) list = [hit]; }
    for (const [name, kind] of list) {
      const R = renderMask(text, name, 'normal', src.gh), B = renderMask(text, name, 'bold', src.gh);
      if (!R || !B) continue;
      const sr = iou(src.m, R.m), sb = iou(src.m, B.m);
      const useBold = sb - sr > 0.09 && Math.abs(sf - fill(B.m)) < Math.abs(sf - fill(R.m)); // 굵기는 확실할 때만
      const r = useBold ? B : R, io = useBold ? sb : sr;
      const arC = r.inkW / r.inkH;
      const aspect = Math.abs(Math.log(arC / arO)); // 글자 수가 틀리면 가로세로비가 크게 어긋남
      let score = io - Math.min(0.6, aspect * 0.5);
      if (prefer && prefer.face === name && prefer.bold === useBold) score += 0.03;
      if (!best || score > best.score) {
        const sH = src.TH / r.inkH * 100, sW = src.TW / r.inkW * 100;
        // 높이·폭 기준 크기의 기하평균(±10% 이내) → 극단적인 자간 압축/확대 방지
        const sizePx = Math.max(sH * 0.88, Math.min(sH * 1.1, Math.sqrt(sH * sW)));
        const nGaps = Math.max(1, [...text].length - 1);
        best = {
          text, face: name, kind, bold: useBold, score, iou: io, aspect, sizePx,
          spacingPx: (src.TW - r.inkW * sizePx / 100) / nGaps,
          baselineY: src.Y0 + src.TH / 2 + (r.asc - r.inkH / 2) * sizePx / 100, originX: src.X0 + r.left * sizePx / 100,
          ink: { x: src.X0, y: src.Y0, w: src.TW, h: src.TH },
        };
      }
    }
  }
  return best;
}
