import { expect, it, vi } from "vitest";

import { DiffOmission, FileChange } from "../domain/events";
import { PermissionProfile, ProviderId } from "../domain/types";
import { emptyUsageLedger } from "../domain/usageLedger";
import type {
  EditView,
  FileDiffView,
  SessionEditsView,
  SessionView,
  ToolCallView,
} from "../shared/views";

import { createEditedFilesTracker } from "./editedFiles";
import type { EditRevertMark, RevertMarkInput } from "./editedFiles";

function makeToolCall(overrides: Partial<ToolCallView> = {}): ToolCallView {
  return {
    toolCallId: "tc-1",
    title: "Edit file",
    kind: "edit",
    status: "completed",
    seq: 1,
    ...overrides,
  };
}

function makeView(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "sess-1",
    createdAt: 0,
    cwd: "/repo",
    explicitFolder: true,
    provider: ProviderId.claude,
    profile: PermissionProfile.acceptEdits,
    phase: { phase: "running", accountId: "acc-1" },
    activeAccountId: "acc-1",
    activeProvider: ProviderId.claude,
    messages: [],
    toolCalls: [],
    permissions: [],
    limits: [],
    lastTurn: null,
    turnInFlight: false,
    flowRef: null,
    currentModel: null,
    contextUsage: null,
    usage: emptyUsageLedger(),
    turns: [],
    orchestrate: false,
    imageInput: true,
    canCompact: false,
    taskLists: [],
    taskListSupport: true,
    prompts: [],
    ...overrides,
  };
}

const MAIN_DIFF = {
  path: "/repo/a.ts",
  change: FileChange.modified,
  patch: "@@ -1,1 +1,1 @@\n-a\n+b",
};
const RUN_A_DIFF = {
  path: "/repo/a.ts",
  change: FileChange.modified,
  omitted: DiffOmission.notReported,
};
const RUN_B_DIFF = {
  path: "/repo/b.ts",
  change: FileChange.created,
  patch: "@@ -0,0 +1,1 @@\n+new",
};

const EXPECTED_COLLECTED: readonly SessionEditsView[] = [
  {
    sessionId: "sess-1",
    files: [
      {
        path: "/repo/a.ts",
        change: FileChange.modified,
        edits: [
          {
            toolCallId: "tc-main",
            runId: null,
            agent: "orchestrator",
            diff: MAIN_DIFF,
            editKey: "main\u0000tc-main\u00000",
            revertedHunks: [],
            fullyReverted: false,
            revertable: false,
          },
          {
            toolCallId: "tc-run",
            runId: "run-1",
            agent: "implementer",
            diff: RUN_A_DIFF,
            editKey: "run-1\u0000tc-run\u00000",
            revertedHunks: [],
            fullyReverted: false,
            revertable: false,
          },
        ],
      },
      {
        path: "/repo/b.ts",
        change: FileChange.created,
        edits: [
          {
            toolCallId: "tc-run",
            runId: "run-1",
            agent: "implementer",
            diff: RUN_B_DIFF,
            editKey: "run-1\u0000tc-run\u00001",
            revertedHunks: [],
            fullyReverted: false,
            revertable: false,
          },
        ],
      },
    ],
  },
];

it("collects_completed_edits_of_session_and_owned_runs", () => {
  const published: SessionEditsView[] = [];
  const publish = vi.fn((edits: SessionEditsView) => {
    published.push(edits);
  });
  const tracker = createEditedFilesTracker({
    ownerOf: (runId) => (runId === "run-1" ? "sess-1" : null),
    publish,
  });

  tracker.observeMain(
    makeView({
      id: "sess-1",
      orchestrate: true,
      imageInput: true,
      canCompact: false,
      taskLists: [],
      taskListSupport: true,
      toolCalls: [makeToolCall({ toolCallId: "tc-main", diffs: [MAIN_DIFF] })],
    }),
  );
  tracker.observeRun(
    "run-1",
    makeView({
      id: "run-sess-1",
      flowRef: { flowId: "flow-1", nodeId: "implementer" },
      toolCalls: [
        makeToolCall({ toolCallId: "tc-run", diffs: [RUN_A_DIFF, RUN_B_DIFF] }),
      ],
    }),
  );

  expect(tracker.views()).toEqual(EXPECTED_COLLECTED);
  expect(published).toHaveLength(2);
});

it("ignores_failed_and_pending_tool_calls", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish,
  });

  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [
        makeToolCall({
          toolCallId: "tc-pending",
          status: "pending",
          diffs: [
            {
              path: "/repo/p.ts",
              change: FileChange.modified,
              patch: "@@ -1,1 +1,1 @@\n-a\n+b",
            },
          ],
        }),
        makeToolCall({
          toolCallId: "tc-failed",
          status: "failed",
          diffs: [
            {
              path: "/repo/f.ts",
              change: FileChange.modified,
              patch: "@@ -1,1 +1,1 @@\n-a\n+b",
            },
          ],
        }),
      ],
    }),
  );

  expect(tracker.views()).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
});

