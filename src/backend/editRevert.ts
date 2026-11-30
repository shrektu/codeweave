import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { FileDiff } from "../domain/events";
import { IpcError, IpcErrorCode, type ParamsMap } from "../shared/protocol";
import type {
  EditView,
  FileDiffView,
  PromptView,
  SessionEditsView,
} from "../shared/views";

import { replaceFileAtomically } from "./atomicFile";
import type { CheckpointEntry } from "./checkpointPlan";
import type { CheckpointStore } from "./checkpointStore";
import { FLOW_RUNNING_MESSAGE } from "./constants";
import {
  isEveryHunkReverted,
  type EditedFilesTracker,
  type EditRevertMark,
} from "./editedFiles";
import { computeFileDiff } from "./fileDiff";
import {
  readFileSnapshot,
  readStampedSnapshot,
  SnapshotKind,
  type FileSnapshot,
} from "./fileSnapshot";
import { isInside } from "./flows";
import {
  applyReverts,
  hunkBounds,
  hunkRange,
  merge3,
  splitHunks,
  type HunkRange,
  type RevertAt,
} from "./hunkRevert";
import { KeyedMutex } from "./keyedMutex";
import { realLocation } from "./permissionScope";
import type { SessionService } from "./session";
import type { SessionPool } from "./sessionPool";
import { writeAtomic } from "./storage";

const SESSION_NOT_FOUND_MESSAGE = "Session not found";
const TURN_IN_FLIGHT_MESSAGE = "Stop the agent before reverting";
const PROTECTED_PATH_MESSAGE = "The file is protected";
const FILE_CHANGED_MESSAGE = "The file changed after the agent's edit";
const EDIT_NOT_FOUND_MESSAGE = "The edit is not known in this session";
const EDIT_PATH_MESSAGE = "The edit belongs to another file";
const FLOW_EDIT_MESSAGE = "The edit belongs to a flow run";
const FLOW_CHANGED_MESSAGE = "A flow run changed this file; revert it first";
const NO_DIFF_MESSAGE = "The edit carries no diff";
const NO_HUNK_MESSAGE = "The edit has no such hunk";
const ALREADY_REVERTED_MESSAGE = "That hunk was already reverted";
const NO_ENTRY_MESSAGE = "The edit has no checkpoint";
const NO_BLOB_MESSAGE = "The original content is no longer available";
const NOTHING_TO_REVERT_MESSAGE = "Nothing left to revert";
const STALE_VIEW_MESSAGE = "The edited files view is out of date";
const NOT_TEXT_MESSAGE = "The file is not a text file";
const OMITTED_DIFF_MESSAGE = "The edit is too large to revert";
const REVERT_INEXACT_MESSAGE =
  "Cannot revert safely because the exact prior file state is unknown.";
const NOTE_HEADER =
  "Codeweave: since your last turn the user reverted some of your edits. " +
  "Re-read these files before relying on their content:";
const WHOLE_FILE_LABEL = "whole file";
const LINES_LABEL = "lines";
const LABEL_SEPARATOR = ", ";
const KEY_SEPARATOR = "\u0000";
const REVERT_KEY_PREFIX = "revert";
const NO_PROMPT_SEQ = -1;
const FIRST_HUNK = 0;

export interface EditRevertServiceDeps {
  readonly sessions: Pick<SessionPool, "main">;
  readonly checkpoints: Pick<
    CheckpointStore,
    "entries" | "readBlob" | "record"
  >;
  readonly editedFiles: Pick<
    EditedFilesTracker,
    "views" | "markReverted" | "isWholeReverted"
  >;
  readonly hasOpenFlowRuns: () => boolean;
  readonly protectedPaths: () => Promise<readonly string[]>;
}

export interface EditRevertService {
  revert(params: ParamsMap["session/revertEdits"]): Promise<SessionEditsView>;
}

export interface RevertNoteTarget {
  readonly path: string;
  readonly range: HunkRange | null;
}

interface RevertContext {
  readonly deps: EditRevertServiceDeps;
  readonly service: SessionService;
  readonly sessionId: string;
  readonly cwd: string;
  readonly path: string;
}

type EditSnapshot =
  | { readonly kind: "missing" }
  | { readonly kind: "text"; readonly text: string };

