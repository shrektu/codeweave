import { useState, type JSX } from "react";

import type { PermissionOption } from "../../domain/events";
import { profileSupport } from "../../domain/permissionModes";
import { PermissionProfile, ProviderId } from "../../domain/types";
import type { PermissionView, SessionView } from "../../shared/views";
import { errorMessage } from "../errorMessage";
import { shownSessionOf } from "../format";
import { Markdown } from "../markdown/Markdown";
import { PROFILE_OPTIONS, type ProfileOption } from "../profileOptions";
import { useApp } from "../services";
import { useAsyncAction, type AsyncAction } from "../useAsyncAction";

import { useBypassGuard, type BypassGuard } from "./BypassConfirmDialog";
import { PermissionCard } from "./PermissionCard";
import { PERMISSION_STRINGS } from "./permissionStrings";

const REJECT_KIND_PREFIX = "reject";

export interface PermissionEntryProps {
  readonly permission: PermissionView;
  readonly sessionId: string;
  readonly runId: string | null;
}

export function PermissionEntry({
  permission,
  sessionId,
  runId,
}: PermissionEntryProps): JSX.Element {
  return permission.plan === undefined ? (
    <PermissionCard
      permission={permission}
      sessionId={sessionId}
      runId={runId}
    />
  ) : (
    <PlanCard permission={permission} sessionId={sessionId} runId={runId} />
  );
}

function modesFor(session: SessionView | null): readonly ProfileOption[] {
  return PROFILE_OPTIONS.filter(
    (option) =>
      option.value !== PermissionProfile.plan &&
      (session === null ||
        profileSupport(session.activeProvider, option.value).available),
  );
}

function targetOf(
  sessionId: string,
  runId: string | null,
): { readonly runId: string } | { readonly sessionId: string } {
  return runId === null ? { sessionId } : { runId };
}

interface PlanActions {
  readonly action: AsyncAction;
  readonly guard: BypassGuard;
  readonly rejectOption: PermissionOption | undefined;
  readonly keepPlanning: () => void;
}

function usePlanActions(
  permission: PermissionView,
  sessionId: string,
  runId: string | null,
): PlanActions {
  const { client } = useApp();
  const action = useAsyncAction();
  const rejectOption = permission.options.find((option) =>
    option.kind.startsWith(REJECT_KIND_PREFIX),
  );
  const approve = (profile: PermissionProfile): void => {
    void action.run(() =>
      client.request("session/approvePlan", {
        requestId: permission.requestId,
        profile,
        ...targetOf(sessionId, runId),
      }),
    );
  };
  const guard = useBypassGuard(approve);
  const keepPlanning = (): void => {
    if (rejectOption === undefined) {
      return;
    }
    void action.run(() =>
      client.request("permission/answer", {
        requestId: permission.requestId,
        optionId: rejectOption.optionId,
        ...targetOf(sessionId, runId),
      }),
    );
  };
  return { action, guard, rejectOption, keepPlanning };
}

function ApproveButtons({
  modes,
  disabled,
  onChoose,
}: {
  readonly modes: readonly ProfileOption[];
  readonly disabled: boolean;
  readonly onChoose: (profile: PermissionProfile) => void;
}): JSX.Element {
  return (
    <div className="row">
      {modes.map((option) => (
        <button
          key={option.value}
          type="button"
          className="btn pri"
          disabled={disabled}
          onClick={() => {
            onChoose(option.value);
          }}
        >
          {PERMISSION_STRINGS.planApproveAs(option.label)}
        </button>
      ))}
    </div>
  );
}

