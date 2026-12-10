import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ChangedFile {
  path: string;
  orig?: string;
  index: string;
  worktree: string;
  status: string;
  untracked: boolean;
}

export interface CommitInfo {
  sha: string;
  short: string;
  subject: string;
  author: string;
  date: string;
  isMerge: boolean;
  pushed: boolean;
}

export interface FoldOptions {
  root: string;
  target: string;
  paths?: string[];
  log?: (line: string) => void;
}

export interface FoldResult {
  newTarget: string;
  newHead: string;
}

type Log = (line: string) => void;

const BASE_ARGS = ['--literal-pathspecs', '-c', 'core.quotepath=off'];

function run(
  root: string,
  args: string[],
  o: { env?: NodeJS.ProcessEnv; log?: Log } = {}
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const full = [...BASE_ARGS, ...args];
    if (o.log) {
      o.log('$ git ' + args.join(' '));
    }
    execFile(
      'git',
      full,
      {
        cwd: root,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(o.env || {}) },
        maxBuffer: 256 * 1024 * 1024,
        encoding: 'utf8'
      },
      (err, stdout, stderr) => {
        if (err && typeof (err as NodeJS.ErrnoException).code !== 'number') {
          reject(err);
          return;
        }
        const code = err ? ((err as NodeJS.ErrnoException).code as unknown as number) : 0;
        if (o.log && stderr && stderr.trim()) {
          for (const line of stderr.trim().split('\n')) {
            o.log(line);
          }
        }
        resolve({ code, stdout, stderr });
      }
    );
  });
}

async function must(
  root: string,
  args: string[],
  o: { env?: NodeJS.ProcessEnv; log?: Log } = {}
): Promise<string> {
  const r = await run(root, args, o);
  if (r.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}

export async function repoRoot(dir: string): Promise<string> {
  const out = await must(dir, ['rev-parse', '--show-toplevel']);
  return out.trim();
}

function statusLabel(x: string, y: string): string {
  if (x === '?' && y === '?') {
    return 'Untracked';
  }
  const c = y !== ' ' ? y : x;
  switch (c) {
    case 'M':
      return 'Modified';
    case 'A':
      return 'Added';
    case 'D':
      return 'Deleted';
    case 'R':
      return 'Renamed';
    case 'C':
      return 'Copied';
    case 'U':
      return 'Conflict';
    case 'T':
      return 'Type changed';
    default:
      return 'Changed';
  }
}

export async function changedFiles(root: string): Promise<ChangedFile[]> {
  const out = await must(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = out.split('\0');
  const files: ChangedFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) {
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    const p = entry.slice(3);
    let orig: string | undefined;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      orig = parts[++i];
    }
    files.push({
      path: p,
      orig,
      index: x,
      worktree: y,
      status: statusLabel(x, y),
      untracked: x === '?' && y === '?'
    });
  }
  return files;
}

export async function hasStaged(root: string): Promise<boolean> {
  const r = await run(root, ['diff', '--cached', '--quiet']);
  return r.code === 1;
}

export async function recentCommits(root: string, n: number): Promise<CommitInfo[]> {
  const fmt = ['%H', '%h', '%s', '%an', '%ar', '%P'].join('%x1f');
  const out = await must(root, ['log', `-n${n}`, `--format=${fmt}%x1e`]);
  const unpushed = new Set<string>();
  const l = await run(root, ['rev-list', 'HEAD', '--not', '--remotes']);
  const hasUpstream = l.code === 0;
  if (hasUpstream) {
    for (const s of l.stdout.split('\n')) {
      if (s) {
        unpushed.add(s);
      }
    }
  }
  const commits: CommitInfo[] = [];
  for (const rec of out.split('\x1e')) {
    const r = rec.replace(/^\n/, '');
    if (!r) {
      continue;
    }
    const f = r.split('\x1f');
    if (f.length < 6) {
      continue;
    }
    commits.push({
      sha: f[0],
      short: f[1],
      subject: f[2],
      author: f[3],
      date: f[4],
      isMerge: f[5].trim().split(/\s+/).filter(Boolean).length > 1,
      pushed: hasUpstream && !unpushed.has(f[0])
    });
  }
  return commits;
}

export async function lastCommitTouching(root: string, paths: string[]): Promise<string | undefined> {
  if (paths.length === 0) {
    return undefined;
  }
  const rels = paths.map((p) => toRel(root, p));
  const r = await run(root, ['log', '-1', '--format=%H', '--', ...rels]);
  const sha = r.stdout.trim();
  return r.code === 0 && sha ? sha : undefined;
}

