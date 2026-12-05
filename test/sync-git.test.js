'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { value, sync, connection, inspect, startReview, currentReview, reviewFiles, resolveFile, finishReview, abortReview, commitFiles, selectableFiles, autoCommitFileFilter } = require('../sync-git');

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tex sync '));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const paths = {};
  for (const dir of ['local', 'github', 'overleaf', 'editor']) {
    paths[dir] = path.join(tmp, dir);
    await fs.mkdir(paths[dir]);
    const bare = dir === 'github' || dir === 'overleaf';
    await value(paths[dir], ['init', '-q', '-b', dir === 'overleaf' ? 'master' : 'main', ...(bare ? ['--bare'] : [])]);
    if (!bare) {
      for (const [key, val] of [['user.name', 'Test Author'], ['user.email', 'author@example.invalid'], ['commit.gpgsign', 'false']]) {
        await value(paths[dir], ['config', key, val]);
      }
      await value(paths[dir], ['config', 'core.hooksPath', path.join(tmp, 'no-hooks')]);
    }
  }
  const { local, github, overleaf, editor } = paths;
  await value(local, ['remote', 'add', 'origin', github]);
  await value(local, ['remote', 'add', 'overleaf', overleaf]);
  await commit(local, 'chapter.tex', 'First line.\nBase passage.\nLast line.\n');
  await value(local, ['push', '-u', 'origin', 'main']);
  await value(local, ['push', 'overleaf', 'main:master']);
  await value(editor, ['remote', 'add', 'origin', github]);
  await value(editor, ['remote', 'add', 'overleaf', overleaf]);
  await value(editor, ['pull', 'origin', 'main']);
  return { ...paths, cfg: { github: 'origin', overleaf: 'overleaf' } };
}
async function commit(dir, file, text) {
  await fs.writeFile(path.join(dir, file), text);
  await value(dir, ['add', '--', file]);
  await value(dir, ['commit', '-qm', 'Edit ' + file]);
  return value(dir, ['rev-parse', 'HEAD']);
}
const tip = dir => value(dir, ['rev-parse', 'HEAD']);

test('an Overleaf clone checks, pushes, pulls and stops on divergence using only origin', async t => {
  const { local, overleaf, editor, github } = await fixture(t);
  const otherTip = await tip(github);
  await value(local, ['remote', 'remove', 'origin']);
  await value(local, ['remote', 'rename', 'overleaf', 'origin']);
  const url = 'https://git@git.overleaf.com/000000000000000000000001';
  await value(local, ['config', 'url.' + overleaf + '.insteadOf', url]);
  await value(local, ['remote', 'set-url', 'origin', url]);
  await value(local, ['branch', '-m', 'master']);
  const cfg = await connection(local);
  assert.deepEqual(cfg, { overleaf: 'origin' });
  assert.deepEqual((await inspect(local, cfg)).targets.map(tip => tip.label), ['Overleaf']);
  const incoming = await commit(editor, 'online.tex', 'Online edit');
  await value(editor, ['push', 'overleaf', 'HEAD:master']);
  assert.equal((await sync(local, cfg)).oid, incoming);
  await fs.writeFile(path.join(local, 'chapter.tex'), 'Watched edit');
  assert.equal(await commitFiles(local, ['chapter.tex'], 'master'), true);
  await value(local, ['remote', 'add', 'github', github]);
  assert.equal((await sync(local, await connection(local))).oid, await tip(local));
  assert.equal(await tip(overleaf), await tip(local));
  assert.equal(await tip(github), otherTip);
  await commit(local, 'local.tex', 'Independent local edit');
  await value(editor, ['pull', '--ff-only', 'overleaf', 'master']);
  const theirs = await commit(editor, 'online.tex', 'Independent online edit');
  await value(editor, ['push', 'overleaf', 'HEAD:master']);
  assert.equal((await sync(local, cfg)).result, 'diverged');
  assert.equal(await tip(overleaf), theirs);
});

test('explicit direct, linked and legacy paired connection choices survive reopening', async t => {
  const { local } = await fixture(t);
  assert.deepEqual(await connection(local), { github: 'origin' });
  await value(local, ['config', 'texpdfsplit.overleafRemote', 'overleaf']);
  assert.deepEqual(await connection(local), { github: 'origin', overleaf: 'overleaf' });
  for (const choice of [{ overleaf: 'overleaf' }, { github: 'origin' }, { github: 'origin', overleaf: 'overleaf' }]) {
    await value(local, ['config', 'texpdfsplit.connection', JSON.stringify(choice)]);
    assert.deepEqual(await connection(local), choice);
  }
});

