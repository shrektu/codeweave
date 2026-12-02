import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";

import { MergeStatus } from "../../src/domain/types";
import { App } from "../../src/renderer/App";
import { SessionStream } from "../../src/renderer/components/SessionStream";
import { Sidebar } from "../../src/renderer/components/Sidebar";
import { WorktreeEndDialog } from "../../src/renderer/components/WorktreeEndDialog";
import type {
  RepoInfoView,
  SessionView,
  SessionWorktreeView,
} from "../../src/shared/views";
import { makeCodeweaveApi } from "../fakes/fakeCodeweaveApi";
import {
  createFakeIpcClient,
  makeFlowsList,
  makeHistoryEntry,
  makeRepoInfo,
  makeSession,
  makeSettings,
  makeSnapshot,
  makeWorktree,
  makeWorktreeStatus,
  renderWithServices,
  type FakeIpcClient,
} from "../fakes/fakeIpcClient";

const PICKED_CWD = "/home/user/picked";
const WORKTREE_PATH = "/home/user/project/.worktrees/project-cw-1a2b3c4d";
const WORKTREE_BRANCH = "codeweave/session-1a2b3c4d";
const PLAIN_CWD = "/home/user/plain";
const CHECKBOX = "Run in a new worktree";
const BASE_LABEL = "Base branch";
const DIALOG_TITLE = "Worktree cleanup";
const START_SESSION = "Start session";
const KEEP = "Keep worktree";
const REMOVE = "Remove worktree";
const REMOVE_CONFIRM = "Remove and discard";
const FINISH_MERGE = "Finish merge";
const ABORT_MERGE = "Abort merge";
const OPEN_PR = "Open pull request";
const PULL_REQUEST = "Create pull request";
const COMPARE = "Push and compare";
const INTRO = `This session ran in a worktree on ${WORKTREE_BRANCH} at ${WORKTREE_PATH}.`;
const CLEAN_STATUS = "No uncommitted changes, and all commits are in main.";
const DIRTY_STATUS = "2 uncommitted files";
const UNMERGED_STATUS = "1 commit not in main";
const IN_USE_STATUS =
  "Another open session uses this worktree, so it can't be removed.";
const NOT_REPO_NOTE =
  "This folder isn't a git repository, so the session starts there without a worktree.";
const MERGED_NOTICE = "Merged into main.";
const REMOVE_AFTER_MERGE = "Remove the worktree now that it's merged?";
const REMOVED_NOTICE = "Worktree removed.";
const PR_CREATED = "Pull request created:";
const PUSHED_NOTICE = `Pushed ${WORKTREE_BRANCH} to origin.`;
const PR_URL = "https://github.com/acme/project/pull/7";
const COMPARE_URL =
  "https://github.com/acme/project/compare/main...codeweave%2Fsession-1a2b3c4d";
const MERGE_LABEL = "Merge into main";

let openLink: Mock<(url: string) => Promise<void>>;

beforeEach(() => {
  openLink = vi.fn<(url: string) => Promise<void>>(() => Promise.resolve());
  window.codeweave = makeCodeweaveApi({
    pickFolder: () => Promise.resolve(PICKED_CWD),
    openLink,
  });
});

afterEach(cleanup);

function startClient(
  settings: Parameters<typeof makeSettings>[0] = {},
): FakeIpcClient {
  const client = createFakeIpcClient();
  client.respond("ping", { pong: true, backendPid: 1 });
  client.respond(
    "sessions/snapshot",
    makeSnapshot({ settings: makeSettings(settings) }),
  );
  client.respond("flows/list", makeFlowsList({ flows: [] }));
  client.respond("session/start", makeSession({ cwd: PICKED_CWD }));
  client.respond("session/prompt", { accepted: true });
  return client;
}

function dialogClient(
  status: Parameters<typeof makeWorktreeStatus>[0] = {},
  repo: Partial<RepoInfoView> = {},
): FakeIpcClient {
  const client = createFakeIpcClient();
  client.respond("worktree/status", makeWorktreeStatus(status));
  client.respond("git/repoInfo", makeRepoInfo(repo));
  return client;
}

