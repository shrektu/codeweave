import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MergeStatus } from "../domain/types";
import type { SessionWorktreeView } from "../shared/views";
import { IpcErrorCode } from "../shared/protocol";

import {
  SESSION_BRANCH_PREFIX,
  SESSION_REFS_PREFIX,
  STORAGE_VERSION,
  WORKTREE_REMOVE_ATTEMPTS,
} from "./constants";
import { execText, type ExecText } from "./exec";
import { createFlowWorktrees, type FlowWorktrees } from "./flowWorktrees";
import {
  compareUrlOf,
  createSessionWorktrees,
  type SessionWorktrees,
} from "./sessionWorktrees";
import { StorageCorruptError } from "./storage";

const BRANCH = "codeweave/session-01234567";
const BASE = "a".repeat(40);
const REMOTE_GITHUB_HTTPS = "https://github.com/acme/project.git";
const REMOTE_GITHUB_SSH = "git@github.com:acme/project.git";
const REMOTE_GITHUB_SSH_URL = "ssh://git@github.com/acme/project.git";
const REMOTE_GITLAB = "https://gitlab.com/acme/project.git";
const REMOTE_BITBUCKET = "git@bitbucket.org:acme/project.git";

let dir: string;
let registryFile: string;
let worktreeDir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "cw-session-wt-unit-")));
  registryFile = join(dir, "session-worktrees.json");
  worktreeDir = join(dir, "worktree");
  await mkdir(worktreeDir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function record(
  overrides: Partial<SessionWorktreeView> = {},
): SessionWorktreeView {
  return {
    path: worktreeDir,
    branch: BRANCH,
    baseBranch: "main",
    baseCommit: BASE,
    projectRoot: join(dir, "project"),
    createdAt: 1,
    safetyRef: `${SESSION_REFS_PREFIX}01234567`,
    ...overrides,
  };
}

async function seed(records: readonly SessionWorktreeView[]): Promise<void> {
  await writeFile(
    registryFile,
    JSON.stringify({ version: STORAGE_VERSION, worktrees: records }),
  );
}

function fakeFlowWorktrees(): FlowWorktrees {
  const unused = (): Promise<never> =>
    Promise.reject(new Error("not available in this test"));
  return {
    resolveProjectRoot: unused,
    create: unused,
    createFrom: unused,
    listBranches: unused,
    currentBranch: unused,
    commitAll: unused,
    diff: unused,
    workingDiff: unused,
    isDirty: unused,
    merge: unused,
    finishMerge: unused,
    abortMerge: unused,
    remove: unused,
    discard: unused,
  };
}

interface RemoveHarness {
  readonly worktrees: SessionWorktrees;
  readonly calls: string[];
  readonly delays: number[];
}

function removeHarness(
  removeReply: () => Promise<string>,
  liveCwds: readonly { readonly id: string; readonly cwd: string }[] = [],
): RemoveHarness {
  const calls: string[] = [];
  const delays: number[] = [];
  const exec: ExecText = (_file, args) => {
    const command = args.slice(2).join(" ");
    calls.push(command);
    if (command.startsWith("worktree remove")) {
      return removeReply();
    }
    if (
      command === "status --porcelain -z" ||
      command === "for-each-ref --format=%(refname) refs/heads" ||
      command.startsWith("log ") ||
      command.startsWith("branch -")
    ) {
      return Promise.resolve(
        command === "for-each-ref --format=%(refname) refs/heads"
          ? `refs/heads/main\nrefs/heads/${BRANCH}\n`
          : "",
      );
    }
    if (
      command.startsWith("rev-parse --verify") ||
      command === "rev-parse HEAD"
    ) {
      return Promise.resolve(`${BASE}\n`);
    }
    if (command.startsWith("update-ref ")) {
      return Promise.resolve("");
    }
    return Promise.reject(new Error(`unexpected git ${command}`));
  };
  return {
    worktrees: createSessionWorktrees({
      flowWorktrees: fakeFlowWorktrees(),
      exec,
      file: registryFile,
      newId: () => "unused",
      now: () => 1,
      resolveGh: () => null,
      platform: process.platform,
      liveSessionCwds: () => liveCwds,
      guard: () => Promise.resolve(),
      beforeRemove: () => Promise.resolve(),
      delay: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
    }),
    calls,
    delays,
  };
}

describe("compareUrlOf", () => {
  it("builds a github compare url from https and ssh remotes", () => {
    const expected =
      "https://github.com/acme/project/compare/main...codeweave/session-01234567?expand=1";

    expect(compareUrlOf(REMOTE_GITHUB_HTTPS, "main", BRANCH)).toBe(expected);
    expect(compareUrlOf(REMOTE_GITHUB_SSH, "main", BRANCH)).toBe(expected);
    expect(compareUrlOf(REMOTE_GITHUB_SSH_URL, "main", BRANCH)).toBe(expected);
  });

  it("builds a gitlab merge request url", () => {
    expect(compareUrlOf(REMOTE_GITLAB, "main", BRANCH)).toBe(
      "https://gitlab.com/acme/project/-/merge_requests/new?merge_request[source_branch]=codeweave/session-01234567&merge_request[target_branch]=main",
    );
  });

  it("builds a bitbucket pull request url", () => {
    expect(compareUrlOf(REMOTE_BITBUCKET, "main", BRANCH)).toBe(
      "https://bitbucket.org/acme/project/pull-requests/new?source=codeweave/session-01234567&dest=main",
    );
  });

  it("keeps the slash in a branch name", () => {
    expect(
      compareUrlOf(REMOTE_GITHUB_HTTPS, "main", "feature/login"),
    ).toContain("compare/main...feature/login?expand=1");
  });

  it("returns null for a file path or an unknown host", () => {
    expect(compareUrlOf("/tmp/origin.git", "main", BRANCH)).toBeNull();
    expect(
      compareUrlOf("https://example.com/acme/project.git", "main", BRANCH),
    ).toBeNull();
    expect(
      compareUrlOf("git@example.com:acme/project.git", "main", BRANCH),
    ).toBeNull();
  });
});

describe("registry", () => {
  it("treats a missing file as empty", async () => {
    const { worktrees } = removeHarness(() => Promise.resolve(""));

    expect(await worktrees.info(worktreeDir)).toBeNull();
  });

  it("surfaces a corrupt file", async () => {
    await writeFile(registryFile, "{ not json");
    const { worktrees } = removeHarness(() => Promise.resolve(""));

    await expect(worktrees.info(worktreeDir)).rejects.toBeInstanceOf(
      StorageCorruptError,
    );
  });
});

describe("remove", () => {
  it("retries and then succeeds", async () => {
    await seed([record()]);
    let attempts = 0;
    const harness = removeHarness(() => {
      attempts += 1;
      return attempts <= 2
        ? Promise.reject(new Error("EBUSY: resource busy"))
        : Promise.resolve("");
    });

    await harness.worktrees.remove(worktreeDir, true);

    expect(attempts).toBe(3);
    expect(harness.delays).toHaveLength(2);
    expect(await harness.worktrees.info(worktreeDir)).toBeNull();
  });

  it("gives up after the attempt limit and keeps the entry", async () => {
    await seed([record()]);
    let attempts = 0;
    const harness = removeHarness(() => {
      attempts += 1;
      return Promise.reject(new Error("EBUSY: resource busy"));
    });

    await expect(harness.worktrees.remove(worktreeDir, true)).rejects.toThrow(
      "EBUSY",
    );
    expect(attempts).toBe(WORKTREE_REMOVE_ATTEMPTS);
    expect(harness.delays).toHaveLength(WORKTREE_REMOVE_ATTEMPTS - 1);
    expect(await harness.worktrees.info(worktreeDir)).not.toBeNull();
  });

  it("refuses while a live session works inside", async () => {
    await seed([record()]);
    const harness = removeHarness(
      () => Promise.resolve(""),
      [{ id: "session-1", cwd: join(worktreeDir, "src") }],
    );

    await expect(
      harness.worktrees.remove(worktreeDir, true),
    ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });
    expect(harness.calls).not.toContain(
      `worktree remove --force ${worktreeDir}`,
    );
  });

  it("keeps the entry for an unknown path", async () => {
    const { worktrees } = removeHarness(() => Promise.resolve(""));

    await expect(worktrees.remove(worktreeDir, false)).rejects.toMatchObject({
      code: IpcErrorCode.NOT_FOUND,
    });
  });
});

