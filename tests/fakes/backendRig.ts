import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "vitest";

import {
  startBackend,
  type Backend,
  type BackendDeps,
} from "../../src/backend/startup";
import {
  PROBE_INTERVAL_MS,
  PROBE_RUN_ID_PREFIX,
} from "../../src/backend/constants";
import type { LockKeyResolver } from "../../src/backend/locks";
import { createConsoleLoginProbe } from "../../src/backend/opencode/consoleLogin";
import { OpencodeGeneration } from "../../src/backend/opencode/constants";
import { createConsoleUsageProbe } from "../../src/backend/opencode/consoleUsage";
import { createJsonStore, type JsonStore } from "../../src/backend/storage";
import type {
  Contained,
  ProcessContainer,
  SpawnSpec,
  StopResult,
} from "../../src/backend/process/container";
import {
  ProviderId,
  type Account,
  type WorktreeState,
} from "../../src/domain/types";
import { SessionViewSchema, type SessionView } from "../../src/shared/views";
import type {
  EventName,
  ParamsMap,
  RequestMethod,
  ResultMap,
} from "../../src/shared/protocol";

import {
  RIG_ADAPTER_ENTRY,
  RIG_EXEC_PATH,
  ScriptedAcpContainer,
  type FakeAcpAgent,
  type FakeAcpConfig,
  type ScriptStep,
} from "./fakeAcpAgent";
import { DEFAULT_USAGE_MARKDOWN } from "./fakeClaudeUsage";
import {
  AGY_RIG_EXECUTABLE,
  ScriptedAgyContainer,
  type UsageScript,
} from "./fakeAgy";
import {
  CODEX_RIG_EXECUTABLE,
  ScriptedCodexContainer,
  type FakeCodexConfig,
} from "./fakeCodexAppServer";
import {
  OPENCODE_RIG_EXECUTABLE,
  ScriptedOpencodeContainer,
  type FakeOpencodeConfig,
} from "./fakeOpencodeServer";
import {
  ScriptedOpencodeV2Container,
  type FakeOpencodeV2Config,
} from "./fakeOpencodeV2Server";
import { unsupportedLaunch } from "./fakeContainer";
import { createFakeAuthCli, type FakeAuthCli } from "./fakeOpencodeAuth";
import { createFakeVault, type FakeVault } from "./fakeVault";
import { resolvePathLockKey } from "./rigProcesses";
import type { ScheduledTask } from "./rotationHarness";
import { settled } from "./settle";

export const RIG_NOW_MS = 1_700_000_000_000;
export const RIG_NOW_SECONDS = 1_700_000_000;
export const RIG_CLAUDE_PATH = "/usr/bin/claude";
export const RIG_CODEX_PATH = CODEX_RIG_EXECUTABLE;
export const RIG_AGY_PATH = AGY_RIG_EXECUTABLE;
export const RIG_OPENCODE_PATH = OPENCODE_RIG_EXECUTABLE;
export const RIG_OPENCODE_ALT_PATH = "/opt/other/opencode";

export const ACCOUNT_A: Account = {
  id: "acc-a",
  provider: "claude",
  label: "A",
  configDir: "/cfg/a",
  order: 0,
};
export const ACCOUNT_B: Account = {
  id: "acc-b",
  provider: "claude",
  label: "B",
  configDir: "/cfg/b",
  order: 1,
};
export const ACCOUNT_CODEX_A: Account = {
  id: "codex-a",
  provider: "codex",
  label: "Codex A",
  configDir: "/cfg/codex-a",
  order: 0,
};
export const ACCOUNT_CODEX_B: Account = {
  id: "codex-b",
  provider: "codex",
  label: "Codex B",
  configDir: "/cfg/codex-b",
  order: 1,
};
export const ACCOUNT_CLAUDE_C: Account = {
  id: "claude-c",
  provider: "claude",
  label: "Claude C",
  configDir: "/cfg/claude-c",
  order: 2,
};

export interface RecordedBroadcast {
  readonly event: string;
  readonly payload: unknown;
}

