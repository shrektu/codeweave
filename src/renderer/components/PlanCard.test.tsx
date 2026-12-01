import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { PermissionProfile, ProviderId } from "../../domain/types";
import { PROTOCOL_VERSION } from "../../shared/constants";
import type { PermissionView, SessionView } from "../../shared/views";
import {
  createFakeIpcClient,
  makeAccount,
  makeHistoryEntry,
  makeMessage,
  makePrompt,
  makeSession,
  makeSnapshot,
  makeStoredSession,
  readyState,
  renderWithServices,
  staticStore,
  type FakeIpcClient,
} from "../../../tests/fakes/fakeIpcClient";

import { PermissionEntry, PlanApprovalSlot, showsPlanBar } from "./PlanCard";
import { SessionStream } from "./SessionStream";

const PLAN_TEXT = "Step one of the plan";
const PAST_ID = "22222222-2222-4222-8222-222222222222";
const HINT = "Approve the plan to start, or keep planning.";
const IMPLEMENT_PROMPT = "Implement the plan you just proposed.";
const RETRY_PROMPT = "Retry the prompt";
const PROMPT_FAILED = "prompt failed";
const SET_PROFILE_FAILED = "set profile failed";

afterEach(cleanup);

function planPermission(
  overrides: Partial<PermissionView> = {},
): PermissionView {
  return {
    requestId: "req-plan",
    toolCallId: "tool-plan",
    title: "Exit plan mode",
    plan: `## Plan\n\n- ${PLAN_TEXT}`,
    seq: 0,
    proposedDiffs: [],
    options: [
      { optionId: "opt-reject", name: "Keep planning", kind: "reject_once" },
    ],
    ...overrides,
  };
}

function renderPlan(
  permission: PermissionView,
  session: SessionView = makeSession(),
): FakeIpcClient {
  const client = createFakeIpcClient();
  renderWithServices(
    <PermissionEntry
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

it("plan_card_renders_plan_markdown_and_mode_buttons", () => {
  renderPlan(planPermission());

  expect(screen.getByText("Proposed plan")).toBeTruthy();
  expect(screen.getByText(PLAN_TEXT)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Approve and switch to Bypass" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Approve and switch to Unattended" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Approve and switch to Accept edits" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Approve and switch to Plan" }),
  ).toBeNull();
  expect(screen.getByRole("button", { name: "Keep planning" })).toBeTruthy();
});

it("plan_card_approves_with_the_chosen_profile", async () => {
  const session = makeSession();
  const client = renderPlan(planPermission(), session);
  client.respond("session/approvePlan", { ok: true });

  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "session/approvePlan")).toEqual([
      { requestId: "req-plan", profile: "ask", sessionId: "sess-1" },
    ]);
  });
});

it("plan_card_bypass_confirms_first", async () => {
  const session = makeSession();
  const client = renderPlan(planPermission(), session);
  client.respond("session/approvePlan", { ok: true });

  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Bypass" }),
  );
  await screen.findByRole("dialog", { name: "Switch to Bypass mode?" });
  expect(requestsOf(client, "session/approvePlan")).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Switch to Bypass" }));

  await waitFor(() => {
    expect(requestsOf(client, "session/approvePlan")).toEqual([
      { requestId: "req-plan", profile: "bypass", sessionId: "sess-1" },
    ]);
  });
});

it("plan_card_keep_planning_answers_the_reject_option", async () => {
  const client = renderPlan(planPermission());
  client.respond("permission/answer", { ok: true });

  fireEvent.click(screen.getByRole("button", { name: "Keep planning" }));

  await waitFor(() => {
    expect(requestsOf(client, "permission/answer")).toEqual([
      { requestId: "req-plan", optionId: "opt-reject", sessionId: "sess-1" },
    ]);
  });
});

it("plan_card_hides_keep_planning_without_reject", () => {
  renderPlan(
    planPermission({
      options: [
        { optionId: "opt-other", name: "Continue", kind: "allow_once" },
      ],
    }),
  );

  expect(screen.queryByRole("button", { name: "Keep planning" })).toBeNull();
});

it("plan_card_lists_only_modes_available_for_the_provider", () => {
  renderPlan(
    planPermission(),
    makeSession({ activeProvider: ProviderId.gemini }),
  );

  expect(
    screen.queryByRole("button", { name: "Approve and switch to Ask" }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: "Approve and switch to Unattended" }),
  ).toBeTruthy();
});

