import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { MergeOutcome } from "../domain/types";
import { IpcError, IpcErrorCode } from "../shared/protocol";
import {
  SessionWorktreeViewSchema,
  type PublishResultView,
  type RepoInfoView,
  type SessionWorktreeView,
  type WorktreeStatusView,
} from "../shared/views";

import {
  FLOW_RUN_SHORT_ID_LENGTH,
  GIT_BINARY,
  GIT_REMOTE_ORIGIN,
  LINE_BREAK,
  NUL_CHAR,
  PORCELAIN_HEAD_PREFIX,
  PORCELAIN_WORKTREE_PREFIX,
  SESSION_BRANCH_PREFIX,
  SESSION_REFS_PREFIX,
  STORAGE_VERSION,
  WORKTREE_REMOVE_ATTEMPTS,
  WORKTREE_REMOVE_RETRY_MS,
} from "./constants";
import type { ExecText } from "./exec";
import { buildGhCommand } from "./ghCommand";
import type {
  FlowWorktree,
  FlowWorktrees,
  WorktreeGuard,
} from "./flowWorktrees";
import { KeyedMutex } from "./keyedMutex";
import { readValidated, writeAtomic } from "./storage";

export interface SessionWorktreesDeps {
  readonly flowWorktrees: FlowWorktrees;
  readonly exec: ExecText;
  readonly file: string;
  readonly newId: () => string;
  readonly now: () => number;
  readonly resolveGh: () => string | null;
  readonly platform: NodeJS.Platform;
  readonly comSpec?: string | undefined;
  readonly liveSessionCwds: () => readonly {
    readonly id: string;
    readonly cwd: string;
  }[];
  readonly guard: WorktreeGuard;
  readonly beforeRemove: (path: string, projectRoot: string) => Promise<void>;
  readonly delay: (ms: number) => Promise<void>;
}

export interface SessionWorktrees {
  create(projectCwd: string, baseBranch: string): Promise<SessionWorktreeView>;
  discard(record: SessionWorktreeView): Promise<void>;
  protectHeads(): Promise<void>;
  info(cwd: string): Promise<SessionWorktreeView | null>;
  status(worktreePath: string): Promise<WorktreeStatusView>;
  remove(worktreePath: string, discard: boolean): Promise<void>;
  merge(worktreePath: string): Promise<MergeOutcome>;
  finishMerge(worktreePath: string): Promise<MergeOutcome>;
  abortMerge(worktreePath: string): Promise<void>;
  publish(worktreePath: string): Promise<PublishResultView>;
  repoInfo(cwd: string): Promise<RepoInfoView | null>;
}

type Git = (dir: string, args: readonly string[]) => Promise<string>;

const SessionWorktreesFileSchema = z.strictObject({
  version: z.literal(STORAGE_VERSION),
  worktrees: z.array(SessionWorktreeViewSchema),
});

const REGISTRY_MUTEX_KEY = "session-worktrees";
const REGISTRY_INDENT = 2;
const NOT_FOUND_MESSAGE = "The session worktree is not registered";
const LIVE_SESSION_MESSAGE = "A live session is using this worktree";
const NO_ORIGIN_MESSAGE = "The repository has no origin remote";
const EMPTY_PULL_REQUEST_MESSAGE = "gh did not report a pull request URL";
const STATUS_PREFIX_LENGTH = 3;
const STATUS_SEPARATOR_INDEX = 2;
const STATUS_SEPARATOR = " ";
const GIT_EXIT_FALSE = 1;
const WORKTREE_HEAD_REF = "HEAD";
const SAFETY_HEAD_LEAF = "head";
const SAFETY_BRANCH_LEAF = "branch";
const BRANCHES_REF_PATTERN = "--branches";
const BRANCH_EXCLUDE_PREFIX = "--exclude=";
const GITHUB_HOST = "github.com";
const GITLAB_HOST = "gitlab.com";
const BITBUCKET_HOST = "bitbucket.org";
const GIT_SUFFIX = ".git";
const SCP_REMOTE_PATTERN = /^[^@/\s]+@([^:/\s]+):(.+)$/;
const HTTPS_PROTOCOL = "https:";
const SSH_PROTOCOL = "ssh:";
const PARENT_SEGMENT = "..";
const GITHUB_COMPARE_URL = "https://github.com";
const GITLAB_COMPARE_URL = "https://gitlab.com";
const BITBUCKET_COMPARE_URL = "https://bitbucket.org";

