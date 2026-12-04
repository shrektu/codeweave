import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { MergeStatus, type MergeOutcome } from "../domain/types";
import { isProtectedPath } from "../domain/pathScope";
import { IpcError, IpcErrorCode } from "../shared/protocol";

import {
  BINARY_SNIFF_BYTES,
  CONFLICT_MARKER_OURS,
  CONFLICT_MARKER_SEPARATOR,
  CONFLICT_MARKER_THEIRS,
  FLOW_BRANCH_PREFIX,
  FLOW_RUN_SHORT_ID_LENGTH,
  FLOW_WORKTREE_INFIX,
  FLOW_WORKTREES_DIR,
  GIT_BINARY,
  GIT_REGULAR_MODE_PREFIX,
  LINE_BREAK,
  MERGE_STAGE_OURS,
  MERGE_STAGE_THEIRS,
  NUL_BYTE,
  NUL_CHAR,
  PORCELAIN_BRANCH_PREFIX,
  PORCELAIN_WORKTREE_PREFIX,
} from "./constants";
import type { ExecText } from "./exec";
import { normalizeGitRoot } from "./worktree";

export interface FlowWorktree {
  readonly runId: string;
  readonly projectRoot: string;
  readonly path: string;
  readonly branch: string;
  readonly base: string;
}

export type WorktreeGuard = (
  worktreesDir: string,
  worktreePath: string,
) => Promise<void>;

export interface WorktreeCreateOptions {
  readonly id: string;
  readonly branch: string;
  readonly baseRef: string | null;
  readonly requireClean: boolean;
}

export interface WorktreeDestinationInput {
  readonly worktreesDir: string;
  readonly realWorktreesDir: string;
  readonly protectedPaths: readonly string[];
  readonly platform: NodeJS.Platform;
}

export interface FlowWorktrees {
  resolveProjectRoot(cwd: string): Promise<string>;
  create(
    projectCwd: string,
    runId: string,
    guard?: WorktreeGuard,
  ): Promise<FlowWorktree>;
  createFrom(
    projectCwd: string,
    options: WorktreeCreateOptions,
    guard?: WorktreeGuard,
  ): Promise<FlowWorktree>;
  listBranches(projectRoot: string): Promise<string[]>;
  currentBranch(projectRoot: string): Promise<string | null>;
  commitAll(worktree: FlowWorktree, message: string): Promise<string | null>;
  diff(worktree: FlowWorktree): Promise<string>;
  workingDiff(cwd: string): Promise<string>;
  isDirty(cwd: string): Promise<boolean>;
  merge(worktree: FlowWorktree): Promise<MergeOutcome>;
  finishMerge(worktree: FlowWorktree): Promise<MergeOutcome>;
  abortMerge(worktree: FlowWorktree): Promise<void>;
  remove(worktree: FlowWorktree): Promise<void>;
  discard(worktree: FlowWorktree): Promise<void>;
}

type Git = (dir: string, args: readonly string[]) => Promise<string>;

const GIT_EXIT_FALSE = 1;
const WORKTREE_PLACEMENT_MESSAGE =
  "The worktree was not created inside the worktrees directory";
const UNTRACKED_FILES_HEADING = "Untracked files:";

function exitCode(error: unknown): number | undefined {
  if (error instanceof Error && "code" in error) {
    return typeof error.code === "number" ? error.code : undefined;
  }
  return undefined;
}

function isConflictMarker(line: string): boolean {
  return (
    line.startsWith(CONFLICT_MARKER_OURS) ||
    line === CONFLICT_MARKER_SEPARATOR ||
    line.startsWith(CONFLICT_MARKER_THEIRS)
  );
}

interface UnmergedEntry {
  readonly stages: Set<number>;
  regular: boolean;
}

async function readRegularFile(file: string): Promise<Buffer | null> {
  try {
    if (!(await lstat(file)).isFile()) {
      return null;
    }
    return await readFile(file);
  } catch (error) {
    console.warn(`cannot read unmerged path: ${file}`, error);
    return null;
  }
}

function hasBothSides(stages: ReadonlySet<number>): boolean {
  return stages.has(MERGE_STAGE_OURS) && stages.has(MERGE_STAGE_THEIRS);
}

async function isUnresolved(
  file: string,
  entry: UnmergedEntry,
): Promise<boolean> {
  if (!entry.regular || !hasBothSides(entry.stages)) {
    return true;
  }
  const content = await readRegularFile(file);
  if (
    content === null ||
    content.subarray(0, BINARY_SNIFF_BYTES).includes(NUL_BYTE)
  ) {
    return true;
  }
  return content.toString("utf8").split(LINE_BREAK).some(isConflictMarker);
}

