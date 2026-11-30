import { expect, it } from "vitest";

import { DiffOmission, FileChange, type FileDiff } from "../domain/events";

import { exactBeforeOf } from "./exactBefore";
import { computeFileDiff } from "./fileDiff";
import { SnapshotKind, type FileSnapshot } from "./fileSnapshot";

const PATH = "/repo/a.txt";

function text(value: string): FileSnapshot {
  return { kind: SnapshotKind.text, text: value };
}

function patchOf(before: FileSnapshot, after: FileSnapshot): FileDiff {
  const diff = computeFileDiff(PATH, before, after);
  if (diff === null || !("patch" in diff)) {
    throw new Error("expected a patch diff");
  }
  return diff;
}

function verified(before: string, after: string): FileDiff {
  return {
    ...patchOf(text(before), text(after)),
    oldSideVerified: true,
  };
}

it("exact_before_requires_old_side_verified", () => {
  const before = "one\ntwo\nthree\n";
  const after = "one\nTWO\nthree\n";

  expect(exactBeforeOf(patchOf(text(before), text(after)), after)).toBeNull();
});

it("exact_before_created_and_deleted_are_unknown", () => {
  const created = {
    ...patchOf({ kind: SnapshotKind.missing }, text("created\n")),
    oldSideVerified: true as const,
  };
  const deleted = {
    ...patchOf(text("gone\n"), { kind: SnapshotKind.missing }),
    oldSideVerified: true as const,
  };

  expect(exactBeforeOf(created, "created\n")).toBeNull();
  expect(exactBeforeOf(deleted, "")).toBeNull();
});

it("exact_before_positioned_codex_patch_is_exact", () => {
  const before = "one\ntwo\nthree\n";
  const after = "one\nTWO\nthree\n";

  expect(exactBeforeOf(verified(before, after), after)).toBe(before);
});

it("exact_before_positioned_hunk_does_not_search_for_an_offset", () => {
  const after = "one\nTWO\nthree\n";

  expect(
    exactBeforeOf(verified("one\ntwo\nthree\n", after), `zero\n${after}`),
  ).toBeNull();
});

it("exact_before_positioned_trailing_newline_must_match", () => {
  expect(
    exactBeforeOf(verified("alpha\nbeta", "alpha\nBETA"), "alpha\nBETA\n"),
  ).toBeNull();
});

it("exact_before_positioned_trailing_newline_is_exact_when_absent", () => {
  expect(
    exactBeforeOf(verified("alpha\nbeta", "alpha\nBETA"), "alpha\nBETA"),
  ).toBe("alpha\nbeta");
});

it("exact_before_omitted_diff_is_unknown", () => {
  expect(
    exactBeforeOf(
      {
        path: PATH,
        change: FileChange.modified,
        omitted: DiffOmission.tooLarge,
      },
      "content\n",
    ),
  ).toBeNull();
});
