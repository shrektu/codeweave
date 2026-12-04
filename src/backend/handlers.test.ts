import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";

import { afterEach, expect, it } from "vitest";

import type { PermissionOption } from "@agentclientprotocol/sdk";
import { PermissionProfile } from "../domain/types";
import { IpcErrorCode } from "../shared/protocol";
import {
  ACCOUNT_A,
  agentOf,
  type BackendRig,
  closeRigs,
  openRig,
  turnEnded,
} from "../../tests/fakes/backendRig";
import { DEFAULT_PERMISSION_OPTIONS } from "../../tests/fakes/fakeAcpAgent";
import { fakeAttachmentStore } from "../../tests/fakes/fakeAttachmentStore";
import { fakeCheckpointStore } from "../../tests/fakes/fakeCheckpointStore";
import { fakeFileCompletion } from "../../tests/fakes/fakeFileCompletion";
import { fakeOrchestrator } from "../../tests/fakes/fakeOrchestrator";
import { makeTempDir } from "../../tests/fakes/processHelpers";
import {
  fakeFlowRuns,
  fakeProbes,
  fakeSessionHistory,
  fakeSessionPool,
  fakeSessionWorktrees,
  fakeTerminals,
} from "../../tests/fakes/fakeSessions";
import { fakeSlashCommands } from "../../tests/fakes/fakeSlashCommands";
import { fakeSecrets } from "../../tests/fakes/fakeVault";
import { settled } from "../../tests/fakes/settle";

import { createHandlers } from "./handlers";
import { createJsonStore } from "./storage";

afterEach(closeRigs);

it("session_set_profile_returns_the_switched_view", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });

  const switched = await rig.call("session/setProfile", {
    sessionId: started.id,
    profile: PermissionProfile.unattended,
  });

  expect(switched.profile).toBe(PermissionProfile.unattended);
  expect(agentOf(rig).modeCalls).toEqual(["default", "default"]);
});

it("session_set_profile_switches_the_native_mode", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });

  const switched = await rig.call("session/setProfile", {
    sessionId: started.id,
    profile: PermissionProfile.bypass,
  });

  expect(switched.profile).toBe(PermissionProfile.bypass);
  expect(agentOf(rig).modeCalls).toEqual(["default", "bypassPermissions"]);
});

it("session_set_profile_unknown_session_is_not_found", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });

  await expect(
    rig.call("session/setProfile", {
      sessionId: "missing",
      profile: PermissionProfile.ask,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.NOT_FOUND });
});

it("permission_allow_always_stores_rule_and_answers", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });
  agentOf(rig).enqueue([
    {
      type: "permission",
      toolCallId: "t1",
      title: "Run tests",
      kind: "execute",
      rawInput: { command: "npm test" },
      paths: [],
      options: DEFAULT_PERMISSION_OPTIONS,
    },
    { type: "end", stopReason: "end_turn" },
  ]);
  const turn = rig.call("session/prompt", {
    sessionId: started.id,
    text: "run the tests",
  });
  await settled(async () => {
    const view = await rig.session();
    expect(view.permissions).toHaveLength(1);
  });
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("permission request missing");
  }

  const result = await rig.call("permission/allowAlways", {
    requestId: pending.requestId,
    rule: { kind: "command", prefix: "npm test" },
    scope: "instance",
    sessionId: started.id,
  });
  await turn;

  expect(result).toEqual({ ok: true });
  const settings = await rig.call("settings/get", {});
  expect(settings.permissionAllowlist).toEqual([
    { kind: "command", prefix: "npm test" },
  ]);
  expect(rig.broadcastsOf("settings/changed")).toContainEqual(settings);
});