it("ignores_runs_without_owner", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish,
  });

  tracker.observeRun(
    "run-orphan",
    makeView({
      id: "run-sess",
      toolCalls: [
        makeToolCall({
          diffs: [
            {
              path: "/repo/a.ts",
              change: FileChange.modified,
              omitted: DiffOmission.notReported,
            },
          ],
        }),
      ],
    }),
  );

  expect(tracker.views()).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
});

it("repeated_observation_does_not_duplicate", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish,
  });
  const view = makeView({
    id: "sess-1",
    toolCalls: [
      makeToolCall({
        toolCallId: "tc-1",
        diffs: [
          {
            path: "/repo/a.ts",
            change: FileChange.modified,
            patch: "@@ -1,1 +1,1 @@\n-a\n+b",
          },
        ],
      }),
    ],
  });

  tracker.observeMain(view);
  tracker.observeMain(view);

  expect(tracker.views()[0]?.files[0]?.edits).toHaveLength(1);
  expect(publish).toHaveBeenCalledTimes(1);
});

it("replaced_diff_replaces_edit", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish,
  });

  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [
        makeToolCall({
          toolCallId: "tc-1",
          diffs: [
            {
              path: "/repo/a.ts",
              change: FileChange.modified,
              patch: "@@ -1,1 +1,1 @@\n-a\n+b",
            },
          ],
        }),
      ],
    }),
  );
  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [
        makeToolCall({
          toolCallId: "tc-1",
          diffs: [
            {
              path: "/repo/a.ts",
              change: FileChange.modified,
              patch: "@@ -1,1 +1,1 @@\n-a\n+c",
            },
          ],
        }),
      ],
    }),
  );

  const edits = tracker.views()[0]?.files[0]?.edits ?? [];
  expect(edits).toHaveLength(1);
  expect(edits[0]?.diff).toEqual({
    path: "/repo/a.ts",
    change: FileChange.modified,
    patch: "@@ -1,1 +1,1 @@\n-a\n+c",
  });
  expect(publish).toHaveBeenCalledTimes(2);
});

it("released_run_keeps_edits", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: (runId) => (runId === "run-1" ? "sess-1" : null),
    publish,
  });

  tracker.observeRun(
    "run-1",
    makeView({
      id: "run-sess",
      flowRef: { flowId: "f", nodeId: "coder" },
      toolCalls: [
        makeToolCall({
          diffs: [
            {
              path: "/repo/a.ts",
              change: FileChange.created,
              patch: "@@ -0,0 +1,1 @@\n+x",
            },
          ],
        }),
      ],
    }),
  );
  tracker.observeRun("run-1", null);
  tracker.observeMain(null);

  expect(tracker.views()).toHaveLength(1);
  expect(tracker.views()[0]?.files).toHaveLength(1);
  expect(publish).toHaveBeenCalledTimes(1);
});

it("publishes_only_on_change", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish,
  });

  tracker.observeMain(makeView({ id: "sess-1", toolCalls: [] }));
  expect(publish).not.toHaveBeenCalled();

  const viewWithEdit = makeView({
    id: "sess-1",
    toolCalls: [
      makeToolCall({
        diffs: [
          {
            path: "/repo/a.ts",
            change: FileChange.modified,
            omitted: DiffOmission.notReported,
          },
        ],
      }),
    ],
  });
  tracker.observeMain(viewWithEdit);
  tracker.observeMain(viewWithEdit);
  expect(publish).toHaveBeenCalledTimes(1);
});

it("net_change_created_then_deleted_is_deleted", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });

  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [
        makeToolCall({
          toolCallId: "tc-1",
          diffs: [
            {
              path: "/repo/temp.ts",
              change: FileChange.created,
              patch: "@@ -0,0 +1,1 @@\n+x",
            },
          ],
        }),
        makeToolCall({
          toolCallId: "tc-2",
          diffs: [
            {
              path: "/repo/temp.ts",
              change: FileChange.deleted,
              patch: "@@ -1,1 +0,0 @@\n-x",
            },
          ],
        }),
      ],
    }),
  );

  expect(tracker.views()[0]?.files[0]?.change).toBe(FileChange.deleted);
});

