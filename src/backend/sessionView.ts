import { PROVIDER_IMAGE_INPUT } from "../domain/attachments";
import type { FileDiff } from "../domain/events";
import { PROVIDER_TASK_LIST } from "../domain/taskList";
import { suggestedRule, type AllowRule } from "../domain/permissionAllowlist";
import {
  SWITCH_MODE_KIND,
  visibleOptions,
  type PermissionRecord,
} from "../domain/permissionRecords";
import type { RotationPhase } from "../domain/rotation";
import type { SessionState, ToolCallEntry } from "../domain/sessionReducer";
import type { Account, PermissionProfile, ProviderId } from "../domain/types";
import type {
  FileDiffView,
  FlowRef,
  LimitView,
  PermissionView,
  SessionView,
  ToolCallView,
} from "../shared/views";

import { ACP_KINDS_EXECUTE, OPTION_KIND_ALLOW_ONCE } from "./constants";

export interface SessionViewInput {
  readonly id: string;
  readonly createdAt: number;
  readonly cwd: string;
  readonly explicitFolder: boolean;
  readonly provider: ProviderId;
  readonly accounts: readonly Account[];
  readonly profile: PermissionProfile;
  readonly phase: RotationPhase;
  readonly state: SessionState;
  readonly limits: readonly LimitView[];
  readonly turnInFlight: boolean;
  readonly canCompact: boolean;
  readonly flowRef: FlowRef | null;
  readonly orchestrate: boolean;
  readonly hiddenRequestIds: ReadonlySet<string>;
}

function activeAccountOf(phase: RotationPhase): string | null {
  switch (phase.phase) {
    case "running":
    case "waiting":
      return phase.accountId;
    case "switching":
      return phase.from;
    case "failed":
      return phase.runningAccountId;
    case "halted":
    case "stopped":
      return null;
  }
}

function toFileDiffView(diff: FileDiff): FileDiffView {
  return "patch" in diff
    ? {
        path: diff.path,
        change: diff.change,
        patch: diff.patch,
        ...(diff.oldSideVerified === true
          ? { oldSideVerified: true as const }
          : {}),
        ...(diff.moveTarget === true ? { moveTarget: true as const } : {}),
      }
    : {
        path: diff.path,
        change: diff.change,
        omitted: diff.omitted,
        ...(diff.moveTarget === true ? { moveTarget: true as const } : {}),
      };
}

function toToolCallView(tool: ToolCallEntry): ToolCallView {
  const { diffs, ...rest } = tool;
  return {
    ...rest,
    ...(diffs === undefined ? {} : { diffs: diffs.map(toFileDiffView) }),
  };
}

function suggestedRuleOf(record: PermissionRecord): AllowRule | undefined {
  if (
    record.kind === SWITCH_MODE_KIND ||
    !visibleOptions(record).some(
      (option) => option.kind === OPTION_KIND_ALLOW_ONCE,
    )
  ) {
    return undefined;
  }
  return (
    suggestedRule({
      kind: record.kind,
      title: record.title,
      ...(record.command === undefined ? {} : { command: record.command }),
      execute: ACP_KINDS_EXECUTE.includes(record.kind),
    }) ?? undefined
  );
}

function pendingPermissions(input: SessionViewInput): PermissionView[] {
  return input.state.permissions.flatMap((record) => {
    if (
      record.state !== "pending" ||
      input.hiddenRequestIds.has(record.requestId)
    ) {
      return [];
    }
    const suggested = suggestedRuleOf(record);
    return [
      {
        requestId: record.requestId,
        toolCallId: record.toolCallId,
        title: record.title,
        ...(record.command === undefined ? {} : { command: record.command }),
        ...(record.plan === undefined ? {} : { plan: record.plan }),
        ...(suggested === undefined ? {} : { suggestedRule: suggested }),
        seq: record.seq,
        proposedDiffs: record.proposedDiffs.map((diff) => ({ ...diff })),
        options: visibleOptions(record).map((option) => ({ ...option })),
      },
    ];
  });
}

export function toSessionView(input: SessionViewInput): SessionView {
  const { state } = input;
  const activeAccountId = activeAccountOf(input.phase);
  const activeProvider =
    input.accounts.find((account) => account.id === activeAccountId)
      ?.provider ?? input.provider;
  return {
    id: input.id,
    createdAt: input.createdAt,
    cwd: input.cwd,
    explicitFolder: input.explicitFolder,
    provider: input.provider,
    profile: input.profile,
    phase: input.phase,
    activeAccountId,
    activeProvider,
    messages: state.messages.map((message) => ({ ...message })),
    toolCalls: state.toolCalls.map(toToolCallView),
    taskLists: state.taskLists.map((list) => ({
      seq: list.seq,
      entries: list.entries.map((entry) => ({ ...entry })),
    })),
    permissions: pendingPermissions(input),
    limits: [...input.limits],
    lastTurn: state.lastTurn,
    turnInFlight: input.turnInFlight,
    flowRef: input.flowRef,
    currentModel: state.currentModel,
    contextUsage:
      state.contextUsage === null ? null : { ...state.contextUsage },
    usage: state.usage,
    turns: state.turns.map((turn) => ({ ...turn })),
    orchestrate: input.orchestrate,
    imageInput: PROVIDER_IMAGE_INPUT[activeProvider],
    canCompact: input.canCompact,
    taskListSupport: PROVIDER_TASK_LIST[activeProvider],
    prompts: state.prompts.map((prompt) => ({
      ...prompt,
      attachments: [...prompt.attachments],
    })),
  };
}