function requestsOf(client: FakeIpcClient, method: string): unknown[] {
  return client.requests
    .filter((request) => request.method === method)
    .map((request) => request.params);
}

function sessionItem(label: string): HTMLElement {
  const nav = screen.getByRole("navigation", { name: "Sessions" });
  const item = within(nav).getByText(label).closest("li");
  if (!(item instanceof HTMLElement)) {
    throw new Error(`no session item for ${label}`);
  }
  return item;
}

async function choosePickedFolder(): Promise<void> {
  fireEvent.click(
    await screen.findByRole("button", { name: "Choose folder…" }),
  );
}

async function openDialog(
  status: Parameters<typeof makeWorktreeStatus>[0] = {},
  repo: Partial<RepoInfoView> = {},
): Promise<{ client: FakeIpcClient; onClose: Mock<() => void> }> {
  const client = dialogClient(status, repo);
  const onClose = vi.fn<() => void>();
  renderWithServices(
    <WorktreeEndDialog worktree={makeWorktree()} onClose={onClose} />,
    client,
  );
  await screen.findByText(INTRO);
  return { client, onClose };
}

function sessionOf(overrides: Partial<SessionView> = {}): SessionView {
  return makeSession({
    cwd: WORKTREE_PATH,
    phase: { phase: "stopped" },
    ...overrides,
  });
}

it("worktree_checkbox_hidden_with_orchestrate", async () => {
  const client = startClient();
  renderWithServices(<App />, client);

  const checkbox = await screen.findByRole("checkbox", { name: CHECKBOX });
  expect(checkbox).toBeTruthy();

  fireEvent.click(screen.getByRole("checkbox", { name: "Orchestrate" }));

  expect(screen.queryByRole("checkbox", { name: CHECKBOX })).toBeNull();
});

it("unchecked_folder_pick_starts_without_repo_info", async () => {
  const client = startClient();
  renderWithServices(<App />, client);

  await choosePickedFolder();

  await waitFor(() => {
    expect(requestsOf(client, "session/start")).toEqual([{ cwd: PICKED_CWD }]);
  });
  expect(requestsOf(client, "git/repoInfo")).toEqual([]);
});

it("checked_repo_folder_sends_selected_base", async () => {
  const client = startClient();
  client.respond(
    "git/repoInfo",
    makeRepoInfo({ currentBranch: "topic", branches: ["main", "topic"] }),
  );
  renderWithServices(<App />, client);

  fireEvent.click(await screen.findByRole("checkbox", { name: CHECKBOX }));
  await choosePickedFolder();

  const base = await screen.findByRole<HTMLSelectElement>("combobox", {
    name: BASE_LABEL,
  });
  expect(base.value).toBe("topic");
  expect(
    screen.queryByText(
      `Uncommitted changes won't be in the worktree, which starts from the last commit on topic.`,
    ),
  ).toBeNull();

  fireEvent.change(base, { target: { value: "main" } });
  fireEvent.click(screen.getByRole("button", { name: START_SESSION }));

  await waitFor(() => {
    expect(requestsOf(client, "session/start")).toEqual([
      { cwd: PICKED_CWD, worktree: { baseBranch: "main" } },
    ]);
  });
});

it("dirty_note_only_for_dirty_checkout", async () => {
  const dirty = startClient();
  dirty.respond("git/repoInfo", makeRepoInfo({ dirty: true }));
  const first = renderWithServices(<App />, dirty);
  fireEvent.click(await screen.findByRole("checkbox", { name: CHECKBOX }));
  await choosePickedFolder();
  expect(
    await screen.findByText(
      "Uncommitted changes won't be in the worktree, which starts from the last commit on main.",
    ),
  ).toBeTruthy();
  first.unmount();

  const clean = startClient();
  clean.respond("git/repoInfo", makeRepoInfo({ dirty: false }));
  renderWithServices(<App />, clean);
  fireEvent.click(await screen.findByRole("checkbox", { name: CHECKBOX }));
  await choosePickedFolder();
  await screen.findByRole("combobox", { name: BASE_LABEL });
  expect(
    screen.queryByText(
      "Uncommitted changes won't be in the worktree, which starts from the last commit on main.",
    ),
  ).toBeNull();
});

