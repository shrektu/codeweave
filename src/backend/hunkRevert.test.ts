import * as fc from "fast-check";
import { expect, it } from "vitest";

import { computeFileDiff } from "./fileDiff";
import { SnapshotKind, type FileSnapshot } from "./fileSnapshot";
import { merge3, revertHunk, splitHunks } from "./hunkRevert";

const PATH = "/repo/a.txt";
const RUNS = 60;
const CONTEXT_GAP_MIN = 7;
const CONTEXT_GAP_MAX = 12;
const PAD_MAX = 4;

interface TwoHunkCase {
  readonly before: string;
  readonly after: string;
  readonly firstReverted: string;
  readonly secondReverted: string;
}

interface TwoHunkLayout {
  readonly pad: number;
  readonly gap: number;
  readonly firstBefore: string;
  readonly firstAfter: string;
  readonly secondBefore: string;
  readonly secondAfter: string;
}

function textSnapshot(text: string): FileSnapshot {
  return { kind: SnapshotKind.text, text };
}

function patchOf(before: string, after: string): string {
  const diff = computeFileDiff(PATH, textSnapshot(before), textSnapshot(after));
  if (diff === null || !("patch" in diff)) {
    throw new Error("no patch was produced");
  }
  return diff.patch;
}

function numbered(prefix: string, index: number): string {
  return `${prefix} ${String(index)}\n`;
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

function buildCase(layout: TwoHunkLayout): TwoHunkCase {
  const head = Array.from({ length: layout.pad }, (_, index) =>
    numbered("head", index),
  );
  const middle = Array.from({ length: layout.gap }, (_, index) =>
    numbered("middle", index),
  );
  const tail = Array.from({ length: layout.pad }, (_, index) =>
    numbered("tail", index),
  );
  const firstBefore = `${layout.firstBefore}\n`;
  const firstAfter = `${layout.firstAfter}\n`;
  const secondBefore = `${layout.secondBefore}\n`;
  const secondAfter = `${layout.secondAfter}\n`;
  return {
    before: [...head, firstBefore, ...middle, secondBefore, ...tail].join(""),
    after: [...head, firstAfter, ...middle, secondAfter, ...tail].join(""),
    firstReverted: [...head, firstBefore, ...middle, secondAfter, ...tail].join(
      "",
    ),
    secondReverted: [
      ...head,
      firstAfter,
      ...middle,
      secondBefore,
      ...tail,
    ].join(""),
  };
}

const tokenArb = fc.constantFrom("alpha", "bravo", "charlie", "delta");
const layoutArb: fc.Arbitrary<TwoHunkLayout> = fc
  .record({
    pad: fc.integer({ min: 1, max: PAD_MAX }),
    gap: fc.integer({ min: CONTEXT_GAP_MIN, max: CONTEXT_GAP_MAX }),
    firstBefore: tokenArb,
    secondBefore: tokenArb,
  })
  .map(({ pad, gap, firstBefore, secondBefore }) => ({
    pad,
    gap,
    firstBefore,
    firstAfter: `new ${firstBefore}`,
    secondBefore,
    secondAfter: `new ${secondBefore}`,
  }));

it("split_hunks_returns_every_hunk_of_a_patch", () => {
  const { before, after } = buildCase({
    pad: 2,
    gap: 8,
    firstBefore: "one",
    firstAfter: "ONE",
    secondBefore: "two",
    secondAfter: "TWO",
  });

  const hunks = splitHunks(patchOf(before, after));

  expect(hunks).toHaveLength(2);
  expect(hunks.every((hunk) => hunk.startsWith("@@"))).toBe(true);
  expect(hunks[0]).toContain("-one");
  expect(hunks[1]).toContain("-two");
});

it("split_hunks_of_a_patch_without_hunks_is_empty", () => {
  expect(splitHunks("")).toEqual([]);
  expect(splitHunks("no hunk here")).toEqual([]);
});

it("revert_hunk_undoes_only_the_chosen_hunk", () => {
  fc.assert(
    fc.property(layoutArb, (layout) => {
      const testCase = buildCase(layout);
      const patch = patchOf(testCase.before, testCase.after);
      expect(splitHunks(patch)).toHaveLength(2);

      expect(revertHunk(testCase.after, patch, 0)).toBe(testCase.firstReverted);
      expect(revertHunk(testCase.after, patch, 1)).toBe(
        testCase.secondReverted,
      );
    }),
    { numRuns: RUNS },
  );
});

it("revert_hunk_returns_null_out_of_range", () => {
  const { before, after } = buildCase({
    pad: 1,
    gap: 8,
    firstBefore: "one",
    firstAfter: "ONE",
    secondBefore: "two",
    secondAfter: "TWO",
  });
  const patch = patchOf(before, after);

  expect(revertHunk(after, patch, 2)).toBeNull();
  expect(revertHunk(after, patch, -1)).toBeNull();
  expect(revertHunk(after, "", 0)).toBeNull();
});

it("revert_hunk_never_applies_at_another_block_unit", () => {
  const before = twoBlocks("toBe(2)", "toBe(9)");
  const after = twoBlocks("toBe(2)", "toBe(2)");
  const patch = patchOf(before, after);
  const userText = twoBlocks("toBe(2)", "toBe(5)");
  expect(revertHunk(userText, patch, 0)).toBeNull();
});

it("revert_hunk_refuses_a_shifted_offset", () => {
  const before = "v0\nkeep\n";
  const after = "v1\nkeep\n";
  const patch = patchOf(before, after);

  expect(revertHunk("added\nlines\nv1\nkeep\n", patch, 0)).toBeNull();
});

it("revert_hunk_returns_null_on_a_mismatch", () => {
  const patch = patchOf("v0\nkeep\n", "v1\nkeep\n");

  expect(revertHunk("user text\n", patch, 0)).toBeNull();
});

it("revert_hunk_at_last_line_without_newline", () => {
  const before = "alpha\nbeta\ngamma";
  const after = "alpha\nbeta\nGAMMA";
  const patch = patchOf(before, after);

  expect(revertHunk(after, patch, 0)).toBe(before);
});

it("merge3_applies_a_change_far_from_ours_unit", () => {
  const base = "a\nb\nc\nd\ne\n";
  const ours = "a\nB\nc\nd\ne\n";
  const theirs = "a\nb\nc\nd\n";

  expect(merge3(base, ours, theirs)).toBe("a\nB\nc\nd\n");
});

it("merge3_conflicts_on_adjacent_changes_unit", () => {
  const base = "a\nb\nc\nd\n";

  expect(merge3(base, "a\nB\nc\nd\n", "a\nb\nC\nd\n")).toBeNull();
});

it("merge3_conflicts_on_insertions_at_the_same_point_unit", () => {
  const base = "a\nb\nc\n";

  expect(merge3(base, "a\nx\nb\nc\n", "a\ny\nb\nc\n")).toBeNull();
});

it("merge3_keeps_the_line_terminators_exact_unit", () => {
  expect(merge3("", "", "a\nb\n")).toBe("a\nb\n");
  expect(merge3("a\nb\n", "a\nb\n", "")).toBe("");
  expect(merge3("a\nb\n", "a\nb\n", "a\nb")).toBe("a\nb");
});

interface LineEdit {
  readonly index: number;
  readonly value: string;
}

interface EditPair {
  readonly base: readonly string[];
  readonly first: LineEdit;
  readonly second: LineEdit;
}

const LINE_COUNT_MAX = 20;
const MIN_GAP = 2;

function lineToken(index: number): string {
  return `l${String(index)}\n`;
}

const editPairArb: fc.Arbitrary<EditPair> = fc
  .tuple(
    fc.integer({ min: 0, max: LINE_COUNT_MAX - 1 }),
    fc.integer({ min: MIN_GAP, max: LINE_COUNT_MAX - 1 }),
  )
  .map(([first, offset]) => {
    const count = Math.max(first + offset + 1, LINE_COUNT_MAX);
    return {
      base: Array.from({ length: count }, (_, index) => lineToken(index)),
      first: { index: first, value: `first-${String(first)}\n` },
      second: {
        index: Math.min(first + offset, count - 1),
        value: `second-${String(first + offset)}\n`,
      },
    };
  });

function withLine(lines: readonly string[], edit: LineEdit): readonly string[] {
  return lines.with(edit.index, edit.value);
}

it("merge3_reverting_one_edit_keeps_the_other_edit_unit", () => {
  fc.assert(
    fc.property(editPairArb, ({ base, first, second }) => {
      const afterFirst = withLine(base, first);
      const afterSecond = withLine(afterFirst, second);
      const theirs = withLine(afterFirst, {
        index: first.index,
        value: base[first.index] ?? "",
      });

      expect(
        merge3(afterFirst.join(""), afterSecond.join(""), theirs.join("")),
      ).toBe(withLine(base, second).join(""));
    }),
    { numRuns: RUNS },
  );
});
