import { useId, useState, type JSX } from "react";

import { IpcErrorCode, type ParamsMap } from "../../shared/protocol";
import type {
  EditView,
  EditedFileView,
  FileDiffView,
  SessionEditsView,
} from "../../shared/views";

import { IpcRemoteError, type IpcClient } from "../ipc";
import { relativePath } from "../paths";
import { useApp } from "../services";
import { useAsyncAction } from "../useAsyncAction";

import { CHANGE_LABELS, DiffBlock } from "./DiffBlock";
import { Dialog } from "./Dialog";
import { DIFF_REVIEW_STRINGS } from "./diffReviewStrings";

const HUNK_PREFIX = "@@";
const ADD_PREFIX = "+";
const DEL_PREFIX = "-";
const LINE_BREAK = "\n";
const FILE_TARGET_KIND = "file";
const HUNK_TARGET_KIND = "hunk";
const FILE_CHANGED_MARKER = "changed";
const FILE_BLOCK = "file";
const FLOW_BLOCK = "flow";
const INEXACT_BLOCK = "inexact";

type BlockKind = typeof FILE_BLOCK | typeof FLOW_BLOCK | typeof INEXACT_BLOCK;

export interface EditedFilesPanelProps {
  edits: SessionEditsView | null;
  cwd: string | null;
  sessionId: string | null;
  turnInFlight: boolean;
  flowRunOpen: boolean;
}

interface LineCounts {
  readonly added: number;
  readonly removed: number;
}

type RevertTarget = ParamsMap["session/revertEdits"]["target"];

function countLines(edits: readonly EditView[]): LineCounts {
  let added = 0;
  let removed = 0;
  for (const edit of edits) {
    if (!("patch" in edit.diff) || edit.diff.patch === "") {
      continue;
    }
    for (const line of edit.diff.patch.split(LINE_BREAK)) {
      if (line.startsWith(HUNK_PREFIX)) {
        continue;
      }
      if (line.startsWith(ADD_PREFIX)) {
        added += 1;
      } else if (line.startsWith(DEL_PREFIX)) {
        removed += 1;
      }
    }
  }
  return { added, removed };
}

function splitHunks(patch: string): readonly string[] {
  const hunks: string[][] = [];
  for (const line of patch.split(LINE_BREAK)) {
    if (line.startsWith(HUNK_PREFIX)) {
      hunks.push([line]);
      continue;
    }
    hunks.at(-1)?.push(line);
  }
  return hunks.map((lines) => lines.join(LINE_BREAK));
}

function firstLineOf(text: string): string {
  const [first] = text.split(LINE_BREAK);
  return first ?? text;
}

function hunkDiff(edit: EditView, hunk: string): FileDiffView {
  return { path: edit.diff.path, change: edit.diff.change, patch: hunk };
}

function hunkTarget(editKey: string, hunkIndex: number): RevertTarget {
  return { kind: HUNK_TARGET_KIND, editKey, hunkIndex };
}

function isFileChangedConflict(caught: unknown): boolean {
  return (
    caught instanceof IpcRemoteError &&
    caught.code === IpcErrorCode.CONFLICT &&
    caught.message.includes(FILE_CHANGED_MARKER)
  );
}

async function requestRevert(
  client: IpcClient,
  sessionId: string,
  path: string,
  target: RevertTarget,
): Promise<void> {
  try {
    await client.request("session/revertEdits", { sessionId, path, target });
  } catch (caught: unknown) {
    throw new Error(
      isFileChangedConflict(caught)
        ? DIFF_REVIEW_STRINGS.revertConflict
        : DIFF_REVIEW_STRINGS.revertFailed,
      { cause: caught },
    );
  }
}

interface HunkRowProps {
  readonly edit: EditView;
  readonly hunk: string;
  readonly hunkIndex: number;
  readonly sessionId: string | null;
  readonly reasonId: string;
  readonly blocked: boolean;
  readonly pending: boolean;
  readonly onRevert: (editKey: string, hunkIndex: number) => void;
}

function HunkRow({
  edit,
  hunk,
  hunkIndex,
  sessionId,
  reasonId,
  blocked,
  pending,
  onRevert,
}: HunkRowProps): JSX.Element {
  const reverted = edit.revertedHunks.includes(hunkIndex);
  return (
    <div className="edited-file-hunk">
      <DiffBlock diff={hunkDiff(edit, hunk)} />
      {reverted ? (
        <span className="edited-file-badge">
          {DIFF_REVIEW_STRINGS.revertedBadge}
        </span>
      ) : (
        sessionId !== null && (
          <button
            type="button"
            className="btn"
            disabled={blocked || pending}
            aria-label={`${DIFF_REVIEW_STRINGS.revertHunk} ${firstLineOf(hunk)}`}
            aria-describedby={blocked ? reasonId : undefined}
            onClick={() => {
              onRevert(edit.editKey, hunkIndex);
            }}
          >
            {DIFF_REVIEW_STRINGS.revertHunk}
          </button>
        )
      )}
    </div>
  );
}

