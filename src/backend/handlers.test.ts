import { realpath } from "node:fs/promises";

import { afterEach, expect, it } from "vitest";

import { PermissionProfile } from "../domain/types";
import { IpcErrorCode } from "../shared/protocol";
import {
  ACCOUNT_A,
  agentOf,
  closeRigs,
  openRig,
  turnEnded,
} from "../../tests/fakes/backendRig";
import { DEFAULT_PERMISSION_OPTIONS } from "../../tests/fakes/fakeAcpAgent";
import { settled } from "../../tests/fakes/settle";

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
  expect(agentOf(rig).modeCalls).toEqual(["default"]);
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
  expect(agentOf(rig).modeCalls).toEqual(["bypassPermissions"]);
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