interface EditSource {
  readonly edit: EditView;
  readonly order: number;
  readonly before: EditSnapshot;
  readonly after: EditSnapshot;
  readonly patch: string | null;
  readonly beforeExact: boolean;
}

function labelOf(target: RevertNoteTarget): string {
  return target.range === null
    ? `${target.path} (${WHOLE_FILE_LABEL})`
    : `${target.path} (${LINES_LABEL} ${String(target.range.start)}-${String(target.range.end)})`;
}

export function revertNote(targets: readonly RevertNoteTarget[]): string {
  const labels = [...new Set(targets.map(labelOf))];
  return labels.length === 0
    ? ""
    : `${NOTE_HEADER} ${labels.join(LABEL_SEPARATOR)}.`;
}

function latestPromptSeq(prompts: readonly PromptView[]): number {
  let latest = NO_PROMPT_SEQ;
  for (const prompt of prompts) {
    if (prompt.seq > latest) {
      latest = prompt.seq;
    }
  }
  return latest;
}

function patchOf(diff: FileDiffView): string {
  if (!("patch" in diff)) {
    throw new IpcError(IpcErrorCode.CONFLICT, NO_DIFF_MESSAGE);
  }
  return diff.patch;
}

function sessionEdits(
  deps: EditRevertServiceDeps,
  sessionId: string,
): SessionEditsView | undefined {
  return deps.editedFiles.views().find((view) => view.sessionId === sessionId);
}

function mainEdits(context: RevertContext): readonly EditView[] {
  const files = sessionEdits(context.deps, context.sessionId)?.files ?? [];
  return files
    .filter((file) => resolve(context.cwd, file.path) === context.path)
    .flatMap((file) => file.edits.filter((edit) => edit.runId === null));
}

function flowEditKeys(
  deps: EditRevertServiceDeps,
  sessionId: string,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const file of sessionEdits(deps, sessionId)?.files ?? []) {
    for (const edit of file.edits) {
      if (edit.runId !== null) {
        keys.add(edit.editKey);
      }
    }
  }
  return keys;
}

function findEdit(
  deps: EditRevertServiceDeps,
  sessionId: string,
  editKey: string,
): EditView | undefined {
  return sessionEdits(deps, sessionId)
    ?.files.flatMap((file) => file.edits)
    .find((edit) => edit.editKey === editKey);
}

function hasNewerFlowEntry(
  entries: readonly CheckpointEntry[],
  path: string,
  flowKeys: ReadonlySet<string>,
  order: number,
): boolean {
  return entries.some(
    (entry) =>
      entry.path === path && flowKeys.has(entry.editKey) && entry.order > order,
  );
}

function entryOf(
  entries: readonly CheckpointEntry[],
  editKey: string,
): CheckpointEntry | null {
  return entries.find((entry) => entry.editKey === editKey) ?? null;
}

function sourceHunks(source: EditSource): readonly number[] {
  return source.patch === null
    ? []
    : splitHunks(source.patch).map((_, index) => index);
}

function isFullyReverted(context: RevertContext, edit: EditView): boolean {
  if (
    context.deps.editedFiles.isWholeReverted(context.sessionId, edit.editKey)
  ) {
    return true;
  }
  return isEveryHunkReverted(edit.diff, edit.revertedHunks);
}

async function snapshotOfRef(
  context: RevertContext,
  ref: CheckpointEntry["before"],
): Promise<EditSnapshot> {
  if (ref.kind === "missing") {
    return { kind: SnapshotKind.missing };
  }
  if (ref.kind !== "stored") {
    throw new IpcError(IpcErrorCode.CONFLICT, NO_BLOB_MESSAGE);
  }
  const text = await context.deps.checkpoints.readBlob(context.sessionId, ref);
  if (text === null) {
    throw new IpcError(IpcErrorCode.CONFLICT, NO_BLOB_MESSAGE);
  }
  return { kind: SnapshotKind.text, text };
}

