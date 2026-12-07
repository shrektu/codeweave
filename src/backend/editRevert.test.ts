import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { fakeSessions } from "../../tests/fakes/fakeSessions";
import { RewindMode } from "../domain/checkpoints";
import { FileChange, type FileDiff } from "../domain/events";
import { PermissionProfile, ProviderId } from "../domain/types";
import { emptyUsageLedger } from "../domain/usageLedger";
import { IpcErrorCode } from "../shared/protocol";
import type { SessionView, ToolCallView } from "../shared/views";

import { DIFF_MAX_FILE_BYTES } from "./constants";
import type { BlobRef } from "./checkpointPlan";
import {
  createCheckpointStore,
  type CheckpointEdit,
  type CheckpointStore,
} from "./checkpointStore";
import {
  createEditedFilesTracker,
  editKey,
  type EditedFilesTracker,
} from "./editedFiles";
import {
  createEditRevertService,
  revertNote,
  type EditRevertService,
} from "./editRevert";
import { computeFileDiff } from "./fileDiff";
import {
  isMissingError,
  readStampedSnapshot,
  SnapshotKind,
  type FileSnapshot,
} from "./fileSnapshot";
import { KeyedMutex } from "./keyedMutex";
import { createRewindService } from "./rewind";
import type { SessionService } from "./session";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const FLOW_RUN = "run-1";
const MAX_SESSION_BYTES = 1024 * 1024;
const NOTE_HEADER =
  "Codeweave: since your last turn the user reverted some of your edits. " +
  "Re-read these files before relying on their content:";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

interface Fixture {
  readonly cwd: string;
  readonly store: CheckpointStore;
  readonly tracker: EditedFilesTracker;
  readonly service: EditRevertService;
  readonly notes: string[];
  readonly turn: { inFlight: boolean };
  readonly mutex: KeyedMutex;
  readonly session: SessionService;
  entriesEntered(): Promise<undefined>;
  releaseEntries(): void;
}

function makeView(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: SESSION_ID,
    createdAt: 0,
    cwd: "/repo",
    explicitFolder: true,
    provider: ProviderId.claude,
    profile: PermissionProfile.acceptEdits,
    phase: { phase: "running", accountId: "acc-1" },
    activeAccountId: "acc-1",
    activeProvider: ProviderId.claude,
    messages: [],
    toolCalls: [],
    permissions: [],
    limits: [],
    lastTurn: null,
    turnInFlight: false,
    flowRef: null,
    currentModel: null,
    contextUsage: null,
    usage: emptyUsageLedger(),
    turns: [],
    orchestrate: false,
    imageInput: true,
    canCompact: false,
    taskLists: [],
    taskListSupport: true,
    prompts: [],
    ...overrides,
  };
}

interface GateControl {
  readonly entered: () => Promise<undefined>;
  readonly release: () => void;
}

function checkpointDeps(
  store: CheckpointStore,
  gated: boolean,
): [Pick<CheckpointStore, "entries" | "readBlob" | "record">, GateControl] {
  const entered = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();
  const deps = {
    entries: async (sessionId: string) => {
      if (gated) {
        entered.resolve(undefined);
        await gate.promise;
      }
      return store.entries(sessionId);
    },
    readBlob: (sessionId: string, ref: BlobRef) =>
      store.readBlob(sessionId, ref),
    record: (sessionId: string, edit: CheckpointEdit) =>
      store.record(sessionId, edit),
  };
  return [
    deps,
    {
      entered: () => entered.promise,
      release: () => {
        gate.resolve(undefined);
      },
    },
  ];
}

async function setUp(
  options: {
    readonly gateEntries?: boolean;
    readonly mutex?: KeyedMutex;
  } = {},
): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "cw-revert-unit-"));
  tempDirs.push(dir);
  const cwd = join(dir, "work");
  await mkdir(cwd, { recursive: true });
  const store = createCheckpointStore({
    dir: join(dir, "checkpoints"),
    maxSessionBytes: MAX_SESSION_BYTES,
    protectedPaths: () => Promise.resolve([]),
  });
  const tracker = createEditedFilesTracker({
    ownerOf: (runId) => (runId === FLOW_RUN ? SESSION_ID : null),
    publish: () => undefined,
  });
  const notes: string[] = [];
  const turn = { inFlight: false };
  const mutex = options.mutex ?? new KeyedMutex();
  const [checkpoints, gate] = checkpointDeps(
    store,
    options.gateEntries === true,
  );
  const session = fakeSessions({
    view: () => makeView({ cwd, turnInFlight: turn.inFlight }),
    queuePromptNote: (note) => {
      notes.push(note);
    },
  });
  const service = createEditRevertService(
    {
      sessions: {
        main: (sessionId) => (sessionId === SESSION_ID ? session : null),
      },
      checkpoints,
      editedFiles: tracker,
      hasOpenFlowRuns: () => false,
      protectedPaths: () => Promise.resolve([]),
    },
    mutex,
  );
  return {
    cwd,
    store,
    tracker,
    service,
    notes,
    turn,
    mutex,
    session,
    entriesEntered: gate.entered,
    releaseEntries: gate.release,
  };
}

