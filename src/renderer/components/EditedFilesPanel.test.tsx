import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { DiffOmission, FileChange } from "../../domain/events";
import { IpcErrorCode } from "../../shared/protocol";
import type { EditView, SessionEditsView } from "../../shared/views";
import {
  createFakeIpcClient,
  makeSnapshot,
  readyState,
  renderWithServices,
  staticStore,
  type FakeIpcClient,
} from "../../../tests/fakes/fakeIpcClient";

import { IpcRemoteError } from "../ipc";

import { DIFF_REVIEW_STRINGS } from "./diffReviewStrings";
import {
  EditedFilesPanel,
  type EditedFilesPanelProps,
} from "./EditedFilesPanel";

const NOTES_PATH = "/repo/notes.txt";
const EDIT_KEY = "main\u0000tc-1\u00000";
const FIRST_HUNK = "@@ -1,2 +1,2 @@";
const SECOND_HUNK = "@@ -8,2 +8,2 @@";
const TWO_HUNKS = [
  FIRST_HUNK,
  "-alpha",
  "+ALPHA",
  SECOND_HUNK,
  "-hotel",
  "+HOTEL",
].join("\n");
const CONFLICT_MESSAGE = "The file changed after the agent's edit";

afterEach(cleanup);

function editOf(overrides: Partial<EditView> = {}): EditView {
  return {
    toolCallId: "tc-1",
    runId: null,
    agent: "session",
    editKey: EDIT_KEY,
    revertedHunks: [],
    fullyReverted: false,
    revertable: true,
    diff: {
      path: NOTES_PATH,
      change: FileChange.modified,
      patch: TWO_HUNKS,
    },
    ...overrides,
  };
}

function notesView(edits: readonly EditView[]): SessionEditsView {
  return {
    sessionId: "sess-1",
    files: [
      { path: NOTES_PATH, change: FileChange.modified, edits: [...edits] },
    ],
  };
}

function renderPanel(
  edits: SessionEditsView | null,
  overrides: Partial<EditedFilesPanelProps> = {},
): FakeIpcClient {
  const client = createFakeIpcClient();
  renderWithServices(
    <EditedFilesPanel
      edits={edits}
      cwd="/repo"
      sessionId="sess-1"
      turnInFlight={false}
      flowRunOpen={false}
      {...overrides}
    />,
    client,
    staticStore(readyState(makeSnapshot())),
  );
  return client;
}

function requestsOf(client: FakeIpcClient, method: string): unknown[] {
  return client.requests
    .filter((request) => request.method === method)
    .map((request) => request.params);
}

function expandNotes(): void {
  fireEvent.click(screen.getByRole("button", { name: /notes\.txt/ }));
}

function hunkButton(header: string): HTMLElement {
  return screen.getByRole("button", {
    name: `${DIFF_REVIEW_STRINGS.revertHunk} ${header}`,
  });
}

function describedText(button: HTMLElement): string | null {
  const id = button.getAttribute("aria-describedby");
  return id === null
    ? null
    : (document.getElementById(id)?.textContent ?? null);
}