it("always_allow_suggestion_auto_allows_repeat_command", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });
  const command = "npm test --watch";
  const request = {
    type: "permission",
    toolCallId: "t-repeat-1",
    title: "Run tests",
    kind: "execute",
    rawInput: { command },
    paths: [],
    options: DEFAULT_PERMISSION_OPTIONS,
  } as const;
  agentOf(rig).enqueue([request, { type: "end", stopReason: "end_turn" }]);
  const firstTurn = rig.call("session/prompt", {
    sessionId: started.id,
    text: "run the tests",
  });
  await settled(async () => {
    expect((await rig.session()).permissions).toHaveLength(1);
  });
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("permission request missing");
  }
  const suggested = pending.suggestedRule;
  if (suggested === undefined) {
    throw new Error("suggested rule missing");
  }

  expect(suggested).toEqual({ kind: "command", prefix: "npm test" });
  await rig.call("permission/allowAlways", {
    requestId: pending.requestId,
    rule: suggested,
    scope: "instance",
    sessionId: started.id,
  });
  await firstTurn;
  await turnEnded(rig);

  agentOf(rig).enqueue([
    { ...request, toolCallId: "t-repeat-2" },
    { type: "end", stopReason: "end_turn" },
  ]);
  await rig.call("session/prompt", {
    sessionId: started.id,
    text: "run the tests again",
  });

  await settled(() => {
    expect(agentOf(rig).permissionOutcomes).toEqual([
      { outcome: "selected", optionId: "allow-once" },
      { outcome: "selected", optionId: "allow-once" },
    ]);
  });
  expect((await rig.session()).permissions).toEqual([]);
});

it("permission_allow_always_folder_scope_uses_session_cwd", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });
  agentOf(rig).enqueue([
    {
      type: "permission",
      toolCallId: "t2",
      title: "Edit a file",
      kind: "edit",
      rawInput: { path: `${rig.cwd}/a.ts` },
      paths: [`${rig.cwd}/a.ts`],
      options: DEFAULT_PERMISSION_OPTIONS,
    },
    { type: "end", stopReason: "end_turn" },
  ]);
  const turn = rig.call("session/prompt", {
    sessionId: started.id,
    text: "edit it",
  });
  await settled(async () => {
    const view = await rig.session();
    expect(view.permissions).toHaveLength(1);
  });
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("permission request missing");
  }

  await rig.call("permission/allowAlways", {
    requestId: pending.requestId,
    rule: { kind: "tool", name: "edit" },
    scope: "folder",
    sessionId: started.id,
  });
  await turn;

  const folder = await realpath(rig.cwd);
  const settings = await rig.call("settings/get", {});
  expect(settings.folderAllowlists).toEqual({
    [folder]: [{ kind: "tool", name: "edit" }],
  });
});

it("settings_set_accepts_permission_allowlists", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const folder = await realpath(rig.cwd);

  const view = await rig.call("settings/set", {
    permissionAllowlist: [{ kind: "command", prefix: "npm test" }],
    folderAllowlists: { [folder]: [{ kind: "tool", name: "edit" }] },
  });

  expect(view.permissionAllowlist).toEqual([
    { kind: "command", prefix: "npm test" },
  ]);
  expect(view.folderAllowlists).toEqual({
    [folder]: [{ kind: "tool", name: "edit" }],
  });
});

it("resume_restores_the_switched_profile", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });
  await rig.call("session/prompt", {
    sessionId: started.id,
    text: "hello",
  });
  await turnEnded(rig);
  await rig.call("session/setProfile", {
    sessionId: started.id,
    profile: PermissionProfile.unattended,
  });
  await rig.call("session/stop", { sessionId: started.id });
  await rig.call("session/close", { sessionId: started.id });
  await rig.call("history/list", {});

  const resumed = await rig.call("session/resume", {
    sessionId: started.id,
  });

  expect(resumed.profile).toBe(PermissionProfile.unattended);
});

it("resumed_session_reasserts_profile_mode_on_start", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });
  await rig.call("session/prompt", {
    sessionId: started.id,
    text: "hello",
  });
  await turnEnded(rig);
  await rig.call("session/stop", { sessionId: started.id });
  await rig.call("session/close", { sessionId: started.id });
  await rig.call("history/list", {});

  const resumed = await rig.call("session/resume", {
    sessionId: started.id,
  });

  expect(resumed.profile).toBe(PermissionProfile.ask);
  expect(agentOf(rig, 1).modeCalls).toEqual(["default"]);
});

