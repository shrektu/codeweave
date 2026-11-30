import type { FileDiff, PermissionOption } from "./events";

export const SWITCH_MODE_KIND = "switch_mode";
const ALWAYS_OPTION_KIND = "allow_always";
const REJECT_OPTION_KINDS: readonly string[] = ["reject_once", "reject_always"];

export interface PermissionBase {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: string;
  readonly command?: string;
  readonly plan?: string;
  readonly seq: number;
  readonly proposedDiffs: readonly FileDiff[];
  readonly options: readonly PermissionOption[];
}

export type PermissionRecord =
  | (PermissionBase & { readonly state: "pending" })
  | (PermissionBase & {
      readonly state: "answering";
      readonly optionId: string;
    })
  | (PermissionBase & { readonly state: "resolved"; readonly optionId: string })
  | (PermissionBase & { readonly state: "expired" });

export type TransitionFailure =
  | "expired"
  | "resolved"
  | "already_answering"
  | "not_answering"
  | "unknown_option";

export type TransitionResult =
  | { readonly ok: true; readonly record: PermissionRecord }
  | { readonly ok: false; readonly reason: TransitionFailure };

export function createPermissionRecord(base: PermissionBase): PermissionRecord {
  return { ...base, state: "pending" };
}

export function beginAnswer(
  record: PermissionRecord,
  optionId: string,
): TransitionResult {
  switch (record.state) {
    case "expired":
      return { ok: false, reason: "expired" };
    case "resolved":
      return { ok: false, reason: "resolved" };
    case "answering":
      return { ok: false, reason: "already_answering" };
    case "pending":
      if (!record.options.some((option) => option.optionId === optionId)) {
        return { ok: false, reason: "unknown_option" };
      }
      return { ok: true, record: { ...record, state: "answering", optionId } };
  }
}

export function resolve(record: PermissionRecord): TransitionResult {
  switch (record.state) {
    case "expired":
      return { ok: false, reason: "expired" };
    case "resolved":
      return { ok: false, reason: "resolved" };
    case "pending":
      return { ok: false, reason: "not_answering" };
    case "answering":
      return { ok: true, record: { ...record, state: "resolved" } };
  }
}

export function settle(
  record: PermissionRecord,
  optionId: string,
): PermissionRecord {
  if (record.state === "resolved" || record.state === "expired") {
    return record;
  }
  if (record.options.some((option) => option.optionId === optionId)) {
    return { ...record, state: "resolved", optionId };
  }
  return expireAll([record])[0] ?? record;
}

export function visibleOptions(
  record: PermissionRecord,
): readonly PermissionOption[] {
  if (record.kind === SWITCH_MODE_KIND) {
    return record.plan === undefined
      ? record.options
      : record.options.filter((option) =>
          REJECT_OPTION_KINDS.includes(option.kind),
        );
  }
  return record.options.filter((option) => option.kind !== ALWAYS_OPTION_KIND);
}

export function isVisibleOption(
  record: PermissionRecord,
  optionId: string,
): boolean {
  return visibleOptions(record).some((option) => option.optionId === optionId);
}

export function expireAll(
  records: readonly PermissionRecord[],
): readonly PermissionRecord[] {
  return records.map((record) =>
    record.state === "resolved"
      ? record
      : {
          requestId: record.requestId,
          toolCallId: record.toolCallId,
          title: record.title,
          kind: record.kind,
          ...(record.command === undefined ? {} : { command: record.command }),
          ...(record.plan === undefined ? {} : { plan: record.plan }),
          seq: record.seq,
          proposedDiffs: record.proposedDiffs,
          options: record.options,
          state: "expired",
        },
  );
}
