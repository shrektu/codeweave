import { describe, expect, it, vi } from "vitest";

import {
  createPermissionRecord,
  type PermissionRecord,
} from "../domain/permissionRecords";
import { PermissionProfile } from "../domain/types";
import { IpcErrorCode } from "../shared/protocol";

import type { AgentHandle } from "./agentAdapter";
import {
  RunProfile,
  allowOnceOptionId,
  applyProfiles,
  restoreProfiles,
  syncStartedProfile,
} from "./permissionProfiles";

const ALLOW_ONCE = {
  optionId: "allow",
  name: "Allow once",
  kind: "allow_once",
};
const REJECT_ONCE = {
  optionId: "reject",
  name: "Reject",
  kind: "reject_once",
};

function recordOf(
  options: readonly { optionId: string; name: string; kind: string }[] = [
    ALLOW_ONCE,
    REJECT_ONCE,
  ],
): PermissionRecord {
  return createPermissionRecord({
    requestId: "r1",
    toolCallId: "t1",
    title: "Run tests",
    kind: "execute",
    seq: 0,
    proposedDiffs: [],
    options,
  });
}

function fakeHandle(
  setProfile: (profile: PermissionProfile) => Promise<void>,
): AgentHandle {
  return {
    accountId: "acc",
    nativeSessionId: null,
    resumed: false,
    runId: "run",
    subscribe: () => () => undefined,
    prompt: () => Promise.resolve(),
    answerPermission: () => undefined,
    setProfile,
    cancel: () => Promise.resolve(),
    stop: () => Promise.resolve({ ok: true }),
  };
}

describe("allow once option id", () => {
  it("returns_the_allow_once_option", () => {
    expect(allowOnceOptionId(recordOf())).toBe("allow");
  });

  it("rejects_a_missing_record", () => {
    expect(() => allowOnceOptionId(undefined)).toThrow(
      expect.objectContaining({ code: IpcErrorCode.NOT_FOUND }),
    );
  });

  it("rejects_a_request_without_allow_once", () => {
    expect(() => allowOnceOptionId(recordOf([REJECT_ONCE]))).toThrow(
      expect.objectContaining({ code: IpcErrorCode.CONFLICT }),
    );
  });

  it("rejects_an_expired_request", () => {
    const record = recordOf();
    const expired: PermissionRecord = { ...record, state: "expired" };

    expect(() => allowOnceOptionId(expired)).toThrow(
      expect.objectContaining({ code: IpcErrorCode.EXPIRED }),
    );
  });

  it("rejects_an_answered_request", () => {
    const record = recordOf();
    const resolved: PermissionRecord = {
      ...record,
      state: "resolved",
      optionId: "allow",
    };

    expect(() => allowOnceOptionId(resolved)).toThrow(
      expect.objectContaining({ code: IpcErrorCode.CONFLICT }),
    );
  });
});

describe("profile propagation", () => {
  it("apply_profiles_sets_the_profile_on_every_handle", async () => {
    const first = vi.fn(() => Promise.resolve());
    const second = vi.fn(() => Promise.resolve());

    await applyProfiles(
      [fakeHandle(first), fakeHandle(second)],
      PermissionProfile.ask,
    );

    expect(first).toHaveBeenCalledWith(PermissionProfile.ask);
    expect(second).toHaveBeenCalledWith(PermissionProfile.ask);
  });

  it("apply_profiles_propagates_a_failure", async () => {
    const failing = vi.fn(() => Promise.reject(new Error("mode failed")));
    const other = vi.fn(() => Promise.resolve());

    await expect(
      applyProfiles(
        [fakeHandle(other), fakeHandle(failing)],
        PermissionProfile.ask,
      ),
    ).rejects.toThrow("mode failed");
  });

  it("restore_profiles_settles_after_a_failure", async () => {
    const failing = vi.fn(() => Promise.reject(new Error("mode failed")));
    const other = vi.fn(() => Promise.resolve());

    await expect(
      restoreProfiles(
        [fakeHandle(failing), fakeHandle(other)],
        PermissionProfile.ask,
      ),
    ).resolves.toBeUndefined();

    expect(failing).toHaveBeenCalledWith(PermissionProfile.ask);
    expect(other).toHaveBeenCalledWith(PermissionProfile.ask);
  });

  it("sync_started_profile_skips_a_matching_profile", async () => {
    const setProfile = vi.fn(() => Promise.resolve());

    await syncStartedProfile(
      fakeHandle(setProfile),
      PermissionProfile.ask,
      PermissionProfile.ask,
    );

    expect(setProfile).not.toHaveBeenCalled();
  });

  it("sync_started_profile_switches_a_stale_handle", async () => {
    const setProfile = vi.fn(() => Promise.resolve());

    await syncStartedProfile(
      fakeHandle(setProfile),
      PermissionProfile.bypass,
      PermissionProfile.ask,
    );

    expect(setProfile).toHaveBeenCalledWith(PermissionProfile.ask);
  });
});

describe("run profile", () => {
  it("switch_to_updates_the_current_profile", async () => {
    const runProfile = new RunProfile(PermissionProfile.ask);
    const setProfile = vi.fn(() => Promise.resolve());

    await runProfile.switchTo(
      [fakeHandle(setProfile)],
      PermissionProfile.unattended,
    );

    expect(runProfile.current).toBe(PermissionProfile.unattended);
    expect(setProfile).toHaveBeenCalledWith(PermissionProfile.unattended);
  });

  it("switch_rolls_back_and_restores_on_failure", async () => {
    const runProfile = new RunProfile(PermissionProfile.ask);
    const rejected = vi.fn(() =>
      Promise.reject(new Error("cannot switch to accept-edits")),
    );
    const calls: PermissionProfile[] = [];
    const recovering = vi.fn((profile: PermissionProfile) => {
      calls.push(profile);
      return Promise.resolve();
    });

    await expect(
      runProfile.switchTo(
        [fakeHandle(rejected), fakeHandle(recovering)],
        PermissionProfile.acceptEdits,
      ),
    ).rejects.toThrow("cannot switch to accept-edits");

    expect(runProfile.current).toBe(PermissionProfile.ask);
    expect(rejected).toHaveBeenCalledWith(PermissionProfile.acceptEdits);
    expect(calls).toEqual([
      PermissionProfile.acceptEdits,
      PermissionProfile.ask,
    ]);
  });
});