const PLAN_TEXT = "# Plan\n\n1. Read the code\n2. Write the fix";
const EXIT_PLAN_DEFAULT = "exit-plan-default";
const EXIT_PLAN_BYPASS = "exit-plan-bypass";
const KEEP_PLANNING = "keep-planning";
const EXIT_PLAN_OPTIONS: readonly PermissionOption[] = [
  {
    optionId: EXIT_PLAN_DEFAULT,
    name: "Yes, manually approve edits",
    kind: "allow_once",
  },
  {
    optionId: EXIT_PLAN_BYPASS,
    name: "Yes, and bypass permissions",
    kind: "allow_once",
  },
  {
    optionId: "exit-plan-auto",
    name: "Yes, auto-accept edits",
    kind: "allow_once",
  },
  { optionId: KEEP_PLANNING, name: "No, keep planning", kind: "reject_once" },
];

interface ExitPlanRig {
  readonly rig: BackendRig;
  readonly sessionId: string;
}

async function exitPlanRig(
  profile: PermissionProfile,
  options: readonly PermissionOption[] = EXIT_PLAN_OPTIONS,
): Promise<ExitPlanRig> {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile,
  });
  agentOf(rig).enqueue([
    {
      type: "permission",
      toolCallId: "plan-1",
      title: "Exit plan mode",
      kind: "switch_mode",
      rawInput: { plan: PLAN_TEXT },
      paths: [],
      options: [...options],
    },
    { type: "end", stopReason: "end_turn" },
  ]);
  await rig.call("session/prompt", {
    sessionId: started.id,
    text: "plan the work",
  });
  await settled(async () => {
    expect((await rig.session()).permissions).toHaveLength(1);
  });
  return { rig, sessionId: started.id };
}

async function enterPlanRig(profile: PermissionProfile): Promise<ExitPlanRig> {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile,
  });
  agentOf(rig).enqueue([
    {
      type: "permission",
      toolCallId: "enter-plan-1",
      title: "EnterPlanMode",
      kind: "switch_mode",
      paths: [],
      options: DEFAULT_PERMISSION_OPTIONS,
    },
    { type: "end", stopReason: "end_turn" },
  ]);
  await rig.call("session/prompt", {
    sessionId: started.id,
    text: "enter plan mode",
  });
  return { rig, sessionId: started.id };
}

it("session_start_in_plan_sets_acp_plan_mode", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });

  await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.plan,
  });

  expect(agentOf(rig).modeCalls).toEqual(["plan"]);
});

it("session_set_profile_plan_sets_acp_plan_mode", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });

  await rig.call("session/setProfile", {
    sessionId: started.id,
    profile: PermissionProfile.plan,
  });
  await rig.call("session/setProfile", {
    sessionId: started.id,
    profile: PermissionProfile.ask,
  });

  expect(agentOf(rig).modeCalls).toEqual(["default", "plan", "default"]);
});

it("exit_plan_request_exposes_plan_text", async () => {
  const { rig } = await exitPlanRig(PermissionProfile.plan);

  const pending = (await rig.session()).permissions[0];

  expect(pending?.plan).toBe(PLAN_TEXT);
});

it.each([
  PermissionProfile.plan,
  PermissionProfile.ask,
  PermissionProfile.acceptEdits,
])("exit_plan_request_waits_for_user_in_%s", async (profile) => {
  const { rig } = await exitPlanRig(profile);

  expect(agentOf(rig).permissionOutcomes).toEqual([]);
  expect((await rig.session()).permissions).toHaveLength(1);
});

it.each([PermissionProfile.unattended, PermissionProfile.bypass])(
  "enter_plan_request_auto_allowed_in_%s",
  async (profile) => {
    const { rig } = await enterPlanRig(profile);

    await settled(() => {
      expect(agentOf(rig).permissionOutcomes).toEqual([
        { outcome: "selected", optionId: "allow-once" },
      ]);
    });

    expect((await rig.session()).permissions).toEqual([]);
  },
);

