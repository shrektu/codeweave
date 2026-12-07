import {
  access,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { CheckpointEntrySchema } from "../../src/backend/checkpointPlan";
import {
  CHECKPOINT_INDEX_FILE,
  CHECKPOINTS_DIR,
  DIFF_MAX_FILE_BYTES,
} from "../../src/backend/constants";
import { editKey } from "../../src/backend/editedFiles";
import { computeFileDiff } from "../../src/backend/fileDiff";
import { isMissingError, SnapshotKind } from "../../src/backend/fileSnapshot";
import { IpcErrorCode } from "../../src/shared/protocol";
import { PermissionProfile, ProviderId } from "../../src/domain/types";
import {
  FlowRunViewSchema,
  type SessionEditsView,
} from "../../src/shared/views";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  ACCOUNT_CODEX_A,
  agentOf,
  closeRigs,
  openRig,
  startParams,
  turnEnded,
  type BackendRig,
} from "../fakes/backendRig";
import type { FakeAcpAgent, ScriptStep } from "../fakes/fakeAcpAgent";
import {
  commandApproval,
  fileChangeItem,
  itemCompleted,
  itemStarted,
  type TurnStep,
} from "../fakes/fakeCodexAppServer";
import {
  connectTools,
  TASK,
  toolEndpointOf,
  writeFlowFiles,
  type ToolClient,
} from "../fakes/orchestratorHarness";
import { settled } from "../fakes/settle";

vi.setConfig({ testTimeout: 20_000 });

const END_TURN: ScriptStep = { type: "end", stopReason: "end_turn" };
const HANG: ScriptStep = { type: "hang" };
const LINE_COUNT = 20;
const HUNK_HEADER_PATTERN = /^@@/gm;
const FIRST_LINE = 1;
const REVERT_KEY_PREFIX = "revert\u0000";
const UNKNOWN_SESSION_ID = "00000000-0000-4000-8000-000000000000";
const NOTE_HEADER =
  "Codeweave: since your last turn the user reverted some of your edits. " +
  "Re-read these files before relying on their content:";
const StoredIndexSchema = z.object({ entries: z.array(CheckpointEntrySchema) });

const tempDirs: string[] = [];
const clients: ToolClient[] = [];
let toolCounter = 0;

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  await closeRigs();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

interface LiveSession {
  readonly rig: BackendRig;
  readonly sessionId: string;
  readonly agent: FakeAcpAgent;
}

interface EditSpec {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

interface CodexSession {
  readonly rig: BackendRig;
  readonly sessionId: string;
}

async function tempUserData(prefix: string): Promise<string> {
  const userData = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(userData);
  return userData;
}

async function openSession(prefix: string): Promise<LiveSession> {
  const rig = await openRig({
    accounts: [ACCOUNT_A],
    userData: await tempUserData(prefix),
  });
  await rig.call("session/start", startParams(rig));
  const session = await rig.session();
  return { rig, sessionId: session.id, agent: agentOf(rig) };
}

async function openCodexSession(
  prefix: string,
  profile?: PermissionProfile,
): Promise<CodexSession> {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData(prefix),
  });
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
    ...(profile === undefined ? {} : { profile }),
  });
  const session = await rig.session();
  return { rig, sessionId: session.id };
}

function linesWith(changes: Readonly<Record<number, string>>): string {
  return Array.from(
    { length: LINE_COUNT },
    (_, index) => `${changes[index + 1] ?? `line ${String(index + 1)}`}\n`,
  ).join("");
}

const BLOCK_HEAD = ["b0", "b1", "b2", "b3"];
const BLOCK_TAIL = ["b5", "b6", "b7", "b8"];
const BLOCK_GAP = ["g0", "g1", "g2"];

function blockText(value: string): string {
  return [...BLOCK_HEAD, value, ...BLOCK_TAIL]
    .map((line) => `${line}\n`)
    .join("");
}

function twoBlocks(first: string, second: string): string {
  const gap = BLOCK_GAP.map((line) => `${line}\n`).join("");
  return `${blockText(first)}${gap}${blockText(second)}`;
}

function hunkCount(patch: string): number {
  return (patch.match(HUNK_HEADER_PATTERN) ?? []).length;
}

function patchOf(view: SessionEditsView): string {
  const diff = view.files[0]?.edits[0]?.diff;
  if (diff === undefined || !("patch" in diff)) {
    throw new Error("the edit carries no patch");
  }
  return diff.patch;
}

function wholeFileNote(path: string): string {
  return `${NOTE_HEADER} ${path} (whole file).`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissingError(error)) {
      return false;
    }
    throw error;
  }
}

async function applyToDisk(edit: EditSpec): Promise<void> {
  if (edit.after === null) {
    await rm(edit.path, { force: true });
    return;
  }
  await writeFile(edit.path, edit.after, "utf8");
}

function diffContent(edit: EditSpec): {
  readonly type: "diff";
  readonly path: string;
  readonly oldText?: string;
  readonly newText: string;
} {
  const base = {
    type: "diff" as const,
    path: edit.path,
    newText: edit.after ?? "",
  };
  return edit.before === null ? base : { ...base, oldText: edit.before };
}

async function promptWithEdits(
  session: LiveSession | CodexSession,
  text: string,
  edits: readonly EditSpec[],
): Promise<void> {
  if (!("agent" in session)) {
    await promptCodexEdits(session, text, edits);
    return;
  }
  const steps: ScriptStep[] = [];
  for (const edit of edits) {
    await applyToDisk(edit);
    toolCounter += 1;
    const toolCallId = `edit-${String(toolCounter)}`;
    steps.push({ type: "tool_call", toolCallId, title: "Edit", kind: "edit" });
    steps.push({
      type: "tool_call_update",
      toolCallId,
      status: "completed",
      content: [diffContent(edit)],
      ...(edit.before === null || edit.after === null
        ? {}
        : { locations: [{ path: edit.path, line: FIRST_LINE }] }),
    });
  }
  steps.push(END_TURN);
  session.agent.enqueue(steps);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text,
  });
  await turnEnded(session.rig);
}

async function promptPlain(
  session: LiveSession | CodexSession,
  text: string,
): Promise<void> {
  if (!("agent" in session)) {
    await promptCodexPlain(session, text);
    return;
  }
  session.agent.enqueue([{ type: "text", text: "ok" }, END_TURN]);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text,
  });
  await turnEnded(session.rig);
}

function unifiedDiff(path: string, before: string, after: string): string {
  const diff = computeFileDiff(
    path,
    { kind: SnapshotKind.text, text: before },
    { kind: SnapshotKind.text, text: after },
  );
  if (diff === null || !("patch" in diff)) {
    throw new Error("no codex diff was produced");
  }
  return diff.patch;
}

