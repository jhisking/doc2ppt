// 변환 결과 미리보기 합성(배경 + 텍스트 상자)과 원본 대비 유사도 측정
export function composite(bg, lines) {
  const c = document.createElement('canvas'); c.width = bg.width; c.height = bg.height;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(bg, 0, 0); x.textBaseline = 'alphabetic'; x.textAlign = 'left';
  for (const l of lines) {
    x.font = `${l.italic ? 'italic ' : ''}${l.bold ? 'bold ' : ''}${l.sizePx}px "${l.face}", sans-serif`;
    x.fillStyle = '#' + l.fg;
    try { x.letterSpacing = (l.spacingPx || 0) + 'px'; } catch { /* 미지원 */ }
    x.fillText(l.text, l.originX, l.baselineY);
  }
  return c;
}
/** 0~1 (1=동일). 가우시안 블러 후 비교해 글자 위치가 1~2px 어긋나는 정도는 관대하게 */
export function similarity(a, b) {
  const W = 400, H = Math.round(W * a.height / a.width);
  const g = cv => { const t = document.createElement('canvas'); t.width = W; t.height = H; const x = t.getContext('2d', { willReadFrequently: true }); x.filter = 'blur(0.6px)'; x.drawImage(cv, 0, 0, W, H); return x.getImageData(0, 0, W, H).data; };
  const A = g(a), B = g(b); let s = 0, ink = 0;
  for (let i = 0; i < A.length; i += 4) {
    const la = A[i] * 0.299 + A[i + 1] * 0.587 + A[i + 2] * 0.114, lb = B[i] * 0.299 + B[i + 1] * 0.587 + B[i + 2] * 0.114;
    s += Math.abs(la - lb); if (la < 200 || lb < 200) ink += Math.abs(la - lb);
  }
  const n = A.length / 4;
  return { all: 1 - s / n / 255, text: 1 - Math.min(1, (ink / n) / 255 * 6) };
}
