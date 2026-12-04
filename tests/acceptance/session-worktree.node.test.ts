import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { PlanEntry } from "@agentclientprotocol/sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MergeStatus } from "../../src/domain/types";
import { SESSION_WORKTREES_FILE } from "../../src/backend/constants";
import { execText, type ExecText } from "../../src/backend/exec";
import {
  createFlowWorktrees,
  type FlowWorktrees,
} from "../../src/backend/flowWorktrees";
import {
  createSessionWorktrees,
  type SessionWorktrees,
} from "../../src/backend/sessionWorktrees";
import {
  IpcError,
  IpcErrorCode,
  type ParamsMap,
} from "../../src/shared/protocol";
import type { SessionView } from "../../src/shared/views";
import {
  ACCOUNT_A,
  agentOf,
  closeRigs,
  openRig,
  RIG_NOW_MS,
  turnEnded,
  type BackendRig,
} from "../fakes/backendRig";
import { createFakeGh, type FakeGh } from "../fakes/fakeGh";
import type { ScriptStep } from "../fakes/fakeAcpAgent";
import { settled } from "../fakes/settle";

vi.setConfig({ testTimeout: 30_000 });

const END_TURN: ScriptStep = { type: "end", stopReason: "end_turn" };
const WORKTREE_BASE = "main";
const WORKTREE_INFIX = "-cw-";
const SESSION_PREFIX = "codeweave/session-";
const SAFETY_REFS_PREFIX = "refs/codeweave/sessions/";
const ORCHESTRATE_WORKTREE_MESSAGE =
  "A worktree is not available with Orchestrate";
const WORKTREE_FOLDER_MESSAGE = "A worktree needs a project folder";
const UNKNOWN_BASE_PREFIX = "Unknown base branch: ";
const PLAN: readonly PlanEntry[] = [
  { content: "Read the code", status: "completed", priority: "high" },
  { content: "Write the change", status: "in_progress", priority: "medium" },
];
const LITERAL_LINE_ENDINGS = ["core.autocrlf", "false"] as const;
const ISOLATED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

const isolatedExec: ExecText = (file, args, options) =>
  execText(file, args, {
    ...options,
    env: { ...ISOLATED_GIT_ENV, ...options?.env },
  });

function git(cwd: string, args: readonly string[]): Promise<string> {
  return isolatedExec("git", ["-C", cwd, ...args]);
}

async function createRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "--quiet", "--initial-branch=main"]);
  await git(dir, ["config", "user.name", "Test"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  await git(dir, ["config", ...LITERAL_LINE_ENDINGS]);
  await writeFile(join(dir, "a.txt"), "one\n");
  await writeFile(join(dir, "b.txt"), "bee\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", "Initial commit"]);
}

async function commitFile(
  dir: string,
  name: string,
  content: string,
  message: string,
): Promise<void> {
  await writeFile(join(dir, name), content);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", message]);
}

