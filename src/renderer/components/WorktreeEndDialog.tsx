import { useEffect, useState, type JSX } from "react";

import { MergeStatus } from "../../domain/types";
import type {
  MergeOutcomeView,
  RepoInfoView,
  SessionWorktreeView,
  WorktreeStatusView,
} from "../../shared/views";
import { errorMessage } from "../errorMessage";
import type { IpcClient } from "../ipc";
import { useApp } from "../services";
import { useAsyncAction, type AsyncAction } from "../useAsyncAction";

import { Dialog } from "./Dialog";
import { WORKTREE_STRINGS } from "./worktreeStrings";

export interface WorktreeEndDialogProps {
  readonly worktree: SessionWorktreeView;
  readonly onClose: () => void;
}

type StatusLoad =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly status: WorktreeStatusView;
      readonly target: string | null;
    }
  | { readonly kind: "failed"; readonly message: string };

type Stage =
  | { readonly kind: "main" }
  | { readonly kind: "confirmRemove" }
  | { readonly kind: "merged"; readonly target: string }
  | {
      readonly kind: "conflict";
      readonly target: string;
      readonly files: readonly string[];
    }
  | { readonly kind: "removed" }
  | { readonly kind: "pullRequest"; readonly url: string }
  | { readonly kind: "pushed" };

interface RemovalActions {
  readonly remove: (discard: boolean) => void;
  readonly requestRemove: (status: WorktreeStatusView) => void;
  readonly cancelConfirm: () => void;
}

interface StageControl {
  readonly setStage: (stage: Stage) => void;
  readonly reload: () => void;
}

interface MergeActions {
  readonly merge: (target: string) => void;
  readonly finishMerge: (target: string) => void;
  readonly abortMerge: () => void;
}

interface StatusSummaryProps {
  readonly status: WorktreeStatusView;
  readonly base: string;
}

interface MainStageProps {
  readonly status: WorktreeStatusView;
  readonly target: string | null;
  readonly worktree: SessionWorktreeView;
  readonly busy: boolean;
  readonly onKeep: () => void;
  readonly removal: RemovalActions;
  readonly merge: (target: string) => void;
  readonly onPublish: () => void;
}

