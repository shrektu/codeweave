export const DIFF_REVIEW_STRINGS = {
  reviewCardTitle: "Agent wants to edit files",
  reviewFileCount: (count: number): string =>
    `${String(count)} ${count === 1 ? "file" : "files"}`,
  reviewAccept: "Approve",
  reviewReject: "Reject",
  reviewRejectHint:
    "Rejecting refuses the whole request. You can explain why in your next message.",
  reviewWholeRequestNote:
    "Applied or refused as a whole. Edits to existing files by Codex or OpenCode can be reverted after approval in Edited files.",
  reviewDiffOmittedTooLarge: "Diff too large to display.",
  reviewDiffOmittedBinary: "Binary file.",
  reviewAnswerFailed: "Could not send response.",
  reviewCreatedFile: "Created",
  reviewDeletedFile: "Deleted",
  reviewModifiedFile: "Modified",
  revertFile: "Revert file",
  revertHunk: "Revert hunk",
  revertedBadge: "Reverted",
  revertExplainer:
    "These edits were already applied to your files. Revert undoes them in the file and notifies the agent in your next message; Rewind can bring them back.",
  revertConfirmFileTitle: (path: string): string => `Revert ${path}?`,
  revertConfirmFileBody:
    "This undoes every agent edit to this file from this session.",
  revertConfirmAction: "Revert",
  revertConfirmCancel: "Cancel",
  revertBlockedTurn: "Wait for the agent to finish before reverting.",
  revertBlockedFlowRun: "Wait for the flow run to finish before reverting.",
  revertConflict:
    "The file changed after the agent edited it, so this edit no longer matches. Nothing was changed.",
  revertFailed: "Could not revert. Nothing was changed.",
  revertUnavailableFlow:
    "Revert is only available for edits made in a main session.",
  revertUnavailableOmitted:
    "Cannot revert by hunk because the agent did not report the change content.",
  revertUnavailableInexact:
    "Cannot revert safely because the exact prior file state is unknown.",
} as const;
