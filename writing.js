'use strict';

const vscode = require('vscode');
const path = require('node:path');
const tools = require('./writing-tools');

const selector = ['latex', 'tex'].flatMap(language => ['file', 'untitled'].map(scheme => ({ language, scheme })));
const config = doc => vscode.workspace.getConfiguration('texPdfSplit', doc?.uri);
const cwd = doc => doc?.uri.scheme === 'file' ? path.dirname(doc.uri.fsPath) : undefined;

function registerWriting(context, output) {
  const lint = vscode.languages.createDiagnosticCollection('TeXLeaf ChkTeX');
  const spelling = vscode.languages.createDiagnosticCollection('TeXLeaf spelling');
  const status = vscode.languages.createLanguageStatusItem('texPdfSplit.writingStatus', selector);
  const jobs = new Map(), failures = new Map();
  const checkCommand = 'texPdfSplit.checkWritingTools';

  function report(tool, error) {
    if (error && failures.get(tool) !== error.message) output.appendLine(error.message);
    if (error) failures.set(tool, error.message);
    else failures.delete(tool);
    status.name = 'TeXLeaf writing tools';
    status.text = failures.size ? 'TeXLeaf writing tools need attention' : 'TeXLeaf writing tools';
    status.severity = failures.size ? vscode.LanguageStatusSeverity.Warning : vscode.LanguageStatusSeverity.Information;
    status.detail = [...failures.values()].join('\n') || 'ChkTeX, Aspell, and latexindent';
    status.command = { command: checkCommand, title: 'Check Writing Tools' };
  }

  function cancel(uri) {
    const key = uri.toString();
    const job = jobs.get(key);
    if (job) { clearTimeout(job.timer); job.controller.abort(); jobs.delete(key); }
  }

  async function analyze(doc, controller) {
    const version = doc.version, settings = config(doc), text = doc.getText();
    const context = { cwd: cwd(doc), signal: controller.signal };
    const current = () => !doc.isClosed && !controller.signal.aborted && doc.version === version;
    async function update(collection, tool, getDiagnostics) {
      try {
        const items = await getDiagnostics();
        if (current()) { collection.set(doc.uri, items); report(tool); }
      } catch (error) {
        if (current()) { collection.delete(doc.uri); report(tool, error); }
      }
    }
    const tasks = [];
    if (settings.get('lint.enabled')) tasks.push(update(lint, 'chktex', async () =>
      (await tools.lint(text, context)).map(issue => {
        const severity = { Error: vscode.DiagnosticSeverity.Error, Message: vscode.DiagnosticSeverity.Information }[issue.level] ?? vscode.DiagnosticSeverity.Warning;
        const d = new vscode.Diagnostic(new vscode.Range(issue.line, issue.start, issue.line, issue.end), issue.message, severity);
        d.source = 'TeXLeaf (ChkTeX)'; d.code = issue.code;
        return d;
      })));
    if (settings.get('spelling.enabled')) tasks.push(update(spelling, 'aspell', async () =>
      (await tools.spell(text, settings.get('spelling.language'), settings.get('spelling.words'), context)).map(issue => {
        const d = new vscode.Diagnostic(new vscode.Range(issue.line, issue.start, issue.line, issue.end),
          'Possible misspelling of “' + issue.word + '”.', vscode.DiagnosticSeverity.Information);
        d.source = 'TeXLeaf spelling'; d.code = 'spelling'; d.spellingIssue = issue;
        return d;
      })));
    await Promise.all(tasks);
  }

  function schedule(doc) {
    if (!vscode.languages.match(selector, doc)) return;
    cancel(doc.uri);
    const settings = config(doc);
    if (!settings.get('lint.enabled')) lint.delete(doc.uri);
    if (!settings.get('spelling.enabled')) spelling.delete(doc.uri);
    if (!settings.get('lint.enabled') && !settings.get('spelling.enabled')) return;
    const key = doc.uri.toString(), controller = new AbortController();
    const timer = setTimeout(async () => {
      try { await analyze(doc, controller); }
      finally { if (jobs.get(key)?.controller === controller) jobs.delete(key); }
    }, 500);
    jobs.set(key, { timer, controller });
  }

  function scheduleVisible() {
    for (const editor of vscode.window.visibleTextEditors) schedule(editor.document);
  }

  report();
  context.subscriptions.push(lint, spelling, status,
    vscode.window.onDidChangeVisibleTextEditors(scheduleVisible),
    vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (contentChanges.length && vscode.window.visibleTextEditors.some(e => e.document === document)) schedule(document);
    }),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('texPdfSplit.lint') && !event.affectsConfiguration('texPdfSplit.spelling')) return;
      for (const doc of vscode.workspace.textDocuments) cancel(doc.uri);
      lint.clear(); spelling.clear(); report('chktex'); report('aspell'); scheduleVisible();
    }),
    vscode.workspace.onDidCloseTextDocument(doc => { cancel(doc.uri); lint.delete(doc.uri); spelling.delete(doc.uri); }),
    { dispose() { for (const job of jobs.values()) { clearTimeout(job.timer); job.controller.abort(); } jobs.clear(); } },
    vscode.languages.registerDocumentFormattingEditProvider(selector, {
      async provideDocumentFormattingEdits(doc, options, token) {
        if (token.isCancellationRequested) return [];
        const version = doc.version, source = doc.getText(), controller = new AbortController();
        const listener = token.onCancellationRequested(() => controller.abort());
        try {
          const formatted = await tools.format(source, options, doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n', controller.signal);
          if (controller.signal.aborted || doc.version !== version) return [];
          report('latexindent');
          if (source === formatted) return [];
          return [vscode.TextEdit.replace(new vscode.Range(doc.positionAt(0), doc.positionAt(source.length)), formatted)];
        } catch (error) {
          if (!controller.signal.aborted) { report('latexindent', error); void vscode.window.showErrorMessage(error.message); }
          return [];
        } finally { listener.dispose(); }
      }
    }),
    vscode.languages.registerCodeActionsProvider(selector, {
      provideCodeActions(doc, range) {
        const actions = [];
        for (const d of spelling.get(doc.uri) || []) {
          if (!d.range.intersection(range)) continue;
          const { word, suggestions } = d.spellingIssue;
          if (doc.getText(d.range) !== word) continue;
          for (const replacement of suggestions) {
            const action = new vscode.CodeAction('Change to “' + replacement + '”', vscode.CodeActionKind.QuickFix);
            action.diagnostics = [d]; action.edit = new vscode.WorkspaceEdit();
            action.edit.replace(doc.uri, d.range, replacement); actions.push(action);
          }
          const allow = new vscode.CodeAction('Add “' + word + '” to TeXLeaf’s word list', vscode.CodeActionKind.QuickFix);
          allow.diagnostics = [d]; allow.command = { command: 'texPdfSplit.addSpellingWord', title: allow.title, arguments: [doc.uri, word] };
          actions.push(allow);
        }
        return actions;
      }
    }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
    vscode.commands.registerCommand('texPdfSplit.addSpellingWord', async (uri, word) => {
      if (!uri || typeof word !== 'string' || !word) return;
      const settings = vscode.workspace.getConfiguration('texPdfSplit', uri);
      const words = settings.get('spelling.words');
      if (!words.includes(word)) await settings.update('spelling.words', [...words, word],
        vscode.workspace.getWorkspaceFolder(uri) ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Global);
    }),
    vscode.commands.registerCommand(checkCommand, async () => {
      const doc = vscode.window.activeTextEditor?.document;
      const ctx = { cwd: cwd(doc) };
      output.show(true);
      for (const [tool, probe] of [
        ['chktex', () => tools.lint('A sentence.\n', ctx)],
        ['aspell', () => tools.spell('A sentence.\n', config(doc).get('spelling.language'), [], ctx)],
        ['latexindent', () => tools.format('A sentence.\n', { tabSize: 2, insertSpaces: true }, '\n')]
      ]) {
        try { await probe(); report(tool); output.appendLine(tool + ' is ready.'); }
        catch (error) { failures.delete(tool); report(tool, error); }
      }
      scheduleVisible();
    }));
  scheduleVisible();
}

module.exports = { registerWriting };
