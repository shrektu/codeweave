import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  BeforeSource,
  OVERWRITABLE_SKIP_REASONS,
  RestoreAction,
  RestoreSkipReason,
} from "../domain/checkpoints";
import { DiffOmission, FileChange, type FileDiff } from "../domain/events";
import { IpcError, IpcErrorCode } from "../shared/protocol";
import type {
  FileDiffView,
  RestorePlanView,
  RestoreReportView,
} from "../shared/views";

import {
  backupBeforeApply,
  confirmedSnapshotText,
  DEFAULT_FS,
  hashText,
  moveTargetUnknownRef,
  readIndex,
  reversibleDiffOf,
  storeSnapshot,
  storeText,
  unknownReasonOf,
  writeIndex,
  type CheckpointFs,
  type RestoreBackup,
} from "./checkpointFiles";
import { replaceFileAtomically } from "./atomicFile";
import type { PositionedEdit } from "./editedFiles";
import {
  planRestore,
  reverseApply,
  rewindTargets,
  type BlobRef,
  type CheckpointEntry,
} from "./checkpointPlan";
import { CHECKPOINT_BLOBS_DIR, STORAGE_VERSION } from "./constants";
import {
  isMissingError,
  readFileSnapshot,
  SnapshotKind,
  type FileSnapshot,
  type SnapshotStamp,
  type StampedSnapshot,
} from "./fileSnapshot";
import { exactBeforeOf } from "./exactBefore";
import { computeFileDiff } from "./fileDiff";
import { isInside } from "./flows";
import { KeyedMutex } from "./keyedMutex";
import { realLocation } from "./permissionScope";
import { writeAtomic } from "./storage";
import { SESSION_ID_SCHEMA } from "./sessionHistory";

const INVALID_SESSION_ID_MESSAGE = "Invalid session id";
const EMPTY_TEXT = "";
const NANOSECONDS_PER_SECOND = 1_000_000_000n;

export type PositionedDiffListener = (
  sessionId: string,
  editKey: string,
  diff: FileDiffView,
) => void;

export interface CheckpointStoreDeps {
  readonly dir: string;
  readonly fs?: CheckpointFs;
  readonly maxSessionBytes: number;
  readonly protectedPaths: () => Promise<readonly string[]>;
  readonly onPositionedDiff?: PositionedDiffListener;
}
export interface CheckpointEdit {
  readonly editKey: string;
  readonly promptSeq: number;
  readonly diff: FileDiff;
  readonly after: Promise<StampedSnapshot>;
  readonly beforeSnapshot?: Promise<StampedSnapshot | null>;
  readonly lateReadOf?: string;
}
export interface CheckpointStore {
  record(sessionId: string, edit: CheckpointEdit): Promise<void>;
  entries(sessionId: string): Promise<readonly CheckpointEntry[]>;
  positionedEntries(sessionId: string): Promise<readonly PositionedEdit[]>;
  readBlob(sessionId: string, ref: BlobRef): Promise<string | null>;
  plan(sessionId: string, promptSeq: number): Promise<RestorePlanView>;
  restore(
    sessionId: string,
    promptSeq: number,
    overwrite: readonly string[],
  ): Promise<RestoreReportView>;
  fold(sessionId: string, promptSeq: number, intoSeq: number): Promise<void>;
  flush(): Promise<void>;
}
function omissionReason(omitted: DiffOmission): RestoreSkipReason {
  if (omitted === DiffOmission.binary) {
    return RestoreSkipReason.binary;
  }
  return omitted === DiffOmission.tooLarge
    ? RestoreSkipReason.tooLarge
    : RestoreSkipReason.notReported;
}
function evictedRef(): BlobRef {
  return { kind: "unknown", reason: RestoreSkipReason.evicted };
}
function patchMismatchRef(): BlobRef {
  return { kind: "unknown", reason: RestoreSkipReason.patchMismatch };
}
interface CorrectedRefs {
  readonly before: BlobRef;
  readonly after: BlobRef;
  readonly beforeExact: boolean;
  readonly beforeSource: BeforeSource;
}
interface ReversedText {
  readonly text: string | null;
  readonly exact: boolean;
}

