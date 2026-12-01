// 시각적 글꼴 매칭: 원본 글자 이미지와 설치된 후보 글꼴로 그린 글자를 비교해 가장 비슷한(IoU 최대) 글꼴을 고른다.
const LATIN = [
  ['Arial', 'sans'], ['Verdana', 'sans'], ['Calibri', 'sans'], ['Segoe UI', 'sans'], ['Tahoma', 'sans'], ['Trebuchet MS', 'sans'],
  ['Times New Roman', 'serif'], ['Georgia', 'serif'], ['Cambria', 'serif'], ['Palatino Linotype', 'serif'],
  ['Courier New', 'mono'], ['Consolas', 'mono'],
];
const KOREAN = [
  ['Malgun Gothic', 'sans'], ['Apple SD Gothic Neo', 'sans'], ['NanumGothic', 'sans'], ['Gulim', 'sans'], ['Dotum', 'sans'],
  ['Batang', 'serif'], ['NanumMyeongjo', 'serif'], ['Gungsuh', 'serif'], ['Apple Myungjo', 'serif'],
];
const probe = document.createElement('canvas').getContext('2d');
const installedCache = {};
function installed(name, korean) {
  if (name in installedCache) return installedCache[name];
  const s = korean ? '한글한국어가나다' : 'mmmmmmmmmmlliWwiI0O';
  const w = f => { probe.font = `72px ${f}`; return probe.measureText(s).width; };
  const a = w(`"${name}", monospace`), b = w(`"${name}", serif`), c = w(`"${name}", sans-serif`);
  return (installedCache[name] = Math.abs(a - b) < 0.01 && Math.abs(b - c) < 0.01);
}
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const GW = 192; // 비교 해상도(가로 기준 최대)

function maskOf(ctx, box, bgHex) {
  // 원본 줄 영역 → 잉크 마스크(타이트 박스로 자름)
  const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
  const w = Math.max(2, Math.ceil(box.w)), h = Math.max(2, Math.ceil(box.h));
  const d = ctx.getImageData(x, y, w, h).data;
  const br = parseInt(bgHex.slice(0, 2), 16), bg = parseInt(bgHex.slice(2, 4), 16), bb = parseInt(bgHex.slice(4, 6), 16);
  const dist = new Float32Array(w * h); let mx = 0;
  for (let i = 0; i < w * h; i++) { const v = Math.abs(d[i * 4] - br) + Math.abs(d[i * 4 + 1] - bg) + Math.abs(d[i * 4 + 2] - bb); dist[i] = v; if (v > mx) mx = v; }
  if (mx < 60) return null;
  const th = mx * 0.45; let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) if (dist[yy * w + xx] > th) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
  if (x1 < x0 || y1 < y0) return null;
  const tw = x1 - x0 + 1, thh = y1 - y0 + 1;
  const gh = Math.max(8, Math.min(96, Math.round(GW * thh / tw)));
  const m = new Uint8Array(GW * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < GW; gx++) {
    // 박스 평균 후 임계 (축소 시 얇은 획 보존)
    const sx0 = x0 + Math.floor(gx * tw / GW), sx1 = x0 + Math.max(Math.floor((gx + 1) * tw / GW), Math.floor(gx * tw / GW) + 1);
    const sy0 = y0 + Math.floor(gy * thh / gh), sy1 = y0 + Math.max(Math.floor((gy + 1) * thh / gh), Math.floor(gy * thh / gh) + 1);
    let s = 0, n = 0;
    for (let yy = sy0; yy < sy1 && yy < h; yy++) for (let xx = sx0; xx < sx1 && xx < w; xx++) { s += dist[yy * w + xx] > th ? 1 : 0; n++; }
    m[gy * GW + gx] = n && s / n >= 0.35 ? 1 : 0;
  }
  return { m, gh, ratio: tw / thh };
}
const rc = document.createElement('canvas'); rc.width = GW;
function renderMask(text, name, weight, gh) {
  rc.height = gh; const c = rc.getContext('2d', { willReadFrequently: true });
  c.clearRect(0, 0, GW, gh); c.fillStyle = '#000'; c.textBaseline = 'alphabetic';
  c.font = `${weight} 100px "${name}"`; const t = c.measureText(text);
  const asc = t.actualBoundingBoxAscent, desc = t.actualBoundingBoxDescent, left = t.actualBoundingBoxLeft, right = t.actualBoundingBoxRight;
  const inkW = left + right, inkH = asc + desc; if (inkW < 1 || inkH < 1) return null;
  const sx = GW / inkW, sy = gh / inkH;
  c.save(); c.scale(sx, sy); c.fillText(text, left, asc); c.restore();
  const d = c.getImageData(0, 0, GW, gh).data, m = new Uint8Array(GW * gh);
  for (let i = 0; i < GW * gh; i++) m[i] = d[i * 4 + 3] > 110 ? 1 : 0;
  return m;
}
function iou(a, b) {
  let i = 0, u = 0;
  for (let k = 0; k < a.length; k++) { const x = a[k], y = b[k]; if (x & y) i++; if (x | y) u++; }
  return u ? i / u : 0;
}
/** @returns {{face:string, kind:string, bold:boolean, score:number}|null} */
export function bestVisualFont(ctx, box, bgHex, text) {
  const t = text.length > 40 ? text.slice(0, 40) : text; // 앞부분만으로 비교(속도)
  const src = maskOf(ctx, box, bgHex); if (!src) return null;
  // 앞부분만 비교할 때는 마스크 전체 폭과 비율이 달라지므로 전체 텍스트가 짧을 때만 사용
  const useText = text.length > 40 ? text : t;
  const cands = (HANGUL.test(text) ? KOREAN : LATIN).filter(([n]) => installed(n, HANGUL.test(text)));
  const fill = m => { let n = 0; for (let i = 0; i < m.length; i++) n += m[i]; return n / m.length; };
  const sf = fill(src.m);
  let best = null;
  for (const [name, kind] of cands) {
    const mr = renderMask(useText, name, 'normal', src.gh), mb = renderMask(useText, name, 'bold', src.gh);
    if (!mr || !mb) continue;
    const sr = iou(src.m, mr), sb = iou(src.m, mb);
    const s = Math.max(sr, sb);
    if (!best || s > best.score) {
      // 굵기: 잉크 비율이 어느 쪽에 더 가까운지 + IoU
      const bold = Math.abs(sf - fill(mb)) + (1 - sb) * 0.15 < Math.abs(sf - fill(mr)) + (1 - sr) * 0.15;
      best = { face: name, kind, bold, score: s };
    }
  }
  return best;
}