it("lists_edited_files_and_expands_diff", () => {
  const edits: SessionEditsView = {
    sessionId: "sess-1",
    files: [
      {
        path: "/repo/src/a.ts",
        change: FileChange.modified,
        edits: [
          {
            toolCallId: "tc-1",
            runId: null,
            agent: "orchestrator",
            editKey: "main\u0000tc-1\u00000",
            revertedHunks: [],
            fullyReverted: false,
            revertable: true,
            diff: {
              path: "/repo/src/a.ts",
              change: FileChange.modified,
              patch: "@@ -1,2 +1,2 @@\n-old\n+new\n+extra",
            },
          },
          {
            toolCallId: "tc-2",
            runId: "run-1",
            agent: "reviewer",
            editKey: "run-1\u0000tc-2\u00000",
            revertedHunks: [],
            fullyReverted: false,
            revertable: true,
            diff: {
              path: "/repo/src/a.ts",
              change: FileChange.modified,
              omitted: DiffOmission.notReported,
            },
          },
        ],
      },
    ],
  };

  renderPanel(edits);

  expect(screen.getByText("Edited files")).toBeTruthy();
  expect(screen.getByText("src/a.ts")).toBeTruthy();
  expect(screen.getByText("2 edits")).toBeTruthy();
  expect(screen.getByText("+2 −1")).toBeTruthy();
  expect(
    screen.getByText("Edits made through shell commands are not tracked."),
  ).toBeTruthy();
  expect(screen.getByText(DIFF_REVIEW_STRINGS.revertExplainer)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /src\/a\.ts/ }));

  expect(screen.getByText("orchestrator")).toBeTruthy();
  expect(screen.getByText("reviewer")).toBeTruthy();
  expect(screen.getByLabelText("Diff of /repo/src/a.ts")).toBeTruthy();
  expect(screen.getByText("Diff not reported by the provider.")).toBeTruthy();
});

it("panel_shows_empty_state", () => {
  renderPanel(null);

  expect(screen.getByText("No edited files yet.")).toBeTruthy();
  expect(
    screen.getByText("Edits made through shell commands are not tracked."),
  ).toBeTruthy();
});

it("panel_shows_not_reported_label", () => {
  renderPanel({
    sessionId: "sess-1",
    files: [
      {
        path: "/repo/only.ts",
        change: FileChange.modified,
        edits: [
          {
            toolCallId: "tc-1",
            runId: null,
            agent: "session",
            editKey: "main\u0000tc-1\u00000",
            revertedHunks: [],
            fullyReverted: false,
            revertable: true,
            diff: {
              path: "/repo/only.ts",
              change: FileChange.modified,
              omitted: DiffOmission.notReported,
            },
          },
        ],
      },
    ],
  });

  expect(screen.getByText("1 edit")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /only\.ts/ }));
  expect(screen.getByText("Diff not reported by the provider.")).toBeTruthy();
});

it("revert_hunk_sends_edit_key_and_index", async () => {
  const client = renderPanel(notesView([editOf()]));
  client.respond("session/revertEdits", { sessionId: "sess-1", files: [] });

  expandNotes();
  fireEvent.click(hunkButton(SECOND_HUNK));

  await waitFor(() => {
    expect(requestsOf(client, "session/revertEdits")).toEqual([
      {
        sessionId: "sess-1",
        path: NOTES_PATH,
        target: { kind: "hunk", editKey: EDIT_KEY, hunkIndex: 1 },
      },
    ]);
  });
});

it("reverted_hunk_shows_badge", () => {
  renderPanel(notesView([editOf({ revertedHunks: [0] })]));

  expandNotes();

  expect(screen.getByText(DIFF_REVIEW_STRINGS.revertedBadge)).toBeTruthy();
  expect(
    screen.queryByRole("button", {
      name: `${DIFF_REVIEW_STRINGS.revertHunk} ${FIRST_HUNK}`,
    }),
  ).toBeNull();
  expect(hunkButton(SECOND_HUNK)).toBeTruthy();
});

it("revert_file_confirms_before_request", async () => {
  const client = renderPanel(notesView([editOf()]));
  client.respond("session/revertEdits", { sessionId: "sess-1", files: [] });

  fireEvent.click(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.revertFile }),
  );

  const dialog = screen.getByRole("dialog", {
    name: DIFF_REVIEW_STRINGS.revertConfirmFileTitle("notes.txt"),
  });
  expect(
    dialog.textContent.includes(DIFF_REVIEW_STRINGS.revertConfirmFileBody),
  ).toBe(true);
  expect(requestsOf(client, "session/revertEdits")).toEqual([]);

  fireEvent.click(
    screen.getByRole("button", {
      name: DIFF_REVIEW_STRINGS.revertConfirmAction,
    }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "session/revertEdits")).toEqual([
      { sessionId: "sess-1", path: NOTES_PATH, target: { kind: "file" } },
    ]);
  });
});