async function headOf(dir: string): Promise<string> {
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

async function branchOf(dir: string): Promise<string> {
  return (await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
}

async function statusOf(dir: string): Promise<string> {
  return (await git(dir, ["status", "--porcelain"])).trim();
}

async function branchesMatching(
  dir: string,
  pattern: string,
): Promise<string[]> {
  const output = await git(dir, ["branch", "--list", pattern]);
  return output
    .split("\n")
    .map((line) => line.replace(/^[*+]\s+/, "").trim())
    .filter((line) => line !== "");
}

async function readWorktreeEntries(): Promise<string[]> {
  try {
    return await readdir(join(root, ".worktrees"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function shortIdOf(view: SessionView): string {
  return basename(view.cwd).slice(`${basename(repo)}${WORKTREE_INFIX}`.length);
}

function branchNameOf(view: SessionView): string {
  return `${SESSION_PREFIX}${shortIdOf(view)}`;
}

interface WorktreeRigOptions {
  readonly resolveGh?: () => string | null;
  readonly platform?: NodeJS.Platform;
}

let root: string;
let repo: string;
const fakes: FakeGh[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "cw-session-wt-")));
  repo = join(root, "project");
  await createRepo(repo);
});

afterEach(async () => {
  await closeRigs();
  await Promise.all(fakes.splice(0).map((fake) => fake.dispose()));
  await rm(root, { recursive: true, force: true });
});

async function openWorktreeRig(
  options: WorktreeRigOptions = {},
): Promise<BackendRig> {
  return openRig({
    accounts: [ACCOUNT_A],
    resolveGh: options.resolveGh ?? (() => null),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  });
}

function worktreeParams(
  baseBranch = WORKTREE_BASE,
): ParamsMap["session/start"] {
  return { cwd: repo, worktree: { baseBranch } };
}

async function startInWorktree(rig: BackendRig): Promise<SessionView> {
  return rig.call("session/start", worktreeParams());
}

async function closeSession(rig: BackendRig, sessionId: string): Promise<void> {
  await rig.call("session/stop", { sessionId });
  await rig.call("session/close", { sessionId });
}

async function addOrigin(): Promise<string> {
  const bare = join(root, "origin.git");
  await git(root, ["init", "--bare", "--quiet", bare]);
  await git(repo, ["remote", "add", "origin", bare]);
  await git(repo, ["push", "--quiet", "-u", "origin", "main"]);
  return bare;
}

it("starts_session_in_new_worktree_from_base", async () => {
  const rig = await openWorktreeRig();
  await commitFile(repo, "base.txt", "base\n", "Base commit");
  const base = await headOf(repo);

  const view = await rig.call("session/start", worktreeParams());

  expect(dirname(view.cwd)).toBe(join(root, ".worktrees"));
  expect(basename(view.cwd)).toMatch(
    new RegExp(`^${basename(repo)}${WORKTREE_INFIX}[0-9a-f]{8}$`),
  );
  expect(await headOf(view.cwd)).toBe(base);
  expect(await branchOf(view.cwd)).toBe(branchNameOf(view));
  expect(await branchOf(repo)).toBe("main");
  expect(await statusOf(repo)).toBe("");
  expect(await readFile(join(repo, "base.txt"), "utf8")).toBe("base\n");
  expect(existsSync(join(view.cwd, "base.txt"))).toBe(true);
  const settings = await rig.call("settings/get", {});
  expect(settings.recentFolders[0]).toBe(repo);
});

it("worktree_info_found_by_cwd_and_subdir", async () => {
  const rig = await openWorktreeRig();
  const base = await headOf(repo);
  const view = await startInWorktree(rig);

  const record = await rig.call("worktree/info", { cwd: view.cwd });

  expect(record).toEqual({
    path: view.cwd,
    branch: branchNameOf(view),
    baseBranch: WORKTREE_BASE,
    baseCommit: base,
    projectRoot: repo,
    createdAt: RIG_NOW_MS,
    safetyRef: `${SAFETY_REFS_PREFIX}${shortIdOf(view)}`,
  });
  await mkdir(join(view.cwd, "src"));
  expect(
    await rig.call("worktree/info", { cwd: join(view.cwd, "src") }),
  ).toEqual(record);
  expect(await rig.call("worktree/info", { cwd: repo })).toBeNull();
});

it("status_lists_dirty_files_and_unmerged_commits", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  await writeFile(join(view.cwd, "a.txt"), "changed\n");
  await writeFile(join(view.cwd, "untracked.txt"), "new\n");

  const status = await rig.call("worktree/status", { path: view.cwd });

  expect([...status.dirtyFiles].sort()).toEqual(["a.txt", "untracked.txt"]);
  expect(status.unmergedCommits).toHaveLength(1);
  expect(status.unmergedCommits[0]).toMatch(/^[0-9a-f]+ Feature work$/);
  expect(status.liveSessionIds).toEqual([view.id]);
  expect(status.ghAvailable).toBe(false);
  expect(status.worktree.path).toBe(view.cwd);
  expect(status.worktree.branch).toBe(branchNameOf(view));
});

it("status_reports_a_gh_on_path", async () => {
  const rig = await openWorktreeRig({ resolveGh: () => "/fake/bin/gh" });
  const view = await startInWorktree(rig);

  const status = await rig.call("worktree/status", { path: view.cwd });

  expect(status.ghAvailable).toBe(true);
});

it("remove_refuses_while_live", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);

  await expect(
    rig.call("worktree/remove", { path: view.cwd, discard: true }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
  expect(existsSync(view.cwd)).toBe(true);
});

it("remove_refuses_dirty_without_discard", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await closeSession(rig, view.id);
  await writeFile(join(view.cwd, "a.txt"), "dirty\n");

  await expect(
    rig.call("worktree/remove", { path: view.cwd, discard: false }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
  expect(existsSync(view.cwd)).toBe(true);
  expect(await branchesMatching(repo, branchNameOf(view))).toEqual([
    branchNameOf(view),
  ]);
});

it("remove_discards_on_request", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await closeSession(rig, view.id);
  await writeFile(join(view.cwd, "a.txt"), "dirty\n");

  const result = await rig.call("worktree/remove", {
    path: view.cwd,
    discard: true,
  });

  expect(result).toEqual({ removed: true });
  expect(existsSync(view.cwd)).toBe(false);
  expect(await branchesMatching(repo, branchNameOf(view))).toEqual([]);
  expect(await rig.call("worktree/info", { cwd: view.cwd })).toBeNull();
});

it("remove_clean_merged", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await closeSession(rig, view.id);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  await rig.call("worktree/merge", { path: view.cwd });

  const result = await rig.call("worktree/remove", {
    path: view.cwd,
    discard: false,
  });

  expect(result).toEqual({ removed: true });
  expect(existsSync(view.cwd)).toBe(false);
  expect(await branchesMatching(repo, branchNameOf(view))).toEqual([]);
});

