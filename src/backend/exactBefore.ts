import {
  applyPatch,
  parsePatch,
  type StructuredPatch,
  type StructuredPatchHunk,
} from "diff";

import { FileChange, type FileDiff } from "../domain/events";

import { reverseApply } from "./checkpointPlan";

const LINE_SEPARATOR = "\n";
const NO_NEWLINE_MARKER = "\\";
const CONTEXT_MARKER = " ";
const REMOVE_MARKER = "-";
const ADD_MARKER = "+";
const EMPTY_TEXT = "";
const SINGLE_FILE = 1;
const FIRST_LINE_OFFSET = 1;

interface TextLine {
  readonly text: string;
  readonly newline: boolean;
}

interface HunkSides {
  readonly old: readonly TextLine[];
  readonly added: readonly TextLine[];
}

interface MutableSides {
  readonly old: TextLine[];
  readonly added: TextLine[];
}

type PatchDiff = Extract<FileDiff, { patch: string }>;

function linesOf(text: string): readonly TextLine[] {
  if (text === EMPTY_TEXT) {
    return [];
  }
  const parts = text.split(LINE_SEPARATOR);
  const trailing = text.endsWith(LINE_SEPARATOR);
  const count = trailing ? parts.length - 1 : parts.length;
  return parts.slice(0, count).map((part, index) => ({
    text: part,
    newline: trailing || index < count - 1,
  }));
}

function markLast(lines: TextLine[]): void {
  const last = lines.at(-1);
  if (last !== undefined) {
    lines[lines.length - 1] = { ...last, newline: false };
  }
}

function markNoNewline(sides: MutableSides, previous: string | null): void {
  if (
    previous !== CONTEXT_MARKER &&
    previous !== REMOVE_MARKER &&
    previous !== ADD_MARKER
  ) {
    return;
  }
  if (previous !== ADD_MARKER) {
    markLast(sides.old);
  }
  if (previous !== REMOVE_MARKER) {
    markLast(sides.added);
  }
}

function pushLine(
  sides: MutableSides,
  marker: string,
  content: string,
): boolean {
  if (
    marker !== CONTEXT_MARKER &&
    marker !== REMOVE_MARKER &&
    marker !== ADD_MARKER
  ) {
    return false;
  }
  if (marker !== ADD_MARKER) {
    sides.old.push({ text: content, newline: true });
  }
  if (marker !== REMOVE_MARKER) {
    sides.added.push({ text: content, newline: true });
  }
  return true;
}

function sidesOf(lines: readonly string[]): HunkSides | null {
  const sides: MutableSides = { old: [], added: [] };
  let previous: string | null = null;
  for (const line of lines) {
    const marker = line.slice(0, 1);
    if (marker === NO_NEWLINE_MARKER) {
      markNoNewline(sides, previous);
      continue;
    }
    previous = marker;
    if (!pushLine(sides, marker, line.slice(1))) {
      return null;
    }
  }
  return sides;
}

function parseFile(patch: string): StructuredPatch | null {
  let parsed: StructuredPatch[];
  try {
    parsed = parsePatch(patch);
  } catch (error) {
    console.warn("an exact-before patch could not be parsed", error);
    return null;
  }
  return parsed.length === SINGLE_FILE ? (parsed[0] ?? null) : null;
}

function lineMatches(
  actual: TextLine | undefined,
  expected: TextLine,
): boolean {
  return actual?.text === expected.text && actual.newline === expected.newline;
}

function hunkMatches(
  hunk: StructuredPatchHunk,
  lines: readonly TextLine[],
): boolean {
  const sides = sidesOf(hunk.lines);
  if (sides?.added.length !== hunk.newLines) {
    return false;
  }
  if (sides.added.length === 0) {
    return true;
  }
  const start = hunk.newStart - FIRST_LINE_OFFSET;
  return (
    start >= 0 &&
    sides.added.every((expected, index) =>
      lineMatches(lines[start + index], expected),
    )
  );
}

function appliesForward(
  file: StructuredPatch,
  before: string,
  afterText: string,
): boolean {
  try {
    const forward = applyPatch(before, file);
    return forward !== false && forward === afterText;
  } catch (error) {
    console.warn("an exact-before patch could not be applied", error);
    return false;
  }
}

function positionedBefore(diff: PatchDiff, afterText: string): string | null {
  const file = parseFile(diff.patch);
  if (file === null) {
    return null;
  }
  const lines = linesOf(afterText);
  if (!file.hunks.every((hunk) => hunkMatches(hunk, lines))) {
    return null;
  }
  const before = reverseApply(diff.patch, afterText);
  return before !== null && appliesForward(file, before, afterText)
    ? before
    : null;
}

export function exactBeforeOf(
  diff: FileDiff,
  afterText: string,
): string | null {
  if (
    !("patch" in diff) ||
    diff.oldSideVerified !== true ||
    diff.change !== FileChange.modified
  ) {
    return null;
  }
  return positionedBefore(diff, afterText);
}
