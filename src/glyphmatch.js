// 글자 윤곽(벡터) 덩어리를 설치된 글꼴의 글자 템플릿과 직접 비교해 문자를 식별한다 (OCR보다 정확)
//  - 템플릿: 한글 2350자 + ASCII + 기호를 글꼴별(보통/굵게)로 렌더링해 20x20 / 10x10 벡터로 저장
//  - 줄 안의 조각들을 DP로 1~3개씩 묶어 글자로 만들고, 가장 가까운 템플릿을 고른다
const M = 24, C = 8;                        // 정밀/개략 해상도
const probe = document.createElement('canvas').getContext('2d');

function koreanChars() {
  const td = new TextDecoder('euc-kr'), out = [];
  for (let lead = 0xB0; lead <= 0xC8; lead++) for (let tr = 0xA1; tr <= 0xFE; tr++) {
    const s = td.decode(new Uint8Array([lead, tr]));
    if (s.length === 1 && s >= '가' && s <= '힣') out.push(s);
  }
  return out;
}
const SYMBOLS = '·ㆍ※○●◎◇◆□■△▲▽▼→←↑↓★☆“”‘’…~〈〉《》「」『』【】℃㎡㎏㎞×÷±≤≥≠∞√';
const ASCII = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i));

const dbs = new Map();   // key -> db

/** 잉크 영역을 M×M 평균 해상도로 리샘플 (입력: 알파/잉크값 0..255) */
function resample(get, x0, y0, w, h) {
  const out = new Uint8Array(M * M);
  for (let gy = 0; gy < M; gy++) for (let gx = 0; gx < M; gx++) {
    const xa = x0 + gx * w / M, xb = x0 + (gx + 1) * w / M, ya = y0 + gy * h / M, yb = y0 + (gy + 1) * h / M;
    let s = 0, n = 0;
    for (let y = Math.floor(ya); y < Math.max(Math.ceil(yb), Math.floor(ya) + 1); y++) for (let x = Math.floor(xa); x < Math.max(Math.ceil(xb), Math.floor(xa) + 1); x++) { s += get(x, y); n++; }
    out[gy * M + gx] = n ? s / n : 0;
  }
  return out;
}
function coarse(fine) {
  const out = new Uint8Array(C * C), k = M / C;
  for (let y = 0; y < C; y++) for (let x = 0; x < C; x++) {
    let s = 0; for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) s += fine[(y * k + dy) * M + x * k + dx];
    out[y * C + x] = s / (k * k);
  }
  return out;
}

/** 템플릿 DB 생성 */
export function buildDB(face, bold, chars) {
  const key = `${face}|${bold}|${chars.length}`;
  if (dbs.has(key)) return dbs.get(key);
  const E = 48, CELL = 80, COLS = 30, per = 600;
  const list = [], fine = [], crs = [], ar = [], hRel = [], topRel = [];
  const cv = document.createElement('canvas'), ctx = cv.getContext('2d', { willReadFrequently: true });
  for (let s = 0; s < chars.length; s += per) {
    const part = chars.slice(s, s + per), rows = Math.ceil(part.length / COLS);
    cv.width = COLS * CELL; cv.height = rows * CELL;
    ctx.clearRect(0, 0, cv.width, cv.height); ctx.fillStyle = '#000'; ctx.textBaseline = 'alphabetic';
    ctx.font = `${bold ? 'bold ' : ''}${E}px "${face}"`;
    part.forEach((ch, i) => ctx.fillText(ch, (i % COLS) * CELL + 14, Math.floor(i / COLS) * CELL + 58));
    const img = ctx.getImageData(0, 0, cv.width, cv.height), d = img.data, W = cv.width;
    part.forEach((ch, i) => {
      const cx = (i % COLS) * CELL, cy = Math.floor(i / COLS) * CELL;
      let x0 = CELL, y0 = CELL, x1 = -1, y1 = -1;
      for (let y = 0; y < CELL; y++) for (let x = 0; x < CELL; x++) if (d[((cy + y) * W + cx + x) * 4 + 3] > 100) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < 0) return;
      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      const f = resample((x, y) => d[((cy + y) * W + cx + x) * 4 + 3], x0, y0, w, h);
      list.push(ch); fine.push(f); crs.push(coarse(f)); ar.push(w / h); hRel.push(h / E); topRel.push((58 - y0) / E);
    });
  }
  const n = list.length, F = new Uint8Array(n * M * M), Cc = new Uint8Array(n * C * C);
  fine.forEach((f, i) => F.set(f, i * M * M)); crs.forEach((f, i) => Cc.set(f, i * C * C));
  const db = { face, bold, n, chars: list, F, C: Cc, ar: Float32Array.from(ar), hRel: Float32Array.from(hRel), topRel: Float32Array.from(topRel) };
  dbs.set(key, db); return db;
}
export const koreanSet = () => [...koreanChars(), ...ASCII, ...SYMBOLS];
export const latinSet = () => [...ASCII, ...'·※“”‘’…~'];

