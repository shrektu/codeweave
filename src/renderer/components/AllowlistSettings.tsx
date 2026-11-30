import { X } from "lucide-react";
import { useState, type JSX } from "react";

import {
  AllowRuleKind,
  sameRule,
  type AllowRule,
} from "../../domain/allowRules";
import type { ParamsMap } from "../../shared/protocol";
import type { SettingsView } from "../../shared/views";
import { folderLabel } from "../format";
import { useApp } from "../services";
import { useAsyncAction, type AsyncAction } from "../useAsyncAction";

import { Icon } from "./Icon";
import { PERMISSION_STRINGS } from "./permissionStrings";

type SettingsPatch = ParamsMap["settings/set"];
type Persist = (patch: SettingsPatch) => void;
type ApplyPatch = (patch: SettingsPatch) => Promise<void>;

interface RuleDraft {
  readonly kind: AllowRuleKind;
  readonly value: string;
}

const EMPTY_DRAFT: RuleDraft = { kind: AllowRuleKind.command, value: "" };

function draftKindOf(value: string): AllowRuleKind {
  return value === AllowRuleKind.tool
    ? AllowRuleKind.tool
    : AllowRuleKind.command;
}

function ruleFromDraft(draft: RuleDraft): AllowRule {
  const value = draft.value.trim();
  return draft.kind === AllowRuleKind.command
    ? { kind: AllowRuleKind.command, prefix: value }
    : { kind: AllowRuleKind.tool, name: value };
}

function ruleText(rule: AllowRule): string {
  return rule.kind === AllowRuleKind.command ? rule.prefix : rule.name;
}

function kindLabel(kind: AllowRuleKind): string {
  return kind === AllowRuleKind.command
    ? PERMISSION_STRINGS.allowlistCommandKind
    : PERMISSION_STRINGS.allowlistToolKind;
}

function useAllowlistSave(): {
  readonly save: AsyncAction;
  readonly applyPatch: ApplyPatch;
  readonly persist: Persist;
} {
  const { client } = useApp();
  const save = useAsyncAction();
  const applyPatch = async (patch: SettingsPatch): Promise<void> => {
    try {
      await client.request("settings/set", patch);
    } catch (caught: unknown) {
      throw new Error(PERMISSION_STRINGS.allowlistSaveFailed, {
        cause: caught,
      });
    }
  };
  const persist = (patch: SettingsPatch): void => {
    void save.run(() => applyPatch(patch));
  };
  return { save, applyPatch, persist };
}

function useInstanceActions(
  rules: readonly AllowRule[],
  persist: Persist,
): {
  readonly add: (rule: AllowRule) => void;
  readonly remove: (rule: AllowRule) => void;
} {
  const add = (rule: AllowRule): void => {
    if (rules.some((existing) => sameRule(existing, rule))) {
      return;
    }
    persist({ permissionAllowlist: [...rules, rule] });
  };
  const remove = (rule: AllowRule): void => {
    persist({
      permissionAllowlist: rules.filter(
        (existing) => !sameRule(existing, rule),
      ),
    });
  };
  return { add, remove };
}

function useFolderActions(
  folderAllowlists: Record<string, AllowRule[]>,
  persist: Persist,
  applyPatch: ApplyPatch,
  save: AsyncAction,
): {
  readonly addRule: (folder: string, rule: AllowRule) => void;
  readonly removeRule: (folder: string, rule: AllowRule) => void;
  readonly addFolder: () => void;
  readonly removeFolder: (folder: string) => void;
} {
  const persistRules = (folder: string, rules: readonly AllowRule[]): void => {
    persist({
      folderAllowlists: { ...folderAllowlists, [folder]: [...rules] },
    });
  };
  const addRule = (folder: string, rule: AllowRule): void => {
    const rules = folderAllowlists[folder] ?? [];
    if (rules.some((existing) => sameRule(existing, rule))) {
      return;
    }
    persistRules(folder, [...rules, rule]);
  };
  const removeRule = (folder: string, rule: AllowRule): void => {
    const rules = folderAllowlists[folder] ?? [];
    persistRules(
      folder,
      rules.filter((existing) => !sameRule(existing, rule)),
    );
  };
  const addFolder = (): void => {
    void save.run(async () => {
      const picked = await window.codeweave.pickFolder();
      if (picked === null || folderAllowlists[picked] !== undefined) {
        return;
      }
      await applyPatch({
        folderAllowlists: { ...folderAllowlists, [picked]: [] },
      });
    });
  };
  const removeFolder = (folder: string): void => {
    persist({
      folderAllowlists: Object.fromEntries(
        Object.entries(folderAllowlists).filter(([key]) => key !== folder),
      ),
    });
  };
  return { addRule, removeRule, addFolder, removeFolder };
}

