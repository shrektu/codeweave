import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import type { SessionWorktreeView } from "../../shared/views";
import {
  createFakeIpcClient,
  makeAccount,
  makeHistoryEntry,
  makePermission,
  makeRepoInfo,
  makeSession,
  makeSnapshot,
  makeWorktree,
  makeWorktreeStatus,
  readyState,
  renderWithServices,
  staticStore,
  type FakeIpcClient,
} from "../../../tests/fakes/fakeIpcClient";
import { Sidebar } from "./Sidebar";

afterEach(cleanup);

function itemLabelled(label: string): HTMLElement {
  const nav = screen.getByRole("navigation", { name: "Sessions" });
  const item = within(nav).getByText(label).closest("li");
  if (!(item instanceof HTMLElement)) {
    throw new Error(`no session item for ${label}`);
  }
  return item;
}

function requestsOf(client: FakeIpcClient, method: string): unknown[] {
  return client.requests
    .filter((request) => request.method === method)
    .map((request) => request.params);
}

it("renders_sessions_newest_first_with_badges_and_statuses", () => {
  const client = createFakeIpcClient();
  const s1 = makeSession({
    id: "s-1",
    cwd: "/work/oldest",
    phase: { phase: "failed", reason: "boom", runningAccountId: null },
  });
  const s2 = makeSession({
    id: "s-2",
    cwd: "/work/middle",
    orchestrate: true,
    permissions: [makePermission()],
  });
  const s3 = makeSession({
    id: "s-3",
    explicitFolder: false,
    turnInFlight: false,
  });
  const store = staticStore(
    readyState(
      makeSnapshot({
        sessions: [s1, s2, s3],
        accounts: [makeAccount()],
      }),
    ),
  );

  renderWithServices(
    <Sidebar onManageAccounts={() => undefined} />,
    client,
    store,
  );

  const nav = screen.getByRole("navigation", { name: "Sessions" });
  const labels = within(nav)
    .getAllByRole("button")
    .filter((button) => button.classList.contains("session-pick"))
    .map((button) => button.textContent);
  expect(labels[0]).toContain("No folder");
  expect(labels[0]).toContain("Idle");
  expect(labels[1]).toContain("middle");
  expect(labels[1]).toContain("Orchestrator");
  expect(labels[1]).toContain("Needs permission");
  expect(labels[2]).toContain("oldest");
  expect(labels[2]).toContain("Failed");
});

it("new_session_and_close_buttons_invoke_store_and_ipc", () => {
  const client = createFakeIpcClient();
  client.respond("session/close", { closed: true });
  const ended = makeSession({
    id: "s-ended",
    cwd: "/work/ended",
    phase: { phase: "stopped" },
  });
  const store = staticStore(readyState(makeSnapshot({ sessions: [ended] })));

  renderWithServices(
    <Sidebar onManageAccounts={() => undefined} />,
    client,
    store,
  );

  fireEvent.click(screen.getByRole("button", { name: "New session" }));
  fireEvent.click(screen.getByRole("button", { name: "Close session" }));

  expect(client.requests).toContainEqual({
    method: "session/close",
    params: { sessionId: "s-ended" },
  });
});

it("live_session_wins_over_history_entry", () => {
  const client = createFakeIpcClient();
  const session = makeSession({ id: "h-1", cwd: "/work/live" });
  const entry = makeHistoryEntry({
    id: "h-1",
    title: "Saved title",
    cwd: "/work/live",
  });
  const store = staticStore({
    ...readyState(
      makeSnapshot({ sessions: [session], accounts: [makeAccount()] }),
    ),
    history: [entry],
  });

  renderWithServices(
    <Sidebar onManageAccounts={() => undefined} />,
    client,
    store,
  );

  const nav = screen.getByRole("navigation", { name: "Sessions" });
  expect(within(nav).getAllByRole("listitem")).toHaveLength(1);
  expect(within(nav).getByText("Saved title")).toBeTruthy();
  expect(within(nav).queryByText("live")).toBeNull();
});