test('auto-commit filters only untracked paths and rechecks tracked status for saved selections', async t => {
  const { local } = await fixture(t);
  await commit(local, 'latexmkrc', 'tracked');
  await fs.writeFile(path.join(local, 'setup.js'), 'staged');
  await value(local, ['add', 'setup.js']);
  await fs.writeFile(path.join(local, 'figure.TEX'), 'untracked source');
  await fs.writeFile(path.join(local, 'draft.js'), 'untracked script');
  const matches = autoCommitFileFilter(['.tex']);
  const paths = await selectableFiles(local);
  const names = [...paths].filter(([name, flag]) => matches(name, flag)).map(([name]) => name);
  assert.deepEqual(names.sort(), ['chapter.tex', 'figure.TEX', 'latexmkrc', 'setup.js']);
  assert.equal(matches('missing.tex', paths.get('missing.tex')), false);
  assert.equal(autoCommitFileFilter([])('latexmkrc', paths.get('latexmkrc')), true);
  await fs.unlink(path.join(local, 'latexmkrc'));
  assert.equal(await commitFiles(local, ['latexmkrc', 'draft.js'], 'main', matches), true);
  await fs.writeFile(path.join(local, 'latexmkrc'), 'recreated and untracked');
  assert.equal(await commitFiles(local, ['latexmkrc'], 'main', matches), false);
  assert.equal(await value(local, ['ls-tree', 'HEAD', 'latexmkrc', 'draft.js']), '');
});

test('auto-commits only selected whole files, including new literal paths and deletions', async t => {
  const { local, github, overleaf, cfg } = await fixture(t);
  await commit(local, 'remove.tex', 'old');
  await commit(local, 'private.tex', 'original');
  await fs.writeFile(path.join(local, 'private.tex'), 'staged draft');
  await value(local, ['add', 'private.tex']);
  await fs.writeFile(path.join(local, 'private.tex'), 'later draft');
  await fs.writeFile(path.join(local, 'chapter.tex'), 'first edit');
  await value(local, ['add', 'chapter.tex']);
  await fs.writeFile(path.join(local, 'chapter.tex'), 'whole saved chapter');
  const newFile = 'lists [1]\n%.tex';
  await fs.writeFile(path.join(local, newFile), 'new list');
  await fs.unlink(path.join(local, 'remove.tex'));
  await fs.writeFile(path.join(local, '.gitignore'), '*.tmp\n');
  await fs.writeFile(path.join(local, 'ignored.tmp'), 'ignore');
  await fs.mkdir(path.join(local, 'embedded'));
  await value(path.join(local, 'embedded'), ['init', '-q']);
  const entries = await selectableFiles(local);
  for (const file of ['embedded', 'embedded/', 'ignored.tmp']) assert.equal(entries.has(file), false);
  const names = [newFile, 'chapter.tex', 'remove.tex'];
  assert.equal(await commitFiles(local, names, 'main'), true);
  assert.equal(await commitFiles(local, names, 'main'), false);
  assert.equal(await value(local, ['diff', '--cached', '--name-only']), 'private.tex');
  assert.equal(await value(local, ['show', ':private.tex']), 'staged draft');
  assert.equal(await fs.readFile(path.join(local, 'private.tex'), 'utf8'), 'later draft');
  assert.equal((await sync(local, cfg)).result, 'synced');
  for (const dest of [github, overleaf]) {
    assert.equal(await value(dest, ['show', 'HEAD:chapter.tex']), 'whole saved chapter');
    assert.equal(await value(dest, ['show', 'HEAD:' + newFile]), 'new list');
    assert.equal(await value(dest, ['show', 'HEAD:private.tex']), 'original');
    assert.equal(await value(dest, ['ls-tree', 'HEAD', 'remove.tex', '.gitignore', 'ignored.tmp']), '');
  }
});

test('a cancelled, wrong-branch, or hook-rejected auto-commit preserves the index and working copy', async t => {
  const { local } = await fixture(t);
  await fs.writeFile(path.join(local, 'chapter.tex'), 'staged');
  await value(local, ['add', 'chapter.tex']);
  await fs.writeFile(path.join(local, 'new.tex'), 'untracked');
  const hooks = path.join(local, '.git/hooks');
  await value(local, ['config', 'core.hooksPath', hooks]);
  await fs.writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho rejected-by-hook >&2\nexit 1\n', { mode: 0o755 });
  const index = path.join(local, '.git/index');
  const before = await fs.readFile(index);
  const sha = await tip(local);
  assert.equal(await commitFiles(local, [], 'main'), false);
  await assert.rejects(commitFiles(local, ['new.tex'], 'other'), /branch/);
  await assert.rejects(commitFiles(local, ['new.tex'], 'main'), /rejected-by-hook/);
  assert.equal(await tip(local), sha);
  assert.deepEqual(await fs.readFile(index), before);
  await assert.rejects(fs.access(index + '.lock'), { code: 'ENOENT' });
  assert.match(await value(local, ['status', '--porcelain']), /\?\? new.tex/);
});

