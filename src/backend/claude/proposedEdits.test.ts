import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import type { FileDiff } from "../../domain/events";

import { claudeProposedDiffs } from "./proposedEdits";

const LONG_FILE_LINES = 150;
const EDIT_LINE = 120;
const CONTAINING_LINE = 117;
const HUNK_LINES = 7;
const TOO_LONG_NAME = 300;

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cw-claude-proposed-edits-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function numberedFile(lines: number): string {
  return (
    Array.from(
      { length: lines },
      (_, index) => `line ${String(index + 1)}`,
    ).join("\n") + "\n"
  );
}

function patchOf(diffs: readonly FileDiff[]): string {
  const [diff] = diffs;
  if (diff === undefined || !("patch" in diff)) {
    throw new Error("the proposal carries no patch");
  }
  return diff.patch;
}

it("claude_write_over_existing_file_is_modified_not_created", async () => {
  const file = join(dir, "notes.md");
  await writeFile(file, "old line\n");

  const diffs = await claudeProposedDiffs(
    { file_path: file, content: "new line\n" },
    dir,
  );

  expect(diffs).toEqual([
    {
      path: file,
      change: "modified",
      patch: "@@ -1,1 +1,1 @@\n-old line\n+new line",
    },
  ]);
});

it("claude_write_new_file_is_created", async () => {
  const file = join(dir, "fresh.md");

  const diffs = await claudeProposedDiffs(
    { file_path: file, content: "hello\n" },
    dir,
  );

  expect(diffs).toEqual([
    { path: file, change: "created", patch: "@@ -0,0 +1,1 @@\n+hello" },
  ]);
});

it("claude_write_accepts_the_legacy_content_keys", async () => {
  const file = join(dir, "legacy.md");
  await writeFile(file, "old\n");

  const diffs = await claudeProposedDiffs(
    { path: file, file_text: "new\n" },
    dir,
  );

  expect(diffs).toEqual([
    { path: file, change: "modified", patch: "@@ -1,1 +1,1 @@\n-old\n+new" },
  ]);
});

it("claude_write_of_unchanged_content_has_no_proposal", async () => {
  const file = join(dir, "same.md");
  await writeFile(file, "same\n");

  expect(
    await claudeProposedDiffs({ file_path: file, content: "same\n" }, dir),
  ).toEqual([]);
});

it("claude_edit_proposal_has_real_line_position", async () => {
  const file = join(dir, "long.ts");
  await writeFile(file, numberedFile(LONG_FILE_LINES));

  const diffs = await claudeProposedDiffs(
    {
      file_path: file,
      old_string: `line ${String(EDIT_LINE)}`,
      new_string: `changed ${String(EDIT_LINE)}`,
    },
    dir,
  );

  const lines = patchOf(diffs).split("\n");

  expect(lines[0]).toBe(
    `@@ -${String(CONTAINING_LINE)},${String(HUNK_LINES)} +${String(
      CONTAINING_LINE,
    )},${String(HUNK_LINES)} @@`,
  );
  expect(patchOf(diffs)).toContain(
    `-line ${String(EDIT_LINE)}\n+changed ${String(EDIT_LINE)}`,
  );
  expect(diffs[0]).toMatchObject({ path: file, change: "modified" });
});

it("claude_edit_ambiguous_old_string_has_no_proposal", async () => {
  const file = join(dir, "dup.txt");
  await writeFile(file, "dup\ndup\n");

  expect(
    await claudeProposedDiffs(
      { file_path: file, old_string: "dup", new_string: "done" },
      dir,
    ),
  ).toEqual([]);
});

it("claude_edit_missing_old_string_has_no_proposal", async () => {
  const file = join(dir, "plain.txt");
  await writeFile(file, "plain\n");

  expect(
    await claudeProposedDiffs(
      { file_path: file, old_string: "absent", new_string: "present" },
      dir,
    ),
  ).toEqual([]);
});

it("claude_edit_replace_all_proposes_every_site", async () => {
  const file = join(dir, "dup.txt");
  await writeFile(file, "dup\ndup\n");

  const diffs = await claudeProposedDiffs(
    {
      file_path: file,
      old_string: "dup",
      new_string: "done",
      replace_all: true,
    },
    dir,
  );

  expect(patchOf(diffs)).toContain("-dup\n-dup\n+done\n+done");
});

it("claude_edit_with_empty_old_string_creates_the_file", async () => {
  const file = join(dir, "created.txt");

  const diffs = await claudeProposedDiffs(
    { file_path: file, old_string: "", new_string: "first\n" },
    dir,
  );

  expect(diffs).toEqual([
    { path: file, change: "created", patch: "@@ -0,0 +1,1 @@\n+first" },
  ]);
});

it("claude_edit_with_empty_old_string_fills_a_blank_file", async () => {
  const file = join(dir, "blank.txt");
  await writeFile(file, "  \n");

  const diffs = await claudeProposedDiffs(
    { file_path: file, old_string: "", new_string: "filled\n" },
    dir,
  );

  expect(diffs).toEqual([
    {
      path: file,
      change: "modified",
      patch: "@@ -1,1 +1,1 @@\n-  \n+filled",
    },
  ]);
});

it("claude_multiedit_applies_sequentially", async () => {
  const file = join(dir, "seq.txt");
  await writeFile(file, "a\n");

  const diffs = await claudeProposedDiffs(
    {
      file_path: file,
      edits: [
        { old_string: "a", new_string: "b" },
        { old_string: "b", new_string: "c" },
      ],
    },
    dir,
  );

  expect(diffs).toEqual([
    { path: file, change: "modified", patch: "@@ -1,1 +1,1 @@\n-a\n+c" },
  ]);
});

it("claude_multiedit_with_a_failing_step_has_no_proposal", async () => {
  const file = join(dir, "seq.txt");
  await writeFile(file, "a\n");

  expect(
    await claudeProposedDiffs(
      {
        file_path: file,
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "a", new_string: "c" },
        ],
      },
      dir,
    ),
  ).toEqual([]);
});

it("claude_unreadable_file_has_no_proposal", async () => {
  const file = join(dir, "x".repeat(TOO_LONG_NAME));

  expect(
    await claudeProposedDiffs({ file_path: file, content: "text\n" }, dir),
  ).toEqual([]);
});

it("claude_binary_file_is_omitted", async () => {
  const file = join(dir, "blob.bin");
  await writeFile(file, Buffer.from([0x00, 0x01, 0x02]));

  const diffs = await claudeProposedDiffs(
    { file_path: file, content: "text\n" },
    dir,
  );

  expect(diffs).toEqual([
    { path: file, change: "modified", omitted: "binary" },
  ]);
});

it("claude_unknown_input_has_no_proposal", async () => {
  expect(await claudeProposedDiffs(undefined, dir)).toEqual([]);
  expect(await claudeProposedDiffs({ command: "ls" }, dir)).toEqual([]);
  expect(await claudeProposedDiffs({ file_path: 7 }, dir)).toEqual([]);
});