const SHRINK_BEFORE = [
  {
    path: "/repo/a.ts",
    change: FileChange.modified,
    patch: "@@ -1 +1 @@\n-1\n+a",
  },
  {
    path: "/repo/b.ts",
    change: FileChange.modified,
    patch: "@@ -1 +1 @@\n-2\n+b",
  },
  {
    path: "/repo/c.ts",
    change: FileChange.modified,
    patch: "@@ -1 +1 @@\n-3\n+c",
  },
];
const SHRINK_AFTER_DIFF = {
  path: "/repo/a.ts",
  change: FileChange.modified,
  patch: "@@ -1 +1 @@\n-1\n+x",
};
const SHRINK_AFTER = [SHRINK_AFTER_DIFF];

it("tracker_drops_stale_edits_when_diffs_shrink", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish,
  });

  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: SHRINK_BEFORE })],
    }),
  );
  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: SHRINK_AFTER })],
    }),
  );

  expect(tracker.views()).toEqual([
    {
      sessionId: "sess-1",
      files: [
        {
          path: "/repo/a.ts",
          change: FileChange.modified,
          edits: [
            {
              toolCallId: "tc-1",
              runId: null,
              agent: "session",
              diff: SHRINK_AFTER_DIFF,
              editKey: "main\u0000tc-1\u00000",
              revertedHunks: [],
              fullyReverted: false,
              revertable: false,
            },
          ],
        },
      ],
    },
  ]);
  expect(publish).toHaveBeenCalledTimes(2);
});

it("tracker_removes_file_when_diffs_become_empty", () => {
  const published: SessionEditsView[] = [];
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: (edits) => {
      published.push(edits);
    },
  });

  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: [MAIN_DIFF] })],
    }),
  );
  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: [] })],
    }),
  );

  expect(tracker.views()).toEqual([]);
  expect(published).toEqual([
    {
      sessionId: "sess-1",
      files: [
        {
          path: "/repo/a.ts",
          change: FileChange.modified,
          edits: [
            {
              toolCallId: "tc-1",
              runId: null,
              agent: "session",
              diff: MAIN_DIFF,
              editKey: "main\u0000tc-1\u00000",
              revertedHunks: [],
              fullyReverted: false,
              revertable: false,
            },
          ],
        },
      ],
    },
    { sessionId: "sess-1", files: [] },
  ]);
});

it("forget_drops_entries_without_publishing", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish,
  });

  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: [MAIN_DIFF] })],
    }),
  );
  publish.mockClear();

  tracker.forget("sess-1");

  expect(tracker.views()).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
});

const MARKED_KEY = "main\u0000tc-1\u00000";

let revertCounter = 0;

function revertRecord(
  marks: readonly EditRevertMark[],
  overrides: Partial<RevertMarkInput> = {},
): RevertMarkInput {
  revertCounter += 1;
  return {
    editKey: `revert\u0000${String(revertCounter)}`,
    path: "/repo/a.ts",
    promptSeq: 0,
    whole: false,
    marks,
    ...overrides,
  };
}

function oneEditView(): SessionView {
  return makeView({
    id: "sess-1",
    toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: [MAIN_DIFF] })],
  });
}

it("edit_view_carries_the_edit_key", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });

  tracker.observeMain(oneEditView());

  expect(tracker.views()[0]?.files[0]?.edits[0]?.editKey).toBe(MARKED_KEY);
  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([]);
});

it("mark_reverted_merges_and_publishes", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({ ownerOf: () => null, publish });
  tracker.observeMain(oneEditView());
  publish.mockClear();

  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [1] }]),
  );
  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [0, 1] }]),
  );

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([0, 1]);
  expect(publish).toHaveBeenCalledTimes(2);
});

it("mark_reverted_survives_a_re_recording_of_the_edit", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });
  tracker.observeMain(oneEditView());
  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [0] }]),
  );

  tracker.observeMain(oneEditView());

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([0]);
});

it("mark_reverted_ignores_an_unknown_session", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({ ownerOf: () => null, publish });

  tracker.markReverted(
    "sess-404",
    revertRecord([{ editKey: MARKED_KEY, hunks: [0] }]),
  );

  expect(tracker.views()).toEqual([]);
  expect(publish).not.toHaveBeenCalled();
});

it("clear_reverted_drops_the_marks_of_a_path", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({ ownerOf: () => null, publish });
  tracker.observeMain(oneEditView());
  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [0] }]),
  );
  publish.mockClear();

  tracker.clearReverted("sess-1", { paths: ["/repo/a.ts"], promptSeq: 0 });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([]);
  expect(publish).toHaveBeenCalledTimes(1);
});

it("clear_reverted_keeps_the_marks_of_other_paths", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });
  tracker.observeMain(oneEditView());
  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [0] }]),
  );

  tracker.clearReverted("sess-1", {
    paths: ["/repo/other.ts"],
    promptSeq: 0,
  });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([0]);
});

