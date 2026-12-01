// 원본 글꼴 이름 → PowerPoint에서 실제로 쓸 수 있는 가장 비슷한 글꼴로 매칭
const MAP = [
  // [정규식, 글꼴, 분류]
  [/arial\s*narrow|helvetica.*narrow/i, 'Arial Narrow', 'sans'],
  [/arial|helvetica|liberation\s*sans|nimbus\s*sans/i, 'Arial', 'sans'],
  [/times|liberation\s*serif|nimbus\s*roman/i, 'Times New Roman', 'serif'],
  [/courier|liberation\s*mono|nimbus\s*mono/i, 'Courier New', 'mono'],
  [/consolas|menlo|monaco|dejavu\s*sans\s*mono|lucida\s*console/i, 'Consolas', 'mono'],
  [/calibri|carlito/i, 'Calibri', 'sans'],
  [/cambria|caladea/i, 'Cambria', 'serif'],
  [/georgia/i, 'Georgia', 'serif'],
  [/verdana|dejavu\s*sans/i, 'Verdana', 'sans'],
  [/tahoma/i, 'Tahoma', 'sans'],
  [/trebuchet/i, 'Trebuchet MS', 'sans'],
  [/segoe/i, 'Segoe UI', 'sans'],
  [/palatino|book\s*antiqua|garamond|minion|baskerville|bodoni|didot|caslon/i, 'Palatino Linotype', 'serif'],
  [/impact|black|heavy/i, 'Arial Black', 'sans'],
  [/comic/i, 'Comic Sans MS', 'sans'],
  // 한글 글꼴
  [/malgun|맑은/i, 'Malgun Gothic', 'sans'],
  [/nanum\s*myeongjo|나눔\s*명조/i, 'NanumMyeongjo', 'serif'],
  [/nanum|나눔|noto\s*sans\s*(cjk|kr)|pretendard|spoqa/i, 'Malgun Gothic', 'sans'],
  [/batang|바탕|myeongjo|명조|serif\s*kr|noto\s*serif/i, 'Batang', 'serif'],
  [/dotum|돋움|gulim|굴림|gothic|고딕|apple\s*sd/i, 'Malgun Gothic', 'sans'],
  [/hy|한컴|hancom|hcr/i, 'Malgun Gothic', 'sans'],
  [/mincho|ming|song|simsun/i, 'MS Mincho', 'serif'],
  [/meiryo|yu\s*gothic|msgothic|simhei|yahei/i, 'Malgun Gothic', 'sans'],
];
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const CJK = /[぀-ヿ㐀-鿿]/;

export function cleanName(n = '') {
  return n.replace(/^[A-Z]{6}\+/, '').replace(/[,_-]?(bold|italic|oblique|regular|roman|mt|ps|psmt)/gi, ' ').replace(/[-_,]/g, ' ').replace(/\s+/g, ' ').trim();
}
export function styleFromName(n = '') {
  return { bold: /bold|black|heavy|semibold|demi|extrabold/i.test(n), italic: /italic|oblique|ital\b/i.test(n) };
}
/** @returns {{face:string, kind:'sans'|'serif'|'mono', css:string}} */
export function matchFont(rawName, text = '', hint = {}) {
  const name = rawName || '';
  let face = null, kind = hint.kind || null, hit = false;
  for (const [re, f, k] of MAP) if (re.test(name)) { face = f; kind = k; hit = true; break; }
  if (!face) {
    const k = kind || (/serif|roman|mincho|batang|myeongjo|명조|바탕/i.test(name) && !/sans/i.test(name) ? 'serif' : /mono|code|courier|console/i.test(name) ? 'mono' : 'sans');
    kind = k;
    face = k === 'serif' ? 'Times New Roman' : k === 'mono' ? 'Courier New' : 'Arial';
  }
  // 한글/CJK 문자가 있으면 해당 글자를 지원하는 글꼴로 교체
  if (HANGUL.test(text) || CJK.test(text)) {
    if (!/Malgun|Batang|Nanum|MS Mincho/.test(face)) face = kind === 'serif' ? 'Batang' : 'Malgun Gothic';
  }
  const css = `"${face}", ${kind === 'serif' ? 'serif' : kind === 'mono' ? 'monospace' : 'sans-serif'}`;
  return { face, kind, css, known: !!hit };
}
