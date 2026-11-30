'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const execFile = require('node:util').promisify(require('node:child_process').execFile);
const { findRoot, forward, inverse, buildArgs } = require('../project');

async function project(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'tex split test '));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  await fs.mkdir(path.join(directory, 'chapters'));
  const root = path.join(directory, 'main.tex');
  const chapter = path.join(directory, 'chapters', 'main.tex');
  await fs.writeFile(root, '\\documentclass{article}\n\\begin{document}\nPage one.\n\\newpage\n\\input{chapters/main}\n\\end{document}\n');
  await fs.writeFile(chapter, '% Included chapter\n\nAn identifiable sentence in the chapter.\n');
  return { directory, root, chapter };
}

const read = name => fs.readFile(name, 'utf8');
const noPicker = () => assert.fail('Unexpected root picker');

test('an included main.tex resolves to the root document', async t => {
  const { directory, root, chapter } = await project(t);
  assert.equal(await findRoot(chapter, directory, '', read, noPicker), root);
});

test('magic roots take priority and cycles stop', async t => {
  const { directory, root, chapter } = await project(t);
  await fs.writeFile(chapter, '% !TeX root = "../main.tex"\n');
  assert.equal(await findRoot(chapter, directory, '', read, noPicker), root);
  await fs.writeFile(root, '% !TeX root = chapters/main.tex\n');
  await assert.rejects(() => findRoot(chapter, directory, '', read, noPicker), /cycle/);
});

test('ambiguous root documents prompt for the intended one', async t => {
  const { directory, root, chapter } = await project(t);
  const second = path.join(directory, 'article.tex');
  await fs.copyFile(root, second);
  const chosen = await findRoot(chapter, directory, '', read, files => {
    assert.deepEqual(files.sort(), [root, second].sort());
    return second;
  });
  assert.equal(chosen, second);
});

test('SyncTeX round trip with duplicate filenames and spaces in the output path', async t => {
  const { directory, root, chapter } = await project(t);
  const out = path.join(directory, 'build output');
  await fs.mkdir(out);
  const pdf = path.join(out, 'article.pdf');
  try {
    await execFile('latexmk', buildArgs(root, pdf, await read(root)), { cwd: directory });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('latexmk unavailable');
    return;
  }
  const target = await forward(chapter, 3, 1, pdf);
  assert.equal(target.page, 2);
  const source = await inverse({ ...target, x: target.x + 6, y: target.y - 2 }, pdf, root);
  assert.equal(source.file, chapter);
  assert.equal(source.line, 3);
});
