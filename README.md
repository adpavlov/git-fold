# Git Fold

Fold selected working-tree or staged changes into an older (unpushed) commit, or edit the message of an unpushed commit, without touching other changes.

## Usage

Start the command from one of three entry points:

- The fold icon in the Source Control title bar.
- Right-click changed files in Source Control and choose "Fold Changes into Commit…". The selected files are used directly.
- The Command Palette command "Git Fold: Fold Changes into Commit…".

From the title bar or the Command Palette, the flow is:

1. If anything is staged, choose "Staged changes" to fold exactly what is staged, or "Choose files…". If nothing is staged, the file picker opens directly.
2. Select one or more files to fold (skipped for "Staged changes").
3. Select the target commit by its message. Only unpushed commits are listed. When files were selected, the commit that last touched them is listed first and marked "last touched these files".

## Edit a commit message

Rewrite the full message (subject and body) of an unpushed commit. Start the command from one of three entry points:

- The edit icon in the Source Control title bar.
- Right-click a commit in the Source Control Graph and choose "Edit Commit Message…".
- The Command Palette command "Git Fold: Edit Commit Message…".

The message opens in an editor tab. Save to apply it, or close the tab without saving to cancel. Lines starting with `#` are kept. As with folding, only unpushed commits after the last merge can be edited, and uncommitted changes are left exactly as they were.

## How it works

Git Fold creates a temporary fixup commit containing only the chosen changes, stashes the other tracked uncommitted changes, and runs a scripted interactive rebase that squashes the fixup into the target commit. The stash is then restored. If any step fails, the repository is restored to its previous state.

The git commands that run, and their output, are written to the "Git Fold" output channel.

## Limitations

- Only unpushed commits are offered. The list stops at the first pushed commit or merge commit. If the repository has no remote-tracking refs, every commit is treated as unpushed.
- Not available with a detached HEAD, or while a rebase, merge, cherry-pick, or revert is in progress.
- Merge commits cannot be targets, and the fold fails if a merge commit lies between the target and HEAD.

## Requirements

- VS Code 1.90 or later, with the built-in Git extension enabled.
- git available on PATH.

## License

MIT.
