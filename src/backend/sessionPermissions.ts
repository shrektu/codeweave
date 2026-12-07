import { resolve, type PlatformPath } from "node:path";

import {
  effectiveAllowlist,
  permissionAllowed,
} from "../domain/permissionAllowlist";
import {
  decidePermission,
  type PermissionQuery,
} from "../domain/permissionPolicy";
import { PermissionProfile } from "../domain/types";
import type { AgentEvent } from "../domain/events";

import { pickOption, toPermissionQuery } from "./permissionQuery";
import {
  realLocation,
  realPermissionContext,
  withRealPaths,
} from "./permissionScope";
import {
  snapshotKeyPath,
  type PreWriteCaptureEntry,
  type PreWriteSnapshots,
} from "./preWriteSnapshots";
import type { SessionServiceDeps } from "./session";

export type PermissionRequest = Extract<
  AgentEvent,
  { type: "permission_request" }
>;

export interface PermissionRouterHooks {
  readonly deps: SessionServiceDeps;
  readonly cwd: string;
  readonly scopeId: string;
  readonly snapshots: PreWriteSnapshots;
  readonly pathApi?: PlatformPath;
  readonly profile: () => PermissionProfile;
  readonly isPending: (requestId: string) => boolean;
  readonly answer: (requestId: string, optionId: string) => void;
  readonly maskedText: (error: unknown) => string;
  readonly publish: () => void;
}

function captureEntriesOf(
  event: PermissionRequest,
  cwd: string,
  pathApi: PlatformPath | undefined,
): readonly PreWriteCaptureEntry[] {
  const paths = [
    ...event.locations,
    ...(event.proposedDiffs ?? []).map((diff) => diff.path),
  ];
  const entries: PreWriteCaptureEntry[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const key = snapshotKeyPath(cwd, path, pathApi);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    entries.push({ path: resolve(cwd, path), key });
  }
  return entries;
}

export class PermissionRouter {
  readonly deciding = new Set<string>();
  private worktreeRoot: Promise<string> | null = null;
  private realCwd: Promise<string> | null = null;
  private readonly captures = new Map<string, Promise<void>>();

  private readonly hooks: PermissionRouterHooks;

  constructor(hooks: PermissionRouterHooks) {
    this.hooks = hooks;
  }

  route(event: PermissionRequest): void {
    this.deciding.add(event.requestId);
    const capture = this.hooks.snapshots
      .capture(
        this.hooks.scopeId,
        event.toolCallId,
        captureEntriesOf(event, this.hooks.cwd, this.hooks.pathApi),
      )
      .catch((error: unknown) => {
        console.warn(
          `pre-write capture failed: ${event.requestId}: ${this.hooks.maskedText(error)}`,
        );
      });
    const settled = capture.finally(() => {
      if (this.captures.get(event.requestId) === settled) {
        this.captures.delete(event.requestId);
      }
    });
    this.captures.set(event.requestId, settled);
    void this.autoAnswer(event);
  }

  captured(requestId: string): Promise<void> {
    return this.captures.get(requestId) ?? Promise.resolve();
  }

  private async autoAnswer(event: PermissionRequest): Promise<void> {
    const optionId = await this.decideOption(event);
    this.deciding.delete(event.requestId);
    try {
      await this.captured(event.requestId);
      if (optionId !== null && this.hooks.isPending(event.requestId)) {
        this.hooks.answer(event.requestId, optionId);
      }
    } catch (error) {
      console.warn(
        `auto answer failed: ${event.requestId}: ${this.hooks.maskedText(error)}`,
      );
    }
    this.hooks.publish();
  }

  private async decideOption(event: PermissionRequest): Promise<string | null> {
    try {
      const context = await realPermissionContext({
        worktreeRoot: await this.rootOfWorktree(),
        homeDir: this.hooks.deps.homeDir,
        protectedPaths: await this.hooks.deps.protectedPaths(),
      });
      const query = await withRealPaths(
        toPermissionQuery(event, this.hooks.cwd),
        context,
      );
      const profile = this.hooks.profile();
      if (
        profile !== PermissionProfile.plan &&
        (await this.allowlisted(event, query))
      ) {
        return pickOption({ action: "allow" }, event.options);
      }
      if (profile === PermissionProfile.ask) {
        return null;
      }
      const decision = decidePermission(query, profile, context);
      return pickOption(decision, event.options);
    } catch (error) {
      console.error(
        `permission decision failed: ${event.requestId}: ${this.hooks.maskedText(error)}`,
      );
      this.worktreeRoot = null;
      return null;
    }
  }

  private async allowlisted(
    event: PermissionRequest,
    query: PermissionQuery,
  ): Promise<boolean> {
    const settings = await this.hooks.deps.store.readSettings();
    const folder = await this.folderOf();
    const rules = effectiveAllowlist(
      settings.permissionAllowlist,
      settings.folderAllowlists,
      folder,
    );
    if (rules.length === 0) {
      return false;
    }
    const command = query.kind === "execute" ? query.command : undefined;
    return permissionAllowed(
      {
        kind: event.kind,
        title: event.title,
        ...(command === undefined ? {} : { command }),
        execute: query.kind === "execute",
      },
      rules,
    );
  }

  private folderOf(): Promise<string> {
    this.realCwd ??= realLocation(this.hooks.cwd);
    return this.realCwd;
  }

  private rootOfWorktree(): Promise<string> {
    this.worktreeRoot ??= this.hooks.deps
      .inspectWorktree(this.hooks.cwd)
      .then((worktree) => (worktree.isRepo ? worktree.root : worktree.cwd));
    return this.worktreeRoot;
  }
}
