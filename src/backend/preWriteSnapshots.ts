import { MAX_PRE_WRITE_SNAPSHOTS } from "./constants";
import { readStampedSnapshot, type StampedSnapshot } from "./fileSnapshot";

const KEY_SEPARATOR = "\u0000";

export interface PreWriteSnapshots {
  capture(
    scopeId: string,
    toolCallId: string,
    paths: readonly string[],
  ): Promise<void>;
  take(
    scopeId: string,
    toolCallId: string,
    path: string,
  ): Promise<StampedSnapshot | null> | undefined;
  forget(scopeId: string): void;
}

export interface PreWriteSnapshotsDeps {
  readonly readSnapshot?: (path: string) => Promise<StampedSnapshot>;
}

function keyOf(scopeId: string, toolCallId: string, path: string): string {
  return [scopeId, toolCallId, path].join(KEY_SEPARATOR);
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
    capture(scopeId, toolCallId, paths): Promise<void> {
      const started: Promise<StampedSnapshot | null>[] = [];
      for (const path of paths) {
        const key = keyOf(scopeId, toolCallId, path);
        const inFlight = pending.get(key);
        if (inFlight !== undefined) {
          started.push(inFlight);
          continue;
        }
        const snapshot = read(path);
        pending.set(key, snapshot);
        started.push(snapshot);
      }
      evictOldest();
      return Promise.all(started).then(() => undefined);
    },
    take(scopeId, toolCallId, path) {
      const key = keyOf(scopeId, toolCallId, path);
      const snapshot = pending.get(key);
      if (snapshot === undefined) {
        return undefined;
      }
      pending.delete(key);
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
