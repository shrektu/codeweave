import { createHash } from "node:crypto";
import { access, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { RestoreSkipReason } from "../domain/checkpoints";

import { CheckpointEntrySchema, type BlobRef } from "./checkpointPlan";
import {
  CHECKPOINT_BLOBS_DIR,
  CHECKPOINT_INDEX_FILE,
  STORAGE_VERSION,
} from "./constants";
import {
  isMissingError,
  SnapshotKind,
  type FileSnapshot,
} from "./fileSnapshot";
import {
  readValidated,
  renameWithRetry,
  StorageCorruptError,
  writeAtomic,
} from "./storage";

const JSON_INDENT = 2;
const HASH_ALGORITHM = "sha256";

const CheckpointIndexSchema = z.strictObject({
  version: z.literal(STORAGE_VERSION),
  nextOrder: z.int(),
  entries: z.array(CheckpointEntrySchema),
});
export type CheckpointIndex = z.infer<typeof CheckpointIndexSchema>;

export interface CheckpointFs {
  readonly rename: (from: string, to: string) => Promise<void>;
}

export const DEFAULT_FS: CheckpointFs = { rename };

function renameOf(
  fs: CheckpointFs,
): (from: string, to: string) => Promise<void> {
  return (from, to) => renameWithRetry(from, to, fs.rename);
}

function emptyIndex(): CheckpointIndex {
  return { version: STORAGE_VERSION, nextOrder: 0, entries: [] };
}

export function hashText(text: string): string {
  return createHash(HASH_ALGORITHM).update(text, "utf8").digest("hex");
}

export function unknownReasonOf(
  kind: typeof SnapshotKind.binary | typeof SnapshotKind.tooLarge,
): RestoreSkipReason {
  return kind === SnapshotKind.binary
    ? RestoreSkipReason.binary
    : RestoreSkipReason.tooLarge;
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (isMissingError(error)) {
      return false;
    }
    throw error;
  }
}

export async function readIndex(sessionDir: string): Promise<CheckpointIndex> {
  const file = join(sessionDir, CHECKPOINT_INDEX_FILE);
  try {
    const stored = await readValidated(file, CheckpointIndexSchema);
    return stored ?? emptyIndex();
  } catch (error) {
    if (error instanceof StorageCorruptError) {
      console.error(`the checkpoint index of ${sessionDir} is corrupt`, error);
      return emptyIndex();
    }
    throw error;
  }
}

export async function writeIndex(
  sessionDir: string,
  fs: CheckpointFs,
  index: CheckpointIndex,
): Promise<void> {
  await mkdir(sessionDir, { recursive: true });
  await writeAtomic(
    join(sessionDir, CHECKPOINT_INDEX_FILE),
    JSON.stringify(index, null, JSON_INDENT),
    { rename: renameOf(fs) },
  );
}

export async function storeText(
  sessionDir: string,
  fs: CheckpointFs,
  text: string,
): Promise<BlobRef> {
  const hash = hashText(text);
  const blobsDir = join(sessionDir, CHECKPOINT_BLOBS_DIR);
  await mkdir(blobsDir, { recursive: true });
  const file = join(blobsDir, hash);
  if (!(await fileExists(file))) {
    await writeAtomic(file, text, { rename: renameOf(fs) });
  }
  return { kind: "stored", hash, bytes: Buffer.byteLength(text, "utf8") };
}

export async function storeSnapshot(
  sessionDir: string,
  fs: CheckpointFs,
  snapshot: FileSnapshot,
): Promise<BlobRef> {
  if (snapshot.kind === SnapshotKind.text) {
    return storeText(sessionDir, fs, snapshot.text);
  }
  if (snapshot.kind === SnapshotKind.missing) {
    return { kind: "missing" };
  }
  return { kind: "unknown", reason: unknownReasonOf(snapshot.kind) };
}