it("merge_into_project_branch", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");

  const outcome = await rig.call("worktree/merge", { path: view.cwd });

  expect(outcome).toEqual({
    status: MergeStatus.merged,
    commit: await headOf(repo),
  });
  expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
});

it("merge_conflict_lists_files_then_abort", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "a.txt", "from worktree\n", "Worktree edit");
  await commitFile(repo, "a.txt", "from main\n", "Main edit");
  const before = await headOf(repo);

  const outcome = await rig.call("worktree/merge", { path: view.cwd });

  expect(outcome).toEqual({ status: MergeStatus.conflict, files: ["a.txt"] });
  await rig.call("worktree/abortMerge", { path: view.cwd });
  expect(await headOf(repo)).toBe(before);
  expect(await statusOf(repo)).toBe("");
});

it("merge_refused_dirty_project", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  await writeFile(join(repo, "a.txt"), "dirty\n");
  const before = await headOf(repo);

  await expect(
    rig.call("worktree/merge", { path: view.cwd }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
  expect(await headOf(repo)).toBe(before);
  expect(await statusOf(repo)).toBe("M a.txt");
});

it("publish_runs_gh_pr_create", async () => {
  const fake = await createFakeGh({
    stdout: "https://github.com/acme/project/pull/7\n",
  });
  fakes.push(fake);
  const rig = await openWorktreeRig({
    resolveGh: () => fake.path,
    platform: process.platform,
  });
  const bare = await addOrigin();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");

  const result = await rig.call("worktree/publish", { path: view.cwd });

  expect(result).toEqual({
    kind: "pullRequest",
    url: "https://github.com/acme/project/pull/7",
  });
  const branch = branchNameOf(view);
  expect((await git(bare, ["rev-parse", `refs/heads/${branch}`])).trim()).toBe(
    await headOf(view.cwd),
  );
  expect(await fake.calls()).toEqual([
    {
      argv: [
        "pr",
        "create",
        "--base",
        WORKTREE_BASE,
        "--head",
        branch,
        "--fill",
      ],
      cwd: view.cwd,
    },
  ]);
});

it("publish_surfaces_gh_stderr", async () => {
  const fake = await createFakeGh({
    stderr: "gh: not logged in\n",
    exitCode: 1,
  });
  fakes.push(fake);
  const rig = await openWorktreeRig({
    resolveGh: () => fake.path,
    platform: process.platform,
  });
  await addOrigin();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");

  await expect(
    rig.call("worktree/publish", { path: view.cwd }),
  ).rejects.toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "gh: not logged in",
  });
});

