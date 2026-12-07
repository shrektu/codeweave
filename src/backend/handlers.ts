import type { PermissionProfile, WorktreeState } from "../domain/types";
import { AllowScope } from "../domain/permissionAllowlist";
import { SWITCH_LOG_SNAPSHOT_LIMIT } from "../shared/constants";
import {
  IpcError,
  IpcErrorCode,
  PERMISSION_TARGET_MESSAGE,
  type ParamsMap,
} from "../shared/protocol";
import type { SessionView } from "../shared/views";

import { createAccountsService, type AccountsService } from "./accountsService";
import type { ConnectionRegistry } from "./connections";
import { createAgent, deleteAgent, saveAgent } from "./agents";
import type { AttachmentStore } from "./attachmentStore";
import type { CheckpointStore } from "./checkpointStore";
import { FLOW_RUNNING_MESSAGE } from "./constants";
import { createDefinitionRoots } from "./definitionLibrary";
import { isDirectoryOrThrow } from "./directory";
import { createEditRevertService } from "./editRevert";
import type { EditedFilesTracker } from "./editedFiles";
import type { FileCompletion } from "./fileCompletion";
import { listFlows, saveFlow } from "./flows";
import type { FlowRunService } from "./flowRuns";
import type { IpcHandlers } from "./ipcServer";
import { KeyedMutex } from "./keyedMutex";
import type { LimitProbeService } from "./limitProbe";
import type { ModelCatalogService } from "./opencode/catalog";
import type { OrchestratorService } from "./orchestrator/service";
import { protectedPaths } from "./protectedPaths";
import { createRewindService } from "./rewind";
import type { KeyStore } from "./secrets/keyStore";
import type { SecretVault } from "./secrets/vault";
import type { ContainerStatus, SessionService, StartOptions } from "./session";
import type { SessionPool } from "./sessionPool";
import { buildResumeSeed, type SessionHistory } from "./sessionHistory";
import type { SessionWorktrees } from "./sessionWorktrees";
import {
  createSettingsService,
  type PostUpdaterConfig,
} from "./settingsService";
import type { SlashCommandLibrary } from "./slashCommands";
import type { JsonStore } from "./storage";
import type { TerminalService } from "./terminal/service";

export interface HandlerDeps {
  store: JsonStore;
  keyStore: KeyStore;
  vault: SecretVault;
  userData: string;
  homeDir: string;
  broadcast: ConnectionRegistry["broadcast"];
  sessions: SessionPool;
  history: SessionHistory;
  inspectWorktree: (cwd: string) => Promise<WorktreeState>;
  flowRuns: FlowRunService;
  orchestrator: OrchestratorService;
  probes: LimitProbeService;
  catalog: ModelCatalogService;
  containerStatus: ContainerStatus;
  terminals: TerminalService;
  postUpdaterConfig: PostUpdaterConfig;
  editedFiles: EditedFilesTracker;
  checkpoints: CheckpointStore;
  attachments: AttachmentStore;
  files: FileCompletion;
  commands: SlashCommandLibrary;
  worktrees: SessionWorktrees;
}

const SESSION_NOT_FOUND_MESSAGE = "Session not found";
const SESSION_FOLDER_MISSING_PREFIX = "The session folder no longer exists: ";
const RESUME_CONFLICT_MESSAGE = "The session is already open";
const ARCHIVE_LIVE_MESSAGE = "Cannot archive a live session";
const ORCHESTRATE_WORKTREE_MESSAGE =
  "A worktree is not available with Orchestrate";
const WORKTREE_FOLDER_MESSAGE = "A worktree needs a project folder";

function requireMain(sessions: SessionPool, sessionId: string): SessionService {
  const service = sessions.main(sessionId);
  if (service === null) {
    throw new IpcError(IpcErrorCode.NOT_FOUND, SESSION_NOT_FOUND_MESSAGE);
  }
  return service;
}

interface PermissionTarget {
  readonly cwd: string | null;
  canAllowOnce(requestId: string): void;
  answerAllowOnce(requestId: string): Promise<void>;
  approvePlan(requestId: string, profile: PermissionProfile): Promise<void>;
}

function currentView(service: SessionService): SessionView {
  const view = service.view();
  if (view === null) {
    throw new IpcError(IpcErrorCode.NOT_FOUND, SESSION_NOT_FOUND_MESSAGE);
  }
  return view;
}

function publishAccounts(accounts: AccountsService): void {
  accounts.publish().catch((error: unknown) => {
    console.error("failed to publish accounts", error);
  });
}