it("plan_request_view_shows_only_reject_options", async () => {
  const { rig } = await exitPlanRig(PermissionProfile.plan);

  const pending = (await rig.session()).permissions[0];

  expect(pending?.options.map((option) => option.kind)).toEqual([
    "reject_once",
  ]);
  expect(pending?.options.map((option) => option.optionId)).toEqual([
    KEEP_PLANNING,
  ]);
});

it("permission_answer_rejects_hidden_option", async () => {
  const plan = await exitPlanRig(PermissionProfile.plan);
  const pending = (await plan.rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }

  await expect(
    plan.rig.call("permission/answer", {
      sessionId: plan.sessionId,
      requestId: pending.requestId,
      optionId: EXIT_PLAN_BYPASS,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION });

  const ask = await openRig({ accounts: [ACCOUNT_A] });
  const started = await ask.call("session/start", {
    cwd: ask.cwd,
    profile: PermissionProfile.ask,
  });
  agentOf(ask).enqueue([
    {
      type: "permission",
      toolCallId: "run-always",
      title: "Run tests",
      kind: "execute",
      rawInput: { command: "make build" },
      paths: [],
      options: DEFAULT_PERMISSION_OPTIONS,
    },
  ]);
  await ask.call("session/prompt", {
    sessionId: started.id,
    text: "run it",
  });
  await settled(async () => {
    expect((await ask.session()).permissions).toHaveLength(1);
  });
  const normal = (await ask.session()).permissions[0];
  if (normal === undefined) {
    throw new Error("permission request missing");
  }

  await expect(
    ask.call("permission/answer", {
      sessionId: started.id,
      requestId: normal.requestId,
      optionId: "allow-always",
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION });

  expect(agentOf(plan.rig).permissionOutcomes).toEqual([]);
  expect(agentOf(ask).permissionOutcomes).toEqual([]);
});

it("approve_plan_switches_mode_and_answers_default", async () => {
  const { rig, sessionId } = await exitPlanRig(PermissionProfile.plan);
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }

  const result = await rig.call("session/approvePlan", {
    sessionId,
    requestId: pending.requestId,
    profile: PermissionProfile.acceptEdits,
  });

  expect(result).toEqual({ ok: true });
  expect((await rig.session()).profile).toBe(PermissionProfile.acceptEdits);
  expect(agentOf(rig).modeCalls).toEqual(["plan"]);
  await settled(() => {
    expect(agentOf(rig).permissionOutcomes).toEqual([
      { outcome: "selected", optionId: EXIT_PLAN_DEFAULT },
    ]);
  });
});

it("approve_plan_to_bypass_answers_exit_plan_bypass", async () => {
  const { rig, sessionId } = await exitPlanRig(PermissionProfile.plan);
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }

  const result = await rig.call("session/approvePlan", {
    sessionId,
    requestId: pending.requestId,
    profile: PermissionProfile.bypass,
  });

  expect(result).toEqual({ ok: true });
  expect((await rig.session()).profile).toBe(PermissionProfile.bypass);
  expect(agentOf(rig).modeCalls).toEqual(["plan"]);
  await settled(() => {
    expect(agentOf(rig).permissionOutcomes).toEqual([
      { outcome: "selected", optionId: EXIT_PLAN_BYPASS },
    ]);
  });
});

it("approve_plan_sends_no_set_mode", async () => {
  const { rig, sessionId } = await exitPlanRig(PermissionProfile.plan);
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }
  const before = [...agentOf(rig).modeCalls];

  await rig.call("session/approvePlan", {
    sessionId,
    requestId: pending.requestId,
    profile: PermissionProfile.acceptEdits,
  });

  expect(agentOf(rig).modeCalls).toEqual(before);
  expect(agentOf(rig).modeCalls).toEqual(["plan"]);
});

