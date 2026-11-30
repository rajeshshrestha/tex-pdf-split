'use strict';

const vscode = require('vscode');

const sentenceBreaks = new Intl.Segmenter('en', { granularity: 'sentence' });
const paragraphBoundary = /^\s*(?:$|%|\\(?:begin|end|part|chapter|(?:sub)*section|paragraph|subparagraph|item|label)\b)/;
const sourceTokens = /\\(?:[\w@]*(?:ref|cite)\w*|input|include|includegraphics|label|url|href)\*?(?:\[[^\]]*\])*\{[^}]*\}|\\(?:[a-zA-Z@]+\*?|.)|%|[^\s%\\]+/gu;

function* syncWords(text) {
  for (const match of text.matchAll(sourceTokens)) {
    const word = match[0];
    if (word === '%') break;
    // Preserve the editor's own citation, file and URL links.
    if ((word.startsWith('\\') && word.includes('{')) || /^(?:https?:\/\/|mailto:)/i.test(word)) continue;
    yield [match.index, match.index + word.length];
  }
}

function sentenceAt(editor) {
  const doc = editor.document;
  const cursor = editor.selection.active;
  const line = doc.lineAt(cursor.line);
  if (paragraphBoundary.test(line.text)) return line.range;
  let first = cursor.line;
  let last = cursor.line;
  while (first > 0 && !paragraphBoundary.test(doc.lineAt(first - 1).text)) first--;
  while (last + 1 < doc.lineCount && !paragraphBoundary.test(doc.lineAt(last + 1).text)) last++;
  const start = new vscode.Position(first, 0);
  const text = doc.getText(new vscode.Range(start, doc.lineAt(last).range.end));
  const offset = doc.offsetAt(start);
  const index = Math.min(doc.offsetAt(cursor) - offset, text.length - 1);
  // Treat TeX's soft line breaks as spaces while preserving source offsets.
  const segment = sentenceBreaks.segment(text.replace(/[\r\n]/g, ' ')).containing(index);
  if (!segment) return line.range;
  const from = offset + segment.index;
  return new vscode.Range(doc.positionAt(from + segment.segment.length - segment.segment.trimStart().length),
    doc.positionAt(from + segment.segment.trimEnd().length));
}

async function addToCodex(editor) {
  if (!(await vscode.commands.getCommands(true)).includes('chatgpt.addToThread')) {
    const action = 'Show Codex Extension';
    if (await vscode.window.showInformationMessage('Enable the OpenAI Codex extension to add a TeX passage to chat.', action) === action) {
      await vscode.commands.executeCommand('extension.open', 'openai.chatgpt');
    }
    return;
  }
  if (vscode.window.activeTextEditor !== editor) return;
  if (editor.selection.isEmpty) {
    const range = sentenceAt(editor);
    if (!editor.document.getText(range).trim()) {
      await vscode.window.showInformationMessage('Select a passage or place the cursor in a sentence to add it to Codex.');
      return;
    }
    editor.selection = new vscode.Selection(range.start, range.end);
  }
  await vscode.commands.executeCommand('chatgpt.addToThread');
}

function registerSourceLinks(context, showPdf) {
  // Native document links underline every word by default. Keep prose readable
  // while retaining VS Code's link cursor, hover and modifier-click handling.
  const prose = vscode.window.createTextEditorDecorationType({ textDecoration: 'none !important' });
  function styleVisibleText(editor) {
    if (editor.document.uri.scheme !== 'file' || !/\.tex$/i.test(editor.document.fileName)) return;
    const ranges = [];
    for (const visible of editor.visibleRanges) {
      for (let line = visible.start.line; line <= visible.end.line; line++) {
        const text = editor.document.lineAt(line).text;
        let start;
        let end;
        for (const [from, to] of syncWords(text)) {
          if (start === undefined || text.slice(end, from).trim()) {
            if (start !== undefined) ranges.push(new vscode.Range(line, start, line, end));
            start = from;
          }
          end = to;
        }
        if (start !== undefined) ranges.push(new vscode.Range(line, start, line, end));
      }
    }
    editor.setDecorations(prose, ranges);
  }
  vscode.window.visibleTextEditors.forEach(styleVisibleText);
  context.subscriptions.push(prose,
    vscode.window.onDidChangeVisibleTextEditors(editors => editors.forEach(styleVisibleText)),
    vscode.window.onDidChangeTextEditorVisibleRanges(({ textEditor }) => styleVisibleText(textEditor)),
    vscode.workspace.onDidChangeTextDocument(({ document }) => {
      for (const editor of vscode.window.visibleTextEditors) if (editor.document === document) styleVisibleText(editor);
    }));
  const provider = {
    provideDocumentLinks(doc, token) {
      const links = [];
      const source = doc.uri.toString();
      for (let line = 0; line < doc.lineCount; line++) {
        if (token.isCancellationRequested) break;
        for (const [from, to] of syncWords(doc.lineAt(line).text)) {
          const range = new vscode.Range(line, from, line, to);
          const link = new vscode.DocumentLink(range);
          link.source = source;
          link.tooltip = 'Show in compiled PDF';
          links.push(link);
        }
      }
      return links;
    },
    resolveDocumentLink(link) {
      const { line, character } = link.range.start;
      link.target = vscode.Uri.from({ scheme: 'command', path: 'texPdfSplit.forwardAt',
        query: JSON.stringify([link.source, line, character]) });
      return link;
    }
  };
  context.subscriptions.push(vscode.languages.registerDocumentLinkProvider({ scheme: 'file', pattern: '**/*.[tT][eE][xX]' }, provider),
    vscode.commands.registerCommand('texPdfSplit.forwardAt', async (source, line, character) => {
      const editor = vscode.window.activeTextEditor;
      if (editor?.document.uri.toString() !== source || !Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) return;
      const pos = editor.document.validatePosition(new vscode.Position(line, character));
      await showPdf(editor.document.uri, pos);
    }));
}

module.exports = { registerSourceLinks, addToCodex };
