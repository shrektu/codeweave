import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { DIFF_MAX_PATCH_CHARS } from "../../src/backend/constants";
import { PermissionProfile } from "../../src/domain/types";
import type { PermissionView } from "../../src/shared/views";
import {
  ACCOUNT_CODEX_A,
  agentOf,
  closeRigs,
  openRig,
  startParams,
  turnEnded,
  type BackendRig,
} from "../fakes/backendRig";
import {
  DEFAULT_PERMISSION_OPTIONS,
  type ScriptStep,
} from "../fakes/fakeAcpAgent";
import { fileChangeItem, itemStarted } from "../fakes/fakeCodexAppServer";
import {
  OPENCODE_SESSION_ID,
  type FakeOpencodeServer,
  type OpencodeStep,
} from "../fakes/fakeOpencodeServer";
import type {
  FakeOpencodeV2Server,
  OpencodeV2Step,
} from "../fakes/fakeOpencodeV2Server";
import { settled } from "../fakes/settle";

const CLAUDE_PATCH = "@@ -1,1 +1,1 @@\n-old\n+new";
const CLAUDE_OLD_LINE = "old line\n";
const CLAUDE_NEW_LINE = "new line\n";
const CLAUDE_WRITE_PATCH = "@@ -1,1 +1,1 @@\n-old line\n+new line";
const LONG_FILE_LINES = 150;
const HEADERED_PATCH =
  "Index: a.ts\n===\n--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new";
const CODEX_DIFF =
  "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new";
const STRIPPED_PATCH = "@@ -1 +1 @@\n-old\n+new";
const TOO_LARGE_PATCH = `@@ -1 +1 @@\n${"+".repeat(DIFF_MAX_PATCH_CHARS + 1)}`;
const END_TURN: ScriptStep = { type: "end", stopReason: "end_turn" };
const OPENCODE_MODEL = "llama-3.3-70b-versatile";
const OPENCODE_KEY = "sk-test-diff-review-0001";
const FILE_APPROVAL_METHOD = "item/fileChange/requestApproval";

afterEach(closeRigs);

async function pendingPermission(rig: BackendRig): Promise<PermissionView> {
  return settled(async () => {
    const { permissions } = await rig.session();
    expect(permissions).toHaveLength(1);
    const [permission] = permissions;
    if (permission === undefined) {
      throw new Error("no pending permission");
    }
    return permission;
  });
}

async function nextPermission(
  rig: BackendRig,
  afterId: string,
): Promise<PermissionView> {
  return settled(async () => {
    const { permissions } = await rig.session();
    expect(permissions).toHaveLength(1);
    const [permission] = permissions;
    if (permission === undefined || permission.requestId === afterId) {
      throw new Error("the next permission is not pending");
    }
    return permission;
  });
}

async function answerPending(
  rig: BackendRig,
  requestId: string,
  optionId: string,
): Promise<void> {
  await rig.call("permission/answer", {
    sessionId: (await rig.session()).id,
    requestId,
    optionId,
  });
}

async function addOpencodeAccount(rig: BackendRig): Promise<void> {
  await rig.call("accounts/add", {
    label: "Groq Diff",
    configDir: join(rig.userData, "accounts", "Groq-Diff"),
    provider: "opencode",
    api: {
      provider: "groq",
      model: OPENCODE_MODEL,
      baseUrl: null,
      rotation: true,
      auth: "api_key",
    },
    apiKey: OPENCODE_KEY,
  });
}

async function openOpencode(): Promise<{
  rig: BackendRig;
  server: FakeOpencodeServer;
}> {
  const rig = await openRig({});
  await addOpencodeAccount(rig);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: "opencode",
    profile: PermissionProfile.ask,
  });
  const [server] = rig.opencodeContainer.servers;
  if (server === undefined) {
    throw new Error("no opencode server was spawned");
  }
  return { rig, server };
}

async function openOpencodeV2(): Promise<{
  rig: BackendRig;
  server: FakeOpencodeV2Server;
}> {
  const rig = await openRig({ opencodeV2: true });
  await addOpencodeAccount(rig);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: "opencode",
    profile: PermissionProfile.ask,
  });
  const [server] = rig.opencodeV2Container.servers;
  if (server === undefined) {
    throw new Error("no opencode v2 server was spawned");
  }
  return { rig, server };
}

async function claudePendingEdit(
  rig: BackendRig,
  step: Extract<ScriptStep, { type: "permission" }>,
): Promise<PermissionView> {
  agentOf(rig).enqueue([step, END_TURN]);
  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit it",
  });
  const pending = await pendingPermission(rig);
  await answerPending(rig, pending.requestId, "allow-once");
  await turn;
  await turnEnded(rig);
  return pending;
}

function numberedFile(lines: number): string {
  return (
    Array.from(
      { length: lines },
      (_, index) => `line ${String(index + 1)}`,
    ).join("\n") + "\n"
  );
}

