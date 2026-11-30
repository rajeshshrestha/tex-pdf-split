'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const levels = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'];
const floats = new Map(Object.entries({
  figure: 'Figures', subfigure: 'Figures', wrapfigure: 'Figures', sidewaysfigure: 'Figures',
  table: 'Tables', subtable: 'Tables', longtable: 'Tables', sidewaystable: 'Tables',
  algorithm: 'Algorithms', algorithm2e: 'Algorithms'
}));
const math = new Set(['equation', 'align', 'alignat', 'flalign', 'gather', 'multline', 'subequations', 'eqnarray']);
const groupNames = ['Tables', 'Figures', 'Algorithms', 'Equations', 'Theorems', 'Symbols', 'Labels'];
const missing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';

function mask(text) {
  // Preserve line and column offsets, including those following inline verbatim.
  const ignored = /\\begin\s*\{(comment|verbatim\*?|Verbatim|lstlisting|minted)\}[\s\S]*?\\end\s*\{\1\}|\\verb\*?([^\sA-Za-z])[^\r\n]*?\2|\\[^\r\n]|%[^\r\n]*/g;
  return text.replace(ignored, value => value.length === 2 && value.startsWith('\\') ? value : value.replace(/[^\r\n]/g, ' '));
}

function skipSpace(text, pos) {
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  return pos;
}

// Optional arguments may contain a literal closing bracket protected by braces.
function argument(text, pos, open = '{') {
  pos = skipSpace(text, pos);
  if (text[pos] !== open) return;
  const close = open === '{' ? '}' : ']';
  let depth = 1, braces = 0;
  for (let i = pos + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (open === '[') {
      if (c === '{') braces++;
      if (c === '}') braces--;
      if (braces !== 0) continue;
    }
    if (c === open) depth++;
    if (c === close && --depth === 0) return { value: text.slice(pos + 1, i), end: i + 1 };
  }
}

