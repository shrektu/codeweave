import { isAbsolute, join, posix, win32, type PlatformPath } from "node:path";

import {
  AllowScope,
  sameRule,
  type AllowRule,
} from "../domain/permissionAllowlist";
import { ProviderId } from "../domain/types";
import { IpcError, IpcErrorCode, type ParamsMap } from "../shared/protocol";
import { UPDATER_CONFIG_MESSAGE_TYPE } from "../shared/constants";
import type { UpdaterConfigMessage } from "../shared/updates";
import type { SettingsView } from "../shared/views";

import type { ConnectionRegistry } from "./connections";
import { RECENT_FOLDERS_LIMIT } from "./constants";
import { realLocation } from "./permissionScope";
import { createSerializer } from "./serialize";
import type { JsonStore, SettingsFile } from "./storage";

export interface SettingsServiceDeps {
  store: JsonStore;
  broadcast: ConnectionRegistry["broadcast"];
  postUpdaterConfig: PostUpdaterConfig;
  homeDir: string;
}

const HOME_MARKER = "~";
const HOME_PREFIXES = ["~/", "~\\"] as const;
const RELATIVE_LIBRARY_MESSAGE =
  "The agents and flows library must be an absolute path";
const RELATIVE_WORKSPACE_MESSAGE =
  "The default workspace must be an absolute path";
const RELATIVE_ALLOWLIST_FOLDER_MESSAGE =
  "An allowlist folder must be an absolute path";
const FOLDER_SCOPE_NEEDS_FOLDER_MESSAGE =
  "A folder allowlist rule needs a folder";
const WINDOWS_PLATFORM = "win32";
const WINDOWS_SEPARATOR = "\\";
const POSIX_SEPARATOR = "/";

export type PostUpdaterConfig = (message: UpdaterConfigMessage) => void;

export interface SettingsService {
  get(): Promise<SettingsView>;
  set(patch: ParamsMap["settings/set"]): Promise<SettingsView>;
  recordFolder(folder: string): Promise<void>;
  addAllowRule(
    rule: AllowRule,
    scope: AllowScope,
    folder: string | null,
  ): Promise<SettingsView>;
}

type ExecutableSetting = keyof Pick<
  SettingsFile,
  | "claudeExecutable"
  | "codexExecutable"
  | "agyExecutable"
  | "opencodeExecutable"
>;

const EXECUTABLE_SETTINGS: Readonly<
  Partial<Record<ProviderId, ExecutableSetting>>
> = {
  [ProviderId.claude]: "claudeExecutable",
  [ProviderId.codex]: "codexExecutable",
  [ProviderId.gemini]: "agyExecutable",
  [ProviderId.opencode]: "opencodeExecutable",
};

export function configuredExecutable(
  settings: SettingsFile,
  provider: ProviderId,
): string | null {
  const field = EXECUTABLE_SETTINGS[provider];
  return field === undefined ? null : settings[field];
}

function expandHome(path: string, homeDir: string): string {
  if (path === HOME_MARKER) {
    return homeDir;
  }
  return HOME_PREFIXES.some((prefix) => path.startsWith(prefix))
    ? join(homeDir, path.slice(HOME_MARKER.length + 1))
    : path;
}

function folderSetting(
  value: string | null | undefined,
  current: string | null,
  homeDir: string,
  relativeMessage: string,
): string | null {
  if (value === undefined) {
    return current;
  }
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    return null;
  }
  const expanded = expandHome(trimmed, homeDir);
  if (!isAbsolute(expanded)) {
    throw new IpcError(IpcErrorCode.VALIDATION, relativeMessage);
  }
  return expanded;
}

function absoluteFolder(
  value: string,
  homeDir: string,
  relativeMessage: string,
): string {
  const trimmed = value.trim();
  const expanded = expandHome(trimmed, homeDir);
  if (trimmed === "" || !isAbsolute(expanded)) {
    throw new IpcError(IpcErrorCode.VALIDATION, relativeMessage);
  }
  return expanded;
}

async function canonicalFolders(
  folders: Readonly<Record<string, readonly AllowRule[]>>,
  homeDir: string,
): Promise<Record<string, AllowRule[]>> {
  const entries = await Promise.all(
    Object.entries(folders).map(async ([folder, rules]) => {
      const absolute = absoluteFolder(
        folder,
        homeDir,
        RELATIVE_ALLOWLIST_FOLDER_MESSAGE,
      );
      const key = await realLocation(absolute);
      return [key, rules.map((rule) => ({ ...rule }))] as const;
    }),
  );
  return Object.fromEntries(entries);
}
function pathsFor(platform: NodeJS.Platform): PlatformPath {
  return platform === WINDOWS_PLATFORM ? win32 : posix;
}

function folderKey(folder: string, platform: NodeJS.Platform): string {
  const resolved = pathsFor(platform).resolve(folder);
  return platform === WINDOWS_PLATFORM
    ? resolved.replaceAll(WINDOWS_SEPARATOR, POSIX_SEPARATOR).toLowerCase()
    : resolved;
}

export function withRecentFolder(
  recent: readonly string[],
  folder: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const paths = pathsFor(platform);
  if (!paths.isAbsolute(folder)) {
    return recent;
  }
  const key = folderKey(folder, platform);
  const [first] = recent;
  if (first !== undefined && folderKey(first, platform) === key) {
    return recent;
  }
  return [
    paths.resolve(folder),
    ...recent.filter((entry) => folderKey(entry, platform) !== key),
  ].slice(0, RECENT_FOLDERS_LIMIT);
}