async function promptCodexEdits(
  session: CodexSession,
  text: string,
  edits: readonly EditSpec[],
): Promise<void> {
  const steps: TurnStep[] = [];
  for (const edit of edits) {
    await applyToDisk(edit);
    toolCounter += 1;
    const kind =
      edit.before === null ? "add" : edit.after === null ? "delete" : "update";
    const content =
      kind === "update"
        ? unifiedDiff(edit.path, edit.before ?? "", edit.after ?? "")
        : ((kind === "add" ? edit.after : edit.before) ?? "");
    steps.push(
      ...codexFileChange(
        `codex-${String(toolCounter)}`,
        edit.path,
        kind,
        content,
      ),
    );
  }
  steps.push({ type: "complete", status: "completed" });
  scriptCodexTurn(session.rig, steps);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text,
  });
  await turnEnded(session.rig);
}

function lastCodexPrompt(rig: BackendRig): string {
  const server = rig.codexContainer.servers.at(-1);
  const params = server?.paramsOf("turn/start").at(-1) as
    { readonly input?: readonly { readonly text?: string }[] } | undefined;
  return params?.input?.[0]?.text ?? "";
}

async function promptCodexPlain(
  session: CodexSession,
  text: string,
): Promise<void> {
  scriptCodexTurn(session.rig, [{ type: "complete", status: "completed" }]);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text,
  });
  await turnEnded(session.rig);
}

async function editsOf(
  rig: BackendRig,
  sessionId: string,
): Promise<SessionEditsView> {
  const snapshot = await rig.call("sessions/snapshot", {});
  const view = snapshot.editedFiles.find(
    (entry) => entry.sessionId === sessionId,
  );
  expect(view).toBeDefined();
  return view ?? { sessionId, files: [] };
}

async function readEntries(
  rig: BackendRig,
  sessionId: string,
): Promise<readonly z.infer<typeof CheckpointEntrySchema>[]> {
  const file = join(
    rig.userData,
    CHECKPOINTS_DIR,
    sessionId,
    CHECKPOINT_INDEX_FILE,
  );
  try {
    const text = await readFile(file, "utf8");
    return StoredIndexSchema.parse(JSON.parse(text) as unknown).entries;
  } catch (error) {
    if (isMissingError(error)) {
      return [];
    }
    throw error;
  }
}

async function awaitEntries(
  rig: BackendRig,
  sessionId: string,
  count: number,
): Promise<void> {
  await settled(async () => {
    expect(await readEntries(rig, sessionId)).toHaveLength(count);
  });
}

async function revertFile(
  session: CodexSession,
  path: string,
): Promise<SessionEditsView> {
  return session.rig.call("session/revertEdits", {
    sessionId: session.sessionId,
    path,
    target: { kind: "file" },
  });
}

function scriptCodexTurn(rig: BackendRig, steps: readonly TurnStep[]): void {
  const server = rig.codexContainer.servers.at(-1);
  if (server === undefined) {
    throw new Error("no codex server was spawned");
  }
  server.enqueue(steps);
}

function codexFileChange(
  id: string,
  path: string,
  kind: string,
  diff: string,
): readonly TurnStep[] {
  return [
    itemStarted(fileChangeItem(id, [path], "inProgress", [diff], kind)),
    itemCompleted(fileChangeItem(id, [path], "completed", [diff], kind)),
  ];
}

function codexMovedChange(
  id: string,
  source: string,
  destination: string,
  diff: string,
): readonly TurnStep[] {
  const change = {
    path: source,
    kind: { type: "update", move_path: destination },
    diff,
  };
  return [
    itemStarted({
      type: "fileChange",
      id,
      status: "inProgress",
      changes: [change],
    }),
    itemCompleted({
      type: "fileChange",
      id,
      status: "completed",
      changes: [change],
    }),
  ];
}

async function codexTurn(
  rig: BackendRig,
  sessionId: string,
  text: string,
): Promise<void> {
  await rig.call("session/prompt", { sessionId, text });
  await turnEnded(rig);
}

async function failureOf(task: Promise<unknown>): Promise<unknown> {
  try {
    await task;
    return null;
  } catch (error) {
    return error;
  }
}

it("revert_hunk_undoes_only_that_hunk", async () => {
  const session = await openCodexSession("cw-revert-hunk-");
  const a = join(session.rig.cwd, "a.txt");
  const before = linesWith({});
  const after = linesWith({ 2: "BRAVO", 19: "NINETEEN" });
  await promptWithEdits(session, "edit", [{ path: a, before, after }]);
  await awaitEntries(session.rig, session.sessionId, 1);

  const view = await editsOf(session.rig, session.sessionId);
  expect(hunkCount(patchOf(view))).toBe(2);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const result = await session.rig.call("session/revertEdits", {
    sessionId: session.sessionId,
    path: a,
    target: { kind: "hunk", editKey: edit.editKey, hunkIndex: 0 },
  });

  expect(await readFile(a, "utf8")).toBe(linesWith({ 19: "NINETEEN" }));
  expect(result.files[0]?.edits[0]?.revertedHunks).toEqual([0]);
  const entries = await readEntries(session.rig, session.sessionId);
  expect(entries).toHaveLength(2);
  expect(
    entries.some((entry) => entry.editKey.startsWith(REVERT_KEY_PREFIX)),
  ).toBe(true);
});

it("revert_hunk_conflict_leaves_file", async () => {
  const session = await openSession("cw-revert-conflict-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: linesWith({}), after: linesWith({ 2: "BRAVO" }) },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }
  const userText = "written by the user\n";
  await writeFile(a, userText, "utf8");

  await expect(
    session.rig.call("session/revertEdits", {
      sessionId: session.sessionId,
      path: a,
      target: { kind: "hunk", editKey: edit.editKey, hunkIndex: 0 },
    }),
  ).rejects.toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file changed after the agent's edit",
  });

  expect(await readFile(a, "utf8")).toBe(userText);
  expect(await readEntries(session.rig, session.sessionId)).toHaveLength(1);
  const marked = await editsOf(session.rig, session.sessionId);
  expect(marked.files[0]?.edits[0]?.revertedHunks).toEqual([]);
});

it("revert_refused_during_turn", async () => {
  const session = await openSession("cw-revert-turn-");
  const a = join(session.rig.cwd, "a.txt");
  session.agent.enqueue([HANG]);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text: "hang",
  });
  await settled(async () => {
    expect((await session.rig.session()).turnInFlight).toBe(true);
  });

  await expect(revertFile(session, a)).rejects.toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "Stop the agent before reverting",
  });

  await session.rig.call("session/stop", { sessionId: session.sessionId });
  await expect(
    session.rig.call("session/revertEdits", {
      sessionId: UNKNOWN_SESSION_ID,
      path: a,
      target: { kind: "file" },
    }),
  ).rejects.toMatchObject({
    code: IpcErrorCode.NOT_FOUND,
    message: "Session not found",
  });
});