test('a selected file replaced by a directory cannot pull its contents into a commit', async t => {
  const { local } = await fixture(t);
  await fs.unlink(path.join(local, 'chapter.tex'));
  await fs.mkdir(path.join(local, 'chapter.tex'));
  await fs.writeFile(path.join(local, 'chapter.tex', 'draft.tex'), 'separate work');
  const sha = await tip(local);
  await assert.rejects(commitFiles(local, ['chapter.tex'], 'main'), /directory/);
  assert.equal(await tip(local), sha);
});

test('fast-forwards from either service and local, preserving untracked files', async t => {
  const { local, github, overleaf, editor, cfg } = await fixture(t);
  await fs.writeFile(path.join(local, 'notes.tmp'), 'private');
  for (const [repo, dest, branch, filename] of [[editor, 'overleaf', 'master', 'a.tex'], [editor, 'origin', 'main', 'b.tex'], [local, null, null, 'c.tex']]) {
    const sha = await commit(repo, filename, filename);
    if (dest) await value(repo, ['push', dest, 'HEAD:' + branch]);
    assert.equal((await sync(local, cfg)).result, 'synced');
    assert.deepEqual(await Promise.all([local, github, overleaf].map(tip)), [sha, sha, sha]);
  }
  assert.equal(await fs.readFile(path.join(local, 'notes.tmp'), 'utf8'), 'private');
  assert.equal(await value(github, ['ls-tree', 'HEAD', 'notes.tmp']), '');
});

test('divergence stops both pushes, supports reviewing files, and publishes the chosen merge', async t => {
  const { local, github, overleaf, editor, cfg } = await fixture(t);
  const ours = await commit(local, 'chapter.tex', 'Edited locally.\n');
  await value(local, ['push', 'origin', 'main']);
  const theirs = await commit(editor, 'chapter.tex', 'Edited in Overleaf.\n');
  await value(editor, ['push', 'overleaf', 'HEAD:master']);
  const state = await sync(local, cfg);
  assert.equal(state.result, 'diverged');
  assert.deepEqual(await Promise.all([local, github, overleaf].map(tip)), [ours, ours, theirs]);
  await startReview(state, state.targets[1]);
  const review = await currentReview(local);
  assert.equal(review.incoming, theirs);
  assert.deepEqual(await reviewFiles(local, review), [{ file: 'chapter.tex', conflict: true }]);
  await assert.rejects(finishReview(local), /Resolve each/);
  await resolveFile(local, review, 'chapter.tex', 'incoming');
  assert.equal(await fs.readFile(path.join(local, 'chapter.tex'), 'utf8'), 'Edited in Overleaf.\n');
  await fs.writeFile(path.join(local, 'chapter.tex'), 'Both passages, edited by the author.\n');
  await resolveFile(local, review, 'chapter.tex', 'edited');
  await finishReview(local);
  const merged = await tip(local);
  assert.equal(await value(local, ['show', '-s', '--format=%P', 'HEAD']), ours + ' ' + theirs);
  assert.equal((await sync(local, cfg)).result, 'synced');
  assert.deepEqual(await Promise.all([github, overleaf].map(tip)), [merged, merged]);
  assert.equal(await value(overleaf, ['show', 'HEAD:chapter.tex']), 'Both passages, edited by the author.');
});

test('detects linked Overleaf conflict branches and retains their history', async t => {
  const { local, github, editor } = await fixture(t);
  const cfg = { github: 'origin' };
  const before = await tip(github);
  await commit(editor, 'overleaf notes.tex', 'new passage');
  await value(editor, ['push', 'origin', 'HEAD:overleaf-2026-11-29']);
  const state = await sync(local, cfg);
  assert.equal(state.result, 'diverged');
  assert.equal(await tip(github), before);
  const incoming = state.tips.find(item => item.branch === 'overleaf-2026-11-29');
  const review = await startReview(state, incoming);
  await resolveFile(local, review, 'overleaf notes.tex', 'current');
  await resolveFile(local, review, 'overleaf notes.tex', 'incoming');
  await finishReview(local);
  assert.equal((await sync(local, cfg)).result, 'synced');
  assert.equal((await sync(local, cfg)).result, 'synced');
  assert.equal(await value(github, ['show', 'HEAD:overleaf notes.tex']), 'new passage');
});

