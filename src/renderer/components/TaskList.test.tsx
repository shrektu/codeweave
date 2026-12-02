import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { TaskStatus } from "../../domain/taskList";
import type { TaskEntryView, TaskListView } from "../../shared/views";
import { makeSession } from "../../../tests/fakes/fakeIpcClient";

import { TaskEntries, TaskListCard, TaskListPanel } from "./TaskList";

const FIRST_UPDATE: TaskListView = {
  seq: 0,
  entries: [
    { content: "Read the code", status: TaskStatus.completed },
    { content: "Write the parser", status: TaskStatus.inProgress },
  ],
};

const LATEST_UPDATE: TaskListView = {
  seq: 1,
  entries: [{ content: "Add tests", status: TaskStatus.pending }],
};

const CLEARED_UPDATE: TaskListView = { seq: 2, entries: [] };

const ALL_STATUSES: readonly TaskEntryView[] = [
  { content: "Draft the plan", status: TaskStatus.pending },
  { content: "Write the parser", status: TaskStatus.inProgress },
  { content: "Read the code", status: TaskStatus.completed },
  { content: "Publish it", status: TaskStatus.cancelled },
];

afterEach(cleanup);

it("task_entries_show_content_with_each_status", () => {
  render(<TaskEntries entries={ALL_STATUSES} />);

  const items = within(
    screen.getByRole("list", { name: "Tasks" }),
  ).getAllByRole("listitem");

  expect(items.map((item) => item.className)).toEqual([
    "task-item task-pending",
    "task-item task-in_progress",
    "task-item task-completed",
    "task-item task-cancelled",
  ]);
  expect(items.map((item) => item.textContent)).toEqual([
    "PendingDraft the plan",
    "In progressWrite the parser",
    "CompletedRead the code",
    "CancelledPublish it",
  ]);
  expect(
    items.map((item) => item.querySelector(".task-item-status")?.textContent),
  ).toEqual(["Pending", "In progress", "Completed", "Cancelled"]);
});

it("earlier_update_is_one_expandable_line", () => {
  render(<TaskListCard list={FIRST_UPDATE} latest={false} />);

  expect(screen.queryByRole("list")).toBeNull();

  const toggle = screen.getByRole("button", {
    name: "Expand task list update",
  });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toBe("Task list updated (1/2)");

  fireEvent.click(toggle);

  expect(
    screen
      .getByRole("button", { name: "Collapse task list update" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    within(screen.getByRole("list", { name: "Tasks" })).getAllByRole(
      "listitem",
    ),
  ).toHaveLength(2);
});

it("earlier_cleared_update_uses_the_cleared_line", () => {
  render(<TaskListCard list={CLEARED_UPDATE} latest={false} />);

  expect(
    screen.getByRole("button", { name: "Expand task list update" }).textContent,
  ).toBe("Agent cleared the task list");
});

it("latest_update_shows_the_full_list", () => {
  render(<TaskListCard list={FIRST_UPDATE} latest />);

  const card = screen.getByRole("region", { name: "Tasks" });
  expect(within(card).getByText("1 of 2 completed")).toBeTruthy();
  expect(within(card).getByRole("list", { name: "Tasks" })).toBeTruthy();
  expect(within(card).queryByRole("button")).toBeNull();
});

it("latest_cleared_update_says_it_was_cleared", () => {
  render(<TaskListCard list={CLEARED_UPDATE} latest />);

  expect(screen.getByText("Agent cleared the task list")).toBeTruthy();
});

it("panel_shows_progress_and_the_current_list", () => {
  render(
    <TaskListPanel
      session={makeSession({ taskLists: [FIRST_UPDATE, LATEST_UPDATE] })}
    />,
  );

  expect(screen.getByText("0 of 1 completed")).toBeTruthy();
  const items = within(
    screen.getByRole("list", { name: "Tasks" }),
  ).getAllByRole("listitem");
  expect(items.map((item) => item.textContent)).toEqual(["PendingAdd tests"]);
});

it("panel_without_a_session_shows_no_tasks", () => {
  render(<TaskListPanel session={null} />);

  expect(screen.getByText("No tasks yet")).toBeTruthy();
});

it("panel_without_snapshots_shows_no_tasks", () => {
  render(<TaskListPanel session={makeSession()} />);

  expect(screen.getByText("No tasks yet")).toBeTruthy();
});

it("panel_of_an_unsupported_provider_explains_it", () => {
  render(<TaskListPanel session={makeSession({ taskListSupport: false })} />);

  expect(
    screen.getByText("This agent doesn't publish a task list"),
  ).toBeTruthy();
  expect(screen.queryByRole("list")).toBeNull();
});

it("panel_of_a_cleared_list_says_it_was_cleared", () => {
  render(
    <TaskListPanel session={makeSession({ taskLists: [CLEARED_UPDATE] })} />,
  );

  expect(screen.getByText("Task list cleared")).toBeTruthy();
});
