'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { lint, spell, format, spellingText } = require('../writing-tools');
const available = (name, args) => spawnSync(name, args, { encoding: 'utf8', timeout: 4000 }).status === 0;

test('prose mask keeps original UTF-16 positions across math, keys, comments and code', () => {
  const lines = [
    '\\section{Visible} \\citep[see]{unicode:😀} $inmath$ \\(moremath\\)',
    '\\begin{align*}\r\ninside & math \\\\\r\n\\end{align*} visible',
    '\\verb|dontcheck| \\% visible % hidden',
    '\\href{https://hidden.example}{visible} \\label{hidden}',
    '\\begin{verbatim}\nignore_me\n\\end{verbatim} visible',
    '\\[unfinished'
  ];
  const text = lines.join('\r\n');
  const mask = spellingText(text);
  assert.equal(mask.length, text.length);
  assert.deepEqual(mask.split(/\r?\n/).map(s => s.length), text.split(/\r?\n/).map(s => s.length));
  assert.doesNotMatch(mask, /inmath|moremath|inside|dontcheck|hidden|unicode|ignore_me|unfinished/i);
  for (const match of text.matchAll(/visible/ig)) assert.equal(mask.slice(match.index, match.index + 7), match[0]);
});

test('Aspell checks literal text and returns UTF-16 ranges, suggestions and project words',
  { skip: !spawnSync('aspell', ['dump', 'dicts'], { encoding: 'utf8' }).stdout?.split(/\r?\n/).includes('en_US') }, async () => {
    const text = ['\\documentclass{article}', '', '😀 voilà teh \\cite{badkeyzz} $badmathzz$',
      '*Brandzzz', '#secondd', '\\section{A mispeled heading}', '% badcommentzz'].join('\r\n');
    const issues = await spell(text, 'en_US', ['Voilà', 'BRANDZZZ'], {});
    assert.deepEqual(issues.map(x => x.word), ['teh', 'secondd', 'mispeled']);
    assert.equal(issues[0].line, 2);
    assert.equal(issues[0].start, text.split('\r\n')[2].indexOf('teh'));
    assert.ok(issues[0].suggestions.includes('the'));
    assert.equal(issues[1].start, 1);
    assert.equal(issues[2].line, 5);
    await assert.rejects(spell('sample', 'invalid_dictionary_xyz', [], {}), /aspell:/);
  });

test('ChkTeX returns findings from stdin with tab and Unicode positions',
  { skip: !available('chktex', ['-W']) }, async () => {
    const text = 'α😀\tbad( word)\r\n';
    const issues = await lint(text, {});
    const issue = issues.find(x => x.code === 36);
    assert.equal(issue.start, text.indexOf('('));
    assert.equal(text.slice(issue.start, issue.end), '(');
    assert.equal(issue.line, 0);
    assert.deepEqual(await lint('A sentence.\n', {}), []);
  });

test('latexindent uses editor indentation and preserves CRLF, verbatim content and the final newline',
  { skip: !available('latexindent', ['-v']) }, async () => {
    const src = '\\begin{itemize}\r\n\\item hi\r\n\\end{itemize}\r\n\\begin{verbatim}\r\n   some  code\r\n\\end{verbatim}';
    for (const [insertSpaces, expected] of [[true, '  '], [false, '\t']]) {
      const options = { insertSpaces, tabSize: 2 };
      const formatted = await format(src, options, '\r\n');
      assert.equal(formatted, src.replace('\\item', expected + '\\item'));
      assert.equal(await format(formatted, options, '\r\n'), formatted);
    }
    assert.ok((await format(src + '\r\n', { insertSpaces: true, tabSize: 2 }, '\r\n')).endsWith('\r\n'));
  });
