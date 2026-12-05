'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const exec = promisify(execFile);
const splitPaths = output => output.split('\0').filter(Boolean);

async function git(root, args, allowed = [0], env = {}) {
  const options = { cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no', ...env } };
  try {
    const { stdout } = await exec('git', ['--literal-pathspecs', ...args], options);
    return { stdout, code: 0 };
  } catch (err) {
    if (allowed.includes(err.code)) return { stdout: err.stdout || '', code: err.code };
    const detail = (err.stderr || err.stdout || 'Git could not complete the operation.').trim()
      .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1');
    throw new Error(detail || 'Git could not complete the operation.');
  }
}

const value = async (root, args) => (await git(root, args)).stdout.trim();
const optional = async (root, args) => (await git(root, args, [0, 1])).stdout.trim();
const head = root => value(root, ['rev-parse', '--verify', 'HEAD']);
const gitPath = (root, name) => value(root, ['rev-parse', '--path-format=absolute', '--git-path', name]);
const isAncestor = async (root, a, b) => a === b || (await git(root, ['merge-base', '--is-ancestor', a, b], [0, 1])).code === 0;
const trackedChanges = async root => Boolean((await git(root, ['status', '--porcelain', '-uno'])).stdout);
const unmerged = async root => splitPaths((await git(root, ['diff', '--name-only', '--diff-filter=U', '-z'])).stdout);
const branch = async root => {
  const name = await optional(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!name) throw new Error('Check out a local project branch before synchronizing.');
  return name;
};

async function ensureIdle(root) {
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    const file = await gitPath(root, name);
    if (await fs.stat(file).then(() => true, e => { if (e.code !== 'ENOENT') throw e; return false; })) {
      throw new Error('Finish or abort the Git operation already in progress before synchronizing.');
    }
  }
}

async function clean(root) {
  if (await trackedChanges(root)) throw new Error('There are uncommitted tracked changes. In Source Control, commit the files or selected hunks you want to sync, or stash the edits before continuing.');
}

async function remotes(root) {
  return (await value(root, ['remote'])).split('\n').filter(Boolean);
}