interface ConfirmStageProps {
  readonly status: WorktreeStatusView;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

interface MergedStageProps {
  readonly target: string;
  readonly busy: boolean;
  readonly onKeep: () => void;
  readonly onRemove: () => void;
}

interface ConflictStageProps {
  readonly target: string;
  readonly files: readonly string[];
  readonly busy: boolean;
  readonly onAbort: () => void;
  readonly onFinish: () => void;
}

interface PullRequestStageProps {
  readonly url: string;
  readonly busy: boolean;
  readonly onOpen: (url: string) => void;
}

interface LoadedStageProps {
  readonly stage: Stage;
  readonly status: WorktreeStatusView;
  readonly target: string | null;
  readonly worktree: SessionWorktreeView;
  readonly busy: boolean;
  readonly onKeep: () => void;
  readonly removal: RemovalActions;
  readonly merging: MergeActions;
  readonly onPublish: () => void;
  readonly onOpenExternal: (url: string) => void;
}

function targetOf(repo: RepoInfoView | null): string | null {
  return repo === null ? null : repo.currentBranch;
}

function applyMergeOutcome(
  outcome: MergeOutcomeView,
  target: string,
  setStage: (stage: Stage) => void,
): void {
  if (outcome.status === MergeStatus.merged) {
    setStage({ kind: "merged", target });
    return;
  }
  setStage({ kind: "conflict", target, files: outcome.files });
}

function removalActions(
  client: IpcClient,
  worktree: SessionWorktreeView,
  action: AsyncAction,
  control: StageControl,
): RemovalActions {
  const remove = (discard: boolean): void => {
    void action.run(async () => {
      await client.request("worktree/remove", {
        path: worktree.path,
        discard,
      });
      control.setStage({ kind: "removed" });
    });
  };
  const requestRemove = (status: WorktreeStatusView): void => {
    if (status.dirtyFiles.length > 0 || status.unmergedCommits.length > 0) {
      control.setStage({ kind: "confirmRemove" });
      return;
    }
    remove(false);
  };
  return {
    remove,
    requestRemove,
    cancelConfirm: () => {
      control.setStage({ kind: "main" });
    },
  };
}

function mergeActions(
  client: IpcClient,
  worktree: SessionWorktreeView,
  action: AsyncAction,
  control: StageControl,
): MergeActions {
  const merge = (target: string): void => {
    void action.run(async () => {
      const outcome = await client.request("worktree/merge", {
        path: worktree.path,
      });
      applyMergeOutcome(outcome, target, control.setStage);
    });
  };
  const finishMerge = (target: string): void => {
    void action.run(async () => {
      const outcome = await client.request("worktree/finishMerge", {
        path: worktree.path,
      });
      applyMergeOutcome(outcome, target, control.setStage);
    });
  };
  const abortMerge = (): void => {
    void action.run(async () => {
      await client.request("worktree/abortMerge", { path: worktree.path });
      control.setStage({ kind: "main" });
      control.reload();
    });
  };
  return { merge, finishMerge, abortMerge };
}

function publishAction(
  client: IpcClient,
  worktree: SessionWorktreeView,
  action: AsyncAction,
  control: StageControl,
): () => void {
  return (): void => {
    void action.run(async () => {
      const result = await client.request("worktree/publish", {
        path: worktree.path,
      });
      switch (result.kind) {
        case "pullRequest":
          control.setStage({ kind: "pullRequest", url: result.url });
          return;
        case "compare":
          await window.codeweave.openLink(result.url);
          control.setStage({ kind: "pushed" });
          return;
        case "pushed":
          control.setStage({ kind: "pushed" });
          return;
      }
    });
  };
}

function externalOpener(action: AsyncAction): (url: string) => void {
  return (url: string): void => {
    void window.codeweave.openLink(url).catch((error: unknown) => {
      action.setError(errorMessage(error));
    });
  };
}

function useWorktreeStatus(
  client: IpcClient,
  worktree: SessionWorktreeView,
): { readonly load: StatusLoad; readonly reload: () => void } {
  const [load, setLoad] = useState<StatusLoad>({ kind: "loading" });
  const [reloadCount, setReloadCount] = useState(0);

  useEffect(() => {
    let active = true;
    const run = async (): Promise<void> => {
      try {
        const [status, repo] = await Promise.all([
          client.request("worktree/status", { path: worktree.path }),
          client.request("git/repoInfo", { cwd: worktree.projectRoot }),
        ]);
        if (active) {
          setLoad({ kind: "ready", status, target: targetOf(repo) });
        }
      } catch (error: unknown) {
        console.warn("Could not read the worktree status", error);
        if (active) {
          setLoad({ kind: "failed", message: errorMessage(error) });
        }
      }
    };
    void run();
    return () => {
      active = false;
    };
  }, [client, worktree.path, worktree.projectRoot, reloadCount]);

  return {
    load,
    reload: () => {
      setReloadCount((count) => count + 1);
    },
  };
}

function StatusSummary({ status, base }: StatusSummaryProps): JSX.Element {
  if (status.dirtyFiles.length === 0 && status.unmergedCommits.length === 0) {
    return <p>{WORKTREE_STRINGS.statusClean(base)}</p>;
  }
  return (
    <>
      {status.dirtyFiles.length > 0 && (
        <p>{WORKTREE_STRINGS.statusDirty(status.dirtyFiles.length)}</p>
      )}
      {status.unmergedCommits.length > 0 && (
        <p>
          {WORKTREE_STRINGS.statusUnmerged(status.unmergedCommits.length, base)}
        </p>
      )}
    </>
  );
}

type MainActionsProps = Omit<MainStageProps, "worktree">;

function MainActions({
  status,
  target,
  busy,
  onKeep,
  removal,
  merge,
  onPublish,
}: MainActionsProps): JSX.Element {
  const inUse = status.liveSessionIds.length > 0;
  return (
    <div className="dialog-actions">
      <button
        type="button"
        className="btn"
        autoFocus
        disabled={busy}
        onClick={onKeep}
      >
        {WORKTREE_STRINGS.keepAction}
      </button>
      <button
        type="button"
        className="btn"
        disabled={busy || inUse}
        onClick={() => {
          removal.requestRemove(status);
        }}
      >
        {WORKTREE_STRINGS.removeAction}
      </button>
      {target !== null && (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            merge(target);
          }}
        >
          {WORKTREE_STRINGS.mergeAction(target)}
        </button>
      )}
      <button type="button" className="btn" disabled={busy} onClick={onPublish}>
        {status.ghAvailable
          ? WORKTREE_STRINGS.pullRequestAction
          : WORKTREE_STRINGS.pushCompareAction}
      </button>
    </div>
  );
}

