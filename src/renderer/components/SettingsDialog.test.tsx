import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { PermissionProfile } from "../../domain/types";
import { PROTOCOL_VERSION } from "../../shared/constants";
import type { ParamsMap } from "../../shared/protocol";
import type { SettingsView } from "../../shared/views";
import {
  createFakeIpcClient,
  makeSettings,
  makeSnapshot,
  renderWithServices,
  type FakeIpcClient,
} from "../../../tests/fakes/fakeIpcClient";
import { makeCodeweaveApi } from "../../../tests/fakes/fakeCodeweaveApi";

import { SettingsDialog } from "./SettingsDialog";

const PICKED_FOLDER = "/home/user/other";
const FOLDER_NAME = "other";
const RULE = { kind: "command", prefix: "npm test" } as const;

beforeEach(() => {
  window.codeweave = makeCodeweaveApi({
    pickFolder: () => Promise.resolve(PICKED_FOLDER),
  });
});

afterEach(cleanup);

type SettingsPatch = ParamsMap["settings/set"];

function merged(settings: SettingsView, patch: SettingsPatch): SettingsView {
  return {
    ...settings,
    ...(patch.permissionProfile === undefined
      ? {}
      : { permissionProfile: patch.permissionProfile }),
    ...(patch.permissionAllowlist === undefined
      ? {}
      : { permissionAllowlist: patch.permissionAllowlist }),
    ...(patch.folderAllowlists === undefined
      ? {}
      : { folderAllowlists: patch.folderAllowlists }),
  };
}

function renderSettings(initial: SettingsView): FakeIpcClient {
  const client = createFakeIpcClient();
  let current = initial;
  client.respond("sessions/snapshot", makeSnapshot({ settings: initial }));
  client.on("settings/set", (patch) => {
    current = merged(current, patch);
    client.emit({
      v: PROTOCOL_VERSION,
      event: "settings/changed",
      payload: current,
    });
    return current;
  });
  renderWithServices(<SettingsDialog onClose={() => undefined} />, client);
  return client;
}

async function allowlistGroup(): Promise<HTMLElement> {
  return screen.findByRole("group", { name: "Allowlist" });
}

function settingsPatches(client: FakeIpcClient): unknown[] {
  return client.requests
    .filter((request) => request.method === "settings/set")
    .map((request) => request.params);
}

it("allowlist_adds_a_command_rule", async () => {
  const client = renderSettings(makeSettings());
  const group = await allowlistGroup();

  expect(within(group).getByText("No rules added yet.")).toBeTruthy();
  fireEvent.change(within(group).getByRole("textbox", { name: "Rule" }), {
    target: { value: "npm test" },
  });
  fireEvent.click(within(group).getByRole("button", { name: "Add rule" }));

  await waitFor(() => {
    expect(settingsPatches(client)).toEqual([{ permissionAllowlist: [RULE] }]);
  });
  expect(await within(group).findByText("npm test")).toBeTruthy();
});

it("allowlist_removes_a_rule", async () => {
  const client = renderSettings(makeSettings({ permissionAllowlist: [RULE] }));
  const group = await allowlistGroup();

  fireEvent.click(
    within(group).getByRole("button", { name: "Remove npm test" }),
  );

  await waitFor(() => {
    expect(settingsPatches(client)).toEqual([{ permissionAllowlist: [] }]);
  });
});

it("allowlist_blank_rule_disabled", async () => {
  const client = renderSettings(makeSettings());
  const group = await allowlistGroup();

  expect(
    within(group).getByRole<HTMLButtonElement>("button", { name: "Add rule" })
      .disabled,
  ).toBe(true);
  expect(settingsPatches(client)).toEqual([]);
});

it("allowlist_skips_duplicate_rule", async () => {
  const client = renderSettings(makeSettings({ permissionAllowlist: [RULE] }));
  const group = await allowlistGroup();

  fireEvent.change(within(group).getByRole("textbox", { name: "Rule" }), {
    target: { value: "npm test" },
  });
  fireEvent.click(within(group).getByRole("button", { name: "Add rule" }));

  expect(settingsPatches(client)).toEqual([]);
});

it("allowlist_save_failure_shows_message", async () => {
  const client = renderSettings(makeSettings());
  const group = await allowlistGroup();
  client.fail("settings/set", new Error("disk full"));

  fireEvent.change(within(group).getByRole("textbox", { name: "Rule" }), {
    target: { value: "npm test" },
  });
  fireEvent.click(within(group).getByRole("button", { name: "Add rule" }));

  expect(await screen.findByText("Could not save allowlist.")).toBeTruthy();
});

it("folder_overrides_add_a_folder_with_its_own_rules", async () => {
  const client = renderSettings(makeSettings());
  const group = await allowlistGroup();

  fireEvent.click(within(group).getByRole("button", { name: "Add folder" }));

  const folderGroup = await screen.findByRole("group", { name: FOLDER_NAME });
  await waitFor(() => {
    expect(settingsPatches(client)).toEqual([
      { folderAllowlists: { [PICKED_FOLDER]: [] } },
    ]);
  });

  fireEvent.change(
    within(folderGroup).getByRole("combobox", { name: "Add rule" }),
    { target: { value: "tool" } },
  );
  fireEvent.change(within(folderGroup).getByRole("textbox", { name: "Rule" }), {
    target: { value: "fetch" },
  });
  fireEvent.click(
    within(folderGroup).getByRole("button", { name: "Add rule" }),
  );

  await waitFor(() => {
    expect(settingsPatches(client)).toEqual([
      { folderAllowlists: { [PICKED_FOLDER]: [] } },
      {
        folderAllowlists: {
          [PICKED_FOLDER]: [{ kind: "tool", name: "fetch" }],
        },
      },
    ]);
  });
});