it("approve_plan_rejects_enter_plan_request", async () => {
  const { rig, sessionId } = await enterPlanRig(PermissionProfile.plan);
  await settled(async () => {
    expect((await rig.session()).permissions).toHaveLength(1);
  });
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("enter plan request missing");
  }

  await expect(
    rig.call("session/approvePlan", {
      sessionId,
      requestId: pending.requestId,
      profile: PermissionProfile.acceptEdits,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });

  expect(agentOf(rig).permissionOutcomes).toEqual([]);
  expect((await rig.session()).profile).toBe(PermissionProfile.plan);
});

it("approve_plan_expired_request_keeps_profile", async () => {
  const { rig, sessionId } = await exitPlanRig(PermissionProfile.plan);
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }
  rig.container.contained[0]?.emitExit(1);
  await settled(async () => {
    expect((await rig.session()).phase.phase).toBe("failed");
  });

  await expect(
    rig.call("session/approvePlan", {
      sessionId,
      requestId: pending.requestId,
      profile: PermissionProfile.acceptEdits,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });

  expect((await rig.session()).profile).toBe(PermissionProfile.plan);
});

it("approve_plan_falls_back_to_an_allow_once_option", async () => {
  const { rig, sessionId } = await exitPlanRig(PermissionProfile.plan, [
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ]);
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }

  await rig.call("session/approvePlan", {
    sessionId,
    requestId: pending.requestId,
    profile: PermissionProfile.acceptEdits,
  });

  await settled(() => {
    expect(agentOf(rig).permissionOutcomes).toEqual([
      { outcome: "selected", optionId: "allow-once" },
    ]);
  });
});

it("approve_plan_unknown_request_is_not_found", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.plan,
  });

  await expect(
    rig.call("session/approvePlan", {
      sessionId: started.id,
      requestId: "missing",
      profile: PermissionProfile.acceptEdits,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.NOT_FOUND });

  expect(agentOf(rig).permissionOutcomes).toEqual([]);
  expect((await rig.session()).profile).toBe(PermissionProfile.plan);
});

it("approve_plan_rejects_a_non_plan_request", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });
  agentOf(rig).enqueue([
    {
      type: "permission",
      toolCallId: "run-1",
      title: "Run tests",
      kind: "execute",
      rawInput: { command: "make build" },
      paths: [],
      options: DEFAULT_PERMISSION_OPTIONS,
    },
  ]);
  await rig.call("session/prompt", {
    sessionId: started.id,
    text: "run it",
  });
  await settled(async () => {
    expect((await rig.session()).permissions).toHaveLength(1);
  });
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("permission request missing");
  }

  await expect(
    rig.call("session/approvePlan", {
      sessionId: started.id,
      requestId: pending.requestId,
      profile: PermissionProfile.acceptEdits,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });

  expect(agentOf(rig).permissionOutcomes).toEqual([]);
  expect((await rig.session()).profile).toBe(PermissionProfile.ask);
});

it("approve_plan_rejects_an_answered_request", async () => {
  const { rig, sessionId } = await exitPlanRig(PermissionProfile.plan);
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }
  await rig.call("permission/answer", {
    requestId: pending.requestId,
    optionId: KEEP_PLANNING,
    sessionId,
  });

  await expect(
    rig.call("session/approvePlan", {
      sessionId,
      requestId: pending.requestId,
      profile: PermissionProfile.acceptEdits,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });

  expect((await rig.session()).profile).toBe(PermissionProfile.plan);
});

it("approve_plan_rejects_plan_as_the_target", async () => {
  const { rig, sessionId } = await exitPlanRig(PermissionProfile.plan);
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("plan request missing");
  }

  await expect(
    rig.call("session/approvePlan", {
      sessionId,
      requestId: pending.requestId,
      profile: PermissionProfile.plan,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });

  expect(agentOf(rig).permissionOutcomes).toEqual([]);
  expect((await rig.session()).profile).toBe(PermissionProfile.plan);
});