function AddRuleRow({
  disabled,
  onAdd,
}: {
  readonly disabled: boolean;
  readonly onAdd: (rule: AllowRule) => void;
}): JSX.Element {
  const [draft, setDraft] = useState<RuleDraft>(EMPTY_DRAFT);
  const rule = ruleFromDraft(draft);
  return (
    <div className="allowlist-add">
      <select
        aria-label={PERMISSION_STRINGS.allowlistAddRule}
        value={draft.kind}
        disabled={disabled}
        onChange={(event) => {
          setDraft({
            kind: draftKindOf(event.target.value),
            value: draft.value,
          });
        }}
      >
        <option value={AllowRuleKind.command}>
          {PERMISSION_STRINGS.allowlistCommandKind}
        </option>
        <option value={AllowRuleKind.tool}>
          {PERMISSION_STRINGS.allowlistToolKind}
        </option>
      </select>
      <input
        type="text"
        aria-label={PERMISSION_STRINGS.alwaysAllowRuleLabel}
        placeholder={
          draft.kind === AllowRuleKind.command
            ? PERMISSION_STRINGS.allowlistRulePlaceholderCommand
            : PERMISSION_STRINGS.allowlistRulePlaceholderTool
        }
        value={draft.value}
        disabled={disabled}
        onChange={(event) => {
          setDraft({ kind: draft.kind, value: event.target.value });
        }}
      />
      <button
        type="button"
        className="btn"
        disabled={disabled || ruleText(rule) === ""}
        onClick={() => {
          if (ruleText(rule) === "") {
            return;
          }
          onAdd(rule);
          setDraft({ kind: draft.kind, value: "" });
        }}
      >
        {PERMISSION_STRINGS.allowlistAddRule}
      </button>
    </div>
  );
}