function entryDiffOf(entry: CheckpointEntry): FileDiff | null {
  if (entry.patch === undefined) {
    return null;
  }
  return {
    path: entry.path,
    change: entry.change ?? FileChange.modified,
    patch: entry.patch,
  };
}

function reverseKnown(diff: FileDiff, text: string): ReversedText {
  const exact = exactBeforeOf(diff, text);
  if (exact !== null) {
    return { text: exact, exact: true };
  }
  const plain = "patch" in diff ? reverseApply(diff.patch, text) : null;
  return { text: plain, exact: false };
}

function isEvictedEntry(entry: CheckpointEntry): boolean {
  return (
    (entry.before.kind === "unknown" &&
      entry.before.reason === RestoreSkipReason.evicted) ||
    (entry.after.kind === "unknown" &&
      entry.after.reason === RestoreSkipReason.evicted)
  );
}

function keepsMissingBefore(entry: CheckpointEntry): boolean {
  if (entry.change !== undefined) {
    return entry.change === FileChange.created;
  }
  return entry.before.kind === "missing";
}

function linkedEntries(
  entries: readonly CheckpointEntry[],
  path: string,
  firstKey: string,
): readonly CheckpointEntry[] {
  const byKey = new Map<string, CheckpointEntry>();
  for (const entry of entries) {
    if (entry.path === path) {
      byKey.set(entry.editKey, entry);
    }
  }
  const chain: CheckpointEntry[] = [];
  const seen = new Set<string>();
  let key: string | undefined = firstKey;
  while (key !== undefined && !seen.has(key)) {
    const entry = byKey.get(key);
    if (entry === undefined || isEvictedEntry(entry)) {
      break;
    }
    chain.push(entry);
    seen.add(key);
    key = entry.lateReadOf;
  }
  return chain;
}

function stampsEqual(a: SnapshotStamp, b: SnapshotStamp): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function hasFineMtime(stamp: SnapshotStamp): boolean {
  return BigInt(stamp.mtimeNs) % NANOSECONDS_PER_SECOND !== 0n;
}

function inferredLateReadOf(
  entries: readonly CheckpointEntry[],
  path: string,
  after: BlobRef,
  stamp: SnapshotStamp | undefined,
): string | undefined {
  if (after.kind !== "stored" || stamp === undefined) {
    return undefined;
  }
  const latest = latestEntryFor(entries, path);
  if (
    latest?.after.kind !== "stored" ||
    latest.after.hash !== after.hash ||
    latest.afterStamp === undefined ||
    !stampsEqual(latest.afterStamp, stamp) ||
    !hasFineMtime(stamp)
  ) {
    return undefined;
  }
  return latest.editKey;
}

async function correctedChain(
  sessionDir: string,
  fs: CheckpointFs,
  chain: readonly CheckpointEntry[],
  edit: CheckpointEdit,
  afterText: string,
): Promise<ReadonlyMap<number, CorrectedRefs>> {
  const corrected = new Map<number, CorrectedRefs>();
  let text = afterText;
  let newer: FileDiff | null = reversibleDiffOf(edit.diff);
  let chainExact = true;
  for (const entry of chain) {
    if (newer === null) {
      break;
    }
    const next = reverseKnown(newer, text);
    if (next.text === null) {
      break;
    }
    text = next.text;
    chainExact = chainExact && next.exact;
    let before: BlobRef;
    let beforeExact: boolean;
    let beforeSource: BeforeSource = BeforeSource.derived;
    if (entry.beforeSource === BeforeSource.snapshot) {
      before = entry.before;
      beforeExact = entry.beforeExact;
      beforeSource = BeforeSource.snapshot;
    } else if (keepsMissingBefore(entry)) {
      before = { kind: "missing" };
      beforeExact = false;
    } else {
      const own = entryDiffOf(entry);
      const reversed = own === null ? null : reverseKnown(own, text);
      if (reversed?.text == null) {
        break;
      }
      before = await storeText(sessionDir, fs, reversed.text);
      chainExact = chainExact && reversed.exact;
      beforeExact = entry.beforeExact && chainExact;
    }
    corrected.set(entry.order, {
      before,
      after: await storeText(sessionDir, fs, text),
      beforeExact,
      beforeSource,
    });
    if (keepsMissingBefore(entry)) {
      break;
    }
    newer = entryDiffOf(entry);
  }
  return corrected;
}