it("allow_always_unknown_request_saves_no_rule", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });

  await expect(
    rig.call("permission/allowAlways", {
      requestId: "missing-request",
      rule: { kind: "command", prefix: "npm test" },
      scope: "instance",
      sessionId: started.id,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.NOT_FOUND });

  const settings = await rig.call("settings/get", {});
  expect(settings.permissionAllowlist).toEqual([]);
});

it("allow_always_without_allow_once_saves_no_rule", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  const started = await rig.call("session/start", {
    cwd: rig.cwd,
    profile: PermissionProfile.ask,
  });
  agentOf(rig).enqueue([
    {
      type: "permission",
      toolCallId: "t-reject-only",
      title: "Run tests",
      kind: "execute",
      rawInput: { command: "npm test" },
      paths: [],
      options: [
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
    { type: "end", stopReason: "end_turn" },
  ]);
  await rig.call("session/prompt", {
    sessionId: started.id,
    text: "run the tests",
  });
  await settled(async () => {
    expect((await rig.session()).permissions).toHaveLength(1);
  });
  const pending = (await rig.session()).permissions[0];
  if (pending === undefined) {
    throw new Error("permission request missing");
  }

  await expect(
    rig.call("permission/allowAlways", {
      requestId: pending.requestId,
      rule: { kind: "command", prefix: "npm test" },
      scope: "instance",
      sessionId: started.id,
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.CONFLICT });

  const settings = await rig.call("settings/get", {});
  expect(settings.permissionAllowlist).toEqual([]);
  expect((await rig.session()).permissions).toHaveLength(1);
});

it("allow_always_unknown_run_saves_no_rule", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });

  await expect(
    rig.call("permission/allowAlways", {
      requestId: "missing-request",
      rule: { kind: "command", prefix: "npm test" },
      scope: "instance",
      runId: "missing-run",
    }),
  ).rejects.toMatchObject({ code: IpcErrorCode.NOT_FOUND });

  const settings = await rig.call("settings/get", {});
  expect(settings.permissionAllowlist).toEqual([]);
});

async function handlersWithFlowRuns(
  flowRuns: ReturnType<typeof fakeFlowRuns>,
): Promise<ReturnType<typeof createHandlers>> {
  const userData = await makeTempDir();
  return createHandlers({
    store: createJsonStore(userData),
    ...fakeSecrets(userData),
    userData,
    homeDir: tmpdir(),
    broadcast: () => undefined,
    sessions: fakeSessionPool(),
    history: fakeSessionHistory(),
    checkpoints: fakeCheckpointStore(),
    attachments: fakeAttachmentStore(),
    files: fakeFileCompletion(),
    commands: fakeSlashCommands(),
    worktrees: fakeSessionWorktrees(),
    inspectWorktree: (cwd) => Promise.resolve({ isRepo: false, cwd }),
    flowRuns,
    orchestrator: fakeOrchestrator(),
    probes: fakeProbes(),
    catalog: { load: () => Promise.resolve({ models: [], error: null }) },
    containerStatus: { available: true, message: null },
    terminals: fakeTerminals(),
    postUpdaterConfig: () => undefined,
    editedFiles: {
      observeMain: () => undefined,
      observeRun: () => undefined,
      forget: () => undefined,
      views: () => [],
      markReverted: () => undefined,
      clearReverted: () => undefined,
      setPositionedDiff: () => undefined,
      isWholeReverted: () => false,
    },
  });
}

it("approve_plan_in_flow_run_reaches_run_session", async () => {
  const calls: unknown[] = [];
  const handlers = await handlersWithFlowRuns(
    fakeFlowRuns({
      approvePlan: (runId, requestId, profile) => {
        calls.push({ runId, requestId, profile });
        return Promise.resolve();
      },
    }),
  );

  const result = await handlers["session/approvePlan"]({
    runId: "run-1",
    requestId: "req-plan",
    profile: PermissionProfile.acceptEdits,
  });

  expect(result).toEqual({ ok: true });
  expect(calls).toEqual([
    {
      runId: "run-1",
      requestId: "req-plan",
      profile: PermissionProfile.acceptEdits,
    },
  ]);
});