function RuleList({
  rules,
  disabled,
  onRemove,
}: {
  readonly rules: readonly AllowRule[];
  readonly disabled: boolean;
  readonly onRemove: (rule: AllowRule) => void;
}): JSX.Element {
  if (rules.length === 0) {
    return <p className="empty">{PERMISSION_STRINGS.allowlistEmpty}</p>;
  }
  return (
    <ul className="allowlist-rules">
      {rules.map((rule) => {
        const text = ruleText(rule);
        return (
          <li key={`${rule.kind}:${text}`}>
            <span className="allowlist-kind">{kindLabel(rule.kind)}</span>
            <code>{text}</code>
            <button
              type="button"
              className="icon-btn"
              disabled={disabled}
              aria-label={PERMISSION_STRINGS.allowlistRemoveRule(text)}
              title={PERMISSION_STRINGS.allowlistRemoveRule(text)}
              onClick={() => {
                onRemove(rule);
              }}
            >
              <Icon icon={X} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function InstanceRules({
  rules,
  pending,
  onAdd,
  onRemove,
}: {
  readonly rules: readonly AllowRule[];
  readonly pending: boolean;
  readonly onAdd: (rule: AllowRule) => void;
  readonly onRemove: (rule: AllowRule) => void;
}): JSX.Element {
  return (
    <>
      <RuleList rules={rules} disabled={pending} onRemove={onRemove} />
      <AddRuleRow disabled={pending} onAdd={onAdd} />
    </>
  );
}

function FolderBlock({
  folder,
  rules,
  pending,
  onAddRule,
  onRemoveRule,
  onRemoveFolder,
}: {
  readonly folder: string;
  readonly rules: readonly AllowRule[];
  readonly pending: boolean;
  readonly onAddRule: (folder: string, rule: AllowRule) => void;
  readonly onRemoveRule: (folder: string, rule: AllowRule) => void;
  readonly onRemoveFolder: (folder: string) => void;
}): JSX.Element {
  return (
    <div
      role="group"
      aria-label={folderLabel(folder)}
      className="allowlist-folder"
    >
      <div className="group-row">
        <span className="allowlist-folder-path" title={folder}>
          {folder}
        </span>
        <button
          type="button"
          className="icon-btn"
          disabled={pending}
          aria-label={PERMISSION_STRINGS.folderOverridesRemove(
            folderLabel(folder),
          )}
          title={folder}
          onClick={() => {
            onRemoveFolder(folder);
          }}
        >
          <Icon icon={X} />
        </button>
      </div>
      <RuleList
        rules={rules}
        disabled={pending}
        onRemove={(rule) => {
          onRemoveRule(folder, rule);
        }}
      />
      <AddRuleRow
        disabled={pending}
        onAdd={(rule) => {
          onAddRule(folder, rule);
        }}
      />
    </div>
  );
}

function FolderOverrides({
  folderAllowlists,
  pending,
  onAddFolder,
  onAddRule,
  onRemoveRule,
  onRemoveFolder,
}: {
  readonly folderAllowlists: Record<string, AllowRule[]>;
  readonly pending: boolean;
  readonly onAddFolder: () => void;
  readonly onAddRule: (folder: string, rule: AllowRule) => void;
  readonly onRemoveRule: (folder: string, rule: AllowRule) => void;
  readonly onRemoveFolder: (folder: string) => void;
}): JSX.Element {
  return (
    <>
      <h4 className="sec">{PERMISSION_STRINGS.folderOverridesTitle}</h4>
      <p className="empty">{PERMISSION_STRINGS.folderOverridesDescription}</p>
      {Object.keys(folderAllowlists).map((folder) => (
        <FolderBlock
          key={folder}
          folder={folder}
          rules={folderAllowlists[folder] ?? []}
          pending={pending}
          onAddRule={onAddRule}
          onRemoveRule={onRemoveRule}
          onRemoveFolder={onRemoveFolder}
        />
      ))}
      <div>
        <button
          type="button"
          className="btn"
          disabled={pending}
          onClick={onAddFolder}
        >
          {PERMISSION_STRINGS.folderOverridesAdd}
        </button>
      </div>
    </>
  );
}

export interface AllowlistSettingsProps {
  readonly settings: SettingsView;
}

export function AllowlistSettings({
  settings,
}: AllowlistSettingsProps): JSX.Element {
  const { save, applyPatch, persist } = useAllowlistSave();
  const rules = settings.permissionAllowlist ?? [];
  const folderAllowlists = settings.folderAllowlists ?? {};
  const instance = useInstanceActions(rules, persist);
  const folders = useFolderActions(folderAllowlists, persist, applyPatch, save);

  return (
    <div className="allowlist">
      <p className="empty">{PERMISSION_STRINGS.allowlistDescription}</p>
      <InstanceRules
        rules={rules}
        pending={save.pending}
        onAdd={instance.add}
        onRemove={instance.remove}
      />
      <FolderOverrides
        folderAllowlists={folderAllowlists}
        pending={save.pending}
        onAddFolder={folders.addFolder}
        onAddRule={folders.addRule}
        onRemoveRule={folders.removeRule}
        onRemoveFolder={folders.removeFolder}
      />
      {save.error !== null && <p className="error">{save.error}</p>}
    </div>
  );
}
