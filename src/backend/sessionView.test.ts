import { describe, expect, it } from "vitest";

import type { PermissionOption } from "../domain/events";
import {
  createPermissionRecord,
  SWITCH_MODE_KIND,
  type PermissionBase,
} from "../domain/permissionRecords";
import { INITIAL_SESSION_STATE } from "../domain/sessionReducer";
import { TaskStatus } from "../domain/taskList";
import { PermissionProfile, ProviderId, type Account } from "../domain/types";
import type { PermissionView } from "../shared/views";

import { toSessionView, type SessionViewInput } from "./sessionView";

const ACCOUNT: Account = {
  id: "acc-1",
  provider: ProviderId.claude,
  label: "Work",
  configDir: "/cfg/work",
  order: 0,
};

const ALLOW_ONCE: PermissionOption = {
  optionId: "opt-once",
  name: "Allow once",
  kind: "allow_once",
};
const REJECT: PermissionOption = {
  optionId: "opt-reject",
  name: "Reject",
  kind: "reject_once",
};

function viewOf(base: PermissionBase): PermissionView {
  const input: SessionViewInput = {
    id: "sess-1",
    createdAt: 0,
    cwd: "/home/user/project",
    explicitFolder: true,
    provider: ProviderId.claude,
    accounts: [ACCOUNT],
    profile: PermissionProfile.ask,
    phase: { phase: "running", accountId: ACCOUNT.id },
    state: {
      ...INITIAL_SESSION_STATE,
      permissions: [createPermissionRecord(base)],
    },
    limits: [],
    turnInFlight: false,
    canCompact: false,
    flowRef: null,
    orchestrate: false,
    hiddenRequestIds: new Set<string>(),
  };
  const permission = toSessionView(input).permissions[0];
  if (permission === undefined) {
    throw new Error("the pending permission is missing from the session view");
  }
  return permission;
}

type BaseOverrides = Omit<Partial<PermissionBase>, "command"> & {
  readonly command?: string | null;
};

function base(overrides: BaseOverrides = {}): PermissionBase {
  const { command = "pnpm test", ...rest } = overrides;
  return {
    requestId: "req-1",
    toolCallId: "tool-1",
    title: "Run tests",
    kind: "execute",
    ...(command === null ? {} : { command }),
    seq: 0,
    proposedDiffs: [],
    options: [ALLOW_ONCE, REJECT],
    ...rest,
  };
}

describe("toSessionView pending permission suggestions", () => {
  it("suggests_a_command_rule_for_an_execute_request", () => {
    expect(viewOf(base()).suggestedRule).toEqual({
      kind: "command",
      prefix: "pnpm test",
    });
  });

  it("suggests_a_tool_rule_for_an_edit_request", () => {
    expect(
      viewOf(base({ kind: "edit", title: "Edit file", command: null }))
        .suggestedRule,
    ).toEqual({ kind: "tool", name: "edit" });
  });

  it("suggested_rule_absent_for_switch_mode", () => {
    expect(viewOf(base({ kind: SWITCH_MODE_KIND })).suggestedRule).toBe(
      undefined,
    );
  });

  it("suggested_rule_absent_for_empty_first_word", () => {
    expect(viewOf(base({ command: "'' git status" })).suggestedRule).toBe(
      undefined,
    );
  });

  it("suggested_rule_absent_for_compound_command", () => {
    expect(viewOf(base({ command: "cd app && npm test" })).suggestedRule).toBe(
      undefined,
    );
  });

  it("suggested_rule_absent_without_allow_once", () => {
    expect(viewOf(base({ options: [REJECT] })).suggestedRule).toBe(undefined);
  });
});

describe("toSessionView proposed diffs", () => {
  const DIFF = {
    path: "/home/user/project/a.ts",
    change: "modified" as const,
    patch: "@@ -1 +1 @@\n-old\n+new",
  };

  it("pending_permission_view_carries_its_proposed_diffs", () => {
    const view = viewOf(
      base({
        kind: "edit",
        title: "Edit a.ts",
        command: null,
        proposedDiffs: [DIFF],
      }),
    );

    expect(view.proposedDiffs).toEqual([DIFF]);
  });

  it("pending_permission_without_diffs_has_an_empty_list", () => {
    expect(viewOf(base()).proposedDiffs).toEqual([]);
  });
});

const TASK_LISTS = [
  {
    seq: 3,
    entries: [
      { content: "Read the code", status: TaskStatus.completed },
      { content: "Run the tests", status: TaskStatus.inProgress },
    ],
  },
];

function listViewOf(provider: ProviderId): SessionViewInput {
  return {
    id: "sess-1",
    createdAt: 0,
    cwd: "/home/user/project",
    explicitFolder: true,
    provider,
    accounts: [],
    profile: PermissionProfile.ask,
    phase: { phase: "halted" },
    state: { ...INITIAL_SESSION_STATE, taskLists: TASK_LISTS },
    limits: [],
    turnInFlight: false,
    canCompact: false,
    flowRef: null,
    orchestrate: false,
    hiddenRequestIds: new Set<string>(),
  };
}

describe("toSessionView task lists", () => {
  it("maps the snapshots of the session state", () => {
    const view = toSessionView(listViewOf(ProviderId.claude));

    expect(view.taskLists).toEqual([
      {
        seq: 3,
        entries: [
          { content: "Read the code", status: "completed" },
          { content: "Run the tests", status: "in_progress" },
        ],
      },
    ]);
  });

  it("supports the task list for claude, codex and opencode", () => {
    expect(
      [ProviderId.claude, ProviderId.codex, ProviderId.opencode].map(
        (provider) => toSessionView(listViewOf(provider)).taskListSupport,
      ),
    ).toEqual([true, true, true]);
  });

  it("does not support the task list for gemini", () => {
    expect(toSessionView(listViewOf(ProviderId.gemini)).taskListSupport).toBe(
      false,
    );
  });
});