// New choices are written together so a push always sees one complete configuration.
async function connection(root, defaultGithub = 'origin') {
  const stored = await optional(root, ['config', '--local', '--get', 'texpdfsplit.connection']);
  if (stored) {
    let choice;
    try { choice = JSON.parse(stored); } catch { /* Diagnosed below. */ }
    const validRemote = name => typeof name === 'string' && name.length > 0 && !name.startsWith('-');
    if (!choice || !(choice.github || choice.overleaf) ||
        [choice.github, choice.overleaf].some(name => name !== undefined && !validRemote(name))) {
      throw new Error('Use Configure Overleaf Connection to select the sync destinations again.');
    }
    return { ...(choice.github && { github: choice.github }), ...(choice.overleaf && { overleaf: choice.overleaf }) };
  }
  const legacy = await optional(root, ['config', '--local', '--get', 'texpdfsplit.overleafRemote']);
  if (legacy) return { github: defaultGithub, overleaf: legacy };

  // Read the configured clone URL before any Git transport rewrites.
  const urls = await optional(root, ['config', '--get-regexp', '^remote\\..*\\.url$']);
  const direct = urls.split('\n').map(line => /^remote\.(.+)\.url https:\/\/(?:[^/@\s]+@)?git\.overleaf\.com(?::443)?\//i.exec(line)?.[1]).filter(Boolean);
  if (direct.includes('origin')) return { overleaf: 'origin' };
  if (direct.length === 1 && !(await remotes(root)).includes(defaultGithub)) return { overleaf: direct[0] };
  return { github: defaultGithub };
}

function repositoryAddress(raw) {
  const ssh = /^([^/@:]+@)?([\w.-]+):([^/].*)$/.exec(raw);
  if (ssh && !/^[A-Za-z]:[\\/]/.test(raw)) raw = 'ssh://' + ssh[2] + '/' + ssh[3];
  try {
    const url = new URL(raw);
    return url.host.toLowerCase() + url.pathname.replace(/\/?(?:\.git)?\/?$/, '');
  } catch { return raw; }
}

async function endpoint(root, remote, label, requestedBranch, env) {
  if (!remote || remote.startsWith('-') || !(await remotes(root)).includes(remote)) throw new Error('Choose an existing Git remote for ' + label + '.');
  const fetchUrl = await value(root, ['remote', 'get-url', remote]);
  const pushUrl = await value(root, ['remote', 'get-url', '--push', '--all', remote]);
  if (pushUrl.includes('\n') || repositoryAddress(pushUrl) !== repositoryAddress(fetchUrl) || await optional(root, ['config', '--bool', '--get', 'remote.' + remote + '.mirror']) === 'true') {
    throw new Error(remote + ' must fetch and push to a single matching destination for synchronization.');
  }
  let name = requestedBranch;
  if (!name) {
    const { stdout } = await git(root, ['ls-remote', '--symref', remote, 'HEAD'], [0], env);
    name = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(stdout)?.[1];
    if (!name) {
      const refs = (await git(root, ['ls-remote', '--heads', remote], [0], env)).stdout.trim().split('\n');
      if (refs.length === 1) name = refs[0].split('\trefs/heads/')[1];
    }
  }
  if (!name || name.startsWith('-')) throw new Error('Could not determine the branch for ' + label + '. Choose its branch in the extension settings.');
  await git(root, ['check-ref-format', 'refs/heads/' + name]);
  // A private ref makes this fetch independent of FETCH_HEAD and other Git clients.
  const ref = 'refs/tex-pdf-split/fetch/' + randomUUID();
  await git(root, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', remote, 'refs/heads/' + name + ':' + ref], [0], env);
  try {
    const oid = await value(root, ['rev-parse', '--verify', ref + '^{commit}']);
    return { remote, label, branch: name, oid, address: repositoryAddress(fetchUrl) };
  } finally { await git(root, ['update-ref', '-d', ref]); }
}

async function inspect(root, config, extraBranch) {
  const local = { label: 'Local', branch: await branch(root), oid: await head(root) };
  const targets = [];
  const github = config.github && await endpoint(root, config.github, 'GitHub', config.githubBranch, config.env);
  if (github) targets.push(github);
  if (config.overleaf) {
    if (config.overleaf === config.github) throw new Error('Choose a separate Overleaf Git remote for direct publishing.');
    const overleaf = await endpoint(root, config.overleaf, 'Overleaf', config.overleafBranch, config.env);
    if (overleaf.address === github?.address) throw new Error('Both remotes point to the same repository. Choose a single destination or two distinct remotes.');
    targets.push(overleaf);
  }
  const primary = targets[0];
  if (!primary) throw new Error('Choose a Git remote in Configure Overleaf Connection.');
  if (local.branch !== primary.branch) {
    const upstreamRemote = await optional(root, ['config', '--get', 'branch.' + local.branch + '.remote']);
    const upstreamBranch = await optional(root, ['config', '--get', 'branch.' + local.branch + '.merge']);
    if (upstreamRemote !== primary.remote || upstreamBranch !== 'refs/heads/' + primary.branch) {
      throw new Error('Check out ' + primary.branch + ' or a local branch tracking ' + primary.remote + '/' + primary.branch + '.');
    }
  }
  const tips = [local, ...targets];
  const conflictBranches = new Set();
  if (!config.overleaf) {
    const result = await git(root, ['ls-remote', '--heads', github.remote, 'refs/heads/overleaf-*', 'refs/heads/overleaf/*'], [0], config.env);
    for (const line of result.stdout.trim().split('\n').filter(Boolean)) {
      const [oid, name] = line.split('\trefs/heads/');
      if (name === github.branch) continue;
      const known = (await git(root, ['cat-file', '-e', oid + '^{commit}'], [0, 1, 128])).code === 0;
      if (known && (await isAncestor(root, oid, github.oid) || await isAncestor(root, oid, local.oid))) continue;
      conflictBranches.add(name);
    }
  }
  if (github && extraBranch && extraBranch !== github.branch) conflictBranches.add(extraBranch);
  for (const name of conflictBranches) {
    const tip = await endpoint(root, config.github, 'Overleaf conflict branch', name, config.env);
    if (!await isAncestor(root, tip.oid, github.oid) && !await isAncestor(root, tip.oid, local.oid)) tips.push(tip);
  }
  let leader;
  for (const tip of tips) {
    if ((await Promise.all(tips.map(other => isAncestor(root, other.oid, tip.oid)))).every(Boolean)) { leader = tip; break; }
  }
  if (tips.length > targets.length + 1) leader = undefined;
  return { root, local, targets, tips, leader };
}

async function sync(root, config, checkBuffers = () => {}) {
  await ensureIdle(root);
  const state = await inspect(root, config);
  if (!state.leader) return { ...state, result: 'diverged' };
  if (await branch(root) !== state.local.branch || await head(root) !== state.local.oid) throw new Error('The local branch changed during the check. Run Sync again.');
  const oid = state.leader.oid;
  if (state.local.oid !== oid) {
    checkBuffers();
    await clean(root);
    await git(root, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', oid]);
  }
  const pushed = [];
  for (const target of state.targets) {
    if (target.oid === oid) continue;
    try {
      // Only publish descendants. The lease also catches deletion or a rewind since the fetch.
      if (!await isAncestor(root, target.oid, oid)) throw new Error('The proposed update is not a fast-forward.');
      const ref = 'refs/heads/' + target.branch;
      await git(root, ['push', '--no-follow-tags', '--recurse-submodules=no', '--force-with-lease=' + ref + ':' + target.oid, target.remote, oid + ':' + ref], [0], config.env);
      pushed.push(target.label);
    } catch (error) {
      throw new Error((pushed.length ? 'Published to ' + pushed.join(' and ') + '. ' : '') +
        target.label + ' push failed. The local commit is retained. Check status and retry. ' + error.message);
    }
  }
  // A collaborator may have edited a previously up-to-date destination during the other push.
  for (const target of state.targets) {
    const ref = 'refs/heads/' + target.branch;
    const latest = (await git(root, ['ls-remote', '--refs', target.remote, ref], [0], config.env)).stdout.split('\t')[0];
    if (latest !== oid) throw new Error(target.label + ' changed during synchronization. Check status and retry. The local commit is retained.');
  }
  if (await branch(root) !== state.local.branch || await head(root) !== oid) throw new Error('The local branch changed during synchronization. Check status and retry.');
  return { ...state, result: 'synced', oid, pushed };
}

async function stagedTree(root) {
  await ensureIdle(root);
  if (!(await git(root, ['diff', '--cached', '--quiet'], [0, 1])).code) return;
  return value(root, ['write-tree']);
}

async function commitStaged(root, expectedTree, message) {
  if (!expectedTree || await stagedTree(root) !== expectedTree) throw new Error('The staged selection changed. Review it again before committing.');
  await git(root, ['commit', '-m', message]);
}

function autoCommitFileFilter(values) {
  const extensions = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value === 'string' && /^\.?[a-z0-9][a-z0-9_-]*$/i.test(value)) {
      extensions.add('.' + value.replace(/^\./, '').toLowerCase());
    }
  }
  return (file, flag) => flag !== undefined && (flag !== '?' || extensions.has(path.posix.extname(file).toLowerCase()));
}

async function selectableFiles(root) {
  const [index, others, changes] = await Promise.all([
    git(root, ['ls-files', '--stage', '-z']),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
    git(root, ['diff', '--name-status', '--no-renames', '--ignore-submodules=all', '-z', 'HEAD'])
  ]);
  const files = new Map();
  const submodules = new Set();
  for (const entry of splitPaths(index.stdout)) {
    const name = entry.slice(entry.indexOf('\t') + 1);
    if (entry.startsWith('160000 ')) submodules.add(name);
    else files.set(name, '');
  }
  const entries = splitPaths(changes.stdout);
  for (let i = 0; i < entries.length; i += 2) files.set(entries[i + 1], entries[i]);
  for (const name of splitPaths(others.stdout)) {
    if (!name.endsWith('/')) files.set(name, '?');
  }
  for (const name of submodules) files.delete(name);
  return files;
}

async function commitFiles(root, selected, expectedBranch, eligible = () => true) {
  const available = await selectableFiles(root);
  const names = [...new Set(selected)].filter(name => {
    const flag = available.get(name);
    return flag && eligible(name, flag);
  });
  if (!names.length) return false;
  await ensureIdle(root);
  if (await branch(root) !== expectedBranch) throw new Error('The selected branch is no longer checked out.');
  const chosen = new Set(names);
  // Replacing a directory with a file can also remove its children's index entries.
  for (const file of available.keys()) {
    for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) {
      const parent = file.slice(0, slash);
      if (available.has(parent) && chosen.has(parent) !== chosen.has(file)) {
        throw new Error('Review the file/directory replacement in Source Control: ' + parent);
      }
    }
  }

  // A private copy lets Git recognize selected new files without leaving
  // intent-to-add entries in the user's index if a commit hook rejects the commit.
  const index = await gitPath(root, 'index');
  const lock = index + '.lock';
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tex-pdf-split-'));
  let ownsLock = false;
  try {
    const indexStat = await fs.stat(index);
    const handle = await fs.open(lock, 'wx', indexStat.mode);
    ownsLock = true;
    await handle.close();
    await fs.copyFile(index, lock);
    const env = { GIT_INDEX_FILE: lock };
    const spec = path.join(tmp, 'paths');
    const nulPaths = paths => paths.join('\0') + '\0';
    const fileArgs = ['--pathspec-from-file=' + spec, '--pathspec-file-nul'];
    // Directory pathspecs are recursive. Never expand a selected file into a
    // directory of unrelated files if a checkout or rename replaced it.
    for (const name of names) {
      const stat = await fs.lstat(path.join(root, name)).catch(error => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      });
      if (stat?.isDirectory()) throw new Error('The selected file is now a directory: ' + name);
    }
    const newNames = names.filter(name => available.get(name) === '?');
    if (newNames.length) {
      await fs.writeFile(spec, nulPaths(newNames));
      await git(root, ['add', '--intent-to-add', ...fileArgs], [0], env);
    }
    await fs.writeFile(spec, nulPaths(names));
    const args = ['commit', '--only', ...fileArgs];
    const preview = await git(root, ['-c', 'status.renames=false', ...args, '--dry-run', '--porcelain', '-z', '-uno'], [0, 1], env);
    if (preview.code === 1) return false;
    if (splitPaths(preview.stdout).some(entry => entry[0] !== ' ' && !chosen.has(entry.slice(3)))) {
      throw new Error('Git would include a path outside the selection. Review the changes in Source Control.');
    }
    if (await branch(root) !== expectedBranch) throw new Error('The selected branch is no longer checked out.');
    const subject = names.length === 1 ? 'Update ' + names[0].replace(/[\r\n]/g, ' ') : 'Update ' + names.length + ' project files';
    await git(root, [...args, '-m', subject], [0], env);
    // The commit is now durable. Retain the matching index if the filesystem
    // fails the final rename, so staged work can still be recovered.
    ownsLock = false;
    try { await fs.rename(lock, index); }
    catch (error) { throw new Error('The commit was created, but Git’s index could not be installed. The updated index is at ' + lock + '. ' + error.message); }
    return true;
  } finally {
    if (ownsLock) await fs.rm(lock, { force: true });
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function currentReview(root) {
  const file = await gitPath(root, 'tex-pdf-split-review.json');
  let review;
  try { review = JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return; throw err; }
  const mergeHead = (await git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], [0, 1])).stdout.trim();
  if (mergeHead && mergeHead === review.incoming && await head(root) === review.current && await branch(root) === review.branch) return review;
}

