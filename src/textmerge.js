// 쪼개진 텍스트 줄/조각을 문장(행)과 문단 단위로 병합한다. 모든 좌표는 같은 px 좌표계(페이지 하나)여야 한다.
// 입력 line: {text, originX, baselineY, sizePx, face, bold, italic, fg, kind, ink:{x,y,w,h}, spacingPx}
// 병합된 줄은 runs[] 로 글꼴·굵기·색이 다른 구간을 보존한다 (한 문장 안에서 일부만 굵게/다른 색이어도 상자 하나).
// 출력 paragraph: {lines:[line...], text(\n), originX, baselineY(첫 줄), sizePx, pitchPx, face, bold, italic, fg, kind, ink, spacingPx}

const mctx = document.createElement('canvas').getContext('2d');
export function naturalWidth(text, face, bold, italic, sizePx) {
  mctx.font = `${italic ? 'italic ' : ''}${bold ? 'bold ' : ''}100px "${face}", sans-serif`;
  return mctx.measureText(text).width * sizePx / 100;
}
const colorDist = (a = '000000', b = '000000') => {
  const p = h => [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
  const x = p(a), y = p(b); return Math.abs(x[0] - y[0]) + Math.abs(x[1] - y[1]) + Math.abs(x[2] - y[2]);
};
const sameRun = (a, b) => a.bold === b.bold && !!a.italic === !!b.italic && a.face === b.face && colorDist(a.fg, b.fg) < 40 && Math.abs(a.sizePx - b.sizePx) < Math.min(a.sizePx, b.sizePx) * 0.04;
const runsOf = l => l.runs || [{ text: l.text, bold: l.bold, italic: !!l.italic, fg: l.fg, face: l.face, sizePx: l.sizePx }];
const sizeRatio = (a, b) => Math.max(a.sizePx, b.sizePx) / Math.min(a.sizePx, b.sizePx);

function mergedLine(a, b, gap) {
  const sp = gap > a.sizePx * 0.12 ? ' ' : '';
  const text = a.text + sp + b.text;
  const runs = runsOf(a).map(r => ({ ...r }));
  const bRuns = runsOf(b).map(r => ({ ...r }));
  if (sp) runs[runs.length - 1].text += sp;               // 공백은 앞 구간에 붙임
  for (const r of bRuns) { const l = runs[runs.length - 1]; if (sameRun(l, r)) l.text += r.text; else runs.push(r); }
  const x0 = Math.min(a.ink.x, b.ink.x), y0 = Math.min(a.ink.y, b.ink.y);
  const x1 = Math.max(a.ink.x + a.ink.w, b.ink.x + b.ink.w), y1 = Math.max(a.ink.y + a.ink.h, b.ink.y + b.ink.h);
  const size = (a.sizePx * a.text.length + b.sizePx * b.text.length) / (a.text.length + b.text.length);
  // 대표 스타일 = 글자 수가 더 많은 쪽
  const main = a.text.length >= b.text.length ? a : b;
  const out = { ...main, text, runs, sizePx: size, ink: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, originX: Math.min(a.originX, b.originX), baselineY: (a.baselineY + b.baselineY) / 2 };
  // 구간별 폭 합으로 자연 폭을 계산 → 자간 보정
  const nat = runs.reduce((s, r) => s + naturalWidth(r.text, r.face, r.bold, r.italic, r.sizePx), 0), n = [...text].length;
  out.spacingPx = n > 1 ? Math.max(-size * 0.15, Math.min(size * 0.5, (out.ink.w - nat) / (n - 1))) : 0;
  return out;
}

/** 1단계: 같은 줄에서 가까운 조각을 한 문장으로 (크기가 크게 다르면 분리) */
export function mergeRows(lines, { maxGap = 1.0 } = {}) {
  const items = [...lines].sort((p, q) => p.baselineY - q.baselineY);
  const clusters = [];
  for (const it of items) {
    const c = clusters.find(c => Math.abs(c.base - it.baselineY) < Math.min(c.size, it.sizePx) * 0.35);
    if (c) { c.items.push(it); c.base = (c.base * (c.items.length - 1) + it.baselineY) / c.items.length; c.size = Math.max(c.size, it.sizePx); }
    else clusters.push({ base: it.baselineY, size: it.sizePx, items: [it] });
  }
  const rows = [];
  for (const c of clusters) {
    c.items.sort((p, q) => p.ink.x - q.ink.x);
    let cur = null;
    for (const it of c.items) {
      if (cur) {
        const gap = it.ink.x - (cur.ink.x + cur.ink.w), lim = Math.max(cur.sizePx, it.sizePx) * maxGap;
        if (gap <= lim && gap > -Math.max(cur.sizePx, it.sizePx) * 0.5 && sizeRatio(cur, it) < 1.3) { cur = mergedLine(cur, it, gap); continue; }
        rows.push(cur);
      }
      cur = it;
    }
    if (cur) rows.push(cur);
  }
  return rows;
}

/** 2단계: 위아래로 이어진 행들을 한 문단(여러 줄)으로 */
export function mergeParagraphs(rows) {
  const sorted = [...rows].sort((p, q) => p.baselineY - q.baselineY || p.originX - q.originX);
  const paras = [];
  for (const r of sorted) {
    let host = null;
    for (const p of paras) {
      const last = p.lines[p.lines.length - 1], first = p.lines[0];
      if (sizeRatio(last, r) > 1.18 || colorDist(last.fg, r.fg) > 200) continue;
      const pitch = r.baselineY - last.baselineY, sz = Math.max(last.sizePx, r.sizePx);
      if (pitch < sz * 0.9 || pitch > sz * 1.9) continue;                       // 줄 간격이 문단 수준일 때만
      if (p.lines.length >= 2 && Math.abs(pitch - p.pitch) > sz * 0.3) continue;  // 기존 줄 간격과 비슷
      const leftOk = Math.abs(r.ink.x - first.ink.x) <= sz * 0.9;                // 왼쪽 정렬
      const cx = r.ink.x + r.ink.w / 2, pcx = last.ink.x + last.ink.w / 2;
      const centerOk = Math.abs(cx - pcx) <= sz * 0.9 && Math.abs(r.ink.w - last.ink.w) < Math.max(r.ink.w, last.ink.w) * 0.8;
      if (!leftOk && !centerOk) continue;
      if (p.lines.length >= 14) continue;
      host = p; p.pitch = p.lines.length >= 2 ? (p.pitch * (p.lines.length - 1) + pitch) / p.lines.length : pitch; break;
    }
    if (host) host.lines.push(r); else paras.push({ lines: [r], pitch: 0 });
  }
  return paras.map(p => {
    const l0 = p.lines[0];
    const x0 = Math.min(...p.lines.map(l => l.ink.x)), y0 = Math.min(...p.lines.map(l => l.ink.y));
    const x1 = Math.max(...p.lines.map(l => l.ink.x + l.ink.w)), y1 = Math.max(...p.lines.map(l => l.ink.y + l.ink.h));
    const spacing = p.lines.reduce((s, l) => s + (l.spacingPx || 0), 0) / p.lines.length;
    const size = p.lines.reduce((s, l) => s + l.sizePx, 0) / p.lines.length;
    return {
      ...l0, lines: p.lines, text: p.lines.map(l => l.text).join('\n'), sizePx: size,
      originX: Math.min(...p.lines.map(l => l.originX)), baselineY: l0.baselineY, pitchPx: p.lines.length > 1 ? p.pitch : size * 1.2,
      ink: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, spacingPx: spacing, z: l0.z,
    };
  });
}

/** 줄 목록 → 문단 목록 (문장 병합 + 문단 병합) */
export function toParagraphs(lines, opt) { return mergeParagraphs(mergeRows(lines, opt)); }
export { runsOf };
