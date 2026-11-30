import { profileSupport } from "../domain/permissionModes";
import {
  beginAnswer,
  isVisibleOption,
  SWITCH_MODE_KIND,
  type PermissionRecord,
} from "../domain/permissionRecords";
import { PermissionProfile, type ProviderId } from "../domain/types";
import { IpcError, IpcErrorCode } from "../shared/protocol";

import type { AgentHandle, AgentStartResult } from "./agentAdapter";
import {
  ACP_EXIT_PLAN_BYPASS_OPTION_ID,
  ACP_EXIT_PLAN_DEFAULT_OPTION_ID,
  ALLOW_ONCE_UNAVAILABLE_MESSAGE,
  EXIT_PLAN_OPTION_UNAVAILABLE_MESSAGE,
  HIDDEN_PERMISSION_OPTION_MESSAGE,
  OPTION_KIND_ALLOW_ONCE,
  PLAN_APPROVAL_PROFILE_MESSAGE,
  PLAN_APPROVAL_UNAVAILABLE_MESSAGE,
  PLAN_REQUEST_SETTLED_MESSAGE,
  PROFILE_UNSUPPORTED_MESSAGE,
  UNKNOWN_PERMISSION_MESSAGE,
} from "./constants";
import { transitionError } from "./transitionError";

export interface StartedAgent {
  readonly result: AgentStartResult;
  readonly profile: PermissionProfile;
}

export function assertProfileSupported(
  provider: ProviderId,
  profile: PermissionProfile,
): void {
  const support = profileSupport(provider, profile);
  if (!support.available) {
    throw new IpcError(
      IpcErrorCode.CONFLICT,
      `${PROFILE_UNSUPPORTED_MESSAGE} (${support.reason})`,
    );
  }
}

export function planApprovalOptionId(
  record: PermissionRecord | undefined,
  profile: PermissionProfile,
  provider: ProviderId,
): string {
  if (record === undefined) {
    throw new IpcError(IpcErrorCode.NOT_FOUND, UNKNOWN_PERMISSION_MESSAGE);
  }
  if (record.kind !== SWITCH_MODE_KIND || record.plan === undefined) {
    throw new IpcError(
      IpcErrorCode.CONFLICT,
      PLAN_APPROVAL_UNAVAILABLE_MESSAGE,
    );
  }
  if (record.state !== "pending") {
    throw new IpcError(IpcErrorCode.CONFLICT, PLAN_REQUEST_SETTLED_MESSAGE);
  }
  if (profile === PermissionProfile.plan) {
    throw new IpcError(IpcErrorCode.CONFLICT, PLAN_APPROVAL_PROFILE_MESSAGE);
  }
  assertProfileSupported(provider, profile);
  const preferred =
    profile === PermissionProfile.bypass
      ? ACP_EXIT_PLAN_BYPASS_OPTION_ID
      : ACP_EXIT_PLAN_DEFAULT_OPTION_ID;
  const option =
    record.options.find((item) => item.optionId === preferred) ??
    record.options.find(
      (item) => item.optionId === ACP_EXIT_PLAN_DEFAULT_OPTION_ID,
    ) ??
    record.options.find((item) => item.kind === OPTION_KIND_ALLOW_ONCE);
  if (option === undefined) {
    throw new IpcError(
      IpcErrorCode.CONFLICT,
      EXIT_PLAN_OPTION_UNAVAILABLE_MESSAGE,
    );
  }
  return option.optionId;
}

export async function applyProfiles(
  handles: readonly AgentHandle[],
  profile: PermissionProfile,
): Promise<void> {
  await Promise.all(handles.map((handle) => handle.setProfile(profile)));
}

export async function restoreProfiles(
  handles: readonly AgentHandle[],
  profile: PermissionProfile,
): Promise<void> {
  await Promise.allSettled(handles.map((handle) => handle.setProfile(profile)));
}

export async function syncStartedProfile(
  handle: AgentHandle,
  started: PermissionProfile,
  current: PermissionProfile,
): Promise<void> {
  if (started !== current) {
    await handle.setProfile(current);
  }
}

export class RunProfile {
  private value: PermissionProfile;

  constructor(initial: PermissionProfile) {
    this.value = initial;
  }

  get current(): PermissionProfile {
    return this.value;
  }

  adopt(profile: PermissionProfile): void {
    this.value = profile;
  }

  async switchTo(
    handles: readonly AgentHandle[],
    profile: PermissionProfile,
  ): Promise<void> {
    const previous = this.value;
    this.value = profile;
    try {
      await applyProfiles(handles, profile);
    } catch (error) {
      this.value = previous;
      await restoreProfiles(handles, previous);
      throw error;
    }
  }
}

export function answerOptionRecord(
  record: PermissionRecord | undefined,
  optionId: string,
  visibleOnly: boolean,
): PermissionRecord {
  if (record === undefined) {
    throw new IpcError(IpcErrorCode.NOT_FOUND, UNKNOWN_PERMISSION_MESSAGE);
  }
  if (visibleOnly && !isVisibleOption(record, optionId)) {
    throw new IpcError(
      IpcErrorCode.VALIDATION,
      HIDDEN_PERMISSION_OPTION_MESSAGE,
    );
  }
  const began = beginAnswer(record, optionId);
  if (!began.ok) {
    throw transitionError(began.reason);
  }
  return began.record;
}

export function allowOnceOptionId(
  record: PermissionRecord | undefined,
): string {
  if (record === undefined) {
    throw new IpcError(IpcErrorCode.NOT_FOUND, UNKNOWN_PERMISSION_MESSAGE);
  }
  const option = record.options.find(
    (item) => item.kind === OPTION_KIND_ALLOW_ONCE,
  );
  if (option === undefined) {
    throw new IpcError(IpcErrorCode.CONFLICT, ALLOW_ONCE_UNAVAILABLE_MESSAGE);
  }
  if (!isVisibleOption(record, option.optionId)) {
    throw new IpcError(IpcErrorCode.CONFLICT, HIDDEN_PERMISSION_OPTION_MESSAGE);
  }
  const began = beginAnswer(record, option.optionId);
  if (!began.ok) {
    throw transitionError(began.reason);
  }
  return option.optionId;
}