it("publish_without_gh_returns_pushed_for_file_remote", async () => {
  const rig = await openWorktreeRig();
  await addOrigin();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");

  const result = await rig.call("worktree/publish", { path: view.cwd });

  expect(result).toEqual({ kind: "pushed" });
});

it("worktree_rejected_with_orchestrate", async () => {
  const rig = await openWorktreeRig();

  await expect(
    rig.call("session/start", {
      cwd: repo,
      orchestrate: true,
      worktree: { baseBranch: WORKTREE_BASE },
    }),
  ).rejects.toMatchObject({
    code: IpcErrorCode.VALIDATION,
    message: ORCHESTRATE_WORKTREE_MESSAGE,
  });
  expect(existsSync(join(root, ".worktrees"))).toBe(false);
  expect(await branchesMatching(repo, "codeweave/*")).toEqual([]);
});

it("worktree_requires_a_project_folder", async () => {
  const rig = await openWorktreeRig();

  await expect(
    rig.call("session/start", { worktree: { baseBranch: WORKTREE_BASE } }),
  ).rejects.toMatchObject({
    code: IpcErrorCode.VALIDATION,
    message: WORKTREE_FOLDER_MESSAGE,
  });
});

it("failed_start_discards_worktree", async () => {
  const rig = await openWorktreeRig();
  rig.container.config.initializeError = { code: -32603, message: "boom" };

  await expect(
    rig.call("session/start", worktreeParams()),
  ).rejects.toBeInstanceOf(IpcError);

  const entries = await readWorktreeEntries();
  expect(entries).toEqual([]);
  expect(await branchesMatching(repo, `${SESSION_PREFIX}*`)).toEqual([]);
});

it("start_from_dirty_project", async () => {
  const rig = await openWorktreeRig();
  await writeFile(join(repo, "a.txt"), "dirty\n");

  const view = await startInWorktree(rig);

  expect(await readFile(join(view.cwd, "a.txt"), "utf8")).toBe("one\n");
  expect(await statusOf(view.cwd)).toBe("");
  expect(await statusOf(repo)).toBe("M a.txt");
});

it("invalid_base_rejected", async () => {
  const rig = await openWorktreeRig();

  await expect(
    rig.call("session/start", worktreeParams("nope")),
  ).rejects.toMatchObject({
    code: IpcErrorCode.VALIDATION,
    message: `${UNKNOWN_BASE_PREFIX}nope`,
  });
  expect(existsSync(join(root, ".worktrees"))).toBe(false);
  expect(await branchesMatching(repo, "codeweave/*")).toEqual([]);
});

it("missing_worktree_resume", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  agentOf(rig).enqueue([{ type: "text", text: "hello" }, END_TURN]);
  await rig.call("session/prompt", { sessionId: view.id, text: "first" });
  await turnEnded(rig);
  await closeSession(rig, view.id);
  await rm(view.cwd, { recursive: true, force: true });

  await expect(
    rig.call("session/resume", { sessionId: view.id }),
  ).rejects.toMatchObject({
    code: IpcErrorCode.VALIDATION,
    message: `The session folder no longer exists: ${view.cwd}`,
  });

  expect(
    await rig.call("worktree/remove", { path: view.cwd, discard: false }),
  ).toEqual({ removed: true });
  expect(await rig.call("worktree/info", { cwd: view.cwd })).toBeNull();
  expect(await branchesMatching(repo, branchNameOf(view))).toEqual([]);
});

