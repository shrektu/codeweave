export const TASK_LIST_STRINGS = {
  tabLabel: "Tasks",
  tabLabelWithProgress: (done: number, total: number): string =>
    `Tasks (${String(done)}/${String(total)})`,
  cardTitle: "Tasks",
  progress: (done: number, total: number): string =>
    `${String(done)} of ${String(total)} completed`,
  collapsedUpdate: (done: number, total: number): string =>
    `Task list updated (${String(done)}/${String(total)})`,
  clearedUpdate: "Agent cleared the task list",
  expandUpdate: "Expand task list update",
  collapseUpdate: "Collapse task list update",
  statusPending: "Pending",
  statusInProgress: "In progress",
  statusCompleted: "Completed",
  statusCancelled: "Cancelled",
  emptyNoTasks: "No tasks yet",
  emptyUnsupported: "This agent doesn't publish a task list",
  emptyCleared: "Task list cleared",
  listLabel: "Tasks",
} as const;