it("merged_list_orders_snapshot_and_history_by_recency", () => {
  const client = createFakeIpcClient();
  const older = makeSession({
    id: "s-old",
    cwd: "/work/old",
    createdAt: 100,
  });
  const newer = makeSession({
    id: "s-new",
    cwd: "/work/new",
    createdAt: 300,
  });
  const entry = makeHistoryEntry({
    id: "h-mid",
    title: "Middle task",
    updatedAt: 200,
  });
  const store = staticStore({
    ...readyState(
      makeSnapshot({
        sessions: [older, newer],
        accounts: [makeAccount()],
      }),
    ),
    history: [entry],
  });

  renderWithServices(
    <Sidebar onManageAccounts={() => undefined} />,
    client,
    store,
  );

  const nav = screen.getByRole("navigation", { name: "Sessions" });
  const labels = within(nav)
    .getAllByRole("button")
    .filter((button) => button.classList.contains("session-pick"))
    .map((button) => button.textContent);
  expect(labels[0]).toContain("new");
  expect(labels[1]).toContain("Middle task");
  expect(labels[2]).toContain("old");
});

function secondCloseClient(): {
  readonly client: FakeIpcClient;
  readonly store: ReturnType<typeof staticStore>;
  readonly resolveB: () => void;
} {
  const client = createFakeIpcClient();
  const worktreeA = makeWorktree({
    path: "/work/a-wt",
    branch: "branch-a",
    projectRoot: "/work/a",
  });
  const worktreeB = makeWorktree({
    path: "/work/b-wt",
    branch: "branch-b",
    projectRoot: "/work/b",
  });
  const infoB = Promise.withResolvers<SessionWorktreeView | null>();
  client.respond("session/close", { closed: true });
  client.on("worktree/info", (params) =>
    params.cwd === "/work/a" ? Promise.resolve(worktreeA) : infoB.promise,
  );
  client.on("worktree/status", (params) =>
    Promise.resolve(
      makeWorktreeStatus({
        worktree: params.path === worktreeA.path ? worktreeA : worktreeB,
        dirtyFiles: params.path === worktreeA.path ? ["a.txt"] : ["b.txt"],
      }),
    ),
  );
  client.respond("git/repoInfo", makeRepoInfo());
  client.respond("worktree/remove", { removed: true });
  const store = staticStore(
    readyState(
      makeSnapshot({
        sessions: [
          makeSession({
            id: "s-a",
            cwd: "/work/a",
            phase: { phase: "stopped" },
          }),
          makeSession({
            id: "s-b",
            cwd: "/work/b",
            phase: { phase: "stopped" },
          }),
        ],
      }),
    ),
  );
  return {
    client,
    store,
    resolveB: () => {
      infoB.resolve(worktreeB);
    },
  };
}

async function openAConfirm(): Promise<void> {
  fireEvent.click(
    within(itemLabelled("a")).getByRole("button", { name: "Close session" }),
  );
  expect(
    await screen.findByText(
      "This session ran in a worktree on branch-a at /work/a-wt.",
    ),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove worktree" }));
  expect(await screen.findByText("Discard uncommitted work?")).toBeTruthy();
  expect(screen.getByText("a.txt")).toBeTruthy();
}

it("second_close_swaps_worktree_under_open_dialog", async () => {
  const { client, store, resolveB } = secondCloseClient();
  renderWithServices(
    <Sidebar onManageAccounts={() => undefined} />,
    client,
    store,
  );

  await openAConfirm();

  fireEvent.click(
    within(itemLabelled("b")).getByRole("button", { name: "Close session" }),
  );
  await act(async () => {
    resolveB();
    await Promise.resolve();
  });

  fireEvent.click(screen.getByRole("button", { name: "Remove and discard" }));

  await waitFor(() => {
    expect(requestsOf(client, "worktree/remove")).toEqual([
      { path: "/work/a-wt", discard: true },
    ]);
  });
  expect(
    screen.queryByText(
      "This session ran in a worktree on branch-b at /work/b-wt.",
    ),
  ).toBeNull();
  expect(await screen.findByText("Worktree removed.")).toBeTruthy();

  fireEvent.click(
    within(screen.getByRole("dialog", { name: "Worktree cleanup" })).getByRole(
      "button",
      { name: "Close" },
    ),
  );

  expect(
    await screen.findByText(
      "This session ran in a worktree on branch-b at /work/b-wt.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("Discard uncommitted work?")).toBeNull();
  expect(screen.getByRole("button", { name: "Remove worktree" })).toBeTruthy();
  expect(requestsOf(client, "worktree/status")).toContainEqual({
    path: "/work/b-wt",
  });
});