it("claude_edit_permission_carries_proposed_diff", async () => {
  const rig = await openRig();
  await rig.call("session/start", startParams(rig, PermissionProfile.ask));
  const file = join(rig.cwd, "a.ts");
  await writeFile(file, "old\n");

  const pending = await claudePendingEdit(rig, {
    type: "permission",
    toolCallId: "t2",
    title: "Edit a.ts",
    kind: "edit",
    rawInput: { file_path: file, old_string: "old", new_string: "new" },
    content: [{ type: "diff", path: file, oldText: "old", newText: "new" }],
    paths: [file],
    options: DEFAULT_PERMISSION_OPTIONS,
  });

  expect(pending.proposedDiffs).toEqual([
    { path: file, change: "modified", patch: CLAUDE_PATCH },
  ]);
});

it("claude_write_over_existing_file_is_modified_not_created", async () => {
  const rig = await openRig();
  await rig.call("session/start", startParams(rig, PermissionProfile.ask));
  const file = join(rig.cwd, "notes.md");
  await writeFile(file, CLAUDE_OLD_LINE);

  const pending = await claudePendingEdit(rig, {
    type: "permission",
    toolCallId: "w1",
    title: "Write notes.md",
    kind: "edit",
    rawInput: { file_path: file, content: CLAUDE_NEW_LINE },
    content: [
      { type: "diff", path: file, oldText: null, newText: CLAUDE_NEW_LINE },
    ],
    paths: [file],
    options: DEFAULT_PERMISSION_OPTIONS,
  });

  expect(pending.proposedDiffs).toEqual([
    { path: file, change: "modified", patch: CLAUDE_WRITE_PATCH },
  ]);
});

it("claude_edit_proposal_has_real_line_position", async () => {
  const rig = await openRig();
  await rig.call("session/start", startParams(rig, PermissionProfile.ask));
  const file = join(rig.cwd, "long.ts");
  await writeFile(file, numberedFile(LONG_FILE_LINES));

  const pending = await claudePendingEdit(rig, {
    type: "permission",
    toolCallId: "e1",
    title: "Edit long.ts",
    kind: "edit",
    rawInput: {
      file_path: file,
      old_string: "line 120",
      new_string: "changed 120",
    },
    content: [
      { type: "diff", path: file, oldText: "line 120", newText: "changed 120" },
    ],
    paths: [file],
    options: DEFAULT_PERMISSION_OPTIONS,
  });

  const patch = pending.proposedDiffs[0];
  expect(patch).toMatchObject({
    path: file,
    change: "modified",
  });
  if (patch === undefined || !("patch" in patch)) {
    throw new Error("the edit proposal carries no patch");
  }
  expect(patch.patch.split("\n")[0]).toBe("@@ -117,7 +117,7 @@");
  expect(patch.patch).toContain("-line 120\n+changed 120");
});

it("claude_ambiguous_edit_has_no_proposal", async () => {
  const rig = await openRig();
  await rig.call("session/start", startParams(rig, PermissionProfile.ask));
  const file = join(rig.cwd, "dup.txt");
  await writeFile(file, "dup\ndup\n");

  const pending = await claudePendingEdit(rig, {
    type: "permission",
    toolCallId: "e2",
    title: "Edit dup.txt",
    kind: "edit",
    rawInput: {
      file_path: file,
      old_string: "dup",
      new_string: "done",
    },
    content: [{ type: "diff", path: file, oldText: "dup", newText: "done" }],
    paths: [file],
    options: DEFAULT_PERMISSION_OPTIONS,
  });

  expect(pending.proposedDiffs).toEqual([]);
});

it("codex_file_change_approval_carries_proposed_diff", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_CODEX_A] });
  const file = join(rig.cwd, "src", "a.ts");
  rig.codexContainer.scriptNext([
    itemStarted(fileChangeItem("f1", [file], "inProgress", [CODEX_DIFF])),
    {
      type: "approval",
      method: FILE_APPROVAL_METHOD,
      params: { itemId: "f1" },
    },
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: "codex",
    profile: PermissionProfile.ask,
  });

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit",
  });
  const pending = await pendingPermission(rig);

  expect(pending.proposedDiffs).toEqual([
    {
      path: file,
      change: "modified",
      patch: STRIPPED_PATCH,
      oldSideVerified: true,
    },
  ]);

  await answerPending(rig, pending.requestId, "decline");
  await turn;
  await turnEnded(rig);
});

it("codex_approval_without_item_has_no_diffs", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_CODEX_A] });
  rig.codexContainer.scriptNext([
    {
      type: "approval",
      method: FILE_APPROVAL_METHOD,
      params: { itemId: "unknown-1" },
    },
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: "codex",
    profile: PermissionProfile.ask,
  });

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit",
  });
  const pending = await pendingPermission(rig);

  expect(pending.proposedDiffs).toEqual([]);

  await answerPending(rig, pending.requestId, "decline");
  await turn;
  await turnEnded(rig);
});