async function loadSource(
  context: RevertContext,
  edit: EditView,
  entry: CheckpointEntry,
): Promise<EditSource> {
  const before = await snapshotOfRef(context, entry.before);
  const after = await snapshotOfRef(context, entry.after);
  const positioned = computeFileDiff(context.path, before, after);
  const patch =
    positioned === null ? "" : "patch" in positioned ? positioned.patch : null;
  return {
    edit,
    order: entry.order,
    before,
    after,
    patch,
    beforeExact: entry.beforeExact,
  };
}

function revertsFor(
  source: EditSource,
  hunkIndexes: readonly number[],
): readonly RevertAt[] {
  const patch = source.patch;
  if (patch === null) {
    throw new IpcError(IpcErrorCode.CONFLICT, OMITTED_DIFF_MESSAGE);
  }
  return hunkIndexes.map((hunkIndex) => {
    const bounds = hunkBounds(patch, hunkIndex);
    if (bounds === null) {
      throw new IpcError(IpcErrorCode.CONFLICT, NO_DIFF_MESSAGE);
    }
    return { patch, hunkIndex, expectedStart: bounds.newStart };
  });
}

function reverseHunks(
  source: EditSource,
  afterText: string,
  hunkIndexes: readonly number[],
): string {
  const reverted = applyReverts(afterText, revertsFor(source, hunkIndexes));
  if (reverted === null) {
    throw new IpcError(IpcErrorCode.CONFLICT, FILE_CHANGED_MESSAGE);
  }
  return reverted;
}

async function assertNotProtected(
  deps: EditRevertServiceDeps,
  path: string,
): Promise<void> {
  const roots = await deps.protectedPaths();
  const resolved = await realLocation(path);
  const canonical = await Promise.all(roots.map((root) => realLocation(root)));
  const guarded = [...new Set([...roots, ...canonical])];
  const blocked = guarded.some(
    (root) =>
      root === path ||
      root === resolved ||
      isInside(root, path) ||
      isInside(root, resolved),
  );
  if (blocked) {
    throw new IpcError(IpcErrorCode.CONFLICT, PROTECTED_PATH_MESSAGE);
  }
}

function assertCanWrite(context: RevertContext): number {
  const service = context.deps.sessions.main(context.sessionId);
  const view = service?.view() ?? null;
  if (service === null || view === null) {
    throw new IpcError(IpcErrorCode.NOT_FOUND, SESSION_NOT_FOUND_MESSAGE);
  }
  if (view.turnInFlight) {
    throw new IpcError(IpcErrorCode.CONFLICT, TURN_IN_FLIGHT_MESSAGE);
  }
  return latestPromptSeq(view.prompts);
}

function textOf(snapshot: FileSnapshot): string {
  if (snapshot.kind === SnapshotKind.text) {
    return snapshot.text;
  }
  if (snapshot.kind === SnapshotKind.missing) {
    return "";
  }
  throw new IpcError(IpcErrorCode.CONFLICT, NOT_TEXT_MESSAGE);
}

function sameSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
  if (a.kind === SnapshotKind.text && b.kind === SnapshotKind.text) {
    return a.text === b.text;
  }
  return a.kind === SnapshotKind.missing && b.kind === SnapshotKind.missing;
}

async function assertUnchangedSinceEntry(
  context: RevertContext,
  entry: CheckpointEntry,
): Promise<void> {
  if (entry.after.kind === "unknown") {
    return;
  }
  const expected = await snapshotOfRef(context, entry.after);
  const current = editSnapshotOf(await readFileSnapshot(context.path));
  if (!sameContent(current, expected)) {
    throw new IpcError(IpcErrorCode.CONFLICT, FILE_CHANGED_MESSAGE);
  }
}

async function assertUnchanged(
  context: RevertContext,
  expected: FileSnapshot,
): Promise<number> {
  const promptSeq = assertCanWrite(context);
  const current = await readFileSnapshot(context.path);
  if (!sameSnapshot(current, expected)) {
    throw new IpcError(IpcErrorCode.CONFLICT, FILE_CHANGED_MESSAGE);
  }
  return promptSeq;
}

async function recordRevert(
  context: RevertContext,
  diff: FileDiff,
  promptSeq: number,
): Promise<string> {
  const after = await readStampedSnapshot(context.path);
  const editKey = `${REVERT_KEY_PREFIX}${KEY_SEPARATOR}${randomUUID()}`;
  await context.deps.checkpoints.record(context.sessionId, {
    editKey,
    promptSeq,
    diff,
    after: Promise.resolve(after),
  });
  return editKey;
}

