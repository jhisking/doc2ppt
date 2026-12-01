import './style.css';
import { convertFiles } from './convert.js';
import { initEditor } from './editor.js';
import { $, $$, download, toast, fmtSize, baseName } from './util.js';

/* ---------- ??---------- */
function show(v) {
  $$('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  $('#view-convert').hidden = v !== 'convert'; $('#view-editor').hidden = v !== 'editor';
  history.replaceState(null, '', '#' + v);
}
$$('.tabs button').forEach(b => b.onclick = () => show(b.dataset.view));

/* ---------- PPT 蹂??---------- */
let files = [], result = null;
const renderList = () => {
  const ul = $('#cv-list'); ul.replaceChildren();
  files.forEach((f, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<span></span><em></em><button title="?쒓굅">??/button>';
    li.children[0].textContent = (/pdf/i.test(f.type) || /\.pdf$/i.test(f.name) ? '?뱯 ' : '?뼹 ') + f.name;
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

$('#cv-go').onclick = async () => {
  const btn = $('#cv-go'); btn.disabled = true; $('#cv-result').hidden = true; $('#cv-prog').hidden = false;
  $('#cv-prev').replaceChildren();
  const t0 = performance.now();
  try {
    result = await convertFiles(files, {
      langs: $('#cv-lang').value, mode: $('#cv-mode').value, erase: $('#cv-erase').checked,
      onProgress: (m, p) => { $('#cv-msg').textContent = m; $('#cv-bar').style.width = Math.round((p || 0) * 100) + '%'; },
      preview: ({ orig, result: res, index, sim, accepted, total }) => {
        const box = document.createElement('figure'); box.className = 'cmp';
        const mk = (c, cap) => { const t = document.createElement('canvas'); t.width = 360; t.height = Math.round(360 * c.height / c.width); t.getContext('2d').drawImage(c, 0, 0, t.width, t.height); const f = document.createElement('figure'); f.append(t, Object.assign(document.createElement('figcaption'), { textContent: cap })); return f; };
        box.append(mk(orig, `?먮낯 ${index + 1}履?), mk(res, `蹂??寃곌낵 誘몃━蹂닿린 (?쇱튂??${(sim.all * 100).toFixed(1)}%, 湲???곸뿭 ${(sim.text * 100).toFixed(0)}%)`));
        $('#cv-prev').appendChild(box);
      },
    });
    const q = result.quality.map(x => `${(x.all * 100).toFixed(1)}%`).join(', ');
    $('#cv-stats').textContent = `${result.pages}???щ씪?대뱶 쨌 ?띿뒪???곸옄 ${result.lines}媛?쨌 ?먮낯 ?鍮??쇱튂??${q} 쨌 ${((performance.now() - t0) / 1000).toFixed(1)}珥?;
    const tb = $('#cv-fonts'); tb.replaceChildren();
    result.fonts.sort((a, b) => b.v - a.v).forEach(f => { const tr = tb.insertRow(); tr.insertCell().textContent = f.k; tr.insertCell().textContent = f.v + '以?; });
    $('#cv-prog').hidden = true; $('#cv-result').hidden = false;
    if (!result.lines) toast('?몄떇??湲?먭? ?놁뒿?덈떎. OCR ?몄뼱瑜??뺤씤?섏꽭??');
  } catch (err) {
    console.error(err); $('#cv-msg').textContent = '?ㅻ쪟: ' + (err.message || err); toast('蹂???ㅽ뙣: ' + (err.message || err), 6000);
  }
  btn.disabled = !files.length;
};
$('#cv-dl').onclick = () => { if (result) download(result.blob, (files.length === 1 ? baseName(files[0].name) : 'converted') + '.pptx'); };

/* ---------- PDF ?몄쭛湲?---------- */
initEditor({ onToPpt: f => { files = [f]; renderList(); show('convert'); toast('?몄쭛??PDF瑜?蹂??紐⑸줉???ｌ뿀?듬땲?? [PPT濡?蹂?????꾨Ⅴ?몄슂', 5000); } });
$('#ed-open-btn').onclick = () => $('#ed-open').click();
show(location.hash === '#editor' ? 'editor' : 'convert');
window.__app = { addFiles };