function exitCode(error: unknown): number | undefined {
  if (error instanceof Error && "code" in error) {
    return typeof error.code === "number" ? error.code : undefined;
  }
  return undefined;
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function createGit(exec: ExecText): Git {
  return (dir, args) => exec(GIT_BINARY, ["-C", dir, ...args]);
}

export function isInsidePath(parent: string, candidate: string): boolean {
  const relation = path.relative(parent, candidate);
  return (
    relation === "" ||
    (relation !== PARENT_SEGMENT &&
      !relation.startsWith(`${PARENT_SEGMENT}${path.sep}`) &&
      !path.isAbsolute(relation))
  );
}

async function realOrNull(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch (error) {
    console.warn(`cannot resolve a worktree path: ${target}`, error);
    return null;
  }
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch (error) {
    if (isMissingPath(error)) {
      return false;
    }
    throw error;
  }
}

function leftoverMessage(dirty: number, unmerged: number): string {
  const parts: string[] = [];
  if (dirty > 0) {
    parts.push(`${String(dirty)} uncommitted file${dirty === 1 ? "" : "s"}`);
  }
  if (unmerged > 0) {
    parts.push(
      `${String(unmerged)} unmerged commit${unmerged === 1 ? "" : "s"}`,
    );
  }
  return `The worktree has ${parts.join(" and ")}`;
}

function lastNonEmptyLine(output: string): string {
  return (
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .at(-1) ?? ""
  );
}

function stderrOf(error: unknown): string | null {
  if (error instanceof Error && "stderr" in error) {
    const stderr: unknown = error.stderr;
    if (typeof stderr === "string" && stderr.trim() !== "") {
      return stderr.trim();
    }
  }
  return null;
}

function ghFailureMessage(error: unknown): string {
  const stderr = stderrOf(error);
  if (stderr !== null) {
    return stderr;
  }
  return error instanceof Error ? error.message : String(error);
}

function encodeBranch(name: string): string {
  return name
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

interface RemoteLocation {
  readonly host: string;
  readonly segments: readonly string[];
}

interface RawRemote {
  readonly host: string;
  readonly path: string;
}

function urlRemote(remoteUrl: string): RawRemote | null {
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch (error) {
    console.warn(`cannot parse a remote URL: ${remoteUrl}`, error);
    return null;
  }
  if (parsed.protocol !== HTTPS_PROTOCOL && parsed.protocol !== SSH_PROTOCOL) {
    return null;
  }
  return {
    host: parsed.hostname,
    path: decodeURIComponent(parsed.pathname),
  };
}

function parseRemoteLocation(remoteUrl: string): RemoteLocation | null {
  const trimmed = remoteUrl.trim();
  const scp = SCP_REMOTE_PATTERN.exec(trimmed);
  const raw =
    scp === null
      ? urlRemote(trimmed)
      : { host: scp[1] ?? "", path: scp[2] ?? "" };
  if (raw === null) {
    return null;
  }
  const segments = raw.path
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "");
  const last = segments.at(-1) ?? "";
  const repo = last.endsWith(GIT_SUFFIX)
    ? last.slice(0, -GIT_SUFFIX.length)
    : last;
  const owner = segments.slice(0, -1);
  if (owner.length === 0 || repo === "") {
    return null;
  }
  return { host: raw.host.toLowerCase(), segments: [...owner, repo] };
}

export function compareUrlOf(
  remoteUrl: string,
  baseBranch: string,
  branch: string,
): string | null {
  const location = parseRemoteLocation(remoteUrl);
  if (location === null) {
    return null;
  }
  const repo = location.segments.at(-1) ?? "";
  const owner = location.segments.slice(0, -1).join("/");
  const base = encodeBranch(baseBranch);
  const head = encodeBranch(branch);
  switch (location.host) {
    case GITHUB_HOST:
      return `${GITHUB_COMPARE_URL}/${owner}/${repo}/compare/${base}...${head}?expand=1`;
    case GITLAB_HOST:
      return `${GITLAB_COMPARE_URL}/${owner}/${repo}/-/merge_requests/new?merge_request[source_branch]=${head}&merge_request[target_branch]=${base}`;
    case BITBUCKET_HOST:
      return `${BITBUCKET_COMPARE_URL}/${owner}/${repo}/pull-requests/new?source=${head}&dest=${base}`;
    default:
      return null;
  }
}

function toFlowWorktree(record: SessionWorktreeView): FlowWorktree {
  return {
    runId: path.basename(record.path),
    projectRoot: record.projectRoot,
    path: record.path,
    branch: record.branch,
    base: record.baseCommit,
  };
}

async function attempt(
  subject: string,
  step: () => Promise<unknown>,
): Promise<void> {
  try {
    await step();
  } catch (error) {
    console.warn(`session worktree cleanup failed: ${subject}`, error);
  }
}

interface Runtime {
  readonly deps: SessionWorktreesDeps;
  readonly git: Git;
  readonly mutex: KeyedMutex;
}

async function readRegistry(
  deps: SessionWorktreesDeps,
): Promise<readonly SessionWorktreeView[]> {
  const file = await readValidated(deps.file, SessionWorktreesFileSchema);
  return file?.worktrees ?? [];
}

async function writeRegistry(
  deps: SessionWorktreesDeps,
  worktrees: readonly SessionWorktreeView[],
): Promise<void> {
  await writeAtomic(
    deps.file,
    JSON.stringify(
      { version: STORAGE_VERSION, worktrees },
      null,
      REGISTRY_INDENT,
    ),
  );
}

async function canonical(target: string): Promise<string> {
  return (await realOrNull(target)) ?? path.resolve(target);
}

async function recordOf(
  deps: SessionWorktreesDeps,
  worktreePath: string,
): Promise<SessionWorktreeView> {
  const target = await canonical(worktreePath);
  for (const record of await readRegistry(deps)) {
    if ((await canonical(record.path)) === target) {
      return record;
    }
  }
  throw new IpcError(IpcErrorCode.NOT_FOUND, NOT_FOUND_MESSAGE);
}

async function mutateRegistry(
  runtime: Runtime,
  change: (
    current: readonly SessionWorktreeView[],
  ) => readonly SessionWorktreeView[],
): Promise<void> {
  await runtime.mutex.run(REGISTRY_MUTEX_KEY, async () => {
    const current = await readRegistry(runtime.deps);
    await writeRegistry(runtime.deps, change(current));
  });
}

async function drop(
  runtime: Runtime,
  record: SessionWorktreeView,
): Promise<void> {
  await mutateRegistry(runtime, (current) =>
    current.filter((entry) => entry.path !== record.path),
  );
}

function liveInside(
  deps: SessionWorktreesDeps,
  worktreePath: string,
): string[] {
  return deps
    .liveSessionCwds()
    .filter((live) => isInsidePath(worktreePath, live.cwd))
    .map((live) => live.id);
}

async function branchTip(
  git: Git,
  projectRoot: string,
  branch: string,
): Promise<string | null> {
  try {
    const output = (
      await git(projectRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ])
    ).trim();
    return output === "" ? null : output;
  } catch (error) {
    if (exitCode(error) === GIT_EXIT_FALSE) {
      return null;
    }
    throw error;
  }
}