async function gitSucceeds(
  git: Git,
  dir: string,
  args: readonly string[],
): Promise<boolean> {
  try {
    await git(dir, args);
    return true;
  } catch (error) {
    if (exitCode(error) === GIT_EXIT_FALSE) {
      return false;
    }
    throw error;
  }
}

async function head(git: Git, dir: string): Promise<string> {
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

async function isDirty(git: Git, dir: string): Promise<boolean> {
  return (await git(dir, ["status", "--porcelain"])).trim() !== "";
}

function mergeInProgress(git: Git, dir: string): Promise<boolean> {
  return gitSucceeds(git, dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
}

async function unmergedStages(
  git: Git,
  dir: string,
): Promise<Map<string, UnmergedEntry>> {
  const entries = new Map<string, UnmergedEntry>();
  const output = await git(dir, ["ls-files", "-u", "-z"]);
  for (const line of output.split(NUL_CHAR)) {
    const tab = line.indexOf("\t");
    if (tab >= 0) {
      const file = line.slice(tab + 1);
      const [mode, , stage] = line.slice(0, tab).split(" ");
      const entry = entries.get(file) ?? { stages: new Set(), regular: true };
      entry.stages.add(Number(stage));
      entry.regular &&= mode?.startsWith(GIT_REGULAR_MODE_PREFIX) ?? false;
      entries.set(file, entry);
    }
  }
  return entries;
}

async function unmergedFiles(git: Git, dir: string): Promise<string[]> {
  return [...(await unmergedStages(git, dir)).keys()];
}

async function currentBranchRef(git: Git, dir: string): Promise<string> {
  try {
    return (await git(dir, ["symbolic-ref", "-q", "HEAD"])).trim();
  } catch (error) {
    if (exitCode(error) === GIT_EXIT_FALSE) {
      throw new IpcError(
        IpcErrorCode.CONFLICT,
        "The project is not on a branch",
      );
    }
    throw error;
  }
}

async function requireMergeInProgress(git: Git, dir: string): Promise<void> {
  if (!(await mergeInProgress(git, dir))) {
    throw new IpcError(IpcErrorCode.CONFLICT, "No merge is in progress");
  }
}

async function mergedOutcome(git: Git, dir: string): Promise<MergeOutcome> {
  return { status: MergeStatus.merged, commit: await head(git, dir) };
}

async function resolveProjectRoot(git: Git, cwd: string): Promise<string> {
  try {
    return normalizeGitRoot(
      await git(cwd, ["rev-parse", "--show-toplevel"]),
      path,
    );
  } catch (error) {
    console.warn(`not a git worktree: ${cwd}`, error);
    throw new IpcError(IpcErrorCode.VALIDATION, `Not a git repository: ${cwd}`);
  }
}

function worktreePath(projectRoot: string, runId: string): string {
  const shortId = runId.slice(0, FLOW_RUN_SHORT_ID_LENGTH);
  return path.join(
    path.dirname(projectRoot),
    FLOW_WORKTREES_DIR,
    `${path.basename(projectRoot)}${FLOW_WORKTREE_INFIX}${shortId}`,
  );
}

export async function isLinkEntry(entry: string): Promise<boolean> {
  try {
    return (await lstat(entry)).isSymbolicLink();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function isUnsafeWorktreeDestination(
  input: WorktreeDestinationInput,
): Promise<boolean> {
  return (
    (await isLinkEntry(input.worktreesDir)) ||
    isProtectedPath(
      input.realWorktreesDir,
      input.protectedPaths,
      input.platform,
    ) ||
    isProtectedPath(input.worktreesDir, input.protectedPaths, input.platform)
  );
}

async function assertWorktreePlacement(
  worktreesDir: string,
  worktreePath: string,
): Promise<void> {
  const inside =
    !(await isLinkEntry(worktreesDir)) &&
    (await realpath(worktreePath)) ===
      path.join(await realpath(worktreesDir), path.basename(worktreePath));
  if (!inside) {
    throw new IpcError(IpcErrorCode.VALIDATION, WORKTREE_PLACEMENT_MESSAGE);
  }
}

async function registeredPath(
  git: Git,
  worktree: FlowWorktree,
): Promise<string> {
  const listing = await git(worktree.projectRoot, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  let current = worktree.path;
  for (const line of listing.split(LINE_BREAK)) {
    if (line.startsWith(PORCELAIN_WORKTREE_PREFIX)) {
      current = line.slice(PORCELAIN_WORKTREE_PREFIX.length);
    } else if (line === `${PORCELAIN_BRANCH_PREFIX}${worktree.branch}`) {
      return current;
    }
  }
  return worktree.path;
}

async function attempt(
  subject: string,
  step: () => Promise<unknown>,
): Promise<void> {
  try {
    await step();
  } catch (error) {
    console.warn(`flow worktree cleanup failed: ${subject}`, error);
  }
}

type BeforePrune = (projectRoot: string) => Promise<void>;

interface CreateHooks {
  readonly guard: WorktreeGuard | undefined;
  readonly beforePrune: BeforePrune | undefined;
}

async function discardWorktree(
  git: Git,
  worktree: FlowWorktree,
  beforePrune: BeforePrune | undefined,
): Promise<void> {
  const root = worktree.projectRoot;
  let registered = worktree.path;
  await attempt(worktree.branch, async () => {
    registered = await registeredPath(git, worktree);
  });
  await attempt(registered, () =>
    git(root, ["worktree", "remove", "--force", registered]),
  );
  await attempt(root, async () => {
    await beforePrune?.(root);
  });
  await attempt(root, () => git(root, ["worktree", "prune"]));
  await attempt(worktree.branch, () =>
    git(root, ["branch", "-D", worktree.branch]),
  );
}

async function createFrom(
  git: Git,
  projectCwd: string,
  options: WorktreeCreateOptions,
  hooks: CreateHooks,
): Promise<FlowWorktree> {
  const { guard, beforePrune } = hooks;
  const projectRoot = await resolveProjectRoot(git, projectCwd);
  if (options.requireClean && (await isDirty(git, projectRoot))) {
    throw new IpcError(
      IpcErrorCode.CONFLICT,
      "The project has uncommitted changes",
    );
  }
  const base = await resolveBase(git, projectRoot, options.baseRef);
  const dir = worktreePath(projectRoot, options.id);
  const worktreesDir = path.dirname(dir);
  await guard?.(worktreesDir, dir);
  await git(projectRoot, ["worktree", "add", "-b", options.branch, dir, base]);
  const worktree = {
    runId: options.id,
    projectRoot,
    path: dir,
    branch: options.branch,
    base,
  };
  if (guard === undefined) {
    return worktree;
  }
  try {
    await guard(worktreesDir, dir);
    await assertWorktreePlacement(worktreesDir, dir);
  } catch (error) {
    await discardWorktree(git, worktree, beforePrune);
    throw error;
  }
  return worktree;
}

async function resolveBase(
  git: Git,
  projectRoot: string,
  baseRef: string | null,
): Promise<string> {
  if (baseRef === null) {
    return head(git, projectRoot);
  }
  try {
    const resolved = (
      await git(projectRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${baseRef}^{commit}`,
      ])
    ).trim();
    if (resolved !== "") {
      return resolved;
    }
  } catch (error) {
    if (exitCode(error) !== GIT_EXIT_FALSE) {
      throw error;
    }
  }
  throw new IpcError(
    IpcErrorCode.VALIDATION,
    `Unknown base branch: ${baseRef}`,
  );
}

async function listBranches(git: Git, projectRoot: string): Promise<string[]> {
  const output = await git(projectRoot, [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ]);
  return output
    .split(LINE_BREAK)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .sort();
}

async function currentBranch(
  git: Git,
  projectRoot: string,
): Promise<string | null> {
  try {
    return (
      await git(projectRoot, ["symbolic-ref", "--short", "-q", "HEAD"])
    ).trim();
  } catch (error) {
    if (exitCode(error) === GIT_EXIT_FALSE) {
      return null;
    }
    throw error;
  }
}

async function commitAll(
  git: Git,
  worktree: FlowWorktree,
  message: string,
): Promise<string | null> {
  await git(worktree.path, ["add", "-A"]);
  if (await gitSucceeds(git, worktree.path, ["diff", "--cached", "--quiet"])) {
    return null;
  }
  await git(worktree.path, ["commit", "-m", message]);
  return head(git, worktree.path);
}

async function diff(git: Git, worktree: FlowWorktree): Promise<string> {
  await git(worktree.path, ["add", "-A", "--intent-to-add"]);
  return git(worktree.path, ["diff", worktree.base]);
}

async function workingDiff(git: Git, cwd: string): Promise<string> {
  const tracked = await git(cwd, ["diff", "HEAD"]);
  const untracked = (
    await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])
  )
    .split(NUL_CHAR)
    .filter((file) => file !== "");
  return untracked.length === 0
    ? tracked
    : `${tracked}\n${UNTRACKED_FILES_HEADING}\n${untracked.join("\n")}\n`;
}

async function merge(git: Git, worktree: FlowWorktree): Promise<MergeOutcome> {
  const { projectRoot, branch } = worktree;
  await currentBranchRef(git, projectRoot);
  if (await isDirty(git, projectRoot)) {
    throw new IpcError(
      IpcErrorCode.CONFLICT,
      "The project has uncommitted changes",
    );
  }
  if (await mergeInProgress(git, projectRoot)) {
    throw new IpcError(IpcErrorCode.CONFLICT, "A merge is already in progress");
  }
  try {
    await git(projectRoot, [
      "merge",
      "--no-ff",
      "-m",
      `Merge ${branch}`,
      branch,
    ]);
  } catch (error) {
    const files = await unmergedFiles(git, projectRoot);
    if (files.length === 0) {
      throw error;
    }
    return { status: MergeStatus.conflict, files };
  }
  return mergedOutcome(git, projectRoot);
}

async function finishMerge(
  git: Git,
  worktree: FlowWorktree,
): Promise<MergeOutcome> {
  const { projectRoot } = worktree;
  await requireMergeInProgress(git, projectRoot);
  const entries = [...(await unmergedStages(git, projectRoot))];
  const unresolved = await Promise.all(
    entries.map(([file, entry]) =>
      isUnresolved(path.join(projectRoot, file), entry),
    ),
  );
  const remaining = entries
    .map(([file]) => file)
    .filter((_file, index) => unresolved[index]);
  if (remaining.length > 0) {
    return { status: MergeStatus.conflict, files: remaining };
  }
  await git(projectRoot, ["add", "-A"]);
  await git(projectRoot, ["commit", "--no-edit"]);
  return mergedOutcome(git, projectRoot);
}

async function abortMerge(git: Git, worktree: FlowWorktree): Promise<void> {
  await requireMergeInProgress(git, worktree.projectRoot);
  await git(worktree.projectRoot, ["merge", "--abort"]);
}

async function remove(git: Git, worktree: FlowWorktree): Promise<void> {
  const target = await currentBranchRef(git, worktree.projectRoot);
  const merged = await gitSucceeds(git, worktree.projectRoot, [
    "merge-base",
    "--is-ancestor",
    worktree.branch,
    target,
  ]);
  if (!merged) {
    throw new IpcError(
      IpcErrorCode.CONFLICT,
      `Branch ${worktree.branch} has unmerged commits`,
    );
  }
  await git(worktree.projectRoot, ["worktree", "remove", worktree.path]);
  await git(worktree.projectRoot, ["branch", "-d", worktree.branch]);
}

export function createFlowWorktrees(deps: {
  readonly exec: ExecText;
  readonly beforePrune?: BeforePrune;
}): FlowWorktrees {
  const git: Git = (dir, args) => deps.exec(GIT_BINARY, ["-C", dir, ...args]);
  return {
    resolveProjectRoot: (cwd) => resolveProjectRoot(git, cwd),
    create: (projectCwd, runId, guard) =>
      createFrom(
        git,
        projectCwd,
        {
          id: runId,
          branch: `${FLOW_BRANCH_PREFIX}${runId}`,
          baseRef: null,
          requireClean: true,
        },
        { guard, beforePrune: deps.beforePrune },
      ),
    createFrom: (projectCwd, options, guard) =>
      createFrom(git, projectCwd, options, {
        guard,
        beforePrune: deps.beforePrune,
      }),
    listBranches: (projectRoot) => listBranches(git, projectRoot),
    currentBranch: (projectRoot) => currentBranch(git, projectRoot),
    commitAll: (worktree, message) => commitAll(git, worktree, message),
    diff: (worktree) => diff(git, worktree),
    workingDiff: (cwd) => workingDiff(git, cwd),
    isDirty: (cwd) => isDirty(git, cwd),
    merge: (worktree) => merge(git, worktree),
    finishMerge: (worktree) => finishMerge(git, worktree),
    abortMerge: (worktree) => abortMerge(git, worktree),
    remove: (worktree) => remove(git, worktree),
    discard: (worktree) => discardWorktree(git, worktree, deps.beforePrune),
  };
}