export interface BackendRigOptions {
  readonly userData?: string;
  readonly homeDir?: string;
  readonly accounts?: readonly Account[];
  readonly containerError?: Error;
  readonly stopResults?: ConstructorParameters<typeof ScriptedAcpContainer>[0];
  readonly platform?: NodeJS.Platform;
  readonly worktreeGate?: Promise<void>;
  readonly spawnGate?: Promise<void>;
  readonly worktree?: WorktreeState;
  readonly inspectWorktree?: BackendDeps["inspectWorktree"];
  readonly resolveExecutable?: BackendDeps["resolveExecutable"];
  readonly agyUsage?: readonly UsageScript[];
  readonly agyExecutables?: readonly string[];
  readonly probeConfig?: FakeCodexConfig;
  readonly probeConfigByHome?: Readonly<Record<string, FakeCodexConfig>>;
  readonly now?: () => number;
  readonly parentEnv?: NodeJS.ProcessEnv;
  readonly opencodeConfig?: FakeOpencodeConfig;
  readonly opencodeV2Config?: FakeOpencodeV2Config;
  readonly opencodeV2?: boolean;
  readonly catalogProbeTimeoutMs?: number;
  readonly resolveLockKey?: LockKeyResolver;
  readonly backendLockKeys?: true;
  readonly opencodeGeneration?: BackendDeps["opencodeGeneration"];
  readonly vault?: FakeVault;
  readonly authCli?: FakeAuthCli;
  readonly consoleLoginTimeoutMs?: number;
  readonly postUpdaterConfig?: BackendDeps["postUpdaterConfig"];
  readonly probeStopResults?: ConstructorParameters<
    typeof ScriptedCodexContainer
  >[0];
  readonly claudeProbeStopResults?: ConstructorParameters<
    typeof ScriptedAcpContainer
  >[0];
  readonly claudeProbeConfig?: FakeAcpConfig;
  readonly claudeConfig?: FakeAcpConfig;
  readonly codexConfig?: FakeCodexConfig;
  readonly claudeProbeText?: string;
  readonly claudeProbeScripts?: readonly (readonly ScriptStep[])[];
  readonly probeStopResultsByHome?: Readonly<
    Record<string, readonly StopResult[]>
  >;
  readonly codexStopResultsByHome?: Readonly<
    Record<string, readonly StopResult[]>
  >;
  readonly startToolServer?: BackendDeps["startToolServer"];
  readonly resolveGh?: BackendDeps["resolveGh"];
}

export interface ProbeStats {
  alive: number;
  peak: number;
}

export interface BackendRig {
  readonly backend: Backend;
  readonly container: ScriptedAcpContainer;
  readonly codexContainer: ScriptedCodexContainer;
  readonly opencodeContainer: ScriptedOpencodeContainer;
  readonly opencodeV2Container: ScriptedOpencodeV2Container;
  readonly agyContainer: ScriptedAgyContainer;
  readonly probeContainer: ScriptedCodexContainer;
  readonly claudeProbeContainer: ScriptedAcpContainer;
  readonly probeTasks: ScheduledTask[];
  readonly probeStats: ProbeStats;
  readonly store: JsonStore;
  readonly vault: FakeVault;
  readonly authCli: FakeAuthCli;
  readonly userData: string;
  readonly homeDir: string;
  readonly cwd: string;
  readonly order: string[];
  readonly sweeps: (readonly string[])[];
  readonly instanceIds: string[];
  readonly broadcasts: RecordedBroadcast[];
  readonly scheduled: ScheduledTask[];
  readonly contained: Contained[];
  call<M extends RequestMethod>(
    method: M,
    params: ParamsMap[M],
  ): Promise<ResultMap[M]>;
  broadcastsOf(event: EventName): unknown[];
  session(): Promise<SessionView>;
  dispose(): Promise<void>;
}

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export async function removeBackendRigDirs(): Promise<void> {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
}

async function spawnProbe(
  probe: ProcessContainer,
  stats: ProbeStats,
  spec: SpawnSpec,
): Promise<Contained> {
  const contained = await probe.spawn(spec);
  stats.alive += 1;
  stats.peak = Math.max(stats.peak, stats.alive);
  return {
    pid: contained.pid,
    runId: contained.runId,
    stdin: contained.stdin,
    stdout: contained.stdout,
    stderr: contained.stderr,
    isEmpty: () => contained.isEmpty(),
    onExit: (listener) => {
      contained.onExit(listener);
    },
    stop: async (graceMs) => {
      const result = await contained.stop(graceMs);
      stats.alive -= 1;
      return result;
    },
  };
}

