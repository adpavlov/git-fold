import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'out', 'core.js'));

const SCRATCH = os.tmpdir();

function sh(dir, ...args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function write(dir, rel, text) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

function lines(prefix, n = 5) {
  return Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join('\n') + '\n';
}

function commit(dir, subject) {
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '--no-verify', '-m', subject);
}

function makeRepo(opts = {}) {
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'gf-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Test');
  sh(dir, 'config', 'user.email', 'test@example.com');
  sh(dir, 'config', 'commit.gpgsign', 'false');
  write(dir, 'a.txt', lines('a'));
  write(dir, 'o1.txt', lines('o1_'));
  write(dir, 'o2.txt', lines('o2_'));
  commit(dir, 'c1');
  write(dir, 'b.txt', lines('b'));
  write(dir, 'sp ace/f n.txt', lines('s'));
  commit(dir, 'c2');
  write(dir, 'c.txt', lines('c'));
  commit(dir, opts.c3 || 'c3');
  write(dir, 'd.txt', lines('d'));
  commit(dir, 'c4');
  return dir;
}

function addNoise(dir) {
  write(dir, 'o1.txt', lines('o1_').replace('o1_2', 'o1_2-unstaged'));
  write(dir, 'o2.txt', lines('o2_').replace('o2_4', 'o2_4-staged'));
  sh(dir, 'add', 'o2.txt');
  write(dir, 'untracked/u.txt', 'u\n');
}

function snapshot(dir, excluded = []) {
  const ex = excluded.map((e) => `:(exclude)${e}`);
  const diff = sh(dir, 'diff', '--', '.', ...ex);
  const cached = sh(dir, 'diff', '--cached', '--', '.', ...ex);
  const untracked = sh(dir, 'ls-files', '--others', '--exclude-standard', '-z')
    .split('\0')
    .filter(Boolean)
    .filter((f) => !excluded.includes(f))
    .sort();
  return { diff, cached, untracked };
}

function subjects(dir) {
  return sh(dir, 'log', '--format=%s').trim().split('\n');
}

function rev(dir, r) {
  return sh(dir, 'rev-parse', r).trim();
}

function rebaseInProgress(dir) {
  return ['rebase-merge', 'rebase-apply'].some((n) =>
    fs.existsSync(path.resolve(dir, sh(dir, 'rev-parse', '--git-path', n).trim()))
  );
}