function toRel(root: string, p: string): string {
  let rel: string;
  if (path.isAbsolute(p)) {
    rel = path.relative(root, p);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      try {
        const rr = fs.realpathSync(root);
        const rp = path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
        rel = path.relative(rr, rp);
      } catch {
        rel = path.relative(root, p);
      }
    }
  } else {
    rel = path.normalize(p);
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path is outside the repository: ${p}`);
  }
  return rel.split(path.sep).join('/');
}

async function inProgress(root: string): Promise<string | undefined> {
  const checks: [string, string][] = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert']
  ];
  for (const [name, label] of checks) {
    const out = (await must(root, ['rev-parse', '--git-path', name])).trim();
    if (fs.existsSync(path.resolve(root, out))) {
      return label;
    }
  }
  return undefined;
}

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

interface Preflight {
  targetSha: string;
  origHead: string;
  n: number;
}

async function preflight(root: string, target: string, log?: Log): Promise<Preflight> {
  const g = (args: string[]) => run(root, args, { log });
  const gm = (args: string[]) => must(root, args, { log });

  const prog = await inProgress(root);
  if (prog) {
    throw new Error(`a ${prog} is in progress; finish or abort it first`);
  }
  if ((await g(['symbolic-ref', '-q', 'HEAD'])).code !== 0) {
    throw new Error('HEAD is detached; check out a branch first');
  }
  const tr = await g(['rev-parse', '--verify', `${target}^{commit}`]);
  if (tr.code !== 0) {
    throw new Error(`target ${target} is not a commit`);
  }
  const targetSha = tr.stdout.trim();
  if ((await g(['merge-base', '--is-ancestor', targetSha, 'HEAD'])).code !== 0) {
    throw new Error('target is not an ancestor of HEAD');
  }
  const parents = (await gm(['rev-list', '--parents', '-n1', targetSha])).trim().split(/\s+/);
  if (parents.length > 2) {
    throw new Error('target is a merge commit');
  }
  const merges = (await gm(['rev-list', '--merges', `${targetSha}..HEAD`])).trim();
  if (merges) {
    throw new Error('merge commits between target and HEAD are not supported');
  }
  const origHead = (await gm(['rev-parse', 'HEAD'])).trim();
  const n = parseInt((await gm(['rev-list', '--count', `${targetSha}..HEAD`])).trim(), 10);
  return { targetSha, origHead, n };
}

async function restoreRepo(
  root: string,
  log: Log | undefined,
  origHead: string,
  stashed: boolean,
  extra?: (attempt: (args: string[]) => Promise<void>) => Promise<void>
): Promise<string[]> {
  const problems: string[] = [];
  const attempt = async (args: string[], fatal: boolean) => {
    const r = await run(root, args, { log });
    if (r.code !== 0 && fatal) {
      problems.push(`git ${args.join(' ')}: ${(r.stderr || r.stdout).trim()}`);
    }
  };
  await attempt(['rebase', '--abort'], false);
  await attempt(['reset', '-q', '--soft', origHead], true);
  if (extra) {
    await extra((args) => attempt(args, true));
  }
  if (stashed) {
    await attempt(['stash', 'pop', '--index'], true);
  }
  return problems;
}

interface RewriteOptions {
  root: string;
  log?: Log;
  pre: Preflight;
  head: string[];
  label: string;
  message?: string;
  extraRestore?: (attempt: (args: string[]) => Promise<void>) => Promise<void>;
}

async function rewriteHistory(o: RewriteOptions): Promise<FoldResult> {
  const { root, log, pre } = o;
  const g = (args: string[], env?: NodeJS.ProcessEnv) => run(root, args, { env, log });
  const gm = (args: string[]) => must(root, args, { log });

  let stashed = false;
  let tmpDir: string | undefined;
  let rebaseErr = '';
  let ok = false;
  try {
    const dirty = (await gm(['status', '--porcelain=v1', '--untracked-files=no'])).trim();
    if (dirty) {
      await gm(['stash', 'push', '-m', 'git-fold']);
      stashed = true;
    }
    const commits = (await gm(['rev-list', '--reverse', `${pre.targetSha}..${pre.origHead}`]))
      .split('\n')
      .filter(Boolean);
    const todo = [...o.head, ...commits.map((c) => `pick ${c}`)].join('\n') + '\n';
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-fold-'));
    const todoFile = path.join(tmpDir, 'todo');
    fs.writeFileSync(todoFile, todo);
    let editor = ':';
    if (o.message !== undefined) {
      const msgFile = path.join(tmpDir, 'message');
      fs.writeFileSync(msgFile, o.message + '\n');
      editor = `cp ${shellQuote(msgFile)}`;
    }
    const hasParent = (await g(['rev-parse', '--verify', '-q', `${pre.targetSha}^`])).code === 0;
    const rebaseArgs = ['rebase', '-i', '--no-autosquash', '--no-update-refs', '--no-autostash'];
    rebaseArgs.push(...(hasParent ? [`${pre.targetSha}^`] : ['--root']));
    const cfg = o.message !== undefined ? ['-c', 'commit.cleanup=whitespace'] : [];
    const r = await g([...cfg, ...rebaseArgs], {
      GIT_SEQUENCE_EDITOR: `cp ${shellQuote(todoFile)}`,
      GIT_EDITOR: editor
    });
    if (r.code !== 0) {
      rebaseErr = (r.stderr + '\n' + r.stdout).trim();
    } else {
      ok = true;
    }
  } catch (e) {
    rebaseErr = (e as Error).message;
  } finally {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (!ok) {
    const problems = await restoreRepo(root, log, pre.origHead, stashed, o.extraRestore);
    throw new Error(
      `${rebaseErr}\nThe repository was restored to its previous state.` +
        (problems.length ? '\nRestore problems:\n' + problems.join('\n') : '')
    );
  }

  if (stashed) {
    const stashSha = (await g(['rev-parse', 'stash@{0}'])).stdout.trim();
    const p = await g(['stash', 'pop', '--index']);
    if (p.code !== 0) {
      throw new Error(
        `The ${o.label} succeeded but the other changes could not be restored and remain in the stash (stash@{0} ${stashSha}): ${(p.stderr || p.stdout).trim()}`
      );
    }
  }

  const newHead = (await gm(['rev-parse', 'HEAD'])).trim();
  const newTarget = (await gm(['rev-parse', `HEAD~${pre.n}`])).trim();
  return { newTarget, newHead };
}

export async function commitMessage(root: string, sha: string): Promise<string> {
  const out = await must(root, ['log', '-1', '--format=%B', sha]);
  return out.replace(/\s+$/, '');
}

export async function fold(opts: FoldOptions): Promise<FoldResult> {
  const root = opts.root;
  const log = opts.log;
  const g = (args: string[]) => run(root, args, { log });
  const gm = (args: string[]) => must(root, args, { log });

  const pre = await preflight(root, opts.target, log);
  const { targetSha, origHead } = pre;

  const filesMode = opts.paths !== undefined;
  let paths: string[] = [];
  let untrackedPaths: string[] = [];
  if (filesMode) {
    const wanted = Array.from(new Set(opts.paths!.map((p) => toRel(root, p))));
    if (wanted.length === 0) {
      throw new Error('no paths given');
    }
    const changed = await changedFiles(root);
    const expanded = new Set<string>();
    const untr = new Set<string>();
    for (const w of wanted) {
      const hit = changed.find((c) => c.path === w || c.orig === w);
      if (!hit) {
        throw new Error(`no changes to fold in ${w}`);
      }
      expanded.add(hit.path);
      if (hit.orig) {
        expanded.add(hit.orig);
      }
      if (hit.untracked) {
        untr.add(hit.path);
      }
    }
    paths = Array.from(expanded);
    untrackedPaths = Array.from(untr);
  } else if ((await g(['diff', '--cached', '--quiet'])).code !== 1) {
    throw new Error('nothing is staged');
  }

  const extraRestore = async (attempt: (args: string[]) => Promise<void>) => {
    if (filesMode) {
      const tracked = paths.filter((p) => !untrackedPaths.includes(p));
      if (tracked.length) {
        await attempt(['reset', '-q', origHead, '--', ...tracked]);
      }
      for (const u of untrackedPaths) {
        await attempt(['rm', '-q', '--cached', '--', u]);
      }
    }
  };

  let fixupSha: string;
  try {
    if (filesMode) {
      if (untrackedPaths.length) {
        await gm(['add', '--', ...untrackedPaths]);
      }
      await gm([
        'commit',
        '--no-verify',
        '--no-gpg-sign',
        '-m',
        `fold! ${targetSha}`,
        '--only',
        '--',
        ...paths
      ]);
    } else {
      await gm(['commit', '--no-verify', '--no-gpg-sign', '-m', `fold! ${targetSha}`]);
    }
    fixupSha = (await gm(['rev-parse', 'HEAD'])).trim();
  } catch (e) {
    const problems = await restoreRepo(root, log, origHead, false, extraRestore);
    throw new Error(
      `${(e as Error).message}\nThe repository was restored.` +
        (problems.length ? '\n' + problems.join('\n') : '')
    );
  }

  return rewriteHistory({
    root,
    log,
    pre,
    head: [`pick ${targetSha}`, `fixup ${fixupSha}`],
    label: 'fold',
    extraRestore
  });
}

export async function reword(opts: {
  root: string;
  target: string;
  message: string;
  log?: Log;
}): Promise<FoldResult> {
  const message = opts.message.replace(/\s+$/, '');
  if (!message) {
    throw new Error('commit message is empty');
  }
  const pre = await preflight(opts.root, opts.target, opts.log);
  if (message === (await commitMessage(opts.root, pre.targetSha))) {
    throw new Error('commit message is unchanged');
  }
  return rewriteHistory({
    root: opts.root,
    log: opts.log,
    pre,
    head: [`reword ${pre.targetSha}`],
    label: 'reword',
    message
  });
}
