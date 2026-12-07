import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { makeTempDir } from "../../tests/fakes/processHelpers";
import {
  PermissionProfile,
  ProviderId,
  SwitchReason,
  type Account,
} from "../domain/types";

import {
  createJsonStore,
  renameWithRetry,
  StorageCorruptError,
  writeAtomic,
  type SettingsFile,
} from "./storage";

const EXPECTED_RENAME_ATTEMPTS = 8;

const account: Account = {
  id: "acc-1",
  provider: ProviderId.claude,
  label: "Work",
  configDir: "/home/jane/.claude-work",
  order: 1,
};

describe("json store", () => {
  it("missing_files_yield_defaults", async () => {
    const store = createJsonStore(await makeTempDir());

    expect(await store.readAccounts()).toEqual([]);
    expect(await store.readSettings()).toEqual({
      version: 1,
      permissionProfile: "bypass",
      effectLevel: "auto",
      appearance: "system",
      claudeExecutable: null,
      codexExecutable: null,
      agyExecutable: null,
      opencodeExecutable: null,
      terminalShell: null,
      updateCheck: true,
      notifications: true,
      updateChannel: "stable",
      defaultTaskClass: "standard",
      definitionLibrary: null,
      defaultWorkspace: null,
      recentFolders: [],
      permissionAllowlist: [],
      folderAllowlists: {},
    });
  });

  it("accounts_and_settings_round_trip", async () => {
    const dir = join(await makeTempDir(), "nested");
    const store = createJsonStore(dir);
    const settings: SettingsFile = {
      version: 1,
      permissionProfile: PermissionProfile.plan,
      effectLevel: "low",
      appearance: "dark",
      claudeExecutable: "/usr/bin/claude",
      codexExecutable: "/usr/bin/codex",
      agyExecutable: "/usr/bin/agy",
      opencodeExecutable: "/usr/bin/opencode",
      terminalShell: "/bin/zsh",
      updateCheck: false,
      notifications: true,
      updateChannel: "beta",
      defaultTaskClass: "heavy",
      definitionLibrary: "/srv/library",
      defaultWorkspace: "/srv/work",
      recentFolders: ["/srv/a", "/srv/b"],
      permissionAllowlist: [],
      folderAllowlists: {},
    };

    await store.writeAccounts([account]);
    await store.writeSettings(settings);

    expect(await store.readAccounts()).toEqual([account]);
    expect(await store.readSettings()).toEqual(settings);
    expect((await readdir(dir)).sort()).toEqual([
      "accounts.json",
      "settings.json",
    ]);
  });

  it("schema_invalid_version_is_corrupt_and_left_untouched", async () => {
    const dir = await makeTempDir();
    const bytes = '{"version":2,"accounts":[]}';
    await writeFile(join(dir, "accounts.json"), bytes);
    const store = createJsonStore(dir);

    await expect(store.readAccounts()).rejects.toBeInstanceOf(
      StorageCorruptError,
    );

    expect(await readFile(join(dir, "accounts.json"), "utf8")).toBe(bytes);
  });

  it("unknown_permission_profile_in_settings_is_corrupt", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "settings.json"),
      '{"version":1,"permissionProfile":"yolo","effectLevel":"auto","claudeExecutable":null}',
    );

    await expect(createJsonStore(dir).readSettings()).rejects.toBeInstanceOf(
      StorageCorruptError,
    );
  });
});

const apiAccount: Account = {
  id: "acc-api",
  provider: ProviderId.opencode,
  label: "Groq main",
  configDir: "/home/jane/.codeweave/groq",
  order: 0,
  api: {
    provider: "groq",
    model: "llama-3.3-70b-versatile",
    baseUrl: null,
    rotation: true,
    auth: "api_key",
  },
};

describe("json store api accounts", () => {
  it("opencode_account_with_api_data_round_trips", async () => {
    const store = createJsonStore(await makeTempDir());

    await store.writeAccounts([apiAccount, { ...account, order: 1 }]);

    expect(await store.readAccounts()).toEqual([
      apiAccount,
      { ...account, order: 1 },
    ]);
  });

  it("accounts_without_api_data_are_written_without_an_api_key", async () => {
    const dir = await makeTempDir();

    await createJsonStore(dir).writeAccounts([account]);

    const written = JSON.parse(
      await readFile(join(dir, "accounts.json"), "utf8"),
    ) as { accounts: object[] };
    expect(written.accounts).toEqual([
      {
        id: "acc-1",
        provider: "claude",
        label: "Work",
        configDir: "/home/jane/.claude-work",
        order: 1,
      },
    ]);
  });
});