function checkSuccess(dir, res, file, needle, before, excluded, subjBefore) {
  assert.deepEqual(subjects(dir), subjBefore);
  assert.ok(sh(dir, 'show', `${res.newTarget}:${file}`).includes(needle));
  assert.equal(sh(dir, 'status', '--porcelain', '--', file).trim(), '');
  assert.deepEqual(snapshot(dir, excluded), before);
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
  assert.ok(!rebaseInProgress(dir));
  assert.equal(rev(dir, 'HEAD'), res.newHead);
}

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test('a) files mode, middle target, unrelated dirty state', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-folded'));
  addNoise(dir);
  const before = snapshot(dir, ['b.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target, paths: [path.join(dir, 'b.txt')] });
  checkSuccess(dir, res, 'b.txt', 'b3-folded', before, ['b.txt'], subj);
  assert.equal(rev(dir, 'HEAD~2'), res.newTarget);
  assert.notEqual(res.newTarget, target);
});

test('b) staged mode with unrelated unstaged and untracked', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-folded'));
  sh(dir, 'add', 'b.txt');
  write(dir, 'o1.txt', lines('o1_').replace('o1_2', 'o1_2-unstaged'));
  write(dir, 'untracked/u.txt', 'u\n');
  const before = snapshot(dir, ['b.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target });
  checkSuccess(dir, res, 'b.txt', 'b3-folded', before, ['b.txt'], subj);
});

test('c) target is HEAD', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD');
  write(dir, 'd.txt', lines('d').replace('d2', 'd2-folded'));
  addNoise(dir);
  const before = snapshot(dir, ['d.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target, paths: ['d.txt'] });
  checkSuccess(dir, res, 'd.txt', 'd2-folded', before, ['d.txt'], subj);
  assert.equal(res.newTarget, res.newHead);
});

test('d) target is the root commit', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~3');
  write(dir, 'a.txt', lines('a').replace('a1', 'a1-folded'));
  addNoise(dir);
  const before = snapshot(dir, ['a.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target, paths: ['a.txt'] });
  checkSuccess(dir, res, 'a.txt', 'a1-folded', before, ['a.txt'], subj);
  assert.equal(sh(dir, 'rev-list', '--max-parents=0', 'HEAD').trim(), res.newTarget);
});

function conflictRepo() {
  const dir = makeRepo();
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-later'));
  commit(dir, 'c5 edits b3');
  return dir;
}

test('e) conflict restores everything (files mode)', async () => {
  const dir = conflictRepo();
  const target = rev(dir, 'HEAD~3');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-fold'));
  addNoise(dir);
  const before = snapshot(dir, ['b.txt']);
  const bDiff = sh(dir, 'diff', '--', 'b.txt');
  const orig = rev(dir, 'HEAD');
  const subj = subjects(dir);
  await assert.rejects(core.fold({ root: dir, target, paths: ['b.txt'] }), /restored/);
  assert.equal(rev(dir, 'HEAD'), orig);
  assert.equal(sh(dir, 'diff', '--', 'b.txt'), bDiff);
  assert.equal(sh(dir, 'diff', '--cached', '--', 'b.txt').trim(), '');
  assert.deepEqual(snapshot(dir, ['b.txt']), before);
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
  assert.ok(!rebaseInProgress(dir));
  assert.deepEqual(subjects(dir), subj);
});

test('e2) conflict restores everything (staged mode)', async () => {
  const dir = conflictRepo();
  const target = rev(dir, 'HEAD~3');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-fold'));
  sh(dir, 'add', 'b.txt');
  write(dir, 'o1.txt', lines('o1_').replace('o1_2', 'o1_2-unstaged'));
  write(dir, 'untracked/u.txt', 'u\n');
  const before = snapshot(dir);
  const cachedBefore = sh(dir, 'diff', '--cached');
  const orig = rev(dir, 'HEAD');
  await assert.rejects(core.fold({ root: dir, target }), /restored/);
  assert.equal(rev(dir, 'HEAD'), orig);
  assert.equal(sh(dir, 'diff', '--cached'), cachedBefore);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
  assert.ok(!rebaseInProgress(dir));
});

test('e3) conflict restores an untracked folded file', async () => {
  const dir = conflictRepo();
  const target = rev(dir, 'HEAD~3');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-fold'));
  write(dir, 'brand-new.txt', 'new\n');
  addNoise(dir);
  const before = snapshot(dir, ['b.txt', 'brand-new.txt']);
  const orig = rev(dir, 'HEAD');
  await assert.rejects(core.fold({ root: dir, target, paths: ['b.txt', 'brand-new.txt'] }), /restored/);
  assert.equal(rev(dir, 'HEAD'), orig);
  assert.equal(sh(dir, 'status', '--porcelain', '--', 'brand-new.txt').trim(), '?? brand-new.txt');
  assert.deepEqual(snapshot(dir, ['b.txt', 'brand-new.txt']), before);
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
});

test('f) merge commit in range throws, nothing changed', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  sh(dir, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  write(dir, 'side.txt', 'side\n');
  commit(dir, 'side commit');
  sh(dir, 'checkout', '-q', 'main');
  sh(dir, 'merge', '-q', '--no-ff', '--no-edit', 'side');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-folded'));
  addNoise(dir);
  const before = snapshot(dir);
  const orig = rev(dir, 'HEAD');
  await assert.rejects(core.fold({ root: dir, target, paths: ['b.txt'] }), /merge commits between target and HEAD/);
  assert.equal(rev(dir, 'HEAD'), orig);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
});

test('g) unrelated "fixup!" commit is not squashed', async () => {
  const dir = makeRepo({ c3: 'fixup! something' });
  const target = rev(dir, 'HEAD~2');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-folded'));
  addNoise(dir);
  const before = snapshot(dir, ['b.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target, paths: ['b.txt'] });
  checkSuccess(dir, res, 'b.txt', 'b3-folded', before, ['b.txt'], subj);
  assert.ok(subjects(dir).includes('fixup! something'));
});

test('h) untracked new file folded into older commit', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  write(dir, 'new file.txt', 'brand new\n');
  addNoise(dir);
  const before = snapshot(dir, ['new file.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target, paths: [path.join(dir, 'new file.txt')] });
  checkSuccess(dir, res, 'new file.txt', 'brand new', before, ['new file.txt'], subj);
});

test('i) path with spaces', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  write(dir, 'sp ace/f n.txt', lines('s').replace('s2', 's2-folded'));
  addNoise(dir);
  const before = snapshot(dir, ['sp ace/f n.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target, paths: ['sp ace/f n.txt'] });
  checkSuccess(dir, res, 'sp ace/f n.txt', 's2-folded', before, ['sp ace/f n.txt'], subj);
});

test('j) partially staged file folds the worktree version', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  write(dir, 'b.txt', lines('b').replace('b1', 'b1-staged'));
  sh(dir, 'add', 'b.txt');
  write(dir, 'b.txt', lines('b').replace('b1', 'b1-staged').replace('b5', 'b5-worktree'));
  addNoise(dir);
  const before = snapshot(dir, ['b.txt']);
  const subj = subjects(dir);
  const res = await core.fold({ root: dir, target, paths: ['b.txt'] });
  checkSuccess(dir, res, 'b.txt', 'b5-worktree', before, ['b.txt'], subj);
  assert.ok(sh(dir, 'show', `${res.newTarget}:b.txt`).includes('b1-staged'));
  assert.ok(sh(dir, 'diff', '--cached', '--name-only').includes('o2.txt'));
});

test('k) detached HEAD throws, nothing changed', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  sh(dir, 'checkout', '-q', '--detach');
  write(dir, 'b.txt', lines('b').replace('b3', 'b3-folded'));
  addNoise(dir);
  const before = snapshot(dir);
  const orig = rev(dir, 'HEAD');
  await assert.rejects(core.fold({ root: dir, target, paths: ['b.txt'] }), /detached/);
  assert.equal(rev(dir, 'HEAD'), orig);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
});

test('l) helpers: changedFiles, hasStaged, recentCommits, lastCommitTouching', async () => {
  const dir = makeRepo();
  sh(dir, 'mv', 'o1.txt', 'o1-renamed.txt');
  write(dir, 'untracked/u.txt', 'u\n');
  const files = await core.changedFiles(dir);
  const ren = files.find((f) => f.path === 'o1-renamed.txt');
  assert.equal(ren.orig, 'o1.txt');
  assert.ok(files.find((f) => f.path === 'untracked/u.txt').untracked);
  assert.equal(await core.hasStaged(dir), true);
  const commits = await core.recentCommits(dir, 10);
  assert.equal(commits.length, 4);
  assert.equal(commits[0].subject, 'c4');
  assert.equal(commits[0].pushed, false);
  assert.equal(await core.lastCommitTouching(dir, ['b.txt']), rev(dir, 'HEAD~2'));
  assert.equal(await core.repoRoot(path.join(dir, 'sp ace')), fs.realpathSync(dir));
});

function authored(dir, subject, n) {
  sh(dir, 'add', '-A');
  execFileSync('git', ['commit', '-q', '--no-verify', '-m', subject], {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: `Author ${n}`,
      GIT_AUTHOR_EMAIL: `author${n}@example.com`,
      GIT_AUTHOR_DATE: `2020-01-0${n}T10:00:00+0100`,
      GIT_COMMITTER_DATE: `2021-02-0${n}T10:00:00+0100`
    }
  });
}

function authorsRepo() {
  const dir = makeRepo();
  write(dir, 'e.txt', lines('e'));
  authored(dir, 'c5\n\nbody five', 5);
  write(dir, 'f.txt', lines('f'));
  authored(dir, 'c6\n\nbody six\nmore six', 6);
  return dir;
}

function meta(dir) {
  return sh(dir, 'log', '--format=%an|%ae|%aI|%B%x00').split('\0').map((x) => x.trim());
}

function trees(dir) {
  return sh(dir, 'log', '--format=%T').trim().split('\n');
}

test('m) reword HEAD commit', async () => {
  const dir = makeRepo();
  const res = await core.reword({ root: dir, target: rev(dir, 'HEAD'), message: 'new subject\n\nnew body\n\n' });
  assert.equal(await core.commitMessage(dir, 'HEAD'), 'new subject\n\nnew body');
  assert.equal(res.newTarget, res.newHead);
  assert.equal(rev(dir, 'HEAD'), res.newHead);
  assert.deepEqual(subjects(dir), ['new subject', 'c3', 'c2', 'c1']);
  assert.ok(!rebaseInProgress(dir));
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
});

test('n) reword older commit keeps later commits, trees and authors', async () => {
  const dir = authorsRepo();
  const target = rev(dir, 'HEAD~2');
  const treesBefore = trees(dir);
  const metaBefore = meta(dir);
  const res = await core.reword({ root: dir, target, message: 'c4 reworded\n\nlonger body\nsecond line' });
  assert.equal(await core.commitMessage(dir, res.newTarget), 'c4 reworded\n\nlonger body\nsecond line');
  assert.equal(rev(dir, 'HEAD~2'), res.newTarget);
  assert.deepEqual(trees(dir), treesBefore);
  const after = meta(dir);
  assert.deepEqual(
    after.filter((_, i) => i !== 2),
    metaBefore.filter((_, i) => i !== 2)
  );
  const hdr = (m) => m.split('|').slice(0, 3).join('|');
  assert.equal(hdr(after[2]), hdr(metaBefore[2]));
  assert.ok(after[0].includes('Author 6|author6@example.com|2020-01-06T10:00:00+01:00'));
  assert.ok(after[1].includes('c5\n\nbody five'));
  assert.ok(after[0].includes('c6\n\nbody six\nmore six'));
});

test('o) reword preserves staged, unstaged and untracked changes', async () => {
  const dir = makeRepo();
  addNoise(dir);
  const before = snapshot(dir);
  const res = await core.reword({ root: dir, target: rev(dir, 'HEAD~2'), message: 'c2 renamed' });
  assert.deepEqual(snapshot(dir), before);
  assert.ok(sh(dir, 'diff', '--cached', '--name-only').includes('o2.txt'));
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
  assert.equal(await core.commitMessage(dir, res.newTarget), 'c2 renamed');
  assert.ok(!rebaseInProgress(dir));
});

test('p) reword keeps lines starting with #', async () => {
  const dir = makeRepo();
  const message = '# heading first\n\nbody\n# comment-like line\n\n  indented\n#';
  const res = await core.reword({ root: dir, target: rev(dir, 'HEAD~1'), message });
  assert.equal(await core.commitMessage(dir, res.newTarget), message);
});

test('q) reword unchanged message throws', async () => {
  const dir = makeRepo();
  const orig = rev(dir, 'HEAD');
  await assert.rejects(core.reword({ root: dir, target: 'HEAD~1', message: 'c3\n\n' }), /commit message is unchanged/);
  await assert.rejects(core.reword({ root: dir, target: 'HEAD~1', message: '  \n' }), /commit message is empty/);
  assert.equal(rev(dir, 'HEAD'), orig);
});

test('r) reword with merge in range throws, nothing changed', async () => {
  const dir = makeRepo();
  const target = rev(dir, 'HEAD~2');
  sh(dir, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  write(dir, 'side.txt', 'side\n');
  commit(dir, 'side commit');
  sh(dir, 'checkout', '-q', 'main');
  sh(dir, 'merge', '-q', '--no-ff', '--no-edit', 'side');
  addNoise(dir);
  const before = snapshot(dir);
  const orig = rev(dir, 'HEAD');
  await assert.rejects(core.reword({ root: dir, target, message: 'other' }), /merge commits between target and HEAD/);
  assert.equal(rev(dir, 'HEAD'), orig);
  assert.deepEqual(snapshot(dir), before);
  assert.equal(sh(dir, 'stash', 'list').trim(), '');
});

let failed = 0;
for (const [name, fn] of cases) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n${e && e.stack ? e.stack : e}`);
  }
}
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