it("plan_bar_visibility_rules", () => {
  const codexPlan = makeSession({
    activeProvider: ProviderId.codex,
    profile: PermissionProfile.plan,
  });
  expect(showsPlanBar(codexPlan, true)).toBe(true);
  expect(showsPlanBar(codexPlan, false)).toBe(false);
  expect(showsPlanBar({ ...codexPlan, turnInFlight: true }, true)).toBe(false);
  expect(
    showsPlanBar({ ...codexPlan, activeProvider: ProviderId.claude }, true),
  ).toBe(false);
  expect(
    showsPlanBar({ ...codexPlan, profile: PermissionProfile.ask }, true),
  ).toBe(false);
});

it("plan_bar_approves_and_starts_implementation", async () => {
  const session = makeSession({
    activeProvider: ProviderId.codex,
    profile: PermissionProfile.plan,
  });
  const client = createFakeIpcClient();
  client.respond("session/setProfile", {
    ...session,
    profile: PermissionProfile.ask,
  });
  client.respond("session/prompt", { accepted: true });
  renderWithServices(
    <PlanApprovalSlot session={session} lastItemIsMessage />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );

  expect(screen.getByText(HINT)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "session/prompt")).toEqual([
      { sessionId: "sess-1", text: IMPLEMENT_PROMPT },
    ]);
  });
  expect(requestsOf(client, "session/setProfile")).toEqual([
    { sessionId: "sess-1", profile: "ask" },
  ]);
});

it("plan_bar_shown_in_session_stream_after_an_assistant_message", async () => {
  const session = makeSession({
    activeProvider: ProviderId.codex,
    profile: PermissionProfile.plan,
    prompts: [makePrompt({ seq: 0 })],
    messages: [makeMessage({ text: "Here is the plan", seq: 1 })],
  });
  const client = createFakeIpcClient();
  renderWithServices(
    <SessionStream />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );

  expect(await screen.findByText(HINT)).toBeTruthy();
});

it("plan_bar_hidden_in_session_stream_for_claude", () => {
  const session = makeSession({
    profile: PermissionProfile.plan,
    messages: [makeMessage({ text: "Here is the plan", seq: 1 })],
  });
  const client = createFakeIpcClient();
  renderWithServices(
    <SessionStream />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );

  expect(screen.queryByText(HINT)).toBeNull();
});

it("plan_bar_hidden_in_session_stream_while_a_turn_runs", () => {
  const session = makeSession({
    activeProvider: ProviderId.codex,
    profile: PermissionProfile.plan,
    turnInFlight: true,
    messages: [makeMessage({ text: "Here is the plan", seq: 1 })],
  });
  const client = createFakeIpcClient();
  renderWithServices(
    <SessionStream />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );

  expect(screen.queryByText(HINT)).toBeNull();
});

it("plan_bar_hidden_in_a_stored_transcript", () => {
  const stored = makeStoredSession({
    id: PAST_ID,
    provider: ProviderId.codex,
    profile: PermissionProfile.plan,
    messages: [makeMessage({ text: "Here is the plan", seq: 1 })],
  });
  const state = {
    ...readyState(makeSnapshot({ accounts: [makeAccount()] })),
    activeSessionId: PAST_ID,
    history: [makeHistoryEntry({ id: PAST_ID, provider: ProviderId.codex })],
    historyTranscripts: { [PAST_ID]: stored },
  };
  const client = createFakeIpcClient();
  renderWithServices(<SessionStream />, client, staticStore(state));

  expect(screen.queryByText(HINT)).toBeNull();
});

it("plan_card_in_flow_run_sends_run_id", async () => {
  const session = makeSession({ id: "run-sess-1" });
  const client = createFakeIpcClient();
  client.respond("session/approvePlan", { ok: true });
  renderWithServices(
    <PermissionEntry
      permission={planPermission()}
      sessionId="run-sess-1"
      runId="run-1"
    />,
    client,
    staticStore(
      readyState(
        makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
      ),
    ),
  );

  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );

  await waitFor(() => {
    expect(requestsOf(client, "session/approvePlan")).toEqual([
      { requestId: "req-plan", profile: "ask", runId: "run-1" },
    ]);
  });
});

function emitSession(client: FakeIpcClient, session: SessionView): void {
  client.emit({
    v: PROTOCOL_VERSION,
    event: "session/changed",
    payload: session,
  });
}

function renderPlanStreamOnly(client: FakeIpcClient, plan: SessionView): void {
  client.respond(
    "sessions/snapshot",
    makeSnapshot({ sessions: [plan], accounts: [makeAccount()] }),
  );
  renderWithServices(<SessionStream />, client);
}

function renderPlanStream(
  client: FakeIpcClient,
  plan: SessionView,
  asked: SessionView,
): void {
  client.respond(
    "sessions/snapshot",
    makeSnapshot({ sessions: [plan], accounts: [makeAccount()] }),
  );
  client.on("session/setProfile", () => {
    client.emit({
      v: PROTOCOL_VERSION,
      event: "session/changed",
      payload: asked,
    });
    return asked;
  });
  renderWithServices(<SessionStream />, client);
}

