import { isAbsolute } from "node:path";

import { z } from "zod";

import {
  effectiveAllowlist,
  type AllowRule,
} from "../../domain/permissionAllowlist";
import { PermissionProfile } from "../../domain/types";
import { AllowRuleSchema } from "../../shared/views";

import { realEditPaths, realPermissionContext } from "../permissionScope";

import {
  AGY_FOLDER_ENV,
  AGY_HOME_ENV,
  AGY_PROFILE_ENV,
  AGY_SETTINGS_FILE_ENV,
  AGY_PROTECTED_ENV,
  AGY_SNAPSHOT_DIR_ENV,
  AGY_WORKTREE_ENV,
  AgyHookDecisionKind,
  AgyToolKind,
  HOOK_INTERNAL_ERROR_REASON,
  HOOK_INVALID_INPUT_REASON,
  HOOK_INVALID_PROFILE_REASON,
  HOOK_INVALID_SCOPE_REASON,
  TOOL_KIND_BY_NAME,
} from "./constants";
import {
  decideAgyTool,
  denyWith,
  pathsOf,
  type AgyHookDecision,
} from "./hookPolicy";
import { HookPayloadSchema, parseJson, type AgyHookPayload } from "./protocol";
import { writeStepSnapshot, type StepSnapshotRequest } from "./snapshots";

export interface HookRunDeps {
  readonly readInput: () => Promise<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readText: (path: string) => Promise<string>;
  readonly write: (line: string) => void;
}

interface HookOutcome {
  readonly decision: AgyHookDecision;
  readonly payload: AgyHookPayload | null;
  readonly worktreeRoot: string;
}

const ProfileSchema = z.enum(PermissionProfile);
const ScopeSchema = z.object({
  homeDir: z.string().min(1),
  protectedPaths: z.array(z.string()),
});
const AllowlistSettingsSchema = z.object({
  permissionAllowlist: z.array(AllowRuleSchema).default([]),
  folderAllowlists: z.record(z.string(), z.array(AllowRuleSchema)).default({}),
});

function rejected(reason: string): HookOutcome {
  return { decision: denyWith(reason), payload: null, worktreeRoot: "" };
}

async function allowRulesOf(deps: HookRunDeps): Promise<readonly AllowRule[]> {
  const file = deps.env[AGY_SETTINGS_FILE_ENV];
  if (file === undefined || file === "") {
    return [];
  }
  try {
    const raw: unknown = JSON.parse(await deps.readText(file));
    const parsed = AllowlistSettingsSchema.safeParse(raw);
    if (!parsed.success) {
      return [];
    }
    const folder = deps.env[AGY_FOLDER_ENV];
    return folder === undefined || folder === ""
      ? parsed.data.permissionAllowlist
      : effectiveAllowlist(
          parsed.data.permissionAllowlist,
          parsed.data.folderAllowlists,
          folder,
        );
  } catch (error) {
    console.warn(`agy allowlist settings unreadable: ${file}`, error);
    return [];
  }
}

async function decide(deps: HookRunDeps): Promise<HookOutcome> {
  const input = await deps.readInput();
  const profile = ProfileSchema.safeParse(deps.env[AGY_PROFILE_ENV]);
  const worktreeRoot = deps.env[AGY_WORKTREE_ENV];
  if (!profile.success || worktreeRoot === undefined || worktreeRoot === "") {
    return rejected(HOOK_INVALID_PROFILE_REASON);
  }
  const scope = ScopeSchema.safeParse({
    homeDir: deps.env[AGY_HOME_ENV],
    protectedPaths: parseJson(deps.env[AGY_PROTECTED_ENV] ?? ""),
  });
  if (!scope.success) {
    return rejected(HOOK_INVALID_SCOPE_REASON);
  }
  const payload = HookPayloadSchema.safeParse(parseJson(input));
  if (!payload.success) {
    return rejected(HOOK_INVALID_INPUT_REASON);
  }
  const context = await realPermissionContext({ worktreeRoot, ...scope.data });
  const realPaths = await realEditPaths(
    pathsOf(payload.data.toolCall.args, worktreeRoot),
    context,
  );
  const rules = await allowRulesOf(deps);
  return {
    decision: decideAgyTool(
      payload.data,
      profile.data,
      context,
      rules,
      realPaths,
    ),
    payload: payload.data,
    worktreeRoot,
  };
}

async function decideOrDeny(deps: HookRunDeps): Promise<HookOutcome> {
  try {
    return await decide(deps);
  } catch (error) {
    console.error("agy policy hook failed", error);
    return rejected(HOOK_INTERNAL_ERROR_REASON);
  }
}

function snapshotRequestOf(
  deps: HookRunDeps,
  outcome: HookOutcome,
): StepSnapshotRequest | null {
  const { payload, worktreeRoot } = outcome;
  const dir = deps.env[AGY_SNAPSHOT_DIR_ENV];
  if (
    payload === null ||
    outcome.decision.decision !== AgyHookDecisionKind.allow ||
    TOOL_KIND_BY_NAME.get(payload.toolCall.name) !== AgyToolKind.edit ||
    dir === undefined ||
    !isAbsolute(dir) ||
    payload.conversationId === undefined ||
    payload.stepIdx === undefined
  ) {
    return null;
  }
  return {
    dir,
    conversationId: payload.conversationId,
    stepIdx: payload.stepIdx,
    paths: pathsOf(payload.toolCall.args, worktreeRoot),
    worktreeRoot,
  };
}

async function recordBefore(
  deps: HookRunDeps,
  outcome: HookOutcome,
): Promise<void> {
  try {
    const request = snapshotRequestOf(deps, outcome);
    if (request !== null) {
      await writeStepSnapshot(request);
    }
  } catch (error) {
    console.error("agy diff snapshot failed", error);
  }
}

export async function runHook(deps: HookRunDeps): Promise<void> {
  const outcome = await decideOrDeny(deps);
  await recordBefore(deps, outcome);
  deps.write(`${JSON.stringify(outcome.decision)}\n`);
}