it("folder_overrides_remove_a_folder", async () => {
  const client = renderSettings(
    makeSettings({ folderAllowlists: { [PICKED_FOLDER]: [] } }),
  );
  await allowlistGroup();

  fireEvent.click(
    screen.getByRole("button", { name: `Remove ${FOLDER_NAME}` }),
  );

  await waitFor(() => {
    expect(settingsPatches(client)).toEqual([{ folderAllowlists: {} }]);
  });
});

it("settings_bypass_cancel_keeps_profile", async () => {
  const client = renderSettings(makeSettings());
  await allowlistGroup();

  fireEvent.click(screen.getByRole("radio", { name: "Bypass" }));
  await screen.findByRole("dialog", { name: "Switch to Bypass mode?" });
  expect(settingsPatches(client)).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  await waitFor(() => {
    expect(
      screen.queryByRole("dialog", { name: "Switch to Bypass mode?" }),
    ).toBeNull();
  });
  expect(settingsPatches(client)).toEqual([]);
  expect(
    screen.getByRole<HTMLInputElement>("radio", { name: "Ask" }).checked,
  ).toBe(true);
});

it("settings_bypass_confirm_saves_the_profile", async () => {
  const client = renderSettings(makeSettings());
  await allowlistGroup();

  fireEvent.click(screen.getByRole("radio", { name: "Bypass" }));
  await screen.findByRole("dialog", { name: "Switch to Bypass mode?" });
  fireEvent.click(screen.getByRole("button", { name: "Switch to Bypass" }));

  await waitFor(() => {
    expect(settingsPatches(client)).toEqual([
      { permissionProfile: PermissionProfile.bypass },
    ]);
  });
});

interface DeferredSettings {
  readonly client: FakeIpcClient;
  readonly release: () => void;
}

function renderDeferredSettings(initial: SettingsView): DeferredSettings {
  const client = createFakeIpcClient();
  const gate = Promise.withResolvers<undefined>();
  let current = initial;
  client.respond("sessions/snapshot", makeSnapshot({ settings: initial }));
  client.on("settings/set", (patch) =>
    gate.promise.then(() => {
      current = merged(current, patch);
      client.emit({
        v: PROTOCOL_VERSION,
        event: "settings/changed",
        payload: current,
      });
      return current;
    }),
  );
  renderWithServices(<SettingsDialog onClose={() => undefined} />, client);
  return {
    client,
    release: () => {
      gate.resolve(undefined);
    },
  };
}

it("allowlist_disables_controls_while_saving", async () => {
  const lint = { kind: "command", prefix: "npm run lint" } as const;
  const { client, release } = renderDeferredSettings(
    makeSettings({ permissionAllowlist: [RULE, lint] }),
  );
  const group = await allowlistGroup();

  fireEvent.click(
    within(group).getByRole("button", { name: "Remove npm test" }),
  );
  await waitFor(() => {
    expect(settingsPatches(client)).toHaveLength(1);
  });

  expect(
    within(group).getByRole<HTMLButtonElement>("button", { name: "Add rule" })
      .disabled,
  ).toBe(true);
  expect(
    within(group).getByRole<HTMLButtonElement>("button", {
      name: "Remove npm run lint",
    }).disabled,
  ).toBe(true);
  expect(
    within(group).getByRole<HTMLButtonElement>("button", { name: "Add folder" })
      .disabled,
  ).toBe(true);

  release();

  await waitFor(() => {
    expect(
      within(group).getByRole<HTMLButtonElement>("button", {
        name: "Remove npm run lint",
      }).disabled,
    ).toBe(false);
  });
  expect(
    within(group).getByRole<HTMLButtonElement>("button", { name: "Add folder" })
      .disabled,
  ).toBe(false);
});

it("allowlist_second_remove_does_not_restore_first", async () => {
  const lint = { kind: "command", prefix: "npm run lint" } as const;
  const { client, release } = renderDeferredSettings(
    makeSettings({ permissionAllowlist: [RULE, lint] }),
  );
  const group = await allowlistGroup();

  fireEvent.click(
    within(group).getByRole("button", { name: "Remove npm test" }),
  );
  await waitFor(() => {
    expect(settingsPatches(client)).toHaveLength(1);
  });

  fireEvent.click(
    within(group).getByRole("button", { name: "Remove npm run lint" }),
  );
  expect(settingsPatches(client)).toHaveLength(1);

  release();

  await waitFor(() => {
    expect(within(group).queryByText("npm test")).toBeNull();
  });
  expect(within(group).getByText("npm run lint")).toBeTruthy();

  fireEvent.click(
    within(group).getByRole("button", { name: "Remove npm run lint" }),
  );

  await waitFor(() => {
    expect(settingsPatches(client)).toEqual([
      { permissionAllowlist: [lint] },
      { permissionAllowlist: [] },
    ]);
  });
  expect(within(group).getByText("No rules added yet.")).toBeTruthy();
});