function isAgyCommand(
  spec: SpawnSpec,
  agyCommands: readonly string[],
): boolean {
  return spec.command === RIG_AGY_PATH || agyCommands.includes(spec.command);
}

function targetOf(
  spec: SpawnSpec,
  containers: Pick<AgentContainers, "claude" | "codex" | "opencode" | "agy">,
  agyCommands: readonly string[],
): ProcessContainer {
  if (isAgyCommand(spec, agyCommands)) {
    return containers.agy;
  }
  switch (spec.command) {
    case RIG_CODEX_PATH:
      return containers.codex;
    case RIG_OPENCODE_PATH:
    case RIG_OPENCODE_ALT_PATH:
      return containers.opencode;
    default:
      return containers.claude;
  }
}

function recordingContainer(
  claude: ScriptedAcpContainer,
  others: Pick<AgentContainers, "codex" | "opencode" | "agy">,
  probe: {
    container: ScriptedCodexContainer;
    claudeContainer: ScriptedAcpContainer;
    stats: ProbeStats;
  },
  rig: Pick<BackendRig, "order" | "sweeps" | "contained">,
  agyCommands: readonly string[],
  spawnGate?: Promise<void>,
): ProcessContainer {
  return {
    kind: claude.kind,
    launch: unsupportedLaunch,
    async spawn(spec: SpawnSpec): Promise<Contained> {
      if (spec.runId.startsWith(PROBE_RUN_ID_PREFIX)) {
        if (isAgyCommand(spec, agyCommands)) {
          return others.agy.spawn(spec);
        }
        return spawnProbe(
          spec.command === RIG_EXEC_PATH
            ? probe.claudeContainer
            : probe.container,
          probe.stats,
          spec,
        );
      }
      rig.order.push(`spawn:${spec.runId}`);
      await spawnGate;
      const target = targetOf(spec, { claude, ...others }, agyCommands);
      const contained = await target.spawn(spec);
      rig.contained.push(contained);
      return {
        pid: contained.pid,
        runId: contained.runId,
        stdin: contained.stdin,
        stdout: contained.stdout,
        stderr: contained.stderr,
        isEmpty: () => contained.isEmpty(),
        onExit: (listener) => {
          contained.onExit(listener);
        },
        stop: async (graceMs) => {
          const result = await contained.stop(graceMs);
          rig.order.push(`stop-confirmed:${contained.runId}`);
          return result;
        },
      };
    },
    sweepOrphans(stale: readonly string[]): Promise<number> {
      rig.sweeps.push(stale);
      return claude.sweepOrphans();
    },
  };
}

function scheduler(
  scheduled: ScheduledTask[],
  probeTasks: ScheduledTask[],
): (at: number, run: () => void) => () => void {
  return (at, run) => {
    const task: ScheduledTask = { at, run, cancelled: false };
    (at === RIG_NOW_MS + PROBE_INTERVAL_MS ? probeTasks : scheduled).push(task);
    return () => {
      task.cancelled = true;
    };
  };
}

function runIds(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `run-${String(counter)}`;
  };
}

interface RigLog {
  readonly order: string[];
  readonly sweeps: (readonly string[])[];
  readonly contained: Contained[];
  readonly broadcasts: RecordedBroadcast[];
  readonly scheduled: ScheduledTask[];
  readonly probeTasks: ScheduledTask[];
  readonly probeStats: ProbeStats;
  readonly instanceIds: string[];
}

interface AgentContainers {
  readonly claude: ScriptedAcpContainer;
  readonly codex: ScriptedCodexContainer;
  readonly opencode: ProcessContainer;
  readonly agy: ScriptedAgyContainer;
  readonly probe: ScriptedCodexContainer;
  readonly claudeProbe: ScriptedAcpContainer;
}