it("revert_refused_with_open_flow_run", async () => {
  const session = await openSession("cw-revert-flow-");
  const a = join(session.rig.cwd, "a.txt");
  await session.rig.call("session/stop", { sessionId: session.sessionId });
  await writeFlowFiles(session.rig.cwd);
  session.rig.container.scriptNext([HANG]);
  const run = await session.rig.call("flow/start", {
    cwd: session.rig.cwd,
    flowId: "solo",
    task: "hold the run open",
  });

  await expect(revertFile(session, a)).rejects.toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "A flow is running",
  });

  await session.rig.call("flow/stop", { runId: run.runId });
});

it("revert_refused_for_flow_run_edit", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_A, ACCOUNT_B],
    userData: await tempUserData("cw-revert-run-edit-"),
  });
  await writeFlowFiles(rig.cwd);
  await rig.call("session/start", { cwd: rig.cwd, orchestrate: true });
  const agent = agentOf(rig);
  agent.enqueue([{ type: "text", text: "ready" }, END_TURN]);
  const tools = await connectTools(toolEndpointOf(agent));
  clients.push(tools);
  const sessionId = (await rig.session()).id;
  await rig.call("session/prompt", { sessionId, text: "go" });
  await turnEnded(rig);

  const path = join(rig.cwd, "flow.txt");
  const flowToolId = "flow-edit-1";
  rig.container.scriptNext([
    { type: "tool_call", toolCallId: flowToolId, title: "Edit", kind: "edit" },
    {
      type: "tool_call_update",
      toolCallId: flowToolId,
      status: "completed",
      content: [{ type: "diff", path, oldText: "v0\n", newText: "v1\n" }],
    },
    END_TURN,
  ]);
  const run = FlowRunViewSchema.parse(
    await tools.json("start_flow", { flowId: "solo", task: TASK }),
  );
  await settled(async () => {
    const snapshot = await rig.call("sessions/snapshot", {});
    expect(
      snapshot.editedFiles
        .find((entry) => entry.sessionId === sessionId)
        ?.files.some((file) => file.path === path),
    ).toBe(true);
  });

  await rig.call("flow/stop", { runId: run.runId });

  await expect(
    rig.call("session/revertEdits", {
      sessionId,
      path,
      target: {
        kind: "hunk",
        editKey: editKey(run.runId, flowToolId, 0),
        hunkIndex: 0,
      },
    }),
  ).rejects.toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The edit belongs to a flow run",
  });
});

it("revert_file_restores_pre_edit_text", async () => {
  const session = await openCodexSession("cw-revert-file-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "first", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await promptWithEdits(session, "second", [
    { path: a, before: "v1\n", after: "v2\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);

  const result = await revertFile(session, a);

  expect(await readFile(a, "utf8")).toBe("v0\n");
  expect(result.files[0]?.edits.map((edit) => edit.revertedHunks)).toEqual([
    [0],
    [0],
  ]);
  expect(await readEntries(session.rig, session.sessionId)).toHaveLength(3);
});

it("revert_created_file_deletes_refused", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData("cw-revert-created-"),
  });
  const b = join(rig.cwd, "b.txt");
  rig.codexContainer.scriptNext([
    itemStarted(
      fileChangeItem("add-1", [b], "inProgress", ["created\n"], "add"),
    ),
    itemCompleted(
      fileChangeItem("add-1", [b], "completed", ["created\n"], "add"),
    ),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
  });
  const sessionId = (await rig.session()).id;
  await writeFile(b, "created\n", "utf8");
  await codexTurn(rig, sessionId, "create it");
  await awaitEntries(rig, sessionId, 1);

  const failure = await failureOf(
    rig.call("session/revertEdits", {
      sessionId,
      path: b,
      target: { kind: "file" },
    }),
  );

  expect(await exists(b)).toBe(true);
  expect(await readFile(b, "utf8")).toBe("created\n");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_deleted_file_restores_refused", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData("cw-revert-deleted-"),
  });
  const c = join(rig.cwd, "c.txt");
  await writeFile(c, "gone\n", "utf8");
  await rm(c, { force: true });
  rig.codexContainer.scriptNext([
    itemStarted(
      fileChangeItem("del-1", [c], "inProgress", ["gone\n"], "delete"),
    ),
    itemCompleted(
      fileChangeItem("del-1", [c], "completed", ["gone\n"], "delete"),
    ),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
  });
  const sessionId = (await rig.session()).id;
  await rig.call("session/prompt", { sessionId, text: "delete it" });
  await turnEnded(rig);
  await awaitEntries(rig, sessionId, 1);
  expect(await exists(c)).toBe(false);

  const failure = await failureOf(
    rig.call("session/revertEdits", {
      sessionId,
      path: c,
      target: { kind: "file" },
    }),
  );

  expect(await exists(c)).toBe(false);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("rewind_after_revert_restores_before", async () => {
  const session = await openCodexSession("cw-revert-rewind-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "both", [
    { path: a, before: "v0\n", after: "v1\n" },
    { path: a, before: "v1\n", after: "v2\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);
  const view = await editsOf(session.rig, session.sessionId);
  const second = view.files[0]?.edits[1];
  if (second === undefined) {
    throw new Error("the second edit was not recorded");
  }
  const prompt = (await session.rig.session()).prompts[0];
  if (prompt === undefined) {
    throw new Error("the prompt was not recorded");
  }

  await session.rig.call("session/revertEdits", {
    sessionId: session.sessionId,
    path: a,
    target: { kind: "hunk", editKey: second.editKey, hunkIndex: 0 },
  });
  expect(await readFile(a, "utf8")).toBe("v1\n");

  const result = await session.rig.call("session/rewind", {
    sessionId: session.sessionId,
    promptSeq: prompt.seq,
    mode: "files",
    overwrite: [],
  });

  expect(await readFile(a, "utf8")).toBe("v0\n");
  expect(result.report?.restored).toEqual([a]);
  expect(result.report?.skipped).toEqual([]);
});

it("revert_note_prepended_to_next_prompt_once", async () => {
  const session = await openCodexSession("cw-revert-note-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);

  await revertFile(session, a);
  await promptPlain(session, "after the revert");
  const withNote = lastCodexPrompt(session.rig);
  await promptPlain(session, "later");
  const later = lastCodexPrompt(session.rig);

  expect(withNote.startsWith(wholeFileNote(a))).toBe(true);
  expect(withNote).toContain("after the revert");
  expect(later.startsWith(NOTE_HEADER)).toBe(false);
  expect(later).toContain("later");
});

it("revert_refused_when_turn_starts_mid_revert", async () => {
  const session = await openCodexSession("cw-revert-mid-turn-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);

  scriptCodexTurn(session.rig, [{ type: "hang" }]);
  const pending = failureOf(revertFile(session, a));
  const started = failureOf(
    session.rig.call("session/prompt", {
      sessionId: session.sessionId,
      text: "start",
    }),
  );
  await settled(async () => {
    expect((await session.rig.session()).turnInFlight).toBe(true);
  });
  const outcome = await pending;

  expect(await readFile(a, "utf8")).toBe("v1\n");
  expect(outcome).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "Stop the agent before reverting",
  });
  await session.rig.call("session/stop", { sessionId: session.sessionId });
  await started;
});

it("revert_note_kept_when_prompt_busy", async () => {
  const session = await openCodexSession(
    "cw-revert-note-busy-",
    PermissionProfile.ask,
  );
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);

  await revertFile(session, a);
  scriptCodexTurn(session.rig, [
    commandApproval("busy-1", "true"),
    { type: "complete", status: "completed" },
  ]);
  await session.rig.call("session/compact", {
    sessionId: session.sessionId,
  });
  await settled(async () => {
    expect((await session.rig.session()).turnInFlight).toBe(true);
  });
  const pending = await settled(async () => {
    const request = (await session.rig.session()).permissions[0];
    expect(request).toBeDefined();
    return request;
  });
  if (pending === undefined) {
    throw new Error("the compact permission was not recorded");
  }

  await expect(
    session.rig.call("session/prompt", {
      sessionId: session.sessionId,
      text: "rejected",
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.SESSION_BUSY });

  await session.rig.call("permission/answer", {
    sessionId: session.sessionId,
    requestId: pending.requestId,
    optionId: "accept",
  });
  await turnEnded(session.rig);
  await promptCodexPlain(session, "dispatched");

  const last = lastCodexPrompt(session.rig);
  expect(last.startsWith(wholeFileNote(a))).toBe(true);
  expect(last).toContain("dispatched");
});

it("revert_hunk_never_applies_at_another_block", async () => {
  const session = await openSession("cw-revert-block-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    {
      path: a,
      before: twoBlocks("toBe(2)", "toBe(9)"),
      after: twoBlocks("toBe(2)", "toBe(2)"),
    },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }
  const userText = twoBlocks("toBe(2)", "toBe(5)");
  await writeFile(a, userText, "utf8");

  const outcome = await failureOf(
    session.rig.call("session/revertEdits", {
      sessionId: session.sessionId,
      path: a,
      target: { kind: "hunk", editKey: edit.editKey, hunkIndex: 0 },
    }),
  );

  expect(await readFile(a, "utf8")).toBe(userText);
  expect(outcome).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file changed after the agent's edit",
  });
});

