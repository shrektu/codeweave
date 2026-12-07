import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeAttachmentStore } from "../../tests/fakes/fakeAttachmentStore";

import { afterEach, expect, it, vi } from "vitest";

import type { AgentEvent, PermissionOption } from "../domain/events";
import { INITIAL_SESSION_STATE } from "../domain/sessionReducer";
import { IpcErrorCode } from "../shared/protocol";
import { PermissionProfile, ProviderId, type Account } from "../domain/types";

import { settled } from "../../tests/fakes/settle";

import { createAccountReservations } from "./accountReservations";
import {
  AgentStartFailure,
  UnknownPermissionError,
  type AgentAdapter,
  type AgentHandle,
  type AgentStartSpec,
  type AgentToolAccess,
} from "./agentAdapter";
import { createLeaseModes } from "./leaseModes";
import { createPreWriteSnapshots } from "./preWriteSnapshots";
import {
  createSessionService,
  type ResumeSeed,
  type SessionService,
  type SessionServiceDeps,
} from "./session";
import { createJsonStore } from "./storage";
import type { StampedSnapshot } from "./fileSnapshot";

const ACCOUNT: Account = {
  id: "acc-a",
  provider: ProviderId.claude,
  label: "A",
  configDir: "/cfg/a",
  order: 0,
};
const ALLOW_ONCE = "allow-once";
const SNAPSHOT_REQUEST_ID = "per_snapshot";
const SNAPSHOT_TOOL_CALL_ID = "t-snapshot";
const REQUEST_ID = "per_1";
const READ_REQUEST: AgentEvent = {
  type: "permission_request",
  requestId: REQUEST_ID,
  toolCallId: "t1",
  title: "Read notes",
  kind: "read",
  locations: [],
  options: [
    { optionId: ALLOW_ONCE, name: "Allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "Reject", kind: "reject_once" },
  ],
};

interface SnapshotStub {
  capture(
    scopeId: string,
    toolCallId: string,
    entries: readonly { readonly path: string; readonly key: string }[],
  ): Promise<void>;
  take(
    scopeId: string,
    toolCallId: string,
    key: string,
  ): Promise<StampedSnapshot | null> | undefined;
  forget(scopeId: string): void;
}

const NO_SNAPSHOTS: SnapshotStub = {
  capture: () => Promise.resolve(),
  take: () => undefined,
  forget: () => undefined,
};

function snapshotRequest(
  cwd: string,
): Extract<AgentEvent, { type: "permission_request" }> {
  return {
    type: "permission_request",
    requestId: "per_snapshot",
    toolCallId: "t-snapshot",
    title: "Write notes",
    kind: "edit",
    locations: [join(cwd, "notes.txt")],
    options: [
      { optionId: ALLOW_ONCE, name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ],
  };
}

interface Rig {
  readonly service: SessionService;
  readonly cwd: string;
  readonly answers: [string, string][];
  readonly emit: (event: AgentEvent) => void;
  readonly releaseWorktree: () => void;
  readonly untilPrompted: () => Promise<undefined>;
  readonly finishTurn: () => void;
}

const tempDirs: string[] = [];
const services: SessionService[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(services.splice(0).map((service) => service.shutdown()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createHandle(
  listeners: Set<(event: AgentEvent) => void>,
  answers: [string, string][],
  turn: PromiseWithResolvers<undefined>,
  prompted: PromiseWithResolvers<undefined>,
): AgentHandle {
  return {
    accountId: ACCOUNT.id,
    nativeSessionId: null,
    resumed: false,
    runId: "run-1",
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    prompt: () => {
      listeners.forEach((listener) => {
        listener(READ_REQUEST);
      });
      prompted.resolve(undefined);
      return turn.promise;
    },
    answerPermission: (requestId, optionId) => {
      answers.push([requestId, optionId]);
    },
    setProfile: () => Promise.resolve(),
    cancel: () => Promise.resolve(),
    stop: () => Promise.resolve({ ok: true }),
  };
}

function serviceOn(
  store: ReturnType<typeof createJsonStore>,
  adapter: AgentAdapter,
  inspectWorktree: (dir: string) => Promise<{ isRepo: false; cwd: string }>,
  attachments: ReturnType<typeof fakeAttachmentStore>,
  snapshots: SnapshotStub = NO_SNAPSHOTS,
): SessionService {
  return createSessionService({
    adapter,
    store,
    broadcast: () => undefined,
    publishView: () => undefined,
    reserved: createAccountReservations(),
    leaseModes: createLeaseModes(),
    now: () => 1_700_000_000_000,
    schedule: () => () => undefined,
    inspectWorktree,
    newRunId: () => "run-1",
    resolveExecutable: () => "/usr/bin/claude",
    stopGraceMs: 10,
    containerStatus: { available: true, message: null },
    externalRuntime: () => null,
    beforeLaunch: () => Promise.resolve(),
    isBlocked: () => false,
    hasKey: () => true,
    secrets: () => [],
    homeDir: "/home/u",
    resolveFolder: (requested) => Promise.resolve(requested ?? "/home/u"),
    protectedPaths: () => Promise.resolve([]),
    attachments,
    preWriteSnapshots: snapshots,
  });
}

async function openRig(
  attachments = fakeAttachmentStore(),
  snapshots: SnapshotStub = NO_SNAPSHOTS,
): Promise<Rig> {
  const userData = await mkdtemp(join(tmpdir(), "codeweave-run-user-"));
  const cwd = await mkdtemp(join(tmpdir(), "codeweave-run-cwd-"));
  tempDirs.push(userData, cwd);
  const store = createJsonStore(userData);
  await store.writeAccounts([ACCOUNT]);
  const listeners = new Set<(event: AgentEvent) => void>();
  const answers: [string, string][] = [];
  const worktree = Promise.withResolvers<undefined>();
  const turn = Promise.withResolvers<undefined>();
  const prompted = Promise.withResolvers<undefined>();
  const handle = createHandle(listeners, answers, turn, prompted);
  const adapter: AgentAdapter = {
    start: () => Promise.resolve({ ok: true, handle }),
  };
  const service = serviceOn(
    store,
    adapter,
    async (dir) => {
      await worktree.promise;
      return { isRepo: false, cwd: dir };
    },
    attachments,
    snapshots,
  );
  services.push(service);
  return {
    service,
    cwd,
    answers,
    emit: (event) => {
      listeners.forEach((listener) => {
        listener(event);
      });
    },
    releaseWorktree: () => {
      worktree.resolve(undefined);
    },
    untilPrompted: () => prompted.promise,
    finishTurn: () => {
      turn.resolve(undefined);
    },
  };
}

async function withPendingRequest(profile: PermissionProfile): Promise<Rig> {
  const rig = await openRig();
  await rig.service.start({ cwd: rig.cwd, profile });
  void rig.service.prompt("go");
  await rig.untilPrompted();
  return rig;
}

it("manual_answer_waits_for_pre_write_snapshot", async () => {
  const gate = Promise.withResolvers<null>();
  const requests: [string, string][] = [];
  const snapshots: SnapshotStub = {
    capture: (scopeId, toolCallId) => {
      requests.push([scopeId, toolCallId]);
      return gate.promise.then(() => undefined);
    },
    take: () => undefined,
    forget: () => undefined,
  };
  const rig = await openRig(undefined, snapshots);
  await rig.service.start({ cwd: rig.cwd, profile: PermissionProfile.ask });
  void rig.service.prompt("go");
  await rig.untilPrompted();
  rig.emit(snapshotRequest(rig.cwd));
  rig.releaseWorktree();
  await settled(() => {
    expect(
      rig.service
        .view()
        ?.permissions.some(
          (record) => record.requestId === SNAPSHOT_REQUEST_ID,
        ),
    ).toBe(true);
  });

  const answering = rig.service.answerPermission(
    SNAPSHOT_REQUEST_ID,
    ALLOW_ONCE,
  );
  expect(rig.answers).toEqual([]);
  expect(requests).toContainEqual([
    rig.service.view()?.id ?? "",
    SNAPSHOT_TOOL_CALL_ID,
  ]);

  gate.resolve(null);
  await answering;
  expect(rig.answers).toEqual([[SNAPSHOT_REQUEST_ID, ALLOW_ONCE]]);
  rig.finishTurn();
});

function snapshotAnswered(rig: Rig): boolean {
  return rig.answers.some(([requestId]) => requestId === SNAPSHOT_REQUEST_ID);
}

function snapshotRequestVisible(rig: Rig): boolean {
  return (
    rig.service
      .view()
      ?.permissions.some(
        (record) => record.requestId === SNAPSHOT_REQUEST_ID,
      ) ?? false
  );
}

it("auto_answer_waits_for_pre_write_snapshot", async () => {
  const gate = Promise.withResolvers<null>();
  const snapshots: SnapshotStub = {
    capture: () => gate.promise.then(() => undefined),
    take: () => undefined,
    forget: () => undefined,
  };
  const rig = await openRig(undefined, snapshots);
  await rig.service.start({
    cwd: rig.cwd,
    profile: PermissionProfile.unattended,
  });
  void rig.service.prompt("go");
  await rig.untilPrompted();
  rig.emit(snapshotRequest(rig.cwd));
  rig.releaseWorktree();
  await settled(() => {
    expect(snapshotRequestVisible(rig)).toBe(true);
  });

  expect(snapshotAnswered(rig)).toBe(false);
  gate.resolve(null);
  await settled(() => {
    expect(snapshotAnswered(rig)).toBe(true);
  });
  rig.finishTurn();
});

it("pre_write_capture_failure_still_answers", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const snapshots: SnapshotStub = {
    capture: () => Promise.reject(new Error("snapshot failed")),
    take: () => undefined,
    forget: () => undefined,
  };
  const rig = await openRig(undefined, snapshots);
  await rig.service.start({
    cwd: rig.cwd,
    profile: PermissionProfile.unattended,
  });
  void rig.service.prompt("go");
  await rig.untilPrompted();
  rig.emit(snapshotRequest(rig.cwd));
  rig.releaseWorktree();

  await settled(() => {
    expect(snapshotAnswered(rig)).toBe(true);
  });
  expect(warn).toHaveBeenCalled();
  rig.finishTurn();
});

it("settled_record_rejects_click", async () => {
  const rig = await withPendingRequest(PermissionProfile.ask);

  rig.emit({
    type: "permission_settled",
    requestId: REQUEST_ID,
    optionId: ALLOW_ONCE,
  });

  expect(rig.service.view()?.permissions).toEqual([]);
  await expect(
    rig.service.answerPermission(REQUEST_ID, ALLOW_ONCE),
  ).rejects.toThrow("Permission request was already answered");
  expect(rig.answers).toEqual([]);
});

it("auto_answer_after_settle_is_silent", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const rig = await withPendingRequest(PermissionProfile.unattended);

  rig.emit({
    type: "permission_settled",
    requestId: REQUEST_ID,
    optionId: ALLOW_ONCE,
  });
  rig.releaseWorktree();
  await settled(() => {
    expect(rig.service.view()?.permissions).toEqual([]);
  });
  await new Promise((resolve) => setImmediate(resolve));

  expect(rig.answers).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
  rig.finishTurn();
});

const ACCOUNT_B: Account = { ...ACCOUNT, id: "acc-b", label: "B", order: 1 };
const TOKEN = "flow-token-1234567890";
const TOOLS: AgentToolAccess = {
  server: "codeweave",
  url: "http://127.0.0.1:41234/mcp",
  token: TOKEN,
  toolNames: ["list_flows"],
};
const PREAMBLE = "You orchestrate.";
const PREAMBLE_GAP = "\n\n";
const RATE_LIMITED: AgentEvent = {
  type: "turn_error",
  errorKind: "rate_limit",
  rpcCode: null,
  message: "usage limit reached",
};

interface ToolRigOptions {
  readonly accounts?: readonly Account[];
  readonly events?: Readonly<Record<string, readonly AgentEvent[]>>;
  readonly compactEvents?: Readonly<Record<string, readonly AgentEvent[]>>;
  readonly replayed?: Readonly<Record<string, readonly AgentEvent[]>>;
  readonly contextFailure?: Error;
  readonly startFailure?: string;
  readonly promptFailures?: number;
  readonly schedule?: SessionServiceDeps["schedule"];
}

interface ToolRig {
  readonly service: SessionService;
  readonly cwd: string;
  readonly specs: AgentStartSpec[];
  readonly prompts: Record<string, string[]>;
  readonly compacts: string[];
  readonly attempts: string[];
  readonly nativeIds: Record<string, string | null>;
}

function toolHandle(
  spec: AgentStartSpec,
  events: readonly AgentEvent[],
  compactEvents: readonly AgentEvent[],
  replayed: readonly AgentEvent[],
  prompts: Record<string, string[]>,
  compacts: string[],
  attempts: string[],
  failures: { count: number },
  nativeIds: Record<string, string | null>,
): AgentHandle {
  const listeners = new Set<(event: AgentEvent) => void>();
  return {
    accountId: spec.account.id,
    get nativeSessionId(): string | null {
      return nativeIds[spec.account.id] ?? null;
    },
    get resumed(): boolean {
      return spec.resume !== undefined;
    },
    runId: spec.runId,
    subscribe: (listener) => {
      listeners.add(listener);
      replayed.forEach((event) => {
        listener(event);
      });
      return () => {
        listeners.delete(listener);
      };
    },
    prompt: (text) => {
      attempts.push(text);
      if (failures.count > 0) {
        failures.count -= 1;
        return Promise.reject(new Error("send failed"));
      }
      (prompts[spec.account.id] ??= []).push(text);
      for (const event of events) {
        listeners.forEach((listener) => {
          listener(event);
        });
      }
      return Promise.resolve();
    },
    compact: () => {
      compacts.push(spec.account.id);
      for (const event of compactEvents) {
        listeners.forEach((listener) => {
          listener(event);
        });
      }
      return Promise.resolve();
    },
    answerPermission: () => undefined,
    setProfile: () => Promise.resolve(),
    cancel: () => Promise.resolve(),
    stop: () => Promise.resolve({ ok: true }),
  };
}

async function openToolRig(options: ToolRigOptions = {}): Promise<ToolRig> {
  const userData = await mkdtemp(join(tmpdir(), "codeweave-tools-user-"));
  const cwd = await mkdtemp(join(tmpdir(), "codeweave-tools-cwd-"));
  tempDirs.push(userData, cwd);
  const store = createJsonStore(userData);
  await store.writeAccounts(options.accounts ?? [ACCOUNT, ACCOUNT_B]);
  const specs: AgentStartSpec[] = [];
  const prompts: Record<string, string[]> = {};
  const compacts: string[] = [];
  const attempts: string[] = [];
  const failures = { count: options.promptFailures ?? 0 };
  const nativeIds: Record<string, string | null> = {};
  const adapter: AgentAdapter = {
    start: (spec) => {
      specs.push(spec);
      nativeIds[spec.account.id] = spec.resume?.nativeSessionId ?? null;
      return Promise.resolve(
        options.startFailure === undefined
          ? {
              ok: true,
              handle: toolHandle(
                spec,
                options.events?.[spec.account.id] ?? [],
                options.compactEvents?.[spec.account.id] ??
                  options.events?.[spec.account.id] ??
                  [],
                options.replayed?.[spec.account.id] ?? [],
                prompts,
                compacts,
                attempts,
                failures,
                nativeIds,
              ),
            }
          : {
              ok: false,
              reason: AgentStartFailure.error,
              message: options.startFailure,
            },
      );
    },
  };
  let runs = 0;
  const service = createSessionService({
    adapter,
    store,
    broadcast: () => undefined,
    publishView: () => undefined,
    reserved: createAccountReservations(),
    leaseModes: createLeaseModes(),
    now: () => 1_700_000_000_000,
    schedule: options.schedule ?? (() => () => undefined),
    inspectWorktree: (dir) =>
      options.contextFailure === undefined
        ? Promise.resolve({ isRepo: false, cwd: dir })
        : Promise.reject(options.contextFailure),
    newRunId: () => {
      runs += 1;
      return `run-${String(runs)}`;
    },
    resolveExecutable: () => "/usr/bin/claude",
    stopGraceMs: 10,
    containerStatus: { available: true, message: null },
    externalRuntime: () => null,
    beforeLaunch: () => Promise.resolve(),
    isBlocked: () => false,
    hasKey: () => true,
    secrets: () => [],
    homeDir: "/home/u",
    resolveFolder: (requested) => Promise.resolve(requested ?? "/home/u"),
    protectedPaths: () => Promise.resolve([]),
    attachments: fakeAttachmentStore(),
    preWriteSnapshots: createPreWriteSnapshots(),
  });
  services.push(service);
  return { service, cwd, specs, prompts, compacts, attempts, nativeIds };
}

async function untilIdle(service: SessionService): Promise<void> {
  await settled(() => {
    expect(service.view()?.turnInFlight).toBe(false);
    expect(service.isSettled()).toBe(true);
  });
}

it("prepends_the_preamble_once_per_agent_handle", async () => {
  const rig = await openToolRig();
  await rig.service.start(
    { cwd: rig.cwd },
    { tools: TOOLS, preamble: PREAMBLE },
  );

  await rig.service.prompt("first");
  await untilIdle(rig.service);
  await rig.service.prompt("second");
  await untilIdle(rig.service);

  expect(rig.prompts[ACCOUNT.id]).toEqual([
    `${PREAMBLE}${PREAMBLE_GAP}first`,
    "second",
  ]);
  expect(rig.service.view()?.orchestrate).toBe(true);
});

it("sends_the_prompt_unchanged_without_a_preamble", async () => {
  const rig = await openToolRig();
  await rig.service.start({ cwd: rig.cwd });

  await rig.service.prompt("plain");
  await untilIdle(rig.service);

  expect(rig.prompts[ACCOUNT.id]).toEqual(["plain"]);
  expect(rig.specs[0]).not.toHaveProperty("tools");
  expect(rig.service.view()?.orchestrate).toBe(false);
});

it("orchestrator_session_in_plan_does_not_use_native_plan_mode", async () => {
  const rig = await openToolRig();
  await rig.service.start(
    { cwd: rig.cwd, profile: PermissionProfile.plan },
    { tools: TOOLS, preamble: PREAMBLE },
  );

  expect(rig.specs[0]?.nativePlan).toBe(false);
});

it("main_session_in_plan_uses_native_plan_mode", async () => {
  const rig = await openToolRig();
  await rig.service.start({ cwd: rig.cwd, profile: PermissionProfile.plan });

  expect(rig.specs[0]?.nativePlan).toBe(true);
});

it("passes_tools_on_rotation_and_repeats_the_preamble_for_the_new_handle", async () => {
  const rig = await openToolRig({ events: { [ACCOUNT.id]: [RATE_LIMITED] } });
  await rig.service.start(
    { cwd: rig.cwd },
    { tools: TOOLS, preamble: PREAMBLE },
  );

  await rig.service.prompt("go");
  await settled(() => {
    expect(rig.prompts[ACCOUNT_B.id]).toHaveLength(1);
  });

  expect(rig.specs.map((spec) => [spec.account.id, spec.tools])).toEqual([
    [ACCOUNT.id, TOOLS],
    [ACCOUNT_B.id, TOOLS],
  ]);
  expect(rig.prompts[ACCOUNT.id]).toEqual([`${PREAMBLE}${PREAMBLE_GAP}go`]);
  expect(rig.prompts[ACCOUNT_B.id]?.[0]?.startsWith(PREAMBLE)).toBe(true);
});

it("rotation_model_not_written_into_previous_turn", async () => {
  const rig = await openToolRig({
    events: { [ACCOUNT.id]: [RATE_LIMITED] },
    replayed: { [ACCOUNT_B.id]: [{ type: "model", model: "model-b" }] },
    contextFailure: new Error("worktree gone"),
  });
  await rig.service.start({ cwd: rig.cwd });

  await rig.service.prompt("go");
  await settled(() => {
    expect(rig.specs.map((spec) => spec.account.id)).toEqual([
      ACCOUNT.id,
      ACCOUNT_B.id,
    ]);
    expect(rig.service.view()?.turnInFlight).toBe(false);
    expect(rig.service.view()?.currentModel).toBe("model-b");
  });

  expect(rig.service.view()?.turns).toEqual([
    expect.objectContaining({ accountId: ACCOUNT.id, effectiveModel: null }),
  ]);
});

it("opencode_repeat_turn_keeps_served_model", async () => {
  const rig = await openToolRig({
    replayed: { [ACCOUNT.id]: [{ type: "model", model: "served-a" }] },
  });
  await rig.service.start({ cwd: rig.cwd });

  await rig.service.prompt("first");
  await untilIdle(rig.service);
  await rig.service.prompt("second");
  await untilIdle(rig.service);

  expect(rig.service.view()?.turns.map((turn) => turn.effectiveModel)).toEqual([
    "served-a",
    "served-a",
  ]);
});

it("masks_the_flow_tool_token_in_events_and_errors", async () => {
  const leaking: readonly AgentEvent[] = [
    { type: "text", text: `the token is ${TOKEN} ok` },
    {
      type: "turn_error",
      errorKind: null,
      rpcCode: null,
      message: `failed with ${TOKEN}`,
    },
  ];
  const rig = await openToolRig({ events: { [ACCOUNT.id]: leaking } });
  await rig.service.start(
    { cwd: rig.cwd },
    { tools: TOOLS, preamble: PREAMBLE },
  );

  await rig.service.prompt("go");
  await untilIdle(rig.service);

  const serialized = JSON.stringify(rig.service.view());
  expect(serialized).toContain("[redacted:flow tool token]");
  expect(serialized).not.toContain(TOKEN);
  const failing = await openToolRig({ startFailure: `refused ${TOKEN}` });
  await expect(
    failing.service.start({ cwd: failing.cwd }, { tools: TOOLS }),
  ).rejects.toThrow(
    "Could not start the agent: refused [redacted:flow tool token]",
  );
});

const RESUME_ID = "old-session-id";
const RESUME_CREATED_AT = 1234;

function resumeSeed(): ResumeSeed {
  return {
    id: RESUME_ID,
    createdAt: RESUME_CREATED_AT,
    state: {
      ...INITIAL_SESSION_STATE,
      prompts: [{ seq: 0, text: "old goal", attachments: [] }],
      messages: [{ id: null, text: "old reply", seq: 1 }],
      nextSeq: 2,
    },
    nativeSessions: [],
    contextPackage: "PACKAGE",
  };
}

it("resume_package_sent_only_with_first_prompt", async () => {
  const rig = await openToolRig();
  await rig.service.start(
    { cwd: rig.cwd },
    { resume: resumeSeed(), preamble: PREAMBLE },
  );

  await rig.service.prompt("first");
  await untilIdle(rig.service);
  await rig.service.prompt("second");
  await untilIdle(rig.service);

  expect(rig.prompts[ACCOUNT.id]).toEqual([
    `PACKAGE${PREAMBLE_GAP}${PREAMBLE}${PREAMBLE_GAP}first`,
    "second",
  ]);
});

it("resumed_seq_continues_after_stored_max", async () => {
  const rig = await openToolRig();
  await rig.service.start({ cwd: rig.cwd }, { resume: resumeSeed() });

  await rig.service.prompt("first");
  await untilIdle(rig.service);

  const view = rig.service.view();
  expect(view?.id).toBe(RESUME_ID);
  expect(view?.createdAt).toBe(RESUME_CREATED_AT);
  expect(view?.prompts).toEqual([
    { seq: 0, text: "old goal", attachments: [] },
    { seq: 2, text: "first", attachments: [] },
  ]);
  expect(view?.messages).toEqual([{ id: null, text: "old reply", seq: 1 }]);
});

it("package_skipped_when_handle_resumed", async () => {
  const rig = await openToolRig();
  await rig.service.start(
    { cwd: rig.cwd },
    {
      resume: {
        ...resumeSeed(),
        nativeSessions: [
          { accountId: ACCOUNT.id, nativeSessionId: "native-session-1" },
        ],
      },
    },
  );

  await rig.service.prompt("first");
  await untilIdle(rig.service);

  expect(rig.specs[0]?.resume).toEqual({
    nativeSessionId: "native-session-1",
  });
  expect(rig.prompts[ACCOUNT.id]).toEqual(["first"]);
  expect(rig.service.view()?.id).toBe(RESUME_ID);
});

it("native_id_used_only_by_its_account", async () => {
  const rig = await openToolRig({ events: { [ACCOUNT.id]: [RATE_LIMITED] } });
  await rig.service.start(
    { cwd: rig.cwd },
    {
      resume: {
        ...resumeSeed(),
        nativeSessions: [
          { accountId: ACCOUNT.id, nativeSessionId: "native-session-1" },
        ],
      },
    },
  );

  await rig.service.prompt("first");
  await settled(() => {
    expect(rig.specs).toHaveLength(2);
  });
  await untilIdle(rig.service);

  expect(rig.specs[0]?.resume).toEqual({
    nativeSessionId: "native-session-1",
  });
  expect(rig.specs[1]?.resume).toBeUndefined();
  expect(
    rig.service
      .nativeSessions()
      .some((entry) => entry.accountId === ACCOUNT_B.id),
  ).toBe(false);
});

it("native_ids_follow_live_handle", async () => {
  const rig = await openToolRig();
  await rig.service.start({ cwd: rig.cwd });

  expect(rig.service.nativeSessions()).toEqual([]);

  rig.nativeIds[ACCOUNT.id] = "conv-live";
  expect(rig.service.nativeSessions()).toEqual([
    { accountId: ACCOUNT.id, nativeSessionId: "conv-live" },
  ]);

  rig.nativeIds[ACCOUNT.id] = "conv-next";
  expect(rig.service.nativeSessions()).toEqual([
    { accountId: ACCOUNT.id, nativeSessionId: "conv-next" },
  ]);
});

it("resume_package_survives_failed_first_prompt", async () => {
  const rig = await openToolRig({ promptFailures: 1 });
  await rig.service.start({ cwd: rig.cwd }, { resume: resumeSeed() });

  await rig.service.prompt("first");
  await untilIdle(rig.service);
  await rig.service.prompt("second");
  await untilIdle(rig.service);

  expect(rig.attempts).toEqual([
    `PACKAGE${PREAMBLE_GAP}first`,
    `PACKAGE${PREAMBLE_GAP}second`,
  ]);
  expect(rig.prompts[ACCOUNT.id]).toEqual([`PACKAGE${PREAMBLE_GAP}second`]);
});

it("prompt_notes_survive_a_failed_prompt", async () => {
  const rig = await openToolRig({ promptFailures: 1 });
  await rig.service.start({ cwd: rig.cwd });
  rig.service.queuePromptNote("NOTE");

  await rig.service.prompt("first");
  await untilIdle(rig.service);
  await rig.service.prompt("second");
  await untilIdle(rig.service);

  expect(rig.attempts).toEqual([
    `NOTE${PREAMBLE_GAP}first`,
    `NOTE${PREAMBLE_GAP}second`,
  ]);
  expect(rig.prompts[ACCOUNT.id]).toEqual([`NOTE${PREAMBLE_GAP}second`]);
});

const CLAIMED_ATTACHMENT = {
  id: "a".repeat(64),
  name: "photo.png",
  mimeType: "image/png" as const,
  bytes: 10,
};

function deferredAttachmentStore(): {
  readonly store: ReturnType<typeof fakeAttachmentStore>;
  readonly entered: Promise<undefined>;
  readonly claim: PromiseWithResolvers<string>;
} {
  const entered = Promise.withResolvers<undefined>();
  const claim = Promise.withResolvers<string>();
  return {
    store: fakeAttachmentStore({
      claim: () => {
        entered.resolve(undefined);
        return claim.promise;
      },
    }),
    entered: entered.promise,
    claim,
  };
}

it("concurrent_prompt_during_image_claim_is_rejected_as_busy", async () => {
  const deferred = deferredAttachmentStore();
  const rig = await openRig(deferred.store);
  await rig.service.start({ cwd: rig.cwd, profile: PermissionProfile.ask });

  const first = rig.service.prompt("one", {
    attachments: [CLAIMED_ATTACHMENT],
  });
  await deferred.entered;

  expect(rig.service.view()?.turnInFlight).toBe(true);
  await expect(rig.service.prompt("two")).rejects.toMatchObject({
    code: "SESSION_BUSY",
  });

  deferred.claim.resolve("/tmp/photo.png");
  await first;
  await rig.untilPrompted();
  rig.finishTurn();
  await settled(() => {
    expect(rig.service.view()?.turnInFlight).toBe(false);
  });
  expect(rig.service.view()?.prompts.map((prompt) => prompt.text)).toEqual([
    "one",
  ]);
});

it("stop_during_image_claim_records_no_prompt", async () => {
  const deferred = deferredAttachmentStore();
  const rig = await openRig(deferred.store);
  await rig.service.start({ cwd: rig.cwd, profile: PermissionProfile.ask });

  const first = rig.service.prompt("one", {
    attachments: [CLAIMED_ATTACHMENT],
  });
  await deferred.entered;
  expect(rig.service.view()?.turnInFlight).toBe(true);
  await rig.service.stop();

  deferred.claim.resolve("/tmp/photo.png");

  await expect(first).rejects.toMatchObject({ code: "SESSION_BUSY" });
  expect(rig.service.view()?.prompts).toEqual([]);
});

it("compaction_is_not_replayed_on_rotation", async () => {
  const rig = await openToolRig({ events: { [ACCOUNT.id]: [RATE_LIMITED] } });
  await rig.service.start({ cwd: rig.cwd });

  await rig.service.compact();
  await untilIdle(rig.service);

  expect(rig.compacts).toEqual([ACCOUNT.id]);
  expect(rig.prompts[ACCOUNT_B.id]).toBeUndefined();

  await rig.service.prompt("next");
  await untilIdle(rig.service);
  const [handoff] = rig.prompts[ACCOUNT_B.id] ?? [];
  expect(rig.prompts[ACCOUNT_B.id]).toHaveLength(1);
  expect(handoff?.startsWith("You are taking over")).toBe(true);
  expect(handoff?.endsWith("next")).toBe(true);
  expect(rig.prompts[ACCOUNT_B.id]).not.toEqual(["/compact"]);
});

it("rotation_during_compaction_keeps_the_context_for_the_next_prompt", async () => {
  const rig = await openToolRig({ events: { [ACCOUNT.id]: [RATE_LIMITED] } });
  await rig.service.start({ cwd: rig.cwd }, { resume: resumeSeed() });

  await rig.service.compact();
  await untilIdle(rig.service);
  expect(rig.prompts[ACCOUNT_B.id]).toBeUndefined();

  await rig.service.prompt("next");
  await untilIdle(rig.service);
  const [handoff] = rig.prompts[ACCOUNT_B.id] ?? [];
  expect(rig.prompts[ACCOUNT_B.id]).toHaveLength(1);
  expect(handoff).toContain("old goal");
  expect(handoff?.endsWith("next")).toBe(true);
});

it("compaction_does_not_consume_resume_context", async () => {
  const rig = await openToolRig();
  await rig.service.start({ cwd: rig.cwd }, { resume: resumeSeed() });

  await rig.service.compact();
  await untilIdle(rig.service);
  await rig.service.prompt("next");
  await untilIdle(rig.service);

  expect(rig.compacts).toEqual([ACCOUNT.id]);
  expect(rig.prompts[ACCOUNT.id]).toEqual([`PACKAGE${PREAMBLE_GAP}next`]);
  expect(rig.service.view()?.prompts.map((prompt) => prompt.text)).toEqual([
    "old goal",
    "/compact",
    "next",
  ]);
});

it("compaction_hand_off_to_resumed_account_keeps_context", async () => {
  const rig = await openToolRig({
    compactEvents: { [ACCOUNT.id]: [RATE_LIMITED] },
  });
  await rig.service.start(
    { cwd: rig.cwd },
    {
      resume: {
        ...resumeSeed(),
        nativeSessions: [
          { accountId: ACCOUNT.id, nativeSessionId: "native-a" },
          { accountId: ACCOUNT_B.id, nativeSessionId: "native-b" },
        ],
      },
    },
  );

  await rig.service.compact();
  await untilIdle(rig.service);

  expect(rig.specs.at(-1)?.resume).toEqual({ nativeSessionId: "native-b" });
  expect(rig.prompts[ACCOUNT_B.id]).toBeUndefined();

  await rig.service.prompt("next");
  await untilIdle(rig.service);
  const [handoff] = rig.prompts[ACCOUNT_B.id] ?? [];
  expect(rig.prompts[ACCOUNT_B.id]).toHaveLength(1);
  expect(handoff?.startsWith("You are taking over")).toBe(true);
  expect(handoff).toContain("old goal");
  expect(handoff?.endsWith("next")).toBe(true);
});

it("compaction_waiting_for_reset_sends_no_turn", async () => {
  const scheduled: (() => void)[] = [];
  const waits: number[] = [];
  const rig = await openToolRig({
    accounts: [ACCOUNT],
    compactEvents: { [ACCOUNT.id]: [RATE_LIMITED] },
    schedule: (at, run) => {
      waits.push(at);
      scheduled.push(run);
      return () => undefined;
    },
  });
  await rig.service.start({ cwd: rig.cwd });

  await rig.service.compact();
  await settled(() => {
    expect(rig.service.view()?.phase.phase).toBe("waiting");
  });
  expect(waits).toHaveLength(1);
  expect(rig.prompts[ACCOUNT.id]).toBeUndefined();

  scheduled[0]?.();
  await settled(() => {
    const view = rig.service.view();
    expect(view?.phase.phase).toBe("running");
    expect(view?.turnInFlight).toBe(false);
  });
  expect(rig.prompts[ACCOUNT.id]).toBeUndefined();

  await rig.service.prompt("next");
  await untilIdle(rig.service);
  const [handoff] = rig.prompts[ACCOUNT.id] ?? [];
  expect(rig.prompts[ACCOUNT.id]).toHaveLength(1);
  expect(handoff?.startsWith("You are taking over")).toBe(true);
  expect(handoff?.endsWith("next")).toBe(true);
});

it("compaction_hand_off_replaces_stale_resume_context", async () => {
  const rig = await openToolRig({
    compactEvents: { [ACCOUNT.id]: [RATE_LIMITED] },
  });
  await rig.service.start({ cwd: rig.cwd }, { resume: resumeSeed() });

  await rig.service.compact();
  await untilIdle(rig.service);
  expect(rig.prompts[ACCOUNT_B.id]).toBeUndefined();

  await rig.service.prompt("next");
  await untilIdle(rig.service);
  const [handoff] = rig.prompts[ACCOUNT_B.id] ?? [];
  expect(rig.prompts[ACCOUNT_B.id]).toHaveLength(1);
  expect(handoff).not.toContain("PACKAGE");
  expect(handoff?.match(/You are taking over a coding session/g)).toHaveLength(
    1,
  );
  expect(handoff?.endsWith("next")).toBe(true);
});

const EXEC_ALLOW_ONCE = "exec-allow-once";
const EXEC_ALLOW_ALWAYS = "exec-allow-always";
const EXEC_REJECT_ONCE = "exec-reject-once";
const EXEC_OPTIONS = [
  { optionId: EXEC_ALLOW_ONCE, name: "Allow once", kind: "allow_once" },
  { optionId: EXEC_ALLOW_ALWAYS, name: "Always allow", kind: "allow_always" },
  { optionId: EXEC_REJECT_ONCE, name: "Reject", kind: "reject_once" },
];
const REJECT_ONLY_OPTIONS = [
  { optionId: "only-reject", name: "Reject", kind: "reject_once" },
];
const GEMINI_ACCOUNT: Account = {
  id: "acc-gemini",
  provider: ProviderId.gemini,
  label: "Gemini",
  configDir: "/cfg/gemini",
  order: 0,
};

type RuleLiteral =
  | { readonly kind: "command"; readonly prefix: string }
  | { readonly kind: "tool"; readonly name: string };

interface ModeRigOptions {
  readonly profile?: PermissionProfile;
  readonly accounts?: readonly Account[];
  readonly cwd?: string;
  readonly allowlist?: readonly RuleLiteral[];
  readonly folderAllowlists?: Readonly<Record<string, readonly RuleLiteral[]>>;
  readonly failProfiles?: readonly PermissionProfile[];
  readonly answerError?: Error;
}

interface ModeRig {
  readonly service: SessionService;
  readonly cwd: string;
  readonly profileCalls: PermissionProfile[];
  readonly answers: [string, string][];
  readonly emit: (event: AgentEvent) => void;
  readonly untilTurnStarted: () => Promise<undefined>;
}

function permissionEvent(
  requestId: string,
  command: string,
  options: readonly PermissionOption[] = EXEC_OPTIONS,
): Extract<AgentEvent, { type: "permission_request" }> {
  return {
    type: "permission_request",
    requestId,
    toolCallId: `tool-${requestId}`,
    title: "Run command",
    kind: "execute",
    locations: [],
    rawInput: { command },
    options,
  };
}

const PLAN_REQUEST_TEXT = "# Plan\n\n1. Read the code\n2. Write the fix";
const EXIT_PLAN_DEFAULT = "exit-plan-default";
const EXIT_PLAN_BYPASS = "exit-plan-bypass";
const EXIT_PLAN_OPTIONS = [
  {
    optionId: EXIT_PLAN_DEFAULT,
    name: "Yes, manually approve edits",
    kind: "allow_once",
  },
  {
    optionId: EXIT_PLAN_BYPASS,
    name: "Yes, and bypass permissions",
    kind: "allow_once",
  },
  { optionId: "exit-plan-auto", name: "Yes, auto-accept", kind: "allow_once" },
  { optionId: "keep-planning", name: "No, keep planning", kind: "reject_once" },
];

function switchModeEvent(
  requestId: string,
  options: readonly PermissionOption[] = EXIT_PLAN_OPTIONS,
): Extract<AgentEvent, { type: "permission_request" }> {
  return {
    type: "permission_request",
    requestId,
    toolCallId: `tool-${requestId}`,
    title: "Exit plan mode",
    kind: "switch_mode",
    rawInput: { plan: PLAN_REQUEST_TEXT },
    locations: [],
    options,
  };
}

function enterModeEvent(
  requestId: string,
): Extract<AgentEvent, { type: "permission_request" }> {
  return {
    type: "permission_request",
    requestId,
    toolCallId: `tool-${requestId}`,
    title: "EnterPlanMode",
    kind: "switch_mode",
    locations: [],
    options: EXEC_OPTIONS,
  };
}

interface ModeHandleHooks {
  readonly accountId: string;
  readonly listeners: Set<(event: AgentEvent) => void>;
  readonly answers: [string, string][];
  readonly profileCalls: PermissionProfile[];
  readonly prompted: PromiseWithResolvers<undefined>;
  readonly failProfiles: readonly PermissionProfile[];
  readonly answerError?: Error;
}

function modeHandle(hooks: ModeHandleHooks): AgentHandle {
  return {
    accountId: hooks.accountId,
    nativeSessionId: null,
    resumed: false,
    runId: "run-1",
    subscribe: (listener) => {
      hooks.listeners.add(listener);
      return () => {
        hooks.listeners.delete(listener);
      };
    },
    prompt: () => {
      hooks.prompted.resolve(undefined);
      return new Promise<undefined>(() => undefined);
    },
    answerPermission: (requestId, optionId) => {
      if (hooks.answerError !== undefined) {
        throw hooks.answerError;
      }
      hooks.answers.push([requestId, optionId]);
    },
    setProfile: (profile) => {
      hooks.profileCalls.push(profile);
      return hooks.failProfiles.includes(profile)
        ? Promise.reject(new Error(`cannot switch to ${profile}`))
        : Promise.resolve();
    },
    cancel: () => Promise.resolve(),
    stop: () => Promise.resolve({ ok: true }),
  };
}

async function seedAllowlists(
  store: ReturnType<typeof createJsonStore>,
  options: ModeRigOptions,
): Promise<void> {
  await store.writeSettings({
    ...(await store.readSettings()),
    permissionAllowlist: (options.allowlist ?? []).map((rule) => ({
      ...rule,
    })),
    folderAllowlists: Object.fromEntries(
      Object.entries(options.folderAllowlists ?? {}).map(([folder, rules]) => [
        folder,
        rules.map((rule) => ({ ...rule })),
      ]),
    ),
  });
}

async function openModeRig(options: ModeRigOptions = {}): Promise<ModeRig> {
  const userData = await mkdtemp(join(tmpdir(), "codeweave-modes-user-"));
  const cwd =
    options.cwd ?? (await mkdtemp(join(tmpdir(), "codeweave-modes-cwd-")));
  tempDirs.push(userData);
  const store = createJsonStore(userData);
  const accounts = options.accounts ?? [ACCOUNT];
  await store.writeAccounts(accounts);
  await seedAllowlists(store, options);
  const listeners = new Set<(event: AgentEvent) => void>();
  const answers: [string, string][] = [];
  const profileCalls: PermissionProfile[] = [];
  const prompted = Promise.withResolvers<undefined>();
  const handle = modeHandle({
    accountId: accounts[0]?.id ?? ACCOUNT.id,
    listeners,
    answers,
    profileCalls,
    prompted,
    failProfiles: options.failProfiles ?? [],
    ...(options.answerError === undefined
      ? {}
      : { answerError: options.answerError }),
  });
  const adapter: AgentAdapter = {
    start: () => Promise.resolve({ ok: true, handle }),
  };
  const service = serviceOn(
    store,
    adapter,
    (dir) => Promise.resolve({ isRepo: false, cwd: dir }),
    fakeAttachmentStore(),
  );
  services.push(service);
  await service.start({
    cwd,
    profile: options.profile ?? PermissionProfile.ask,
    ...(accounts[0] === undefined ? {} : { provider: accounts[0].provider }),
  });
  void service.prompt("go");
  return {
    service,
    cwd,
    profileCalls,
    answers,
    emit: (event) => {
      listeners.forEach((listener) => {
        listener(event);
      });
    },
    untilTurnStarted: () => prompted.promise,
  };
}

it("set_profile_switches_live_session", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.ask });
  await rig.untilTurnStarted();

  await rig.service.setProfile(PermissionProfile.acceptEdits);

  expect(rig.service.view()?.profile).toBe("accept-edits");
  expect(rig.profileCalls).toEqual([PermissionProfile.acceptEdits]);
});

