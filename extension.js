'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { findRoot, buildArgs, hasSyncMap, forward, inverse } = require('./project');
const { registerNavigator } = require('./navigator');
const { registerSourceLinks, addToCodex } = require('./editor-actions');
const { registerSync } = require('./sync-view');
const { registerWriting } = require('./writing');

const isTex = uri => uri?.scheme === 'file' && /\.tex$/i.test(uri.fsPath);
const validPoint = point => Number.isInteger(point?.page) && point.page > 0 && Number.isFinite(point.x) && Number.isFinite(point.y);

function activate(context) {
  registerSync(context);
  const sessions = new Map();
  const output = vscode.window.createOutputChannel('TeXLeaf');
  function message(error) {
    if (error.cause) output.appendLine(error.cause.message);
    return error.code === 'ENOENT'
      ? `Could not find ${error.path || error.cmd || 'the file or TeX tool'}. Check your project path and TeX installation.`
      : error.message;
  }
  context.subscriptions.push(output);
  registerWriting(context, output);
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const readText = async file => vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === file)?.getText() ?? await fs.readFile(file, 'utf8');

  async function selectRoot(files) {
    const browse = 'Browse for the root TeX file…';
    if (files.length) {
      const choice = await vscode.window.showQuickPick([...files, browse], { title: 'Choose the document to compile' });
      if (choice !== browse) return choice;
    }
    const selected = await vscode.window.showOpenDialog({ title: 'Choose the root TeX file', filters: { LaTeX: ['tex'] }, canSelectMany: false });
    return selected?.[0].fsPath;
  }

  function resolveRoot(uri, interactive = true) {
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
    const config = vscode.workspace.getConfiguration('texPdfSplit', uri);
    return findRoot(uri.fsPath, folder, config.get('rootFile'), readText, interactive ? selectRoot : () => undefined);
  }

  function pdfFor(root) {
    const config = vscode.workspace.getConfiguration('texPdfSplit', vscode.Uri.file(root));
    const pdf = path.resolve(path.dirname(root), config.get('pdfFile') || path.parse(root).name + '.pdf');
    if (path.extname(pdf).toLowerCase() !== '.pdf') throw new Error('The configured PDF filename must end in .pdf.');
    return pdf;
  }

  const navigator = registerNavigator(context, {
    readText, resolveRoot, pdfFor, chooseRoot: selectRoot,
    showPdf: (uri, root) => enter('forward', uri, root)
  });

  async function sessionFor(uri, selectedRoot) {
    const root = selectedRoot || await resolveRoot(uri);
    if (!root) return;
    await navigator.setProject(root);
    const pdf = pdfFor(root);
    const key = JSON.stringify([root, pdf]);
    if (sessions.has(key)) return sessions.get(key);

    const panel = vscode.window.createWebviewPanel('texPdfSplit.preview', path.basename(pdf),
      { viewColumn: vscode.ViewColumn.Two, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
    const state = { root, pdf, panel, request: 0, load: 0, ready: false, disposed: false };
    sessions.set(key, state);
    const post = data => !state.disposed && panel.webview.postMessage(data);
    state.post = post;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(pdf)), path.basename(pdf)));
    let timer;
    const refresh = () => {
      clearTimeout(timer);
      if (!state.building && state.ready) timer = setTimeout(() => { void sendPdf(state); }, 350);
    };
    watcher.onDidCreate(refresh);
    watcher.onDidChange(refresh);
    watcher.onDidDelete(refresh);
    panel.onDidDispose(() => {
      state.disposed = true;
      watcher.dispose();
      clearTimeout(timer);
      sessions.delete(key);
      void vscode.commands.executeCommand('setContext', 'texPdfSplit.open', sessions.size > 0);
    });
    panel.webview.onDidReceiveMessage(async data => {
      try {
        if (data.type === 'ready') {
          state.ready = true;
          await sendPdf(state);
        } else if (data.type === 'loaded') {
          if (data.id === state.load) {
            state.loaded = data.id;
            await deliverTarget(state);
          }
        } else if (data.type === 'source' && validPoint(data)) {
          const result = await inverse(data, pdf, root);
          if (state.disposed) return;
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(result.file));
          const pos = doc.validatePosition(new vscode.Position(result.line - 1, result.column - 1));
          const selection = new vscode.Selection(pos, pos);
          const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection, preview: false });
          editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
          await post({ type: 'status', text: '' });
        } else if (data.type === 'codexSelection' && validPoint(data.start) && validPoint(data.end) && data.id === state.load) {
          const [start, end] = await Promise.all([inverse(data.start, pdf, root), inverse(data.end, pdf, root)]);
          if (state.disposed || data.id !== state.load) return;
          if (start.file !== end.file) throw new Error('Select a passage from a single TeX file to add it to Codex.');
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(start.file));
          const first = Math.min(start.line, end.line, doc.lineCount) - 1;
          const last = Math.min(Math.max(start.line, end.line), doc.lineCount) - 1;
          const selection = new vscode.Selection(doc.lineAt(first).range.start, doc.lineAt(last).range.end);
          const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection, preview: false });
          await addToCodex(editor);
          await post({ type: 'status', text: '' });
        } else if (data.type === 'build') {
          await build(state);
        }
      } catch (error) {
        await post({ type: 'status', text: message(error) });
      }
    });
    panel.webview.html = html(panel.webview, media);
    context.subscriptions.push(panel);
    await vscode.commands.executeCommand('setContext', 'texPdfSplit.open', true);
    return state;
  }

  async function deliverTarget(state) {
    if (!state.target || !state.loaded || state.loaded !== state.load) return;
    const target = state.target;
    state.target = undefined;
    await state.post({ type: 'locate', ...target });
  }

  async function sendPdf(state) {
    const id = ++state.load;
    try {
      const bytes = await fs.readFile(state.pdf);
      if (state.disposed || id !== state.load) return;
      await state.post({ type: 'document', id, data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
    } catch (error) {
      if (id === state.load) await state.post({ type: 'status', text: error.code === 'ENOENT' ? 'No PDF yet. Select Recompile to build it.' : message(error) });
    }
  }

  async function build(state) {
    if (state.building) return state.building;
    state.building = (async () => {
      await state.post({ type: 'building', active: true });
      try {
        const directory = path.dirname(state.root);
        for (const doc of vscode.workspace.textDocuments) {
          if (!doc.isDirty || doc.uri.scheme !== 'file' || !/\.(tex|bib|sty|cls|ltx|def|cfg)$/i.test(doc.fileName)) continue;
          const relative = path.relative(directory, doc.fileName);
          if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
          if (!await doc.save()) throw new Error('Build cancelled because a project source could not be saved.');
        }
        const args = buildArgs(state.root, state.pdf, await readText(state.root));
        if (!await hasSyncMap(state.pdf)) args.unshift('-g');
        output.appendLine('Building ' + state.root);
        await new Promise((resolve, reject) => {
          const child = spawn('latexmk', args, { cwd: directory, windowsHide: true, shell: false });
          child.stdout.on('data', chunk => output.append(chunk.toString()));
          child.stderr.on('data', chunk => output.append(chunk.toString()));
          child.once('error', reject);
          child.once('close', code => code === 0 ? resolve() : reject(new Error('Build failed. See the TeXLeaf output for the LaTeX error.')));
        });
        await sendPdf(state);
        navigator.refresh();
      } catch (error) {
        output.appendLine(message(error));
        output.show(true);
        throw error;
      } finally {
        await state.post({ type: 'building', active: false });
      }
    })();
    try { await state.building; } finally { state.building = undefined; }
  }

  async function enter(action, resource, selectedRoot, position) {
    let uri = isTex(resource) ? resource : vscode.window.activeTextEditor?.document.uri;
    if (!isTex(uri)) {
      const chosen = await vscode.window.showOpenDialog({ title: 'Choose a LaTeX source file', filters: { LaTeX: ['tex'] }, canSelectMany: false });
      uri = chosen?.[0];
      if (!uri) return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const previous = vscode.window.visibleTextEditors.find(e => e.document === doc);
    const layout = await vscode.commands.executeCommand('vscode.getEditorLayout');
    if (vscode.window.tabGroups.all.length <= 2 && (layout.orientation !== 0 || layout.groups.length !== 2)) {
      await vscode.commands.executeCommand('workbench.action.editorLayoutTwoColumns');
    }
    const selection = position ? new vscode.Selection(position, position) : previous?.selection;
    const editor = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, selection, preview: false });
    const state = await sessionFor(uri, selectedRoot);
    if (!state) return;
    state.panel.reveal(vscode.ViewColumn.Two, true);
    if (action === 'build') return build(state);
    const sequence = ++state.request;
    const pos = position ?? editor.selection.active;
    try {
      const target = await forward(doc.fileName, pos.line + 1, pos.character + 1, state.pdf);
      if (sequence !== state.request || state.disposed) return;
      state.target = target;
      await deliverTarget(state);
    } catch (error) {
      if (action === 'forward') throw error;
      // A new project can open before its first build, or the cursor may be on a comment.
    }
  }

  registerSourceLinks(context, async (uri, pos) => {
    try { await enter('forward', uri, undefined, pos); }
    catch (error) { await vscode.window.showErrorMessage(message(error)); }
  });
  const activePreview = () => [...sessions.values()].find(state => state.panel.active);
  context.subscriptions.push(vscode.commands.registerCommand('texPdfSplit.addToCodex', async () => {
    try {
      const state = activePreview();
      if (state) return await state.post({ type: 'requestCodexSelection' });
      const editor = vscode.window.activeTextEditor;
      if (isTex(editor?.document.uri)) await addToCodex(editor);
    } catch (error) { await vscode.window.showErrorMessage(message(error)); }
  }));
  for (const command of ['open', 'forward', 'build']) {
    context.subscriptions.push(vscode.commands.registerCommand('texPdfSplit.' + command, async uri => {
      try {
        const state = !uri && command === 'build' && activePreview();
        if (state) await build(state);
        else await enter(command, uri);
      }
      catch (error) { await vscode.window.showErrorMessage(message(error)); }
    }));
  }
}

