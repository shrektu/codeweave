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

export function sameRule(left: AllowRule, right: AllowRule): boolean {
  if (left.kind === "command" && right.kind === "command") {
    return left.prefix === right.prefix;
  }
  if (left.kind === "tool" && right.kind === "tool") {
    return left.name === right.name;
  }
  return false;
}
