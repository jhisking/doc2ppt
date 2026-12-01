// 배경/글자 색 분석, 글자 픽셀만 골라 지우기, 표 선(격자) 검출
export const hex = (r, g, b) => [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase();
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
  if (R.length < 8) { br = d[0]; bg = d[1]; bb = d[2]; } else { br = median(R); bg = median(G); bb = median(B); }
  const px = [];
  const ix0 = Math.max(0, Math.floor(bx0)), iy0 = Math.max(0, Math.floor(by0));
  const ix1 = Math.min(w, Math.ceil(bx1)), iy1 = Math.min(h, Math.ceil(by1));
  for (let y = iy0; y < iy1; y++) for (let x = ix0; x < ix1; x++) {
    const i = (y * w + x) * 4;
    px.push([Math.abs(d[i] - br) + Math.abs(d[i + 1] - bg) + Math.abs(d[i + 2] - bb), d[i], d[i + 1], d[i + 2]]);
  }
  if (!px.length) return { bg: hex(br, bg, bb), fg: '000000', ink: 0 };
  px.sort((a, b) => b[0] - a[0]);
  const n = Math.max(3, Math.round(px.length * 0.03));
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < n; i++) { r += px[i][1]; g += px[i][2]; b += px[i][3]; }
  const maxDist = px[0][0];
  const ink = px.filter(p => p[0] > maxDist * 0.5).length / px.length;
  let fg = hex(r / n, g / n, b / n);
  if (maxDist < 60) fg = (br + bg + bb) / 3 > 128 ? '000000' : 'FFFFFF';
  return { bg: hex(br, bg, bb), fg, ink };
}

/** 박스 안에서 배경과 다른 픽셀(글자)만 배경색으로 덮는다. 표 선(grid)은 보존. */
export function eraseInk(ctx, box, bgHex, W, H, grid = null) {
  const x0 = Math.max(0, Math.floor(box.x) - 1), y0 = Math.max(0, Math.floor(box.y) - 1);
  const x1 = Math.min(W, Math.ceil(box.x + box.w) + 1), y1 = Math.min(H, Math.ceil(box.y + box.h) + 1);
  const w = x1 - x0, h = y1 - y0; if (w < 1 || h < 1) return;
  const im = ctx.getImageData(x0, y0, w, h), d = im.data;
  const br = parseInt(bgHex.slice(0, 2), 16), bg = parseInt(bgHex.slice(2, 4), 16), bb = parseInt(bgHex.slice(4, 6), 16);
  const mark = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (grid && grid[(y0 + y) * W + x0 + x]) continue;
    const i = (y * w + x) * 4;
    if (Math.abs(d[i] - br) + Math.abs(d[i + 1] - bg) + Math.abs(d[i + 2] - bb) > 36) mark[y * w + x] = 1;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let on = mark[y * w + x];
    if (!on) for (let dy = -1; dy <= 1 && !on; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w && mark[yy * w + xx]) { on = 1; break; } }
    if (!on) continue;
    if (grid && grid[(y0 + y) * W + x0 + x]) continue;
    const i = (y * w + x) * 4; d[i] = br; d[i + 1] = bg; d[i + 2] = bb; d[i + 3] = 255;
  }
  ctx.putImageData(im, x0, y0);
}

/** 표/칸막이 선 검출: 긴 세로·가로 경계(명암 단차)가 이어진 픽셀 = 1 */
export function detectGrid(ctx, W, H, minV = 26, minH = 45) {
  const d = ctx.getImageData(0, 0, W, H).data;
  const L = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) L[i] = (d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114) | 0;
  const grid = new Uint8Array(W * H), T = 14;
  const mark = (fn, len, n) => { for (let k = 0; k < len; k++) fn(k); void n; };
  for (let x = 1; x < W - 1; x++) {
    let run = 0, gap = 0, start = 0;
    for (let y = 0; y <= H; y++) {
      const e = y < H && Math.abs(L[y * W + x + 1] - L[y * W + x - 1]) >= T;
      if (e) { if (!run) start = y; run++; gap = 0; }
      else if (run) { gap++; if (gap > 1 || y === H) { const len = run; if (len >= minV) mark(k => { const yy = start + k; grid[yy * W + x] = 1; }, len); run = 0; } }
    }
  }
  for (let y = 1; y < H - 1; y++) {
    let run = 0, gap = 0, start = 0;
    for (let x = 0; x <= W; x++) {
      const e = x < W && Math.abs(L[(y + 1) * W + x] - L[(y - 1) * W + x]) >= T;
      if (e) { if (!run) start = x; run++; gap = 0; }
      else if (run) { gap++; if (gap > 1 || x === W) { const len = run; if (len >= minH) mark(k => { const xx = start + k; grid[y * W + xx] = 1; }, len); run = 0; } }
    }
  }
  return grid;
}
