import {
  act,
  cleanup,
  fireEvent,
  screen,
  within,
} from "@testing-library/react";
import type { RenderResult } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";

import { TaskStatus } from "../../src/domain/taskList";
import { ProviderId } from "../../src/domain/types";
import { App } from "../../src/renderer/App";
import type { AppState, AppStore } from "../../src/renderer/store";
import type { SessionView, TaskListView } from "../../src/shared/views";
import { makeCodeweaveApi } from "../fakes/fakeCodeweaveApi";
import {
  createFakeIpcClient,
  makeFlowsList,
  makeSession,
  makeSnapshot,
  readyState,
  renderWithServices,
  staticStore,
  type FakeIpcClient,
} from "../fakes/fakeIpcClient";

const FIRST_UPDATE: TaskListView = {
  seq: 0,
  entries: [
    { content: "Read the code", status: TaskStatus.completed },
    { content: "Write the parser", status: TaskStatus.inProgress },
  ],
};

const LATEST_UPDATE: TaskListView = {
  seq: 1,
  entries: [
    { content: "Read the code", status: TaskStatus.completed },
    { content: "Write the parser", status: TaskStatus.inProgress },
    { content: "Add tests", status: TaskStatus.pending },
  ],
};

const CLEARED_UPDATE: TaskListView = { seq: 1, entries: [] };

const SINGLE_UPDATE: TaskListView = {
  seq: 0,
  entries: [
    { content: "Write the parser", status: TaskStatus.completed },
    { content: "Add tests", status: TaskStatus.pending },
  ],
};

const TASKS_CARD = "Tasks";
const EXPAND_LABEL = "Expand task list update";
const CLEARED_TEXT = "Task list cleared";
const CLEARED_INLINE_TEXT = "Agent cleared the task list";
const UNSUPPORTED_TEXT = "This agent doesn't publish a task list";
const NO_TASKS_TEXT = "No tasks yet";

function appClient(): FakeIpcClient {
  const client = createFakeIpcClient();
  client.respond("ping", { pong: true, backendPid: 1 });
  client.respond("flows/list", makeFlowsList());
  return client;
}

function taskSession(overrides: Partial<SessionView> = {}): SessionView {
  return makeSession(overrides);
}

function renderApp(session: SessionView): RenderResult {
  return renderWithServices(
    <App />,
    appClient(),
    staticStore(readyState(makeSnapshot({ sessions: [session] }))),
  );
}

function taskCards(container: HTMLElement): Element[] {
  return [...container.querySelectorAll(".task-card")];
}

function cardAt(index: number): HTMLElement {
  const card = screen.getAllByRole("region", { name: TASKS_CARD })[index];
  if (card === undefined) {
    throw new Error(`no task card at ${String(index)}`);
  }
  return card;
}

function openTasksTab(name = TASKS_CARD): HTMLElement {
  fireEvent.click(screen.getByRole("tab", { name }));
  return screen.getByRole("tabpanel", { name });
}

beforeEach(() => {
  window.codeweave = makeCodeweaveApi();
});

afterEach(cleanup);

it("shows one card per update with only the latest expanded", () => {
  const { container } = renderApp(
    taskSession({ taskLists: [FIRST_UPDATE, LATEST_UPDATE] }),
  );

  expect(taskCards(container)).toHaveLength(2);
  const toggle = screen.getByRole("button", { name: EXPAND_LABEL });
  const earlier = toggle.closest("section");
  if (earlier === null) {
    throw new Error("the collapsed update is not a card");
  }
  expect(toggle.textContent).toBe("Task list updated (1/2)");
  expect(within(earlier).queryByText("Read the code")).toBeNull();

  const latest = cardAt(0);
  expect(within(latest).getByText("1 of 3 completed")).toBeTruthy();
  expect(within(latest).getByText("Add tests")).toBeTruthy();
});

it("expands an earlier update on click", () => {
  renderApp(taskSession({ taskLists: [FIRST_UPDATE, LATEST_UPDATE] }));

  const toggle = screen.getByRole("button", {
    name: EXPAND_LABEL,
  });
  const earlier = toggle.closest("section");
  if (earlier === null) {
    throw new Error("the collapsed update is not a card");
  }
  expect(toggle.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(toggle);

  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(within(earlier).getByText("Read the code")).toBeTruthy();
  expect(within(earlier).getByText("Write the parser")).toBeTruthy();
});

it("shows the task progress in the tab and the list in the panel", () => {
  renderApp(taskSession({ taskLists: [SINGLE_UPDATE] }));

  const panel = openTasksTab("Tasks (1/2)");

  expect(within(panel).getByText("1 of 2 completed")).toBeTruthy();
  expect(within(panel).getByText("Write the parser")).toBeTruthy();
  expect(within(panel).getByText("Add tests")).toBeTruthy();
});

it("shows unsupported state for agy sessions", () => {
  renderApp(
    taskSession({
      activeProvider: ProviderId.gemini,
      provider: ProviderId.gemini,
      taskListSupport: false,
    }),
  );

  expect(screen.queryAllByRole("region", { name: TASKS_CARD })).toEqual([]);

  const panel = openTasksTab();

  expect(within(panel).getByText(UNSUPPORTED_TEXT)).toBeTruthy();
});

it("shows no tasks yet for a supporting provider without a list", () => {
  renderApp(taskSession());

  expect(screen.queryAllByRole("region", { name: TASKS_CARD })).toEqual([]);

  const panel = openTasksTab();

  expect(within(panel).getByText(NO_TASKS_TEXT)).toBeTruthy();
});

it("shows cleared state after an empty update", () => {
  const { container } = renderApp(
    taskSession({ taskLists: [FIRST_UPDATE, CLEARED_UPDATE] }),
  );

  expect(taskCards(container)).toHaveLength(2);
  expect(screen.getByRole("button", { name: EXPAND_LABEL })).toBeTruthy();
  expect(within(cardAt(0)).getByText(CLEARED_INLINE_TEXT)).toBeTruthy();

  const panel = openTasksTab();

  expect(within(panel).getByText(CLEARED_TEXT)).toBeTruthy();
});

it("keeps default side tab on Limits", () => {
  renderApp(taskSession({ taskLists: [SINGLE_UPDATE] }));

  const limits = screen.getByRole("tab", { name: "Limits" });
  expect(limits.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("tabpanel", { name: "Limits" }).id).toBe(
    "side-panel-limits",
  );
  expect(
    screen
      .getByRole("tab", { name: "Tasks (1/2)" })
      .getAttribute("aria-selected"),
  ).toBe("false");
});

interface MutableStore extends AppStore {
  set(state: AppState): void;
}

function mutableStore(initial: AppState): MutableStore {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => () => undefined,
    activateSession: () => undefined,
    focusRun: () => undefined,
    loadTranscript: () => Promise.resolve(null),
    set: (state) => {
      current = state;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

it("shows a card when a new update arrives", () => {
  const idle = readyState(makeSnapshot({ sessions: [taskSession()] }));
  const store = mutableStore(idle);
  const { container } = renderWithServices(<App />, appClient(), store);

  expect(taskCards(container)).toHaveLength(0);

  act(() => {
    store.set(
      readyState(
        makeSnapshot({
          sessions: [taskSession({ taskLists: [SINGLE_UPDATE] })],
        }),
      ),
    );
  });

  expect(taskCards(container)).toHaveLength(1);
  expect(within(cardAt(0)).getByText("Write the parser")).toBeTruthy();
});
