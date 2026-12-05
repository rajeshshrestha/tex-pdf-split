'use strict';

const vscode = require('vscode');
const path = require('node:path');
const syncGit = require('./sync-git');

const linkedHint = 'In Overleaf, use Integrations → GitHub to exchange changes with the online editor.';
const actions = {
  check: ['Check Sync Status', 'refresh'], sync: ['Synchronize', 'sync'],
  selected: ['Auto-Commit Selected Files and Synchronize', 'checklist'],
  onSave: ['Configure Auto-Commit on Save', 'save'],
  staged: ['Commit Staged Changes and Synchronize', 'git-commit'],
  review: ['Review and Merge Changes', 'git-merge'], pickBranch: ['Review an Overleaf Branch on GitHub', 'git-branch'],
  connect: ['Configure Overleaf Connection', 'plug'], finish: ['Finish Review and Synchronize', 'cloud-upload'],
  abort: ['Abort Merge Review', 'discard'], file: ['Review File', 'file-diff']
};

function overleafUrl(input) {
  let url;
  try { url = new URL(input.trim()); } catch { return; }
  if (url.protocol !== 'https:' || url.password || url.search || url.hash || (url.username && url.username !== 'git')) return;
  if (['www.overleaf.com', 'overleaf.com'].includes(url.hostname)) {
    const id = /^\/project\/([a-f\d]{24})\/?$/i.exec(url.pathname)?.[1];
    if (!id) return;
    return 'https://git@git.overleaf.com/' + id;
  }
  if (url.hostname === 'git.overleaf.com' && !/^\/[a-f\d]{24}\/?$/i.test(url.pathname)) return;
  if (url.pathname === '/') return;
  url.username = 'git';
  return url.toString();
}

function autoCommitFileFilter(dir) {
  const config = vscode.workspace.getConfiguration('texPdfSplit.sync', vscode.Uri.file(dir));
  return syncGit.autoCommitFileFilter(config.get('fileExtensions', []));
}

