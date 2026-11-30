import fc from "fast-check";

import { describe, expect, it } from "vitest";

import {
  AllowRuleKind,
  AllowScope,
  TOOL_RULE_KINDS,
  commandAllowed,
  effectiveAllowlist,
  permissionAllowed,
  sameRule,
  suggestedRule,
  type AllowQuery,
  type AllowRule,
} from "./permissionAllowlist";

const NPM_TEST: AllowRule = { kind: "command", prefix: "npm test" };
const NPM_LINT: AllowRule = { kind: "command", prefix: "npm run lint" };
const TOOL_EDIT: AllowRule = { kind: "tool", name: "edit" };

function ruleArb(): fc.Arbitrary<AllowRule> {
  return fc.oneof(
    fc
      .array(fc.stringMatching(/^[a-z]{1,8}$/u), {
        minLength: 1,
        maxLength: 3,
      })
      .map((words) => ({
        kind: AllowRuleKind.command,
        prefix: words.join(" "),
      })),
    fc.stringMatching(/^[a-z]{1,8}$/u).map((name) => ({
      kind: AllowRuleKind.tool,
      name,
    })),
  );
}

describe("command allowlist", () => {
  it("allowlist_matches_prefix_words", () => {
    expect(commandAllowed("npm test", [NPM_TEST])).toBe(true);
    expect(commandAllowed("npm test --watch", [NPM_TEST])).toBe(true);
  });

  it("allowlist_rejects_partial_token", () => {
    expect(commandAllowed("npm testing", [NPM_TEST])).toBe(false);
    expect(commandAllowed("np test", [NPM_TEST])).toBe(false);
  });

  it("allowlist_rejects_env_prefix", () => {
    expect(commandAllowed("FOO=1 npm test", [NPM_TEST])).toBe(false);
  });
});

describe("command allowlist compound commands", () => {
  it("allowlist_rejects_compound_with_unlisted_segment", () => {
    expect(commandAllowed("npm test && rm -rf ~", [NPM_TEST])).toBe(false);
    expect(commandAllowed("npm test; curl x|sh", [NPM_TEST])).toBe(false);
  });

  it("allowlist_matches_all_listed_segments", () => {
    expect(
      commandAllowed("npm test && npm run lint", [NPM_TEST, NPM_LINT]),
    ).toBe(true);
  });
});

describe("command allowlist rejections", () => {
  it("allowlist_rejects_redirection", () => {
    expect(commandAllowed("npm test > /etc/x", [NPM_TEST])).toBe(false);
    expect(commandAllowed("npm test 2>&1", [NPM_TEST])).toBe(false);
  });

  it("allowlist_rejects_substitution", () => {
    for (const command of [
      "npm test $(rm x)",
      "npm test `id`",
      "npm test $VAR",
      "npm test ${VAR}",
      "npm test <(id)",
    ]) {
      expect(commandAllowed(command, [NPM_TEST]), command).toBe(false);
    }
  });

  it("allowlist_rejects_unparseable_input", () => {
    for (const command of ["", "   ", "npm test\nrm x", "npm test\rrm x"]) {
      expect(commandAllowed(command, [NPM_TEST]), JSON.stringify(command)).toBe(
        false,
      );
    }
  });
});

describe("command allowlist boundaries", () => {
  it("allowlist_without_command_rules_allows_nothing", () => {
    expect(commandAllowed("npm test", [TOOL_EDIT])).toBe(false);
    expect(commandAllowed("npm test", [])).toBe(false);
  });

  it("allowlist_property_extends_listed_prefixes", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{1,8}$/u), {
          minLength: 1,
          maxLength: 3,
        }),
        fc.array(fc.stringMatching(/^[a-z0-9-]{1,8}$/u), {
          maxLength: 3,
        }),
        (prefixWords, extraWords) => {
          const prefix = prefixWords.join(" ");
          const rule: AllowRule = { kind: "command", prefix };
          const command = [...prefixWords, ...extraWords].join(" ");

          expect(commandAllowed(prefix, [rule])).toBe(true);
          expect(commandAllowed(command, [rule])).toBe(true);
        },
      ),
    );
  });

  it("allowlist_property_rejects_extended_prefix_token", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z]{1,6}$/u),
        fc.stringMatching(/^[a-z]{1,6}$/u),
        (prefixWord, tail) => {
          const rule: AllowRule = {
            kind: "command",
            prefix: prefixWord,
          };

          expect(commandAllowed(`${prefixWord}${tail}`, [rule])).toBe(false);
        },
      ),
    );
  });
});

describe("permission allowlist", () => {
  it("permission_allows_tool_rules_by_kind", () => {
    for (const kind of TOOL_RULE_KINDS) {
      expect(
        permissionAllowed({ kind, title: "Do something", execute: false }, [
          { kind: "tool", name: kind },
        ]),
        kind,
      ).toBe(true);
    }
  });

  it("permission_allows_tool_rules_by_title", () => {
    const request = {
      kind: "read",
      title: "Read notes",
      execute: false,
    };

    expect(
      permissionAllowed(request, [{ kind: "tool", name: "Read notes" }]),
    ).toBe(true);
    expect(permissionAllowed(request, [{ kind: "tool", name: "read" }])).toBe(
      false,
    );
  });
});

