'use strict';

const vscode = require('vscode');
const path = require('node:path');
const { indexDocument, groupNames } = require('./document-index');

const icon = {
  Outline: 'list-tree', Tables: 'table', Figures: 'graph', Algorithms: 'list-ordered',
  Equations: 'symbol-operator', Theorems: 'book', Symbols: 'symbol-method', Labels: 'tag'
};
const kinds = { Tables: 'Table', Figures: 'Figure', Algorithms: 'Algorithm', Equations: 'Equation' };
const mathSymbols = [
  ['α','alpha'], ['β','beta'], ['γ','gamma'], ['δ','delta'], ['ε','epsilon'], ['θ','theta'], ['λ','lambda'],
  ['μ','mu'], ['ν','nu'], ['π','pi'], ['ρ','rho'], ['σ','sigma'], ['τ','tau'], ['φ','phi'], ['ω','omega'],
  ['Γ','Gamma'], ['Δ','Delta'], ['Θ','Theta'], ['Λ','Lambda'], ['Σ','Sigma'], ['Φ','Phi'], ['Ω','Omega'],
  ['∈','in'], ['∉','notin'], ['⊆','subseteq'], ['≤','leq'], ['≥','geq'], ['≈','approx'], ['≠','neq'],
  ['∞','infty'], ['∑','sum'], ['∏','prod'], ['∫','int'], ['∂','partial'], ['∇','nabla'], ['×','times'],
  ['⊗','otimes'], ['⊙','odot'], ['→','rightarrow'], ['⇒','Rightarrow'], ['∀','forall'], ['∃','exists']
];
const isTex = editor => editor?.document.uri.scheme === 'file' && /\.tex$/i.test(editor.document.fileName);

function titleOf(item) {
  if (!item.number || ['Symbols', 'Labels'].includes(item.group)) return item.title;
  const prefix = kinds[item.group] ? kinds[item.group] + ' ' : '';
  return prefix + item.number + '  ' + item.title;
}

