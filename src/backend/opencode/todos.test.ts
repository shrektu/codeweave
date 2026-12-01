import { describe, expect, it } from "vitest";

import { taskEntriesOf } from "./todos";

describe("taskEntriesOf", () => {
  it("keeps_the_order_and_the_cancelled_status", () => {
    expect(
      taskEntriesOf([
        { content: "Read the code", status: "completed" },
        { content: "Drop the draft", status: "cancelled" },
        { content: "Write the change", status: "in_progress" },
      ]),
    ).toEqual([
      { content: "Read the code", status: "completed" },
      { content: "Drop the draft", status: "cancelled" },
      { content: "Write the change", status: "in_progress" },
    ]);
  });

  it("turns_an_unknown_status_into_pending", () => {
    expect(taskEntriesOf([{ content: "Blocked", status: "blocked" }])).toEqual([
      { content: "Blocked", status: "pending" },
    ]);
  });

  it("drops_entries_with_blank_content", () => {
    expect(
      taskEntriesOf([
        { content: "Keep", status: "pending" },
        { content: "   ", status: "completed" },
        { content: "", status: "completed" },
      ]),
    ).toEqual([{ content: "Keep", status: "pending" }]);
  });

  it("keeps_a_padded_content_unchanged", () => {
    expect(taskEntriesOf([{ content: " Do it ", status: "pending" }])).toEqual([
      { content: " Do it ", status: "pending" },
    ]);
  });

  it("returns_nothing_for_an_empty_list", () => {
    expect(taskEntriesOf([])).toEqual([]);
  });
});
