import { ProviderId } from "./types";

export const TaskStatus = {
  pending: "pending",
  inProgress: "in_progress",
  completed: "completed",
  cancelled: "cancelled",
} as const;
export type TaskStatus = (typeof TaskStatus)[keyof typeof TaskStatus];

export interface TaskEntry {
  readonly content: string;
  readonly status: TaskStatus;
}

export interface TaskListSnapshot {
  readonly seq: number;
  readonly entries: readonly TaskEntry[];
}

export interface TaskProgress {
  readonly done: number;
  readonly total: number;
}

export function taskProgress(entries: readonly TaskEntry[]): TaskProgress {
  return {
    done: entries.filter((entry) => entry.status === TaskStatus.completed)
      .length,
    total: entries.length,
  };
}

export const PROVIDER_TASK_LIST: Readonly<Record<ProviderId, boolean>> = {
  [ProviderId.claude]: true,
  [ProviderId.codex]: true,
  [ProviderId.opencode]: true,
  [ProviderId.gemini]: false,
};

export function sameEntries(
  left: readonly TaskEntry[],
  right: readonly TaskEntry[],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index];
      return entry.content === other?.content && entry.status === other.status;
    })
  );
}

export function taskStatusOf(value: string): TaskStatus {
  switch (value) {
    case TaskStatus.inProgress:
      return TaskStatus.inProgress;
    case TaskStatus.completed:
      return TaskStatus.completed;
    case TaskStatus.cancelled:
      return TaskStatus.cancelled;
    case TaskStatus.pending:
    default:
      return TaskStatus.pending;
  }
}