it("revert_hunk_after_a_later_edit_above", async () => {
  const session = await openCodexSession("cw-revert-later-above-");
  const a = join(session.rig.cwd, "a.txt");
  const before = linesWith({});
  await promptWithEdits(session, "edit", [
    { path: a, before, after: linesWith({ 20: "line 20 edited" }) },
  ]);
  const edited = linesWith({ 20: "line 20 edited" });
  await promptWithEdits(session, "prepend", [
    { path: a, before: edited, after: `new0\nnew1\n${edited}` },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);
  const view = await editsOf(session.rig, session.sessionId);
  const first = view.files[0]?.edits[0];
  if (first === undefined) {
    throw new Error("the edit was not recorded");
  }

  await session.rig.call("session/revertEdits", {
    sessionId: session.sessionId,
    path: a,
    target: { kind: "hunk", editKey: first.editKey, hunkIndex: 0 },
  });

  expect(await readFile(a, "utf8")).toBe(`new0\nnew1\n${before}`);
});

it("revert_file_after_delete_reverts_older_edits_refused", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData("cw-revert-after-delete-"),
  });
  const a = join(rig.cwd, "a.txt");
  await writeFile(a, "A\n", "utf8");
  rig.codexContainer.scriptNext([
    ...codexFileChange("e1", a, "update", "@@ -1 +1 @@\n-A\n+B"),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
  });
  const sessionId = (await rig.session()).id;
  await writeFile(a, "B\n", "utf8");
  await codexTurn(rig, sessionId, "edit it");
  await awaitEntries(rig, sessionId, 1);

  await rm(a, { force: true });
  scriptCodexTurn(rig, [
    ...codexFileChange("d1", a, "delete", "B\n"),
    { type: "complete", status: "completed" },
  ]);
  await codexTurn(rig, sessionId, "delete it");
  await awaitEntries(rig, sessionId, 2);

  const failure = await failureOf(
    rig.call("session/revertEdits", {
      sessionId,
      path: a,
      target: { kind: "file" },
    }),
  );

  expect(await exists(a)).toBe(false);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

interface CreatedFileInFlow {
  readonly rig: BackendRig;
  readonly path: string;
  readonly sessionId: string;
}

async function createdFileInFlow(): Promise<CreatedFileInFlow> {
  const rig = await openRig({
    accounts: [ACCOUNT_A, ACCOUNT_B],
    userData: await tempUserData("cw-revert-created-flow-"),
  });
  await writeFlowFiles(rig.cwd);
  await rig.call("session/start", { cwd: rig.cwd, orchestrate: true });
  const agent = agentOf(rig);
  agent.enqueue([{ type: "text", text: "ready" }, END_TURN]);
  const tools = await connectTools(toolEndpointOf(agent));
  clients.push(tools);
  const sessionId = (await rig.session()).id;
  await rig.call("session/prompt", { sessionId, text: "go" });
  await turnEnded(rig);

  const path = join(rig.cwd, "shared.txt");
  await writeFile(path, "created\n", "utf8");
  agent.enqueue([
    {
      type: "tool_call",
      toolCallId: "main-create",
      title: "Edit",
      kind: "edit",
    },
    {
      type: "tool_call_update",
      toolCallId: "main-create",
      status: "completed",
      content: [{ type: "diff", path, newText: "created\n" }],
    },
    END_TURN,
  ]);
  await rig.call("session/prompt", { sessionId, text: "create it" });
  await turnEnded(rig);
  await awaitEntries(rig, sessionId, 1);

  await writeFile(path, "created v2\n", "utf8");
  rig.container.scriptNext([
    { type: "tool_call", toolCallId: "flow-edit", title: "Edit", kind: "edit" },
    {
      type: "tool_call_update",
      toolCallId: "flow-edit",
      status: "completed",
      content: [
        { type: "diff", path, oldText: "created\n", newText: "created v2\n" },
      ],
    },
    END_TURN,
  ]);
  const run = FlowRunViewSchema.parse(
    await tools.json("start_flow", { flowId: "solo", task: TASK }),
  );
  await settled(async () => {
    expect(await readEntries(rig, sessionId)).toHaveLength(2);
  });
  await rig.call("flow/stop", { runId: run.runId });
  return { rig, path, sessionId };
}

