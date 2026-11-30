import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { PermissionProfile } from "../../domain/types";
import type { PermissionView } from "../../shared/views";
import {
  createFakeIpcClient,
  makeAccount,
  makePermission,
  makeSession,
  makeSnapshot,
  readyState,
  renderWithServices,
  staticStore,
  type FakeIpcClient,
} from "../../../tests/fakes/fakeIpcClient";

import { PermissionCard } from "./PermissionCard";

const CWD = "/home/user/project";
const FOLDER_NAME = "project";

afterEach(cleanup);

function alwaysAllowPermission(
  overrides: Partial<PermissionView> = {},
): PermissionView {
  return makePermission({
    options: [
      { optionId: "opt-once", name: "Allow this once", kind: "allow_once" },
      { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
    ],
    suggestedRule: { kind: "command", prefix: "pnpm test" },
    ...overrides,
  });
}

function renderCard(permission: PermissionView): FakeIpcClient {
  const session = makeSession({ cwd: CWD, profile: PermissionProfile.ask });
  const client = createFakeIpcClient();
  renderWithServices(
    <PermissionCard
      permission={permission}
      sessionId={session.id}
      runId={null}
    />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );
  return client;
}

function requestsOf(client: FakeIpcClient, method: string): unknown[] {
  return client.requests
    .filter((request) => request.method === method)
    .map((request) => request.params);
}

it("always_allow_hidden_without_allow_once", () => {
  renderCard(
    alwaysAllowPermission({
      options: [
        { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
      ],
    }),
  );

  expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
});

it("always_allow_hidden_without_suggested_rule", () => {
  renderCard(alwaysAllowPermission({ suggestedRule: undefined }));

  expect(screen.queryByRole("button", { name: "Always allow" })).toBeNull();
});

it("always_allow_saves_the_edited_rule_and_scope", async () => {
  const client = renderCard(alwaysAllowPermission());
  client.respond("permission/allowAlways", { ok: true });

  fireEvent.click(screen.getByRole("button", { name: "Always allow" }));

  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Rule" });
  expect(input.value).toBe("pnpm test");
  expect(screen.getByTitle(CWD)).toBeTruthy();
  fireEvent.change(input, { target: { value: "npm run lint" } });
  fireEvent.click(
    screen.getByRole("radio", { name: `Only in ${FOLDER_NAME}` }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save and approve" }));

  await waitFor(() => {
    expect(requestsOf(client, "permission/allowAlways")).toEqual([
      {
        requestId: "req-1",
        rule: { kind: "command", prefix: "npm run lint" },
        scope: "folder",
        sessionId: "sess-1",
      },
    ]);
  });
});

it("always_allow_saves_a_tool_rule_for_an_edit_request", async () => {
  const client = renderCard(
    alwaysAllowPermission({
      title: "Edit file",
      command: undefined,
      suggestedRule: { kind: "tool", name: "edit" },
    }),
  );
  client.respond("permission/allowAlways", { ok: true });

  fireEvent.click(screen.getByRole("button", { name: "Always allow" }));
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Rule" });
  expect(input.value).toBe("edit");
  fireEvent.change(input, { target: { value: "fetch" } });
  fireEvent.click(screen.getByRole("button", { name: "Save and approve" }));

  await waitFor(() => {
    expect(requestsOf(client, "permission/allowAlways")).toEqual([
      {
        requestId: "req-1",
        rule: { kind: "tool", name: "fetch" },
        scope: "instance",
        sessionId: "sess-1",
      },
    ]);
  });
});

it("always_allow_blank_rule_disables_save", () => {
  renderCard(alwaysAllowPermission());

  fireEvent.click(screen.getByRole("button", { name: "Always allow" }));
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Rule" });
  fireEvent.change(input, { target: { value: "   " } });

  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Save and approve" })
      .disabled,
  ).toBe(true);
});

it("always_allow_failure_keeps_the_editor_open", async () => {
  const client = renderCard(alwaysAllowPermission());
  client.fail("permission/allowAlways", new Error("store failed"));

  fireEvent.click(screen.getByRole("button", { name: "Always allow" }));
  fireEvent.click(screen.getByRole("button", { name: "Save and approve" }));

  expect(await screen.findByText("Could not save rule.")).toBeTruthy();
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: "Rule" }),
  ).toBeTruthy();
});

it("always_allow_cancel_closes_the_editor", () => {
  renderCard(alwaysAllowPermission());

  fireEvent.click(screen.getByRole("button", { name: "Always allow" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  expect(screen.queryByRole("textbox", { name: "Rule" })).toBeNull();
});

it("existing_option_buttons_still_answer_the_request", async () => {
  const client = renderCard(alwaysAllowPermission());
  client.respond("permission/answer", { ok: true });

  fireEvent.click(screen.getByRole("button", { name: "Allow this once" }));

  await waitFor(() => {
    expect(requestsOf(client, "permission/answer")).toEqual([
      { requestId: "req-1", optionId: "opt-once", sessionId: "sess-1" },
    ]);
  });
});