interface LateReadCorrection {
  readonly entries: readonly CheckpointEntry[];
  readonly changed: readonly string[];
}

async function correctLateReads(
  sessionDir: string,
  fs: CheckpointFs,
  entries: readonly CheckpointEntry[],
  edit: CheckpointEdit,
  after: BlobRef,
  lateReadOf: string | undefined,
): Promise<LateReadCorrection> {
  if (after.kind !== "stored" || lateReadOf === undefined) {
    return { entries, changed: [] };
  }
  const chain = linkedEntries(entries, edit.diff.path, lateReadOf);
  if (chain.length === 0) {
    return { entries, changed: [] };
  }
  const afterText = await readBlobText(sessionDir, after.hash);
  const corrected = await correctedChain(
    sessionDir,
    fs,
    chain,
    edit,
    afterText,
  );
  const uncorrected = new Set(
    chain
      .filter((entry) => !corrected.has(entry.order))
      .map((entry) => entry.order),
  );
  const changed: string[] = [];
  const next = entries.map((entry) => {
    if (uncorrected.has(entry.order)) {
      return {
        ...entry,
        before: patchMismatchRef(),
        after: patchMismatchRef(),
        beforeExact: false,
        beforeSource: BeforeSource.derived,
      };
    }
    const fixed = corrected.get(entry.order);
    if (fixed === undefined) {
      return entry;
    }
    changed.push(entry.editKey);
    return {
      ...entry,
      before: fixed.before,
      after: fixed.after,
      beforeExact: fixed.beforeExact,
      beforeSource: fixed.beforeSource,
    };
  });
  return { entries: next, changed };
}

function currentRefOf(snapshot: FileSnapshot): BlobRef {
  if (snapshot.kind === SnapshotKind.text) {
    return {
      kind: "stored",
      hash: hashText(snapshot.text),
      bytes: Buffer.byteLength(snapshot.text, "utf8"),
    };
  }
  if (snapshot.kind === SnapshotKind.missing) {
    return { kind: "missing" };
  }
  return { kind: "unknown", reason: unknownReasonOf(snapshot.kind) };
}

function latestEntryFor(
  entries: readonly CheckpointEntry[],
  path: string,
): CheckpointEntry | null {
  let latest: CheckpointEntry | null = null;
  for (const entry of entries) {
    if (entry.path !== path) {
      continue;
    }
    if (latest === null || entry.order > latest.order) {
      latest = entry;
    }
  }
  return latest;
}

interface ComputedBefore {
  readonly ref: BlobRef;
  readonly source: BeforeSource;
}

async function computeBefore(
  sessionDir: string,
  fs: CheckpointFs,
  edit: CheckpointEdit,
  afterSnapshot: FileSnapshot,
  entries: readonly CheckpointEntry[],
): Promise<ComputedBefore> {
  if (edit.diff.change === FileChange.created) {
    return { ref: { kind: "missing" }, source: BeforeSource.derived };
  }
  if ("patch" in edit.diff) {
    const afterText =
      afterSnapshot.kind === SnapshotKind.text
        ? afterSnapshot.text
        : EMPTY_TEXT;
    const beforeText = reverseApply(edit.diff.patch, afterText);
    if (beforeText !== null) {
      return {
        ref: await storeText(sessionDir, fs, beforeText),
        source: BeforeSource.derived,
      };
    }
  }
  const latest = latestEntryFor(entries, edit.diff.path);
  if (latest !== null && latest.after.kind !== "unknown") {
    return { ref: latest.after, source: BeforeSource.assumed };
  }
  return {
    ref: {
      kind: "unknown",
      reason:
        "omitted" in edit.diff
          ? omissionReason(edit.diff.omitted)
          : RestoreSkipReason.patchMismatch,
    },
    source: BeforeSource.derived,
  };
}

function referencedBytes(entries: readonly CheckpointEntry[]): number {
  const sizes = new Map<string, number>();
  for (const entry of entries) {
    for (const ref of [entry.before, entry.after]) {
      if (ref.kind === "stored") {
        sizes.set(ref.hash, ref.bytes);
      }
    }
  }
  let total = 0;
  for (const bytes of sizes.values()) {
    total += bytes;
  }
  return total;
}