it("revert_created_file_keeps_flow_run_work", async () => {
  const { rig, path, sessionId } = await createdFileInFlow();

  const outcome = await failureOf(
    rig.call("session/revertEdits", {
      sessionId,
      path,
      target: { kind: "file" },
    }),
  );

  expect(await exists(path)).toBe(true);
  expect(await readFile(path, "utf8")).toBe("created v2\n");
  expect(outcome).toMatchObject({ code: IpcErrorCode.CONFLICT });
});

it("revert_resolves_view_path_against_session_cwd", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData("cw-revert-relative-"),
  });
  const a = join(rig.cwd, "rel.txt");
  await writeFile(a, "v0\n", "utf8");
  rig.codexContainer.scriptNext([
    ...codexFileChange("e1", "rel.txt", "update", "@@ -1 +1 @@\n-v0\n+v1"),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
  });
  const sessionId = (await rig.session()).id;
  await writeFile(a, "v1\n", "utf8");
  await codexTurn(rig, sessionId, "edit it");
  await awaitEntries(rig, sessionId, 1);
  const view = await editsOf(rig, sessionId);
  expect(view.files[0]?.path).toBe("rel.txt");

  await rig.call("session/revertEdits", {
    sessionId,
    path: "rel.txt",
    target: { kind: "file" },
  });

  expect(await readFile(a, "utf8")).toBe("v0\n");
});

it("revert_note_survives_failed_prompt", async () => {
  const session = await openCodexSession("cw-revert-note-failed-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  await revertFile(session, a);

  scriptCodexTurn(session.rig, [
    { type: "fail", codexErrorInfo: "other", message: "send failed" },
  ]);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text: "first",
  });
  await settled(async () => {
    expect((await session.rig.session()).lastTurn).toMatchObject({
      kind: "failed",
    });
  });

  await promptPlain(session, "second");
  const last = lastCodexPrompt(session.rig);

  expect(last.startsWith(wholeFileNote(a))).toBe(true);
  expect(last).toContain("second");
});

it("rewind_clears_revert_marks", async () => {
  const session = await openCodexSession("cw-revert-rewind-marks-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "both", [
    { path: a, before: "v0\n", after: "v1\n" },
    { path: a, before: "v1\n", after: "v2\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);
  const view = await editsOf(session.rig, session.sessionId);
  const second = view.files[0]?.edits[1];
  if (second === undefined) {
    throw new Error("the second edit was not recorded");
  }
  const prompt = (await session.rig.session()).prompts[0];
  if (prompt === undefined) {
    throw new Error("the prompt was not recorded");
  }
  await session.rig.call("session/revertEdits", {
    sessionId: session.sessionId,
    path: a,
    target: { kind: "hunk", editKey: second.editKey, hunkIndex: 0 },
  });
  const marked = await editsOf(session.rig, session.sessionId);
  expect(marked.files[0]?.edits[1]?.revertedHunks).toEqual([0]);

  await session.rig.call("session/rewind", {
    sessionId: session.sessionId,
    promptSeq: prompt.seq,
    mode: "files",
    overwrite: [],
  });

  const cleared = await editsOf(session.rig, session.sessionId);
  expect(cleared.files[0]?.edits.map((edit) => edit.revertedHunks)).toEqual([
    [],
    [],
  ]);
});

it("revert_refuses_when_nothing_is_pending", async () => {
  const session = await openCodexSession("cw-revert-nothing-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  await revertFile(session, a);

  const outcome = await failureOf(revertFile(session, a));

  expect(await readFile(a, "utf8")).toBe("v0\n");
  expect(outcome).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "Nothing left to revert",
  });
});

interface SnippetSpec {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
  readonly fileAfter: string;
}

async function promptWithSnippet(
  session: LiveSession,
  text: string,
  snippet: SnippetSpec,
): Promise<void> {
  await writeFile(snippet.path, snippet.fileAfter, "utf8");
  toolCounter += 1;
  const toolCallId = `edit-${String(toolCounter)}`;
  session.agent.enqueue([
    { type: "tool_call", toolCallId, title: "Edit", kind: "edit" },
    {
      type: "tool_call_update",
      toolCallId,
      status: "completed",
      content: [
        {
          type: "diff",
          path: snippet.path,
          oldText: snippet.oldText,
          newText: snippet.newText,
        },
      ],
    },
    END_TURN,
  ]);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text,
  });
  await turnEnded(session.rig);
}

it("revert_hunk_at_last_line_without_newline", async () => {
  const session = await openCodexSession("cw-revert-no-newline-");
  const a = join(session.rig.cwd, "a.txt");
  const before = "alpha\nbeta\ngamma";
  const after = "alpha\nbeta\nGAMMA";
  await promptCodexEdits(session, "edit", [{ path: a, before, after }]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  await hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 });

  expect(await readFile(a, "utf8")).toBe(before);
});

it("revert_file_without_trailing_newline", async () => {
  const session = await openCodexSession("cw-revert-file-no-newline-");
  const a = join(session.rig.cwd, "a.txt");
  const before = "alpha\nbeta\ngamma";
  const after = "alpha\nbeta\nGAMMA";
  await promptCodexEdits(session, "edit", [{ path: a, before, after }]);
  await awaitEntries(session.rig, session.sessionId, 1);

  await revertFile(session, a);

  expect(await readFile(a, "utf8")).toBe(before);
});