test('preserves dirty work, refuses unrelated in-progress operations, and aborts an owned review', async t => {
  const { local, github, editor, cfg } = await fixture(t);
  const before = await tip(github);
  await commit(editor, 'chapter.tex', 'remote change');
  await value(editor, ['push', 'origin', 'main']);
  await fs.writeFile(path.join(local, 'chapter.tex'), 'uncommitted');
  await assert.rejects(sync(local, cfg), /uncommitted/);
  assert.equal(await fs.readFile(path.join(local, 'chapter.tex'), 'utf8'), 'uncommitted');
  await value(local, ['restore', '--', 'chapter.tex']);
  const state = await inspect(local, cfg);
  await startReview(state, state.targets[0]);
  await assert.rejects(sync(local, cfg), /Git operation/);
  await abortReview(local);
  assert.equal(await tip(local), before);
  assert.equal(await currentReview(local), undefined);
});

test('records a partial publish and safely retries with the retained commit', async t => {
  const { local, github, overleaf, cfg } = await fixture(t);
  const before = await tip(overleaf);
  const hook = path.join(overleaf, 'hooks', 'pre-receive');
  await value(overleaf, ['config', 'core.hooksPath', path.dirname(hook)]);
  await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const sha = await commit(local, 'new.tex', 'new content');
  await assert.rejects(sync(local, cfg), /Published to GitHub\. Overleaf push failed/);
  assert.deepEqual(await Promise.all([local, github, overleaf].map(tip)), [sha, sha, before]);
  await fs.unlink(hook);
  assert.equal((await sync(local, cfg)).result, 'synced');
  assert.equal(await tip(overleaf), sha);
});

test('publishes exactly the staged snapshot while preserving later unstaged edits', async t => {
  const { local, github, overleaf, cfg } = await fixture(t);
  const { stagedTree, commitStaged } = require('../sync-git');
  await fs.writeFile(path.join(local, 'chapter.tex'), 'Selected sentence.\n');
  await value(local, ['add', 'chapter.tex']);
  const selection = await stagedTree(local);
  await fs.appendFile(path.join(local, 'chapter.tex'), 'Still drafting.\n');
  await commitStaged(local, selection, 'Publish selected sentence');
  const result = await sync(local, cfg);
  assert.equal(result.result, 'synced');
  for (const dest of [github, overleaf]) assert.equal(await value(dest, ['show', 'HEAD:chapter.tex']), 'Selected sentence.');
  assert.match(await fs.readFile(path.join(local, 'chapter.tex'), 'utf8'), /Still drafting/);
  await value(local, ['add', 'chapter.tex']);
  await assert.rejects(commitStaged(local, selection, 'Stale selection'), /selection changed/);
});

test('requires a review for disjoint edits and unrelated initial histories', async t => {
  const { local, overleaf, editor, cfg } = await fixture(t);
  await commit(local, 'local.tex', 'Local');
  await value(editor, ['checkout', '--orphan', 'independent']);
  await commit(editor, 'online.tex', 'Overleaf');
  await value(overleaf, ['update-ref', '-d', 'refs/heads/master']);
  await value(editor, ['push', 'overleaf', 'HEAD:master']);
  const state = await sync(local, cfg);
  assert.equal(state.result, 'diverged');
  const review = await startReview(state, state.targets[1]);
  assert.equal((await reviewFiles(local, review)).some(entry => entry.conflict), false);
  await finishReview(local);
  await sync(local, cfg);
  assert.equal(await value(overleaf, ['show', 'HEAD:local.tex']), 'Local');
  assert.equal(await value(overleaf, ['show', 'HEAD:online.tex']), 'Overleaf');
});

test('a new edit on Overleaf between fetch and push is preserved', async t => {
  const { local, github, overleaf, editor, cfg } = await fixture(t);
  const base = await tip(local);
  const published = await commit(editor, 'github.tex', 'Published edit');
  await value(editor, ['push', 'origin', 'HEAD:main']);
  await value(editor, ['switch', '-c', 'browser', base]);
  const concurrent = await commit(editor, 'browser.tex', 'Concurrent edit');
  await value(editor, ['push', 'overleaf', 'HEAD:refs/heads/pending-browser-edit']);
  const hooks = path.join(local, '.git', 'hooks');
  await value(local, ['config', 'core.hooksPath', hooks]);
  await fs.writeFile(path.join(hooks, 'post-merge'), '#!/bin/sh\ngit --git-dir=../overleaf update-ref refs/heads/master ' + concurrent + ' ' + base + '\n', { mode: 0o755 });
  await assert.rejects(sync(local, cfg), /Overleaf push failed/);
  assert.deepEqual(await Promise.all([local, github, overleaf].map(tip)), [published, published, concurrent]);
  assert.equal((await sync(local, cfg)).result, 'diverged');
});
