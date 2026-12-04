'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

function rootDirective(text) {
  return /^\s*%\s*!\s*tex\s+root\s*=\s*(.+?)\s*$/im.exec(text)?.[1]?.replace(/^"(.*)"$/, '$1');
}

function isRoot(text) {
  return /\\documentclass\b/.test(text.replace(/%[^\n]*/g, ''));
}

async function findRoot(source, folder, configured, readText, choose) {
  if (configured) return path.resolve(folder || path.dirname(source), configured);
  let current = source;
  const seen = new Set();
  while (true) {
    if (seen.has(current)) throw new Error('The TeX root directives form a cycle.');
    seen.add(current);
    const text = await readText(current);
    const directive = rootDirective(text);
    if (directive) {
      current = path.resolve(path.dirname(current), directive);
      continue;
    }
    if (isRoot(text)) return current;
    if (seen.size > 1) throw new Error('The TeX root directive points to a file without a document class.');
    break;
  }

  // A chapter can itself be called main.tex. Only a document with a class is a root.
  let directory = path.dirname(source);
  const candidates = [];
  while (true) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.tex$/i.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (file !== source && isRoot(await readText(file))) candidates.push(file);
    }
    const parent = path.dirname(directory);
    if (!folder || directory === folder || parent === directory) break;
    directory = parent;
  }
  if (candidates.length === 1) return candidates[0];
  return choose(candidates);
}

function buildArgs(root, pdf, text) {
  const program = /^\s*%\s*!\s*tex\s+(?:ts-)?program\s*=\s*(\w+)/im.exec(text)?.[1]?.toLowerCase();
  const engine = { xelatex: '-xelatex', lualatex: '-lualatex', pdflatex: '-pdf' }[program];
  const args = [engine || '-pdf', '-synctex=1', '-interaction=nonstopmode', '-file-line-error'];
  args.push('-outdir=' + path.dirname(pdf));
  const job = path.basename(pdf, path.extname(pdf));
  if (job !== path.basename(root, path.extname(root))) args.push('-jobname=' + job);
  return [...args, root];
}

async function hasSyncMap(pdf) {
  const base = pdf.slice(0, -path.extname(pdf).length);
  for (const suffix of ['.synctex.gz', '.synctex']) {
    try {
      const stat = await fs.stat(base + suffix);
      if (stat.isFile() && stat.size > 0) return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return false;
}

async function sync(args, cwd, pdf) {
  let stdout;
  let failure;
  try {
    ({ stdout } = await run('synctex', args, { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }));
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    failure = error;
  }
  const block = stdout?.split('SyncTeX result begin')[1]?.split('SyncTeX result end')[0];
  if (!block) {
    // Some clients exit successfully with no result for a missing map in forward search.
    const hint = await hasSyncMap(pdf)
      ? 'No matching position. Recompile the project and try a line of typeset text.'
      : `Source navigation needs a SyncTeX file for ${path.basename(pdf)}. Press Ctrl+Enter to generate it, then try again.`;
    throw new Error(hint, { cause: failure });
  }
  // Input paths may include spaces and drive-letter colons. Take the first result.
  const fields = {};
  for (const line of block.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) fields[line.slice(0, colon)] ??= line.slice(colon + 1);
  }
  return fields;
}

async function forward(source, line, column, pdf) {
  const f = await sync(['view', '-i', `${line}:${column}:${source}`, '-o', pdf], path.dirname(pdf), pdf);
  const result = { page: Number(f.Page), x: Number(f.x), y: Number(f.y) };
  if (!Number.isInteger(result.page) || result.page < 1 || !Number.isFinite(result.x) || !Number.isFinite(result.y)) {
    throw new Error('SyncTeX could not locate that source line.');
  }
  return result;
}

async function inverse(point, pdf, root) {
  const f = await sync(['edit', '-o', `${point.page}:${point.x}:${point.y}:${pdf}`], path.dirname(root), pdf);
  if (!f.Input || !Number.isInteger(Number(f.Line)) || Number(f.Line) < 1) throw new Error('No source line at that position.');
  return { file: path.resolve(path.dirname(root), f.Input), line: Number(f.Line), column: Math.max(1, Number(f.Column) || 1) };
}

module.exports = { findRoot, buildArgs, hasSyncMap, forward, inverse };