function blockKindOf(edit: EditView, fileBlocked: boolean): BlockKind | null {
  if (fileBlocked) {
    return FILE_BLOCK;
  }
  if (edit.runId !== null) {
    return FLOW_BLOCK;
  }
  return edit.revertable ? null : INEXACT_BLOCK;
}

function reasonIdOf(
  kind: BlockKind | null,
  fileReasonId: string,
  flowReasonId: string,
  inexactReasonId: string,
): string {
  if (kind === FLOW_BLOCK) {
    return flowReasonId;
  }
  if (kind === INEXACT_BLOCK) {
    return inexactReasonId;
  }
  return fileReasonId;
}

interface EditSectionProps {
  readonly edit: EditView;
  readonly editIndex: number;
  readonly sessionId: string | null;
  readonly fileBlocked: boolean;
  readonly fileReasonId: string;
  readonly pending: boolean;
  readonly onRevertHunk: (editKey: string, hunkIndex: number) => void;
}

function EditSection({
  edit,
  editIndex,
  sessionId,
  fileBlocked,
  fileReasonId,
  pending,
  onRevertHunk,
}: EditSectionProps): JSX.Element {
  const flowReasonId = `${fileReasonId}-flow-${String(editIndex)}`;
  const inexactReasonId = `${fileReasonId}-inexact-${String(editIndex)}`;
  const blockKind = blockKindOf(edit, fileBlocked);
  const blocked = blockKind !== null;
  const reasonId = reasonIdOf(
    blockKind,
    fileReasonId,
    flowReasonId,
    inexactReasonId,
  );
  const hunks = "patch" in edit.diff ? splitHunks(edit.diff.patch) : [];
  return (
    <div className="edited-file-edit">
      <span className="edited-file-agent">{edit.agent}</span>
      {hunks.length === 0 ? (
        <>
          <DiffBlock diff={edit.diff} />
          {"omitted" in edit.diff && (
            <p className="edited-file-reason">
              {DIFF_REVIEW_STRINGS.revertUnavailableOmitted}
            </p>
          )}
        </>
      ) : (
        hunks.map((hunk, hunkIndex) => (
          <HunkRow
            key={hunkIndex}
            edit={edit}
            hunk={hunk}
            hunkIndex={hunkIndex}
            sessionId={sessionId}
            reasonId={reasonId}
            blocked={blocked}
            pending={pending}
            onRevert={onRevertHunk}
          />
        ))
      )}
      {blockKind === FLOW_BLOCK && (
        <p id={flowReasonId} className="edited-file-reason">
          {DIFF_REVIEW_STRINGS.revertUnavailableFlow}
        </p>
      )}
      {blockKind === INEXACT_BLOCK && (
        <p id={inexactReasonId} className="edited-file-reason">
          {DIFF_REVIEW_STRINGS.revertUnavailableInexact}
        </p>
      )}
    </div>
  );
}

interface FileRowProps {
  readonly file: EditedFileView;
  readonly cwd: string | null;
  readonly expanded: boolean;
  readonly sessionId: string | null;
  readonly turnInFlight: boolean;
  readonly flowRunOpen: boolean;
  readonly onToggle: () => void;
}

