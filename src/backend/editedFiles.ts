import { FileChange } from "../domain/events";

import { splitHunks } from "./hunkRevert";
import type {
  EditView,
  EditedFileView,
  FileDiffView,
  SessionEditsView,
  SessionView,
  ToolCallView,
} from "../shared/views";

const KEY_SEPARATOR = "\u0000";
const MAIN_RUN_KEY = "main";
const AGENT_ORCHESTRATOR = "orchestrator";
const AGENT_SESSION = "session";
const COMPLETED_STATUS = "completed";

export interface EditedFilesTracker {
  observeMain(view: SessionView | null): void;
  observeRun(runId: string, view: SessionView | null): void;
  forget(sessionId: string): void;
  views(): readonly SessionEditsView[];
  setPositionedDiff(
    sessionId: string,
    editKey: string,
    diff: FileDiffView,
  ): void;
  markReverted(sessionId: string, record: RevertMarkInput): void;
  clearReverted(sessionId: string, input: ClearRevertedInput): void;
  isWholeReverted(sessionId: string, editKey: string): boolean;
}

export interface EditRevertMark {
  readonly editKey: string;
  readonly hunks: readonly number[];
}

export interface RevertMarkInput {
  readonly editKey: string;
  readonly path: string;
  readonly promptSeq: number;
  readonly whole: boolean;
  readonly marks: readonly EditRevertMark[];
}

export interface RevertRecord {
  readonly editKey: string;
  readonly path: string;
  readonly promptSeq: number;
  readonly whole: readonly string[];
  readonly marks: readonly EditRevertMark[];
}

export interface ClearRevertedInput {
  readonly paths: readonly string[];
  readonly promptSeq: number;
}

export interface PositionedEdit {
  readonly editKey: string;
  readonly diff: FileDiffView;
}

interface SessionState {
  readonly entries: Map<string, StoredEdit>;
  readonly reverted: Map<string, Set<number>>;
  readonly positioned: Map<string, FileDiffView>;
  readonly revertable: Set<string>;
  readonly revertRecords: Map<string, RevertRecord>;
  readonly wholeReverted: Set<string>;
  cwd: string | null;
}

type StoredEdit = Omit<
  EditView,
  "editKey" | "revertedHunks" | "fullyReverted" | "revertable"
>;

function sameDiff(a: FileDiffView, b: FileDiffView): boolean {
  if (a.path !== b.path || a.change !== b.change) {
    return false;
  }
  if ("patch" in a) {
    return "patch" in b && a.patch === b.patch;
  }
  return "omitted" in b && a.omitted === b.omitted;
}

function sameEdit(a: StoredEdit, b: StoredEdit): boolean {
  return (
    a.toolCallId === b.toolCallId &&
    a.runId === b.runId &&
    a.agent === b.agent &&
    sameDiff(a.diff, b.diff)
  );
}

function netFileChange(edits: readonly EditView[]): FileChange {
  if (edits.at(-1)?.diff.change === FileChange.deleted) {
    return FileChange.deleted;
  }
  if (edits[0]?.diff.change === FileChange.created) {
    return FileChange.created;
  }
  return FileChange.modified;
}

export function isEveryHunkReverted(
  diff: FileDiffView,
  revertedHunks: readonly number[],
): boolean {
  if (!("patch" in diff)) {
    return false;
  }
  const indexes = splitHunks(diff.patch).map((_, index) => index);
  return (
    indexes.length > 0 &&
    indexes.every((index) => revertedHunks.includes(index))
  );
}

function buildSessionView(
  sessionId: string,
  state: SessionState,
): SessionEditsView {
  const byPath = new Map<string, EditView[]>();
  for (const [key, edit] of state.entries) {
    const revertedHunks = [...(state.reverted.get(key) ?? [])].toSorted(
      (left, right) => left - right,
    );
    const marked: EditView = {
      ...edit,
      diff: state.positioned.get(key) ?? edit.diff,
      editKey: key,
      revertedHunks,
      fullyReverted:
        state.wholeReverted.has(key) ||
        isEveryHunkReverted(
          state.positioned.get(key) ?? edit.diff,
          revertedHunks,
        ),
      revertable: state.revertable.has(key),
    };
    const list = byPath.get(marked.diff.path);
    if (list === undefined) {
      byPath.set(marked.diff.path, [marked]);
    } else {
      list.push(marked);
    }
  }
  const files: EditedFileView[] = [];
  for (const [path, edits] of byPath) {
    files.push({
      path,
      change: netFileChange(edits),
      edits,
    });
  }
  return { sessionId, files };
}