function rigDeps(
  options: BackendRigOptions,
  authCli: FakeAuthCli,
  userData: string,
  homeDir: string,
  vault: FakeVault,
  containers: AgentContainers,
  log: RigLog,
): BackendDeps {
  return {
    args: { userData, testAgentEnv: null },
    vault,
    broadcast: (event, payload) => {
      log.broadcasts.push({ event, payload });
    },
    createContainer: (instanceId) => {
      log.instanceIds.push(instanceId);
      return options.containerError === undefined
        ? Promise.resolve(
            recordingContainer(
              containers.claude,
              containers,
              {
                container: containers.probe,
                claudeContainer: containers.claudeProbe,
                stats: log.probeStats,
              },
              log,
              options.agyExecutables ?? [],
              options.spawnGate,
            ),
          )
        : Promise.reject(options.containerError);
    },
    execPath: RIG_EXEC_PATH,
    adapterEntry: RIG_ADAPTER_ENTRY,
    parentEnv: options.parentEnv ?? { PATH: "/usr/bin" },
    homeDir,
    platform: options.platform ?? "linux",
    now: options.now ?? (() => RIG_NOW_MS),
    opencodeConsoleLogin: createConsoleLoginProbe({
      exec: authCli.exec,
      platform: options.platform ?? "linux",
      ...(options.consoleLoginTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.consoleLoginTimeoutMs }),
    }),
    opencodeConsoleUsage: createConsoleUsageProbe({
      exec: authCli.exec,
      platform: options.platform ?? "linux",
      ...(options.consoleLoginTimeoutMs === undefined
        ? {}
        : { timeoutMs: options.consoleLoginTimeoutMs }),
    }),
    opencodeGeneration:
      options.opencodeGeneration ??
      (() =>
        Promise.resolve(
          options.opencodeV2 === true
            ? OpencodeGeneration.v2
            : OpencodeGeneration.v1,
        )),
    ...(options.postUpdaterConfig === undefined
      ? {}
      : { postUpdaterConfig: options.postUpdaterConfig }),
    ...(options.startToolServer === undefined
      ? {}
      : { startToolServer: options.startToolServer }),
    ...(options.resolveGh === undefined
      ? {}
      : { resolveGh: options.resolveGh }),
    ...(options.catalogProbeTimeoutMs === undefined
      ? {}
      : { catalogProbeTimeoutMs: options.catalogProbeTimeoutMs }),
    ...(options.backendLockKeys === true
      ? {}
      : { resolveLockKey: options.resolveLockKey ?? resolvePathLockKey }),
    schedule: scheduler(log.scheduled, log.probeTasks),
    newRunId: runIds(),
    resolveExecutable:
      options.resolveExecutable ??
      ((provider) => {
        switch (provider) {
          case ProviderId.codex:
            return RIG_CODEX_PATH;
          case ProviderId.opencode:
            return RIG_OPENCODE_PATH;
          case ProviderId.gemini:
            return RIG_AGY_PATH;
          default:
            return RIG_CLAUDE_PATH;
        }
      }),
    inspectWorktree:
      options.inspectWorktree ??
      (async (dir) => {
        await options.worktreeGate;
        return options.worktree ?? { isRepo: false, cwd: dir };
      }),
  };
}