export function PlanCard({
  permission,
  sessionId,
  runId,
}: PermissionEntryProps): JSX.Element {
  const { state } = useApp();
  const session = shownSessionOf(
    state.snapshot,
    state.activeSessionId,
    state.focusedRunId,
  ).session;
  const { action, guard, rejectOption, keepPlanning } = usePlanActions(
    permission,
    sessionId,
    runId,
  );

  return (
    <div className="card plan">
      <div className="tool-head">
        <b>{PERMISSION_STRINGS.planCardTitle}</b>
      </div>
      <Markdown text={permission.plan ?? ""} />
      <ApproveButtons
        modes={modesFor(session)}
        disabled={action.pending}
        onChoose={guard.request}
      />
      {rejectOption !== undefined && (
        <button
          type="button"
          className="btn"
          disabled={action.pending}
          onClick={keepPlanning}
        >
          {PERMISSION_STRINGS.planKeepPlanning}
        </button>
      )}
      {action.error !== null && <p className="error">{action.error}</p>}
      {guard.dialog}
    </div>
  );
}

export function showsPlanBar(
  session: SessionView,
  lastItemIsMessage: boolean,
): boolean {
  return (
    session.profile === PermissionProfile.plan &&
    session.activeProvider !== ProviderId.claude &&
    !session.turnInFlight &&
    lastItemIsMessage
  );
}

interface PromptFailure {
  readonly sessionId: string;
  readonly promptCount: number;
  readonly message: string;
}

interface PlanApproval {
  readonly apply: AsyncAction;
  readonly guard: BypassGuard;
  readonly promptFailure: PromptFailure | null;
  readonly retry: () => void;
}

function usePlanApproval(session: SessionView): PlanApproval {
  const { client, store } = useApp();
  const apply = useAsyncAction();
  const [promptFailure, setPromptFailure] = useState<PromptFailure | null>(
    null,
  );
  const failPrompt = (caught: unknown): void => {
    const promptCount =
      store.getState().snapshot?.sessions.find((item) => item.id === session.id)
        ?.prompts.length ?? 0;
    setPromptFailure({
      sessionId: session.id,
      promptCount,
      message: errorMessage(caught),
    });
  };
  const sendPrompt = async (): Promise<void> => {
    try {
      await client.request("session/prompt", {
        sessionId: session.id,
        text: PERMISSION_STRINGS.planImplementPrompt,
      });
      setPromptFailure(null);
    } catch (caught: unknown) {
      failPrompt(caught);
    }
  };
  const guard = useBypassGuard((profile) => {
    void apply.run(async () => {
      await client.request("session/setProfile", {
        sessionId: session.id,
        profile,
      });
      await sendPrompt();
    });
  });
  return {
    apply,
    guard,
    promptFailure,
    retry: () => {
      void apply.run(sendPrompt);
    },
  };
}

function promptFailureOf(
  failure: PromptFailure | null,
  session: SessionView,
): PromptFailure | null {
  return failure !== null &&
    failure.sessionId === session.id &&
    failure.promptCount === session.prompts.length &&
    session.profile !== PermissionProfile.plan &&
    !session.turnInFlight
    ? failure
    : null;
}

export function PlanApprovalSlot({
  session,
  lastItemIsMessage,
}: {
  readonly session: SessionView;
  readonly lastItemIsMessage: boolean;
}): JSX.Element | null {
  const { apply, guard, promptFailure, retry } = usePlanApproval(session);
  const inPlanBar = showsPlanBar(session, lastItemIsMessage);
  const failure = promptFailureOf(promptFailure, session);
  if (!inPlanBar && failure === null) {
    return null;
  }

  return (
    <div className="plan-bar">
      {inPlanBar && (
        <>
          <p className="plan-bar-hint">{PERMISSION_STRINGS.planActionsHint}</p>
          <ApproveButtons
            modes={modesFor(session)}
            disabled={apply.pending}
            onChoose={guard.request}
          />
          {apply.error !== null && <p className="error">{apply.error}</p>}
        </>
      )}
      {failure !== null && (
        <>
          <p className="error">{failure.message}</p>
          <button
            type="button"
            className="btn"
            disabled={apply.pending}
            onClick={retry}
          >
            {PERMISSION_STRINGS.planRetryPrompt}
          </button>
        </>
      )}
      {guard.dialog}
    </div>
  );
}