const consoleAccount: Account = {
  ...apiAccount,
  id: "acc-console",
  order: 1,
  api: {
    provider: "opencode-go",
    model: "kimi-k2.7-code",
    baseUrl: null,
    rotation: true,
    auth: "console_login",
  },
};

describe("json store console login accounts", () => {
  it("mixed_file_round_trips_and_writes_auth_only_for_console_login", async () => {
    const dir = await makeTempDir();
    const store = createJsonStore(dir);

    await store.writeAccounts([apiAccount, consoleAccount]);

    expect(await store.readAccounts()).toEqual([apiAccount, consoleAccount]);
    const text = await readFile(join(dir, "accounts.json"), "utf8");
    expect(text.match(/"auth"/g)).toHaveLength(1);
    expect(text).toContain('"auth": "console_login"');
  });

  it("file_written_by_an_older_version_reads_as_api_key", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acc-api",
            provider: "opencode",
            label: "Groq main",
            configDir: "/home/jane/.codeweave/groq",
            order: 0,
            api: {
              provider: "groq",
              model: "llama-3.3-70b-versatile",
              baseUrl: null,
              rotation: true,
            },
          },
        ],
      }),
    );

    expect(await createJsonStore(dir).readAccounts()).toEqual([apiAccount]);
  });

  it("unknown_auth_value_in_the_file_is_corrupt", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            ...apiAccount,
            api: { ...apiAccount.api, auth: "oauth" },
          },
        ],
      }),
    );

    await expect(createJsonStore(dir).readAccounts()).rejects.toBeInstanceOf(
      StorageCorruptError,
    );
  });
});

describe("json store api account rules", () => {
  it("opencode_account_without_api_data_is_rejected", async () => {
    const withoutApi: Account = {
      id: "acc-api",
      provider: ProviderId.opencode,
      label: "Groq main",
      configDir: "/home/jane/.codeweave/groq",
      order: 0,
    };
    const store = createJsonStore(await makeTempDir());

    await expect(store.writeAccounts([withoutApi])).rejects.toThrow();
  });

  it("claude_account_with_api_data_is_rejected", async () => {
    const store = createJsonStore(await makeTempDir());

    await expect(
      store.writeAccounts([{ ...account, api: apiAccount.api }]),
    ).rejects.toThrow();
  });

  it("stored_opencode_account_without_api_data_is_corrupt", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "x",
            provider: "opencode",
            label: "X",
            configDir: "/x",
            order: 0,
          },
        ],
      }),
    );

    await expect(createJsonStore(dir).readAccounts()).rejects.toBeInstanceOf(
      StorageCorruptError,
    );
  });
});

describe("json store writes", () => {
  it("failed_write_leaves_no_temp_file_and_keeps_target", async () => {
    const dir = await makeTempDir();
    const target = join(dir, "accounts.json");
    await mkdir(target);

    await expect(
      createJsonStore(dir).writeAccounts([account]),
    ).rejects.toThrow();

    expect(await readdir(dir)).toEqual(["accounts.json"]);
  });

  it("storage_refuses_to_overwrite_corrupt_file", async () => {
    const dir = await makeTempDir();
    const accountsBytes = '{"version":2,"accounts":[]}';
    const settingsBytes = '{"version":1,"permissionProfile":"yolo"';
    await writeFile(join(dir, "accounts.json"), accountsBytes);
    await writeFile(join(dir, "settings.json"), settingsBytes);
    const store = createJsonStore(dir);

    await expect(store.writeAccounts([account])).rejects.toBeInstanceOf(
      StorageCorruptError,
    );
    await expect(
      store.writeSettings({
        version: 1,
        permissionProfile: PermissionProfile.plan,
        effectLevel: "low",
        appearance: "system",
        claudeExecutable: null,
        codexExecutable: null,
        agyExecutable: null,
        opencodeExecutable: null,
        terminalShell: null,
        updateCheck: true,
        notifications: true,
        updateChannel: "stable",
        defaultTaskClass: "standard",
        definitionLibrary: null,
        defaultWorkspace: null,
        recentFolders: [],
      }),
    ).rejects.toBeInstanceOf(StorageCorruptError);

    expect(await readFile(join(dir, "accounts.json"), "utf8")).toBe(
      accountsBytes,
    );
    expect(await readFile(join(dir, "settings.json"), "utf8")).toBe(
      settingsBytes,
    );
    expect((await readdir(dir)).sort()).toEqual([
      "accounts.json",
      "settings.json",
    ]);
  });

  it("valid_existing_file_is_overwritten", async () => {
    const dir = await makeTempDir();
    const store = createJsonStore(dir);
    await store.writeAccounts([account]);

    await store.writeAccounts([{ ...account, label: "Home" }]);

    expect(await store.readAccounts()).toEqual([{ ...account, label: "Home" }]);
  });

  it("switch_log_appends_one_json_line_per_entry", async () => {
    const dir = await makeTempDir();
    const store = createJsonStore(dir);
    const entry = {
      at: 1_700_000_000_000,
      sessionId: "s1",
      from: "acc-1",
      to: null,
      reason: SwitchReason.rateLimit,
      resetsAt: 1_700_003_600,
      contextPackageChars: 1200,
    };

    await store.appendSwitchLog(entry);
    await store.appendSwitchLog({ ...entry, to: "acc-2", sessionId: "s2" });

    const lines = (await readFile(join(dir, "switch-log.jsonl"), "utf8"))
      .trim()
      .split("\n");
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      entry,
      { ...entry, to: "acc-2", sessionId: "s2" },
    ]);
  });
});