it("rotation_uses_switched_profile", async () => {
  const rig = await openToolRig({ events: { [ACCOUNT.id]: [RATE_LIMITED] } });
  await rig.service.start({ cwd: rig.cwd, profile: PermissionProfile.ask });

  await rig.service.setProfile(PermissionProfile.unattended);
  await rig.service.prompt("go");
  await settled(() => {
    expect(rig.specs.map((spec) => spec.account.id)).toEqual([
      ACCOUNT.id,
      ACCOUNT_B.id,
    ]);
  });

  expect(rig.specs.map((spec) => spec.profile)).toEqual([
    PermissionProfile.ask,
    PermissionProfile.unattended,
  ]);
});

it("set_profile_rejects_unsupported_mode", async () => {
  const rig = await openModeRig({
    accounts: [GEMINI_ACCOUNT],
    profile: PermissionProfile.ask,
  });
  await rig.untilTurnStarted();

  for (const profile of [
    PermissionProfile.ask,
    PermissionProfile.acceptEdits,
  ]) {
    await expect(rig.service.setProfile(profile)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  }

  expect(rig.service.view()?.profile).toBe("ask");
  expect(rig.profileCalls).toEqual([]);
});

it("approve_plan_rejects_unsupported_target", async () => {
  const rig = await openModeRig({
    accounts: [GEMINI_ACCOUNT],
    profile: PermissionProfile.plan,
  });
  await rig.untilTurnStarted();
  rig.emit(switchModeEvent("req-plan-unsupported"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await expect(
    rig.service.approvePlan(
      "req-plan-unsupported",
      PermissionProfile.acceptEdits,
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  expect(rig.answers).toEqual([]);
  expect(rig.service.view()?.profile).toBe(PermissionProfile.plan);
});

it("approve_plan_expired_request_keeps_profile", async () => {
  const rig = await openModeRig({
    profile: PermissionProfile.plan,
    answerError: new UnknownPermissionError("req-plan-expired"),
  });
  await rig.untilTurnStarted();
  rig.emit(switchModeEvent("req-plan-expired"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await expect(
    rig.service.approvePlan("req-plan-expired", PermissionProfile.acceptEdits),
  ).rejects.toMatchObject({ code: "EXPIRED" });

  expect(rig.service.view()?.profile).toBe(PermissionProfile.plan);
  expect(rig.profileCalls).toEqual([]);
});

it("approve_plan_rejects_enter_plan_request", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.plan });
  await rig.untilTurnStarted();
  rig.emit(enterModeEvent("req-enter-plan"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await expect(
    rig.service.approvePlan("req-enter-plan", PermissionProfile.acceptEdits),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  expect(rig.answers).toEqual([]);
  expect(rig.service.view()?.profile).toBe(PermissionProfile.plan);
});

it("approve_plan_sends_no_set_mode", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.plan });
  await rig.untilTurnStarted();
  rig.emit(switchModeEvent("req-no-native"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await rig.service.approvePlan("req-no-native", PermissionProfile.acceptEdits);

  expect(rig.answers).toEqual([["req-no-native", EXIT_PLAN_DEFAULT]]);
  expect(rig.profileCalls).toEqual([]);
  expect(rig.service.view()?.profile).toBe(PermissionProfile.acceptEdits);
});

it("approve_plan_to_bypass_answers_exit_plan_bypass", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.plan });
  await rig.untilTurnStarted();
  rig.emit(switchModeEvent("req-to-bypass"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await rig.service.approvePlan("req-to-bypass", PermissionProfile.bypass);

  expect(rig.answers).toEqual([["req-to-bypass", EXIT_PLAN_BYPASS]]);
  expect(rig.profileCalls).toEqual([]);
  expect(rig.service.view()?.profile).toBe(PermissionProfile.bypass);
});

it("set_profile_keeps_pending_request", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.ask });
  await rig.untilTurnStarted();
  rig.emit(permissionEvent("req-pending", "make build"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await rig.service.setProfile(PermissionProfile.unattended);

  expect(rig.service.view()?.permissions).toHaveLength(1);
  expect(rig.answers).toEqual([]);
});

it("allowlisted_command_auto_allowed_in_ask", async () => {
  const rig = await openModeRig({
    profile: PermissionProfile.ask,
    allowlist: [{ kind: "command", prefix: "npm test" }],
  });
  await rig.untilTurnStarted();

  rig.emit(permissionEvent("req-listed", "npm test --watch"));
  await settled(() => {
    expect(rig.answers).toHaveLength(1);
  });

  expect(rig.answers).toEqual([["req-listed", EXEC_ALLOW_ONCE]]);
});

it("non_listed_command_stays_pending_in_ask", async () => {
  const rig = await openModeRig({
    profile: PermissionProfile.ask,
    allowlist: [{ kind: "command", prefix: "npm test" }],
  });
  await rig.untilTurnStarted();

  rig.emit(permissionEvent("req-unlisted", "npm publish"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  expect(rig.answers).toEqual([]);
});

it("allowlist_overrides_engine_deny", async () => {
  const outside = await mkdtemp(join(tmpdir(), "codeweave-modes-out-"));
  tempDirs.push(outside);
  for (const profile of [
    PermissionProfile.unattended,
    PermissionProfile.acceptEdits,
  ]) {
    const rig = await openModeRig({
      profile,
      allowlist: [{ kind: "command", prefix: "rm -rf" }],
    });
    await rig.untilTurnStarted();

    rig.emit(permissionEvent(`req-outside-${profile}`, `rm -rf ${outside}`));
    await settled(() => {
      expect(rig.answers, profile).toHaveLength(1);
    });

    expect(rig.answers, profile).toEqual([
      [`req-outside-${profile}`, EXEC_ALLOW_ONCE],
    ]);
  }
});

it("plan_ignores_allowlist", async () => {
  const rig = await openModeRig({
    profile: PermissionProfile.plan,
    allowlist: [{ kind: "command", prefix: "npm test" }],
  });
  await rig.untilTurnStarted();

  rig.emit(permissionEvent("req-plan", "npm test"));
  await settled(() => {
    expect(rig.answers.length).toBeGreaterThan(0);
  });

  expect(rig.answers).toEqual([["req-plan", EXEC_REJECT_ONCE]]);
});

it("folder_rules_match_realpath", async () => {
  const real = await realpath(
    await mkdtemp(join(tmpdir(), "codeweave-modes-real-")),
  );
  tempDirs.push(real);
  const alias = `${real}-alias`;
  await symlink(real, alias, "dir");
  tempDirs.push(alias);
  const rig = await openModeRig({
    profile: PermissionProfile.ask,
    cwd: alias,
    folderAllowlists: { [real]: [{ kind: "command", prefix: "npm test" }] },
  });
  await rig.untilTurnStarted();

  rig.emit(permissionEvent("req-folder", "npm test"));
  await settled(() => {
    expect(rig.answers).toHaveLength(1);
  });

  expect(rig.answers).toEqual([["req-folder", EXEC_ALLOW_ONCE]]);
});

it("answer_allow_once_picks_the_allow_option", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.ask });
  await rig.untilTurnStarted();
  rig.emit(permissionEvent("req-manual", "make build"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await rig.service.answerAllowOnce("req-manual");

  expect(rig.answers).toEqual([["req-manual", EXEC_ALLOW_ONCE]]);
});

it("answer_allow_once_without_option_conflicts", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.ask });
  await rig.untilTurnStarted();
  rig.emit(permissionEvent("req-no-allow", "make build", REJECT_ONLY_OPTIONS));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await expect(rig.service.answerAllowOnce("req-no-allow")).rejects.toThrow(
    "allow-once",
  );
});

it("permission_view_hides_native_allow_always", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.ask });
  await rig.untilTurnStarted();
  rig.emit(permissionEvent("req-options", "make build"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  rig.emit(enterModeEvent("req-mode"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(2);
  });

  const [exec, mode] = rig.service.view()?.permissions ?? [];
  expect(exec?.options.map((option) => option.kind)).toEqual([
    "allow_once",
    "reject_once",
  ]);
  expect(mode?.options.map((option) => option.kind)).toEqual([
    "allow_once",
    "allow_always",
    "reject_once",
  ]);
  expect(rig.answers).toEqual([]);
});

it("plan_request_view_shows_only_reject_options", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.plan });
  await rig.untilTurnStarted();
  rig.emit(switchModeEvent("req-plan-view"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  const request = rig.service.view()?.permissions[0];

  expect(request?.options.map((option) => option.kind)).toEqual([
    "reject_once",
  ]);
  expect(request?.options.map((option) => option.optionId)).toEqual([
    "keep-planning",
  ]);
});