function evictOldest(
  entries: readonly CheckpointEntry[],
  maxSessionBytes: number,
): CheckpointEntry[] {
  let current = [...entries];
  const promptSeqs = [
    ...new Set(current.map((entry) => entry.promptSeq)),
  ].toSorted((a, b) => a - b);
  for (const promptSeq of promptSeqs.slice(0, -1)) {
    if (referencedBytes(current) <= maxSessionBytes) {
      break;
    }
    current = current.map((entry) =>
      entry.promptSeq === promptSeq
        ? { ...entry, before: evictedRef(), after: evictedRef() }
        : entry,
    );
  }
  return current;
}

async function collectGarbage(
  sessionDir: string,
  entries: readonly CheckpointEntry[],
): Promise<void> {
  const blobsDir = join(sessionDir, CHECKPOINT_BLOBS_DIR);
  const names = await readdir(blobsDir).catch((error: unknown) => {
    if (isMissingError(error)) {
      return [];
    }
    throw error;
  });
  const referenced = new Set<string>();
  for (const entry of entries) {
    for (const ref of [entry.before, entry.after]) {
      if (ref.kind === "stored") {
        referenced.add(ref.hash);
      }
    }
  }
  await Promise.all(
    names
      .filter((name) => !referenced.has(name))
      .map((name) => rm(join(blobsDir, name), { force: true })),
  );
}

async function readBlobText(sessionDir: string, hash: string): Promise<string> {
  return readFile(join(sessionDir, CHECKPOINT_BLOBS_DIR, hash), "utf8");
}

async function snapshotOfRef(
  sessionDir: string,
  ref: BlobRef,
): Promise<FileSnapshot | null> {
  if (ref.kind === "missing") {
    return { kind: SnapshotKind.missing };
  }
  if (ref.kind !== "stored") {
    return null;
  }
  try {
    return {
      kind: SnapshotKind.text,
      text: await readBlobText(sessionDir, ref.hash),
    };
  } catch (error) {
    console.error(`the checkpoint blob ${ref.hash} could not be read`, error);
    return null;
  }
}

async function positionedDiffOf(
  sessionDir: string,
  entry: CheckpointEntry,
): Promise<FileDiffView | null> {
  if (!entry.beforeExact) {
    return null;
  }
  const before = await snapshotOfRef(sessionDir, entry.before);
  const after = await snapshotOfRef(sessionDir, entry.after);
  if (before === null || after === null) {
    return null;
  }
  const diff = computeFileDiff(entry.path, before, after);
  return diff !== null && "patch" in diff ? diff : null;
}

async function notifyPositioned(
  sessionDir: string,
  sessionId: string,
  editKey: string,
  listener: PositionedDiffListener | undefined,
): Promise<void> {
  if (listener === undefined) {
    return;
  }
  const entry = (await readIndex(sessionDir)).entries.find(
    (item) => item.editKey === editKey,
  );
  if (entry === undefined) {
    return;
  }
  const diff = await positionedDiffOf(sessionDir, entry);
  if (diff === null) {
    return;
  }
  try {
    listener(sessionId, editKey, diff);
  } catch (error) {
    console.error("the positioned diff could not be published", error);
  }
}

type SettledSnapshot =
  | { readonly ok: true; readonly snapshot: StampedSnapshot }
  | { readonly ok: false; readonly error: unknown };

function settleAfter(
  after: Promise<StampedSnapshot>,
): Promise<SettledSnapshot> {
  return after
    .then((snapshot): SettledSnapshot => ({ ok: true, snapshot }))
    .catch((error: unknown): SettledSnapshot => ({ ok: false, error }));
}

type SettledBefore =
  | { readonly ok: true; readonly snapshot: StampedSnapshot | null }
  | { readonly ok: false; readonly error: unknown };

function settleBefore(
  before: Promise<StampedSnapshot | null> | undefined,
): Promise<SettledBefore> {
  if (before === undefined) {
    return Promise.resolve({ ok: true, snapshot: null });
  }
  return before
    .then((snapshot): SettledBefore => ({ ok: true, snapshot }))
    .catch((error: unknown): SettledBefore => ({ ok: false, error }));
}