function MainStage({
  status,
  target,
  worktree,
  busy,
  onKeep,
  removal,
  merge,
  onPublish,
}: MainStageProps): JSX.Element {
  return (
    <>
      <StatusSummary status={status} base={target ?? worktree.baseBranch} />
      {status.liveSessionIds.length > 0 && (
        <p className="empty">{WORKTREE_STRINGS.statusInUse}</p>
      )}
      <MainActions
        status={status}
        target={target}
        busy={busy}
        onKeep={onKeep}
        removal={removal}
        merge={merge}
        onPublish={onPublish}
      />
    </>
  );
}

function ConfirmStage({
  status,
  busy,
  onCancel,
  onConfirm,
}: ConfirmStageProps): JSX.Element {
  return (
    <>
      <h3>{WORKTREE_STRINGS.confirmTitle}</h3>
      <p>{WORKTREE_STRINGS.confirmBody}</p>
      {status.dirtyFiles.length > 0 && (
        <ul>
          {status.dirtyFiles.map((file) => (
            <li key={file}>{file}</li>
          ))}
        </ul>
      )}
      {status.unmergedCommits.length > 0 && (
        <ul>
          {status.unmergedCommits.map((commit) => (
            <li key={commit}>{commit}</li>
          ))}
        </ul>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={onCancel}
        >
          {WORKTREE_STRINGS.cancelAction}
        </button>
        <button
          type="button"
          className="btn pri"
          disabled={busy}
          onClick={onConfirm}
        >
          {WORKTREE_STRINGS.confirmAction}
        </button>
      </div>
    </>
  );
}

function MergedStage({
  target,
  busy,
  onKeep,
  onRemove,
}: MergedStageProps): JSX.Element {
  return (
    <>
      <p>{WORKTREE_STRINGS.mergedNotice(target)}</p>
      <p>{WORKTREE_STRINGS.removeAfterMergePrompt}</p>
      <div className="dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onKeep}>
          {WORKTREE_STRINGS.keepAction}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={onRemove}
        >
          {WORKTREE_STRINGS.removeAction}
        </button>
      </div>
    </>
  );
}

function ConflictStage({
  target,
  files,
  busy,
  onAbort,
  onFinish,
}: ConflictStageProps): JSX.Element {
  return (
    <>
      <p>{WORKTREE_STRINGS.mergeConflictBody(target)}</p>
      <p>{WORKTREE_STRINGS.conflictFilesLabel}</p>
      <ul>
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
      <div className="dialog-actions">
        <button type="button" className="btn" disabled={busy} onClick={onAbort}>
          {WORKTREE_STRINGS.abortMergeAction}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={onFinish}
        >
          {WORKTREE_STRINGS.finishMergeAction}
        </button>
      </div>
    </>
  );
}

function PullRequestStage({
  url,
  busy,
  onOpen,
}: PullRequestStageProps): JSX.Element {
  return (
    <>
      <p>{WORKTREE_STRINGS.pullRequestCreated}</p>
      <p>{url}</p>
      <div className="dialog-actions">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            onOpen(url);
          }}
        >
          {WORKTREE_STRINGS.openPullRequestAction}
        </button>
      </div>
    </>
  );
}

type ResultStage = Extract<
  Stage,
  { readonly kind: "conflict" | "pullRequest" | "pushed" }
>;

interface ResultStageProps {
  readonly stage: ResultStage;
  readonly worktree: SessionWorktreeView;
  readonly busy: boolean;
  readonly merging: MergeActions;
  readonly onOpenExternal: (url: string) => void;
}