function registerNavigator(context, { readText, resolveRoot, pdfFor, showPdf, chooseRoot }) {
  let root, model, timer, generation = 0, discovery = 0, pending, disposed = false;
  let watchers = [];
  const changed = new vscode.EventEmitter();
  const locations = new Map();
  const categories = groupNames.map(group => ({ group, category: true }));
  context.subscriptions.push(changed);
  function treeItem(node) {
    if (node.category) {
      const count = model?.groups[node.group].length || 0;
      const item = new vscode.TreeItem(node.group, count ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
      item.id = 'category:' + node.group;
      item.description = String(count);
      item.iconPath = new vscode.ThemeIcon(icon[node.group]);
      return item;
    }
    const state = node.children?.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(titleOf(node), state);
    item.id = [node.group, node.file, node.line, node.column].join(':');
    item.iconPath = new vscode.ThemeIcon(icon[node.group]);
    item.description = node.group === 'Symbols' ? node.detail : node.ref && node.ref !== node.title ? node.ref : undefined;
    const source = path.relative(path.dirname(root), node.file) + ':' + (node.line + 1);
    item.tooltip = [node.title, node.ref, node.detail, node.page && 'Printed page ' + node.page, source].filter(Boolean).join('\n');
    item.contextValue = node.group === 'Symbols' ? 'symbol' : node.ref ? 'reference' : 'entry';
    item.command = { command: 'texPdfSplit.goToEntry', title: 'Go to Source', arguments: [node] };
    return item;
  }
  function view(id, getChildren) {
    const tree = vscode.window.createTreeView(id, {
      treeDataProvider: { getTreeItem: treeItem, getChildren, getParent: node => locations.get(node), onDidChangeTreeData: changed.event },
      showCollapseAll: true
    });
    context.subscriptions.push(tree, tree.onDidChangeVisibility(({ visible }) => {
      if (visible && !root) void discover();
    }));
    return tree;
  }
  const outline = view('texPdfSplit.outline', node => node ? node.children : model?.outline || []);
  const index = view('texPdfSplit.index', node => node?.category ? model?.groups[node.group] || [] : !node && model ? categories : []);

  function schedule() {
    clearTimeout(timer);
    generation++;
    timer = setTimeout(() => { void refresh(); }, 250);
  }
  function track(uri) {
    if (uri.fsPath === root || model?.files.has(uri.fsPath)) schedule();
  }
  async function refresh() {
    clearTimeout(timer);
    if (!root || disposed) return;
    const token = ++generation;
    pending = (async () => {
      try {
        const aux = pdfFor(root).replace(/\.pdf$/i, '.aux');
        const next = await indexDocument(root, readText, aux);
        if (token !== generation || disposed) return;
        model = next;
        locations.clear();
        function parents(nodes, parent) {
          for (const node of nodes) {
            locations.set(node, parent);
            if (node.children) parents(node.children, node);
          }
        }
        parents(next.outline, undefined);
        for (const category of categories) parents(next.groups[category.group], category);
        outline.description = path.basename(root);
        outline.message = next.outline.length ? undefined : 'No section headings found in this document.';
        index.message = undefined;
      } catch (error) {
        if (token !== generation || disposed) return;
        model = undefined;
        outline.message = index.message = 'Could not index the document. ' + error.message;
      }
      changed.fire();
    })();
    await pending;
  }
  async function setProject(file) {
    if (!file || disposed) return;
    discovery++;
    if (file === root) { await pending; return; }
    root = file;
    model = undefined;
    locations.clear();
    for (const watcher of watchers) watcher.dispose();
    const dirs = new Set([path.dirname(root), path.dirname(pdfFor(root))]);
    watchers = Array.from(dirs, dir => {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), '**/*.{tex,ltx,aux,sty,cls,def}'));
      watcher.onDidCreate(track); watcher.onDidChange(track); watcher.onDidDelete(track);
      return watcher;
    });
    await refresh();
  }
  async function discover() {
    const token = ++discovery;
    const active = vscode.window.activeTextEditor;
    const folder = vscode.workspace.workspaceFolders?.[0];
    const uri = isTex(active) ? active.document.uri : folder && vscode.Uri.joinPath(folder.uri, 'main.tex');
    if (!uri) return;
    try {
      const found = await resolveRoot(uri, false);
      if (found && token === discovery && !disposed) await setProject(found);
    } catch { /* The welcome view offers an explicit root picker. */ }
  }
  async function currentModel() {
    if (!root) await discover();
    if (!root) await setProject(await chooseRoot([]));
    if (root) await refresh();
    return model;
  }
  function register(id, fn) {
    context.subscriptions.push(vscode.commands.registerCommand('texPdfSplit.' + id, async (...args) => {
      try { return await fn(...args); }
      catch (error) { await vscode.window.showErrorMessage(error.message); }
    }));
  }
  async function goTo(node) {
    if (!node?.file) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(node.file));
    const pos = doc.validatePosition(new vscode.Position(node.line, node.column));
    const selection = new vscode.Selection(pos, pos);
    const editor = await vscode.window.showTextDocument(doc, { selection, viewColumn: vscode.ViewColumn.One, preview: false });
    editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    return editor;
  }
  async function insert(text, editor = vscode.window.activeTextEditor) {
    if (!isTex(editor)) { await vscode.window.showInformationMessage('Place the cursor in a TeX source file first.'); return; }
    await editor.edit(edit => { for (const selection of editor.selections) edit.replace(selection, text); });
  }
  register('showNavigator', async () => {
    await vscode.commands.executeCommand('texPdfSplit.outline.focus');
    if (!root) await discover();
  });
  register('chooseRoot', async () => setProject(await chooseRoot([])));
  register('refreshIndex', async () => root ? refresh() : discover());
  register('goToEntry', goTo);
  register('entryPdf', async node => {
    const editor = await goTo(node);
    if (editor) await showPdf(editor.document.uri, root);
  });
  register('copyRef', async node => { if (node?.ref) await vscode.env.clipboard.writeText('\\ref{' + node.ref + '}'); });
  register('insertRef', async node => { if (node?.ref) await insert('\\ref{' + node.ref + '}'); });
  register('insertDefinedSymbol', async node => { if (node?.group === 'Symbols') await insert(node.title); });
  register('findEntry', async () => {
    const doc = await currentModel();
    if (!doc) return;
    const entries = [...locations.keys()].map(node => ({
      label: '$(' + icon[node.group] + ') ' + titleOf(node), description: node.group,
      detail: [node.ref, node.section, path.relative(path.dirname(doc.root), node.file) + ':' + (node.line + 1)].filter(Boolean).join(' · '), node
    }));
    const picked = await vscode.window.showQuickPick(entries, { title: 'Find a document entry', placeHolder: 'Search by title, label, section, or filename', matchOnDescription: true, matchOnDetail: true });
    if (picked) await goTo(picked.node);
  });
  register('insertMathSymbol', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!isTex(editor)) { await vscode.window.showInformationMessage('Place the cursor in a TeX source file first.'); return; }
    const picks = mathSymbols.map(([glyph, name]) => ({ label: glyph + '   \\' + name, text: '\\' + name }));
    const picked = await vscode.window.showQuickPick(picks, { title: 'Insert a math symbol', placeHolder: 'Search by glyph or LaTeX command' });
    if (picked) await insert(picked.text, editor);
  });
  register('revealSection', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!isTex(editor) || !await currentModel()) return;
    const line = editor.selection.active.line;
    const node = [...locations.keys()].filter(n => n.group === 'Outline' && n.file === editor.document.fileName && n.line <= line).at(-1);
    if (node) await outline.reveal(node, { focus: true, select: true });
    else await vscode.window.showInformationMessage('There is no preceding heading in this source file.');
  });
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(e => { if (e.contentChanges.length) track(e.document.uri); }),
    vscode.workspace.onDidCloseTextDocument(doc => track(doc.uri)),
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (!isTex(editor) || (!outline.visible && !index.visible) || model?.files.has(editor.document.fileName)) return;
      void discover();
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('texPdfSplit.rootFile') || event.affectsConfiguration('texPdfSplit.pdfFile')) {
        root = undefined; model = undefined; generation++; locations.clear(); changed.fire(); void discover();
      }
    }),
    { dispose() { disposed = true; clearTimeout(timer); for (const w of watchers) w.dispose(); } }
  );
  return { setProject, refresh: schedule };
}

module.exports = { registerNavigator };
