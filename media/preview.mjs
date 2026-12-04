import * as pdfjs from './pdfjs/build/pdf.min.mjs';
import { EventBus, PDFLinkService, PDFViewer } from './pdfjs/web/pdf_viewer.mjs';

const host = acquireVsCodeApi();
const el = id => document.getElementById(id);
const asset = name => new URL('./pdfjs/' + name, import.meta.url).href;
// VS Code webviews require workers to start from a local blob URL.
let workerPromise;
async function startWorker() {
  const response = await fetch(asset('build/pdf.worker.min.mjs'));
  if (!response.ok) throw new Error('Could not load the bundled PDF worker.');
  const url = URL.createObjectURL(new Blob([await response.arrayBuffer()], { type: 'text/javascript' }));
  const port = new Worker(url, { type: 'module' });
  window.addEventListener('unload', () => { port.terminate(); URL.revokeObjectURL(url); }, { once: true });
  return new pdfjs.PDFWorker({ port });
}

const container = el('scroller');
const bus = new EventBus();
const links = new PDFLinkService({ eventBus: bus });
const viewer = new PDFViewer({
  container, viewer: el('viewer'), eventBus: bus, linkService: links,
  annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
  annotationMode: pdfjs.AnnotationMode.ENABLE,
  imageResourcesPath: asset('web/images/')
});
links.setViewer(viewer);

let loading;
let documentId = 0;
let ready = false;
let restore;
let selected;
let pending;
let marker;
let markerTimer;

function removeMarker() {
  clearTimeout(markerTimer);
  marker?.remove();
  marker = undefined;
}

function report(text) { el('status').textContent = text; }

function pagePoint(pageView, clientX, clientY) {
  const box = pageView.div.getBoundingClientRect();
  const [x, y] = pageView.getPagePoint(clientX - box.left - pageView.div.clientLeft, clientY - box.top - pageView.div.clientTop);
  const bounds = pageView.viewport.viewBox;
  return { page: pageView.id, x: x - bounds[0], y: bounds[3] - y };
}

function centerPoint() {
  const box = container.getBoundingClientRect();
  const x = (box.left + box.right) / 2;
  const y = (box.top + box.bottom) / 2;
  const hit = document.elementFromPoint(x, y)?.closest('.page');
  const page = viewer.getPageView((hit ? Number(hit.dataset.pageNumber) : viewer.currentPageNumber) - 1);
  const rect = page.div.getBoundingClientRect();
  return pagePoint(page, Math.max(rect.left, Math.min(rect.right, x)), Math.max(rect.top, Math.min(rect.bottom, y)));
}

async function reveal(point, highlight = true) {
  const pdf = viewer.pdfDocument;
  if (!pdf || point.page < 1 || point.page > pdf.numPages) return;
  const pdfPage = await pdf.getPage(point.page);
  if (!ready || pdf !== viewer.pdfDocument) return;
  const page = viewer.getPageView(point.page - 1);
  const [x0, , , y1] = pdfPage.view;
  const x = x0 + point.x;
  const y = y1 - point.y;
  viewer.scrollPageIntoView({ pageNumber: point.page, destArray: [null, { name: 'XYZ' }, x, y, null], center: 'vertical' });
  if (!highlight) return;
  selected = point;
  removeMarker();
  // Percentages keep the point attached to the paper when zoom changes.
  const [left, top] = page.viewport.convertToViewportPoint(x, y);
  marker = document.createElement('span');
  marker.className = 'sync-marker';
  marker.dataset.page = String(point.page);
  marker.style.left = (100 * left / page.viewport.width) + '%';
  marker.style.top = (100 * top / page.viewport.height) + '%';
  page.div.append(marker);
  markerTimer = setTimeout(removeMarker, 2400);
}

bus.on('pagesinit', () => {
  ready = true;
  viewer.currentScaleValue = restore?.zoom ?? 'page-width';
  if (restore?.point && !pending) void reveal(restore.point, false);
  if (pending) { void reveal(pending); pending = undefined; }
  el('count').textContent = String(viewer.pagesCount);
  el('page').max = String(viewer.pagesCount);
  for (const id of ['source', 'page', 'out', 'fit', 'in']) el(id).disabled = false;
  report('');
  host.postMessage({ type: 'loaded', id: documentId });
});
bus.on('pagechanging', ({ pageNumber }) => { el('page').value = String(pageNumber); });
bus.on('pagerendered', ({ pageNumber }) => {
  if (marker && !marker.isConnected && marker.dataset.page === String(pageNumber)) {
    viewer.getPageView(pageNumber - 1).div.append(marker);
  }
});