function ResultStage({
  stage,
  worktree,
  busy,
  merging,
  onOpenExternal,
}: ResultStageProps): JSX.Element {
  switch (stage.kind) {
    case "conflict":
      return (
        <ConflictStage
          target={stage.target}
          files={stage.files}
          busy={busy}
          onAbort={merging.abortMerge}
          onFinish={() => {
            merging.finishMerge(stage.target);
          }}
        />
      );
    case "pullRequest":
      return (
        <PullRequestStage url={stage.url} busy={busy} onOpen={onOpenExternal} />
      );
    case "pushed":
      return <p>{WORKTREE_STRINGS.pushedNotice(worktree.branch)}</p>;
  }
}

type LoadedResultKind = Extract<
  Stage,
  { readonly kind: "merged" | "conflict" | "pullRequest" | "pushed" }
>;

interface LoadedResultStageProps {
  readonly stage: LoadedResultKind;
  readonly worktree: SessionWorktreeView;
  readonly busy: boolean;
  readonly onKeep: () => void;
  readonly removal: RemovalActions;
  readonly merging: MergeActions;
  readonly onOpenExternal: (url: string) => void;
}

function LoadedResultStage({
  stage,
  worktree,
  busy,
  onKeep,
  removal,
  merging,
  onOpenExternal,
}: LoadedResultStageProps): JSX.Element {
  if (stage.kind === "merged") {
    return (
      <MergedStage
        target={stage.target}
        busy={busy}
        onKeep={onKeep}
        onRemove={() => {
          removal.remove(false);
        }}
      />
    );
  }
  return (
    <ResultStage
      stage={stage}
      worktree={worktree}
      busy={busy}
      merging={merging}
      onOpenExternal={onOpenExternal}
    />
  );
}

function LoadedStage({
  stage,
  status,
  target,
  worktree,
  busy,
  onKeep,
  removal,
  merging,
  onPublish,
  onOpenExternal,
}: LoadedStageProps): JSX.Element {
  switch (stage.kind) {
    case "main":
      return (
        <MainStage
          status={status}
          target={target}
          worktree={worktree}
          busy={busy}
          onKeep={onKeep}
          removal={removal}
          merge={merging.merge}
          onPublish={onPublish}
        />
      );
    case "confirmRemove":
      return (
        <ConfirmStage
          status={status}
          busy={busy}
          onCancel={removal.cancelConfirm}
          onConfirm={() => {
            removal.remove(true);
          }}
        />
      );
    case "removed":
      return <p>{WORKTREE_STRINGS.removedNotice}</p>;
    default:
      return (
        <LoadedResultStage
          stage={stage}
          worktree={worktree}
          busy={busy}
          onKeep={onKeep}
          removal={removal}
          merging={merging}
          onOpenExternal={onOpenExternal}
        />
      );
  }
}

export function WorktreeEndDialog({
  worktree,
  onClose,
}: WorktreeEndDialogProps): JSX.Element {
  const { client } = useApp();
  const action = useAsyncAction();
  const [stage, setStage] = useState<Stage>({ kind: "main" });
  const { load, reload } = useWorktreeStatus(client, worktree);
  const control: StageControl = { setStage, reload };
  const removal = removalActions(client, worktree, action, control);
  const merging = mergeActions(client, worktree, action, control);
  const publish = publishAction(client, worktree, action, control);
  const openExternal = externalOpener(action);
  const busy = action.pending;

  return (
    <Dialog
      title={WORKTREE_STRINGS.dialogTitle}
      onClose={onClose}
      closeDisabled={busy}
    >
      {load.kind === "loading" && (
        <p className="empty">{WORKTREE_STRINGS.loadingStatus}</p>
      )}
      {load.kind === "failed" && <p className="error">{load.message}</p>}
      {load.kind === "ready" && (
        <>
          <p>{WORKTREE_STRINGS.dialogIntro(worktree.branch, worktree.path)}</p>
          <LoadedStage
            stage={stage}
            status={load.status}
            target={load.target}
            worktree={worktree}
            busy={busy}
            onKeep={onClose}
            removal={removal}
            merging={merging}
            onPublish={publish}
            onOpenExternal={openExternal}
          />
        </>
      )}
      {busy && <p className="empty">{WORKTREE_STRINGS.busyLabel}</p>}
      {action.error !== null && <p className="error">{action.error}</p>}
    </Dialog>
  );
}
