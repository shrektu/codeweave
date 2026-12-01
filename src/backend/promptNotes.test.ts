import { expect, it } from "vitest";

import { PromptNotes } from "./promptNotes";

it("prompt_notes_prefix_keeps_the_notes_until_cleared_unit", () => {
  const notes = new PromptNotes();
  notes.add("NOTE");

  expect(notes.prefix(null)).toBe("NOTE");
  expect(notes.prefix("BASE")).toBe("NOTE\n\nBASE");
  notes.settle(false);
  expect(notes.prefix(null)).toBeNull();
});

it("prompt_notes_survive_a_failed_dispatch_unit", () => {
  const notes = new PromptNotes();
  notes.add("NOTE");

  notes.settle(true);

  expect(notes.prefix(null)).toBe("NOTE");
});

it("prompt_notes_prefix_without_notes_is_the_base_unit", () => {
  const notes = new PromptNotes();

  expect(notes.prefix(null)).toBeNull();
  expect(notes.prefix("BASE")).toBe("BASE");
});