describe("readSwitchLog", () => {
  const entry = {
    at: 1,
    sessionId: "s",
    from: "a",
    to: "b",
    reason: SwitchReason.resetReached,
    resetsAt: null,
    contextPackageChars: 5,
  };

  it("missing_file_yields_an_empty_list", async () => {
    const store = createJsonStore(await makeTempDir());

    expect(await store.readSwitchLog(10)).toEqual([]);
  });

  it("returns_the_last_entries_in_file_order", async () => {
    const store = createJsonStore(await makeTempDir());
    for (const at of [1, 2, 3, 4]) {
      await store.appendSwitchLog({ ...entry, at });
    }

    const entries = await store.readSwitchLog(2);

    expect(entries.map(({ at }) => at)).toEqual([3, 4]);
  });

  it("a_zero_limit_yields_nothing", async () => {
    const store = createJsonStore(await makeTempDir());
    await store.appendSwitchLog(entry);

    expect(await store.readSwitchLog(0)).toEqual([]);
  });

  it("skips_invalid_lines_with_their_line_number", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "switch-log.jsonl"),
      [
        JSON.stringify(entry),
        "{broken",
        JSON.stringify({ ...entry, reason: "whim" }),
        JSON.stringify({ ...entry, at: 9 }),
        "",
      ].join("\n"),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const entries = await createJsonStore(dir).readSwitchLog(10);

    expect(entries.map(({ at }) => at)).toEqual([1, 9]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(
      1,
      "Skipping invalid switch log line 2",
      expect.anything(),
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      "Skipping invalid switch log line 3",
      expect.anything(),
    );
    warn.mockRestore();
  });
});

function errnoError(code: string): Error {
  return Object.assign(new Error(`${code}: rename failed`), { code });
}

describe("rename retry", () => {
  it("rename_retries_transient_windows_errors", async () => {
    const rename = vi
      .fn<(from: string, to: string) => Promise<void>>()
      .mockRejectedValueOnce(errnoError("EBUSY"))
      .mockRejectedValueOnce(errnoError("EACCES"))
      .mockResolvedValueOnce(undefined);

    await expect(renameWithRetry("a", "b", rename)).resolves.toBeUndefined();

    expect(rename).toHaveBeenCalledTimes(3);
  });

  it("windows_rename_eperm_gives_up_after_bounded_attempts", async () => {
    const rename = vi
      .fn<(from: string, to: string) => Promise<void>>()
      .mockRejectedValue(errnoError("EPERM"));
    const target = join(await makeTempDir(), "target.json");

    await expect(
      writeAtomic(target, "{}", {
        rename: (from, to) => renameWithRetry(from, to, rename),
      }),
    ).rejects.toMatchObject({ code: "EPERM" });

    expect(rename).toHaveBeenCalledTimes(EXPECTED_RENAME_ATTEMPTS);
    expect(await readdir(join(target, ".."))).toEqual([]);
  });

  it("rename_non_transient_error_not_retried", async () => {
    const rename = vi
      .fn<(from: string, to: string) => Promise<void>>()
      .mockRejectedValue(errnoError("ENOSPC"));

    await expect(renameWithRetry("a", "b", rename)).rejects.toMatchObject({
      code: "ENOSPC",
    });

    expect(rename).toHaveBeenCalledTimes(1);
  });
});