function queueNote(
  service: SessionService,
  targets: readonly RevertNoteTarget[],
): void {
  const note = revertNote(targets);
  if (note !== "") {
    service.queuePromptNote(note);
  }
}

function diffToText(
  context: RevertContext,
  before: FileSnapshot,
  text: string,
): FileDiff {
  const diff = computeFileDiff(context.path, before, {
    kind: SnapshotKind.text,
    text,
  });
  if (diff === null) {
    throw new IpcError(IpcErrorCode.CONFLICT, NOTHING_TO_REVERT_MESSAGE);
  }
  return diff;
}

interface HunkTarget {
  readonly edit: EditView;
  readonly source: EditSource;
  readonly hunkIndex: number;
  readonly patch: string;
}

function hunkEditOf(context: RevertContext, editKey: string): EditView {
  const edit = findEdit(context.deps, context.sessionId, editKey);
  if (edit === undefined) {
    throw new IpcError(IpcErrorCode.CONFLICT, EDIT_NOT_FOUND_MESSAGE);
  }
  if (edit.runId !== null) {
    throw new IpcError(IpcErrorCode.CONFLICT, FLOW_EDIT_MESSAGE);
  }
  if (resolve(context.cwd, edit.diff.path) !== context.path) {
    throw new IpcError(IpcErrorCode.CONFLICT, EDIT_PATH_MESSAGE);
  }
  return edit;
}

async function hunkEntryOf(
  context: RevertContext,
  edit: EditView,
): Promise<CheckpointEntry> {
  const entries = await context.deps.checkpoints.entries(context.sessionId);
  const entry = entryOf(entries, edit.editKey);
  if (entry === null) {
    throw new IpcError(IpcErrorCode.CONFLICT, NO_ENTRY_MESSAGE);
  }
  if (!entry.beforeExact) {
    await assertUnchangedSinceEntry(context, entry);
    throw new IpcError(IpcErrorCode.CONFLICT, REVERT_INEXACT_MESSAGE);
  }
  return entry;
}

function hunkPatchOf(
  edit: EditView,
  source: EditSource,
  hunkIndex: number,
): string {
  const patch = source.patch;
  if (patch === null) {
    throw new IpcError(IpcErrorCode.CONFLICT, OMITTED_DIFF_MESSAGE);
  }
  if (patch !== patchOf(edit.diff)) {
    throw new IpcError(IpcErrorCode.CONFLICT, STALE_VIEW_MESSAGE);
  }
  if (edit.revertedHunks.includes(hunkIndex)) {
    throw new IpcError(IpcErrorCode.CONFLICT, ALREADY_REVERTED_MESSAGE);
  }
  if (hunkIndex < FIRST_HUNK || hunkIndex >= sourceHunks(source).length) {
    throw new IpcError(IpcErrorCode.VALIDATION, NO_HUNK_MESSAGE);
  }
  return patch;
}

async function resolveHunkTarget(
  context: RevertContext,
  target: { readonly editKey: string; readonly hunkIndex: number },
): Promise<HunkTarget> {
  const edit = hunkEditOf(context, target.editKey);
  const entry = await hunkEntryOf(context, edit);
  const source = await loadSource(context, edit, entry);
  const patch = hunkPatchOf(edit, source, target.hunkIndex);
  return { edit, source, hunkIndex: target.hunkIndex, patch };
}

function mergedHunkText(
  source: EditSource,
  hunkIndex: number,
  before: FileSnapshot,
): string {
  const afterText = source.after.kind === "text" ? source.after.text : "";
  const theirs = reverseHunks(source, afterText, [hunkIndex]);
  const ours = textOf(before);
  const merged = merge3(afterText, ours, theirs);
  if (merged === null) {
    throw new IpcError(IpcErrorCode.CONFLICT, FILE_CHANGED_MESSAGE);
  }
  return merged;
}

interface RevertWrite {
  readonly before: FileSnapshot;
  readonly text: string;
  readonly marks: readonly EditRevertMark[];
  readonly whole: boolean;
  readonly range: HunkRange | null;
}

