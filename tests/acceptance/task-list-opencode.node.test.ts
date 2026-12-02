import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { PermissionProfile } from "../../src/domain/types";
import {
  closeRigs,
  openRig,
  turnEnded,
  type BackendRig,
} from "../fakes/backendRig";
import {
  OPENCODE_SESSION_ID,
  type FakeOpencodeServer,
  type OpencodeStep,
} from "../fakes/fakeOpencodeServer";
import type {
  FakeOpencodeV2Server,
  OpencodeV2Step,
} from "../fakes/fakeOpencodeV2Server";

const OPENCODE_MODEL = "llama-3.3-70b-versatile";
const OPENCODE_KEY = "sk-test-task-list-0001";
const CHILD_SESSION_ID = "ses_child";
const TODO_CALL_ID = "call_todo";

const TODOS = [
  { content: "Read the code", status: "completed", priority: "high" },
  { content: "Write the change", status: "in_progress", priority: "medium" },
  { content: "Drop the draft", status: "cancelled", priority: "low" },
];

const ENTRIES = [
  { content: "Read the code", status: "completed" },
  { content: "Write the change", status: "in_progress" },
  { content: "Drop the draft", status: "cancelled" },
];

afterEach(closeRigs);

async function addOpencodeAccount(rig: BackendRig): Promise<void> {
  await rig.call("accounts/add", {
    label: "Groq Tasks",
    configDir: join(rig.userData, "accounts", "Groq-Tasks"),
    provider: "opencode",
    api: {
      provider: "groq",
      model: OPENCODE_MODEL,
      baseUrl: null,
      rotation: true,
      auth: "api_key",
    },
    apiKey: OPENCODE_KEY,
  });
}

async function openOpencodeV1(): Promise<{
  rig: BackendRig;
  server: FakeOpencodeServer;
}> {
  const rig = await openRig({});
  await addOpencodeAccount(rig);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: "opencode",
    profile: PermissionProfile.ask,
  });
  const [server] = rig.opencodeContainer.servers;
  if (server === undefined) {
    throw new Error("no opencode server was spawned");
  }
  return { rig, server };
}

async function openOpencodeV2(): Promise<{
  rig: BackendRig;
  server: FakeOpencodeV2Server;
}> {
  const rig = await openRig({ opencodeV2: true });
  await addOpencodeAccount(rig);
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: "opencode",
    profile: PermissionProfile.ask,
  });
  const [server] = rig.opencodeV2Container.servers;
  if (server === undefined) {
    throw new Error("no opencode v2 server was spawned");
  }
  return { rig, server };
}

async function promptOnce(rig: BackendRig): Promise<void> {
  await rig.call("session/prompt", {
    sessionId: (await rig.session()).id,
    text: "go",
  });
  await turnEnded(rig);
}

function todoUpdated(
  sessionID: string,
  todos: readonly Record<string, unknown>[] = TODOS,
): OpencodeStep {
  return {
    type: "raw",
    event: { type: "todo.updated", properties: { sessionID, todos } },
  };
}

const V1_TODO_TOOL_STEPS: readonly OpencodeStep[] = [
  {
    type: "tool",
    callId: TODO_CALL_ID,
    tool: "todowrite",
    status: "pending",
    input: { todos: TODOS },
  },
  {
    type: "tool",
    callId: TODO_CALL_ID,
    tool: "todowrite",
    status: "completed",
    input: { todos: TODOS },
    title: "todowrite",
  },
];

const V2_TODO_TOOL_STEPS: readonly OpencodeV2Step[] = [
  { type: "started" },
  { type: "tool_input", callId: TODO_CALL_ID, name: "todowrite" },
  { type: "tool_called", callId: TODO_CALL_ID, input: { todos: TODOS } },
  { type: "tool_progress", callId: TODO_CALL_ID },
];

it("opencode 1.19 shows the todo list of its own session", async () => {
  const { rig, server } = await openOpencodeV1();
  server.enqueue([todoUpdated(OPENCODE_SESSION_ID), { type: "idle" }]);

  await promptOnce(rig);

  const view = await rig.session();
  expect(view.taskLists).toEqual([{ seq: 1, entries: ENTRIES }]);
  expect(view.taskListSupport).toBe(true);
});

it("ignores todo.updated for a child session", async () => {
  const { rig, server } = await openOpencodeV1();
  server.enqueue([
    { type: "child_session", id: CHILD_SESSION_ID },
    todoUpdated(CHILD_SESSION_ID),
    { type: "idle" },
  ]);

  await promptOnce(rig);

  expect((await rig.session()).taskLists).toEqual([]);
});

it("opencode 1.19 shows no tool card for todowrite", async () => {
  const { rig, server } = await openOpencodeV1();
  server.enqueue([...V1_TODO_TOOL_STEPS, { type: "idle" }]);

  await promptOnce(rig);

  const view = await rig.session();
  expect(view.toolCalls).toEqual([]);
});

it("opencode 2.x shows the list of a completed todowrite call", async () => {
  const { rig, server } = await openOpencodeV2();
  server.enqueue([
    ...V2_TODO_TOOL_STEPS,
    { type: "tool_success", callId: TODO_CALL_ID },
    { type: "succeeded" },
  ]);

  await promptOnce(rig);

  const view = await rig.session();
  expect(view.taskLists).toEqual([{ seq: 1, entries: ENTRIES }]);
  expect(view.toolCalls).toEqual([]);
});

it("ignores a failed todowrite call", async () => {
  const { rig, server } = await openOpencodeV2();
  server.enqueue([
    ...V2_TODO_TOOL_STEPS,
    { type: "tool_failed", callId: TODO_CALL_ID, message: "todo write failed" },
    { type: "succeeded" },
  ]);

  await promptOnce(rig);

  const view = await rig.session();
  expect(view.taskLists).toEqual([]);
  expect(view.toolCalls).toEqual([]);
  expect(view.lastTurn).toEqual({ kind: "ended", stopReason: "end_turn" });
});

it("opencode 2.x session config enables the experimental todo tool", async () => {
  const { rig } = await openOpencodeV2();

  expect(rig.opencodeV2Container.startups[0]?.config).toMatchObject({
    experimental: { todo: true },
  });
});

it("ignores a malformed todo.updated payload", async () => {
  const { rig, server } = await openOpencodeV1();
  server.enqueue([
    { type: "raw", event: { type: "todo.updated", properties: {} } },
    {
      type: "raw",
      event: {
        type: "todo.updated",
        properties: { sessionID: OPENCODE_SESSION_ID, todos: "nope" },
      },
    },
    { type: "idle" },
  ]);

  await promptOnce(rig);

  const view = await rig.session();
  expect(view.taskLists).toEqual([]);
  expect(view.lastTurn).toEqual({ kind: "ended", stopReason: "end_turn" });
});

it("opencode 1.19 config keeps no experimental section", async () => {
  const { rig } = await openOpencodeV1();

  expect(rig.opencodeContainer.startups[0]?.config).not.toHaveProperty(
    "experimental",
  );
});
