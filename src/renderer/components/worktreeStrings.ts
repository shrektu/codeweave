export const WORKTREE_STRINGS = {
  startToggle: "Run in a new worktree",
  startHint:
    "The agent works on its own branch in a separate folder, so other sessions on this repository aren't affected.",
  baseBranchLabel: "Base branch",
  dirtyCheckoutNote: (base: string): string =>
    `Uncommitted changes won't be in the worktree, which starts from the last commit on ${base}.`,
  notRepoNote:
    "This folder isn't a git repository, so the session starts there without a worktree.",
  headerBranchLabel: "Worktree branch",
  headerPathLabel: "Worktree path",
  sidebarBranchTitle: (branch: string): string => `Worktree branch: ${branch}`,
  dialogTitle: "Worktree cleanup",
  dialogIntro: (branch: string, path: string): string =>
    `This session ran in a worktree on ${branch} at ${path}.`,
  statusClean: (base: string): string =>
    `No uncommitted changes, and all commits are in ${base}.`,
  statusDirty: (count: number): string =>
    `${String(count)} uncommitted ${count === 1 ? "file" : "files"}`,
  statusUnmerged: (count: number, base: string): string =>
    `${String(count)} ${count === 1 ? "commit" : "commits"} not in ${base}`,
  statusInUse:
    "Another open session uses this worktree, so it can't be removed.",
  keepAction: "Keep worktree",
  removeAction: "Remove worktree",
  mergeAction: (target: string): string => `Merge into ${target}`,
  pullRequestAction: "Create pull request",
  pushCompareAction: "Push and compare",
  confirmTitle: "Discard uncommitted work?",
  confirmBody:
    "Removing this worktree deletes the files and commits listed below. This can't be undone.",
  confirmAction: "Remove and discard",
  cancelAction: "Cancel",
  mergeConflictBody: (target: string): string =>
    `Merging into ${target} has conflicts. Resolve them in the project folder, then finish or abort the merge.`,
  conflictFilesLabel: "Conflicting files",
  finishMergeAction: "Finish merge",
  abortMergeAction: "Abort merge",
  mergedNotice: (target: string): string => `Merged into ${target}.`,
  removeAfterMergePrompt: "Remove the worktree now that it's merged?",
  pullRequestCreated: "Pull request created:",
  openPullRequestAction: "Open pull request",
  pushedNotice: (branch: string): string => `Pushed ${branch} to origin.`,
  removedNotice: "Worktree removed.",
  loadingStatus: "Checking worktree status…",
  busyLabel: "Working…",
} as const;