async function writeRevert(
  context: RevertContext,
  input: RevertWrite,
): Promise<void> {
  if (
    input.before.kind === SnapshotKind.text &&
    textOf(input.before) === input.text
  ) {
    throw new IpcError(IpcErrorCode.CONFLICT, NOTHING_TO_REVERT_MESSAGE);
  }
  if (input.before.kind === SnapshotKind.missing && input.text === "") {
    throw new IpcError(IpcErrorCode.CONFLICT, NOTHING_TO_REVERT_MESSAGE);
  }
  const diff = diffToText(context, input.before, input.text);
  const promptSeq = await assertUnchanged(context, input.before);
  if (input.before.kind === SnapshotKind.missing) {
    await mkdir(dirname(context.path), { recursive: true });
    await writeAtomic(context.path, input.text);
  } else {
    await replaceFileAtomically(context.path, input.text);
  }
  const revertKey = await recordRevert(context, diff, promptSeq);
  context.deps.editedFiles.markReverted(context.sessionId, {
    editKey: revertKey,
    path: context.path,
    promptSeq,
    whole: input.whole,
    marks: input.marks,
  });
  queueNote(context.service, [{ path: context.path, range: input.range }]);
}

async function revertOneHunk(
  context: RevertContext,
  target: { readonly editKey: string; readonly hunkIndex: number },
): Promise<void> {
  const plan = await resolveHunkTarget(context, target);
  const before = await readFileSnapshot(context.path);
  textOf(before);
  const text = mergedHunkText(plan.source, plan.hunkIndex, before);
  await writeRevert(context, {
    before,
    text,
    marks: [{ editKey: plan.edit.editKey, hunks: [plan.hunkIndex] }],
    whole: false,
    range: hunkRange(plan.patch, plan.hunkIndex),
  });
}

async function revertFileText(
  context: RevertContext,
  pending: readonly EditSource[],
  current: FileSnapshot,
  text: string,
): Promise<void> {
  await writeRevert(context, {
    before: current,
    text,
    marks: pending.map((source) => ({
      editKey: source.edit.editKey,
      hunks: sourceHunks(source),
    })),
    whole: true,
    range: null,
  });
}

function reverseWholeFile(
  pending: readonly EditSource[],
  current: FileSnapshot,
): string {
  let text = textOf(current);
  for (const source of pending) {
    if (source.after.kind !== "text") {
      throw new IpcError(IpcErrorCode.CONFLICT, FILE_CHANGED_MESSAGE);
    }
    const afterText = source.after.text;
    const hunks = sourceHunks(source).filter(
      (index) => !source.edit.revertedHunks.includes(index),
    );
    const theirs = reverseHunks(source, afterText, hunks);
    const merged = merge3(afterText, text, theirs);
    if (merged === null) {
      throw new IpcError(IpcErrorCode.CONFLICT, FILE_CHANGED_MESSAGE);
    }
    text = merged;
  }
  return text;
}

function sameContent(a: EditSnapshot, b: EditSnapshot): boolean {
  if (a.kind === "missing" || b.kind === "missing") {
    return a.kind === b.kind;
  }
  return a.text === b.text;
}

function editSnapshotOf(snapshot: FileSnapshot): EditSnapshot {
  return snapshot.kind === SnapshotKind.text
    ? { kind: "text", text: snapshot.text }
    : { kind: "missing" };
}

async function revertWholeFile(
  context: RevertContext,
  pending: readonly EditSource[],
  current: FileSnapshot,
): Promise<void> {
  if (pending.length === 0) {
    throw new IpcError(IpcErrorCode.CONFLICT, NOTHING_TO_REVERT_MESSAGE);
  }
  const text = reverseWholeFile(pending, current);
  const currentText = textOf(current);
  if (text === currentText && current.kind !== SnapshotKind.missing) {
    throw new IpcError(IpcErrorCode.CONFLICT, NOTHING_TO_REVERT_MESSAGE);
  }
  await revertFileText(context, pending, current, text);
}

interface SourcePair {
  readonly edit: EditView;
  readonly entry: CheckpointEntry;
}