export function isInstalled(name, korean) {
  const s = korean ? '한글한국어가나다' : 'mmmmmmmmmmlliWwiI0O';
  const w = f => { probe.font = `72px ${f}`; return probe.measureText(s).width; };
  const a = w(`"${name}", monospace`), b = w(`"${name}", serif`), c = w(`"${name}", sans-serif`);
  return Math.abs(a - b) < 0.01 && Math.abs(b - c) < 0.01;
}

/** 측정 조각(박스, 단위 px) → 특징 */
function features(ctx, box) {
  const x = Math.max(0, Math.floor(box.x) - 1), y = Math.max(0, Math.floor(box.y) - 1);
  const w = Math.min(ctx.canvas.width - x, Math.ceil(box.w) + 2), h = Math.min(ctx.canvas.height - y, Math.ceil(box.h) + 2);
  if (w < 1 || h < 1) return null;
  const d = ctx.getImageData(x, y, w, h).data, ink = (px, py) => 255 - d[(py * w + px) * 4];
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) if (ink(px, py) > 110) { if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py; }
  if (x1 < 0) return null;
  const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
  const f = resample(ink, x0, y0, bw, bh);
  return { fine: f, coarse: coarse(f), ar: bw / bh, w: bw, h: bh, x: x + x0, y: y + y0 };
}

const l1 = (a, ao, b, bo, len) => { let s = 0; for (let i = 0; i < len; i++) s += Math.abs(a[ao + i] - b[bo + i]); return s / (len * 255); };

/** 특징 하나를 DB들에서 최근접 템플릿 후보(상위 K)로 식별 — 같은 모양은 캐시 */
const rawCache = new Map();
function identifyRaw(feat, dbList) {
  let key = dbList.length + ':'; for (let i = 0; i < feat.coarse.length; i++) key += String.fromCharCode(48 + (feat.coarse[i] >> 5));
  key += ':' + Math.round(feat.ar * 8);
  const hit = rawCache.get(key); if (hit) return hit;
  const cands = [];
  for (const db of dbList) {
    const top = [];
    for (let i = 0; i < db.n; i++) {
      const ap = Math.abs(Math.log(feat.ar / db.ar[i]));
      if (ap > 0.9) continue;
      const dc = l1(feat.coarse, 0, db.C, i * C * C, C * C) + ap * 0.05;
      if (top.length < 12 || dc < top[top.length - 1][0]) { top.push([dc, i]); top.sort((a, b) => a[0] - b[0]); if (top.length > 12) top.pop(); }
    }
    for (const [, i] of top) {
      const df = l1(feat.fine, 0, db.F, i * M * M, M * M);
      cands.push({ ch: db.chars[i], d0: df + Math.abs(Math.log(feat.ar / db.ar[i])) * 0.25, db, i });
    }
  }
  cands.sort((a, b) => a.d0 - b.d0);
  const out = cands.slice(0, 16);
  if (rawCache.size > 60000) rawCache.clear();
  rawCache.set(key, out); return out;
}
function identify(feat, dbList, em = 0) {
  let best = null;
  for (const c of identifyRaw(feat, dbList)) {
    let d = c.d0;
    if (em) {
      d += Math.abs(Math.log((feat.h / em) / c.db.hRel[c.i])) * 0.6;   // 줄의 em 크기로 본 글자 높이가 템플릿과 맞아야 함
      if (feat.h >= 0.8 * em && feat.w >= 0.65 * em && c.ch >= '가' && c.ch <= '힣') d -= 0.08;   // em에 가까운 덩어리는 한글 음절일 가능성이 높음
    }
    if (!best || d < best.d) best = { ch: c.ch, d, db: c.db, i: c.i };
  }
  return best;
}

/**
 * 한 줄의 조각들(px 박스, x 오름차순)을 글자로 분할·식별
 * @returns {{text:string, dist:number, chars:Array, face:string, bold:boolean}|null}
 */
