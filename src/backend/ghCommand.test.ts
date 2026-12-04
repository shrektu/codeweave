import { describe, expect, it } from "vitest";

import { IpcErrorCode } from "../shared/protocol";

import { buildGhCommand } from "./ghCommand";

const ARGS = ["pr", "create", "--base", "main", "--head", "feat/x", "--fill"];
const COMSPEC = "C:\\Windows\\System32\\cmd.exe";
const SHIM = "C:\\Users\\jane\\scoop\\shims\\gh.cmd";

describe("buildGhCommand with a cmd shim", () => {
  it("gh_cmd_shim_runs_through_cmd", () => {
    expect(
      buildGhCommand({
        executable: SHIM,
        args: ARGS,
        platform: "win32",
        comSpec: COMSPEC,
      }),
    ).toEqual({
      command: COMSPEC,
      args: [
        "/d",
        "/s",
        "/c",
        `""${SHIM}" "pr" "create" "--base" "main" "--head" "feat/x" "--fill""`,
      ],
      windowsVerbatimArguments: true,
    });
  });

  it("gh_bat_shim_without_comspec_falls_back_to_cmd_exe", () => {
    expect(
      buildGhCommand({
        executable: "C:\\tools\\gh.BAT",
        args: ["auth", "status"],
        platform: "win32",
      }),
    ).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", `""C:\\tools\\gh.BAT" "auth" "status""`],
      windowsVerbatimArguments: true,
    });
  });
});

describe("buildGhCommand without a cmd shim", () => {
  it("gh_exe_spawns_directly", () => {
    expect(
      buildGhCommand({
        executable: "C:\\Program Files\\GitHub CLI\\gh.exe",
        args: ARGS,
        platform: "win32",
        comSpec: COMSPEC,
      }),
    ).toEqual({
      command: "C:\\Program Files\\GitHub CLI\\gh.exe",
      args: ARGS,
    });
    expect(
      buildGhCommand({
        executable: "/usr/bin/gh",
        args: ARGS,
        platform: "linux",
      }),
    ).toEqual({ command: "/usr/bin/gh", args: ARGS });
  });

  it("gh_cmd_shim_on_posix_spawns_directly", () => {
    expect(
      buildGhCommand({
        executable: "/opt/gh.cmd",
        args: ARGS,
        platform: "linux",
      }),
    ).toEqual({ command: "/opt/gh.cmd", args: ARGS });
  });

  it("gh_exe_accepts_arguments_cmd_would_reject", () => {
    expect(
      buildGhCommand({
        executable: "C:\\gh\\gh.exe",
        args: ["--head", 'feat"%!x'],
        platform: "win32",
      }).args,
    ).toEqual(["--head", 'feat"%!x']);
  });
});

describe("buildGhCommand quoting for cmd", () => {
  it("gh_cmd_shim_quotes_branch_metacharacters", () => {
    const command = buildGhCommand({
      executable: SHIM,
      args: ["pr", "create", "--head", "feat&calc|(x)^<y>"],
      platform: "win32",
      comSpec: COMSPEC,
    });

    expect(command.args.at(-1)).toBe(
      `""${SHIM}" "pr" "create" "--head" "feat&calc|(x)^<y>""`,
    );
  });

  it.each([
    ["double quote", 'feat"x'],
    ["percent", "feat%PATH%"],
    ["bang", "feat!x"],
    ["carriage return", "feat\rx"],
    ["line feed", "feat\nx"],
  ])("gh_cmd_shim_rejects_unquotable_argument_%s", (_label, branch) => {
    expect(() =>
      buildGhCommand({
        executable: SHIM,
        args: ["pr", "create", "--head", branch],
        platform: "win32",
        comSpec: COMSPEC,
      }),
    ).toThrow(expect.objectContaining({ code: IpcErrorCode.VALIDATION }));
  });
});