export async function createBackendRig(
  options: BackendRigOptions = {},
): Promise<BackendRig> {
  const userData = options.userData ?? (await tempDir("codeweave-user-"));
  const cwd = await tempDir("codeweave-cwd-");
  const homeDir =
    options.homeDir ?? (await realpath(await tempDir("codeweave-home-")));
  await mkdir(userData, { recursive: true });
  const store = createJsonStore(userData);
  if (options.accounts !== undefined) {
    await store.writeAccounts(options.accounts);
  }
  const container = new ScriptedAcpContainer(options.stopResults);
  Object.assign(container.config, options.claudeConfig);
  const codexContainer = new ScriptedCodexContainer();
  Object.assign(codexContainer.config, options.codexConfig);
  const opencodeContainer = new ScriptedOpencodeContainer([]);
  Object.assign(opencodeContainer.config, options.opencodeConfig);
  const opencodeV2Container = new ScriptedOpencodeV2Container([]);
  Object.assign(opencodeV2Container.config, options.opencodeV2Config);
  const agyContainer = new ScriptedAgyContainer();
  for (const script of options.agyUsage ?? []) {
    agyContainer.scriptUsage(script);
  }
  const claudeProbeContainer = new ScriptedAcpContainer(
    options.claudeProbeStopResults,
  );
  claudeProbeContainer.defaultScript = [
    { type: "text", text: options.claudeProbeText ?? DEFAULT_USAGE_MARKDOWN },
    { type: "end", stopReason: "end_turn" },
  ];
  Object.assign(claudeProbeContainer.config, options.claudeProbeConfig);
  for (const steps of options.claudeProbeScripts ?? []) {
    claudeProbeContainer.scriptNext(steps);
  }
  const probeContainer = new ScriptedCodexContainer(options.probeStopResults);
  for (const [home, results] of Object.entries(
    options.probeStopResultsByHome ?? {},
  )) {
    probeContainer.stopResultsByHome.set(home, [...results]);
  }
  for (const [home, results] of Object.entries(
    options.codexStopResultsByHome ?? {},
  )) {
    codexContainer.stopResultsByHome.set(home, [...results]);
  }
  Object.assign(probeContainer.config, options.probeConfig);
  for (const [home, config] of Object.entries(
    options.probeConfigByHome ?? {},
  )) {
    probeContainer.configByHome.set(home, config);
  }
  const broadcasts: RecordedBroadcast[] = [];
  const scheduled: ScheduledTask[] = [];
  const probeTasks: ScheduledTask[] = [];
  const probeStats: ProbeStats = { alive: 0, peak: 0 };
  const instanceIds: string[] = [];
  const parts = {
    order: [] as string[],
    sweeps: [] as (readonly string[])[],
    contained: [] as Contained[],
  };
  const vault = options.vault ?? createFakeVault();
  const authCli = options.authCli ?? createFakeAuthCli();
  const backend = await startBackend(
    rigDeps(
      options,
      authCli,
      userData,
      homeDir,
      vault,
      {
        claude: container,
        codex: codexContainer,
        opencode:
          options.opencodeV2 === true ? opencodeV2Container : opencodeContainer,
        agy: agyContainer,
        probe: probeContainer,
        claudeProbe: claudeProbeContainer,
      },
      {
        ...parts,
        broadcasts,
        scheduled,
        probeTasks,
        probeStats,
        instanceIds,
      },
    ),
  );
  const call = async <M extends RequestMethod>(
    method: M,
    params: ParamsMap[M],
  ): Promise<ResultMap[M]> => backend.handlers[method](params);
  return {
    backend,
    container,
    codexContainer,
    opencodeContainer,
    opencodeV2Container,
    agyContainer,
    probeContainer,
    claudeProbeContainer,
    probeStats,
    probeTasks,
    store,
    vault,
    authCli,
    userData,
    homeDir,
    cwd,
    ...parts,
    instanceIds,
    broadcasts,
    scheduled,
    call,
    broadcastsOf: (event) =>
      broadcasts
        .filter((entry) => entry.event === event)
        .map((entry) => entry.payload),
    session: async () => {
      const { sessions } = await call("sessions/snapshot", {});
      const session = sessions.at(-1);
      if (session === undefined) {
        throw new Error("no session in snapshot");
      }
      return SessionViewSchema.parse(session);
    },
    dispose: () => backend.shutdown(),
  };
}

const openRigs: BackendRig[] = [];

export async function openRig(
  options: BackendRigOptions = { accounts: [ACCOUNT_A, ACCOUNT_B] },
): Promise<BackendRig> {
  const rig = await createBackendRig(options);
  openRigs.push(rig);
  return rig;
}

export async function closeRigs(): Promise<void> {
  const rigs = openRigs.splice(0);
  await Promise.all(rigs.map((rig) => rig.dispose()));
  await Promise.allSettled(
    rigs.flatMap((rig) =>
      [
        ...rig.opencodeContainer.servers,
        ...rig.opencodeV2Container.servers,
      ].map((server) => server.close()),
    ),
  );
  await removeBackendRigDirs();
}

export function startParams(
  rig: BackendRig,
  profile?: ParamsMap["session/start"]["profile"],
): ParamsMap["session/start"] {
  return profile === undefined ? { cwd: rig.cwd } : { cwd: rig.cwd, profile };
}

export function agentOf(rig: BackendRig, index = 0): FakeAcpAgent {
  const agent = rig.container.agents[index];
  if (agent === undefined) {
    throw new Error(`agent ${String(index)} was not spawned`);
  }
  return agent;
}

export function probeAgentsOf(rig: BackendRig): readonly FakeAcpAgent[] {
  return rig.claudeProbeContainer.agents;
}

export async function turnEnded(rig: BackendRig): Promise<void> {
  await settled(async () => {
    const view = await rig.session();
    expect(view.turnInFlight).toBe(false);
    expect(view.lastTurn).not.toBeNull();
  });
}
