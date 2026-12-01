import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { DiffOmission, FileChange } from "../../domain/events";
import { PermissionProfile } from "../../domain/types";
import type { FileDiffView, PermissionView } from "../../shared/views";
import {
  createFakeIpcClient,
  makeAccount,
  makePermission,
  makeSession,
  makeSnapshot,
  readyState,
  renderWithServices,
  staticStore,
  type FakeIpcClient,
} from "../../../tests/fakes/fakeIpcClient";

import { OMISSION_LABELS } from "./DiffBlock";
import { DIFF_REVIEW_STRINGS } from "./diffReviewStrings";
import { EditReviewCard } from "./EditReviewCard";
import { PermissionEntry } from "./PlanCard";

const CWD = "/home/user/project";
const FIRST_PATCH = "@@ -1,2 +1,2 @@\n-alpha\n+ALPHA";
const SECOND_PATCH = "@@ -8,2 +8,2 @@\n-hotel\n+HOTEL";

afterEach(cleanup);

function modifiedDiff(path: string, patch: string): FileDiffView {
  return { path, change: FileChange.modified, patch };
}

function createdDiff(path: string, patch: string): FileDiffView {
  return { path, change: FileChange.created, patch };
}

function omittedDiff(path: string, omitted: DiffOmission): FileDiffView {
  return { path, change: FileChange.modified, omitted };
}

function editPermission(
  overrides: Partial<PermissionView> = {},
): PermissionView {
  return makePermission({
    title: "Edit file",
    command: undefined,
    ...overrides,
  });
}

function renderCard(
  permission: PermissionView,
  runId: string | null = null,
): FakeIpcClient {
  const session = makeSession({ cwd: CWD, profile: PermissionProfile.ask });
  const client = createFakeIpcClient();
  renderWithServices(
    <EditReviewCard
      permission={permission}
      sessionId={session.id}
      runId={runId}
    />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );
  return client;
}

function renderEntry(permission: PermissionView): FakeIpcClient {
  const session = makeSession({ cwd: CWD, profile: PermissionProfile.ask });
  const client = createFakeIpcClient();
  renderWithServices(
    <PermissionEntry
      permission={permission}
      sessionId={session.id}
      runId={null}
    />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );
  return client;
}

function requestsOf(client: FakeIpcClient, method: string): unknown[] {
  return client.requests
    .filter((request) => request.method === method)
    .map((request) => request.params);
}

it("edit_review_card_shows_each_proposed_diff", () => {
  renderCard(
    editPermission({
      proposedDiffs: [
        modifiedDiff("src/a.ts", FIRST_PATCH),
        createdDiff("src/b.ts", SECOND_PATCH),
      ],
    }),
  );

  expect(screen.getByText(DIFF_REVIEW_STRINGS.reviewCardTitle)).toBeTruthy();
  expect(screen.getByText(DIFF_REVIEW_STRINGS.reviewFileCount(2))).toBeTruthy();
  expect(screen.getByLabelText("Diff of src/a.ts")).toBeTruthy();
  expect(screen.getByLabelText("Diff of src/b.ts")).toBeTruthy();
  expect(screen.getByText("+ALPHA")).toBeTruthy();
  expect(screen.getByText("+HOTEL")).toBeTruthy();
  expect(
    screen.getByText(DIFF_REVIEW_STRINGS.reviewWholeRequestNote),
  ).toBeTruthy();
  expect(screen.getByText(DIFF_REVIEW_STRINGS.reviewRejectHint)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewAccept }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewReject }),
  ).toBeTruthy();
});

it("edit_review_card_is_a_named_region", () => {
  renderCard(
    editPermission({ proposedDiffs: [modifiedDiff("src/a.ts", FIRST_PATCH)] }),
  );

  expect(
    screen.getByRole("group", { name: DIFF_REVIEW_STRINGS.reviewCardTitle }),
  ).toBeTruthy();
});

it("edit_review_approve_sends_allow_once", async () => {
  const client = renderCard(
    editPermission({ proposedDiffs: [modifiedDiff("src/a.ts", FIRST_PATCH)] }),
  );
  client.respond("permission/answer", { ok: true });

  fireEvent.click(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewAccept }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "permission/answer")).toEqual([
      { requestId: "req-1", optionId: "opt-once", sessionId: "sess-1" },
    ]);
  });
});

it("edit_review_reject_sends_reject_option", async () => {
  const client = renderCard(
    editPermission({ proposedDiffs: [modifiedDiff("src/a.ts", FIRST_PATCH)] }),
  );
  client.respond("permission/answer", { ok: true });

  fireEvent.click(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewReject }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "permission/answer")).toEqual([
      { requestId: "req-1", optionId: "opt-reject", sessionId: "sess-1" },
    ]);
  });
});

it("edit_review_flow_run_answers_by_run_id", async () => {
  const client = renderCard(
    editPermission({ proposedDiffs: [modifiedDiff("src/a.ts", FIRST_PATCH)] }),
    "run-1",
  );
  client.respond("permission/answer", { ok: true });

  fireEvent.click(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewAccept }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "permission/answer")).toEqual([
      { requestId: "req-1", optionId: "opt-once", runId: "run-1" },
    ]);
  });
});

it("edit_review_omitted_diff_still_answerable", async () => {
  const client = renderCard(
    editPermission({
      proposedDiffs: [
        omittedDiff("src/big.ts", DiffOmission.tooLarge),
        omittedDiff("src/blob.bin", DiffOmission.binary),
        omittedDiff("src/unknown.ts", DiffOmission.notReported),
      ],
    }),
  );
  client.respond("permission/answer", { ok: true });

  expect(
    screen.getByText(DIFF_REVIEW_STRINGS.reviewDiffOmittedTooLarge),
  ).toBeTruthy();
  expect(
    screen.getByText(DIFF_REVIEW_STRINGS.reviewDiffOmittedBinary),
  ).toBeTruthy();
  expect(screen.getByText(OMISSION_LABELS.not_reported)).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewAccept }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "permission/answer")).toEqual([
      { requestId: "req-1", optionId: "opt-once", sessionId: "sess-1" },
    ]);
  });
});

it("edit_review_answer_failure_shows_message", async () => {
  const client = renderCard(
    editPermission({ proposedDiffs: [modifiedDiff("src/a.ts", FIRST_PATCH)] }),
  );
  client.fail("permission/answer", new Error("answer failed"));

  fireEvent.click(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewAccept }),
  );

  expect(
    await screen.findByText(DIFF_REVIEW_STRINGS.reviewAnswerFailed),
  ).toBeTruthy();
});

it("edit_review_without_allow_once_falls_back_to_permission_card", () => {
  renderCard(
    editPermission({
      proposedDiffs: [modifiedDiff("src/a.ts", FIRST_PATCH)],
      options: [
        { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
      ],
    }),
  );

  expect(screen.queryByText(DIFF_REVIEW_STRINGS.reviewCardTitle)).toBeNull();
  expect(screen.getByText("Needs approval")).toBeTruthy();
});

it("permission_without_diffs_keeps_permission_card", () => {
  renderEntry(editPermission());

  expect(screen.queryByText(DIFF_REVIEW_STRINGS.reviewCardTitle)).toBeNull();
  expect(screen.getByText("Needs approval")).toBeTruthy();
});