function planSession(): SessionView {
  return makeSession({
    activeProvider: ProviderId.codex,
    profile: PermissionProfile.plan,
    messages: [makeMessage({ text: "Here is the plan", seq: 1 })],
  });
}

it("plan_bar_prompt_failure_stays_visible", async () => {
  const plan = planSession();
  const asked = { ...plan, profile: PermissionProfile.ask };
  const client = createFakeIpcClient();
  client.fail("session/prompt", new Error(PROMPT_FAILED));
  renderPlanStream(client, plan, asked);

  expect(await screen.findByText(HINT)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );

  expect(await screen.findByText(PROMPT_FAILED)).toBeTruthy();
  expect(screen.queryByText(HINT)).toBeNull();
  expect(screen.getByRole("button", { name: RETRY_PROMPT })).toBeTruthy();
});

it("plan_bar_retry_resends_only_prompt", async () => {
  const plan = planSession();
  const asked = { ...plan, profile: PermissionProfile.ask };
  const client = createFakeIpcClient();
  let prompts = 0;
  client.on("session/prompt", () => {
    prompts += 1;
    if (prompts === 1) {
      throw new Error(PROMPT_FAILED);
    }
    return { accepted: true };
  });
  renderPlanStream(client, plan, asked);

  expect(await screen.findByText(HINT)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );
  expect(await screen.findByText(PROMPT_FAILED)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: RETRY_PROMPT }));

  await waitFor(() => {
    expect(requestsOf(client, "session/prompt")).toHaveLength(2);
  });
  expect(requestsOf(client, "session/setProfile")).toEqual([
    { sessionId: "sess-1", profile: "ask" },
  ]);
  await waitFor(() => {
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

it("plan_bar_hidden_after_set_profile_error_when_leaving_plan", async () => {
  const plan = planSession();
  const client = createFakeIpcClient();
  client.fail("session/setProfile", new Error(SET_PROFILE_FAILED));
  renderPlanStreamOnly(client, plan);
  expect(await screen.findByText(HINT)).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );
  expect(await screen.findByText(SET_PROFILE_FAILED)).toBeTruthy();

  emitSession(client, { ...plan, profile: PermissionProfile.ask });

  await waitFor(() => {
    expect(screen.queryByText(SET_PROFILE_FAILED)).toBeNull();
  });
  expect(screen.queryByText(HINT)).toBeNull();
});

it("plan_bar_hidden_after_set_profile_error_during_turn", async () => {
  const plan = planSession();
  const client = createFakeIpcClient();
  client.fail("session/setProfile", new Error(SET_PROFILE_FAILED));
  renderPlanStreamOnly(client, plan);
  expect(await screen.findByText(HINT)).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );
  expect(await screen.findByText(SET_PROFILE_FAILED)).toBeTruthy();

  emitSession(client, { ...plan, turnInFlight: true });

  await waitFor(() => {
    expect(screen.queryByText(SET_PROFILE_FAILED)).toBeNull();
  });
  expect(screen.queryByText(HINT)).toBeNull();
});

it("plan_retry_hidden_after_new_prompt", async () => {
  const plan = planSession();
  const asked = { ...plan, profile: PermissionProfile.ask };
  const client = createFakeIpcClient();
  client.fail("session/prompt", new Error(PROMPT_FAILED));
  renderPlanStream(client, plan, asked);
  expect(await screen.findByText(HINT)).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );
  expect(await screen.findByText(PROMPT_FAILED)).toBeTruthy();
  expect(screen.getByRole("button", { name: RETRY_PROMPT })).toBeTruthy();

  emitSession(client, { ...asked, prompts: [makePrompt({ seq: 2 })] });

  await waitFor(() => {
    expect(screen.queryByText(PROMPT_FAILED)).toBeNull();
  });
  expect(screen.queryByRole("button", { name: RETRY_PROMPT })).toBeNull();
});

it("plan_retry_hidden_while_turn_in_flight", async () => {
  const plan = planSession();
  const asked = { ...plan, profile: PermissionProfile.ask };
  const client = createFakeIpcClient();
  client.fail("session/prompt", new Error(PROMPT_FAILED));
  renderPlanStream(client, plan, asked);
  expect(await screen.findByText(HINT)).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: "Approve and switch to Ask" }),
  );
  expect(await screen.findByText(PROMPT_FAILED)).toBeTruthy();
  expect(screen.getByRole("button", { name: RETRY_PROMPT })).toBeTruthy();

  emitSession(client, { ...asked, turnInFlight: true });

  await waitFor(() => {
    expect(screen.queryByText(PROMPT_FAILED)).toBeNull();
  });
  expect(screen.queryByRole("button", { name: RETRY_PROMPT })).toBeNull();
});