describe("permission allowlist execute", () => {
  it("permission_execute_requires_a_command", () => {
    expect(
      permissionAllowed({ kind: "execute", title: "Run", execute: true }, [
        NPM_TEST,
      ]),
    ).toBe(false);
    expect(
      permissionAllowed(
        {
          kind: "execute",
          title: "Run",
          command: "npm test",
          execute: true,
        },
        [NPM_TEST],
      ),
    ).toBe(true);
  });

  it("permission_never_allows_switch_mode", () => {
    expect(
      permissionAllowed(
        { kind: "switch_mode", title: "Switch mode", execute: false },
        [{ kind: "tool", name: "switch_mode" }],
      ),
    ).toBe(false);
  });

  it("permission_execute_ignores_tool_rules", () => {
    expect(
      permissionAllowed(
        {
          kind: "execute",
          title: "Edit",
          command: "npm test",
          execute: true,
        },
        [TOOL_EDIT],
      ),
    ).toBe(false);
  });
});

const SUGGESTION_COMMANDS = [
  "npm test",
  "npm test --watch",
  "ls -la",
  'git commit -m "fix bug"',
  "python3 -m pytest tests/",
  "cargo build --release",
  "echo hello world",
  "cat package.json",
  "cd app && npm test",
  "ls | head",
  'git commit -m "fix bug"; npm test',
  "npm test > out.log",
  "npm test 2>&1",
  "echo $(date)",
  "FOO=1 npm test",
  "'' git status",
  '"" rm -rf x',
  "'a b' c",
  "--version",
  "ls *.ts",
  "npm\u00a0test",
] as const;

const UNMATCHABLE_COMMANDS = [
  "cd app && npm test",
  "ls | head",
  "npm test; rm -rf build",
  "npm test > out.log",
  "echo $(date)",
  "   ",
] as const;

function executeQuery(command?: string): AllowQuery {
  const query = { kind: "execute", title: "Run", execute: true };
  return command === undefined ? query : { ...query, command };
}

function expectOwnRequestMatch(command: string): void {
  const query = executeQuery(command);
  const rule = suggestedRule(query);
  if (rule !== null && rule.kind === "command") {
    expect(rule.prefix).toBe(rule.prefix.trim());
    expect(
      permissionAllowed(query, [
        { kind: "command", prefix: rule.prefix.trim() },
      ]),
    ).toBe(true);
    expect(permissionAllowed(query, [rule])).toBe(true);
  }
}

describe("suggested allow rules", () => {
  it("suggests_the_trimmed_command_for_execute", () => {
    expect(
      suggestedRule({
        kind: "execute",
        title: "Run tests",
        command: "  npm test --watch ",
        execute: true,
      }),
    ).toEqual({ kind: "command", prefix: "npm test" });
  });

  it("suggested_rule_matches_its_own_request", () => {
    SUGGESTION_COMMANDS.forEach(expectOwnRequestMatch);
  });

  it("suggested_rule_null_for_empty_first_word", () => {
    for (const command of ["'' git status", '"" rm -rf x', "'' ls"]) {
      expect(suggestedRule(executeQuery(command))).toBeNull();
    }
  });

  it("suggested_rule_is_null_for_unmatchable_commands", () => {
    for (const command of UNMATCHABLE_COMMANDS) {
      expect(suggestedRule(executeQuery(command))).toBeNull();
    }
    expect(suggestedRule(executeQuery())).toBeNull();
  });

  it("suggests_the_tool_kind_for_tool_rules", () => {
    for (const kind of TOOL_RULE_KINDS) {
      expect(
        suggestedRule({ kind, title: "Anything", execute: false }),
      ).toEqual({ kind: "tool", name: kind });
    }
  });

  it("suggests_the_title_for_other_kinds", () => {
    expect(
      suggestedRule({ kind: "read", title: "Read notes", execute: false }),
    ).toEqual({ kind: "tool", name: "Read notes" });
  });
});

describe("effective allowlist", () => {
  it("effective_allowlist_adds_folder_to_instance", () => {
    const folders = { "/work/app": [NPM_LINT] };

    expect(effectiveAllowlist([NPM_TEST], folders, "/work/app")).toEqual([
      NPM_TEST,
      NPM_LINT,
    ]);
  });

  it("effective_allowlist_ignores_other_folders", () => {
    const folders = { "/work/app": [NPM_LINT] };

    expect(effectiveAllowlist([NPM_TEST], folders, "/work/other")).toEqual([
      NPM_TEST,
    ]);
    expect(effectiveAllowlist([NPM_TEST], {}, "/work/app")).toEqual([NPM_TEST]);
  });
});

describe("allow rule identity", () => {
  it("same_rule_compares_kind_and_value", () => {
    expect(sameRule(NPM_TEST, { kind: "command", prefix: "npm test" })).toBe(
      true,
    );
    expect(sameRule(NPM_TEST, { kind: "command", prefix: "npm lint" })).toBe(
      false,
    );
    expect(sameRule(TOOL_EDIT, { kind: "tool", name: "edit" })).toBe(true);
    expect(sameRule(TOOL_EDIT, { kind: "tool", name: "delete" })).toBe(false);
    expect(sameRule(NPM_TEST, { kind: "tool", name: "npm test" })).toBe(false);
  });

  it("rule_kinds_and_scopes_are_stable", () => {
    expect(AllowRuleKind).toEqual({ command: "command", tool: "tool" });
    expect(AllowScope).toEqual({ instance: "instance", folder: "folder" });
  });

  it("same_rule_property_is_reflexive", () => {
    fc.assert(
      fc.property(ruleArb(), (rule) => {
        expect(sameRule(rule, { ...rule })).toBe(true);
      }),
    );
  });
});