const RELATIVE_DIFF = {
  path: "a.ts",
  change: FileChange.modified,
  patch: "@@ -1,1 +1,1 @@\n-a\n+b",
};

function firstEditOf(
  tracker: ReturnType<typeof createEditedFilesTracker>,
): EditView | undefined {
  return tracker.views()[0]?.files[0]?.edits[0];
}

it("edited_files_view_shows_positioned_diff_after_checkpoint", () => {
  const publish = vi.fn();
  const tracker = createEditedFilesTracker({ ownerOf: () => null, publish });
  tracker.observeMain(oneEditView());
  expect(typeof tracker.setPositionedDiff).toBe("function");
  const positioned: FileDiffView = {
    path: "/repo/a.ts",
    change: FileChange.modified,
    patch: "@@ -40,3 +40,3 @@\n-a\n+b",
  };

  expect(firstEditOf(tracker)?.revertable).toBe(false);

  tracker.setPositionedDiff("sess-1", MARKED_KEY, positioned);

  expect(firstEditOf(tracker)?.diff).toEqual(positioned);
  expect(firstEditOf(tracker)?.revertable).toBe(true);
  expect(publish).toHaveBeenCalled();

  tracker.observeMain(oneEditView());

  expect(firstEditOf(tracker)?.diff).toEqual(positioned);
});

it("clear_reverted_resolves_a_relative_edit_path", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });
  tracker.observeMain(
    makeView({
      id: "sess-1",
      cwd: "/repo",
      toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: [RELATIVE_DIFF] })],
    }),
  );
  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [0] }]),
  );

  tracker.clearReverted("sess-1", { paths: ["/repo/a.ts"], promptSeq: 0 });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([]);
});

it("clear_reverted_ignores_an_earlier_prompt_revert", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });
  tracker.observeMain(oneEditView());
  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [0] }], { promptSeq: 0 }),
  );

  tracker.clearReverted("sess-1", { paths: ["/repo/a.ts"], promptSeq: 1 });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([0]);
});

const TWO_HUNK_DIFF = {
  path: "/repo/a.ts",
  change: FileChange.modified,
  patch: "@@ -1,1 +1,1 @@\n-a\n+A\n@@ -9,1 +9,1 @@\n-b\n+B",
};

it("mark_reverted_records_only_the_hunks_it_newly_marked", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });
  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [makeToolCall({ toolCallId: "tc-1", diffs: [TWO_HUNK_DIFF] })],
    }),
  );
  tracker.markReverted("sess-1", {
    editKey: "revert\u0000r1",
    path: "/repo/a.ts",
    promptSeq: 0,
    whole: false,
    marks: [{ editKey: MARKED_KEY, hunks: [0] }],
  });
  tracker.markReverted("sess-1", {
    editKey: "revert\u0000r2",
    path: "/repo/a.ts",
    promptSeq: 1,
    whole: true,
    marks: [{ editKey: MARKED_KEY, hunks: [0, 1] }],
  });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([0, 1]);

  tracker.clearReverted("sess-1", { paths: ["/repo/a.ts"], promptSeq: 1 });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.revertedHunks).toEqual([0]);
});

it("edit_view_marks_a_zero_hunk_edit_as_fully_reverted", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });
  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [
        makeToolCall({
          toolCallId: "tc-1",
          diffs: [
            { path: "/repo/a.ts", change: FileChange.created, patch: "" },
          ],
        }),
      ],
    }),
  );
  tracker.markReverted("sess-1", {
    editKey: "revert\u0000r1",
    path: "/repo/a.ts",
    promptSeq: 0,
    whole: true,
    marks: [{ editKey: MARKED_KEY, hunks: [] }],
  });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.fullyReverted).toBe(true);
});

it("rewind_clears_whole_mark_of_zero_hunk_edit_unit", () => {
  const tracker = createEditedFilesTracker({
    ownerOf: () => null,
    publish: () => undefined,
  });
  tracker.observeMain(
    makeView({
      id: "sess-1",
      toolCalls: [
        makeToolCall({
          toolCallId: "tc-1",
          diffs: [
            { path: "/repo/a.ts", change: FileChange.created, patch: "" },
          ],
        }),
      ],
    }),
  );
  tracker.markReverted(
    "sess-1",
    revertRecord([{ editKey: MARKED_KEY, hunks: [] }], { whole: true }),
  );
  expect(tracker.views()[0]?.files[0]?.edits[0]?.fullyReverted).toBe(true);

  tracker.clearReverted("sess-1", { paths: ["/repo/a.ts"], promptSeq: 0 });

  expect(tracker.views()[0]?.files[0]?.edits[0]?.fullyReverted).toBe(false);
});