function snapshotOf(text: string | null): FileSnapshot {
  return text === null
    ? { kind: SnapshotKind.missing }
    : { kind: SnapshotKind.text, text };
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

async function recordEdit(
  fixture: Fixture,
  input: {
    readonly editKey: string;
    readonly promptSeq: number;
    readonly path: string;
    readonly before: string | null;
    readonly after: string | null;
  },
): Promise<FileDiff> {
  if (input.after === null) {
    await rm(input.path, { force: true });
  } else {
    await writeFile(input.path, input.after, "utf8");
  }
  const computed = computeFileDiff(
    input.path,
    snapshotOf(input.before),
    snapshotOf(input.after),
  );
  if (computed === null) {
    throw new Error("no diff was produced");
  }
  const diff: FileDiff =
    computed.change === FileChange.modified && "patch" in computed
      ? { ...computed, oldSideVerified: true }
      : computed;
  await fixture.store.record(SESSION_ID, {
    editKey: input.editKey,
    promptSeq: input.promptSeq,
    diff,
    after: readStampedSnapshot(input.path),
  });
  return diff;
}

function toolCall(toolCallId: string, diff: FileDiff): ToolCallView {
  return {
    toolCallId,
    title: "Edit",
    kind: "edit",
    status: "completed",
    diffs: [diff],
    seq: 1,
  };
}

function observeMainEdits(fixture: Fixture, calls: ToolCallView[]): void {
  fixture.tracker.observeMain(
    makeView({ id: SESSION_ID, cwd: fixture.cwd, toolCalls: calls }),
  );
}

function observeRunEdit(
  fixture: Fixture,
  toolCallId: string,
  diff: FileDiff,
): void {
  fixture.tracker.observeRun(
    FLOW_RUN,
    makeView({
      id: "run-session",
      cwd: fixture.cwd,
      flowRef: { flowId: "flow-1", nodeId: "implementer" },
      toolCalls: [toolCall(toolCallId, diff)],
    }),
  );
}

function revertFile(fixture: Fixture, path: string): Promise<unknown> {
  return fixture.service.revert({
    sessionId: SESSION_ID,
    path,
    target: { kind: "file" },
  });
}

async function failureOf(task: Promise<unknown>): Promise<unknown> {
  try {
    await task;
    return null;
  } catch (error) {
    return error;
  }
}

it("revert_note_names_whole_files_and_hunk_ranges", () => {
  expect(
    revertNote([
      { path: "/repo/a.txt", range: null },
      { path: "/repo/b.txt", range: { start: 4, end: 9 } },
    ]),
  ).toBe(`${NOTE_HEADER} /repo/a.txt (whole file), /repo/b.txt (lines 4-9).`);
});

it("revert_note_dedupes_the_same_label", () => {
  expect(
    revertNote([
      { path: "/repo/a.txt", range: { start: 4, end: 9 } },
      { path: "/repo/a.txt", range: { start: 4, end: 9 } },
      { path: "/repo/a.txt", range: { start: 4, end: 9 } },
    ]),
  ).toBe(`${NOTE_HEADER} /repo/a.txt (lines 4-9).`);
});

it("revert_note_of_no_targets_is_empty", () => {
  expect(revertNote([])).toBe("");
});

it("revert_file_after_delete_reverts_older_edits_refused_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const first = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "A\n",
    after: "B\n",
  });
  const second = await recordEdit(fixture, {
    editKey: editKey(null, "tc-2", 0),
    promptSeq: 1,
    path: a,
    before: "B\n",
    after: null,
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", first),
    toolCall("tc-2", second),
  ]);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await exists(a)).toBe(false);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: INEXACT_MESSAGE,
  });
});

