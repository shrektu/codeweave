import { diffArrays, parsePatch } from "diff";

const HUNK_HEADER_PREFIX = "@@";
const LINE_SEPARATOR = "\n";
const NEWLINE = "\n";
const NO_LINES = 0;
const FIRST_LINE = 1;
const MARKER_CONTEXT = " ";
const MARKER_ADD = "+";
const MARKER_REMOVE = "-";
const MARKER_NOTE = "\\";

export interface HunkRange {
  readonly start: number;
  readonly end: number;
}

export interface HunkBounds {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
}

export interface RevertAt {
  readonly patch: string;
  readonly hunkIndex: number;
  readonly expectedStart: number;
}

interface HunkBlocks {
  readonly newSide: readonly string[];
  readonly oldSide: readonly string[];
  readonly newSideNoNewline: boolean;
  readonly oldSideNoNewline: boolean;
}

interface BlockState {
  readonly newSide: string[];
  readonly oldSide: string[];
  newSideNoNewline: boolean;
  oldSideNoNewline: boolean;
}

interface TextLines {
  readonly lines: readonly string[];
  readonly trailingNewline: boolean;
}

function withoutTrailingNewline(patch: string): string {
  return patch.endsWith(LINE_SEPARATOR)
    ? patch.slice(0, -LINE_SEPARATOR.length)
    : patch;
}

export function splitHunks(patch: string): readonly string[] {
  const hunks: string[][] = [];
  for (const line of withoutTrailingNewline(patch).split(LINE_SEPARATOR)) {
    if (line.startsWith(HUNK_HEADER_PREFIX)) {
      hunks.push([line]);
      continue;
    }
    hunks.at(-1)?.push(line);
  }
  return hunks.map((lines) => lines.join(LINE_SEPARATOR));
}

export function hunkBounds(
  patch: string,
  hunkIndex: number,
): HunkBounds | null {
  const hunk = splitHunks(patch)[hunkIndex];
  if (hunk === undefined) {
    return null;
  }
  const [parsed] = parsePatch(hunk);
  const first = parsed?.hunks[0];
  if (first === undefined) {
    return null;
  }
  return {
    oldStart: first.oldStart,
    oldLines: first.oldLines,
    newStart: first.newStart,
    newLines: first.newLines,
  };
}

function noteNoNewline(state: BlockState, marker: string | null): void {
  if (marker === MARKER_ADD) {
    state.newSideNoNewline = true;
  } else if (marker === MARKER_REMOVE) {
    state.oldSideNoNewline = true;
  } else if (marker === MARKER_CONTEXT) {
    state.newSideNoNewline = true;
    state.oldSideNoNewline = true;
  }
}

function pushLine(state: BlockState, marker: string, content: string): boolean {
  if (marker === MARKER_CONTEXT) {
    state.newSide.push(content);
    state.oldSide.push(content);
    return true;
  }
  if (marker === MARKER_ADD) {
    state.newSide.push(content);
    return true;
  }
  if (marker === MARKER_REMOVE) {
    state.oldSide.push(content);
    return true;
  }
  return false;
}

function hunkBlocks(patch: string, hunkIndex: number): HunkBlocks | null {
  const hunk = splitHunks(patch)[hunkIndex];
  if (hunk === undefined) {
    return null;
  }
  const [parsed] = parsePatch(hunk);
  const first = parsed?.hunks[0];
  if (first === undefined) {
    return null;
  }
  const state: BlockState = {
    newSide: [],
    oldSide: [],
    newSideNoNewline: false,
    oldSideNoNewline: false,
  };
  let lastMarker: string | null = null;
  for (const line of first.lines) {
    const marker = line.slice(0, 1);
    if (marker === MARKER_NOTE) {
      noteNoNewline(state, lastMarker);
      continue;
    }
    lastMarker = marker;
    if (!pushLine(state, marker, line.slice(1))) {
      return null;
    }
  }
  return state;
}

function splitText(text: string): TextLines {
  if (text === "") {
    return { lines: [], trailingNewline: false };
  }
  const trailingNewline = text.endsWith(NEWLINE);
  const body = trailingNewline ? text.slice(0, -NEWLINE.length) : text;
  return { lines: body.split(NEWLINE), trailingNewline };
}

function joinText(lines: readonly string[], trailingNewline: boolean): string {
  if (lines.length === 0) {
    return "";
  }
  const body = lines.join(NEWLINE);
  return trailingNewline ? `${body}${NEWLINE}` : body;
}

function trailingAfterRevert(
  blocks: HunkBlocks,
  start: number,
  touchesEnd: boolean,
  trailingNewline: boolean,
): boolean {
  if (!touchesEnd) {
    return trailingNewline;
  }
  if (blocks.oldSide.length === 0) {
    return start > 0;
  }
  return !blocks.oldSideNoNewline;
}

