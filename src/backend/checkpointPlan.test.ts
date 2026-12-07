import { expect, it } from "vitest";

import type { FileDiff } from "../domain/events";
import type { RestorePlanView } from "../shared/views";

import {
  CheckpointEntrySchema,
  planRestore,
  reverseApply,
  type BlobRef,
  type CheckpointEntry,
} from "./checkpointPlan";
import { computeFileDiff } from "./fileDiff";
import { SnapshotKind, type FileSnapshot } from "./fileSnapshot";

const PATH = "/repo/src/app.ts";
const BEFORE = "line one\nline two\nline three\n";
const AFTER = "line one\nline TWO\nline three\n";
const CODEX_PATCH = "@@ -1,2 +1,2 @@\n-alpha\n-beta\n+gamma\n+delta";

function text(value: string): FileSnapshot {
  return { kind: SnapshotKind.text, text: value };
}

function patchOf(diff: FileDiff | null): string {
  if (diff === null || !("patch" in diff)) {
    throw new Error("expected a patch diff");
  }
  return diff.patch;
}

it("reverseApply restores the before text of a computeFileDiff patch", () => {
  const patch = patchOf(computeFileDiff(PATH, text(BEFORE), text(AFTER)));

  expect(reverseApply(patch, AFTER)).toBe(BEFORE);
});

it("reverseApply restores the before text of a codex hunks-only patch", () => {
  expect(reverseApply(CODEX_PATCH, "gamma\ndelta\n")).toBe("alpha\nbeta\n");
});

it("reverseApply returns null when the file changed after the edit", () => {
  const patch = patchOf(computeFileDiff(PATH, text(BEFORE), text(AFTER)));

  expect(reverseApply(patch, "line one\nchanged\nline three\n")).toBeNull();
});

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

function storedRef(hash: string): BlobRef {
  return { kind: "stored", hash, bytes: hash.length };
}

function entryOf(overrides: Partial<CheckpointEntry>): CheckpointEntry {
  return {
    editKey: "e-1",
    promptSeq: 1,
    path: PATH,
    before: storedRef("before"),
    after: storedRef("after"),
    order: 0,
    beforeExact: false,
    beforeSource: "snapshot",
    ...overrides,
  };
}

function planOf(
  entries: readonly CheckpointEntry[],
  current: BlobRef,
  promptSeq = 1,
): RestorePlanView {
  return planRestore({
    sessionId: SESSION_ID,
    promptSeq,
    entries,
    current: new Map([[entries[0]?.path ?? PATH, current]]),
    isProtected: () => false,
  });
}

it("plan_unproven_create_skips_delete", () => {
  const entry = entryOf({
    before: { kind: "missing" },
    after: storedRef("edited"),
    beforeSource: "derived",
  });

  const plan = planOf([entry], storedRef("edited"));

  expect(plan.files).toEqual([
    { path: PATH, action: "delete", skip: "unproven_create" },
  ]);
});

it("legacy_created_entry_is_unproven", () => {
  const parsed = CheckpointEntrySchema.parse({
    editKey: "legacy",
    promptSeq: 1,
    path: PATH,
    before: { kind: "missing" },
    after: storedRef("edited"),
    order: 0,
  });

  expect(parsed.beforeSource).toBe("derived");
  const plan = planOf([parsed], storedRef("edited"));
  expect(plan.files).toEqual([
    { path: PATH, action: "delete", skip: "unproven_create" },
  ]);
});

it("plan_chain_gap_is_conflict", () => {
  const first = entryOf({
    editKey: "e-1",
    order: 0,
    before: storedRef("a"),
    after: storedRef("b"),
  });
  const second = entryOf({
    editKey: "e-2",
    promptSeq: 2,
    order: 1,
    before: storedRef("hand"),
    after: storedRef("d"),
  });

  const plan = planOf([first, second], storedRef("d"));

  expect(plan.files).toEqual([
    { path: PATH, action: "write", skip: "conflict" },
  ]);
});

it("plan_assumed_before_is_unverifiable", () => {
  const first = entryOf({
    editKey: "e-1",
    order: 0,
    before: storedRef("a"),
    after: storedRef("b"),
  });
  const second = entryOf({
    editKey: "e-2",
    promptSeq: 2,
    order: 1,
    before: storedRef("b"),
    after: storedRef("d"),
    beforeSource: "assumed",
  });

  const plan = planOf([first, second], storedRef("d"));

  expect(plan.files).toEqual([
    { path: PATH, action: "write", skip: "unverifiable" },
  ]);
});

it("plan_windows_paths_chain_gap", () => {
  const windowsPath = "C:\\repo\\src\\a.ts";
  const first = entryOf({
    path: windowsPath,
    editKey: "e-1",
    order: 0,
    before: storedRef("alpha\r\nbeta\r\n"),
    after: storedRef("alpha\r\nbeta\r\ngamma\r\n"),
  });
  const second = entryOf({
    path: windowsPath,
    editKey: "e-2",
    promptSeq: 2,
    order: 1,
    before: storedRef("alpha\r\nbeta\r\ngamma\r\nhand\r\n"),
    after: storedRef("alpha\r\nbeta\r\ngamma\r\nhand\r\nagent\r\n"),
  });
  const plan = planRestore({
    sessionId: SESSION_ID,
    promptSeq: 1,
    entries: [first, second],
    current: new Map([
      [windowsPath, storedRef("alpha\r\nbeta\r\ngamma\r\nhand\r\nagent\r\n")],
    ]),
    isProtected: () => false,
  });

  expect(plan.files).toEqual([
    { path: windowsPath, action: "write", skip: "conflict" },
  ]);
});

it("assumed_first_entry_is_unverifiable", () => {
  const entry = entryOf({
    before: storedRef("target"),
    after: storedRef("current"),
    beforeSource: "assumed",
  });

  const plan = planOf([entry], storedRef("current"));

  expect(plan.files).toEqual([
    { path: PATH, action: "write", skip: "unverifiable" },
  ]);
});