export function createHandlers({
  store,
  keyStore,
  vault,
  userData,
  homeDir,
  broadcast,
  sessions,
  history,
  inspectWorktree,
  flowRuns,
  orchestrator,
  probes,
  catalog,
  containerStatus,
  terminals,
  postUpdaterConfig,
  editedFiles,
  checkpoints,
  attachments,
  files,
  commands,
  worktrees,
}: HandlerDeps): IpcHandlers {
  const accounts = createAccountsService({
    store,
    keyStore,
    userData,
    broadcast,
    runtimeOf: (id) => sessions.runtimeOf(id),
    limitOf: (id) => probes.limitOf(id),
    availabilityOf: (account) => probes.availabilityOf(account),
    isInUse: (id) => sessions.isInUse(id),
  });
  sessions.onRuntimeChanged(() => {
    publishAccounts(accounts);
  });
  probes.onChanged(() => {
    publishAccounts(accounts);
  });
  const synced = async <T>(mutation: Promise<T>): Promise<T> => {
    const result = await mutation;
    sessions.setAccounts(await store.readAccounts());
    return result;
  };
  const probed = async <T>(mutation: Promise<T>): Promise<T> => {
    const result = await synced(mutation);
    probes.trigger();
    return result;
  };
  const settings = createSettingsService({
    store,
    broadcast,
    postUpdaterConfig,
    homeDir,
  });
  const recorded = async <T>(folder: string, use: Promise<T>): Promise<T> => {
    const result = await use;
    await settings.recordFolder(folder).catch((error: unknown) => {
      console.error("recording recent folder failed", error);
    });
    return result;
  };
  const definitionRoots = createDefinitionRoots({ store, userData });
  const startPlainMain = async (
    params: ParamsMap["session/start"],
    options?: StartOptions,
  ): Promise<SessionView> => {
    const settling = sessions.settleEnded();
    if (settling !== null) {
      await settling;
    }
    const service = sessions.createMain();
    try {
      return await service.start(params, options);
    } catch (error) {
      await sessions.discardMain(service);
      throw error;
    }
  };
  const retargetTerminal = (cwd: string): Promise<void> =>
    terminals.retarget(cwd).catch((error: unknown) => {
      console.error("terminal retarget failed", error);
    });
  const startInWorktree = async (
    params: ParamsMap["session/start"],
    baseBranch: string,
  ): Promise<SessionView> => {
    if (params.orchestrate === true) {
      throw new IpcError(IpcErrorCode.VALIDATION, ORCHESTRATE_WORKTREE_MESSAGE);
    }
    if (params.cwd === undefined) {
      throw new IpcError(IpcErrorCode.VALIDATION, WORKTREE_FOLDER_MESSAGE);
    }
    const record = await worktrees.create(params.cwd, baseBranch);
    const plain = { ...params };
    delete plain.worktree;
    try {
      return await startPlainMain(
        { ...plain, cwd: record.path },
        { explicitFolder: true },
      );
    } catch (error) {
      await worktrees.discard(record).catch((discardError: unknown) => {
        console.error("discarding the session worktree failed", discardError);
      });
      throw error;
    }
  };
  const permissionTarget = (
    sessionId: string | undefined,
    runId: string | undefined,
  ): PermissionTarget => {
    if (runId !== undefined) {
      return {
        cwd: flowRuns.cwdOf(runId),
        canAllowOnce: (requestId) => {
          flowRuns.canAllowOnce(runId, requestId);
        },
        answerAllowOnce: (requestId) =>
          flowRuns.answerAllowOnce(runId, requestId),
        approvePlan: (requestId, profile) =>
          flowRuns.approvePlan(runId, requestId, profile),
      };
    }
    if (sessionId === undefined) {
      throw new IpcError(IpcErrorCode.VALIDATION, PERMISSION_TARGET_MESSAGE);
    }
    const service = requireMain(sessions, sessionId);
    return {
      cwd: service.cwd(),
      canAllowOnce: (requestId) => {
        service.canAllowOnce(requestId);
      },
      answerAllowOnce: (requestId) => service.answerAllowOnce(requestId),
      approvePlan: (requestId, profile) =>
        service.approvePlan(requestId, profile),
    };
  };
  const resumeSession = async (sessionId: string): Promise<SessionView> => {
    const stored = await history.get(sessionId);
    if (stored === null) {
      throw new IpcError(IpcErrorCode.NOT_FOUND, SESSION_NOT_FOUND_MESSAGE);
    }
    if (sessions.main(sessionId) !== null) {
      throw new IpcError(IpcErrorCode.CONFLICT, RESUME_CONFLICT_MESSAGE);
    }
    if (!isDirectoryOrThrow(stored.cwd)) {
      throw new IpcError(
        IpcErrorCode.VALIDATION,
        `${SESSION_FOLDER_MISSING_PREFIX}${stored.cwd}`,
      );
    }
    if (flowRuns.hasOpenUserRuns()) {
      throw new IpcError(IpcErrorCode.CONFLICT, FLOW_RUNNING_MESSAGE);
    }
    await history.setArchivedIfPresent(sessionId, false);
    const resume = buildResumeSeed(stored, await inspectWorktree(stored.cwd));
    const params: ParamsMap["session/start"] = {
      cwd: stored.cwd,
      provider: stored.provider,
      profile: stored.profile,
    };
    const started = stored.orchestrate
      ? orchestrator.start(params, { resume })
      : startPlainMain(params, {
          resume,
          explicitFolder: stored.explicitFolder,
        });
    const view = await recorded(stored.cwd, started);
    await retargetTerminal(view.cwd);
    return view;
  };
  const revertMutex = new KeyedMutex();
  const rewind = createRewindService(
    {
      sessions,
      history,
      checkpoints,
      editedFiles,
      hasOpenFlowRuns: () => flowRuns.hasOpenRuns(),
      resume: resumeSession,
    },
    revertMutex,
  );
  const protectedPathsNow = async (): Promise<readonly string[]> =>
    protectedPaths({
      homeDir,
      userData,
      accountDirs: (await store.readAccounts()).map(
        (account) => account.configDir,
      ),
    });
  const revert = createEditRevertService(
    {
      sessions,
      checkpoints,
      editedFiles,
      hasOpenFlowRuns: () => flowRuns.hasOpenRuns(),
      protectedPaths: protectedPathsNow,
    },
    revertMutex,
  );
  return {
    ping: () => ({ pong: true, backendPid: process.pid }),
    "sessions/snapshot": async () => ({
      sessions: [...sessions.mainViews()],
      accounts: (await accounts.list()).accounts,
      settings: await settings.get(),
      switchLog: await store.readSwitchLog(SWITCH_LOG_SNAPSHOT_LIMIT),
      container: { ...containerStatus },
      terminal: terminals.view(),
      flowRuns: flowRuns.views(),
      flowSessions: [...sessions.runViews()],
      editedFiles: [...editedFiles.views()],
    }),
    "session/start": async (params) => {
      if (flowRuns.hasOpenUserRuns()) {
        throw new IpcError(IpcErrorCode.CONFLICT, FLOW_RUNNING_MESSAGE);
      }
      const request = params.worktree;
      const started =
        request !== undefined
          ? startInWorktree(params, request.baseBranch)
          : params.orchestrate === true
            ? orchestrator.start(params)
            : startPlainMain(params);
      const view = await (params.cwd === undefined
        ? started
        : recorded(params.cwd, started));
      await retargetTerminal(view.cwd);
      return view;
    },
    "session/resume": ({ sessionId }) => resumeSession(sessionId),
    "session/rewindPreview": (params) => rewind.preview(params),
    "session/rewind": (params) => rewind.rewind(params),
    "session/revertEdits": (params) => revert.revert(params),
    "history/list": async () => ({ entries: await history.list() }),
    "history/get": async ({ sessionId }) => {
      const stored = await history.get(sessionId);
      if (stored === null) {
        throw new IpcError(IpcErrorCode.NOT_FOUND, SESSION_NOT_FOUND_MESSAGE);
      }
      return stored;
    },
    "history/archive": async ({ sessionId, archived }) => {
      if (archived && sessions.main(sessionId)?.isLive()) {
        throw new IpcError(IpcErrorCode.CONFLICT, ARCHIVE_LIVE_MESSAGE);
      }
      return history.setArchived(sessionId, archived);
    },
    "session/prompt": async ({ sessionId, text, ...overrides }) => {
      await requireMain(sessions, sessionId).prompt(text, overrides);
      return { accepted: true };
    },
    "session/compact": async ({ sessionId }) => {
      await requireMain(sessions, sessionId).compact();
      return { accepted: true };
    },
    "session/setProfile": async ({ sessionId, profile }) => {
      const service = requireMain(sessions, sessionId);
      await service.setProfile(profile);
      return currentView(service);
    },
    "session/approvePlan": async ({ requestId, profile, sessionId, runId }) => {
      await permissionTarget(sessionId, runId).approvePlan(requestId, profile);
      return { ok: true };
    },
    "attachments/stage": (params) => attachments.stage(params),
    "attachments/get": ({ sessionId, id }) => attachments.read(sessionId, id),
    "files/complete": async ({ cwd, query }) => ({
      items: await files.complete(cwd, query),
    }),
    "session/stop": async ({ sessionId }) => {
      const service = requireMain(sessions, sessionId);
      const live = service.isLive();
      const phase = service.view()?.phase.phase;
      await service.stop();
      return {
        stopped: live || (phase !== undefined && phase !== "stopped"),
      };
    },
    "session/close": async ({ sessionId }) => {
      await sessions.closeMain(sessionId);
      await history
        .setArchivedIfPresent(sessionId, true)
        .catch((error: unknown) => {
          console.error("failed to archive the closed session", error);
        });
      return { closed: true };
    },
    "permission/answer": async ({ requestId, optionId, sessionId, runId }) => {
      if (runId !== undefined) {
        await flowRuns.answerPermission(runId, requestId, optionId);
      } else if (sessionId !== undefined) {
        await requireMain(sessions, sessionId).answerPermission(
          requestId,
          optionId,
        );
      }
      return { ok: true };
    },
    "permission/allowAlways": async ({
      requestId,
      rule,
      scope,
      sessionId,
      runId,
    }) => {
      const target = permissionTarget(sessionId, runId);
      target.canAllowOnce(requestId);
      const folder = scope === AllowScope.folder ? target.cwd : null;
      await settings.addAllowRule(rule, scope, folder);
      await target.answerAllowOnce(requestId);
      return { ok: true };
    },
    "accounts/list": () => accounts.list(),
    "accounts/suggest": () => accounts.suggest(),
    "accounts/add": (params) => probed(accounts.add(params)),
    "accounts/setKey": (params) => accounts.setKey(params),
    "vault/status": () => vault.status(),
    "models/catalog": () => catalog.load(),
    "accounts/remove": ({ id }) => probed(accounts.remove(id)),
    "accounts/move": ({ id, direction }) =>
      synced(accounts.move(id, direction)),
    "settings/get": () => settings.get(),
    "settings/set": (patch) => settings.set(patch),
    "switchLog/list": async () => ({
      entries: await store.readSwitchLog(SWITCH_LOG_SNAPSHOT_LIMIT),
    }),
    "flows/list": async ({ cwd }) => {
      const result = listFlows(await definitionRoots(cwd));
      return cwd === undefined ? result : recorded(cwd, result);
    },
    "flows/save": async ({ cwd, ...params }) =>
      saveFlow(await definitionRoots(cwd), params),
    "commands/list": ({ cwd }) => commands.list(cwd),
    "agents/create": async ({ cwd, ...params }) =>
      createAgent(await definitionRoots(cwd), params),
    "agents/save": async ({ cwd, ...params }) =>
      saveAgent(await definitionRoots(cwd), params),
    "agents/delete": async ({ cwd, ...params }) =>
      deleteAgent(await definitionRoots(cwd), params),
    "flow/start": (params) => flowRuns.start(params),
    "flow/stop": async ({ runId }) => {
      const stopped = flowRuns.isOpen(runId);
      await flowRuns.stop(runId);
      return { stopped };
    },
    "flow/decide": (params) => flowRuns.decide(params),
    "terminal/open": (params) => recorded(params.cwd, terminals.open(params)),
    "terminal/input": ({ id, data }) => {
      terminals.input(id, data);
      return { ok: true };
    },
    "terminal/resize": ({ id, cols, rows }) => {
      terminals.resize(id, cols, rows);
      return { ok: true };
    },
    "terminal/ack": ({ id, chars }) => {
      terminals.ack(id, chars);
      return { ok: true };
    },
    "terminal/detach": ({ id }) => {
      terminals.detach(id);
      return { ok: true };
    },
    "terminal/close": ({ id }) => terminals.close(id),
    "git/repoInfo": ({ cwd }) => worktrees.repoInfo(cwd),
    "worktree/info": ({ cwd }) => worktrees.info(cwd),
    "worktree/status": ({ path: worktreePath }) =>
      worktrees.status(worktreePath),
    "worktree/remove": async ({ path: worktreePath, discard }) => {
      await worktrees.remove(worktreePath, discard);
      return { removed: true };
    },
    "worktree/merge": ({ path: worktreePath }) => worktrees.merge(worktreePath),
    "worktree/finishMerge": ({ path: worktreePath }) =>
      worktrees.finishMerge(worktreePath),
    "worktree/abortMerge": async ({ path: worktreePath }) => {
      await worktrees.abortMerge(worktreePath);
      return { ok: true };
    },
    "worktree/publish": ({ path: worktreePath }) =>
      worktrees.publish(worktreePath),
  };
}