export function revertHunkAt(
  currentText: string,
  patch: string,
  hunkIndex: number,
  expectedStart: number,
): string | null {
  const blocks = hunkBlocks(patch, hunkIndex);
  if (blocks === null) {
    return null;
  }
  const { lines, trailingNewline } = splitText(currentText);
  const start = expectedStart - FIRST_LINE;
  if (start < 0 || start + blocks.newSide.length > lines.length) {
    return null;
  }
  const atEnd = start + blocks.newSide.length === lines.length;
  const touchesEnd = blocks.newSide.length > 0 ? atEnd : start === lines.length;
  if (
    blocks.newSide.length > 0 &&
    atEnd &&
    blocks.newSideNoNewline === trailingNewline
  ) {
    return null;
  }
  for (const [offset, line] of blocks.newSide.entries()) {
    if (lines[start + offset] !== line) {
      return null;
    }
  }
  return joinText(
    [
      ...lines.slice(0, start),
      ...blocks.oldSide,
      ...lines.slice(start + blocks.newSide.length),
    ],
    trailingAfterRevert(blocks, start, touchesEnd, trailingNewline),
  );
}

export function revertHunk(
  currentText: string,
  patch: string,
  hunkIndex: number,
): string | null {
  const bounds = hunkBounds(patch, hunkIndex);
  return bounds === null
    ? null
    : revertHunkAt(currentText, patch, hunkIndex, bounds.newStart);
}

export function applyReverts(
  currentText: string,
  reverts: readonly RevertAt[],
): string | null {
  let text = currentText;
  const ordered = [...reverts].toSorted(
    (left, right) => right.expectedStart - left.expectedStart,
  );
  for (const revert of ordered) {
    const next = revertHunkAt(
      text,
      revert.patch,
      revert.hunkIndex,
      revert.expectedStart,
    );
    if (next === null) {
      return null;
    }
    text = next;
  }
  return text;
}

const LINE_TOKEN_PATTERN = /[^\n]*\n|[^\n]+$/g;

interface BaseChange {
  readonly start: number;
  readonly end: number;
  readonly lines: readonly string[];
}

function lineTokens(text: string): readonly string[] {
  return text.match(LINE_TOKEN_PATTERN) ?? [];
}

function changesOf(
  base: readonly string[],
  other: readonly string[],
): readonly BaseChange[] {
  const changes: BaseChange[] = [];
  let position = 0;
  for (const part of diffArrays([...base], [...other])) {
    if (part.removed) {
      changes.push({ start: position, end: position + part.count, lines: [] });
      position += part.count;
      continue;
    }
    if (part.added) {
      changes.push({ start: position, end: position, lines: part.value });
      continue;
    }
    position += part.count;
  }
  return changes;
}

function oursRange(
  base: readonly string[],
  from: number,
  to: number,
  ours: readonly BaseChange[],
): readonly string[] {
  const includeStart = from === 0;
  const lines: string[] = [];
  let position = from;
  for (const change of ours) {
    if (change.start < from) {
      continue;
    }
    if (change.start === from && !includeStart) {
      continue;
    }
    if (change.start > to) {
      break;
    }
    lines.push(...base.slice(position, change.start));
    lines.push(...change.lines);
    position = change.end;
  }
  lines.push(...base.slice(position, Math.max(position, to)));
  return lines;
}

function changesConflict(
  theirs: readonly BaseChange[],
  ours: readonly BaseChange[],
): boolean {
  return theirs.some((left) =>
    ours.some((right) => left.start <= right.end && right.start <= left.end),
  );
}

export function merge3(
  base: string,
  ours: string,
  theirs: string,
): string | null {
  const baseTokens = lineTokens(base);
  const theirsChanges = changesOf(baseTokens, lineTokens(theirs));
  const oursChanges = changesOf(baseTokens, lineTokens(ours));
  if (changesConflict(theirsChanges, oursChanges)) {
    return null;
  }
  const result: string[] = [];
  let cursor = 0;
  for (const change of theirsChanges) {
    result.push(...oursRange(baseTokens, cursor, change.start, oursChanges));
    result.push(...change.lines);
    cursor = change.end;
  }
  result.push(...oursRange(baseTokens, cursor, baseTokens.length, oursChanges));
  return result.join("");
}

export function hunkRange(patch: string, hunkIndex: number): HunkRange | null {
  const bounds = hunkBounds(patch, hunkIndex);
  if (bounds === null) {
    return null;
  }
  const span = bounds.newLines === NO_LINES ? NO_LINES : bounds.newLines - 1;
  return { start: bounds.newStart, end: bounds.newStart + span };
}