it("revert_file_cancel_sends_nothing", () => {
  const client = renderPanel(notesView([editOf()]));

  fireEvent.click(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.revertFile }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: DIFF_REVIEW_STRINGS.revertConfirmCancel,
    }),
  );

  expect(
    screen.queryByRole("dialog", {
      name: DIFF_REVIEW_STRINGS.revertConfirmFileTitle("notes.txt"),
    }),
  ).toBeNull();
  expect(requestsOf(client, "session/revertEdits")).toEqual([]);
});

it("revert_disabled_while_turn_in_flight", () => {
  renderPanel(notesView([editOf()]), { turnInFlight: true });

  expandNotes();

  const fileButton = screen.getByRole<HTMLButtonElement>("button", {
    name: DIFF_REVIEW_STRINGS.revertFile,
  });
  expect(fileButton.disabled).toBe(true);
  expect(describedText(fileButton)).toBe(DIFF_REVIEW_STRINGS.revertBlockedTurn);

  const hunk = screen.getByRole<HTMLButtonElement>("button", {
    name: `${DIFF_REVIEW_STRINGS.revertHunk} ${FIRST_HUNK}`,
  });
  expect(hunk.disabled).toBe(true);
  expect(describedText(hunk)).toBe(DIFF_REVIEW_STRINGS.revertBlockedTurn);
});

it("revert_disabled_for_flow_run_edit", () => {
  renderPanel(notesView([editOf({ runId: "run-1" })]));

  expandNotes();

  const fileButton = screen.getByRole<HTMLButtonElement>("button", {
    name: DIFF_REVIEW_STRINGS.revertFile,
  });
  expect(fileButton.disabled).toBe(true);
  expect(describedText(fileButton)).toBe(
    DIFF_REVIEW_STRINGS.revertUnavailableFlow,
  );

  const hunk = screen.getByRole<HTMLButtonElement>("button", {
    name: `${DIFF_REVIEW_STRINGS.revertHunk} ${FIRST_HUNK}`,
  });
  expect(hunk.disabled).toBe(true);
  expect(describedText(hunk)).toBe(DIFF_REVIEW_STRINGS.revertUnavailableFlow);
});

it("revert_file_enabled_for_a_mixed_file", () => {
  renderPanel(
    notesView([
      editOf(),
      editOf({
        toolCallId: "tc-2",
        runId: "run-1",
        editKey: "run-1\u0000tc-2\u00000",
      }),
    ]),
  );

  const fileButton = screen.getByRole<HTMLButtonElement>("button", {
    name: DIFF_REVIEW_STRINGS.revertFile,
  });
  expect(fileButton.disabled).toBe(false);
});

it("fully_reverted_zero_hunk_edit_shows_reverted", () => {
  renderPanel(
    notesView([
      editOf({
        fullyReverted: true,
        diff: { path: NOTES_PATH, change: FileChange.created, patch: "" },
      }),
    ]),
  );

  expect(screen.getByText(DIFF_REVIEW_STRINGS.revertedBadge)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: DIFF_REVIEW_STRINGS.revertFile }),
  ).toBeNull();
});

it("revert_file_hidden_when_everything_reverted", () => {
  renderPanel(
    notesView([editOf({ revertedHunks: [0, 1], fullyReverted: true })]),
  );

  expect(
    screen.queryByRole("button", { name: DIFF_REVIEW_STRINGS.revertFile }),
  ).toBeNull();
  expect(screen.getByText(DIFF_REVIEW_STRINGS.revertedBadge)).toBeTruthy();
});

it("revert_disabled_while_flow_run_open", () => {
  renderPanel(notesView([editOf()]), { flowRunOpen: true });

  expandNotes();

  const fileButton = screen.getByRole<HTMLButtonElement>("button", {
    name: DIFF_REVIEW_STRINGS.revertFile,
  });
  expect(fileButton.disabled).toBe(true);
  expect(describedText(fileButton)).toBe(
    DIFF_REVIEW_STRINGS.revertBlockedFlowRun,
  );

  const hunk = screen.getByRole<HTMLButtonElement>("button", {
    name: `${DIFF_REVIEW_STRINGS.revertHunk} ${FIRST_HUNK}`,
  });
  expect(hunk.disabled).toBe(true);
  expect(describedText(hunk)).toBe(DIFF_REVIEW_STRINGS.revertBlockedFlowRun);
});