it("checked_non_repo_folder_starts_without_worktree", async () => {
  const client = startClient();
  client.respond("git/repoInfo", null);
  renderWithServices(<App />, client);

  fireEvent.click(await screen.findByRole("checkbox", { name: CHECKBOX }));
  await choosePickedFolder();

  expect(await screen.findByText(NOT_REPO_NOTE)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: START_SESSION }));

  await waitFor(() => {
    expect(requestsOf(client, "session/start")).toEqual([{ cwd: PICKED_CWD }]);
  });
});

it("header_shows_worktree_branch", async () => {
  const client = createFakeIpcClient();
  client.respond(
    "sessions/snapshot",
    makeSnapshot({ sessions: [sessionOf()] }),
  );
  client.respond("worktree/info", makeWorktree());
  renderWithServices(<SessionStream />, client);

  const label = await screen.findByLabelText("Worktree branch");
  expect(label.textContent).toContain(WORKTREE_BRANCH);
  expect(label.getAttribute("title")).toBe(`Worktree path: ${WORKTREE_PATH}`);
});

it("header_without_worktree_shows_none", async () => {
  const client = createFakeIpcClient();
  client.respond(
    "sessions/snapshot",
    makeSnapshot({ sessions: [sessionOf({ cwd: PLAIN_CWD })] }),
  );
  client.respond("worktree/info", null);
  renderWithServices(<SessionStream />, client);

  await screen.findByText(PLAIN_CWD);
  await waitFor(() => {
    expect(requestsOf(client, "worktree/info")).toHaveLength(1);
  });
  expect(screen.queryByLabelText("Worktree branch")).toBeNull();
});

it("close_worktree_session_opens_dialog", async () => {
  const client = createFakeIpcClient();
  client.respond(
    "sessions/snapshot",
    makeSnapshot({ sessions: [sessionOf()] }),
  );
  client.respond("session/close", { closed: true });
  client.respond("worktree/info", makeWorktree());
  client.respond("worktree/status", makeWorktreeStatus());
  client.respond("git/repoInfo", makeRepoInfo());
  renderWithServices(<Sidebar onManageAccounts={() => undefined} />, client);

  fireEvent.click(await screen.findByRole("button", { name: "Close session" }));

  expect(
    await screen.findByRole("dialog", { name: DIALOG_TITLE }),
  ).toBeTruthy();
  expect(requestsOf(client, "session/close")).toEqual([
    { sessionId: "sess-1" },
  ]);
});

it("archive_worktree_history_opens_dialog", async () => {
  const client = createFakeIpcClient();
  const entry = makeHistoryEntry({
    id: "22222222-2222-4222-8222-222222222222",
    title: "Finished",
    cwd: WORKTREE_PATH,
  });
  client.respond("sessions/snapshot", makeSnapshot());
  client.respond("history/list", { entries: [entry] });
  client.respond("history/archive", entry);
  client.respond("worktree/info", makeWorktree());
  client.respond("worktree/status", makeWorktreeStatus());
  client.respond("git/repoInfo", makeRepoInfo());
  renderWithServices(<Sidebar onManageAccounts={() => undefined} />, client);

  const nav = await screen.findByRole("navigation", { name: "Sessions" });
  await within(nav).findByText("Finished");
  fireEvent.click(within(nav).getByRole("button", { name: "Close session" }));

  expect(
    await screen.findByRole("dialog", { name: DIALOG_TITLE }),
  ).toBeTruthy();
  expect(requestsOf(client, "history/archive")).toEqual([
    { sessionId: entry.id, archived: true },
  ]);
});

