import { commandSegments } from "./permissionPolicy";
import { SWITCH_MODE_KIND } from "./permissionRecords";

export const AllowRuleKind = {
  command: "command",
  tool: "tool",
} as const;
export type AllowRuleKind = (typeof AllowRuleKind)[keyof typeof AllowRuleKind];

export type AllowRule =
  | { readonly kind: "command"; readonly prefix: string }
  | { readonly kind: "tool"; readonly name: string };

export const AllowScope = {
  instance: "instance",
  folder: "folder",
} as const;
export type AllowScope = (typeof AllowScope)[keyof typeof AllowScope];

export const TOOL_RULE_KINDS: readonly string[] = [
  "edit",
  "delete",
  "move",
  "fetch",
];

const WORD_SEPARATOR = /\s+/;

export interface AllowRequest {
  readonly kind: string;
  readonly title: string;
  readonly command?: string;
}

export interface AllowQuery extends AllowRequest {
  readonly execute: boolean;
}

function matchesPrefix(words: readonly string[], prefix: string): boolean {
  const prefixWords = prefix
    .split(WORD_SEPARATOR)
    .filter((word) => word !== "");
  return (
    prefixWords.length > 0 &&
    prefixWords.every((word, index) => words[index] === word)
  );
}

export function commandAllowed(
  command: string,
  rules: readonly AllowRule[],
): boolean {
  const segments = commandSegments(command);
  if (segments === null) {
    return false;
  }
  const prefixes = rules.flatMap((rule) =>
    rule.kind === "command" ? [rule.prefix] : [],
  );
  return segments.every((segment) =>
    prefixes.some((prefix) => matchesPrefix(segment, prefix)),
  );
}

export function sameRule(left: AllowRule, right: AllowRule): boolean {
  if (left.kind === "command" && right.kind === "command") {
    return left.prefix === right.prefix;
  }
  if (left.kind === "tool" && right.kind === "tool") {
    return left.name === right.name;
  }
  return false;
}

function toolRuleNamed(rules: readonly AllowRule[], name: string): boolean {
  return rules.some((rule) => rule.kind === "tool" && rule.name === name);
}

export function permissionAllowed(
  request: AllowQuery,
  rules: readonly AllowRule[],
): boolean {
  if (request.execute) {
    return (
      request.command !== undefined && commandAllowed(request.command, rules)
    );
  }
  if (request.kind === SWITCH_MODE_KIND) {
    return false;
  }
  if (TOOL_RULE_KINDS.includes(request.kind)) {
    return toolRuleNamed(rules, request.kind);
  }
  return toolRuleNamed(rules, request.title);
}

export function suggestedRule(request: AllowQuery): AllowRule {
  if (request.execute) {
    const command = request.command?.trim() ?? "";
    if (command !== "") {
      return { kind: AllowRuleKind.command, prefix: command };
    }
  }
  const name = TOOL_RULE_KINDS.includes(request.kind)
    ? request.kind
    : request.title;
  return { kind: AllowRuleKind.tool, name };
}

export function effectiveAllowlist(
  instance: readonly AllowRule[],
  folders: Readonly<Record<string, readonly AllowRule[]>>,
  folder: string,
): readonly AllowRule[] {
  return [...instance, ...(folders[folder] ?? [])];
}