function html(webview, media) {
  const url = file => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
  const origin = webview.cspSource;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${origin} 'wasm-unsafe-eval'; worker-src ${origin} blob:; style-src ${origin} 'unsafe-inline'; img-src ${origin} data: blob:; font-src ${origin} data: blob:; connect-src ${origin} blob:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${url('pdfjs/web/pdf_viewer.css')}"><link rel="stylesheet" href="${url('preview.css')}"></head>
<body><header aria-label="PDF controls">
<button id="build" class="primary" title="Save the LaTeX sources and compile the PDF (Ctrl+Enter)">Recompile</button>
<button id="source" title="Show the selected PDF position in the source editor" disabled>← Source</button>
<button id="codex" title="Add the selected passage’s source lines to Codex (Ctrl+Shift+Enter)" disabled>Add to Codex</button>
<span class="spacer"></span>
<label class="page-control"><span class="sr">Page</span><input id="page" type="number" min="1" value="1" aria-label="PDF page" disabled><span aria-hidden="true">/</span><span id="count">–</span></label>
<button id="out" aria-label="Zoom out" disabled>−</button><button id="fit" title="Fit page width" disabled>Fit</button><button id="in" aria-label="Zoom in" disabled>+</button>
</header><div id="status" role="status">Opening PDF…</div>
<main><div id="scroller" tabindex="0" aria-label="PDF pages"><div id="viewer" class="pdfViewer"></div></div></main>
<script type="module" src="${url('preview.mjs')}"></script></body></html>`;
}

module.exports = { activate };