it("close_plain_session_no_dialog", async () => {
  const client = createFakeIpcClient();
  client.respond(
    "sessions/snapshot",
    makeSnapshot({ sessions: [sessionOf({ cwd: PLAIN_CWD })] }),
  );
  client.respond("session/close", { closed: true });
  client.respond("worktree/info", null);
  renderWithServices(<Sidebar onManageAccounts={() => undefined} />, client);

  fireEvent.click(await screen.findByRole("button", { name: "Close session" }));

  await waitFor(() => {
    expect(requestsOf(client, "worktree/info")).toEqual([{ cwd: PLAIN_CWD }]);
  });
  expect(screen.queryByRole("dialog", { name: DIALOG_TITLE })).toBeNull();
});

it("keep_sends_no_request", async () => {
  const { client, onClose } = await openDialog();
  expect(screen.getByText(CLEAN_STATUS)).toBeTruthy();
  const before = client.requests.length;

  fireEvent.click(screen.getByRole("button", { name: KEEP }));

  expect(onClose).toHaveBeenCalledTimes(1);
  expect(client.requests.length).toBe(before);
});

it("remove_clean_without_discard", async () => {
  const { client } = await openDialog();
  client.respond("worktree/remove", { removed: true });

  fireEvent.click(screen.getByRole("button", { name: REMOVE }));

  await screen.findByText(REMOVED_NOTICE);
  expect(requestsOf(client, "worktree/remove")).toEqual([
    { path: WORKTREE_PATH, discard: false },
  ]);
});

it("remove_dirty_confirms_then_discards", async () => {
  const { client } = await openDialog({
    dirtyFiles: ["a.txt", "untracked.txt"],
    unmergedCommits: ["abc1234 Feature work"],
  });
  client.respond("worktree/remove", { removed: true });

  expect(screen.getByText(DIRTY_STATUS)).toBeTruthy();
  expect(screen.getByText(UNMERGED_STATUS)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: REMOVE }));

  expect(await screen.findByText("Discard uncommitted work?")).toBeTruthy();
  expect(screen.getByText("a.txt")).toBeTruthy();
  expect(screen.getByText("abc1234 Feature work")).toBeTruthy();
  expect(requestsOf(client, "worktree/remove")).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: REMOVE_CONFIRM }));

  await screen.findByText(REMOVED_NOTICE);
  expect(requestsOf(client, "worktree/remove")).toEqual([
    { path: WORKTREE_PATH, discard: true },
  ]);
});

it("remove_disabled_in_use", async () => {
  await openDialog({ liveSessionIds: ["sess-1"] });

  expect(screen.getByText(IN_USE_STATUS)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: REMOVE }).disabled,
  ).toBe(true);
});

it("merge_merged_then_remove", async () => {
  const { client } = await openDialog();
  client.respond("worktree/merge", {
    status: MergeStatus.merged,
    commit: "deadbee",
  });
  client.respond("worktree/remove", { removed: true });

  fireEvent.click(screen.getByRole("button", { name: MERGE_LABEL }));

  expect(await screen.findByText(MERGED_NOTICE)).toBeTruthy();
  expect(screen.getByText(REMOVE_AFTER_MERGE)).toBeTruthy();
  expect(requestsOf(client, "worktree/merge")).toEqual([
    { path: WORKTREE_PATH },
  ]);

  fireEvent.click(screen.getByRole("button", { name: REMOVE }));

  await screen.findByText(REMOVED_NOTICE);
  expect(requestsOf(client, "worktree/remove")).toEqual([
    { path: WORKTREE_PATH, discard: false },
  ]);
});

it("merge_conflict_finish_and_abort", async () => {
  const { client } = await openDialog();
  client.respond("worktree/merge", {
    status: MergeStatus.conflict,
    files: ["a.txt"],
  });
  client.respond("worktree/abortMerge", { ok: true });
  client.respond("worktree/finishMerge", {
    status: MergeStatus.merged,
    commit: "deadbee",
  });

  fireEvent.click(screen.getByRole("button", { name: MERGE_LABEL }));
  expect(
    await screen.findByText(
      "Merging into main has conflicts. Resolve them in the project folder, then finish or abort the merge.",
    ),
  ).toBeTruthy();
  expect(screen.getByText("a.txt")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: ABORT_MERGE }));
  expect(await screen.findByRole("button", { name: MERGE_LABEL })).toBeTruthy();
  expect(requestsOf(client, "worktree/abortMerge")).toEqual([
    { path: WORKTREE_PATH },
  ]);

  fireEvent.click(screen.getByRole("button", { name: MERGE_LABEL }));
  await screen.findByText(
    "Merging into main has conflicts. Resolve them in the project folder, then finish or abort the merge.",
  );
  fireEvent.click(screen.getByRole("button", { name: FINISH_MERGE }));

  expect(await screen.findByText(MERGED_NOTICE)).toBeTruthy();
  expect(requestsOf(client, "worktree/finishMerge")).toEqual([
    { path: WORKTREE_PATH },
  ]);
});