async function recordStep(
  sessionDir: string,
  fs: CheckpointFs,
  edit: CheckpointEdit,
  settledAfter: Promise<SettledSnapshot>,
  maxSessionBytes: number,
): Promise<readonly string[]> {
  const index = await readIndex(sessionDir);
  if (index.entries.some((entry) => entry.editKey === edit.editKey)) {
    return [];
  }
  const settled = await settledAfter;
  if (!settled.ok) {
    console.error(
      "a file checkpoint snapshot could not be read",
      settled.error,
    );
    return [];
  }
  const settledBefore = await settleBefore(edit.beforeSnapshot);
  if (!settledBefore.ok) {
    console.warn(
      `a pre-write snapshot of ${edit.diff.path} could not be read`,
      settledBefore.error,
    );
  }
  const beforeSnapshot = settledBefore.ok ? settledBefore.snapshot : null;
  const afterSnapshot = settled.snapshot;
  const after = await storeSnapshot(sessionDir, fs, afterSnapshot.snapshot);
  const lateReadOf =
    edit.lateReadOf ??
    inferredLateReadOf(
      index.entries,
      edit.diff.path,
      after,
      afterSnapshot.stamp,
    );
  const correction = await correctLateReads(
    sessionDir,
    fs,
    index.entries,
    edit,
    after,
    lateReadOf,
  );
  const entries = correction.entries;
  const afterText =
    afterSnapshot.snapshot.kind === SnapshotKind.text
      ? afterSnapshot.snapshot.text
      : EMPTY_TEXT;
  const reversible = reversibleDiffOf(edit.diff);
  const exact =
    reversible === null ? null : exactBeforeOf(reversible, afterText);
  const captured = confirmedSnapshotText({
    diff: edit.diff,
    before: beforeSnapshot,
    after,
    afterText,
    exact,
  });
  const moveBefore = moveTargetUnknownRef(edit.diff, beforeSnapshot, captured);
  let before: BlobRef;
  let beforeSource: BeforeSource;
  let beforeExact: boolean;
  if (
    beforeSnapshot?.snapshot.kind === SnapshotKind.missing &&
    after.kind !== "missing" &&
    edit.diff.change === FileChange.created
  ) {
    before = { kind: "missing" };
    beforeSource = BeforeSource.snapshot;
    beforeExact = false;
  } else if (moveBefore !== null) {
    before = moveBefore;
    beforeSource = BeforeSource.derived;
    beforeExact = false;
  } else if (captured !== null) {
    before = await storeText(sessionDir, fs, captured);
    beforeSource = BeforeSource.snapshot;
    beforeExact = exact !== null && hashText(exact) === hashText(captured);
  } else if (exact !== null) {
    before = await storeText(sessionDir, fs, exact);
    beforeSource = BeforeSource.derived;
    beforeExact = true;
  } else {
    const computed = await computeBefore(
      sessionDir,
      fs,
      edit,
      afterSnapshot.snapshot,
      entries,
    );
    before = computed.ref;
    beforeSource = computed.source;
    beforeExact = false;
  }
  const patch = reversible?.patch;
  const entry: CheckpointEntry = {
    editKey: edit.editKey,
    promptSeq: edit.promptSeq,
    path: edit.diff.path,
    before,
    after,
    order: index.nextOrder,
    beforeExact,
    beforeSource,
    change: edit.diff.change,
    ...(patch === undefined ? {} : { patch }),
    ...(lateReadOf === undefined ? {} : { lateReadOf }),
    ...(afterSnapshot.stamp === undefined
      ? {}
      : { afterStamp: afterSnapshot.stamp }),
  };
  const entriesWithNew = [...entries, entry];
  const evicted = evictOldest(entriesWithNew, maxSessionBytes);
  await writeIndex(sessionDir, fs, {
    version: STORAGE_VERSION,
    nextOrder: index.nextOrder + 1,
    entries: evicted,
  });
  await collectGarbage(sessionDir, evicted);
  return correction.changed;
}

function candidatePaths(
  entries: readonly CheckpointEntry[],
  promptSeq: number,
): readonly string[] {
  return [
    ...new Set(
      entries
        .filter((entry) => entry.promptSeq >= promptSeq)
        .map((entry) => entry.path),
    ),
  ];
}

