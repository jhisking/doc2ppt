import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
const base = import.meta.env.BASE_URL + 'pdfjs/';
export async function openPdf(bytes) {
  const task = pdfjsLib.getDocument({
    data: bytes.slice(0), // pdf.js가 버퍼를 가져가므로 복사본 전달
    cMapUrl: base + 'cmaps/', cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    wasmUrl: base + 'wasm/', iccUrl: base + 'iccs/',
  });
  return task.promise;
}
export { pdfjsLib };
export async function renderPage(page, scale, canvas) {
  const viewport = page.getViewport({ scale });
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  await page.render({ canvasContext: ctx, viewport }).promise;
  return viewport;
}