it("publish_with_gh_opens_pr_link", async () => {
  const { client } = await openDialog({ ghAvailable: true });
  client.respond("worktree/publish", {
    kind: "pullRequest",
    url: PR_URL,
  });

  fireEvent.click(screen.getByRole("button", { name: PULL_REQUEST }));

  expect(await screen.findByText(PR_CREATED)).toBeTruthy();
  expect(screen.getByText(PR_URL)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: OPEN_PR }));

  expect(openLink).toHaveBeenCalledWith(PR_URL);
});

it("publish_without_gh_opens_compare", async () => {
  const { client } = await openDialog({ ghAvailable: false });
  client.respond("worktree/publish", { kind: "compare", url: COMPARE_URL });

  fireEvent.click(screen.getByRole("button", { name: COMPARE }));

  await screen.findByText(PUSHED_NOTICE);
  expect(openLink).toHaveBeenCalledWith(COMPARE_URL);
  expect(requestsOf(client, "worktree/publish")).toEqual([
    { path: WORKTREE_PATH },
  ]);
});

it("publish_error_shows_gh_stderr", async () => {
  const { client } = await openDialog({ ghAvailable: true });
  client.fail("worktree/publish", new Error("gh: not logged in"));

  fireEvent.click(screen.getByRole("button", { name: PULL_REQUEST }));

  expect(await screen.findByText("gh: not logged in")).toBeTruthy();
  expect(screen.getByRole("dialog", { name: DIALOG_TITLE })).toBeTruthy();
});

function secondCloseFlowClient(): {
  readonly client: FakeIpcClient;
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
  client.respond(
    "sessions/snapshot",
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
  );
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
  return {
    client,
    resolveB: () => {
      infoB.resolve(worktreeB);
    },
  };
}

async function openAConfirmFlow(): Promise<void> {
  fireEvent.click(
    within(sessionItem("a")).getByRole("button", { name: "Close session" }),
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

it("second_close_swaps_worktree_under_open_dialog_flow", async () => {
  const { client, resolveB } = secondCloseFlowClient();
  renderWithServices(<Sidebar onManageAccounts={() => undefined} />, client);

  await screen.findByRole("navigation", { name: "Sessions" });
  await screen.findByText("a");
  await openAConfirmFlow();

  fireEvent.click(
    within(sessionItem("b")).getByRole("button", { name: "Close session" }),
  );
  await act(async () => {
    resolveB();
    await Promise.resolve();
  });
  expect(requestsOf(client, "worktree/remove")).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Remove and discard" }));
  await waitFor(() => {
    expect(requestsOf(client, "worktree/remove")).toEqual([
      { path: "/work/a-wt", discard: true },
    ]);
  });
  expect(await screen.findByText(REMOVED_NOTICE)).toBeTruthy();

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
  expect(requestsOf(client, "worktree/remove")).toEqual([
    { path: "/work/a-wt", discard: true },
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Remove worktree" }));
  expect(await screen.findByText("Discard uncommitted work?")).toBeTruthy();
  expect(screen.getByText("b.txt")).toBeTruthy();
  expect(requestsOf(client, "worktree/remove")).toEqual([
    { path: "/work/a-wt", discard: true },
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Remove and discard" }));
  await waitFor(() => {
    expect(requestsOf(client, "worktree/remove")).toEqual([
      { path: "/work/a-wt", discard: true },
      { path: "/work/b-wt", discard: true },
    ]);
  });
});