function toView(settings: SettingsFile, homeDir: string): SettingsView {
  return {
    permissionProfile: settings.permissionProfile,
    effectLevel: settings.effectLevel,
    appearance: settings.appearance,
    claudeExecutable: settings.claudeExecutable,
    codexExecutable: settings.codexExecutable,
    agyExecutable: settings.agyExecutable,
    opencodeExecutable: settings.opencodeExecutable,
    terminalShell: settings.terminalShell,
    updateCheck: settings.updateCheck,
    notifications: settings.notifications,
    updateChannel: settings.updateChannel,
    defaultTaskClass: settings.defaultTaskClass,
    definitionLibrary: settings.definitionLibrary,
    defaultWorkspace: settings.defaultWorkspace,
    defaultWorkspaceResolved: settings.defaultWorkspace ?? homeDir,
    recentFolders: [...settings.recentFolders],
    permissionAllowlist: [...settings.permissionAllowlist],
    folderAllowlists: Object.fromEntries(
      Object.entries(settings.folderAllowlists).map(([folder, rules]) => [
        folder,
        [...rules],
      ]),
    ),
  };
}

export function toUpdaterConfigMessage(
  settings: SettingsFile,
): UpdaterConfigMessage {
  return {
    type: UPDATER_CONFIG_MESSAGE_TYPE,
    enabled: settings.updateCheck,
    channel: settings.updateChannel,
  };
}

export function createSettingsService({
  store,
  broadcast,
  postUpdaterConfig,
  homeDir,
}: SettingsServiceDeps): SettingsService {
  const serialized = createSerializer();
  const publish = async (next: SettingsFile): Promise<SettingsView> => {
    await store.writeSettings(next);
    const view = toView(next, homeDir);
    broadcast("settings/changed", view);
    return view;
  };
  return {
    recordFolder: (folder) =>
      serialized(async () => {
        const current = await store.readSettings();
        const recentFolders = withRecentFolder(current.recentFolders, folder);
        if (recentFolders !== current.recentFolders) {
          await publish({ ...current, recentFolders: [...recentFolders] });
        }
      }),
    async get(): Promise<SettingsView> {
      return toView(await store.readSettings(), homeDir);
    },
    set: (patch) =>
      serialized(async () => {
        const current = await store.readSettings();
        const definitionLibrary = folderSetting(
          patch.definitionLibrary,
          current.definitionLibrary,
          homeDir,
          RELATIVE_LIBRARY_MESSAGE,
        );
        const next: SettingsFile = {
          ...current,
          permissionProfile:
            patch.permissionProfile ?? current.permissionProfile,
          effectLevel: patch.effectLevel ?? current.effectLevel,
          appearance: patch.appearance ?? current.appearance,
          claudeExecutable:
            patch.claudeExecutable === undefined
              ? current.claudeExecutable
              : patch.claudeExecutable,
          codexExecutable:
            patch.codexExecutable === undefined
              ? current.codexExecutable
              : patch.codexExecutable,
          agyExecutable:
            patch.agyExecutable === undefined
              ? current.agyExecutable
              : patch.agyExecutable,
          opencodeExecutable:
            patch.opencodeExecutable === undefined
              ? current.opencodeExecutable
              : patch.opencodeExecutable,
          terminalShell:
            patch.terminalShell === undefined
              ? current.terminalShell
              : patch.terminalShell,
          updateCheck: patch.updateCheck ?? current.updateCheck,
          notifications: patch.notifications ?? current.notifications,
          updateChannel: patch.updateChannel ?? current.updateChannel,
          defaultTaskClass: patch.defaultTaskClass ?? current.defaultTaskClass,
          definitionLibrary,
          defaultWorkspace: folderSetting(
            patch.defaultWorkspace,
            current.defaultWorkspace,
            homeDir,
            RELATIVE_WORKSPACE_MESSAGE,
          ),
          recentFolders:
            patch.definitionLibrary === undefined || definitionLibrary === null
              ? current.recentFolders
              : [...withRecentFolder(current.recentFolders, definitionLibrary)],
          permissionAllowlist:
            patch.permissionAllowlist === undefined
              ? current.permissionAllowlist
              : patch.permissionAllowlist.map((rule) => ({ ...rule })),
          folderAllowlists:
            patch.folderAllowlists === undefined
              ? current.folderAllowlists
              : await canonicalFolders(patch.folderAllowlists, homeDir),
        };
        const view = await publish(next);
        postUpdaterConfig(toUpdaterConfigMessage(next));
        return view;
      }),
    addAllowRule: (rule, scope, folder) =>
      serialized(async () => {
        const current = await store.readSettings();
        if (scope === AllowScope.instance) {
          return current.permissionAllowlist.some((item) =>
            sameRule(item, rule),
          )
            ? toView(current, homeDir)
            : publish({
                ...current,
                permissionAllowlist: [...current.permissionAllowlist, rule],
              });
        }
        if (folder === null || folder.trim() === "") {
          throw new IpcError(
            IpcErrorCode.VALIDATION,
            FOLDER_SCOPE_NEEDS_FOLDER_MESSAGE,
          );
        }
        const key = await realLocation(
          absoluteFolder(folder, homeDir, RELATIVE_ALLOWLIST_FOLDER_MESSAGE),
        );
        const existing = current.folderAllowlists[key] ?? [];
        if (existing.some((item) => sameRule(item, rule))) {
          return toView(current, homeDir);
        }
        return publish({
          ...current,
          folderAllowlists: {
            ...current.folderAllowlists,
            [key]: [...existing, rule],
          },
        });
      }),
  };
}