async function currentRefs(
  paths: readonly string[],
): Promise<ReadonlyMap<string, BlobRef>> {
  const refs = new Map<string, BlobRef>();
  await Promise.all(
    paths.map(async (path) => {
      refs.set(path, currentRefOf(await readFileSnapshot(path)));
    }),
  );
  return refs;
}

function isProtectedBy(roots: readonly string[], path: string): boolean {
  return roots.some((root) => root === path || isInside(root, path));
}

async function canonicalRoots(
  protectedPaths: () => Promise<readonly string[]>,
): Promise<readonly string[]> {
  const roots = await protectedPaths();
  const canonical = await Promise.all(roots.map((root) => realLocation(root)));
  return [...new Set([...roots, ...canonical])];
}

async function protectedChecker(
  protectedPaths: () => Promise<readonly string[]>,
  paths: readonly string[],
): Promise<(path: string) => boolean> {
  const roots = await canonicalRoots(protectedPaths);
  const redirected = new Set<string>();
  for (const path of paths) {
    if (isProtectedBy(roots, path)) {
      continue;
    }
    const resolved = await realLocation(path);
    if (isProtectedBy(roots, resolved)) {
      redirected.add(path);
    }
  }
  return (path) => isProtectedBy(roots, path) || redirected.has(path);
}

async function resolveExistingPath(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissingError(error)) {
      return null;
    }
    throw error;
  }
}

