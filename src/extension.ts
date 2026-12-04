import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  CommitInfo,
  changedFiles,
  fold,
  hasStaged,
  lastCommitTouching,
  recentCommits,
  repoRoot
} from './core';

interface GitRepository {
  rootUri: vscode.Uri;
  status(): Promise<void>;
}

interface GitApi {
  repositories: GitRepository[];
}

interface CommitItem extends vscode.QuickPickItem {
  commit: CommitInfo;
}

function isResource(x: unknown): x is { resourceUri: vscode.Uri } {
  const u = !!x && typeof x === 'object' ? (x as { resourceUri?: { fsPath?: unknown } }).resourceUri : undefined;
  return !!u && typeof u.fsPath === 'string';
}

function isSourceControl(x: unknown): x is { rootUri?: vscode.Uri } {
  return !!x && typeof x === 'object' && 'rootUri' in (x as object) && !('resourceUri' in (x as object));
}

async function pickRepo(): Promise<string | undefined> {
  const ext = vscode.extensions.getExtension('vscode.git');
  if (!ext) {
    throw new Error('The built-in Git extension is not available');
  }
  const exp = ext.isActive ? ext.exports : await ext.activate();
  const api = exp.getAPI(1) as GitApi;
  const repos = api.repositories;
  if (repos.length === 0) {
    throw new Error('No Git repository is open');
  }
  if (repos.length === 1) {
    return repos[0].rootUri.fsPath;
  }
  const picked = await vscode.window.showQuickPick(
    repos.map((r) => ({ label: path.basename(r.rootUri.fsPath), description: r.rootUri.fsPath })),
    { placeHolder: 'Select repository' }
  );
  return picked?.description;
}

function sameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return a === b;
  }
}

async function refreshRepo(root: string): Promise<void> {
  try {
    const ext = vscode.extensions.getExtension('vscode.git');
    if (!ext) {
      return;
    }
    const exp = ext.isActive ? ext.exports : await ext.activate();
    const api = exp.getAPI(1) as GitApi;
    const repo = api.repositories.find((r) => sameDir(r.rootUri.fsPath, root));
    if (repo) {
      await repo.status();
    }
  } catch {
    return;
  }
}

async function resolveRoot(args: unknown[], resources: vscode.Uri[]): Promise<string | undefined> {
  if (resources.length > 0) {
    return repoRoot(path.dirname(resources[0].fsPath));
  }
  if (isSourceControl(args[0]) && args[0].rootUri) {
    return repoRoot(args[0].rootUri.fsPath);
  }
  return pickRepo();
}

function collectResources(args: unknown[]): vscode.Uri[] {
  if (Array.isArray(args[1]) && args[1].length > 0) {
    return args[1].filter(isResource).map((r) => r.resourceUri);
  }
  return args.filter(isResource).map((r) => r.resourceUri);
}

async function chooseScope(
  root: string,
  resources: vscode.Uri[]
): Promise<{ paths?: string[]; count: number } | undefined> {
  if (resources.length > 0) {
    return { paths: resources.map((r) => r.fsPath), count: resources.length };
  }
  const staged = await hasStaged(root);
  if (staged) {
    const choice = await vscode.window.showQuickPick(
      [{ label: 'Staged changes' }, { label: 'Choose files…' }],
      { placeHolder: 'What do you want to fold?' }
    );
    if (!choice) {
      return undefined;
    }
    if (choice.label === 'Staged changes') {
      return { count: 0 };
    }
  }
  const files = await changedFiles(root);
  if (files.length === 0) {
    throw new Error('There are no changes to fold');
  }
  const picked = await vscode.window.showQuickPick(
    files.map((f) => ({ label: f.path, description: f.status })),
    { canPickMany: true, placeHolder: 'Select files to fold' }
  );
  if (!picked || picked.length === 0) {
    return undefined;
  }
  return { paths: picked.map((p) => path.join(root, p.label)), count: picked.length };
}

async function chooseTarget(root: string, paths: string[] | undefined): Promise<CommitInfo | undefined> {
  const commits: CommitInfo[] = [];
  for (const c of await recentCommits(root, 100)) {
    if (c.isMerge || c.pushed) {
      break;
    }
    commits.push(c);
  }
  if (commits.length === 0) {
    throw new Error('No unpushed commits to fold into');
  }
  const items: CommitItem[] = commits.map((c) => ({
    label: `$(git-commit) ${c.subject}`,
    description: `${c.author}, ${c.date}`,
    commit: c
  }));
  if (paths) {
    const last = await lastCommitTouching(root, paths);
    const idx = items.findIndex((i) => i.commit.sha === last);
    if (idx >= 0) {
      const [it] = items.splice(idx, 1);
      it.description = `last touched these files — ${it.description}`;
      items.unshift(it);
    }
  }
  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: 'Select the commit to fold into',
    matchOnDescription: true,
    matchOnDetail: true
  });
  if (!picked) {
    return undefined;
  }
  return picked.commit;
}

export function activate(context: vscode.ExtensionContext): void {
  const out = vscode.window.createOutputChannel('Git Fold');
  context.subscriptions.push(out);

  const cmd = vscode.commands.registerCommand('gitFold.foldIntoCommit', async (...args: unknown[]) => {
    let rootForRefresh: string | undefined;
    try {
      const resources = collectResources(args);
      const root = await resolveRoot(args, resources);
      if (!root) {
        return;
      }
      rootForRefresh = root;
      const scope = await chooseScope(root, resources);
      if (!scope) {
        return;
      }
      const target = await chooseTarget(root, scope.paths);
      if (!target) {
        return;
      }
      out.appendLine(`--- fold ${scope.paths ? scope.count + ' file(s)' : 'staged changes'} into ${target.short} ${target.subject}`);
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Git Fold: rewriting history…' },
        () =>
          fold({
            root,
            target: target.sha,
            paths: scope.paths,
            log: (l) => out.appendLine(l)
          })
      );
      const what = scope.paths ? `${scope.count} file(s)` : 'staged changes';
      vscode.window.showInformationMessage(`Folded ${what} into "${target.subject}"`);
      await refreshRepo(root);
    } catch (e) {
      out.appendLine(`ERROR: ${(e as Error).message}`);
      out.show(true);
      vscode.window.showErrorMessage(`Git Fold: ${(e as Error).message.split('\n')[0]}`);
      if (rootForRefresh) {
        await refreshRepo(rootForRefresh);
      }
    }
  });
  context.subscriptions.push(cmd);
}

export function deactivate(): void {}
