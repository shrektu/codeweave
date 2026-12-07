import { posix, win32, type PlatformPath } from "node:path";

import { MAX_PRE_WRITE_SNAPSHOTS } from "./constants";
import { readStampedSnapshot, type StampedSnapshot } from "./fileSnapshot";

const KEY_SEPARATOR = "\u0000";
const WIN32_PATH_API = win32;
const POSIX_PATH_API = posix;

export interface PreWriteCaptureEntry {
  readonly path: string;
  readonly key: string;
}

export interface PreWriteSnapshots {
  capture(
    scopeId: string,
    toolCallId: string,
    entries: readonly PreWriteCaptureEntry[],
  ): Promise<void>;
  take(
    scopeId: string,
    toolCallId: string,
    key: string,
  ): Promise<StampedSnapshot | null> | undefined;
  forget(scopeId: string): void;
}

export interface PreWriteSnapshotsDeps {
  readonly readSnapshot?: (path: string) => Promise<StampedSnapshot>;
}

function keyOf(scopeId: string, toolCallId: string, key: string): string {
  return [scopeId, toolCallId, key].join(KEY_SEPARATOR);
}

export function snapshotKeyPath(
  cwd: string,
  path: string,
  pathApi: PlatformPath = process.platform === "win32"
    ? WIN32_PATH_API
    : POSIX_PATH_API,
): string {
  const resolved = pathApi.resolve(cwd, path);
  return pathApi === WIN32_PATH_API ? resolved.toLowerCase() : resolved;
}

export function createPreWriteSnapshots(
  deps: PreWriteSnapshotsDeps = {},
): PreWriteSnapshots {
  const readSnapshot = deps.readSnapshot ?? readStampedSnapshot;
  const pending = new Map<string, Promise<StampedSnapshot | null>>();

  function read(path: string): Promise<StampedSnapshot | null> {
    return readSnapshot(path).catch((error: unknown) => {
      console.warn(`a pre-write snapshot of ${path} could not be read`, error);
      return null;
    });
  }

  function evictOldest(): void {
    while (pending.size > MAX_PRE_WRITE_SNAPSHOTS) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) {
        return;
      }
      pending.delete(oldest);
    }
  }

  return {
    capture(scopeId, toolCallId, entries): Promise<void> {
      const started: Promise<StampedSnapshot | null>[] = [];
      for (const entry of entries) {
        const key = keyOf(scopeId, toolCallId, entry.key);
        const inFlight = pending.get(key);
        if (inFlight !== undefined) {
          started.push(inFlight);
          continue;
        }
        const snapshot = read(entry.path);
        pending.set(key, snapshot);
        started.push(snapshot);
      }
      evictOldest();
      return Promise.all(started).then(() => undefined);
    },
    take(scopeId, toolCallId, key) {
      const entryKey = keyOf(scopeId, toolCallId, key);
      const snapshot = pending.get(entryKey);
      if (snapshot === undefined) {
        return undefined;
      }
      pending.delete(entryKey);
      return snapshot;
    },
    forget(scopeId): void {
      const prefix = `${scopeId}${KEY_SEPARATOR}`;
      for (const key of pending.keys()) {
        if (key.startsWith(prefix)) {
          pending.delete(key);
        }
      }
    },
  };
}