async function startReview(state, incoming, checkBuffers = () => {}) {
  const { root, local } = state;
  checkBuffers();
  await ensureIdle(root);
  await clean(root);
  if (await branch(root) !== local.branch || await head(root) !== local.oid) throw new Error('The local branch changed. Start the review again.');
  if (await isAncestor(root, incoming.oid, local.oid)) throw new Error('This branch is already included in the local version.');
  const review = { current: local.oid, branch: local.branch, incoming: incoming.oid, label: incoming.label + ' (' + incoming.remote + '/' + incoming.branch + ')' };
  const file = await gitPath(root, 'tex-pdf-split-review.json');
  await fs.writeFile(file, JSON.stringify(review), { mode: 0o600 });
  const result = await git(root, ['merge', '--no-ff', '--no-commit', '--no-autostash', '--no-overwrite-ignore', '--allow-unrelated-histories', incoming.oid], [0, 1]);
  if (!await currentReview(root)) throw new Error('Git could not start this merge. ' + result.stdout.trim());
  return review;
}

async function reviewFiles(root, review) {
  const changed = splitPaths((await git(root, ['diff', '--no-renames', '--name-only', '-z', review.current, review.incoming])).stdout);
  const conflicts = new Set(await unmerged(root));
  return [...new Set([...conflicts, ...changed])].map(file => ({ file, conflict: conflicts.has(file) }));
}