async function load(data, id) {
  if (id < documentId) return;
  documentId = id;
  report('Loading PDF…');
  let worker;
  try {
    worker = await (workerPromise ??= startWorker());
  } catch (error) {
    workerPromise = undefined;
    report(error.message);
    return;
  }
  if (id !== documentId) return;
  const task = pdfjs.getDocument({ worker,
    data: new Uint8Array(data), isEvalSupported: false, cMapUrl: asset('cmaps/'), cMapPacked: true,
    standardFontDataUrl: asset('standard_fonts/'), wasmUrl: asset('wasm/'), iccUrl: asset('iccs/'),
    useWorkerFetch: false
  });
  const previousLoading = loading;
  loading = task;
  if (previousLoading && previousLoading !== viewer.pdfDocument?.loadingTask) {
    void previousLoading.destroy().catch(() => {});
  }
  try {
    const doc = await task.promise;
    if (id !== documentId) { await task.destroy(); return; }
    restore = ready ? { zoom: viewer.currentScaleValue, point: centerPoint() } : undefined;
    ready = false;
    const old = viewer.pdfDocument;
    removeMarker();
    selected = undefined;
    el('codex').disabled = true;
    links.setDocument(doc);
    viewer.setDocument(doc);
    void viewer.pagesPromise?.catch(error => report('Could not display the PDF. ' + error.message));
    if (old) void old.destroy().catch(() => {});
  } catch (error) {
    if (id === documentId) report('Could not open the PDF. ' + error.message);
  } finally {
    if (loading === task) loading = undefined;
  }
}

function reverse(point) {
  if (ready) host.postMessage({ type: 'source', ...point });
}
function pointAt(event) {
  const div = event.target.closest?.('.page');
  if (div && ready) return pagePoint(viewer.getPageView(Number(div.dataset.pageNumber) - 1), event.clientX, event.clientY);
}
container.addEventListener('click', event => {
  const point = pointAt(event);
  if (!point) return;
  selected = point;
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    event.stopPropagation();
    reverse(point);
  }
}, true);
function selectionEdge(range, atStart) {
  const edge = range.cloneRange();
  edge.collapse(atStart);
  const node = edge.startContainer;
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
  const page = element.closest?.('.textLayer')?.closest('.page');
  if (!page || !container.contains(page)) return;
  const offset = edge.startOffset;
  if (node.nodeType === Node.TEXT_NODE && node.length) {
    const index = Math.max(0, Math.min(node.length - 1, atStart ? offset : offset - 1));
    edge.setStart(node, index);
    edge.setEnd(node, index + 1);
  }
  const rect = edge.getBoundingClientRect();
  if (!rect.height) return;
  return pagePoint(viewer.getPageView(Number(page.dataset.pageNumber) - 1),
    rect.left + rect.width / 2, rect.top + rect.height / 2);
}

function pdfSelection() {
  const selection = window.getSelection();
  if (!ready || !selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const start = selectionEdge(range, true);
  const end = selectionEdge(range, false);
  if (start && end) return { type: 'codexSelection', id: documentId, start, end };
}

function addSelection() {
  const data = pdfSelection();
  if (data) host.postMessage(data);
  else report('Select text on the PDF page to add its source lines to Codex.');
}
document.addEventListener('selectionchange', () => {
  el('codex').disabled = !pdfSelection();
});
el('codex').onmousedown = event => event.preventDefault();
el('codex').onclick = addSelection;
el('source').onclick = () => reverse(selected ?? centerPoint());
el('build').onclick = () => host.postMessage({ type: 'build' });
el('page').onchange = () => {
  const number = Number(el('page').value);
  if (Number.isInteger(number) && number >= 1 && number <= viewer.pagesCount) viewer.currentPageNumber = number;
  el('page').value = String(viewer.currentPageNumber);
  selected = undefined;
};
el('page').onkeydown = event => { if (event.key === 'Enter') el('page').blur(); };
el('in').onclick = () => { viewer.currentScale = Math.min(5, viewer.currentScale * 1.2); };
el('out').onclick = () => { viewer.currentScale = Math.max(0.25, viewer.currentScale / 1.2); };
el('fit').onclick = () => { viewer.currentScaleValue = 'page-width'; };
container.addEventListener('scroll', () => { selected = undefined; }, { passive: true });
window.addEventListener('message', ({ data }) => {
  if (data.type === 'document') void load(data.data, data.id);
  if (data.type === 'locate') {
    report('');
    if (ready) void reveal(data);
    else pending = data;
  }
  if (data.type === 'status') report(data.text);
  if (data.type === 'requestCodexSelection') addSelection();
  if (data.type === 'building') {
    el('build').disabled = data.active;
    el('build').textContent = data.active ? 'Compiling…' : 'Recompile';
  }
});
host.postMessage({ type: 'ready' });
