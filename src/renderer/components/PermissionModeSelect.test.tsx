import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { PermissionProfile, ProviderId } from "../../domain/types";
import type { SessionView } from "../../shared/views";
import {
  createFakeIpcClient,
  makeAccount,
  makeFlowRun,
  makeSession,
  makeSnapshot,
  readyState,
  renderWithServices,
  staticStore,
  type FakeIpcClient,
} from "../../../tests/fakes/fakeIpcClient";

import { Composer } from "./Composer";
import { PermissionModeSelect } from "./PermissionModeSelect";

const MODE_LABEL = "Permission mode";
const AGY_HEADLESS_HINT =
  "Gemini (agy) runs headless and cannot stop to ask for approval.";
const MODE_LABELS = [
  "Bypass",
  "Unattended",
  "Accept edits",
  "Ask",
  "Plan",
] as const;

afterEach(cleanup);

function renderSelect(session: SessionView): FakeIpcClient {
  const client = createFakeIpcClient();
  renderWithServices(
    <PermissionModeSelect session={session} />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );
  return client;
}

function modeSelect(): HTMLSelectElement {
  return screen.getByRole<HTMLSelectElement>("combobox", { name: MODE_LABEL });
}

function setProfileRequests(client: FakeIpcClient): unknown[] {
  return client.requests
    .filter((request) => request.method === "session/setProfile")
    .map((request) => request.params);
}

it("mode_select_lists_all_five_modes", () => {
  renderSelect(makeSession());

  expect([...modeSelect().options].map((option) => option.textContent)).toEqual(
    [...MODE_LABELS],
  );
});

it("mode_select_hidden_before_a_session_exists", () => {
  const client = createFakeIpcClient();
  renderWithServices(
    <Composer />,
    client,
    staticStore(readyState(makeSnapshot({ accounts: [makeAccount()] }))),
  );

  expect(screen.queryByRole("combobox", { name: MODE_LABEL })).toBeNull();
});

it("mode_select_hidden_for_a_focused_flow_run", () => {
  const orchestrator = makeSession({ orchestrate: true });
  const run = makeFlowRun({ ownerSessionId: orchestrator.id });
  const runSession = makeSession({
    id: "run-sess-1",
    profile: PermissionProfile.plan,
  });
  const client = createFakeIpcClient();
  const state = {
    ...readyState(
      makeSnapshot({
        sessions: [orchestrator],
        accounts: [makeAccount()],
        flowRuns: [run],
        flowSessions: [{ runId: run.runId, view: runSession }],
      }),
    ),
    focusedRunId: run.runId,
  };
  renderWithServices(<Composer />, client, staticStore(state));

  expect(screen.queryByRole("combobox", { name: MODE_LABEL })).toBeNull();
});

it("mode_select_shown_in_composer_for_a_live_session", () => {
  const session = makeSession();
  const client = createFakeIpcClient();
  renderWithServices(
    <Composer />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );

  expect(screen.getByRole("combobox", { name: MODE_LABEL })).toBeTruthy();
});

it("mode_select_disables_agy_headless_modes", () => {
  renderSelect(makeSession({ activeProvider: ProviderId.gemini }));

  const ask = screen.getByRole<HTMLOptionElement>("option", { name: "Ask" });
  const acceptEdits = screen.getByRole<HTMLOptionElement>("option", {
    name: "Accept edits",
  });
  const unattended = screen.getByRole<HTMLOptionElement>("option", {
    name: "Unattended",
  });
  expect(ask.disabled).toBe(true);
  expect(acceptEdits.disabled).toBe(true);
  expect(unattended.disabled).toBe(false);
  expect(ask.title).toBe(AGY_HEADLESS_HINT);
  expect(acceptEdits.title).toBe(AGY_HEADLESS_HINT);
});

it("mode_select_sends_set_profile_for_a_non_bypass_mode", async () => {
  const session = makeSession();
  const client = renderSelect(session);
  client.respond("session/setProfile", { ...session, profile: "ask" });

  fireEvent.change(modeSelect(), { target: { value: "ask" } });

  await waitFor(() => {
    expect(setProfileRequests(client)).toEqual([
      { sessionId: "sess-1", profile: "ask" },
    ]);
  });
});

it("mode_select_bypass_requires_confirmation", async () => {
  const session = makeSession();
  const client = renderSelect(session);
  client.respond("session/setProfile", {
    ...session,
    profile: PermissionProfile.bypass,
  });

  fireEvent.change(modeSelect(), { target: { value: "bypass" } });

  const dialog = await screen.findByRole("dialog", {
    name: "Switch to Bypass mode?",
  });
  expect(setProfileRequests(client)).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Switch to Bypass" }));

  await waitFor(() => {
    expect(setProfileRequests(client)).toEqual([
      { sessionId: "sess-1", profile: "bypass" },
    ]);
  });
  expect(dialog.isConnected).toBe(false);
});

it("mode_select_cancel_bypass_sends_nothing", async () => {
  const session = makeSession();
  const client = renderSelect(session);

  fireEvent.change(modeSelect(), { target: { value: "bypass" } });
  await screen.findByRole("dialog", { name: "Switch to Bypass mode?" });

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  await waitFor(() => {
    expect(
      screen.queryByRole("dialog", { name: "Switch to Bypass mode?" }),
    ).toBeNull();
  });
  expect(setProfileRequests(client)).toEqual([]);
  expect(modeSelect().value).toBe(PermissionProfile.ask);
});

it("mode_select_shows_error_on_failure", async () => {
  const client = renderSelect(makeSession());
  client.fail("session/setProfile", new Error("unsupported"));

  fireEvent.change(modeSelect(), { target: { value: "unattended" } });

  expect(
    await screen.findByText("Could not change permission mode."),
  ).toBeTruthy();
});

it("mode_select_shows_bypass_chip", () => {
  renderSelect(makeSession({ profile: PermissionProfile.bypass }));

  const chip = screen.getByText("Bypass", { selector: ".mode-chip" });
  expect(chip.className).toContain("danger");
});
