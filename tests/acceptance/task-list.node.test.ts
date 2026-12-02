import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PlanEntry } from "@agentclientprotocol/sdk";
import { afterEach, expect, it, vi } from "vitest";

import { RewindMode } from "../../src/domain/checkpoints";
import { FlowRunViewSchema, type SessionView } from "../../src/shared/views";
import {
  ACCOUNT_A,
  ACCOUNT_CODEX_A,
  agentOf,
  closeRigs,
  openRig,
  startParams,
  turnEnded,
  type BackendRig,
} from "../fakes/backendRig";
import type { ScriptStep } from "../fakes/fakeAcpAgent";
import { planUpdated } from "../fakes/fakeCodexAppServer";
import {
  TASK,
  untilRunStatus,
  writeFlowFiles,
} from "../fakes/orchestratorHarness";
import { settled } from "../fakes/settle";

const END_TURN: ScriptStep = { type: "end", stopReason: "end_turn" };
const OTHER_THREAD_ID = "thr-other";

const CLAUDE_PLAN: readonly PlanEntry[] = [
  { content: "Read the code", status: "completed", priority: "high" },
  { content: "Write the change", status: "in_progress", priority: "medium" },
  { content: "Run the tests", status: "pending", priority: "low" },
];

const CLAUDE_PLAN_LATER: readonly PlanEntry[] = [
  { content: "Read the code", status: "completed", priority: "high" },
  { content: "Write the change", status: "completed", priority: "medium" },
];

const FIRST_PLAN_VIEW = [
  { content: "Read the code", status: "completed" },
  { content: "Write the change", status: "in_progress" },
  { content: "Run the tests", status: "pending" },
];

const LATER_PLAN_VIEW = [
  { content: "Read the code", status: "completed" },
  { content: "Write the change", status: "completed" },
];

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await closeRigs();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function tempUserData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cw-task-list-"));
  tempDirs.push(dir);
  return dir;
}

async function promptOnce(rig: BackendRig, text: string): Promise<string> {
  const { id } = await rig.session();
  await rig.call("session/prompt", { sessionId: id, text });
  await turnEnded(rig);
  return id;
}

async function flowViewOf(
  rig: BackendRig,
  runId: string,
): Promise<SessionView> {
  return settled(async () => {
    const { flowSessions } = await rig.call("sessions/snapshot", {});
    const entry = flowSessions.find((candidate) => candidate.runId === runId);
    if (entry === undefined) {
      throw new Error(`no node session for ${runId}`);
    }
    return entry.view;
  });
}

it("claude plan updates reach the session view once per distinct list", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  await rig.call("session/start", startParams(rig));
  agentOf(rig).enqueue([
    { type: "plan", entries: CLAUDE_PLAN },
    { type: "plan", entries: CLAUDE_PLAN },
    { type: "plan", entries: CLAUDE_PLAN_LATER },
    END_TURN,
  ]);

  await promptOnce(rig, "go");

  const view = await rig.session();
  expect(view.taskLists).toEqual([
    { seq: 1, entries: FIRST_PLAN_VIEW },
    { seq: 2, entries: LATER_PLAN_VIEW },
  ]);
  expect(view.taskListSupport).toBe(true);
});

it("codex plan updates reach the session view", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_CODEX_A] });
  rig.codexContainer.scriptNext([
    planUpdated([
      { step: "Read the code", status: "completed" },
      { step: "Write the change", status: "inProgress" },
      { step: "Run the tests", status: "pending" },
    ]),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", { cwd: rig.cwd, provider: "codex" });

  await promptOnce(rig, "go");

  const view = await rig.session();
  expect(view.taskLists).toEqual([{ seq: 1, entries: FIRST_PLAN_VIEW }]);
  expect(view.taskListSupport).toBe(true);
});

it("ignores a plan for another codex thread", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_CODEX_A] });
  rig.codexContainer.scriptNext([
    planUpdated(
      [
        { step: "Read the code", status: "completed" },
        { step: "Write the change", status: "inProgress" },
      ],
      OTHER_THREAD_ID,
    ),
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", { cwd: rig.cwd, provider: "codex" });

  await promptOnce(rig, "go");

  expect((await rig.session()).taskLists).toEqual([]);
});

it("ignores a malformed turn/plan/updated payload", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const rig = await openRig({ accounts: [ACCOUNT_CODEX_A] });
  rig.codexContainer.scriptNext([
    { type: "notify", method: "turn/plan/updated", params: { plan: "oops" } },
    { type: "complete", status: "completed" },
  ]);
  await rig.call("session/start", { cwd: rig.cwd, provider: "codex" });

  await promptOnce(rig, "go");

  const view = await rig.session();
  expect(view.taskLists).toEqual([]);
  expect(view.lastTurn).toEqual({ kind: "ended", stopReason: "end_turn" });
});