it("repo_info_lists_branches", async () => {
  const rig = await openWorktreeRig();
  await git(repo, ["branch", "topic"]);
  await startInWorktree(rig);

  const info = await rig.call("git/repoInfo", { cwd: repo });

  expect(info?.root).toBe(repo);
  expect(info?.currentBranch).toBe("main");
  expect(info?.branches).toContain("main");
  expect(info?.branches).toContain("topic");
  expect(info?.branches).toEqual([...(info?.branches ?? [])].sort());
  expect(info?.dirty).toBe(false);
  await writeFile(join(repo, "untracked.txt"), "new\n");
  const dirty = await rig.call("git/repoInfo", { cwd: repo });
  expect(dirty?.dirty).toBe(true);
  const plain = join(root, "plain");
  await mkdir(plain);
  expect(await rig.call("git/repoInfo", { cwd: plain })).toBeNull();
});

interface EditStepInput {
  readonly rig: BackendRig;
  readonly sessionId: string;
  readonly target: string;
  readonly toolCallId: string;
  readonly before: string;
  readonly after: string;
  readonly text: string;
  readonly plan?: readonly PlanEntry[];
}

async function editInSession(input: EditStepInput): Promise<void> {
  await writeFile(input.target, input.after);
  const planSteps: ScriptStep[] =
    input.plan === undefined ? [] : [{ type: "plan", entries: input.plan }];
  agentOf(input.rig).enqueue([
    ...planSteps,
    {
      type: "tool_call",
      toolCallId: input.toolCallId,
      title: "Edit",
      kind: "edit",
    },
    {
      type: "tool_call_update",
      toolCallId: input.toolCallId,
      status: "completed",
      content: [
        {
          type: "diff",
          path: input.target,
          oldText: input.before,
          newText: input.after,
        },
      ],
    },
    END_TURN,
  ]);
  await input.rig.call("session/prompt", {
    sessionId: input.sessionId,
    text: input.text,
  });
  await turnEnded(input.rig);
}

it("rewind_and_task_list_inside_worktree_session", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  const target = join(view.cwd, "a.txt");
  await writeFile(target, "v0\n");
  await editInSession({
    rig,
    sessionId: view.id,
    target,
    toolCallId: "edit-1",
    before: "v0\n",
    after: "v1\n",
    text: "first",
    plan: PLAN,
  });
  await editInSession({
    rig,
    sessionId: view.id,
    target,
    toolCallId: "edit-2",
    before: "v1\n",
    after: "v2\n",
    text: "second",
  });
  const cut = (await rig.session()).prompts[1];
  if (cut === undefined) {
    throw new Error("the second prompt was not recorded");
  }
  await settled(async () => {
    const plan = await rig.call("session/rewindPreview", {
      sessionId: view.id,
      promptSeq: cut.seq,
    });
    expect(plan.files.length).toBeGreaterThan(0);
  });

  const result = await rig.call("session/rewind", {
    sessionId: view.id,
    promptSeq: cut.seq,
    mode: "conversation_and_files",
    overwrite: [],
  });

  expect(result.report).not.toBeNull();
  expect(await readFile(target, "utf8")).toBe("v1\n");
  expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("one\n");
  expect(await statusOf(repo)).toBe("");
  expect(result.session?.taskLists).toEqual([
    {
      seq: 1,
      entries: [
        { content: "Read the code", status: "completed" },
        { content: "Write the change", status: "in_progress" },
      ],
    },
  ]);
});

