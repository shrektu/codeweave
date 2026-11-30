import { resolve } from "node:path";

import { z } from "zod";

import type { FileDiff } from "../../domain/events";
import { computeFileDiff } from "../fileDiff";
import {
  readFileSnapshot,
  SnapshotKind,
  type FileSnapshot,
} from "../fileSnapshot";

import { textSnapshot } from "./acpEvents";

const LINE_BREAK = "\n";
const EMPTY_OLD_STRING = "";
const WRITE_CONTENT_KEYS = ["content", "file_text", "file_content"] as const;

const EditStepSchema = z.looseObject({
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});

type EditStep = z.infer<typeof EditStepSchema>;

const EditInputSchema = z.looseObject({
  file_path: z.string(),
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});

const MultiEditInputSchema = z.looseObject({
  file_path: z.string(),
  edits: z.array(EditStepSchema).min(1),
});

const WriteInputSchema = z.looseObject({
  file_path: z.string().nullish(),
  path: z.string().nullish(),
  content: z.string().nullish(),
  file_text: z.string().nullish(),
  file_content: z.string().nullish(),
});

type WriteInput = z.infer<typeof WriteInputSchema>;

function occurrencesIn(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function replacedText(
  fileText: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  const removesLineBreak =
    newString === EMPTY_OLD_STRING &&
    !oldString.endsWith(LINE_BREAK) &&
    fileText.includes(`${oldString}${LINE_BREAK}`);
  const target = removesLineBreak ? `${oldString}${LINE_BREAK}` : oldString;
  return replaceAll
    ? fileText.split(target).join(newString)
    : fileText.replace(target, () => newString);
}

function applyStep(before: FileSnapshot, step: EditStep): FileSnapshot | null {
  if (step.old_string === EMPTY_OLD_STRING) {
    if (before.kind === SnapshotKind.missing) {
      return textSnapshot(step.new_string);
    }
    return before.kind === SnapshotKind.text && before.text.trim() === ""
      ? textSnapshot(step.new_string)
      : null;
  }
  if (before.kind !== SnapshotKind.text) {
    return null;
  }
  const occurrences = occurrencesIn(before.text, step.old_string);
  const replaceAll = step.replace_all === true;
  if (occurrences === 0 || (!replaceAll && occurrences !== 1)) {
    return null;
  }
  return textSnapshot(
    replacedText(before.text, step.old_string, step.new_string, replaceAll),
  );
}

function appliedSteps(
  before: FileSnapshot,
  steps: readonly EditStep[],
): FileSnapshot | null {
  let current: FileSnapshot = before;
  for (const step of steps) {
    const next = applyStep(current, step);
    if (next === null) {
      return null;
    }
    current = next;
  }
  return current;
}

function keptDiffs(diff: FileDiff | null): FileDiff[] {
  if (diff === null) {
    return [];
  }
  return "patch" in diff && diff.patch === "" ? [] : [diff];
}

async function readSnapshot(path: string): Promise<FileSnapshot | null> {
  try {
    return await readFileSnapshot(path);
  } catch (error) {
    console.warn(`proposed diff read failed: ${path}`, error);
    return null;
  }
}

async function editDiffs(
  path: string,
  steps: readonly EditStep[],
): Promise<FileDiff[]> {
  const before = await readSnapshot(path);
  if (before === null) {
    return [];
  }
  const after = appliedSteps(before, steps);
  return after === null ? [] : keptDiffs(computeFileDiff(path, before, after));
}

function contentOf(write: WriteInput): string | undefined {
  for (const key of WRITE_CONTENT_KEYS) {
    const value = write[key];
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

async function writeDiffs(write: WriteInput, cwd: string): Promise<FileDiff[]> {
  const filePath = write.file_path ?? write.path;
  const content = contentOf(write);
  if (filePath === undefined || filePath === null || content === undefined) {
    return [];
  }
  const path = resolve(cwd, filePath);
  const before = await readSnapshot(path);
  return before === null
    ? []
    : keptDiffs(computeFileDiff(path, before, textSnapshot(content)));
}

export async function claudeProposedDiffs(
  rawInput: unknown,
  cwd: string,
): Promise<FileDiff[]> {
  const multi = MultiEditInputSchema.safeParse(rawInput);
  if (multi.success) {
    const { file_path: filePath, edits } = multi.data;
    return await editDiffs(resolve(cwd, filePath), edits);
  }
  const edit = EditInputSchema.safeParse(rawInput);
  if (edit.success) {
    const { file_path: filePath, ...step } = edit.data;
    return await editDiffs(resolve(cwd, filePath), [step]);
  }
  const write = WriteInputSchema.safeParse(rawInput);
  return write.success ? await writeDiffs(write.data, cwd) : [];
}