async function branchExists(
  git: Git,
  projectRoot: string,
  branch: string,
): Promise<boolean> {
  return (await branchTip(git, projectRoot, branch)) !== null;
}

async function dirtyFilesOf(
  git: Git,
  record: SessionWorktreeView,
): Promise<string[]> {
  if (!(await directoryExists(record.path))) {
    return [];
  }
  const output = await git(record.path, ["status", "--porcelain", "-z"]);
  return output
    .split(NUL_CHAR)
    .filter((entry) => entry !== "")
    .map((entry) =>
      entry.length > STATUS_PREFIX_LENGTH &&
      entry[STATUS_SEPARATOR_INDEX] === STATUS_SEPARATOR
        ? entry.slice(STATUS_PREFIX_LENGTH)
        : entry,
    );
}

interface ListedWorktree {
  readonly head: string | null;
}

async function listedWorktreeOf(
  git: Git,
  record: SessionWorktreeView,
): Promise<ListedWorktree | null> {
  const listing = await git(record.projectRoot, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  let found: { head: string | null } | null = null;
  let current: { head: string | null } | null = null;
  for (const line of listing.split(LINE_BREAK)) {
    if (line.startsWith(PORCELAIN_WORKTREE_PREFIX)) {
      const listedPath = line.slice(PORCELAIN_WORKTREE_PREFIX.length);
      current =
        path.relative(listedPath, record.path) === "" ? { head: null } : null;
      found = current ?? found;
    } else if (line.startsWith(PORCELAIN_HEAD_PREFIX) && current !== null) {
      current.head = line.slice(PORCELAIN_HEAD_PREFIX.length).trim();
    }
  }
  return found;
}

async function unmergedCommitsOf(
  git: Git,
  record: SessionWorktreeView,
): Promise<string[]> {
  const worktreeExists = await directoryExists(record.path);
  const branchRef = `refs/heads/${record.branch}`;
  const hasBranch = await branchExists(git, record.projectRoot, record.branch);
  const registeredHead = worktreeExists
    ? null
    : ((await listedWorktreeOf(git, record))?.head ?? null);
  const positives = [
    ...(worktreeExists ? [WORKTREE_HEAD_REF] : []),
    ...(registeredHead === null ? [] : [registeredHead]),
    ...(hasBranch ? [branchRef] : []),
  ];
  if (positives.length === 0) {
    return [];
  }
  const output = await git(worktreeExists ? record.path : record.projectRoot, [
    "log",
    "--format=%h %s",
    ...positives,
    "--not",
    `${BRANCH_EXCLUDE_PREFIX}${record.branch}`,
    BRANCHES_REF_PATTERN,
  ]);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

async function headOfRecord(
  git: Git,
  record: SessionWorktreeView,
): Promise<string | null> {
  if (await directoryExists(record.path)) {
    return (await git(record.path, ["rev-parse", WORKTREE_HEAD_REF])).trim();
  }
  return (await listedWorktreeOf(git, record))?.head ?? null;
}

async function writeSafetyRef(
  git: Git,
  record: SessionWorktreeView,
  leaf: string,
  target: string | null,
): Promise<void> {
  if (target === null || target === "") {
    return;
  }
  await git(record.projectRoot, [
    "update-ref",
    `${record.safetyRef}/${leaf}`,
    target,
  ]);
}

async function protectRecord(
  git: Git,
  record: SessionWorktreeView,
): Promise<void> {
  await writeSafetyRef(
    git,
    record,
    SAFETY_HEAD_LEAF,
    await headOfRecord(git, record),
  );
  await writeSafetyRef(
    git,
    record,
    SAFETY_BRANCH_LEAF,
    await branchTip(git, record.projectRoot, record.branch),
  );
}

async function protectRecords(
  runtime: Runtime,
  strictPath: string | null,
): Promise<void> {
  const registry = await readRegistry(runtime.deps);
  for (const record of registry) {
    try {
      await protectRecord(runtime.git, record);
    } catch (error) {
      if (record.path === strictPath) {
        throw error;
      }
      console.error(`cannot protect session worktree: ${record.path}`, error);
    }
  }
}

async function protectHeads(runtime: Runtime): Promise<void> {
  try {
    await protectRecords(runtime, null);
  } catch (error) {
    console.error("cannot protect session worktrees", error);
  }
}

async function removeDirectory(
  runtime: Runtime,
  record: SessionWorktreeView,
  discard: boolean,
): Promise<void> {
  const args = [
    "worktree",
    "remove",
    ...(discard ? ["--force"] : []),
    record.path,
  ];
  for (let index = 0; index < WORKTREE_REMOVE_ATTEMPTS; index += 1) {
    try {
      await runtime.git(record.projectRoot, args);
      return;
    } catch (error) {
      if (index === WORKTREE_REMOVE_ATTEMPTS - 1) {
        throw error;
      }
      await runtime.deps.delay(WORKTREE_REMOVE_RETRY_MS);
    }
  }
}

async function deleteBranch(
  runtime: Runtime,
  record: SessionWorktreeView,
): Promise<void> {
  if (!(await branchExists(runtime.git, record.projectRoot, record.branch))) {
    return;
  }
  await runtime.git(record.projectRoot, ["branch", "-D", record.branch]);
}

async function removeFootprint(
  runtime: Runtime,
  record: SessionWorktreeView,
  discard: boolean,
): Promise<void> {
  if (await directoryExists(record.path)) {
    await removeDirectory(runtime, record, discard);
  } else if ((await listedWorktreeOf(runtime.git, record)) !== null) {
    await runtime.git(record.projectRoot, ["worktree", "remove", record.path]);
  }
  await deleteBranch(runtime, record);
}

async function forgetWorktree(
  runtime: Runtime,
  record: SessionWorktreeView,
  discard: boolean,
): Promise<void> {
  await removeFootprint(runtime, record, discard);
  await drop(runtime, record);
}

async function removeWorktree(
  runtime: Runtime,
  worktreePath: string,
  discard: boolean,
): Promise<void> {
  const { deps, git } = runtime;
  const record = await recordOf(deps, worktreePath);
  if (liveInside(deps, record.path).length > 0) {
    throw new IpcError(IpcErrorCode.CONFLICT, LIVE_SESSION_MESSAGE);
  }
  const [dirty, unmerged] = await Promise.all([
    dirtyFilesOf(git, record),
    unmergedCommitsOf(git, record),
  ]);
  if (!discard && (dirty.length > 0 || unmerged.length > 0)) {
    throw new IpcError(
      IpcErrorCode.CONFLICT,
      leftoverMessage(dirty.length, unmerged.length),
    );
  }
  await protectRecords(runtime, discard ? record.path : null);
  await deps.beforeRemove(record.path, record.projectRoot);
  await forgetWorktree(runtime, record, discard);
}

async function originUrl(
  git: Git,
  record: SessionWorktreeView,
): Promise<string> {
  try {
    return (
      await git(record.path, ["remote", "get-url", GIT_REMOTE_ORIGIN])
    ).trim();
  } catch (error) {
    console.warn(`cannot read the origin remote: ${record.path}`, error);
    throw new IpcError(IpcErrorCode.CONFLICT, NO_ORIGIN_MESSAGE);
  }
}

async function createPullRequest(
  deps: SessionWorktreesDeps,
  gh: string,
  record: SessionWorktreeView,
): Promise<string> {
  const command = buildGhCommand({
    executable: gh,
    args: [
      "pr",
      "create",
      "--base",
      record.baseBranch,
      "--head",
      record.branch,
      "--fill",
    ],
    platform: deps.platform,
    comSpec: deps.comSpec,
  });
  let output: string;
  try {
    output = await deps.exec(command.command, command.args, {
      cwd: record.path,
      ...(command.windowsVerbatimArguments === undefined
        ? {}
        : { windowsVerbatimArguments: command.windowsVerbatimArguments }),
    });
  } catch (error) {
    throw new IpcError(IpcErrorCode.CONFLICT, ghFailureMessage(error));
  }
  const url = lastNonEmptyLine(output);
  if (url === "") {
    throw new IpcError(IpcErrorCode.CONFLICT, EMPTY_PULL_REQUEST_MESSAGE);
  }
  return url;
}

async function publishWorktree(
  runtime: Runtime,
  worktreePath: string,
): Promise<PublishResultView> {
  const { deps, git } = runtime;
  const record = await recordOf(deps, worktreePath);
  const remoteUrl = await originUrl(git, record);
  await git(record.path, ["push", "-u", GIT_REMOTE_ORIGIN, record.branch]);
  const gh = deps.resolveGh();
  if (gh !== null) {
    return {
      kind: "pullRequest",
      url: await createPullRequest(deps, gh, record),
    };
  }
  const url = compareUrlOf(remoteUrl, record.baseBranch, record.branch);
  return url === null ? { kind: "pushed" } : { kind: "compare", url };
}

async function createWorktree(
  runtime: Runtime,
  projectCwd: string,
  baseBranch: string,
): Promise<SessionWorktreeView> {
  const { deps } = runtime;
  const id = deps.newId();
  const shortId = id.slice(0, FLOW_RUN_SHORT_ID_LENGTH);
  const branch = `${SESSION_BRANCH_PREFIX}${shortId}`;
  const worktree = await deps.flowWorktrees.createFrom(
    projectCwd,
    { id, branch, baseRef: baseBranch, requireClean: false },
    deps.guard,
  );
  const record: SessionWorktreeView = {
    path: worktree.path,
    branch: worktree.branch,
    baseBranch,
    baseCommit: worktree.base,
    projectRoot: worktree.projectRoot,
    createdAt: deps.now(),
    safetyRef: `${SESSION_REFS_PREFIX}${shortId}`,
  };
  try {
    await mutateRegistry(runtime, (current) => [...current, record]);
  } catch (error) {
    await attempt(record.path, () => removeFootprint(runtime, record, true));
    throw error;
  }
  return record;
}

async function discardWorktree(
  runtime: Runtime,
  record: SessionWorktreeView,
): Promise<void> {
  await protectHeads(runtime);
  await forgetWorktree(runtime, record, true);
}

async function infoWorktree(
  deps: SessionWorktreesDeps,
  cwd: string,
): Promise<SessionWorktreeView | null> {
  const target = await canonical(cwd);
  for (const record of await readRegistry(deps)) {
    if (isInsidePath(await canonical(record.path), target)) {
      return record;
    }
  }
  return null;
}

async function statusWorktree(
  deps: SessionWorktreesDeps,
  git: Git,
  worktreePath: string,
): Promise<WorktreeStatusView> {
  const record = await recordOf(deps, worktreePath);
  const [dirtyFiles, unmergedCommits] = await Promise.all([
    dirtyFilesOf(git, record),
    unmergedCommitsOf(git, record),
  ]);
  return {
    worktree: record,
    dirtyFiles,
    unmergedCommits,
    liveSessionIds: liveInside(deps, record.path),
    ghAvailable: deps.resolveGh() !== null,
  };
}

async function mergeWorktree(
  deps: SessionWorktreesDeps,
  worktreePath: string,
): Promise<MergeOutcome> {
  const record = await recordOf(deps, worktreePath);
  return deps.flowWorktrees.merge(toFlowWorktree(record));
}

async function finishWorktreeMerge(
  deps: SessionWorktreesDeps,
  worktreePath: string,
): Promise<MergeOutcome> {
  const record = await recordOf(deps, worktreePath);
  return deps.flowWorktrees.finishMerge(toFlowWorktree(record));
}

async function abortWorktreeMerge(
  deps: SessionWorktreesDeps,
  worktreePath: string,
): Promise<void> {
  const record = await recordOf(deps, worktreePath);
  await deps.flowWorktrees.abortMerge(toFlowWorktree(record));
}

async function repoInfo(
  deps: SessionWorktreesDeps,
  cwd: string,
): Promise<RepoInfoView | null> {
  let root: string;
  try {
    root = await deps.flowWorktrees.resolveProjectRoot(cwd);
  } catch (error) {
    if (error instanceof IpcError && error.code === IpcErrorCode.VALIDATION) {
      return null;
    }
    throw error;
  }
  const [currentBranch, branches, dirty] = await Promise.all([
    deps.flowWorktrees.currentBranch(root),
    deps.flowWorktrees.listBranches(root),
    deps.flowWorktrees.isDirty(root),
  ]);
  return { root, currentBranch, branches, dirty };
}

export function createSessionWorktrees(
  deps: SessionWorktreesDeps,
): SessionWorktrees {
  const runtime: Runtime = {
    deps,
    git: createGit(deps.exec),
    mutex: new KeyedMutex(),
  };
  return {
    create: (projectCwd, baseBranch) =>
      createWorktree(runtime, projectCwd, baseBranch),
    discard: (record) => discardWorktree(runtime, record),
    protectHeads: () => protectHeads(runtime),
    info: (cwd) => infoWorktree(deps, cwd),
    status: (worktreePath) => statusWorktree(deps, runtime.git, worktreePath),
    remove: (worktreePath, discard) =>
      removeWorktree(runtime, worktreePath, discard),
    merge: (worktreePath) => mergeWorktree(deps, worktreePath),
    finishMerge: (worktreePath) => finishWorktreeMerge(deps, worktreePath),
    abortMerge: (worktreePath) => abortWorktreeMerge(deps, worktreePath),
    publish: (worktreePath) => publishWorktree(runtime, worktreePath),
    repoInfo: (cwd) => repoInfo(deps, cwd),
  };
}