it("detached_head_commits_lost_on_remove_ipc", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await closeSession(rig, view.id);
  await git(view.cwd, ["switch", "--detach"]);
  await commitFile(view.cwd, "detached.txt", "detached\n", "Detached work");

  const status = await rig.call("worktree/status", { path: view.cwd });

  expect(status.unmergedCommits).toHaveLength(1);
  expect(status.unmergedCommits[0]).toMatch(/^[0-9a-f]+ Detached work$/);
  await expect(
    rig.call("worktree/remove", { path: view.cwd, discard: false }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
  expect(existsSync(view.cwd)).toBe(true);
});

it("merged_into_project_branch_still_unmerged_ipc", async () => {
  const rig = await openWorktreeRig();
  await git(repo, ["switch", "-c", "develop"]);
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  await closeSession(rig, view.id);

  const outcome = await rig.call("worktree/merge", { path: view.cwd });

  expect(outcome.status).toBe(MergeStatus.merged);
  expect(await readFile(join(repo, "feature.txt"), "utf8")).toBe("feature\n");
  const status = await rig.call("worktree/status", { path: view.cwd });
  expect(status.unmergedCommits).toEqual([]);
  await rig.call("worktree/remove", { path: view.cwd, discard: false });
  expect(existsSync(view.cwd)).toBe(false);
  expect(await branchesMatching(repo, `${SESSION_PREFIX}*`)).toEqual([]);
});

it("branch_merged_into_base_deleted_on_remove_ipc", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  await closeSession(rig, view.id);
  await git(repo, ["branch", "develop"]);
  await git(repo, ["switch", "develop"]);
  const merger = join(root, "main-wt");
  await git(repo, ["worktree", "add", merger, "main"]);
  await git(merger, [
    "merge",
    "--no-ff",
    "-m",
    "Merge session",
    branchNameOf(view),
  ]);
  await git(repo, ["worktree", "remove", merger]);

  const status = await rig.call("worktree/status", { path: view.cwd });

  expect(status.unmergedCommits).toEqual([]);
  await rig.call("worktree/remove", { path: view.cwd, discard: false });
  expect(existsSync(view.cwd)).toBe(false);
  expect(await branchesMatching(repo, `${SESSION_PREFIX}*`)).toEqual([]);
});

it("missing_worktree_dir_remove_deletes_unmerged_branch_ipc", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  const commit = await headOf(view.cwd);
  await closeSession(rig, view.id);
  await rm(view.cwd, { recursive: true, force: true });
  const branch = branchNameOf(view);

  await expect(
    rig.call("worktree/remove", { path: view.cwd, discard: false }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
  expect((await git(repo, ["rev-parse", branch])).trim()).toBe(commit);
  expect(await branchesMatching(repo, `${SESSION_PREFIX}*`)).toEqual([branch]);

  await rig.call("worktree/remove", { path: view.cwd, discard: true });
  expect(await branchesMatching(repo, `${SESSION_PREFIX}*`)).toEqual([]);
});

it("missing_worktree_dir_status_reports_unmerged_ipc", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  await closeSession(rig, view.id);
  await rm(view.cwd, { recursive: true, force: true });

  const status = await rig.call("worktree/status", { path: view.cwd });

  expect(status.dirtyFiles).toEqual([]);
  expect(status.unmergedCommits).toHaveLength(1);
  expect(status.unmergedCommits[0]).toMatch(/^[0-9a-f]+ Feature work$/);
});

