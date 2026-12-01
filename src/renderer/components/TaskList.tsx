import {
  Circle,
  CircleCheck,
  CircleDot,
  CircleSlash,
  type LucideIcon,
} from "lucide-react";
import { useState, type JSX } from "react";

import { TaskStatus, taskProgress } from "../../domain/taskList";
import type {
  SessionView,
  TaskEntryView,
  TaskListView,
} from "../../shared/views";

import { Icon, ICON_SIZE_SMALL_PX } from "./Icon";
import { TASK_LIST_STRINGS } from "./taskListStrings";

interface StatusPresentation {
  readonly label: string;
  readonly icon: LucideIcon;
}

const STATUS_PRESENTATION: Readonly<Record<TaskStatus, StatusPresentation>> = {
  [TaskStatus.pending]: {
    label: TASK_LIST_STRINGS.statusPending,
    icon: Circle,
  },
  [TaskStatus.inProgress]: {
    label: TASK_LIST_STRINGS.statusInProgress,
    icon: CircleDot,
  },
  [TaskStatus.completed]: {
    label: TASK_LIST_STRINGS.statusCompleted,
    icon: CircleCheck,
  },
  [TaskStatus.cancelled]: {
    label: TASK_LIST_STRINGS.statusCancelled,
    icon: CircleSlash,
  },
};

function EmptyTaskList({ text }: { text: string }): JSX.Element {
  return <p className="empty">{text}</p>;
}

export function TaskEntries({
  entries,
}: {
  entries: readonly TaskEntryView[];
}): JSX.Element {
  return (
    <ol aria-label={TASK_LIST_STRINGS.listLabel} className="task-list">
      {entries.map((entry, index) => {
        const presentation = STATUS_PRESENTATION[entry.status];
        return (
          <li
            key={`task-${String(index)}`}
            className={`task-item task-${entry.status}`}
          >
            <Icon icon={presentation.icon} size={ICON_SIZE_SMALL_PX} />
            <span className="task-item-status">{presentation.label}</span>
            <span className="task-item-content">{entry.content}</span>
          </li>
        );
      })}
    </ol>
  );
}

function updateSummary(list: TaskListView): string {
  const progress = taskProgress(list.entries);
  return list.entries.length === 0
    ? TASK_LIST_STRINGS.clearedUpdate
    : TASK_LIST_STRINGS.collapsedUpdate(progress.done, progress.total);
}

export function TaskListCard({
  list,
  latest,
}: {
  list: TaskListView;
  latest: boolean;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const progress = taskProgress(list.entries);
  if (!latest) {
    return (
      <section className="card task-card">
        <button
          type="button"
          className="task-toggle"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? TASK_LIST_STRINGS.collapseUpdate
              : TASK_LIST_STRINGS.expandUpdate
          }
          onClick={() => {
            setExpanded((current) => !current);
          }}
        >
          {updateSummary(list)}
        </button>
        {expanded && <TaskEntries entries={list.entries} />}
      </section>
    );
  }
  return (
    <section
      className="card task-card"
      aria-label={TASK_LIST_STRINGS.cardTitle}
    >
      <h3 className="task-card-title">{TASK_LIST_STRINGS.cardTitle}</h3>
      <p className="task-progress">
        {list.entries.length === 0
          ? TASK_LIST_STRINGS.clearedUpdate
          : TASK_LIST_STRINGS.progress(progress.done, progress.total)}
      </p>
      <TaskEntries entries={list.entries} />
    </section>
  );
}

export function TaskListPanel({
  session,
}: {
  session: SessionView | null;
}): JSX.Element {
  if (session === null) {
    return <EmptyTaskList text={TASK_LIST_STRINGS.emptyNoTasks} />;
  }
  if (!session.taskListSupport) {
    return <EmptyTaskList text={TASK_LIST_STRINGS.emptyUnsupported} />;
  }
  const last = session.taskLists.at(-1);
  if (last === undefined) {
    return <EmptyTaskList text={TASK_LIST_STRINGS.emptyNoTasks} />;
  }
  if (last.entries.length === 0) {
    return <EmptyTaskList text={TASK_LIST_STRINGS.emptyCleared} />;
  }
  const progress = taskProgress(last.entries);
  return (
    <div className="task-panel">
      <p className="task-progress">
        {TASK_LIST_STRINGS.progress(progress.done, progress.total)}
      </p>
      <TaskEntries entries={last.entries} />
    </div>
  );
}