export function editKey(
  runId: string | null,
  toolCallId: string,
  index: number,
): string {
  return `${runId ?? MAIN_RUN_KEY}${KEY_SEPARATOR}${toolCallId}${KEY_SEPARATOR}${String(index)}`;
}

function completedDiffCalls(
  toolCalls: readonly ToolCallView[],
): readonly ToolCallView[] {
  return toolCalls.filter(
    (call) => call.status === COMPLETED_STATUS && call.diffs !== undefined,
  );
}

interface MergeEditsInput {
  readonly sessions: Map<string, SessionState>;
  readonly sessionId: string;
  readonly runId: string | null;
  readonly agent: string;
  readonly calls: readonly ToolCallView[];
}

function replaceCallEdits(
  state: SessionState,
  call: ToolCallView,
  runId: string | null,
  agent: string,
): boolean {
  const diffs = call.diffs ?? [];
  const prefix = `${runId ?? MAIN_RUN_KEY}${KEY_SEPARATOR}${call.toolCallId}${KEY_SEPARATOR}`;
  let changed = false;
  for (const key of [...state.entries.keys()]) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const index = Number(key.slice(prefix.length));
    if (index >= diffs.length) {
      state.entries.delete(key);
      state.reverted.delete(key);
      state.positioned.delete(key);
      state.revertable.delete(key);
      state.wholeReverted.delete(key);
      changed = true;
    }
  }
  for (const [index, diff] of diffs.entries()) {
    const key = editKey(runId, call.toolCallId, index);
    const next: StoredEdit = {
      toolCallId: call.toolCallId,
      runId,
      agent,
      diff,
    };
    const existing = state.entries.get(key);
    if (existing === undefined || !sameEdit(existing, next)) {
      state.entries.set(key, next);
      changed = true;
    }
  }
  return changed;
}

function mergeEdits({
  sessions,
  sessionId,
  runId,
  agent,
  calls,
}: MergeEditsInput): boolean {
  let state = sessions.get(sessionId);
  let changed = false;
  for (const call of calls) {
    const diffs = call.diffs ?? [];
    if (state === undefined) {
      if (diffs.length === 0) {
        continue;
      }
      state = {
        entries: new Map(),
        reverted: new Map(),
        positioned: new Map(),
        revertable: new Set(),
        revertRecords: new Map(),
        wholeReverted: new Set(),
        cwd: null,
      };
      sessions.set(sessionId, state);
    }
    if (replaceCallEdits(state, call, runId, agent)) {
      changed = true;
    }
  }
  return changed;
}

function applyHunkMark(
  state: SessionState,
  mark: EditRevertMark,
): readonly number[] {
  if (!state.entries.has(mark.editKey)) {
    return [];
  }
  const hunks = state.reverted.get(mark.editKey) ?? new Set<number>();
  const added = mark.hunks.filter((hunk) => !hunks.has(hunk));
  for (const hunk of added) {
    hunks.add(hunk);
  }
  state.reverted.set(mark.editKey, hunks);
  return added;
}

function applyWholeMark(state: SessionState, editKey: string): boolean {
  if (!state.entries.has(editKey) || state.wholeReverted.has(editKey)) {
    return false;
  }
  state.wholeReverted.add(editKey);
  return true;
}

function clearMark(state: SessionState, mark: EditRevertMark): boolean {
  const hunks = state.reverted.get(mark.editKey);
  if (hunks === undefined) {
    return false;
  }
  let changed = false;
  for (const hunk of mark.hunks) {
    if (hunks.delete(hunk)) {
      changed = true;
    }
  }
  if (hunks.size === 0) {
    state.reverted.delete(mark.editKey);
  }
  return changed;
}

function clearRecordMarks(state: SessionState, record: RevertRecord): boolean {
  let changed = false;
  for (const editKey of record.whole) {
    if (state.wholeReverted.delete(editKey)) {
      changed = true;
    }
  }
  for (const mark of record.marks) {
    if (clearMark(state, mark)) {
      changed = true;
    }
  }
  return changed;
}

function undoneRecords(
  state: SessionState,
  input: ClearRevertedInput,
): readonly RevertRecord[] {
  const targets = new Set(input.paths);
  return [...state.revertRecords.values()].filter(
    (record) => record.promptSeq >= input.promptSeq && targets.has(record.path),
  );
}

