'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { mask, argument } = require('./document-index');

function runTool(name, args, input, { cwd, signal }, successCodes = [0]) {
  return new Promise((resolve, reject) => {
    const child = execFile(name, args, {
      cwd, signal, windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024
    }, (error, stdout, stderr) => {
      if (!error || (!error.killed && successCodes.includes(error.code))) return resolve(stdout);
      if (error.name === 'AbortError') return reject(error);
      const detail = error.code === 'ENOENT' ? 'Install it on the workspace host and make it available on PATH.' :
        (stderr.trim() || error.message).slice(0, 900);
      reject(new Error(name + ': ' + detail));
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end(input);
  });
}

function utf16Column(bytes, offset) {
  return bytes.subarray(0, Math.max(0, offset)).toString('utf8').length;
}

async function lint(text, context) {
  const output = await runTool('chktex', ['-q', '-I0', '-S', 'TabSize=1', '-f', '%l:%c:%d:%k:%n:%m\n'], text, context, [0, 1, 2, 3]);
  const lines = text.split(/\r?\n/);
  const issues = [];
  for (const row of output.split(/\r?\n/)) {
    const match = /^(\d+):(\d+):(\d+):([^:]+):(\d+):(.*)$/.exec(row);
    if (!match) continue;
    const line = Number(match[1]) - 1;
    if (line < 0 || line >= lines.length) continue;
    const bytes = Buffer.from(lines[line]);
    const from = Math.max(0, Number(match[2]) - 1);
    issues.push({ line, start: utf16Column(bytes, from), end: utf16Column(bytes, from + Math.max(1, Number(match[3]))),
      level: match[4], code: Number(match[5]), message: match[6] });
  }
  return issues;
}

const opaqueEnvironment = /^(?:equation|align(?:at)?|flalign|gather|multline|eqnarray|math|displaymath|tikzpicture|minted|lstlisting|verbatim|Verbatim|comment)\*?$/;
const keyCommand = /^\\(?:[A-Za-z]*cite[A-Za-z]*|[A-Za-z]*ref|label|url|path|includegraphics|include|input|usepackage|documentclass|bibliography|bibliographystyle|addbibresource)\*?$/i;

function spellingText(source) {
  const text = mask(source);
  const tokens = /\\(?:[A-Za-z@]+\*?|[^\r\n])|\$\$?|\bhttps?:\/\/[^\s{}]+/g;
  const result = [];
  let from = 0, closeMath = '', mathStart = 0;
  function hide(start, end) {
    result.push(text.slice(from, start), text.slice(start, end).replace(/[^\r\n]/g, ' '));
    from = end;
  }
  let match;
  while ((match = tokens.exec(text))) {
    const token = match[0];
    if (closeMath) {
      if (token === closeMath) { hide(mathStart, tokens.lastIndex); closeMath = ''; }
      continue;
    }
    if (token === '$' || token === '$$' || token === '\\(' || token === '\\[') {
      mathStart = match.index;
      closeMath = token === '\\(' ? '\\)' : token === '\\[' ? '\\]' : token;
    } else if (token === '\\begin') {
      const env = argument(text, tokens.lastIndex);
      if (!env || !opaqueEnvironment.test(env.value)) continue;
      const closing = new RegExp('\\\\end\\s*\\{' + env.value.replace('*', '\\*') + '\\}', 'g');
      closing.lastIndex = env.end;
      tokens.lastIndex = closing.exec(text) ? closing.lastIndex : text.length;
      hide(match.index, tokens.lastIndex);
    } else if (keyCommand.test(token)) {
      let end = tokens.lastIndex, option;
      while ((option = argument(text, end, '['))) end = option.end;
      const arg = argument(text, end);
      if (arg) { tokens.lastIndex = arg.end; hide(match.index, arg.end); }
    } else if (token.startsWith('http')) {
      hide(match.index, tokens.lastIndex);
    }
  }
  if (closeMath) hide(mathStart, text.length);
  result.push(text.slice(from));
  return result.join('');
}

async function spell(text, language, words, context) {
  const lines = spellingText(text).split(/\r?\n/);
  // Aspell treats leading punctuation as commands. Prefix every user line as literal input.
  const input = '!\n' + lines.map(line => '^' + line + '\n').join('');
  const out = await runTool('aspell', ['-a', '--mode=tex', '--encoding=utf-8', '--byte-offsets',
    '--sug-mode=fast', '--lang=' + language], input, context);
  const ignore = new Set(words.map(word => word.toLowerCase()));
  const issues = [];
  let line = 0;
  for (const row of out.split(/\r?\n/).slice(1)) {
    if (!row) { line++; continue; }
    const match = /^[&?] (\S+) \d+ (\d+):\s*(.*)$/.exec(row) || /^# (\S+) (\d+)$/.exec(row);
    if (!match || line >= lines.length || ignore.has(match[1].toLowerCase())) continue;
    const word = match[1];
    const start = utf16Column(Buffer.from(lines[line]), Number(match[2]) - 1);
    if (lines[line].slice(start, start + word.length) !== word) continue;
    issues.push({ line, start, end: start + word.length, word, suggestions: (match[3] || '').split(', ').filter(Boolean).slice(0, 5) });
  }
  return issues;
}

async function format(text, options, eol, signal) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'texleaf-format-'));
  try {
    const indent = options.insertSpaces ? ' '.repeat(options.tabSize) : '\\t';
    const args = ['-y', 'defaultIndent: "' + indent + '"', '-'];
    const stdout = await runTool('latexindent', args, text, { cwd, signal });
    if (text.trim() && !stdout.trim()) throw new Error('latexindent produced empty output.');
    return stdout.replace(/\r\n|\n/g, eol);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

module.exports = { lint, spell, format, spellingText };
