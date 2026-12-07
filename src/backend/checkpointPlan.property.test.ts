import * as fc from "fast-check";
import { expect, it } from "vitest";

import { RestoreAction, RestoreSkipReason } from "../domain/checkpoints";

import {
  planRestore,
  sameRef,
  type BlobRef,
  type CheckpointEntry,
} from "./checkpointPlan";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const PATHS = ["/repo/a.txt", "/repo/b.txt", "/repo/c.txt"] as const;
const MAX_PROMPT = 4;
const RUNS = 150;
const HASH_PREFIX = "content:";

interface Edit {
  readonly path: string;
  readonly prompt: number;
  readonly text: string | null;
  readonly index: number;
}

interface Simulation {
  readonly entries: readonly CheckpointEntry[];
  readonly finalDisk: ReadonlyMap<string, string | null>;
  readonly contents: ReadonlyMap<string, string>;
  readonly ordered: readonly Edit[];
}

const pathArb = fc.constantFrom(...PATHS);
const editArb = fc.record({
  path: pathArb,
  prompt: fc.integer({ min: 1, max: MAX_PROMPT }),
  text: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
});
const editsArb = fc.array(editArb, { minLength: 1, maxLength: 12 });
const promptArb = fc.integer({ min: 1, max: MAX_PROMPT });

function orderedEdits(edits: readonly Omit<Edit, "index">[]): readonly Edit[] {
  return edits
    .map((edit, index) => ({ ...edit, index }))
    .toSorted((a, b) => a.prompt - b.prompt || a.index - b.index);
}

function refOf(text: string | null, contents: Map<string, string>): BlobRef {
  if (text === null) {
    return { kind: "missing" };
  }
  const hash = `${HASH_PREFIX}${text}`;
  contents.set(hash, text);
  return { kind: "stored", hash, bytes: Buffer.byteLength(text, "utf8") };
}

function simulate(ordered: readonly Edit[]): Simulation {
  const disk = new Map<string, string | null>(
    PATHS.map((path): [string, string | null] => [path, null]),
  );
  const contents = new Map<string, string>();
  const entries: CheckpointEntry[] = [];
  for (const [order, edit] of ordered.entries()) {
    const before = refOf(disk.get(edit.path) ?? null, contents);
    const after = refOf(edit.text, contents);
    entries.push({
      editKey: `e-${String(order)}`,
      promptSeq: edit.prompt,
      path: edit.path,
      before,
      after,
      order,
      beforeExact: false,
      beforeSource: "snapshot",
    });
    disk.set(edit.path, edit.text);
  }
  return { entries, finalDisk: disk, contents, ordered };
}

function diskAtPromptStart(
  ordered: readonly Edit[],
  promptSeq: number,
): ReadonlyMap<string, string | null> {
  const disk = new Map<string, string | null>(
    PATHS.map((path): [string, string | null] => [path, null]),
  );
  for (const edit of ordered) {
    if (edit.prompt < promptSeq) {
      disk.set(edit.path, edit.text);
    }
  }
  return disk;
}

function targetsOf(
  entries: readonly CheckpointEntry[],
  promptSeq: number,
): ReadonlyMap<string, BlobRef> {
  const targets = new Map<string, BlobRef>();
  for (const entry of entries.toSorted((a, b) => a.order - b.order)) {
    if (entry.promptSeq < promptSeq || targets.has(entry.path)) {
      continue;
    }
    targets.set(entry.path, entry.before);
  }
  return targets;
}

function applyPlan(
  simulation: Simulation,
  promptSeq: number,
): ReadonlyMap<string, string | null> {
  const current = new Map<string, BlobRef>(
    PATHS.map((path) => [
      path,
      refOf(simulation.finalDisk.get(path) ?? null, new Map()),
    ]),
  );
  const plan = planRestore({
    sessionId: SESSION_ID,
    promptSeq,
    entries: simulation.entries,
    current,
    isProtected: () => false,
  });
  const targets = targetsOf(simulation.entries, promptSeq);
  const result = new Map(simulation.finalDisk);
  for (const file of plan.files) {
    if (file.skip !== null) {
      throw new Error(`unexpected skip ${file.skip} for ${file.path}`);
    }
    if (file.action === RestoreAction.delete) {
      result.set(file.path, null);
    }
    if (file.action === RestoreAction.write) {
      const target = targets.get(file.path);
      if (target?.kind !== "stored") {
        throw new Error(`no stored target for ${file.path}`);
      }
      result.set(file.path, simulation.contents.get(target.hash) ?? null);
    }
  }
  return result;
}

it("planning a rewind reproduces the disk state at the start of the prompt", () => {
  fc.assert(
    fc.property(editsArb, promptArb, (edits, promptSeq) => {
      const simulation = simulate(orderedEdits(edits));

      expect(applyPlan(simulation, promptSeq)).toEqual(
        diskAtPromptStart(simulation.ordered, promptSeq),
      );
    }),
    { numRuns: RUNS },
  );
});

const HAND_EDIT_PREFIX = "hand:";
const MAX_TAMPER_FLAGS = 12;

interface TamperedSimulation extends Simulation {
  readonly gapPaths: ReadonlySet<string>;
}

function tamperedSimulation(
  ordered: readonly Edit[],
  flags: readonly boolean[],
): TamperedSimulation {
  const base = simulate(ordered);
  const contents = new Map(base.contents);
  const entries = base.entries.map((entry, index) => {
    const pathEntries = base.entries
      .filter((candidate) => candidate.path === entry.path)
      .toSorted((a, b) => a.order - b.order);
    const position = pathEntries.findIndex(
      (candidate) => candidate.editKey === entry.editKey,
    );
    if (flags[index] !== true || position <= 0) {
      return entry;
    }
    return {
      ...entry,
      before: refOf(`${HAND_EDIT_PREFIX}${entry.editKey}`, contents),
    };
  });
  const gapPaths = new Set<string>();
  for (const path of PATHS) {
    const pathEntries = entries
      .filter((entry) => entry.path === path)
      .toSorted((a, b) => a.order - b.order);
    for (const [index, earlier] of pathEntries.entries()) {
      const later = pathEntries[index + 1];
      if (later === undefined) {
        continue;
      }
      if (!sameRef(earlier.after, later.before)) {
        gapPaths.add(path);
      }
    }
  }
  return { ...base, entries, gapPaths };
}

it("hand_edits_between_entries_never_restored_silently", () => {
  const flagsArb = fc.array(fc.boolean(), {
    minLength: MAX_TAMPER_FLAGS,
    maxLength: MAX_TAMPER_FLAGS,
  });
  fc.assert(
    fc.property(editsArb, flagsArb, (edits, flags) => {
      const simulation = tamperedSimulation(orderedEdits(edits), flags);
      const current = new Map<string, BlobRef>(
        PATHS.map((path) => [
          path,
          refOf(simulation.finalDisk.get(path) ?? null, new Map()),
        ]),
      );
      const plan = planRestore({
        sessionId: SESSION_ID,
        promptSeq: 1,
        entries: simulation.entries,
        current,
        isProtected: () => false,
      });
      for (const file of plan.files) {
        if (!simulation.gapPaths.has(file.path)) {
          continue;
        }
        const first = simulation.entries
          .filter((entry) => entry.path === file.path)
          .toSorted((a, b) => a.order - b.order)[0];
        if (first === undefined) {
          continue;
        }
        if (
          sameRef(current.get(file.path) ?? { kind: "missing" }, first.before)
        ) {
          continue;
        }
        expect(file.skip).toBe(RestoreSkipReason.conflict);
      }
    }),
    { numRuns: RUNS },
  );
});