function sourcePairsOf(
  entries: readonly CheckpointEntry[],
  edits: readonly EditView[],
): readonly SourcePair[] {
  const pairs: SourcePair[] = [];
  for (const edit of edits) {
    const entry = entryOf(entries, edit.editKey);
    if (entry === null) {
      throw new IpcError(IpcErrorCode.CONFLICT, NO_ENTRY_MESSAGE);
    }
    pairs.push({ edit, entry });
  }
  return pairs;
}

function pendingPairsOf(
  context: RevertContext,
  pairs: readonly SourcePair[],
): readonly SourcePair[] {
  const pending = pairs
    .filter((pair) => !isFullyReverted(context, pair.edit))
    .toSorted((left, right) => right.entry.order - left.entry.order);
  if (pending.length === 0) {
    throw new IpcError(IpcErrorCode.CONFLICT, NOTHING_TO_REVERT_MESSAGE);
  }
  return pending;
}

async function assertExactPairs(
  context: RevertContext,
  pending: readonly SourcePair[],
): Promise<void> {
  const inexact = pending.find((pair) => !pair.entry.beforeExact);
  if (inexact === undefined) {
    return;
  }
  await assertUnchangedSinceEntry(context, inexact.entry);
  throw new IpcError(IpcErrorCode.CONFLICT, REVERT_INEXACT_MESSAGE);
}

async function loadPending(
  context: RevertContext,
  pending: readonly SourcePair[],
): Promise<readonly EditSource[]> {
  const sources: EditSource[] = [];
  for (const pair of pending) {
    sources.push(await loadSource(context, pair.edit, pair.entry));
  }
  return sources;
}

async function revertFileTarget(
  context: RevertContext,
  entries: readonly CheckpointEntry[],
): Promise<void> {
  const edits = mainEdits(context);
  if (edits.length === 0) {
    throw new IpcError(IpcErrorCode.CONFLICT, EDIT_NOT_FOUND_MESSAGE);
  }
  const pendingPairs = pendingPairsOf(context, sourcePairsOf(entries, edits));
  await assertExactPairs(context, pendingPairs);
  const pending = await loadPending(context, pendingPairs);
  const oldest = pending.at(-1);
  if (oldest === undefined) {
    throw new IpcError(IpcErrorCode.CONFLICT, NOTHING_TO_REVERT_MESSAGE);
  }
  const flowKeys = flowEditKeys(context.deps, context.sessionId);
  if (hasNewerFlowEntry(entries, context.path, flowKeys, oldest.order)) {
    throw new IpcError(IpcErrorCode.CONFLICT, FLOW_CHANGED_MESSAGE);
  }
  const current = await readFileSnapshot(context.path);
  textOf(current);
  await revertWholeFile(context, pending, current);
}

async function revertStep(
  deps: EditRevertServiceDeps,
  params: ParamsMap["session/revertEdits"],
): Promise<SessionEditsView> {
  const service = deps.sessions.main(params.sessionId);
  const view = service?.view() ?? null;
  if (service === null || view === null) {
    throw new IpcError(IpcErrorCode.NOT_FOUND, SESSION_NOT_FOUND_MESSAGE);
  }
  if (view.turnInFlight) {
    throw new IpcError(IpcErrorCode.CONFLICT, TURN_IN_FLIGHT_MESSAGE);
  }
  if (deps.hasOpenFlowRuns()) {
    throw new IpcError(IpcErrorCode.CONFLICT, FLOW_RUNNING_MESSAGE);
  }
  const context: RevertContext = {
    deps,
    service,
    sessionId: params.sessionId,
    cwd: view.cwd,
    path: resolve(view.cwd, params.path),
  };
  await assertNotProtected(deps, context.path);
  if (params.target.kind === "hunk") {
    await revertOneHunk(context, params.target);
  } else {
    await revertFileTarget(
      context,
      await deps.checkpoints.entries(params.sessionId),
    );
  }
  return (
    sessionEdits(deps, params.sessionId) ?? {
      sessionId: params.sessionId,
      files: [],
    }
  );
}

export function createEditRevertService(
  deps: EditRevertServiceDeps,
  mutex: KeyedMutex = new KeyedMutex(),
): EditRevertService {
  return {
    revert: (params) =>
      mutex.run(params.sessionId, () => revertStep(deps, params)),
  };
}
