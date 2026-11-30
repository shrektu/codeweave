import { AllowRuleKind, TOOL_RULE_KINDS, type AllowRule } from "./allowRules";
import { commandSegments } from "./permissionPolicy";
import { DASH_PREFIX } from "./permissionRules";
import { SWITCH_MODE_KIND } from "./permissionRecords";

export * from "./allowRules";

const WORD_SEPARATOR = /\s+/;
const WHITESPACE = /\s/;
const FIRST_WORD = 0;
const SECOND_WORD = 1;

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

function prefixWord(word: string | undefined): string | null {
  return word === undefined || word === "" || WHITESPACE.test(word)
    ? null
    : word;
}

function commandPrefix(words: readonly string[]): string | null {
  const first = prefixWord(words[FIRST_WORD]);
  if (first === null) {
    return null;
  }
  const second = prefixWord(words[SECOND_WORD]);
  return second !== null && !second.startsWith(DASH_PREFIX)
    ? `${first} ${second}`
    : first;
}

function suggestedCommandRule(
  rawCommand: string | undefined,
): AllowRule | null {
  const command = rawCommand?.trim() ?? "";
  if (command === "") {
    return null;
  }
  const segments = commandSegments(command);
  if (segments?.length !== 1) {
    return null;
  }
  const words = segments[FIRST_WORD];
  if (words === undefined) {
    return null;
  }
  const prefix = commandPrefix(words);
  if (prefix?.trim() !== prefix) {
    return null;
  }
  return { kind: AllowRuleKind.command, prefix };
}

export function suggestedRule(request: AllowQuery): AllowRule | null {
  if (request.execute) {
    return suggestedCommandRule(request.command);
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