it("revert_created_file_keeps_flow_run_work_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const created = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: null,
    after: "created\n",
  });
  const flow = await recordEdit(fixture, {
    editKey: editKey(FLOW_RUN, "tc-flow", 0),
    promptSeq: 0,
    path: a,
    before: "created\n",
    after: "created v2\n",
  });
  observeMainEdits(fixture, [toolCall("tc-1", created)]);
  observeRunEdit(fixture, "tc-flow", flow);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await exists(a)).toBe(true);
  expect(await readFile(a, "utf8")).toBe("created v2\n");
  expect(failure).toMatchObject({ code: IpcErrorCode.CONFLICT });
});

it("revert_resolves_view_path_against_session_cwd_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "rel.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "v0\n",
    after: "v1\n",
  });
  observeMainEdits(fixture, [toolCall("tc-1", { ...diff, path: "rel.txt" })]);

  await fixture.service.revert({
    sessionId: SESSION_ID,
    path: "rel.txt",
    target: { kind: "file" },
  });

  expect(await readFile(a, "utf8")).toBe("v0\n");
});

it("revert_refused_when_turn_starts_mid_revert_unit", async () => {
  const fixture = await setUp({ gateEntries: true });
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "v0\n",
    after: "v1\n",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);

  const pending = revertFile(fixture, a);
  await fixture.entriesEntered();
  fixture.turn.inFlight = true;
  fixture.releaseEntries();
  const failure = await failureOf(pending);

  expect(await readFile(a, "utf8")).toBe("v1\n");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "Stop the agent before reverting",
  });
});

it("revert_refuses_when_nothing_is_pending_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "v0\n",
    after: "v1\n",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);
  await revertFile(fixture, a);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await readFile(a, "utf8")).toBe("v0\n");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "Nothing left to revert",
  });
});

function numbered(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `l${String(index + 1)}\n`,
  ).join("");
}

function revertHunkOf(
  fixture: Fixture,
  target: { readonly editKey: string; readonly hunkIndex: number },
  path: string,
): Promise<unknown> {
  return fixture.service.revert({
    sessionId: SESSION_ID,
    path,
    target: { kind: "hunk", ...target },
  });
}

it("revert_file_without_trailing_newline_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "alpha\nbeta\ngamma",
    after: "alpha\nbeta\nGAMMA",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await readFile(a, "utf8")).toBe("alpha\nbeta\ngamma");
  expect(failure).toBeNull();
});

it("revert_file_after_partial_hunk_revert_of_newer_edit_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const before = numbered(20);
  const afterFirst = before.replace("l20\n", "l20-e\n");
  const first = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before,
    after: afterFirst,
  });
  const afterSecond = afterFirst
    .replace("l3\n", "f3a\nf3b\nf3c\n")
    .replace("l12\n", "f12a\nf12b\nf12c\n");
  const second = await recordEdit(fixture, {
    editKey: editKey(null, "tc-2", 0),
    promptSeq: 1,
    path: a,
    before: afterFirst,
    after: afterSecond,
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", first),
    toolCall("tc-2", second),
  ]);
  await revertHunkOf(
    fixture,
    { editKey: editKey(null, "tc-2", 0), hunkIndex: 1 },
    a,
  );

  const failure = await failureOf(revertFile(fixture, a));

  expect(await readFile(a, "utf8")).toBe(before);
  expect(failure).toBeNull();
});

function rewindHarness(
  cwd: string,
  mutex: KeyedMutex,
  calls: string[],
): ReturnType<typeof createRewindService> {
  const session = fakeSessions({
    view: () =>
      makeView({
        id: SESSION_ID,
        cwd,
        prompts: [{ seq: 0, text: "go", attachments: [] }],
      }),
  });
  return createRewindService(
    {
      sessions: {
        main: () => session,
        closeMain: () => Promise.resolve(),
      },
      history: {
        get: () => Promise.resolve(null),
        flush: () => Promise.resolve(),
        truncate: () => Promise.resolve(null),
      },
      checkpoints: {
        plan: () =>
          Promise.resolve({
            sessionId: SESSION_ID,
            promptSeq: 0,
            files: [],
          }),
        restore: () => {
          calls.push("restore");
          return Promise.resolve({
            restored: [],
            deleted: [],
            skipped: [],
            backups: [],
          });
        },
        fold: () => Promise.resolve(),
      },
      editedFiles: {
        clearReverted: () => {
          calls.push("clear");
        },
      },
      hasOpenFlowRuns: () => false,
      resume: () => Promise.resolve(session.view() ?? makeView()),
    },
    mutex,
  );
}