it("opencode_v1_edit_permission_carries_proposed_diff", async () => {
  const { rig, server } = await openOpencode();
  const steps: readonly OpencodeStep[] = [
    {
      type: "permission",
      id: "per_1",
      permission: "edit",
      patterns: ["a.ts"],
      metadata: { filepath: "a.ts", diff: HEADERED_PATCH },
      callId: "call_1",
    },
    { type: "idle" },
  ];
  server.enqueue(steps);

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit it",
  });
  const pending = await pendingPermission(rig);

  expect(pending.proposedDiffs).toEqual([
    {
      path: join(rig.cwd, "a.ts"),
      change: "modified",
      patch: STRIPPED_PATCH,
      oldSideVerified: true,
    },
  ]);

  await answerPending(rig, pending.requestId, "once");
  await turn;

  await settled(() => {
    expect(server.replies).toEqual([
      {
        sessionId: OPENCODE_SESSION_ID,
        permissionId: "per_1",
        response: "once",
      },
    ]);
  });
});

it("opencode_v1_malformed_metadata_keeps_request_answerable", async () => {
  const { rig, server } = await openOpencode();
  server.enqueue([
    {
      type: "permission",
      id: "per_bad",
      permission: "edit",
      patterns: ["a.ts"],
      metadata: { filepath: "a.ts", diff: 42 },
      callId: "call_2",
    },
    { type: "idle" },
  ]);

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit it",
  });
  const pending = await pendingPermission(rig);

  expect(pending.proposedDiffs).toEqual([]);

  await answerPending(rig, pending.requestId, "once");
  await turn;

  await settled(() => {
    expect(server.replies).toEqual([
      {
        sessionId: OPENCODE_SESSION_ID,
        permissionId: "per_bad",
        response: "once",
      },
    ]);
  });
});

it("opencode_v1_patch_over_limit_is_omitted", async () => {
  const { rig, server } = await openOpencode();
  server.enqueue([
    {
      type: "permission",
      id: "per_big",
      permission: "edit",
      patterns: ["a.ts"],
      metadata: { filepath: "a.ts", diff: TOO_LARGE_PATCH },
      callId: "call_3",
    },
    { type: "idle" },
  ]);

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit it",
  });
  const pending = await pendingPermission(rig);

  expect(pending.proposedDiffs).toEqual([
    { path: join(rig.cwd, "a.ts"), change: "modified", omitted: "too_large" },
  ]);

  await answerPending(rig, pending.requestId, "once");
  await turn;
});

it("opencode_v2_edit_permission_carries_files_diff", async () => {
  const { rig, server } = await openOpencodeV2();
  const steps: readonly OpencodeV2Step[] = [
    {
      type: "permission",
      id: "per_v2_files",
      action: "edit",
      resources: ["src/a.ts"],
      metadata: {
        files: [
          {
            file: "src/a.ts",
            patch: HEADERED_PATCH,
            additions: 1,
            deletions: 1,
            status: "modified",
          },
          {
            file: "src/new.ts",
            patch: HEADERED_PATCH,
            additions: 1,
            deletions: 0,
            status: "added",
          },
        ],
      },
      callId: "call_1",
    },
    { type: "succeeded" },
  ];
  server.enqueue(steps);

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit it",
  });
  const pending = await pendingPermission(rig);

  expect(pending.proposedDiffs).toEqual([
    {
      path: join(rig.cwd, "src", "a.ts"),
      change: "modified",
      patch: STRIPPED_PATCH,
    },
    {
      path: join(rig.cwd, "src", "new.ts"),
      change: "created",
      patch: STRIPPED_PATCH,
    },
  ]);

  await answerPending(rig, pending.requestId, "once");
  await turn;
});

it("opencode_v2_apply_patch_permission_carries_diff", async () => {
  const { rig, server } = await openOpencodeV2();
  server.enqueue([
    {
      type: "permission",
      id: "per_v2_patch",
      action: "edit",
      resources: ["src/b.ts"],
      metadata: { filepath: "src/b.ts", diff: HEADERED_PATCH },
      callId: "call_2",
    },
    { type: "succeeded" },
  ]);

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "patch it",
  });
  const pending = await pendingPermission(rig);

  expect(pending.proposedDiffs).toEqual([
    {
      path: join(rig.cwd, "src", "b.ts"),
      change: "modified",
      patch: STRIPPED_PATCH,
    },
  ]);

  await answerPending(rig, pending.requestId, "once");
  await turn;
});

it("opencode_v2_malformed_metadata_keeps_request_answerable", async () => {
  const { rig, server } = await openOpencodeV2();
  server.enqueue([
    {
      type: "permission",
      id: "per_v2_bad",
      action: "edit",
      resources: ["src/c.ts"],
      metadata: { files: [{ file: 7, patch: null }] },
      callId: "call_3",
    },
    { type: "permission", id: "per_v2_bad2", action: "edit", resources: [] },
    { type: "succeeded" },
  ]);

  const turn = rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "edit it",
  });
  const first = await pendingPermission(rig);

  expect(first.proposedDiffs).toEqual([]);

  await answerPending(rig, first.requestId, "once");
  const second = await nextPermission(rig, first.requestId);

  expect(second.proposedDiffs).toEqual([]);

  await answerPending(rig, second.requestId, "once");
  await turn;
});
