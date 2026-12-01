import { useId, type JSX } from "react";

import { DiffOmission, FileChange } from "../../domain/events";
import type { FileDiffView, PermissionView } from "../../shared/views";
import { useApp } from "../services";
import { useAsyncAction } from "../useAsyncAction";

import { DiffBlock, OMISSION_LABELS } from "./DiffBlock";
import { PermissionCard } from "./PermissionCard";
import { DIFF_REVIEW_STRINGS } from "./diffReviewStrings";
import {
  REJECT_KIND_PREFIX,
  targetOf,
  type PermissionEntryProps,
} from "./permissionAnswer";

const ALLOW_ONCE_KIND = "allow_once";

const REVIEW_CHANGE_LABELS: Record<FileChange, string> = {
  [FileChange.created]: DIFF_REVIEW_STRINGS.reviewCreatedFile,
  [FileChange.modified]: DIFF_REVIEW_STRINGS.reviewModifiedFile,
  [FileChange.deleted]: DIFF_REVIEW_STRINGS.reviewDeletedFile,
};

const OMITTED_LABELS: Record<DiffOmission, string> = {
  [DiffOmission.binary]: DIFF_REVIEW_STRINGS.reviewDiffOmittedBinary,
  [DiffOmission.tooLarge]: DIFF_REVIEW_STRINGS.reviewDiffOmittedTooLarge,
  [DiffOmission.notReported]: OMISSION_LABELS[DiffOmission.notReported],
};

function ProposedDiff({ diff }: { readonly diff: FileDiffView }): JSX.Element {
  if (!("omitted" in diff)) {
    return <DiffBlock diff={diff} />;
  }
  return (
    <div className="diff-file">
      <div className="tool-head">
        <b>{REVIEW_CHANGE_LABELS[diff.change]}</b>
        <span>{diff.path}</span>
      </div>
      <p className="diff-omitted">{OMITTED_LABELS[diff.omitted]}</p>
    </div>
  );
}

interface AnswerAction {
  readonly pending: boolean;
  readonly error: string | null;
  readonly answer: (optionId: string) => void;
}

function useAnswer(
  permission: PermissionView,
  sessionId: string,
  runId: string | null,
): AnswerAction {
  const { client } = useApp();
  const action = useAsyncAction();
  const answer = (optionId: string): void => {
    void action.run(async () => {
      try {
        await client.request("permission/answer", {
          requestId: permission.requestId,
          optionId,
          ...targetOf(sessionId, runId),
        });
      } catch (caught: unknown) {
        throw new Error(DIFF_REVIEW_STRINGS.reviewAnswerFailed, {
          cause: caught,
        });
      }
    });
  };
  return { pending: action.pending, error: action.error, answer };
}

interface ReviewActionsProps {
  readonly pending: boolean;
  readonly error: string | null;
  readonly onApprove: () => void;
  readonly onReject: () => void;
}

function ReviewActions({
  pending,
  error,
  onApprove,
  onReject,
}: ReviewActionsProps): JSX.Element {
  return (
    <>
      <div className="row">
        <button
          type="button"
          className="btn pri"
          disabled={pending}
          onClick={onApprove}
        >
          {DIFF_REVIEW_STRINGS.reviewAccept}
        </button>
        <button
          type="button"
          className="btn"
          disabled={pending}
          onClick={onReject}
        >
          {DIFF_REVIEW_STRINGS.reviewReject}
        </button>
      </div>
      <p className="edit-review-hint">{DIFF_REVIEW_STRINGS.reviewRejectHint}</p>
      {error !== null && <p className="error">{error}</p>}
    </>
  );
}

export function EditReviewCard({
  permission,
  sessionId,
  runId,
}: PermissionEntryProps): JSX.Element {
  const { answer, pending, error } = useAnswer(permission, sessionId, runId);
  const titleId = useId();
  const allowOnce = permission.options.find(
    (option) => option.kind === ALLOW_ONCE_KIND,
  );
  const reject = permission.options.find((option) =>
    option.kind.startsWith(REJECT_KIND_PREFIX),
  );

  if (allowOnce === undefined || reject === undefined) {
    return (
      <PermissionCard
        permission={permission}
        sessionId={sessionId}
        runId={runId}
      />
    );
  }

  return (
    <div className="card edit-review" role="group" aria-labelledby={titleId}>
      <div className="tool-head">
        <b id={titleId}>{DIFF_REVIEW_STRINGS.reviewCardTitle}</b>
        <span>
          {DIFF_REVIEW_STRINGS.reviewFileCount(permission.proposedDiffs.length)}
        </span>
      </div>
      {permission.proposedDiffs.map((diff, index) => (
        <ProposedDiff key={`${String(index)}:${diff.path}`} diff={diff} />
      ))}
      <p className="edit-review-note">
        {DIFF_REVIEW_STRINGS.reviewWholeRequestNote}
      </p>
      <ReviewActions
        pending={pending}
        error={error}
        onApprove={() => {
          answer(allowOnce.optionId);
        }}
        onReject={() => {
          answer(reject.optionId);
        }}
      />
    </div>
  );
}