it("revert_and_rewind_are_serialized_unit", async () => {
  const mutex = new KeyedMutex();
  const fixture = await setUp({ gateEntries: true, mutex });
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "v0\n",
    after: "v1\n",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);
  const calls: string[] = [];
  const rewind = rewindHarness(fixture.cwd, mutex, calls);

  const pending = revertFile(fixture, a);
  await fixture.entriesEntered();
  const rewinding = rewind.rewind({
    sessionId: SESSION_ID,
    promptSeq: 0,
    mode: RewindMode.files,
    overwrite: [],
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toEqual([]);
  fixture.releaseEntries();
  await Promise.all([pending, rewinding]);

  expect(calls).toEqual(["restore", "clear"]);
});

it("whole_file_after_hunk_revert_keeps_reverted_edit_reverted_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const before = numbered(20);
  const afterFirst = before.replace("l2\n", "l2-a\n");
  const first = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before,
    after: afterFirst,
  });
  const afterSecond = afterFirst.replace("l18\n", "l18-b\n");
  const second = await recordEdit(fixture, {
    editKey: editKey(null, "tc-2", 0),
    promptSeq: 1,
    path: a,
    before: afterFirst,
    after: afterSecond,
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", first),
    toolCall("tc-2", second),
  ]);
  await revertHunkOf(
    fixture,
    { editKey: editKey(null, "tc-1", 0), hunkIndex: 0 },
    a,
  );

  const failure = await failureOf(revertFile(fixture, a));

  expect(await readFile(a, "utf8")).toBe(before);
  expect(failure).toBeNull();
});

it("whole_file_keeps_user_change_between_edits_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const before = numbered(20);
  const afterFirst = before.replace("l2\n", "l2-a\n");
  const first = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before,
    after: afterFirst,
  });
  const userText = afterFirst.replace("l10\n", "l10-user\n");
  await writeFile(a, userText, "utf8");
  const afterSecond = userText.replace("l18\n", "l18-b\n");
  const second = await recordEdit(fixture, {
    editKey: editKey(null, "tc-2", 0),
    promptSeq: 1,
    path: a,
    before: userText,
    after: afterSecond,
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", first),
    toolCall("tc-2", second),
  ]);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await readFile(a, "utf8")).toBe(before.replace("l10\n", "l10-user\n"));
  expect(failure).toBeNull();
});

it("whole_file_refuses_a_user_change_inside_an_edit_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const before = numbered(20);
  const afterFirst = before.replace("l2\n", "l2-a\n");
  const first = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before,
    after: afterFirst,
  });
  const userText = afterFirst.replace("l2-a\n", "l2-user\n");
  await writeFile(a, userText, "utf8");
  const afterSecond = userText.replace("l18\n", "l18-b\n");
  const second = await recordEdit(fixture, {
    editKey: editKey(null, "tc-2", 0),
    promptSeq: 1,
    path: a,
    before: userText,
    after: afterSecond,
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", first),
    toolCall("tc-2", second),
  ]);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await readFile(a, "utf8")).toBe(afterSecond);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file changed after the agent's edit",
  });
});

it("hunk_revert_after_later_edit_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const before = numbered(100);
  const afterFirst = before.replace("l50\n", "l50-a\n");
  const first = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before,
    after: afterFirst,
  });
  const afterSecond = afterFirst.replace("l90\n", "l90\nl90-new\n");
  const second = await recordEdit(fixture, {
    editKey: editKey(null, "tc-2", 0),
    promptSeq: 1,
    path: a,
    before: afterFirst,
    after: afterSecond,
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", first),
    toolCall("tc-2", second),
  ]);

  const failure = await failureOf(
    revertHunkOf(
      fixture,
      { editKey: editKey(null, "tc-1", 0), hunkIndex: 0 },
      a,
    ),
  );

  expect(await readFile(a, "utf8")).toBe(
    before.replace("l90\n", "l90\nl90-new\n"),
  );
  expect(failure).toBeNull();
});

it("revert_hunk_restores_trailing_newline_of_emptied_file_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "a\nb\n",
    after: "",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);

  const failure = await failureOf(
    revertHunkOf(
      fixture,
      { editKey: editKey(null, "tc-1", 0), hunkIndex: 0 },
      a,
    ),
  );

  expect(await readFile(a, "utf8")).toBe("a\nb\n");
  expect(failure).toBeNull();
});