export function matchLine(ctx, pieces, dbList, lineH = 0) {
  const n = pieces.length; if (!n) return null;
  const merged = (i, j) => {
    const ps = pieces.slice(i, j); const x0 = Math.min(...ps.map(p => p.x)), y0 = Math.min(...ps.map(p => p.y));
    const x1 = Math.max(...ps.map(p => p.x + p.w)), y1 = Math.max(...ps.map(p => p.y + p.h));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  };
  const featCache = new Map();
  const featOf = (i, j) => { const k = i * 8 + j; if (!featCache.has(k)) { const box = merged(i, j); featCache.set(k, { box, f: features(ctx, box) }); } return featCache.get(k); };
  const run = em => {
    const cache = new Map();
    const cost = (i, j) => {
      const k = i * 8 + j; if (cache.has(k)) return cache.get(k);
      for (let k = i; k < j - 1; k++) {   // 한 글자 안의 조각들은 서로 매우 가깝다 → 멀리 떨어진 조각의 결합은 계산하지 않음
        const gap = pieces[k + 1].x - (pieces[k].x + pieces[k].w);
        if (gap > Math.max(2, (lineH || 40) * 0.2)) { cache.set(i * 8 + j, null); return null; }
      }
      const { box, f } = featOf(i, j);
      if (j - i > 1 && box.w > box.h * 1.75 && box.h > lineH * 0.45) { cache.set(k, null); return null; }
      const id = f && identify(f, dbList, em);
      const r = id ? { ...id, feat: f, box } : null; cache.set(k, r); return r;
    };
    const best = Array(n + 1).fill(Infinity), prev = Array(n + 1).fill(-1); best[0] = 0;
    for (let i = 0; i < n; i++) for (let len = 1; len <= 4 && i + len <= n; len++) {
      const c = cost(i, i + len); if (!c) continue;
      const v = best[i] + c.d - 0.04 + 0.01 * (len - 1);   // 글자마다 보상 → 조각을 불필요하게 합치지 않음
      if (v < best[i + len]) { best[i + len] = v; prev[i + len] = i; }
    }
    if (!isFinite(best[n])) return null;
    const chars = []; for (let k = n; k > 0; k = prev[k]) chars.unshift(cost(prev[k], k));
    return chars;
  };
  const emOf = chars => {
    const ems = chars.filter(c => c.db.hRel[c.i] > 0.6 && c.d < 0.4).map(c => c.feat.h / c.db.hRel[c.i]).sort((a, b) => a - b);
    return ems.length ? ems[ems.length >> 1] : 0;
  };
  let chars = run(0); if (!chars) return null;
  let em = emOf(chars);
  if (em) { const again = run(em); if (again) { chars = again; em = emOf(chars) || em; } }
  // 한글 모음 ㅣ 조각이 'l I |'로 잘못 인식된 경우 제거(한글 글자에 바로 붙은 가는 막대)
  const isHan = ch => ch >= '가' && ch <= '힣';
  const hmax = Math.max(...chars.map(q => q.feat.h)) || 1;
  chars = chars.filter((c, i) => {
    if (!/^[lI|1!]$/.test(c.ch)) return true;
    const pv = chars[i - 1], nx = chars[i + 1];
    const gp = pv ? c.box.x - (pv.box.x + pv.box.w) : 1e9, gn = nx ? nx.box.x - (c.box.x + c.box.w) : 1e9;
    return !((pv && isHan(pv.ch) && gp < hmax * 0.2) || (nx && isHan(nx.ch) && gn < hmax * 0.2));
  });
  if (!chars.length) return null;
  if (!em) em = Math.max(...chars.map(c => c.feat.h)) / 0.8;
  let text = '';
  chars.forEach((c, i) => {
    if (i) { const gap = c.box.x - (chars[i - 1].box.x + chars[i - 1].box.w); if (gap > em * 0.27) text += ' '; }
    text += c.ch;
  });
  const dist = chars.reduce((s, c) => s + Math.min(c.d, 1), 0) / chars.length;
  return { text, dist, chars: chars.length, em };
}

export function defaultDBs(preferKorean = true) {
  const ko = koreanSet(), la = latinSet();
  const list = [];
  const add = (face, bold, set) => { if (isInstalled(face, set === ko)) list.push(buildDB(face, bold, set)); };
  if (preferKorean) { add('Malgun Gothic', false, ko); add('Malgun Gothic', true, ko); }
  add('Arial', false, la);
  return list;
}