it("permission_answer_rejects_hidden_exit_plan_option", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.plan });
  await rig.untilTurnStarted();
  rig.emit(switchModeEvent("req-hidden-plan"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await expect(
    rig.service.answerPermission("req-hidden-plan", EXIT_PLAN_BYPASS),
  ).rejects.toThrow("does not offer that option");
  expect(rig.answers).toEqual([]);
});

it("permission_answer_rejects_hidden_allow_always", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.ask });
  await rig.untilTurnStarted();
  rig.emit(permissionEvent("req-hidden-always", "make build"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  await expect(
    rig.service.answerPermission("req-hidden-always", EXEC_ALLOW_ALWAYS),
  ).rejects.toThrow("does not offer that option");
  expect(rig.answers).toEqual([]);
});

it("answer_permission_hidden_option_is_validation_error", async () => {
  const rig = await openModeRig({ profile: PermissionProfile.plan });
  await rig.untilTurnStarted();
  rig.emit(switchModeEvent("req-hidden-validation"));
  await settled(() => {
    expect(rig.service.view()?.permissions).toHaveLength(1);
  });

  let caught: unknown = null;
  try {
    await rig.service.answerPermission(
      "req-hidden-validation",
      EXIT_PLAN_BYPASS,
    );
  } catch (error: unknown) {
    caught = error;
  }

  expect(caught).toMatchObject({ code: IpcErrorCode.VALIDATION });
  expect(rig.answers).toEqual([]);
});