it("hunk_revert_refuses_stale_view_diff_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "v0\n",
    after: "v1\n",
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", {
      path: a,
      change: "modified",
      patch: "@@ -7,1 +7,1 @@\n-v0\n+v1",
    }),
  ]);

  const failure = await failureOf(
    revertHunkOf(
      fixture,
      { editKey: editKey(null, "tc-1", 0), hunkIndex: 0 },
      a,
    ),
  );

  expect(await readFile(a, "utf8")).toBe("v1\n");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The edited files view is out of date",
  });
});

const BINARY_CONTENT = Buffer.from([0, 0, 1, 2, 255]);

function largeText(marker: string): string {
  return `${Array.from(
    { length: 1200 },
    (_, index) => `${marker} ${String(index)} ${"z".repeat(80)}`,
  ).join("\n")}\n`;
}

it("revert_refuses_binary_current_file_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "v0\n",
    after: "v1\n",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);
  await writeFile(a, BINARY_CONTENT);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await exists(a)).toBe(true);
  expect(await readFile(a)).toEqual(BINARY_CONTENT);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file is not a text file",
  });
});

it("revert_refuses_too_large_current_file_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: "v0\n",
    after: "v1\n",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);
  const huge = "x".repeat(DIFF_MAX_FILE_BYTES + 1);
  await writeFile(a, huge, "utf8");

  const failure = await failureOf(
    revertHunkOf(
      fixture,
      { editKey: editKey(null, "tc-1", 0), hunkIndex: 0 },
      a,
    ),
  );

  expect((await stat(a)).size).toBe(Buffer.byteLength(huge));
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file is not a text file",
  });
});

it("revert_created_empty_file_keeps_user_binary_content_refused_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const diff = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: null,
    after: "",
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);
  await writeFile(a, BINARY_CONTENT);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await exists(a)).toBe(true);
  expect(await readFile(a)).toEqual(BINARY_CONTENT);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file changed after the agent's edit",
  });
});

it("revert_file_with_oversized_edit_refuses_after_a_user_change_unit", async () => {
  const fixture = await setUp();
  const a = join(fixture.cwd, "a.txt");
  const created = largeText("a");
  const first = await recordEdit(fixture, {
    editKey: editKey(null, "tc-1", 0),
    promptSeq: 0,
    path: a,
    before: null,
    after: created,
  });
  const userText = created.replace("a 7 ", "user 7 ");
  await writeFile(a, userText, "utf8");
  const edited = userText.replace("a 5 ", "A 5 ");
  const second = await recordEdit(fixture, {
    editKey: editKey(null, "tc-2", 0),
    promptSeq: 1,
    path: a,
    before: userText,
    after: edited,
  });
  observeMainEdits(fixture, [
    toolCall("tc-1", first),
    toolCall("tc-2", second),
  ]);

  const failure = await failureOf(revertFile(fixture, a));

  expect(await readFile(a, "utf8")).toBe(edited);
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: "The file changed after the agent's edit",
  });
});

const INEXACT_MESSAGE =
  "Cannot revert safely because the exact prior file state is unknown.";

async function recordUnverifiedEdit(fixture: Fixture): Promise<{
  readonly path: string;
  readonly diff: FileDiff;
  readonly key: string;
}> {
  const path = join(fixture.cwd, "a.txt");
  await writeFile(path, "aaa", "utf8");
  const diff = computeFileDiff(path, snapshotOf("x"), snapshotOf("aa"));
  if (diff === null || !("patch" in diff)) {
    throw new Error("no diff was produced");
  }
  const key = editKey(null, "tc-1", 0);
  await fixture.store.record(SESSION_ID, {
    editKey: key,
    promptSeq: 0,
    diff,
    after: readStampedSnapshot(path),
  });
  observeMainEdits(fixture, [toolCall("tc-1", diff)]);
  return { path, diff, key };
}

it("hunk_revert_refuses_an_inexact_entry_unit", async () => {
  const fixture = await setUp();
  const { path, key } = await recordUnverifiedEdit(fixture);

  const failure = await failureOf(
    revertHunkOf(fixture, { editKey: key, hunkIndex: 0 }, path),
  );

  expect(await readFile(path, "utf8")).toBe("aaa");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: INEXACT_MESSAGE,
  });
});

it("file_revert_refuses_an_inexact_edit_unit", async () => {
  const fixture = await setUp();
  const { path } = await recordUnverifiedEdit(fixture);

  const failure = await failureOf(revertFile(fixture, path));

  expect(await readFile(path, "utf8")).toBe("aaa");
  expect(failure).toMatchObject({
    code: IpcErrorCode.CONFLICT,
    message: INEXACT_MESSAGE,
  });
});