it("revert_hunk_unavailable_for_omitted_diff", () => {
  renderPanel(
    notesView([
      editOf({
        diff: {
          path: NOTES_PATH,
          change: FileChange.modified,
          omitted: DiffOmission.tooLarge,
        },
      }),
    ]),
  );

  expandNotes();

  expect(screen.queryByRole("button", { name: /Revert hunk/ })).toBeNull();
  expect(
    screen.getByText(DIFF_REVIEW_STRINGS.revertUnavailableOmitted),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: DIFF_REVIEW_STRINGS.revertFile }),
  ).toBeTruthy();
});

it("revert_conflict_shows_message", async () => {
  const client = renderPanel(notesView([editOf()]));
  client.fail(
    "session/revertEdits",
    new IpcRemoteError(IpcErrorCode.CONFLICT, CONFLICT_MESSAGE),
  );

  expandNotes();
  fireEvent.click(hunkButton(FIRST_HUNK));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(DIFF_REVIEW_STRINGS.revertConflict);
});

it("revert_failure_shows_generic_message", async () => {
  const client = renderPanel(notesView([editOf()]));
  client.fail("session/revertEdits", new Error("store failed"));

  expandNotes();
  fireEvent.click(hunkButton(FIRST_HUNK));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(DIFF_REVIEW_STRINGS.revertFailed);
});

it("revert_disabled_when_the_before_state_is_inexact", () => {
  renderPanel(notesView([editOf({ revertable: false })]));

  expandNotes();

  const fileButton = screen.getByRole<HTMLButtonElement>("button", {
    name: DIFF_REVIEW_STRINGS.revertFile,
  });
  expect(fileButton.disabled).toBe(true);
  expect(describedText(fileButton)).toBe(
    DIFF_REVIEW_STRINGS.revertUnavailableInexact,
  );

  const hunk = screen.getByRole<HTMLButtonElement>("button", {
    name: `${DIFF_REVIEW_STRINGS.revertHunk} ${FIRST_HUNK}`,
  });
  expect(hunk.disabled).toBe(true);
  expect(describedText(hunk)).toBe(
    DIFF_REVIEW_STRINGS.revertUnavailableInexact,
  );
});

it("revert_file_disabled_when_any_pending_edit_is_inexact", () => {
  renderPanel(
    notesView([
      editOf(),
      editOf({
        toolCallId: "tc-2",
        editKey: "main\u0000tc-2\u00000",
        revertable: false,
      }),
    ]),
  );

  const fileButton = screen.getByRole<HTMLButtonElement>("button", {
    name: DIFF_REVIEW_STRINGS.revertFile,
  });
  expect(fileButton.disabled).toBe(true);
  expect(describedText(fileButton)).toBe(
    DIFF_REVIEW_STRINGS.revertUnavailableInexact,
  );
});

it("revert_blocked_states_take_precedence_over_inexact", () => {
  renderPanel(notesView([editOf({ revertable: false })]), {
    turnInFlight: true,
  });

  expandNotes();

  const fileButton = screen.getByRole<HTMLButtonElement>("button", {
    name: DIFF_REVIEW_STRINGS.revertFile,
  });
  expect(describedText(fileButton)).toBe(DIFF_REVIEW_STRINGS.revertBlockedTurn);

  const hunk = screen.getByRole<HTMLButtonElement>("button", {
    name: `${DIFF_REVIEW_STRINGS.revertHunk} ${FIRST_HUNK}`,
  });
  expect(describedText(hunk)).toBe(DIFF_REVIEW_STRINGS.revertBlockedTurn);
});