it("exit_plan_request_waits_for_user_in_plan_ask_accept_edits", async () => {
  for (const profile of [
    PermissionProfile.plan,
    PermissionProfile.ask,
    PermissionProfile.acceptEdits,
  ]) {
    const rig = await openModeRig({ profile });
    await rig.untilTurnStarted();
    rig.emit(switchModeEvent(`req-wait-${profile}`));
    await settled(() => {
      expect(rig.service.view()?.permissions).toHaveLength(1);
    });

    expect(rig.answers, profile).toEqual([]);
  }
});

it("enter_plan_request_auto_allowed_in_unattended_and_bypass", async () => {
  for (const profile of [
    PermissionProfile.unattended,
    PermissionProfile.bypass,
  ]) {
    const rig = await openModeRig({ profile });
    await rig.untilTurnStarted();
    rig.emit(enterModeEvent(`req-enter-${profile}`));
    await settled(() => {
      expect(rig.answers, profile).toEqual([
        [`req-enter-${profile}`, EXEC_ALLOW_ONCE],
      ]);
    });

    expect(rig.service.view()?.permissions, profile).toEqual([]);
  }
});

function promptHandle(
  spec: AgentStartSpec,
  events: readonly AgentEvent[],
  profileCalls: PermissionProfile[],
): AgentHandle {
  const listeners = new Set<(event: AgentEvent) => void>();
  return {
    accountId: spec.account.id,
    nativeSessionId: null,
    resumed: false,
    runId: spec.runId,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    prompt: () => {
      for (const event of events) {
        listeners.forEach((listener) => {
          listener(event);
        });
      }
      return Promise.resolve();
    },
    answerPermission: () => undefined,
    setProfile: (profile) => {
      profileCalls.push(profile);
      return Promise.resolve();
    },
    cancel: () => Promise.resolve(),
    stop: () => Promise.resolve({ ok: true }),
  };
}