function readable(value) {
  return value.replace(/\\(?:texorpdfstring)\{([^{}]*)\}\{([^{}]*)\}/g, '$2')
    .replace(/\\(?:textbf|textit|emph|textrm|textsf|texttt|textup|ensuremath|mathrm|mathbf|mathcal|bm|revise|newtext|placeholder)\s*(?=\{)/g, '')
    .replace(/\\(?:label|footnote)\{[^{}]*\}/g, '').replace(/\\([&%_$#])/g, '$1')
    .replace(/[{}$]/g, '').replace(/~/g, ' ').replace(/\s+/g, ' ').trim();
}

function* tokens(source) {
  const text = mask(source);
  const command = /\\([A-Za-z@]+|[^\r\n])/g;
  let line = 0, start = 0, match;
  while ((match = command.exec(text))) {
    const name = match[1], pos = match.index;
    while (true) {
      const next = text.indexOf('\n', start);
      if (next < 0 || next >= pos) break;
      line++; start = next + 1;
    }
    const star = text[command.lastIndex] === '*';
    let cursor = command.lastIndex + (star ? 1 : 0);
    const take = (open = '{') => {
      const arg = argument(text, cursor, open);
      if (arg) cursor = arg.end;
      return arg?.value;
    };
    const at = { line, column: pos - start };
    if (name === 'endinput') break;
    if (['newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand', 'DeclareMathOperator', 'def', 'gdef', 'edef', 'xdef'].includes(name)) {
      let symbol = take();
      if (!symbol) {
        const control = /^\\(?:[A-Za-z@]+|.)/.exec(text.slice(skipSpace(text, cursor)));
        if (control) { symbol = control[0]; cursor = skipSpace(text, cursor) + symbol.length; }
      }
      if (symbol) {
        if (['def', 'gdef', 'edef', 'xdef'].includes(name)) {
          const parameters = /^[^{}\n]*/.exec(text.slice(cursor))[0];
          cursor += parameters.length;
        } else { take('['); take('['); }
        const definition = take();
        if (/^\\[A-Za-z@]+$/.test(symbol)) yield { type: 'symbol', title: symbol, detail: definition?.replace(/\s+/g, ' ').trim().slice(0, 120), ...at };
      }
    } else if (['newenvironment', 'renewenvironment', 'NewDocumentEnvironment', 'RenewDocumentEnvironment'].includes(name)) {
      take(); take('['); take('['); if (name.includes('Document')) take(); take(); take();
    } else if (name === 'newtheorem') {
      const env = take(); take('['); const title = take(); take('[');
      if (env && title) yield { type: 'theoremType', env, title: readable(title) };
    } else if (name === 'printbibliography' || name === 'bibliography') {
      const options = name === 'printbibliography' ? take('[') || '' : '';
      if (name === 'bibliography') take();
      const title = /(?:^|,)\s*title\s*=\s*/.exec(options);
      const value = title && (argument(options, title.index + title[0].length)?.value || options.slice(title.index + title[0].length).split(',')[0]);
      yield { type: 'heading', title: readable(value || 'Bibliography'), level: 1, ...at };
    } else if (levels.includes(name) || name === 'pretextheading') {
      const short = take('['), full = take();
      if (full !== undefined) {
        const after = skipSpace(text, cursor);
        const label = text.startsWith('\\label', after) ? argument(text, after + 6)?.value : undefined;
        yield { type: 'heading', title: readable(short || full), level: name === 'pretextheading' ? 1 : levels.indexOf(name), ref: label, ...at };
      }
    } else if (['input','include','subfile','import','subimport'].includes(name)) {
      let file = take();
      if (name.endsWith('import')) { const child = take(); file = file !== undefined && child ? path.join(file, child) : undefined; }
      if (!file && name === 'input') {
        const literal = /^[^\s{}\\%]+/.exec(text.slice(skipSpace(text, cursor)));
        if (literal) { file = literal[0]; cursor = skipSpace(text, cursor) + file.length; }
      }
      if (file && !/[\\#$]/.test(file)) yield { type: 'include', file: file.replace(/^"(.*)"$/, '$1'), localFirst: name === 'subimport' || name === 'subfile' };
    } else if (name === 'begin' || name === 'end') {
      const env = take();
      if (env === 'document' && name === 'end') break;
      const title = name === 'begin' ? take('[') : undefined;
      if (env) yield { type: name, env, title, ...at };
    } else if (name === 'caption' || name === 'label') {
      const short = name === 'caption' ? take('[') : undefined;
      const full = take();
      if (full && !star) yield { type: name, value: name === 'label' ? full.trim() : readable(short || full), ...at };
    }
    command.lastIndex = cursor;
  }
}

async function compiledLabels(aux, read, files) {
  const labels = new Map(), visited = new Set();
  async function visit(file) {
    if (visited.has(file)) return;
    visited.add(file); files.add(file);
    let text;
    try { text = await read(file); } catch (error) { if (missing(error)) return; throw error; }
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('\\@input{')) {
        const name = argument(line, 7)?.value;
        if (name?.endsWith('.aux')) await visit(path.resolve(path.dirname(file), name));
      } else if (line.startsWith('\\newlabel{')) {
        const key = argument(line, 9);
        if (!key || key.value.endsWith('@cref')) continue;
        const fields = argument(line, key.end)?.value;
        if (!fields) continue;
        const number = argument(fields, 0), page = number && argument(fields, number.end);
        if (number && !/[\\{}]/.test(number.value)) labels.set(key.value, { number: number.value, page: page?.value });
      }
    }
  }
  await visit(aux);
  return labels;
}

async function indexDocument(root, read = file => fs.readFile(file, 'utf8'), aux = root.replace(/\.tex$/i, '.aux')) {
  const files = new Set(), visited = new Set(), outline = [], headings = [], frames = [];
  const groups = Object.fromEntries(groupNames.map(key => [key, []]));
  const theoremTypes = new Map(['theorem','lemma','proposition','corollary','definition','assumption','remark'].map(name => [name, name]));
  const directory = path.dirname(root);
  const labels = await compiledLabels(aux, read, files);
  function entry(group, token, file, title) {
    const item = { group, title, file, line: token.line, column: token.column, section: headings.at(-1)?.title };
    groups[group].push(item);
    return item;
  }
  async function visit(file) {
    if (visited.has(file)) return true;
    files.add(file);
    let text;
    try { text = await read(file); } catch (error) { if (file !== root && missing(error)) return false; throw error; }
    visited.add(file);
    for (const t of tokens(text)) {
      if (t.type === 'include') {
        const suffix = path.extname(t.file) ? t.file : t.file + '.tex';
        const bases = t.localFirst ? [path.dirname(file), directory] : [directory, path.dirname(file)];
        for (const base of new Set(bases)) if (await visit(path.resolve(base, suffix))) break;
      } else if (t.type === 'heading') {
        while (headings.length && headings.at(-1).level >= t.level) headings.pop();
        const item = { ...t, file, group: 'Outline', children: [], ...labels.get(t.ref) };
        (headings.at(-1)?.children ?? outline).push(item);
        headings.push(item);
      } else if (t.type === 'symbol') {
        entry('Symbols', t, file, t.title).detail = t.detail;
      } else if (t.type === 'theoremType') {
        theoremTypes.set(t.env, t.title);
      } else if (t.type === 'begin') {
        const name = t.env.replace(/\*$/, ''), float = floats.get(name), theorem = theoremTypes.get(name);
        let item;
        if (float) item = entry(float, t, file, '');
        if (theorem) item = entry('Theorems', t, file, [theorem, readable(t.title || '')].filter(Boolean).join(' · '));
        if (item || math.has(name)) frames.push({ env: t.env, item });
      } else if (t.type === 'end') {
        if (frames.at(-1)?.env === t.env) frames.pop();
      } else if (t.type === 'caption') {
        const item = frames.at(-1)?.item;
        if (item && !item.title) { item.title = t.value; item.line = t.line; item.column = t.column; item.file = file; }
      } else if (t.type === 'label') {
        const meta = { ref: t.value, ...labels.get(t.value) };
        Object.assign(entry('Labels', t, file, t.value), meta);
        const frame = frames.at(-1);
        if (frame && !frame.item) Object.assign(entry('Equations', t, file, t.value), meta);
        else if (frame?.item && !frame.item.ref) Object.assign(frame.item, meta);
      }
    }
    return true;
  }
  await visit(root);
  for (const group of groupNames) {
    for (const item of groups[group]) if (!item.title) item.title = item.ref || item.group.replace(/s$/, '') + ' · ' + path.basename(item.file) + ' line ' + (item.line + 1);
  }
  groups.Symbols.sort((a,b) => a.title.localeCompare(b.title));
  return { root, files, outline, groups };
}

module.exports = { indexDocument, groupNames, mask, argument };
