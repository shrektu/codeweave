import { useId, useState, type JSX } from "react";

import {
  AllowRuleKind,
  AllowScope,
  type AllowRule,
} from "../../domain/allowRules";
import type { PermissionView } from "../../shared/views";
import { folderLabel, shownSessionOf } from "../format";
import { useApp } from "../services";
import { useAsyncAction } from "../useAsyncAction";

import { PERMISSION_STRINGS } from "./permissionStrings";

const ALLOW_ONCE_KIND = "allow_once";

export interface PermissionCardProps {
  permission: PermissionView;
  sessionId?: string | null;
  runId?: string | null;
}

function ruleValue(rule: AllowRule): string {
  return rule.kind === AllowRuleKind.command ? rule.prefix : rule.name;
}

function ruleWithValue(rule: AllowRule, value: string): AllowRule {
  return rule.kind === AllowRuleKind.command
    ? { kind: AllowRuleKind.command, prefix: value }
    : { kind: AllowRuleKind.tool, name: value };
}

export function PermissionCard({
  permission,
  sessionId = null,
  runId = null,
}: PermissionCardProps): JSX.Element {
  const { client, state } = useApp();
  const answer = useAsyncAction();
  const save = useAsyncAction();
  const scopeGroup = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [scope, setScope] = useState<AllowScope>(AllowScope.instance);
  const shown = shownSessionOf(
    state.snapshot,
    state.activeSessionId,
    state.focusedRunId,
  );
  const targetSessionId =
    sessionId ?? state.activeSessionId ?? shown.session?.id ?? null;
  const target =
    runId !== null
      ? { runId }
      : targetSessionId !== null
        ? { sessionId: targetSessionId }
        : {};
  const folder = shown.session?.cwd ?? null;
  const primaryOptionId = permission.options.find(
    (option) => option.kind === ALLOW_ONCE_KIND,
  )?.optionId;
  const suggested = permission.suggestedRule;
  const canAlwaysAllow =
    primaryOptionId !== undefined && suggested !== undefined;

  const saveRule = (): void => {
    if (draft === null || draft.trim() === "" || suggested === undefined) {
      return;
    }
    const value = draft.trim();
    void save.run(async () => {
      try {
        await client.request("permission/allowAlways", {
          requestId: permission.requestId,
          rule: ruleWithValue(suggested, value),
          scope,
          ...target,
        });
        setDraft(null);
      } catch (caught: unknown) {
        throw new Error(PERMISSION_STRINGS.alwaysAllowFailed, {
          cause: caught,
        });
      }
    });
  };

  return (
    <div className="card tool ask">
      <div className="tool-head">
        <b>Needs approval</b>
        <span>{permission.title}</span>
      </div>
      {permission.command !== undefined && <pre>{permission.command}</pre>}
      <div className="row">
        {permission.options.map((option) => (
          <button
            key={option.optionId}
            type="button"
            className={option.optionId === primaryOptionId ? "btn pri" : "btn"}
            disabled={answer.pending}
            onClick={() => {
              void answer.run(() =>
                client.request("permission/answer", {
                  requestId: permission.requestId,
                  optionId: option.optionId,
                  ...target,
                }),
              );
            }}
          >
            {option.name}
          </button>
        ))}
        {canAlwaysAllow && draft === null && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              save.setError(null);
              setScope(AllowScope.instance);
              setDraft(ruleValue(suggested));
            }}
          >
            {PERMISSION_STRINGS.alwaysAllow}
          </button>
        )}
      </div>
      {draft !== null && suggested !== undefined && (
        <div className="always-allow">
          <label className="field">
            {PERMISSION_STRINGS.alwaysAllowRuleLabel}
            <input
              type="text"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
              }}
            />
          </label>
          <div className="always-allow-scope">
            <label className="field">
              <input
                type="radio"
                name={scopeGroup}
                checked={scope === AllowScope.instance}
                onChange={() => {
                  setScope(AllowScope.instance);
                }}
              />
              {PERMISSION_STRINGS.alwaysAllowScopeAll}
            </label>
            {folder !== null && (
              <label className="field" title={folder}>
                <input
                  type="radio"
                  name={scopeGroup}
                  checked={scope === AllowScope.folder}
                  onChange={() => {
                    setScope(AllowScope.folder);
                  }}
                />
                {PERMISSION_STRINGS.alwaysAllowScopeFolder(folderLabel(folder))}
              </label>
            )}
          </div>
          <div className="row">
            <button
              type="button"
              className="btn pri"
              disabled={draft.trim() === "" || save.pending}
              onClick={saveRule}
            >
              {PERMISSION_STRINGS.alwaysAllowConfirm}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setDraft(null);
              }}
            >
              {PERMISSION_STRINGS.alwaysAllowCancel}
            </button>
          </div>
          {save.error !== null && <p className="error">{save.error}</p>}
        </div>
      )}
      {answer.error !== null && <p className="error">{answer.error}</p>}
    </div>
  );
}