async function applyAction(
  sessionDir: string,
  path: string,
  action: RestoreAction,
  target: BlobRef | undefined,
): Promise<void> {
  if (action === RestoreAction.delete) {
    await rm(path, { force: true });
    return;
  }
  if (target?.kind !== "stored") {
    throw new IpcError(
      IpcErrorCode.INTERNAL,
      `Checkpoint content for ${path} is missing`,
    );
  }
  const text = await readBlobText(sessionDir, target.hash);
  const existing = await resolveExistingPath(path);
  if (existing !== null) {
    await replaceFileAtomically(existing, text);
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeAtomic(path, text);
}

interface RestoreStepInput {
  readonly sessionDir: string;
  readonly fs: CheckpointFs;
  readonly sessionId: string;
  readonly promptSeq: number;
  readonly overwrite: readonly string[];
  readonly protectedPaths: () => Promise<readonly string[]>;
}

async function restoreStep(
  input: RestoreStepInput,
): Promise<RestoreReportView> {
  const { sessionDir, fs, sessionId, promptSeq, overwrite } = input;
  const index = await readIndex(sessionDir);
  const paths = candidatePaths(index.entries, promptSeq);
  const plan = planRestore({
    sessionId,
    promptSeq,
    entries: index.entries,
    current: await currentRefs(paths),
    isProtected: await protectedChecker(input.protectedPaths, paths),
  });
  const targets = rewindTargets(index.entries, promptSeq);
  const overwritePaths = new Set(overwrite);
  const backupId = randomUUID();
  const restored: string[] = [];
  const deleted: string[] = [];
  const skipped: { path: string; reason: RestoreSkipReason }[] = [];
  const backups: RestoreBackup[] = [];
  for (const [fileIndex, file] of plan.files.entries()) {
    const overwritten =
      file.skip !== null &&
      OVERWRITABLE_SKIP_REASONS.includes(file.skip) &&
      overwritePaths.has(file.path);
    if (file.skip !== null && !overwritten) {
      skipped.push({ path: file.path, reason: file.skip });
      continue;
    }
    if (file.action === RestoreAction.none) {
      continue;
    }
    if (overwritten) {
      const outcome = await backupBeforeApply(
        sessionDir,
        backupId,
        fileIndex,
        file.path,
      );
      if (!outcome.ok) {
        skipped.push({
          path: file.path,
          reason: file.skip ?? RestoreSkipReason.unverifiable,
        });
        continue;
      }
      if (outcome.backup !== null) {
        backups.push(outcome.backup);
      }
    }
    await applyAction(
      sessionDir,
      file.path,
      file.action,
      targets.get(file.path),
    );
    if (file.action === RestoreAction.write) {
      restored.push(file.path);
    } else {
      deleted.push(file.path);
    }
  }
  const remaining = index.entries.filter(
    (entry) => entry.promptSeq < promptSeq,
  );
  await writeIndex(sessionDir, fs, { ...index, entries: remaining });
  await collectGarbage(sessionDir, remaining);
  return { restored, deleted, skipped, backups };
}

async function foldStep(
  sessionDir: string,
  fs: CheckpointFs,
  promptSeq: number,
  intoSeq: number,
): Promise<void> {
  const index = await readIndex(sessionDir);
  if (index.entries.every((entry) => entry.promptSeq < promptSeq)) {
    return;
  }
  const entries = index.entries.map((entry) =>
    entry.promptSeq >= promptSeq ? { ...entry, promptSeq: intoSeq } : entry,
  );
  await writeIndex(sessionDir, fs, { ...index, entries });
}

async function planStep(
  sessionDir: string,
  sessionId: string,
  promptSeq: number,
  protectedPaths: () => Promise<readonly string[]>,
): Promise<RestorePlanView> {
  const index = await readIndex(sessionDir);
  const paths = candidatePaths(index.entries, promptSeq);
  return planRestore({
    sessionId,
    promptSeq,
    entries: index.entries,
    current: await currentRefs(paths),
    isProtected: await protectedChecker(protectedPaths, paths),
  });
}

export function createCheckpointStore(
  deps: CheckpointStoreDeps,
): CheckpointStore {
  const fs = deps.fs ?? DEFAULT_FS;
  const mutex = new KeyedMutex();
  const active = new Set<Promise<unknown>>();

  function track<T>(task: Promise<T>): Promise<T> {
    active.add(task);
    const done = (): void => {
      active.delete(task);
    };
    void task.then(done).catch(done);
    return task;
  }

  function sessionDirOf(sessionId: string): string {
    if (!SESSION_ID_SCHEMA.safeParse(sessionId).success) {
      throw new IpcError(IpcErrorCode.VALIDATION, INVALID_SESSION_ID_MESSAGE);
    }
    return join(deps.dir, sessionId);
  }

  async function run<T>(
    sessionId: string,
    task: (sessionDir: string) => Promise<T>,
  ): Promise<T> {
    const sessionDir = sessionDirOf(sessionId);
    return track(mutex.run(sessionId, () => task(sessionDir)));
  }

  return {
    record: (sessionId, edit) => {
      const settled = settleAfter(edit.after);
      return run(sessionId, async (sessionDir) => {
        const corrected = await recordStep(
          sessionDir,
          fs,
          edit,
          settled,
          deps.maxSessionBytes,
        );
        for (const editKey of [...corrected, edit.editKey]) {
          await notifyPositioned(
            sessionDir,
            sessionId,
            editKey,
            deps.onPositionedDiff,
          );
        }
      });
    },
    entries: (sessionId) =>
      run(
        sessionId,
        async (sessionDir) => (await readIndex(sessionDir)).entries,
      ),
    positionedEntries: (sessionId) =>
      run(sessionId, async (sessionDir) => {
        const positioned: PositionedEdit[] = [];
        for (const entry of (await readIndex(sessionDir)).entries) {
          const diff = await positionedDiffOf(sessionDir, entry);
          if (diff !== null) {
            positioned.push({ editKey: entry.editKey, diff });
          }
        }
        return positioned;
      }),
    readBlob: (sessionId, ref) =>
      run(sessionId, async (sessionDir) => {
        if (ref.kind !== "stored") {
          return null;
        }
        try {
          return await readBlobText(sessionDir, ref.hash);
        } catch (error) {
          console.error(
            `the checkpoint blob ${ref.hash} could not be read`,
            error,
          );
          return null;
        }
      }),
    plan: (sessionId, promptSeq) =>
      run(sessionId, (sessionDir) =>
        planStep(sessionDir, sessionId, promptSeq, deps.protectedPaths),
      ),
    restore: (sessionId, promptSeq, overwrite) =>
      run(sessionId, (sessionDir) =>
        restoreStep({
          sessionDir,
          fs,
          sessionId,
          promptSeq,
          overwrite,
          protectedPaths: deps.protectedPaths,
        }),
      ),
    fold: (sessionId, promptSeq, intoSeq) =>
      run(sessionId, (sessionDir) =>
        foldStep(sessionDir, fs, promptSeq, intoSeq),
      ),
    async flush(): Promise<void> {
      while (active.size > 0) {
        await Promise.allSettled([...active]);
      }
    },
  };
}
