import { describe, expect, it } from "vitest";

import {
  TaskStatus,
  sameEntries,
  taskProgress,
  taskStatusOf,
  type TaskEntry,
} from "./taskList";

const ENTRIES: readonly TaskEntry[] = [
  { content: "Read the code", status: TaskStatus.completed },
  { content: "Run the tests", status: TaskStatus.inProgress },
];

describe("sameEntries", () => {
  it("treats lists with equal content and statuses as the same", () => {
    expect(
      sameEntries(ENTRIES, [
        { content: "Read the code", status: TaskStatus.completed },
        { content: "Run the tests", status: TaskStatus.inProgress },
      ]),
    ).toBe(true);
  });

  it("treats two empty lists as the same", () => {
    expect(sameEntries([], [])).toBe(true);
  });

  it("detects a changed status", () => {
    expect(
      sameEntries(ENTRIES, [
        { content: "Read the code", status: TaskStatus.completed },
        { content: "Run the tests", status: TaskStatus.completed },
      ]),
    ).toBe(false);
  });

  it("detects changed content", () => {
    expect(
      sameEntries(ENTRIES, [
        { content: "Read the code", status: TaskStatus.completed },
        { content: "Run the linters", status: TaskStatus.inProgress },
      ]),
    ).toBe(false);
  });

  it("detects a different length", () => {
    expect(sameEntries(ENTRIES, ENTRIES.slice(0, 1))).toBe(false);
  });
});

describe("taskProgress", () => {
  it("counts the completed entries against the total", () => {
    expect(taskProgress(ENTRIES)).toEqual({ done: 1, total: 2 });
  });

  it("counts an empty list as nothing done", () => {
    expect(taskProgress([])).toEqual({ done: 0, total: 0 });
  });

  it("counts only completed entries", () => {
    expect(
      taskProgress([
        { content: "One", status: TaskStatus.completed },
        { content: "Two", status: TaskStatus.inProgress },
        { content: "Three", status: TaskStatus.pending },
        { content: "Four", status: TaskStatus.cancelled },
      ]),
    ).toEqual({ done: 1, total: 4 });
  });
});

describe("taskStatusOf", () => {
  it("keeps the four known statuses", () => {
    expect(
      ["pending", "in_progress", "completed", "cancelled"].map((value) =>
        taskStatusOf(value),
      ),
    ).toEqual(["pending", "in_progress", "completed", "cancelled"]);
  });

  it("maps an unknown status to pending", () => {
    expect(taskStatusOf("blocked")).toBe(TaskStatus.pending);
  });
});
