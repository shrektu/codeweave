import { z } from "zod";

import { taskStatusOf, type TaskEntry } from "../../domain/taskList";

export const OpencodeTodoSchema = z.looseObject({
  content: z.string(),
  status: z.string(),
});
export type OpencodeTodo = z.infer<typeof OpencodeTodoSchema>;

export function taskEntriesOf(todos: readonly OpencodeTodo[]): TaskEntry[] {
  return todos.flatMap((todo) =>
    todo.content.trim() === ""
      ? []
      : [{ content: todo.content, status: taskStatusOf(todo.status) }],
  );
}