function FileRow({
  file,
  cwd,
  expanded,
  sessionId,
  turnInFlight,
  flowRunOpen,
  onToggle,
}: FileRowProps): JSX.Element {
  const { client } = useApp();
  const revert = useAsyncAction();
  const reasonId = useId();
  const [confirming, setConfirming] = useState(false);
  const shownPath = relativePath(file.path, cwd);
  const { added, removed } = countLines(file.edits);
  const editLabel =
    file.edits.length === 1 ? "1 edit" : `${String(file.edits.length)} edits`;
  const mainEdits = file.edits.filter((edit) => edit.runId === null);
  const allFlow = mainEdits.length === 0;
  const showFileBadge =
    mainEdits.length > 0 && mainEdits.every((edit) => edit.fullyReverted);
  const pendingInexact = mainEdits.some(
    (edit) => !edit.fullyReverted && !edit.revertable,
  );
  const fileReason = turnInFlight
    ? DIFF_REVIEW_STRINGS.revertBlockedTurn
    : flowRunOpen
      ? DIFF_REVIEW_STRINGS.revertBlockedFlowRun
      : allFlow
        ? DIFF_REVIEW_STRINGS.revertUnavailableFlow
        : pendingInexact
          ? DIFF_REVIEW_STRINGS.revertUnavailableInexact
          : null;
  const fileBlocked = !showFileBadge && fileReason !== null;
  const hardBlocked = turnInFlight || flowRunOpen || allFlow;

  const revertHunk = (editKey: string, hunkIndex: number): void => {
    if (sessionId === null) {
      return;
    }
    void revert.run(() =>
      requestRevert(
        client,
        sessionId,
        file.path,
        hunkTarget(editKey, hunkIndex),
      ),
    );
  };
  const revertFile = (): void => {
    if (sessionId === null) {
      return;
    }
    setConfirming(false);
    void revert.run(() =>
      requestRevert(client, sessionId, file.path, {
        kind: FILE_TARGET_KIND,
      }),
    );
  };

  return (
    <li className="edited-file-item">
      <div className="edited-file-head">
        <button
          type="button"
          className="edited-file-row"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span className="edited-file-path" title={file.path}>
            {shownPath}
          </span>
          <span className="edited-file-meta">
            <span>{CHANGE_LABELS[file.change]}</span>
            <span>{editLabel}</span>
            <span className="edited-file-stats">
              {`+${String(added)} \u2212${String(removed)}`}
            </span>
          </span>
        </button>
        {showFileBadge ? (
          <span className="edited-file-badge">
            {DIFF_REVIEW_STRINGS.revertedBadge}
          </span>
        ) : (
          sessionId !== null && (
            <button
              type="button"
              className="btn"
              disabled={fileBlocked || revert.pending}
              aria-describedby={fileBlocked ? reasonId : undefined}
              onClick={() => {
                setConfirming(true);
              }}
            >
              {DIFF_REVIEW_STRINGS.revertFile}
            </button>
          )
        )}
      </div>
      {!showFileBadge && fileReason !== null && (
        <p id={reasonId} className="edited-file-reason">
          {fileReason}
        </p>
      )}
      {expanded && (
        <div className="edited-file-edits">
          {file.edits.map((edit, index) => (
            <EditSection
              key={`${edit.runId ?? "main"}:${edit.toolCallId}:${String(index)}`}
              edit={edit}
              editIndex={index}
              sessionId={sessionId}
              fileBlocked={hardBlocked}
              fileReasonId={reasonId}
              pending={revert.pending}
              onRevertHunk={revertHunk}
            />
          ))}
        </div>
      )}
      {revert.error !== null && (
        <p className="error" role="alert">
          {revert.error}
        </p>
      )}
      {confirming && sessionId !== null && (
        <Dialog
          title={DIFF_REVIEW_STRINGS.revertConfirmFileTitle(shownPath)}
          onClose={() => {
            setConfirming(false);
          }}
        >
          <p>{DIFF_REVIEW_STRINGS.revertConfirmFileBody}</p>
          <div className="dialog-actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                setConfirming(false);
              }}
            >
              {DIFF_REVIEW_STRINGS.revertConfirmCancel}
            </button>
            <button
              type="button"
              className="btn pri"
              disabled={revert.pending}
              onClick={revertFile}
            >
              {DIFF_REVIEW_STRINGS.revertConfirmAction}
            </button>
          </div>
        </Dialog>
      )}
    </li>
  );
}

export function EditedFilesPanel({
  edits,
  cwd,
  sessionId,
  turnInFlight,
  flowRunOpen,
}: EditedFilesPanelProps): JSX.Element {
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const files = edits?.files ?? [];

  function togglePath(path: string): void {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }

  return (
    <section className="panel edited-files" aria-label="Edited files">
      <div className="edited-files-head">
        <h2 className="sec">Edited files</h2>
        <span className="edited-files-count">{files.length}</span>
      </div>
      {files.length === 0 ? (
        <p className="empty">No edited files yet.</p>
      ) : (
        <>
          <p className="edited-files-explainer">
            {DIFF_REVIEW_STRINGS.revertExplainer}
          </p>
          <ul className="edited-files-list">
            {files.map((file) => (
              <FileRow
                key={file.path}
                file={file}
                cwd={cwd}
                expanded={expandedPaths.has(file.path)}
                sessionId={sessionId}
                turnInFlight={turnInFlight}
                flowRunOpen={flowRunOpen}
                onToggle={() => {
                  togglePath(file.path);
                }}
              />
            ))}
          </ul>
        </>
      )}
      <p className="edited-files-note">
        Edits made through shell commands are not tracked.
      </p>
    </section>
  );
}