interface LaunchGateRig {
  readonly service: SessionService;
  readonly cwd: string;
  readonly specs: AgentStartSpec[];
  readonly profileCallsOf: (
    accountId: string,
  ) => readonly PermissionProfile[] | undefined;
  readonly untilRelaunchStarted: () => Promise<undefined>;
  readonly releaseRelaunch: () => void;
}

async function openLaunchGateRig(): Promise<LaunchGateRig> {
  const userData = await mkdtemp(join(tmpdir(), "codeweave-launch-user-"));
  const cwd = await mkdtemp(join(tmpdir(), "codeweave-launch-cwd-"));
  tempDirs.push(userData, cwd);
  const store = createJsonStore(userData);
  await store.writeAccounts([ACCOUNT, ACCOUNT_B]);
  const specs: AgentStartSpec[] = [];
  const profileCalls = new Map<string, PermissionProfile[]>();
  const gate = Promise.withResolvers<undefined>();
  const relaunchStarted = Promise.withResolvers<undefined>();
  const adapter: AgentAdapter = {
    start: async (spec) => {
      specs.push(spec);
      const calls = profileCalls.get(spec.account.id) ?? [];
      profileCalls.set(spec.account.id, calls);
      if (spec.account.id === ACCOUNT_B.id) {
        relaunchStarted.resolve(undefined);
        await gate.promise;
      }
      const events = spec.account.id === ACCOUNT.id ? [RATE_LIMITED] : [];
      return { ok: true, handle: promptHandle(spec, events, calls) };
    },
  };
  const service = serviceOn(
    store,
    adapter,
    (dir) => Promise.resolve({ isRepo: false, cwd: dir }),
    fakeAttachmentStore(),
  );
  services.push(service);
  return {
    service,
    cwd,
    specs,
    profileCallsOf: (accountId) => profileCalls.get(accountId),
    untilRelaunchStarted: () => relaunchStarted.promise,
    releaseRelaunch: () => {
      gate.resolve(undefined);
    },
  };
}

