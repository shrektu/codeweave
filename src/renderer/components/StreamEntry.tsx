import { RotateCcw } from "lucide-react";
import type { JSX } from "react";

import type {
  MessageView,
  PermissionView,
  PromptView,
  SessionView,
  TaskListView,
  ToolCallView,
  TurnRouteView,
} from "../../shared/views";
import { Markdown } from "../markdown/Markdown";
import { turnBadge } from "../routingText";

import { AttachmentThumbnail } from "./AttachmentThumbnail";
import { Icon, ICON_SIZE_SMALL_PX } from "./Icon";
import { PermissionEntry } from "./PlanCard";
import { REWIND_STRINGS } from "./RewindDialog";
import { TaskListCard } from "./TaskList";
import { ToolCard } from "./ToolCard";

export type StreamItem = { readonly key: string; readonly seq: number } & (
  | { readonly kind: "prompt"; readonly prompt: PromptView }
  | { readonly kind: "message"; readonly message: MessageView }
  | { readonly kind: "tool"; readonly tool: ToolCallView }
  | { readonly kind: "permission"; readonly permission: PermissionView }
  | { readonly kind: "turn"; readonly turn: TurnRouteView }
  | {
      readonly kind: "tasks";
      readonly list: TaskListView;
      readonly latest: boolean;
    }
);

export function streamItems(session: SessionView): StreamItem[] {
  const items: StreamItem[] = [
    ...session.prompts.map((prompt): StreamItem => ({
      kind: "prompt",
      key: `prompt-${prompt.seq.toString()}`,
      seq: prompt.seq,
      prompt,
    })),
    ...session.messages.map((message, index): StreamItem => ({
      kind: "message",
      key: `message-${index.toString()}`,
      seq: message.seq,
      message,
    })),
    ...session.toolCalls.map((tool): StreamItem => ({
      kind: "tool",
      key: `tool-${tool.toolCallId}`,
      seq: tool.seq,
      tool,
    })),
    ...session.permissions.map((permission): StreamItem => ({
      kind: "permission",
      key: `permission-${permission.requestId}`,
      seq: permission.seq,
      permission,
    })),
    ...session.turns.map((turn): StreamItem => ({
      kind: "turn",
      key: `turn-${turn.promptSeq.toString()}`,
      seq: turn.promptSeq,
      turn,
    })),
    ...session.taskLists.map((list, index, lists): StreamItem => ({
      kind: "tasks",
      key: `tasks-${list.seq.toString()}`,
      seq: list.seq,
      list,
      latest: index === lists.length - 1,
    })),
  ];
  return items.toSorted((left, right) => left.seq - right.seq);
}

function TurnBadgeEntry({ turn }: { turn: TurnRouteView }): JSX.Element {
  const badge = turnBadge(turn);
  return (
    <li
      className="turn-badge"
      title={badge.description}
      aria-label={badge.description}
    >
      {badge.text}
    </li>
  );
}

function PromptEntry({
  prompt,
  sessionId,
  onRewind,
}: {
  prompt: PromptView;
  sessionId: string;
  onRewind: ((prompt: PromptView) => void) | undefined;
}): JSX.Element {
  return (
    <li className="card msg prompt" aria-label="You">
      <Markdown text={prompt.text} />
      {prompt.attachments.length > 0 && (
        <ul className="prompt-attachments">
          {prompt.attachments.map((attachment) => (
            <li key={attachment.id}>
              <AttachmentThumbnail
                attachment={attachment}
                sessionId={sessionId}
              />
            </li>
          ))}
        </ul>
      )}
      {onRewind !== undefined && (
        <button
          type="button"
          className="prompt-rewind"
          aria-label={REWIND_STRINGS.rewindButton}
          title={REWIND_STRINGS.rewindButton}
          onClick={() => {
            onRewind(prompt);
          }}
        >
          <Icon icon={RotateCcw} size={ICON_SIZE_SMALL_PX} />
        </button>
      )}
    </li>
  );
}

export function StreamEntry({
  item,
  sessionId,
  runId,
  onRewind,
}: {
  item: StreamItem;
  sessionId: string;
  runId: string | null;
  onRewind: ((prompt: PromptView) => void) | undefined;
}): JSX.Element {
  switch (item.kind) {
    case "turn":
      return <TurnBadgeEntry turn={item.turn} />;
    case "prompt":
      return (
        <PromptEntry
          prompt={item.prompt}
          sessionId={sessionId}
          onRewind={onRewind}
        />
      );
    case "message":
      return (
        <li className="card msg">
          <Markdown text={item.message.text} />
        </li>
      );
    case "tool":
      return (
        <li>
          <ToolCard tool={item.tool} />
        </li>
      );
    case "permission":
      return (
        <li>
          <PermissionEntry
            permission={item.permission}
            sessionId={sessionId}
            runId={runId}
          />
        </li>
      );
    case "tasks":
      return (
        <li>
          <TaskListCard list={item.list} latest={item.latest} />
        </li>
      );
  }
}
