import './style.css';
import { convertFiles } from './convert.js';
import { cancelOcr } from './ocrlayout.js';
import { initEditor } from './editor.js';
import { $, $$, download, toast, fmtSize, baseName } from './util.js';

/* ---------- 탭 ---------- */
function show(v) {
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  $('#view-convert').hidden = v !== 'convert'; $('#view-editor').hidden = v !== 'editor';
  history.replaceState(null, '', '#' + v);
}
$$('.tabs button').forEach(b => b.onclick = () => show(b.dataset.view));

/* ---------- PPT 변환 ---------- */
let files = [], result = null;
const renderList = () => {
  const ul = $('#cv-list'); ul.replaceChildren();
  files.forEach((f, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<span></span><em></em><button title="제거">✕</button>';
    li.children[0].textContent = (/pdf/i.test(f.type) || /\.pdf$/i.test(f.name) ? '📕 ' : '🖼 ') + f.name;
    li.children[1].textContent = fmtSize(f.size);
    li.children[2].onclick = () => { files.splice(i, 1); renderList(); };
    ul.appendChild(li);
  });
  $('#cv-go').disabled = !files.length;
};
const addFiles = fl => {
  files.push(...[...fl].filter(f => /^image\//.test(f.type) || /pdf$/i.test(f.type) || /\.(pdf|jpe?g|png|webp|bmp|gif)$/i.test(f.name)));
  renderList();
};
$('#cv-files').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
$('#cv-cam').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
$('#cv-clear').onclick = () => { files = []; renderList(); };
const dz = $('#cv-drop');
['dragover', 'dragenter'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
dz.addEventListener('drop', e => addFiles(e.dataTransfer.files));

let stopCtl = null;
$('#cv-stop').onclick = () => { if (!stopCtl) return; stopCtl.abort(); cancelOcr(); $('#cv-msg').textContent = '중단하는 중…'; };
$('#cv-go').onclick = async () => {
  const btn = $('#cv-go'); btn.disabled = true; $('#cv-result').hidden = true; $('#cv-prog').hidden = false;
  $('#cv-prev').replaceChildren();
  const t0 = performance.now();
  const ctl = new AbortController(); stopCtl = ctl;
  try {
    result = await convertFiles(files, {
      signal: ctl.signal,
      langs: $('#cv-lang').value, mode: $('#cv-mode').value, erase: $('#cv-erase').checked, range: $('#cv-range').value,
      onProgress: (m, p) => { $('#cv-msg').textContent = m; $('#cv-bar').style.width = Math.round((p || 0) * 100) + '%'; },
      preview: ({ orig, result: res, index, sim, stats }) => {
        const box = document.createElement('figure'); box.className = 'cmp';
        const mk = (c, cap) => { const t = document.createElement('canvas'); t.width = 360; t.height = Math.round(360 * c.height / c.width); t.getContext('2d').drawImage(c, 0, 0, t.width, t.height); const f = document.createElement('figure'); f.append(t, Object.assign(document.createElement('figcaption'), { textContent: cap })); return f; };
        box.append(mk(orig, `원본 ${index + 1}쪽`), mk(res, `변환 결과 미리보기 (일치도 ${(sim.all * 100).toFixed(1)}%${stats ? `, 그림 ${stats.pictures} · 도형 ${stats.shapes} · 글자 ${stats.texts}` : ''})`));
        $('#cv-prev').appendChild(box);
      },
    });
    const q = result.quality.map(x => `${(x.all * 100).toFixed(1)}%`).join(', ');
    $('#cv-stats').textContent = `${result.pages}장 슬라이드 · 텍스트 상자 ${result.lines}개 · 원본 대비 일치도 ${q} · ${((performance.now() - t0) / 1000).toFixed(1)}초`;
    const tb = $('#cv-fonts'); tb.replaceChildren();
    result.fonts.sort((a, b) => b.v - a.v).forEach(f => { const tr = tb.insertRow(); tr.insertCell().textContent = f.k; tr.insertCell().textContent = f.v + '줄'; });
    $('#cv-prog').hidden = true; $('#cv-result').hidden = false;
    { const f = new File([result.blob], pptName(), { type: result.blob.type }); $('#cv-share').hidden = !(navigator.canShare && navigator.canShare({ files: [f] })); }
    if (!result.lines) toast('인식된 글자가 없습니다. OCR 언어를 확인하세요.');
  } catch (err) {
    if (err?.name === 'AbortError' || ctl.signal.aborted) { $('#cv-prog').hidden = true; toast('변환을 중단했습니다. 설정을 바꿔 다시 시도하세요.', 4000); }
    else { console.error(err); $('#cv-msg').textContent = '오류: ' + (err.message || err); toast('변환 실패: ' + (err.message || err), 6000); }
  }
  stopCtl = null;
  btn.disabled = !files.length;
};
const pptName = () => (files.length === 1 ? baseName(files[0].name) : 'converted') + '.pptx';
$('#cv-share').onclick = async () => { try { await navigator.share({ files: [new File([result.blob], pptName(), { type: result.blob.type })], title: pptName() }); } catch (e) { if (e.name !== 'AbortError') toast('공유할 수 없습니다. 다운로드 후 파일 앱에서 PowerPoint로 열어 주세요.', 5000); } };
$('#cv-dl').onclick = () => { if (result) download(result.blob, (files.length === 1 ? baseName(files[0].name) : 'converted') + '.pptx'); };

/* ---------- PDF 편집기 ---------- */
initEditor({ onToPpt: f => { files = [f]; renderList(); show('convert'); toast('편집한 PDF를 변환 목록에 넣었습니다. [PPT로 변환]을 누르세요', 5000); } });
$('#ed-open-btn').onclick = () => $('#ed-open').click();
show(location.hash === '#editor' ? 'editor' : 'convert');
window.__app = { addFiles };