async function resolveFile(root, expected, file, side) {
  const review = await currentReview(root);
  if (!review || review.incoming !== expected.incoming || review.current !== expected.current) throw new Error('This review has changed. Refresh the file list.');
  if (!(await reviewFiles(root, review)).some(entry => entry.file === file)) throw new Error('Choose a file in the current review.');
  for (const oid of [review.current, review.incoming]) {
    if (/^\d+ tree /.test((await git(root, ['ls-tree', '-z', oid, '--', file])).stdout)) {
      throw new Error('This path changes between a file and a directory. Resolve it in Source Control.');
    }
  }
  if (await fs.lstat(path.join(root, file)).then(stat => stat.isDirectory(), e => { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; return false; })) {
    throw new Error('This path is a directory. Resolve its files in Source Control.');
  }
  if (side === 'edited') return git(root, ['add', '-A', '--', file]);
  if (side !== 'current' && side !== 'incoming') throw new Error('Unknown file version.');
  const tracked = (await git(root, ['ls-files', '-z', '--', file])).stdout;
  if (!tracked) {
    const exists = await fs.lstat(path.join(root, file)).then(() => true, e => { if (e.code !== 'ENOENT') throw e; return false; });
    if (exists) throw new Error('An untracked file occupies this path. Move it before choosing this version.');
    if (!(await git(root, ['ls-tree', '-z', review[side], '--', file])).stdout) return;
  }
  await git(root, ['restore', '--source=' + review[side], '--staged', '--worktree', '--', file]);
}

async function finishReview(root, checkBuffers = () => {}) {
  const review = await currentReview(root);
  if (!review) throw new Error('There is no active TeX sync merge review.');
  checkBuffers();
  if ((await unmerged(root)).length) throw new Error('Resolve each conflicting file before finishing the review.');
  if ((await git(root, ['diff', '--quiet'], [0, 1])).code) throw new Error('Stage or discard your remaining tracked edits before finishing the review.');
  await git(root, ['commit', '-m', 'Merge reviewed changes from ' + review.label]);
}

async function abortReview(root) {
  if (!await currentReview(root)) throw new Error('There is no active TeX sync merge review.');
  await git(root, ['merge', '--abort']);
}

module.exports = { git, value, optional, remotes, connection, isAncestor, trackedChanges, branch, inspect, sync, stagedTree, commitStaged, selectableFiles, autoCommitFileFilter, commitFiles, currentReview, startReview, reviewFiles, resolveFile, finishReview, abortReview };