export function createEditedFilesTracker(deps: {
  readonly ownerOf: (runId: string) => string | null;
  readonly publish: (edits: SessionEditsView) => void;
  readonly positioned?: (
    sessionId: string,
  ) => Promise<readonly PositionedEdit[]>;
}): EditedFilesTracker {
  const sessions = new Map<string, SessionState>();
  const runOwners = new Map<string, string>();
  const hydrated = new Set<string>();

  function applyPositioned(
    sessionId: string,
    entries: readonly PositionedEdit[],
  ): void {
    const state = sessions.get(sessionId);
    if (state === undefined) {
      return;
    }
    let changed = false;
    for (const entry of entries) {
      const edit = state.entries.get(entry.editKey);
      if (edit === undefined) {
        continue;
      }
      if (!state.revertable.has(entry.editKey)) {
        state.revertable.add(entry.editKey);
        changed = true;
      }
      const current = state.positioned.get(entry.editKey) ?? edit.diff;
      const next: FileDiffView = { ...entry.diff, path: edit.diff.path };
      if (sameDiff(current, next)) {
        continue;
      }
      state.positioned.set(entry.editKey, next);
      changed = true;
    }
    if (changed) {
      deps.publish(buildSessionView(sessionId, state));
    }
  }

  function hydrate(sessionId: string): void {
    if (deps.positioned === undefined || hydrated.has(sessionId)) {
      return;
    }
    hydrated.add(sessionId);
    void deps
      .positioned(sessionId)
      .then((entries) => {
        applyPositioned(sessionId, entries);
      })
      .catch((error: unknown) => {
        console.error("positioned diffs could not be loaded", error);
      });
  }

  function resolveOwner(runId: string): string | null {
    const cached = runOwners.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const owner = deps.ownerOf(runId);
    if (owner !== null) {
      runOwners.set(runId, owner);
    }
    return owner;
  }

  function record(
    sessionId: string,
    runId: string | null,
    agent: string,
    toolCalls: readonly ToolCallView[],
  ): void {
    const calls = completedDiffCalls(toolCalls);
    if (calls.length === 0) {
      return;
    }
    if (mergeEdits({ sessions, sessionId, runId, agent, calls })) {
      const state = sessions.get(sessionId);
      if (state !== undefined) {
        deps.publish(buildSessionView(sessionId, state));
      }
    }
  }

  return {
    observeMain(view) {
      if (view !== null) {
        const agent = view.orchestrate ? AGENT_ORCHESTRATOR : AGENT_SESSION;
        record(view.id, null, agent, view.toolCalls);
        const state = sessions.get(view.id);
        if (state !== undefined) {
          state.cwd = view.cwd;
        }
        hydrate(view.id);
      }
    },
    observeRun(runId, view) {
      if (view === null) {
        return;
      }
      const owner = resolveOwner(runId);
      if (owner !== null) {
        record(owner, runId, view.flowRef?.nodeId ?? runId, view.toolCalls);
      }
    },
    forget(sessionId) {
      sessions.delete(sessionId);
      hydrated.delete(sessionId);
    },
    views() {
      return [...sessions]
        .filter(([, state]) => state.entries.size > 0)
        .map(([sessionId, state]) => buildSessionView(sessionId, state));
    },
    setPositionedDiff(sessionId, editKey, diff) {
      applyPositioned(sessionId, [{ editKey, diff }]);
    },
    markReverted(sessionId, record) {
      const state = sessions.get(sessionId);
      if (state === undefined) {
        return;
      }
      const applied: EditRevertMark[] = [];
      const whole: string[] = [];
      for (const mark of record.marks) {
        const added = applyHunkMark(state, mark);
        if (added.length > 0) {
          applied.push({ editKey: mark.editKey, hunks: added });
        }
        if (record.whole && applyWholeMark(state, mark.editKey)) {
          whole.push(mark.editKey);
        }
      }
      state.revertRecords.set(record.editKey, {
        ...record,
        whole,
        marks: applied,
      });
      if (applied.length > 0 || whole.length > 0) {
        deps.publish(buildSessionView(sessionId, state));
      }
    },
    clearReverted(sessionId, input) {
      const state = sessions.get(sessionId);
      if (state === undefined) {
        return;
      }
      let changed = false;
      for (const record of undoneRecords(state, input)) {
        state.revertRecords.delete(record.editKey);
        if (clearRecordMarks(state, record)) {
          changed = true;
        }
      }
      if (changed) {
        deps.publish(buildSessionView(sessionId, state));
      }
    },
    isWholeReverted(sessionId, editKey) {
      return sessions.get(sessionId)?.wholeReverted.has(editKey) ?? false;
    },
  };
}