function registerSync(context) {
  const changed = new vscode.EventEmitter();
  let root;
  let status;
  let review;
  let hasGithub = false;
  let files = [];
  let busy = false;
  let gitApi;
  const watchKey = 'texPdfSplit.autoCommitOnSave';
  const rules = () => context.workspaceState.get(watchKey, {});
  const pending = new Map();
  let timer;
  let disposed = false;
  const tree = vscode.window.createTreeView('texPdfSplit.syncView', { treeDataProvider: {
    onDidChangeTreeData: changed.event,
    getChildren() {
      const ids = review ? ['finish', 'abort', 'onSave'] : ['check', 'sync', 'selected', 'onSave', 'staged', 'review', ...(hasGithub ? ['pickBranch'] : []), 'connect'];
      return [...ids.map(id => ({ id })), ...files.map(entry => ({ id: 'file', ...entry }))];
    },
    async getTreeItem(node) {
      const [title, icon] = actions[node.id];
      const item = new vscode.TreeItem(node.file ?? title);
      item.iconPath = new vscode.ThemeIcon(node.conflict ? 'warning' : icon);
      if (node.file) item.description = node.conflict ? 'Conflict' : 'Review';
      if (node.id === 'onSave') {
        const rule = rules()[root];
        item.description = 'Off';
        if (rule) {
          const matches = autoCommitFileFilter(root);
          const available = await syncGit.selectableFiles(root);
          const count = rule.files.filter(file => matches(file, available.get(file))).length;
          item.description = (rule.enabled ? 'On' : 'Paused') + ' · ' + count + (count === 1 ? ' file' : ' files');
        }
      }
      item.command = { command: 'texPdfSplit.sync.' + node.id, title, arguments: [node] };
      return item;
    }
  } });
  async function project() {
    const folders = vscode.workspace.workspaceFolders || [];
    const active = vscode.window.activeTextEditor?.document.uri;
    const folder = (active && vscode.workspace.getWorkspaceFolder(active)) ??
      (folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose the LaTeX project checkout' }));
    if (!folder) return;
    if (folder.uri.scheme !== 'file') throw new Error('Open a local Git checkout of the document.');
    return syncGit.value(folder.uri.fsPath, ['rev-parse', '--show-toplevel']);
  }
  async function refresh(dir) {
    if (dir !== root) status = undefined;
    root = dir;
    try { hasGithub = Boolean(root && (await destinations(root)).github); } catch { hasGithub = false; }
    review = root && await syncGit.currentReview(root);
    files = review ? await syncGit.reviewFiles(root, review) : [];
    tree.description = root ? path.basename(root) : undefined;
    tree.message = review ? 'Reviewing ' + review.label + '. Choose a file below.' : status;
    changed.fire();
  }
  async function api() {
    if (!gitApi) {
      const git = vscode.extensions.getExtension('vscode.git');
      if (git) gitApi = (await git.activate()).getAPI(1);
    }
    return gitApi;
  }
  function destinations(dir) {
    const cfg = vscode.workspace.getConfiguration('texPdfSplit.sync', vscode.Uri.file(dir));
    return syncGit.connection(dir, cfg.get('githubRemote', 'origin'));
  }
  async function settings(dir) {
    const cfg = vscode.workspace.getConfiguration('texPdfSplit.sync', vscode.Uri.file(dir));
    return { ...await destinations(dir), githubBranch: cfg.get('githubBranch'),
      overleafBranch: cfg.get('overleafBranch'), env: (await api())?.git.env };
  }
  function saved(dir) {
    const dirty = vscode.workspace.textDocuments.find(doc => doc.isDirty && doc.uri.scheme === 'file' && doc.fileName.startsWith(dir + path.sep));
    if (dirty) throw new Error('Save or revert the unsaved editor for ' + path.relative(dir, dirty.fileName) + ' before continuing.');
  }
  async function summary(state) {
    const rows = [];
    for (const tip of state.tips.slice(1)) {
      const [ahead, behind] = (await syncGit.value(state.root, ['rev-list', '--left-right', '--count', state.local.oid + '...' + tip.oid])).split(/\s+/);
      rows.push(tip.label + ' (' + tip.remote + '/' + tip.branch + '): local ' + ahead + ' ahead, ' + behind + ' behind.');
    }
    if (await syncGit.trackedChanges(state.root)) rows.push('The checkout has uncommitted tracked edits.');
    return rows.join(' ') + (state.leader ? '' : ' Merge review required.');
  }
  async function start(dir, state) {
    const candidates = [];
    for (const tip of state.tips.slice(1)) {
      if (!candidates.some(item => item.tip.oid === tip.oid) && !await syncGit.isAncestor(dir, tip.oid, state.local.oid)) {
        candidates.push({ label: tip.label + ' (' + tip.remote + '/' + tip.branch + ')', description: tip.oid.slice(0, 8), tip });
      }
    }
    if (!candidates.length) { status = 'All incoming commits are already in the local branch.'; return; }
    const selected = candidates.length === 1 ? candidates[0] : await vscode.window.showQuickPick(candidates, { title: 'Choose the incoming version for this merge' });
    if (!selected) return;
    await syncGit.startReview(state, selected.tip, () => saved(dir));
    status = undefined;
    await vscode.commands.executeCommand('texPdfSplit.syncView.focus');
  }
  async function synchronize(dir, config, automatic = false) {
    const state = await syncGit.sync(dir, config, () => saved(dir));
    if (state.result === 'diverged') {
      status = await summary(state);
      if (automatic) throw new Error('Merge review required. Open Project Sync → Review and Merge Changes.');
      const choice = await vscode.window.showWarningMessage('Sync stopped for merge review. ' + status, 'Review Changes');
      if (choice) await start(dir, state);
    } else {
      status = (state.targets.length === 1 ? state.targets[0].label + ' matches the local branch' : 'GitHub and Overleaf match the local branch') + ' at ' + state.oid.slice(0, 8) + '.';
      if (await syncGit.trackedChanges(dir)) status += ' Uncommitted tracked edits remain local.';
      if (!config.overleaf) status += ' ' + linkedHint;
      if (!automatic) void vscode.window.showInformationMessage(status);
    }
  }
  async function pickFiles(dir, watching, previous = []) {
    const available = await syncGit.selectableFiles(dir);
    const matches = autoCommitFileFilter(dir);
    const dirty = new Set(vscode.workspace.textDocuments.filter(doc => doc.isDirty && doc.uri.scheme === 'file').map(doc => doc.uri.fsPath));
    const descriptions = { '?': 'New file', A: 'Added', M: 'Modified', D: 'Deleted', T: 'Type changed' };
    const items = [];
    for (const [file, flag] of available) {
      if (!matches(file, flag)) continue;
      const unsaved = dirty.has(path.join(dir, file));
      if (watching || flag || unsaved) items.push({ label: file, description: unsaved ? 'Unsaved edits' : descriptions[flag],
        picked: watching && previous.includes(file) });
    }
    if (!items.length) {
      void vscode.window.showInformationMessage(watching
        ? 'No tracked files or matching new files are available.'
        : 'No changed tracked files or matching new files are available.');
      return;
    }
    const selected = await vscode.window.showQuickPick(items.sort((a, b) => a.label.localeCompare(b.label)), {
      title: watching ? 'Auto-commit and sync these files on save' : 'Auto-commit selected files and synchronize',
      placeHolder: watching ? 'Check the files to watch, then press Enter to enable' : 'Check the whole files to save, commit, and synchronize',
      canPickMany: true, ignoreFocusOut: true
    });
    if (!selected?.length) return selected;
    const names = selected.map(item => item.label);
    const current = await syncGit.selectableFiles(dir);
    const stillEligible = autoCommitFileFilter(dir);
    if (names.some(file => !stillEligible(file, current.get(file)))) {
      void vscode.window.showInformationMessage('The selection changed while the picker was open. Choose the files again.');
      return;
    }
    return names;
  }
  async function setRule(dir, rule) {
    const all = { ...rules() };
    if (rule) all[dir] = rule;
    else delete all[dir];
    await context.workspaceState.update(watchKey, all);
    pending.delete(dir);
    changed.fire();
  }
  async function configureOnSave(dir, cfg) {
    const previous = rules()[dir];
    if (previous) {
      const toggle = previous.enabled ? 'Pause auto-commit' : 'Resume auto-commit';
      const choice = await vscode.window.showQuickPick([toggle, 'Change file selection', 'Turn off and clear selection'], { title: 'Auto-commit on save · ' + previous.branch });
      if (!choice) return;
      if (choice === 'Turn off and clear selection') return setRule(dir);
      if (choice === toggle) {
        if (!previous.enabled && await syncGit.branch(dir) !== previous.branch) throw new Error('Check out ' + previous.branch + ' to resume auto-commit.');
        return setRule(dir, { ...previous, enabled: !previous.enabled });
      }
    }
    const activeBranch = await syncGit.branch(dir);
    const selected = await pickFiles(dir, true, previous?.files);
    if (!selected) return;
    if (!selected.length) return setRule(dir);
    const state = await syncGit.inspect(dir, cfg);
    if (state.local.branch !== activeBranch) throw new Error('The branch changed while selecting files. Select the files again.');
    await setRule(dir, { branch: activeBranch, files: selected, enabled: true });
  }
  function schedule() {
    if (disposed || !pending.size) return;
    clearTimeout(timer);
    timer = setTimeout(flushSaves, 1500);
  }
  async function flushSaves() {
    if (disposed || !pending.size) return;
    if (busy) { schedule(); return; }
    const [dir, batch] = pending.entries().next().value;
    pending.delete(dir);
    const rule = rules()[dir];
    if (!rule?.enabled) { schedule(); return; }
    busy = true;
    try {
      const selected = [...batch].filter(file => rule.files.includes(file));
      if (selected.length && await syncGit.commitFiles(dir, selected, rule.branch, autoCommitFileFilter(dir))) {
        await synchronize(dir, await settings(dir), true);
      }
    } catch (error) {
      await setRule(dir, { ...rule, enabled: false });
      status = 'Auto-commit paused. ' + error.message;
      void vscode.window.showWarningMessage(status);
    } finally {
      try { if (dir === root) await refresh(dir); } finally { busy = false; schedule(); }
    }
  }
  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(doc => {
    if (doc.uri.scheme !== 'file' || !vscode.workspace.getWorkspaceFolder(doc.uri)) return;
    for (const [dir, rule] of Object.entries(rules())) {
      const file = path.relative(dir, doc.uri.fsPath).split(path.sep).join('/');
      if (!rule.enabled || !rule.files.includes(file)) continue;
      if (!pending.has(dir)) pending.set(dir, new Set());
      pending.get(dir).add(file);
      schedule();
    }
  }), vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('texPdfSplit.sync.fileExtensions')) changed.fire();
  }), { dispose() { disposed = true; clearTimeout(timer); pending.clear(); } });
  async function configure(dir) {
    const names = await syncGit.remotes(dir);
    let current;
    try { current = await destinations(dir); } catch { current = {}; }
    const direct = names.includes(current.overleaf) ? current.overleaf : undefined;
    const ordered = direct ? [direct, ...names.filter(name => name !== direct)] : names;
    const choices = ordered.map(remote => ({ label: 'Use Overleaf remote ' + remote, remote }));
    choices.push({ label: 'Connect an Overleaf Git URL', mode: 'url' });
    if (names.length > 1) choices.push({ label: 'Synchronize with Overleaf and GitHub', mode: 'both' });
    const others = names.filter(name => name !== direct);
    if (others.length) choices.push({ label: 'Use the linked GitHub repository', mode: 'linked' });
    const choice = await vscode.window.showQuickPick(choices, { title: 'Overleaf connection for ' + path.basename(dir) });
    if (!choice) return;
    const pick = (remotes, title) => remotes.length === 1 ? remotes[0] : vscode.window.showQuickPick(remotes, { title });
    let overleaf = choice.remote;
    let github;
    if (choice.mode === 'url') {
      const input = await vscode.window.showInputBox({ title: 'Overleaf project or Git URL', placeHolder: 'https://git.overleaf.com/…',
        prompt: 'Paste the project URL or the HTTPS URL from Overleaf’s Git integration.',
        validateInput: val => overleafUrl(val) ? undefined : 'Enter an HTTPS project or Git URL without a token or password.' });
      if (!input) return;
      const url = overleafUrl(input);
      for (const name of names) {
        const stored = await syncGit.value(dir, ['config', '--get', 'remote.' + name + '.url']);
        if (overleafUrl(stored) === url) { overleaf = name; break; }
      }
      if (!overleaf) {
        overleaf = 'overleaf';
        for (let n = 2; names.includes(overleaf); n++) overleaf = 'overleaf-' + n;
        await syncGit.git(dir, ['remote', 'add', overleaf, url]);
      }
    } else if (choice.mode === 'both') {
      overleaf = await pick(ordered, 'Choose the Overleaf remote');
      if (!overleaf) return;
      github = await pick(names.filter(name => name !== overleaf), 'Choose the GitHub remote');
      if (!github) return;
    } else if (choice.mode === 'linked') {
      github = await pick(others, 'Choose the GitHub remote linked in Overleaf');
      if (!github) return;
    }
    await syncGit.git(dir, ['config', '--local', 'texpdfsplit.connection', JSON.stringify({ overleaf, github })]);
    status = overleaf ? 'Overleaf uses ' + overleaf + '.' + (github ? ' GitHub uses ' + github + '.' : '')
      : 'Using ' + github + '. ' + linkedHint;
  }
  async function fileAction(dir, node) {
    const current = await syncGit.currentReview(dir);
    if (!current || !files.some(entry => entry.file === node?.file)) throw new Error('Refresh the active merge review to select a file.');
    const name = node.file;
    const uri = vscode.Uri.file(path.join(dir, name));
    const choices = [
      ...(node.conflict ? [{ label: 'Open Merge Editor', id: 'merge' }] : []),
      { label: 'Compare Current and Incoming', id: 'diff' },
      { label: 'Edit Working File', id: 'open' },
      { label: 'Keep Current File', description: current.branch, id: 'current' },
      { label: 'Take Incoming File', description: current.label, id: 'incoming' },
      { label: 'Stage Edited Resolution', id: 'edited' }
    ];
    const choice = await vscode.window.showQuickPick(choices, { title: name });
    if (!choice) return;
    if (choice.id === 'merge') return vscode.commands.executeCommand('git.openMergeEditor', uri);
    if (choice.id === 'open') return vscode.window.showTextDocument(uri, { preview: false });
    if (choice.id === 'diff') {
      const git = await api();
      return vscode.commands.executeCommand('vscode.diff', git.toGitUri(uri, current.current), git.toGitUri(uri, current.incoming), name + ' (Current ↔ Incoming)');
    }
    saved(dir);
    if (choice.id !== 'edited' && !await vscode.window.showWarningMessage('Replace the reviewed working copy of ' + name + ' with the selected version? A deletion on that side removes the file.', { modal: true }, choice.label)) return;
    await syncGit.resolveFile(dir, current, name, choice.id);
  }
  async function run(id, node) {
    if (busy) return;
    busy = true;
    let dir;
    try {
      dir = (review && root) || await project();
      if (!dir) return;
      await refresh(dir);
      tree.description = actions[id][0] + '…';
      if (id === 'connect') return await configure(dir);
      const cfg = await settings(dir);
      if (id === 'onSave') return await configureOnSave(dir, cfg);
      if (id === 'file') return await fileAction(dir, node);
      if (id === 'abort') {
        saved(dir);
        if (await vscode.window.showWarningMessage('Abort this merge and discard the resolutions made during this review?', { modal: true }, 'Abort Merge')) {
          await syncGit.abortReview(dir); status = 'Merge review aborted.';
        }
        return;
      }
      if (id === 'finish') {
        if (!await vscode.window.showInformationMessage('Commit the staged merge result and synchronize ' +
          ('with ' + [cfg.overleaf && 'Overleaf', cfg.github && 'GitHub'].filter(Boolean).join(' and ') + '?'), { modal: true }, 'Commit and Synchronize')) return;
        await syncGit.finishReview(dir, () => saved(dir));
      } else if (review) { await vscode.commands.executeCommand('texPdfSplit.syncView.focus'); return; }
      if (id === 'sync' || id === 'finish') return await synchronize(dir, cfg);
      if (id === 'selected') {
        const activeBranch = await syncGit.branch(dir);
        const selected = await pickFiles(dir, false);
        if (!selected?.length) return;
        const state = await syncGit.inspect(dir, cfg);
        if (state.local.branch !== activeBranch) throw new Error('The branch changed while selecting files. Select the files again.');
        const paths = new Set(selected.map(file => path.join(dir, file)));
        for (const doc of vscode.workspace.textDocuments) {
          if (doc.isDirty && doc.uri.scheme === 'file' && paths.has(doc.uri.fsPath) && !await doc.save()) throw new Error('Could not save ' + doc.fileName);
        }
        if (await syncGit.commitFiles(dir, selected, activeBranch, autoCommitFileFilter(dir))) await synchronize(dir, cfg);
        else void vscode.window.showInformationMessage('No eligible changes remain in the selected files.');
        return;
      }
      if (id === 'staged') {
        const selection = await syncGit.stagedTree(dir);
        if (!selection) {
          await vscode.commands.executeCommand('workbench.view.scm');
          void vscode.window.showInformationMessage('Stage the files or selected lines to publish, then run Commit Staged Changes and Synchronize.');
          return;
        }
        await syncGit.inspect(dir, cfg);
        const msg = await vscode.window.showInputBox({ title: 'Commit the staged changes and synchronize', prompt: 'Enter a commit message for the selected changes.', validateInput: text => text.trim() ? undefined : 'Enter a commit message.' });
        if (msg) { await syncGit.commitStaged(dir, selection, msg.trim()); await synchronize(dir, cfg); }
        return;
      }
      let extra;
      if (id === 'pickBranch') {
        if (!cfg.github || cfg.github.startsWith('-') || !(await syncGit.remotes(dir)).includes(cfg.github)) throw new Error('Choose an existing GitHub remote in the extension settings.');
        const { stdout } = await syncGit.git(dir, ['ls-remote', '--heads', cfg.github], [0], cfg.env);
        const names = stdout.trim().split('\n').filter(Boolean).map(line => line.split('\trefs/heads/')[1]);
        extra = await vscode.window.showQuickPick(names.sort((a,b) => Number(/^overleaf/i.test(b)) - Number(/^overleaf/i.test(a)) || a.localeCompare(b)), { title: 'Choose the Overleaf conflict branch on GitHub' });
        if (!extra) return;
      }
      const state = await syncGit.inspect(dir, cfg, extra);
      status = await summary(state);
      if (id === 'check') {
        if (!cfg.overleaf) status += ' ' + linkedHint;
        await vscode.commands.executeCommand('texPdfSplit.syncView.focus');
      }
      else await start(dir, state);
    } catch (error) {
      status = error.message;
      void vscode.window.showErrorMessage('Project Sync: ' + status);
    } finally {
      try { if (dir) await refresh(dir); } finally { busy = false; }
    }
  }
  for (const id of Object.keys(actions)) {
    context.subscriptions.push(vscode.commands.registerCommand('texPdfSplit.sync.' + id, node => run(id, node)));
  }
  tree.onDidChangeVisibility(async ({ visible }) => {
    const folders = vscode.workspace.workspaceFolders;
    if (!visible || busy || folders?.length !== 1 || folders[0].uri.scheme !== 'file') return;
    try { await refresh(await syncGit.value(folders[0].uri.fsPath, ['rev-parse', '--show-toplevel'])); } catch { /* The workspace need not be a Git checkout. */ }
  }, undefined, context.subscriptions);
  context.subscriptions.push(tree, changed);
}

module.exports = { registerSync };