it("revert_hunk_restores_trailing_newline_of_emptied_file", async () => {
  const session = await openCodexSession("cw-revert-e5-");
  const a = join(session.rig.cwd, "a.txt");
  await promptCodexEdits(session, "empty", [
    { path: a, before: "a\nb\n", after: "" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  await hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 });

  expect(await readFile(a, "utf8")).toBe("a\nb\n");
});

function insertLines(count: number, prefix: string): readonly string[] {
  return Array.from(
    { length: count },
    (_, index) => `${prefix}${String(index + 1)}\n`,
  );
}

const BLOCK_OLD = ["fn start\n", "  return 1;\n", "fn end\n"];
const BLOCK_NEW = ["fn start\n", "  return 2;\n", "fn end\n"];

it("revert_hunk_maps_through_later_insert_and_duplicate", async () => {
  const session = await openCodexSession("cw-revert-duplicate-");
  const a = join(session.rig.cwd, "a.txt");
  const head = insertLines(16, "l");
  const tail = insertLines(10, "m");
  const before = [...head, ...BLOCK_OLD, ...tail].join("");
  const edited = [...head, ...BLOCK_NEW, ...tail].join("");
  await promptWithEdits(session, "edit", [{ path: a, before, after: edited }]);
  const inserted = insertLines(20, "n");
  const duplicated = [
    ...inserted,
    ...head,
    ...BLOCK_NEW,
    ...tail,
    ...BLOCK_NEW,
  ].join("");
  await promptWithEdits(session, "later", [
    { path: a, before: edited, after: duplicated },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);
  const view = await editsOf(session.rig, session.sessionId);
  const first = view.files[0]?.edits[0];
  if (first === undefined) {
    throw new Error("the first edit was not recorded");
  }

  const failure = await failureOf(
    session.rig.call("session/revertEdits", {
      sessionId: session.sessionId,
      path: a,
      target: { kind: "hunk", editKey: first.editKey, hunkIndex: 0 },
    }),
  );

  expect(await readFile(a, "utf8")).toBe(
    [...inserted, ...head, ...BLOCK_OLD, ...tail, ...BLOCK_NEW].join(""),
  );
  expect(failure).toBeNull();
});

it("revert_hunk_later_edit_below_and_above", async () => {
  const session = await openCodexSession("cw-revert-above-below-");
  const a = join(session.rig.cwd, "a.txt");
  const before = insertLines(60, "l").join("");
  const edited = before.replace("l15\n", "l15-e\n");
  await promptWithEdits(session, "edit", [{ path: a, before, after: edited }]);
  const above = insertLines(40, "a").join("");
  const laterText = `${above}${edited.replace("l50\n", "b1\nb2\nb3\n")}`;
  await promptWithEdits(session, "later", [
    { path: a, before: edited, after: laterText },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);
  const view = await editsOf(session.rig, session.sessionId);
  const first = view.files[0]?.edits[0];
  if (first === undefined) {
    throw new Error("the first edit was not recorded");
  }

  const failure = await failureOf(
    session.rig.call("session/revertEdits", {
      sessionId: session.sessionId,
      path: a,
      target: { kind: "hunk", editKey: first.editKey, hunkIndex: 0 },
    }),
  );

  expect(await readFile(a, "utf8")).toBe(
    `${above}${before.replace("l50\n", "b1\nb2\nb3\n")}`,
  );
  expect(failure).toBeNull();
});

it("revert_file_after_partial_hunk_revert_of_newer_edit", async () => {
  const session = await openCodexSession("cw-revert-partial-");
  const a = join(session.rig.cwd, "a.txt");
  const before = insertLines(20, "l").join("");
  const afterFirst = before.replace("l20\n", "l20-e\n");
  await promptWithEdits(session, "edit", [
    { path: a, before, after: afterFirst },
  ]);
  const afterSecond = afterFirst
    .replace("l3\n", "f3a\nf3b\nf3c\n")
    .replace("l12\n", "f12a\nf12b\nf12c\n");
  await promptWithEdits(session, "newer", [
    { path: a, before: afterFirst, after: afterSecond },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);
  const view = await editsOf(session.rig, session.sessionId);
  const second = view.files[0]?.edits[1];
  if (second === undefined) {
    throw new Error("the second edit was not recorded");
  }
  await session.rig.call("session/revertEdits", {
    sessionId: session.sessionId,
    path: a,
    target: { kind: "hunk", editKey: second.editKey, hunkIndex: 1 },
  });

  const failure = await failureOf(revertFile(session, a));

  expect(await readFile(a, "utf8")).toBe(before);
  expect(failure).toBeNull();
});

it("rewind_keeps_marks_of_earlier_prompt_reverts", async () => {
  const session = await openCodexSession("cw-revert-earlier-marks-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "first", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  await revertFile(session, a);
  await promptWithEdits(session, "second", [
    { path: a, before: "v0\n", after: "v2\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 3);
  const prompts = (await session.rig.session()).prompts;
  const cut = prompts[1];
  if (cut === undefined) {
    throw new Error("the second prompt was not recorded");
  }

  await session.rig.call("session/rewind", {
    sessionId: session.sessionId,
    promptSeq: cut.seq,
    mode: "files",
    overwrite: [],
  });

  const view = await editsOf(session.rig, session.sessionId);
  const first = view.files[0]?.edits[0];
  expect(await readFile(a, "utf8")).toBe("v0\n");
  expect(first?.revertedHunks).toEqual([0]);
});

function hunkRevert(
  session: CodexSession,
  path: string,
  target: { readonly editKey: string; readonly hunkIndex: number },
): Promise<unknown> {
  return session.rig.call("session/revertEdits", {
    sessionId: session.sessionId,
    path,
    target: { kind: "hunk", ...target },
  });
}

function numberedLines(count: number): string {
  return insertLines(count, "l").join("");
}

it("whole_file_after_hunk_revert_keeps_reverted_edit_reverted", async () => {
  const session = await openCodexSession("cw-revert-e1-");
  const a = join(session.rig.cwd, "a.txt");
  const before = numberedLines(20);
  const afterFirst = before.replace("l2\n", "l2-a\n");
  await promptWithEdits(session, "first", [
    { path: a, before, after: afterFirst },
  ]);
  const afterSecond = afterFirst.replace("l18\n", "l18-b\n");
  await promptWithEdits(session, "second", [
    { path: a, before: afterFirst, after: afterSecond },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);
  const view = await editsOf(session.rig, session.sessionId);
  const first = view.files[0]?.edits[0];
  if (first === undefined) {
    throw new Error("the first edit was not recorded");
  }
  await hunkRevert(session, a, { editKey: first.editKey, hunkIndex: 0 });

  await revertFile(session, a);

  expect(await readFile(a, "utf8")).toBe(before);
});

it("whole_file_keeps_user_change_between_edits", async () => {
  const session = await openCodexSession("cw-revert-e2-");
  const a = join(session.rig.cwd, "a.txt");
  const before = numberedLines(20);
  const afterFirst = before.replace("l2\n", "l2-a\n");
  await promptWithEdits(session, "first", [
    { path: a, before, after: afterFirst },
  ]);
  const userText = afterFirst.replace("l10\n", "l10-user\n");
  await writeFile(a, userText, "utf8");
  const afterSecond = userText.replace("l18\n", "l18-b\n");
  await promptWithEdits(session, "second", [
    { path: a, before: userText, after: afterSecond },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);

  await revertFile(session, a);

  expect(await readFile(a, "utf8")).toBe(before.replace("l10\n", "l10-user\n"));
});

it("whole_file_refuses_a_user_change_inside_an_edit", async () => {
  const session = await openCodexSession("cw-revert-e2-overlap-");
  const a = join(session.rig.cwd, "a.txt");
  const before = numberedLines(20);
  const afterFirst = before.replace("l2\n", "l2-a\n");
  await promptWithEdits(session, "first", [
    { path: a, before, after: afterFirst },
  ]);
  const userText = afterFirst.replace("l2-a\n", "l2-user\n");
  await writeFile(a, userText, "utf8");
  const afterSecond = userText.replace("l18\n", "l18-b\n");
  await promptWithEdits(session, "second", [
    { path: a, before: userText, after: afterSecond },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);

  const failure = await failureOf(revertFile(session, a));

  expect(await readFile(a, "utf8")).toBe(afterSecond);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file changed after the agent's edit",
  });
});

it("revert_refuses_a_snippet_edit_that_emptied_the_file", async () => {
  const session = await openSession("cw-revert-e5-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithSnippet(session, "empty", {
    path: a,
    oldText: "a\nb\n",
    newText: "",
    fileAfter: "",
  });
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const failure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );

  expect(await readFile(a, "utf8")).toBe("");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("rewind_of_whole_file_revert_keeps_earlier_hunk_marks", async () => {
  const session = await openCodexSession("cw-revert-e6-");
  const a = join(session.rig.cwd, "a.txt");
  const before = numberedLines(20);
  const afterFirst = before
    .replace("l2\n", "l2-a\n")
    .replace("l18\n", "l18-b\n");
  await promptWithEdits(session, "first", [
    { path: a, before, after: afterFirst },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }
  await hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 });
  await promptPlain(session, "second");
  await revertFile(session, a);
  const prompts = (await session.rig.session()).prompts;
  const cut = prompts[1];
  if (cut === undefined) {
    throw new Error("the second prompt was not recorded");
  }

  await session.rig.call("session/rewind", {
    sessionId: session.sessionId,
    promptSeq: cut.seq,
    mode: "files",
    overwrite: [],
  });

  const cleared = await editsOf(session.rig, session.sessionId);
  expect(cleared.files[0]?.edits[0]?.revertedHunks).toEqual([0]);
});

it("restart_republishes_positioned_diffs", async () => {
  const session = await openCodexSession("cw-revert-restart-");
  const a = join(session.rig.cwd, "a.txt");
  const before = numberedLines(20);
  const after = before.replace("l2\n", "l2-a\n");
  await promptCodexEdits(session, "edit", [{ path: a, before, after }]);
  await awaitEntries(session.rig, session.sessionId, 1);
  await session.rig.call("session/stop", { sessionId: session.sessionId });
  await session.rig.call("session/close", { sessionId: session.sessionId });

  await session.rig.call("session/resume", { sessionId: session.sessionId });

  const patch = await settled(async () => {
    const view = await editsOf(session.rig, session.sessionId);
    const edit = view.files[0]?.edits[0];
    if (edit === undefined || !("patch" in edit.diff)) {
      throw new Error("the resumed edit carries no patch");
    }
    expect(edit.diff.patch.startsWith("@@ -1,5 +1,5 @@")).toBe(true);
    return edit.diff.patch;
  });

  expect(patch).not.toContain("@@ -1,1 +1,1 @@");
});

const BINARY_CONTENT = Buffer.from([0, 0, 1, 2, 255]);

function largeText(marker: string): string {
  return `${Array.from(
    { length: 1200 },
    (_, index) => `${marker} ${String(index)} ${"z".repeat(80)}`,
  ).join("\n")}\n`;
}

it("revert_refuses_binary_current_file", async () => {
  const session = await openCodexSession("cw-revert-binary-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  await writeFile(a, BINARY_CONTENT);

  const failure = await failureOf(revertFile(session, a));

  expect(await exists(a)).toBe(true);
  expect(await readFile(a)).toEqual(BINARY_CONTENT);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file is not a text file",
  });
});

it("revert_refuses_too_large_current_file", async () => {
  const session = await openCodexSession("cw-revert-too-large-");
  const a = join(session.rig.cwd, "a.txt");
  await promptWithEdits(session, "edit", [
    { path: a, before: "v0\n", after: "v1\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const huge = "x".repeat(DIFF_MAX_FILE_BYTES + 1);
  await writeFile(a, huge, "utf8");
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const failure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );

  expect((await stat(a)).size).toBe(Buffer.byteLength(huge));
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file is not a text file",
  });
});

it("revert_file_with_oversized_edit_refuses_after_a_user_change", async () => {
  const session = await openCodexSession("cw-revert-oversized-user-");
  const a = join(session.rig.cwd, "a.txt");
  const created = largeText("a");
  await promptWithEdits(session, "create", [
    { path: a, before: null, after: created },
  ]);
  const userText = created.replace("a 7 ", "user 7 ");
  await writeFile(a, userText, "utf8");
  const edited = userText.replace("a 5 ", "A 5 ");
  await promptWithEdits(session, "edit", [
    { path: a, before: userText, after: edited },
  ]);
  await awaitEntries(session.rig, session.sessionId, 2);

  const failure = await failureOf(revertFile(session, a));

  expect(await readFile(a, "utf8")).toBe(edited);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file changed after the agent's edit",
  });
});

it("revert_refused_for_claude_write_over_existing_file", async () => {
  const session = await openSession("cw-revert-write-over-");
  const a = join(session.rig.cwd, "a.txt");
  await writeFile(a, "user content\n", "utf8");
  await promptWithEdits(session, "write", [
    { path: a, before: null, after: "agent content\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const hunkFailure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );
  const fileFailure = await failureOf(revertFile(session, a));

  expect(await exists(a)).toBe(true);
  expect(await readFile(a, "utf8")).toBe("agent content\n");
  expect(edit.revertable).toBe(false);
  expect(hunkFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
  expect(fileFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_refused_for_claude_empty_old_string_edit_on_existing_file", async () => {
  const session = await openSession("cw-revert-empty-old-");
  const a = join(session.rig.cwd, "a.txt");
  await writeFile(a, "  \n", "utf8");
  await promptWithEdits(session, "edit", [
    { path: a, before: null, after: "agent content\n" },
  ]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const hunkFailure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );
  const fileFailure = await failureOf(revertFile(session, a));

  expect(await exists(a)).toBe(true);
  expect(await readFile(a, "utf8")).toBe("agent content\n");
  expect(edit.revertable).toBe(false);
  expect(hunkFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
  expect(fileFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("late_read_correction_never_raises_exactness", async () => {
  const session = await openSession("cw-revert-late-read-raise-");
  const a = join(session.rig.cwd, "a.txt");
  await writeFile(a, "user\n", "utf8");
  const final = "agent two\n";
  await writeFile(a, final, "utf8");
  session.agent.enqueue([
    { type: "tool_call", toolCallId: "write-1", title: "Write", kind: "edit" },
    {
      type: "tool_call_update",
      toolCallId: "write-1",
      status: "completed",
      content: [{ type: "diff", path: a, newText: "agent\n" }],
    },
    { type: "tool_call", toolCallId: "edit-1", title: "Edit", kind: "edit" },
    {
      type: "tool_call_update",
      toolCallId: "edit-1",
      status: "completed",
      content: [{ type: "diff", path: a, oldText: "agent\n", newText: final }],
    },
    END_TURN,
  ]);
  await session.rig.call("session/prompt", {
    sessionId: session.sessionId,
    text: "write then edit",
  });
  await turnEnded(session.rig);
  await awaitEntries(session.rig, session.sessionId, 2);
  const entries = await readEntries(session.rig, session.sessionId);
  const first = entries[0];
  const second = entries[1];
  if (first === undefined || second === undefined) {
    throw new Error("the edits were not recorded");
  }
  expect(second.lateReadOf).toBe(first.editKey);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[1];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const hunkFailure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );
  const fileFailure = await failureOf(revertFile(session, a));

  expect(await readFile(a, "utf8")).toBe(final);
  expect(hunkFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
  expect(fileFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_refused_for_claude_edit_with_curly_quotes", async () => {
  const session = await openSession("cw-revert-curly-");
  const a = join(session.rig.cwd, "a.txt");
  const fileAfter = "say hello now\n";
  await promptWithSnippet(session, "edit", {
    path: a,
    oldText: '"hi"',
    newText: "hello",
    fileAfter,
  });
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const failure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );

  expect(await readFile(a, "utf8")).toBe(fileAfter);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_refused_for_claude_edit_in_crlf_file", async () => {
  const session = await openSession("cw-revert-crlf-");
  const a = join(session.rig.cwd, "a.txt");
  const fileAfter = "a\r\nfoo\r\nb\r\n";
  await promptWithSnippet(session, "edit", {
    path: a,
    oldText: "x\ny",
    newText: "foo",
    fileAfter,
  });
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const failure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );

  expect(await readFile(a, "utf8")).toBe(fileAfter);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_refused_for_codex_add_file_over_existing_file", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData("cw-revert-codex-add-existing-"),
  });
  const a = join(rig.cwd, "a.txt");
  await writeFile(a, "user content\n", "utf8");
  rig.codexContainer.scriptNext([
    itemStarted(
      fileChangeItem("add-1", [a], "inProgress", ["agent content\n"], "add"),
    ),
    itemCompleted(
      fileChangeItem("add-1", [a], "completed", ["agent content\n"], "add"),
    ),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
  });
  const sessionId = (await rig.session()).id;
  await writeFile(a, "agent content\n", "utf8");
  await codexTurn(rig, sessionId, "add it");
  await awaitEntries(rig, sessionId, 1);

  const failure = await failureOf(
    rig.call("session/revertEdits", {
      sessionId,
      path: a,
      target: { kind: "file" },
    }),
  );

  expect(await exists(a)).toBe(true);
  expect(await readFile(a, "utf8")).toBe("agent content\n");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_never_deletes_a_file", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData("cw-revert-never-deletes-"),
  });
  const a = join(rig.cwd, "new.txt");
  rig.codexContainer.scriptNext([
    itemStarted(fileChangeItem("add-1", [a], "inProgress", ["agent\n"], "add")),
    itemCompleted(
      fileChangeItem("add-1", [a], "completed", ["agent\n"], "add"),
    ),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
  });
  const sessionId = (await rig.session()).id;
  await writeFile(a, "agent\n", "utf8");
  await codexTurn(rig, sessionId, "create it");
  await awaitEntries(rig, sessionId, 1);

  const failure = await failureOf(
    rig.call("session/revertEdits", {
      sessionId,
      path: a,
      target: { kind: "file" },
    }),
  );

  expect(await exists(a)).toBe(true);
  expect(await readFile(a, "utf8")).toBe("agent\n");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_refused_for_claude_positioned_edit", async () => {
  const session = await openSession("cw-revert-positioned-refused-");
  const a = join(session.rig.cwd, "a.txt");
  const before = "one\ntwo\nthree\n";
  const after = "one\nTWO\nthree\n";
  await promptWithEdits(session, "edit", [{ path: a, before, after }]);
  await awaitEntries(session.rig, session.sessionId, 1);
  const view = await editsOf(session.rig, session.sessionId);
  const edit = view.files[0]?.edits[0];
  if (edit === undefined) {
    throw new Error("the edit was not recorded");
  }

  const hunkFailure = await failureOf(
    hunkRevert(session, a, { editKey: edit.editKey, hunkIndex: 0 }),
  );
  const fileFailure = await failureOf(revertFile(session, a));

  expect(await readFile(a, "utf8")).toBe(after);
  expect(edit.revertable).toBe(false);
  expect(hunkFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
  expect(fileFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});

it("revert_refused_for_codex_moved_update", async () => {
  const rig = await openRig({
    accounts: [ACCOUNT_CODEX_A],
    userData: await tempUserData("cw-revert-codex-move-"),
  });
  const source = join(rig.cwd, "old.ts");
  const destination = join(rig.cwd, "renamed.ts");
  await writeFile(source, "old line\nkeep\n", "utf8");
  rig.codexContainer.scriptNext([
    ...codexMovedChange(
      "move-1",
      source,
      destination,
      "@@ -1,2 +1,2 @@\n-old line\n+new line\n keep\n",
    ),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: ProviderId.codex,
  });
  const session = { rig, sessionId: (await rig.session()).id };
  await rm(source, { force: true });
  await writeFile(destination, "new line\nkeep\n", "utf8");
  await codexTurn(rig, session.sessionId, "move it");
  await awaitEntries(rig, session.sessionId, 2);
  const view = await editsOf(rig, session.sessionId);
  const edit = view.files.find((file) => file.path === destination)?.edits[0];
  const sourceFile = view.files.find((file) => file.path === source);
  if (edit === undefined) {
    throw new Error("the destination edit was not recorded");
  }
  if (sourceFile === undefined) {
    throw new Error("the source edit was not recorded");
  }

  const hunkFailure = await failureOf(
    hunkRevert(session, destination, {
      editKey: edit.editKey,
      hunkIndex: 0,
    }),
  );
  const fileFailure = await failureOf(revertFile(session, destination));

  expect(await exists(source)).toBe(false);
  expect(await readFile(destination, "utf8")).toBe("new line\nkeep\n");
  expect(sourceFile.change).toBe("deleted");
  expect(sourceFile.edits[0]?.revertable).toBe(false);
  expect(hunkFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
  expect(fileFailure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message:
      "Cannot revert safely because the exact prior file state is unknown.",
  });
});