it("history stores the plan lists and resumes after them", async () => {
  const userData = await tempUserData();
  const first = await openRig({ accounts: [ACCOUNT_A], userData });
  await first.call("session/start", startParams(first));
  agentOf(first).enqueue([
    { type: "plan", entries: CLAUDE_PLAN },
    { type: "text", text: "On it" },
    END_TURN,
  ]);
  const sessionId = await promptOnce(first, "first");

  expect((await first.session()).taskLists).toEqual([
    { seq: 1, entries: FIRST_PLAN_VIEW },
  ]);
  await first.dispose();

  const rig = await openRig({ accounts: [ACCOUNT_A], userData });
  const resumed = await rig.call("session/resume", { sessionId });
  expect(resumed.taskLists).toEqual([{ seq: 1, entries: FIRST_PLAN_VIEW }]);

  agentOf(rig).enqueue([
    { type: "plan", entries: CLAUDE_PLAN_LATER },
    { type: "text", text: "Done" },
    END_TURN,
  ]);
  await promptOnce(rig, "second");

  const view = await rig.session();
  expect(view.taskLists).toEqual([
    { seq: 1, entries: FIRST_PLAN_VIEW },
    { seq: 4, entries: LATER_PLAN_VIEW },
  ]);
});

it("rewind drops the plan lists of the rewound prompt", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  await rig.call("session/start", startParams(rig));
  agentOf(rig).enqueue([
    { type: "plan", entries: CLAUDE_PLAN },
    { type: "text", text: "First reply", messageId: "m1" },
    END_TURN,
  ]);
  const sessionId = await promptOnce(rig, "first");
  agentOf(rig).enqueue([
    { type: "plan", entries: CLAUDE_PLAN_LATER },
    { type: "text", text: "Second reply", messageId: "m2" },
    END_TURN,
  ]);
  await promptOnce(rig, "second");

  const before = await rig.session();
  expect(before.taskLists.map((list) => list.seq)).toEqual([1, 4]);
  const secondPrompt = before.prompts[1];
  if (secondPrompt === undefined) {
    throw new Error("the second prompt was not recorded");
  }

  const result = await rig.call("session/rewind", {
    sessionId,
    promptSeq: secondPrompt.seq,
    mode: RewindMode.conversation,
    overwrite: [],
  });

  expect(result.session?.taskLists).toEqual([
    { seq: 1, entries: FIRST_PLAN_VIEW },
  ]);
  expect(result.session?.messages).toEqual([
    { id: "m1", text: "First reply", seq: 2 },
  ]);
  const stored = await rig.call("history/get", { sessionId });
  expect(stored.taskLists).toEqual([{ seq: 1, entries: FIRST_PLAN_VIEW }]);
});

it("rewind before the first plan leaves no list", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  await rig.call("session/start", startParams(rig));
  agentOf(rig).enqueue([{ type: "text", text: "First reply" }, END_TURN]);
  const sessionId = await promptOnce(rig, "first");
  agentOf(rig).enqueue([
    { type: "plan", entries: CLAUDE_PLAN },
    { type: "text", text: "Second reply" },
    END_TURN,
  ]);
  await promptOnce(rig, "second");

  const before = await rig.session();
  expect(before.taskLists.map((list) => list.seq)).toEqual([3]);
  const secondPrompt = before.prompts[1];
  if (secondPrompt === undefined) {
    throw new Error("the second prompt was not recorded");
  }

  const result = await rig.call("session/rewind", {
    sessionId,
    promptSeq: secondPrompt.seq,
    mode: RewindMode.conversation,
    overwrite: [],
  });

  expect(result.session?.taskLists).toEqual([]);
});

it("plan during a flow node turn leaves the run unchanged", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  await writeFlowFiles(rig.cwd);
  rig.container.scriptNext([
    { type: "plan", entries: CLAUDE_PLAN },
    { type: "text", text: "Built it" },
    END_TURN,
  ]);

  const run = FlowRunViewSchema.parse(
    await rig.call("flow/start", { cwd: rig.cwd, flowId: "gated", task: TASK }),
  );
  await untilRunStatus(rig, run.runId, "awaiting_decision");

  const view = await flowViewOf(rig, run.runId);
  expect(view.permissions).toEqual([]);
  expect(view.lastTurn).toEqual({ kind: "ended", stopReason: "end_turn" });
  expect(view.taskLists).toEqual([{ seq: 1, entries: FIRST_PLAN_VIEW }]);
  expect(rig.container.specs.length).toBeGreaterThan(0);
  for (const spec of rig.container.specs) {
    expect(spec.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("true");
  }
});

it("plan during an orchestrator session turn leaves the turn unchanged", async () => {
  const rig = await openRig({ accounts: [ACCOUNT_A] });
  await writeFlowFiles(rig.cwd);
  await rig.call("session/start", { cwd: rig.cwd, orchestrate: true });
  agentOf(rig).enqueue([
    { type: "plan", entries: CLAUDE_PLAN },
    { type: "text", text: "Orchestrating" },
    END_TURN,
  ]);

  await promptOnce(rig, "go");

  const view = await rig.session();
  expect(view.permissions).toEqual([]);
  expect(view.lastTurn).toEqual({ kind: "ended", stopReason: "end_turn" });
  expect(view.taskLists).toEqual([{ seq: 1, entries: FIRST_PLAN_VIEW }]);
  expect(rig.container.specs.length).toBeGreaterThan(0);
  for (const spec of rig.container.specs) {
    expect(spec.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe("true");
  }
});