it("missing_worktree_dir_detached_head_commits_lost_ipc", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await closeSession(rig, view.id);
  await git(view.cwd, ["switch", "--detach"]);
  await commitFile(view.cwd, "detached.txt", "detached\n", "Detached work");
  const commit = await headOf(view.cwd);
  await rm(view.cwd, { recursive: true, force: true });

  const status = await rig.call("worktree/status", { path: view.cwd });

  expect(status.unmergedCommits).toHaveLength(1);
  expect(status.unmergedCommits[0]).toMatch(/^[0-9a-f]+ Detached work$/);
  await expect(
    rig.call("worktree/remove", { path: view.cwd, discard: false }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
  await git(repo, ["cat-file", "-e", commit]);
  expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain(
    commit,
  );

  await rig.call("worktree/remove", { path: view.cwd, discard: true });
  expect(await branchesMatching(repo, `${SESSION_PREFIX}*`)).toEqual([]);
});

it("remove_prunes_other_missing_worktrees_ipc", async () => {
  const rig = await openWorktreeRig();
  const viewA = await startInWorktree(rig);
  const viewB = await startInWorktree(rig);
  await closeSession(rig, viewA.id);
  await closeSession(rig, viewB.id);
  await git(viewB.cwd, ["switch", "--detach"]);
  await commitFile(viewB.cwd, "detached.txt", "detached\n", "Detached work");
  await rm(viewB.cwd, { recursive: true, force: true });

  await rig.call("worktree/remove", { path: viewA.cwd, discard: false });

  expect(await git(repo, ["worktree", "list", "--porcelain"])).not.toContain(
    `worktree ${viewA.cwd}\n`,
  );
  const status = await rig.call("worktree/status", { path: viewB.cwd });
  expect(status.unmergedCommits).toHaveLength(1);
  expect(status.unmergedCommits[0]).toMatch(/^[0-9a-f]+ Detached work$/);
  await expect(
    rig.call("worktree/remove", { path: viewB.cwd, discard: false }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
});

const SAFETY_HEAD = "head";
const SAFETY_BRANCH = "branch";

function safetyRefOf(view: SessionView, leaf: string): string {
  return `${SAFETY_REFS_PREFIX}${shortIdOf(view)}/${leaf}`;
}

async function safetyRefsContaining(commit: string): Promise<string[]> {
  const output = await git(repo, [
    "for-each-ref",
    "--contains",
    commit,
    "--format=%(refname)",
    SAFETY_REFS_PREFIX,
  ]);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

async function refTarget(ref: string): Promise<string> {
  return (
    await git(repo, ["for-each-ref", "--format=%(objectname)", ref])
  ).trim();
}

async function abandonDetachedWorktree(
  rig: BackendRig,
): Promise<{ readonly view: SessionView; readonly commit: string }> {
  const view = await startInWorktree(rig);
  await closeSession(rig, view.id);
  await git(view.cwd, ["switch", "--detach"]);
  await commitFile(view.cwd, "detached.txt", "detached\n", "Detached work");
  const commit = await headOf(view.cwd);
  await rm(view.cwd, { recursive: true, force: true });
  return { view, commit };
}

it("safety_ref_survives_failed_start_rollback_ipc", async () => {
  const rig = await openWorktreeRig();
  const { view, commit } = await abandonDetachedWorktree(rig);
  rig.container.config.initializeError = { code: -32603, message: "boom" };

  await expect(
    rig.call("session/start", worktreeParams()),
  ).rejects.toBeInstanceOf(IpcError);

  expect(await safetyRefsContaining(commit)).toEqual([
    safetyRefOf(view, SAFETY_HEAD),
  ]);
  await expect(
    rig.call("worktree/remove", { path: view.cwd, discard: false }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
});

function pairedFlowsAndSessions(rig: BackendRig): {
  readonly flows: FlowWorktrees;
} {
  const holder: { sessions: SessionWorktrees | null } = { sessions: null };
  const flows = createFlowWorktrees({
    exec: isolatedExec,
    beforePrune: async () => {
      await holder.sessions?.protectHeads();
    },
  });
  holder.sessions = createSessionWorktrees({
    flowWorktrees: flows,
    exec: isolatedExec,
    file: join(rig.userData, SESSION_WORKTREES_FILE),
    newId: () => "unused",
    now: () => RIG_NOW_MS,
    resolveGh: () => null,
    platform: process.platform,
    liveSessionCwds: () => [],
    guard: () => Promise.resolve(),
    beforeRemove: () => Promise.resolve(),
    delay: () => Promise.resolve(),
  });
  return { flows };
}

it("safety_ref_survives_flow_prune_ipc", async () => {
  const rig = await openWorktreeRig();
  const { view, commit } = await abandonDetachedWorktree(rig);
  const { flows } = pairedFlowsAndSessions(rig);
  const flowWorktree = await flows.create(repo, "flowrun1");

  await flows.discard(flowWorktree);

  expect(await git(repo, ["worktree", "list", "--porcelain"])).not.toContain(
    view.cwd,
  );
  expect(await safetyRefsContaining(commit)).toEqual([
    safetyRefOf(view, SAFETY_HEAD),
  ]);
});

it("linked_root_prune_skips_main_repo_sessions_ipc", async () => {
  const rig = await openWorktreeRig();
  const { view, commit } = await abandonDetachedWorktree(rig);
  const linked = await startInWorktree(rig);
  const { flows } = pairedFlowsAndSessions(rig);
  const flowWorktree = await flows.create(linked.cwd, "flowrun2");

  await flows.discard(flowWorktree);

  expect(await git(repo, ["worktree", "list", "--porcelain"])).not.toContain(
    view.cwd,
  );
  expect(await safetyRefsContaining(commit)).toEqual([
    safetyRefOf(view, SAFETY_HEAD),
  ]);
});

it("missing_project_root_does_not_break_protection_ipc", async () => {
  const rig = await openWorktreeRig();
  const { view, commit } = await abandonDetachedWorktree(rig);
  const survivor = await startInWorktree(rig);
  const registryFile = join(rig.userData, SESSION_WORKTREES_FILE);
  const registry = JSON.parse(await readFile(registryFile, "utf8")) as {
    worktrees: object[];
  };
  registry.worktrees = [
    ...registry.worktrees,
    {
      path: join(root, "gone-wt"),
      branch: `${SESSION_PREFIX}c3c3c3c3`,
      baseBranch: WORKTREE_BASE,
      baseCommit: await headOf(repo),
      projectRoot: join(root, "deleted-project"),
      createdAt: 1,
      safetyRef: `${SAFETY_REFS_PREFIX}c3c3c3c3`,
    },
  ];
  await writeFile(registryFile, JSON.stringify(registry));
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { flows } = pairedFlowsAndSessions(rig);
  const flowWorktree = await flows.create(survivor.cwd, "flowrun3");

  await flows.discard(flowWorktree);
  await closeSession(rig, survivor.id);
  await rig.call("worktree/remove", { path: survivor.cwd, discard: false });

  errors.mockRestore();
  expect(await branchesMatching(repo, branchNameOf(survivor))).toEqual([]);
  expect(await safetyRefsContaining(commit)).toEqual([
    safetyRefOf(view, SAFETY_HEAD),
  ]);
});

it("safety_ref_survives_remove_ipc", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  const tip = await headOf(view.cwd);
  await closeSession(rig, view.id);
  await git(repo, ["branch", "develop"]);
  await git(repo, ["switch", "develop"]);
  const merger = join(root, "main-wt");
  await git(repo, ["worktree", "add", merger, "main"]);
  await git(merger, [
    "merge",
    "--no-ff",
    "-m",
    "Merge session",
    branchNameOf(view),
  ]);
  await git(repo, ["worktree", "remove", merger]);

  await rig.call("worktree/remove", { path: view.cwd, discard: false });

  expect(await branchesMatching(repo, `${SESSION_PREFIX}*`)).toEqual([]);
  expect(await refTarget(safetyRefOf(view, SAFETY_HEAD))).toBe(tip);
  expect(await refTarget(safetyRefOf(view, SAFETY_BRANCH))).toBe(tip);
});

it("safety_ref_survives_remove_with_discard_ipc", async () => {
  const rig = await openWorktreeRig();
  const view = await startInWorktree(rig);
  await commitFile(view.cwd, "feature.txt", "feature\n", "Feature work");
  const branchCommit = await headOf(view.cwd);
  await closeSession(rig, view.id);
  await git(view.cwd, ["switch", "--detach"]);
  await commitFile(view.cwd, "detached.txt", "detached\n", "Detached work");
  const detachedCommit = await headOf(view.cwd);
  await writeFile(join(view.cwd, "dirty.txt"), "dirty\n");

  await rig.call("worktree/remove", { path: view.cwd, discard: true });

  expect(existsSync(view.cwd)).toBe(false);
  expect(await safetyRefsContaining(detachedCommit)).toEqual([
    safetyRefOf(view, SAFETY_HEAD),
  ]);
  expect(await refTarget(safetyRefOf(view, SAFETY_BRANCH))).toBe(branchCommit);
});