const ISOLATED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

const isolatedGit: ExecText = (file, args, options) =>
  execText(file, args, {
    ...options,
    env: { ...ISOLATED_GIT_ENV, ...options?.env },
  });

function git(cwd: string, args: readonly string[]): Promise<string> {
  return isolatedGit("git", ["-C", cwd, ...args]);
}

async function createRepo(target: string): Promise<void> {
  await mkdir(target, { recursive: true });
  await git(target, ["init", "--quiet", "--initial-branch=main"]);
  await git(target, ["config", "user.name", "Test"]);
  await git(target, ["config", "user.email", "test@example.com"]);
  await git(target, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(target, "a.txt"), "one\n");
  await git(target, ["add", "-A"]);
  await git(target, ["commit", "--quiet", "-m", "Initial commit"]);
}

async function commitFile(
  target: string,
  name: string,
  content: string,
  message: string,
): Promise<void> {
  await writeFile(join(target, name), content);
  await git(target, ["add", "-A"]);
  await git(target, ["commit", "--quiet", "-m", message]);
}

async function headOf(target: string): Promise<string> {
  return (await git(target, ["rev-parse", "HEAD"])).trim();
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function sessionBranches(repo: string): Promise<string[]> {
  const output = await git(repo, ["branch", "--list", "codeweave/session-*"]);
  return output
    .split("\n")
    .map((line) => line.replace(/^[*+]\s+/, "").trim())
    .filter((line) => line !== "");
}

function serviceWith(
  exec: ExecText,
  newId: () => string = () => "unused",
): SessionWorktrees {
  return createSessionWorktrees({
    flowWorktrees: createFlowWorktrees({ exec }),
    exec,
    file: registryFile,
    newId,
    now: () => 1,
    resolveGh: () => null,
    platform: process.platform,
    liveSessionCwds: () => [],
    guard: () => Promise.resolve(),
    beforeRemove: () => Promise.resolve(),
    delay: () => Promise.resolve(),
  });
}

function realService(newId?: () => string): SessionWorktrees {
  return serviceWith(isolatedGit, newId);
}

function sessionRecord(
  path: string,
  branch: string,
  baseCommit: string,
  projectRoot: string,
): SessionWorktreeView {
  return {
    path,
    branch,
    baseBranch: "main",
    baseCommit,
    projectRoot,
    createdAt: 1,
    safetyRef: `${SESSION_REFS_PREFIX}${branch.slice(SESSION_BRANCH_PREFIX.length)}`,
  };
}

interface WorktreeFixture {
  readonly repo: string;
  readonly worktree: string;
  readonly base: string;
}

async function worktreeFixture(branch: string): Promise<WorktreeFixture> {
  const repo = join(dir, "project");
  await createRepo(repo);
  const base = await headOf(repo);
  const worktree = join(dir, "wt");
  await git(repo, ["worktree", "add", "-b", branch, worktree, "main"]);
  return { repo, worktree, base };
}

describe("unmerged commits", () => {
  it("detached_head_commits_lost_on_remove", async () => {
    const branch = "codeweave/session-aaaaaaaa";
    const { repo, worktree, base } = await worktreeFixture(branch);
    await git(worktree, ["switch", "--detach"]);
    await commitFile(worktree, "detached.txt", "detached\n", "Detached work");
    await seed([sessionRecord(worktree, branch, base, repo)]);
    const worktrees = realService();

    const status = await worktrees.status(worktree);

    expect(status.unmergedCommits).toHaveLength(1);
    expect(status.unmergedCommits[0]).toMatch(/^[0-9a-f]+ Detached work$/);
    await expect(worktrees.remove(worktree, false)).rejects.toMatchObject({
      code: IpcErrorCode.CONFLICT,
    });
    expect(await pathExists(worktree)).toBe(true);
  });

  it("merged_into_project_branch_still_unmerged", async () => {
    const branch = "codeweave/session-bbbbbbbb";
    const { repo, worktree, base } = await worktreeFixture(branch);
    await commitFile(worktree, "feature.txt", "feature\n", "Feature work");
    await git(repo, ["switch", "-c", "develop"]);
    await seed([sessionRecord(worktree, branch, base, repo)]);
    const worktrees = realService();

    const outcome = await worktrees.merge(worktree);

    expect(outcome.status).toBe(MergeStatus.merged);
    const status = await worktrees.status(worktree);
    expect(status.unmergedCommits).toEqual([]);
    await worktrees.remove(worktree, false);
    expect(await pathExists(worktree)).toBe(false);
    expect(await sessionBranches(repo)).toEqual([]);
  });

  it("branch_merged_into_base_deleted_on_remove", async () => {
    const branch = "codeweave/session-cccccccc";
    const { repo, worktree, base } = await worktreeFixture(branch);
    await commitFile(worktree, "feature.txt", "feature\n", "Feature work");
    await git(repo, ["branch", "develop"]);
    await git(repo, ["switch", "develop"]);
    const merger = join(dir, "main-wt");
    await git(repo, ["worktree", "add", merger, "main"]);
    await git(merger, ["merge", "--no-ff", "-m", "Merge session", branch]);
    await git(repo, ["worktree", "remove", merger]);
    await seed([sessionRecord(worktree, branch, base, repo)]);
    const worktrees = realService();

    const status = await worktrees.status(worktree);

    expect(status.unmergedCommits).toEqual([]);
    await worktrees.remove(worktree, false);
    expect(await sessionBranches(repo)).toEqual([]);
    expect(await worktrees.info(worktree)).toBeNull();
  });
});

const FEW_EXTRA_BRANCHES = 0;
const MANY_EXTRA_BRANCHES = 50;

async function logArgvForBranches(
  extraBranches: number,
): Promise<readonly string[]> {
  await seed([record()]);
  let logArgs: readonly string[] = [];
  const extras = Array.from(
    { length: extraBranches },
    (_unused, index) => `refs/heads/extra-${String(index)}`,
  );
  const exec: ExecText = (_file, args) => {
    const command = args.slice(2).join(" ");
    if (command.startsWith("log ")) {
      logArgs = args;
      return Promise.resolve("");
    }
    if (command === "status --porcelain -z") {
      return Promise.resolve("");
    }
    if (command === "for-each-ref --format=%(refname) refs/heads") {
      return Promise.resolve(
        [...extras, "refs/heads/main", `refs/heads/${BRANCH}`].join("\n"),
      );
    }
    if (command.startsWith("rev-parse --verify")) {
      return Promise.resolve(`${BASE}\n`);
    }
    return Promise.reject(new Error(`unexpected git ${command}`));
  };
  await serviceWith(exec).status(worktreeDir);
  return logArgs;
}

describe("unmerged argument size", () => {
  it("unmerged_check_argv_grows_with_branch_count", async () => {
    const few = await logArgvForBranches(FEW_EXTRA_BRANCHES);
    const many = await logArgvForBranches(MANY_EXTRA_BRANCHES);

    expect(many.length).toBe(few.length);
  });
});

interface AbandonedWorktree {
  readonly repo: string;
  readonly worktree: string;
  readonly base: string;
  readonly commit: string;
}

async function abandonedWorktree(
  branch: string,
  detached: boolean,
): Promise<AbandonedWorktree> {
  const { repo, worktree, base } = await worktreeFixture(branch);
  if (detached) {
    await git(worktree, ["switch", "--detach"]);
  }
  await commitFile(
    worktree,
    detached ? "detached.txt" : "feature.txt",
    detached ? "detached\n" : "feature\n",
    detached ? "Detached work" : "Feature work",
  );
  const commit = await headOf(worktree);
  await rm(worktree, { recursive: true, force: true });
  await seed([sessionRecord(worktree, branch, base, repo)]);
  return { repo, worktree, base, commit };
}

function expectSingleUnmerged(
  status: { readonly unmergedCommits: readonly string[] },
  subject: string,
): void {
  expect(status.unmergedCommits).toHaveLength(1);
  expect(status.unmergedCommits[0]).toMatch(
    new RegExp(`^[0-9a-f]+ ${subject}$`),
  );
}

describe("missing worktree directory", () => {
  it("missing_worktree_dir_remove_deletes_unmerged_branch", async () => {
    const branch = "codeweave/session-dddddddd";
    const { repo, worktree, commit } = await abandonedWorktree(branch, false);
    const worktrees = realService();

    await expect(worktrees.remove(worktree, false)).rejects.toMatchObject({
      code: IpcErrorCode.CONFLICT,
    });
    expect(await git(repo, ["rev-parse", branch])).toBe(`${commit}\n`);
    expect(await sessionBranches(repo)).toEqual([branch]);

    await worktrees.remove(worktree, true);
    expect(await sessionBranches(repo)).toEqual([]);
  });

  it("missing_worktree_dir_status_reports_unmerged", async () => {
    const branch = "codeweave/session-eeeeeeee";
    const { worktree } = await abandonedWorktree(branch, false);

    const status = await realService().status(worktree);

    expect(status.dirtyFiles).toEqual([]);
    expectSingleUnmerged(status, "Feature work");
  });

  it("missing_worktree_dir_detached_head_commits_lost", async () => {
    const branch = "codeweave/session-ffffffff";
    const { repo, worktree, commit } = await abandonedWorktree(branch, true);
    const worktrees = realService();

    expectSingleUnmerged(await worktrees.status(worktree), "Detached work");
    await expect(worktrees.remove(worktree, false)).rejects.toMatchObject({
      code: IpcErrorCode.CONFLICT,
    });
    await git(repo, ["cat-file", "-e", commit]);
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain(
      commit,
    );

    await worktrees.remove(worktree, true);
    expect(await sessionBranches(repo)).toEqual([]);
  });

  it("remove_prunes_other_missing_worktrees", async () => {
    const branchA = "codeweave/session-a1a1a1a1";
    const branchB = "codeweave/session-b2b2b2b2";
    const { repo, worktree: worktreeA, base } = await worktreeFixture(branchA);
    const worktreeB = join(dir, "wt-b");
    await git(repo, ["worktree", "add", "-b", branchB, worktreeB, "main"]);
    await git(worktreeB, ["switch", "--detach"]);
    await commitFile(worktreeB, "detached.txt", "detached\n", "Detached work");
    await rm(worktreeB, { recursive: true, force: true });
    await seed([
      sessionRecord(worktreeA, branchA, base, repo),
      sessionRecord(worktreeB, branchB, base, repo),
    ]);
    const worktrees = realService();

    await worktrees.remove(worktreeA, false);

    expect(await git(repo, ["worktree", "list", "--porcelain"])).not.toContain(
      `worktree ${worktreeA}\n`,
    );
    const status = await worktrees.status(worktreeB);
    expectSingleUnmerged(status, "Detached work");
    await expect(worktrees.remove(worktreeB, false)).rejects.toMatchObject({
      code: IpcErrorCode.CONFLICT,
    });
  });
});

const BRANCH_DELETE_FAILURE = "branch delete exploded";

describe("branch delete failures", () => {
  it("branch_delete_failure_drops_registry_record", async () => {
    await seed([record()]);
    const exec: ExecText = (_file, args) => {
      const command = args.slice(2).join(" ");
      if (command === "status --porcelain -z") {
        return Promise.resolve("");
      }
      if (
        command.startsWith("rev-parse --verify") ||
        command === "rev-parse HEAD"
      ) {
        return Promise.resolve(`${BASE}\n`);
      }
      if (command.startsWith("update-ref ")) {
        return Promise.resolve("");
      }
      if (command.startsWith("log ")) {
        return Promise.resolve("");
      }
      if (command.startsWith("worktree remove")) {
        return Promise.resolve("");
      }
      if (command.startsWith("branch -")) {
        return Promise.reject(new Error(BRANCH_DELETE_FAILURE));
      }
      return Promise.reject(new Error(`unexpected git ${command}`));
    };
    const worktrees = serviceWith(exec);

    await expect(worktrees.remove(worktreeDir, false)).rejects.toThrow(
      BRANCH_DELETE_FAILURE,
    );
    expect(await worktrees.info(worktreeDir)).not.toBeNull();
  });
});

const SAFETY_HEAD_SUFFIX = "/head";
const SAFETY_BRANCH_SUFFIX = "/branch";
const SAFETY_REFS_NAMESPACE = "refs/codeweave/sessions";

async function safetyRefsContaining(
  repo: string,
  commit: string,
): Promise<string[]> {
  const output = await git(repo, [
    "for-each-ref",
    "--contains",
    commit,
    "--format=%(refname)",
    SAFETY_REFS_NAMESPACE,
  ]);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

async function refTarget(repo: string, ref: string): Promise<string> {
  return (
    await git(repo, ["for-each-ref", "--format=%(objectname)", ref])
  ).trim();
}

async function addSessionWorktree(
  repo: string,
  name: string,
  branch: string,
): Promise<string> {
  const target = join(dir, name);
  await git(repo, ["worktree", "add", "-b", branch, target, "main"]);
  return target;
}

describe("safety refs", () => {
  it("safety_ref_survives_failed_start_rollback", async () => {
    const branchB = "codeweave/session-b2b2b2b2";
    const repo = join(dir, "project");
    await createRepo(repo);
    const base = await headOf(repo);
    const worktreeB = await addSessionWorktree(repo, "wt-b", branchB);
    await git(worktreeB, ["switch", "--detach"]);
    await commitFile(worktreeB, "detached.txt", "detached\n", "Detached work");
    const commit = await headOf(worktreeB);
    await rm(worktreeB, { recursive: true, force: true });
    await seed([sessionRecord(worktreeB, branchB, base, repo)]);
    const worktrees = realService(() => "cccccccc-0000");
    const created = await worktrees.create(repo, "main");

    await worktrees.discard(created);

    expect(await safetyRefsContaining(repo, commit)).toEqual([
      `${SAFETY_REFS_NAMESPACE}/b2b2b2b2${SAFETY_HEAD_SUFFIX}`,
    ]);
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toContain(
      commit,
    );
    await expect(worktrees.remove(worktreeB, false)).rejects.toMatchObject({
      code: IpcErrorCode.CONFLICT,
    });
  });

  it("safety_ref_survives_remove", async () => {
    const branch = "codeweave/session-c3c3c3c3";
    const { repo, worktree, base } = await worktreeFixture(branch);
    await commitFile(worktree, "feature.txt", "feature\n", "Feature work");
    const tip = await headOf(worktree);
    await git(repo, ["branch", "develop"]);
    await git(repo, ["switch", "develop"]);
    const merger = join(dir, "main-wt");
    await git(repo, ["worktree", "add", merger, "main"]);
    await git(merger, ["merge", "--no-ff", "-m", "Merge session", branch]);
    await git(repo, ["worktree", "remove", merger]);
    await seed([sessionRecord(worktree, branch, base, repo)]);

    await realService().remove(worktree, false);

    expect(await sessionBranches(repo)).toEqual([]);
    expect(
      await refTarget(
        repo,
        `${SAFETY_REFS_NAMESPACE}/c3c3c3c3${SAFETY_HEAD_SUFFIX}`,
      ),
    ).toBe(tip);
    expect(
      await refTarget(
        repo,
        `${SAFETY_REFS_NAMESPACE}/c3c3c3c3${SAFETY_BRANCH_SUFFIX}`,
      ),
    ).toBe(tip);
  });
});

describe("safety refs on discard", () => {
  it("safety_ref_survives_remove_with_discard", async () => {
    const branch = "codeweave/session-d4d4d4d4";
    const { repo, worktree, base } = await worktreeFixture(branch);
    await commitFile(worktree, "feature.txt", "feature\n", "Feature work");
    const branchCommit = await headOf(worktree);
    await git(worktree, ["switch", "--detach"]);
    await commitFile(worktree, "detached.txt", "detached\n", "Detached work");
    const detachedCommit = await headOf(worktree);
    await writeFile(join(worktree, "dirty.txt"), "dirty\n");
    await seed([sessionRecord(worktree, branch, base, repo)]);

    await realService().remove(worktree, true);

    expect(await pathExists(worktree)).toBe(false);
    expect(await safetyRefsContaining(repo, detachedCommit)).toEqual([
      `${SAFETY_REFS_NAMESPACE}/d4d4d4d4${SAFETY_HEAD_SUFFIX}`,
    ]);
    expect(
      await refTarget(
        repo,
        `${SAFETY_REFS_NAMESPACE}/d4d4d4d4${SAFETY_BRANCH_SUFFIX}`,
      ),
    ).toBe(branchCommit);
  });

  it("registry_keeps_safety_ref_name", async () => {
    const repo = join(dir, "project");
    await createRepo(repo);
    const worktrees = realService(() => "12345678-abcd");

    const created = await worktrees.create(repo, "main");

    expect(created.safetyRef).toBe("refs/codeweave/sessions/12345678");
    expect((await worktrees.info(created.path))?.safetyRef).toBe(
      "refs/codeweave/sessions/12345678",
    );
  });
});

describe("safety refs across roots", () => {
  async function abandonedDetached(
    repo: string,
    branch: string,
  ): Promise<{
    readonly record: SessionWorktreeView;
    readonly commit: string;
  }> {
    const base = await headOf(repo);
    const worktree = await addSessionWorktree(repo, "wt-b", branch);
    await git(worktree, ["switch", "--detach"]);
    await commitFile(worktree, "detached.txt", "detached\n", "Detached work");
    const commit = await headOf(worktree);
    await rm(worktree, { recursive: true, force: true });
    return { record: sessionRecord(worktree, branch, base, repo), commit };
  }

  it("linked_root_prune_skips_main_repo_sessions", async () => {
    const repo = join(dir, "project");
    await createRepo(repo);
    const { record: recordB, commit } = await abandonedDetached(
      repo,
      "codeweave/session-b2b2b2b2",
    );
    const linked = join(dir, "wt-linked");
    await git(repo, ["worktree", "add", "--detach", linked, "main"]);
    await seed([recordB]);

    await realService().protectHeads();
    await git(linked, ["worktree", "prune"]);

    expect(await safetyRefsContaining(repo, commit)).toEqual([
      `${SAFETY_REFS_NAMESPACE}/b2b2b2b2${SAFETY_HEAD_SUFFIX}`,
    ]);
  });

  it("missing_project_root_does_not_break_protection", async () => {
    const repo = join(dir, "project");
    await createRepo(repo);
    const { record: recordB, commit } = await abandonedDetached(
      repo,
      "codeweave/session-b2b2b2b2",
    );
    const orphan = sessionRecord(
      join(dir, "wt-orphan"),
      "codeweave/session-c3c3c3c3",
      BASE,
      join(dir, "deleted-project"),
    );
    await seed([orphan, recordB]);
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await expect(realService().protectHeads()).resolves.toBeUndefined();

    errors.mockRestore();
    expect(await safetyRefsContaining(repo, commit)).toEqual([
      `${SAFETY_REFS_NAMESPACE}/b2b2b2b2${SAFETY_HEAD_SUFFIX}`,
    ]);
  });
});

describe("safety ref head lookup", () => {
  it("safety_ref_head_found_when_listed_before_other_worktrees", async () => {
    const listedHead = "b".repeat(40);
    const otherHead = "c".repeat(40);
    await seed([record()]);
    await rm(worktreeDir, { recursive: true, force: true });
    const projectRoot = join(dir, "project");
    const updates: string[] = [];
    const exec: ExecText = (_file, args) => {
      const command = args.slice(2).join(" ");
      if (command === "worktree list --porcelain") {
        return Promise.resolve(
          [
            `worktree ${projectRoot}`,
            `HEAD ${BASE}`,
            "branch refs/heads/main",
            "",
            `worktree ${worktreeDir}`,
            `HEAD ${listedHead}`,
            "detached",
            "",
            `worktree ${join(dir, "other")}`,
            `HEAD ${otherHead}`,
            "detached",
            "",
          ].join("\n"),
        );
      }
      if (command.startsWith("rev-parse --verify")) {
        return Promise.reject(Object.assign(new Error("exit 1"), { code: 1 }));
      }
      if (command.startsWith("update-ref ")) {
        updates.push(command);
        return Promise.resolve("");
      }
      return Promise.reject(new Error(`unexpected git ${command}`));
    };

    await serviceWith(exec).protectHeads();

    expect(updates).toEqual([
      `update-ref refs/codeweave/sessions/01234567/head ${listedHead}`,
    ]);
  });
});

const SHIM = "C:\\Users\\jane\\scoop\\shims\\gh.cmd";
const COMSPEC = "C:\\Windows\\System32\\cmd.exe";
const PR_URL = "https://github.com/acme/project/pull/7";

interface ExecCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean | undefined;
}

function publishService(calls: ExecCall[]): SessionWorktrees {
  const exec: ExecText = (file, args, options) => {
    calls.push({
      file,
      args,
      windowsVerbatimArguments: options?.windowsVerbatimArguments,
    });
    if (file !== "git") {
      return Promise.resolve(`${PR_URL}\n`);
    }
    return Promise.resolve(
      args.includes("get-url") ? `${REMOTE_GITHUB_SSH}\n` : "",
    );
  };
  return createSessionWorktrees({
    flowWorktrees: createFlowWorktrees({ exec }),
    exec,
    file: registryFile,
    newId: () => "unused",
    now: () => 1,
    resolveGh: () => SHIM,
    platform: "win32",
    comSpec: COMSPEC,
    liveSessionCwds: () => [],
    guard: () => Promise.resolve(),
    beforeRemove: () => Promise.resolve(),
    delay: () => Promise.resolve(),
  });
}

describe("publish through a Windows gh shim", () => {
  it("publish_runs_gh_cmd_shim_through_cmd", async () => {
    const calls: ExecCall[] = [];
    await seed([sessionRecord(worktreeDir, BRANCH, BASE, dir)]);

    const result = await publishService(calls).publish(worktreeDir);

    expect(result).toEqual({ kind: "pullRequest", url: PR_URL });
    expect(calls.at(-1)).toEqual({
      file: COMSPEC,
      args: [
        "/d",
        "/s",
        "/c",
        `""${SHIM}" "pr" "create" "--base" "main" "--head" "${BRANCH}" "--fill""`,
      ],
      windowsVerbatimArguments: true,
    });
  });

  it("publish_rejects_branch_cmd_cannot_quote", async () => {
    const calls: ExecCall[] = [];
    await seed([
      sessionRecord(worktreeDir, "codeweave/session-%PATH%", BASE, dir),
    ]);

    await expect(
      publishService(calls).publish(worktreeDir),
    ).rejects.toMatchObject({
      code: IpcErrorCode.VALIDATION,
    });
    expect(calls.map((call) => call.file)).not.toContain(COMSPEC);
  });
});
