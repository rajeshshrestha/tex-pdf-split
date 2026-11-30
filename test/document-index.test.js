'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { indexDocument } = require('../document-index');

function fixture(files) {
  const root = path.resolve('fixture/main.tex');
  const read = async name => {
    const key = path.relative(path.dirname(root), name).split(path.sep).join('/');
    if (Object.hasOwn(files, key)) return files[key];
    throw Object.assign(new Error('Missing ' + key), { code: 'ENOENT' });
  };
  return indexDocument(root, read);
}

test('splices includes in document order and skips cycles, comments, verbatim, and definition bodies', async () => {
  const result = await fixture({
    'main.tex': String.raw`\documentclass{book}
\newcommand{\internal}{\section{Not a real section}}
\input{chapters/first}
\section{Discussion}
\chapter{Second}\label{ch:two}
\printbibliography[heading=bibintoc,title={References}]`,
    'chapters/first.tex': String.raw`% \section{Hidden}
\chapter{One}
\input{child}
\begin{verbatim}
\subsection{Hidden}
\end{verbatim}
\verb| \section{Hidden} | \subsection*{Real}`,
    'chapters/child.tex': String.raw`\input{chapters/first}
\section[Brief]{A \textbf{long}
title}\label{sec:brief}`,
    'main.aux': String.raw`\@input{nested.aux}`,
    'nested.aux': String.raw`\newlabel{sec:brief}{{1.1}{4}{Brief}{section.1.1}{}}`
  });
  assert.deepEqual(result.outline.map(n => n.title), ['One', 'Second', 'References']);
  const [first, discussion] = result.outline[0].children;
  assert.equal(discussion.title, 'Discussion');
  assert.deepEqual([first.title, first.line, first.number, first.page], ['Brief', 1, '1.1','4']);
  assert.deepEqual(first.children.map(n => n.title), ['Real']);
  assert.equal(result.groups.Symbols[0].title, '\\internal');
});

test('indexes floats, labeled align rows, theorem environments, and definitions on source lines', async () => {
  const result = await fixture({ 'main.tex': String.raw`\newtheorem{result}{Proposition}
\DeclareMathOperator*{\argmax}{arg\,max}
\section{Evaluation}
\begin{table*}
\caption[Short caption]{Long {caption}}\label{tab:best}
\caption*{Note}
\end{table*}
\begin{figure}\caption{Example}\label{fig:example}\end{figure}
\begin{algorithm}\caption{Update}\label{alg:update}\end{algorithm}
\begin{result}[Convergence]\label{th:conv}
\begin{align}x &= 0\label{eq:a}\\
y &= 1\label{eq:b}\end{align}
\end{result}` });
  const g = result.groups;
  assert.deepEqual([g.Tables[0].title, g.Tables[0].line, g.Tables[0].ref], ['Short caption', 4, 'tab:best']);
  assert.equal(g.Figures[0].section, 'Evaluation');
  assert.equal(g.Algorithms[0].title, 'Update');
  assert.deepEqual(g.Equations.map(n => n.ref), ['eq:a','eq:b']);
  assert.deepEqual([g.Theorems[0].title,g.Theorems[0].ref], ['Proposition · Convergence','th:conv']);
  assert.equal(g.Symbols[0].title, '\\argmax');
  assert.equal(g.Labels.length, 6);
});