it("launching_handle_gets_profile_switched_during_start", async () => {
  const rig = await openLaunchGateRig();
  await rig.service.start({
    cwd: rig.cwd,
    profile: PermissionProfile.bypass,
  });

  await rig.service.prompt("go");
  await rig.untilRelaunchStarted();
  await rig.service.setProfile(PermissionProfile.ask);
  rig.releaseRelaunch();
  await settled(() => {
    expect(rig.profileCallsOf(ACCOUNT_B.id)).toEqual([PermissionProfile.ask]);
  });

  expect(rig.specs.map((spec) => spec.profile)).toEqual([
    PermissionProfile.bypass,
    PermissionProfile.bypass,
  ]);
  expect(rig.service.view()?.profile).toBe(PermissionProfile.ask);
});

it("set_profile_rolls_back_when_native_mode_fails", async () => {
  const rig = await openModeRig({
    profile: PermissionProfile.ask,
    failProfiles: [PermissionProfile.acceptEdits],
  });
  await rig.untilTurnStarted();

  await expect(
    rig.service.setProfile(PermissionProfile.acceptEdits),
  ).rejects.toThrow("cannot switch to accept-edits");

  expect(rig.service.view()?.profile).toBe(PermissionProfile.ask);
  expect(rig.profileCalls).toEqual([
    PermissionProfile.acceptEdits,
    PermissionProfile.ask,
  ]);
});

it("auto_answer_waits_for_recorder_started_snapshot", async () => {
  const gate = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const snapshots = createPreWriteSnapshots({
    readSnapshot: async () => {
      started.resolve(undefined);
      await gate.promise;
      return { snapshot: { kind: "text", text: "before" } };
    },
  });
  const rig = await openRig(undefined, snapshots);
  await rig.service.start({
    cwd: rig.cwd,
    profile: PermissionProfile.unattended,
  });
  void rig.service.prompt("go");
  await rig.untilPrompted();
  const sessionId = rig.service.view()?.id ?? "";
  const path = join(rig.cwd, "notes.txt");
  const recorderCapture = snapshots.capture(sessionId, "t-recorder", [
    { path, key: path },
  ]);
  await started.promise;

  rig.emit({ ...snapshotRequest(rig.cwd), toolCallId: "t-recorder" });
  rig.releaseWorktree();
  await settled(() => {
    expect(snapshotRequestVisible(rig)).toBe(true);
  });
  expect(snapshotAnswered(rig)).toBe(false);

  gate.resolve(undefined);
  await recorderCapture;
  await settled(() => {
    expect(snapshotAnswered(rig)).toBe(true);
  });
  rig.finishTurn();
});
