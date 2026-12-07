import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { PermissionProfile } from "../../src/domain/types";
import type { PermissionView } from "../../src/shared/views";
import {
  ACCOUNT_CODEX_A,
  closeRigs,
  openRig,
  turnEnded,
  type BackendRig,
} from "../fakes/backendRig";
import {
  itemCompleted,
  itemStarted,
  type TurnStep,
} from "../fakes/fakeCodexAppServer";
import { settled } from "../fakes/settle";

const FILE_APPROVAL_METHOD = "item/fileChange/requestApproval";
const MOVE_DIFF = "@@ -1,1 +1,1 @@\n-v0\n+v1";
const ORIGINAL_DESTINATION = "orig\n";
const MOVED_DESTINATION = "v1\n";
const BINARY_DESTINATION = "orig\0bin";

afterEach(closeRigs);

async function pendingPermission(rig: BackendRig): Promise<PermissionView> {
  return settled(async () => {
    const { permissions } = await rig.session();
    expect(permissions).toHaveLength(1);
    const [permission] = permissions;
    if (permission === undefined) {
      throw new Error("no pending permission");
    }
    return permission;
  });
}

async function awaitPlan(
  rig: BackendRig,
  sessionId: string,
  seq: number,
): Promise<void> {
  await settled(async () => {
    const plan = await rig.call("session/rewindPreview", {
      sessionId,
      promptSeq: seq,
    });
    expect(plan.files.length).toBeGreaterThan(0);
  });
}

function moveScript(
  source: string,
  destination: string,
  moved: Promise<undefined>,
): readonly TurnStep[] {
  const change = {
    path: source,
    kind: { type: "update", move_path: destination },
    diff: MOVE_DIFF,
  };
  return [
    itemStarted({
      type: "fileChange",
      id: "move-1",
      status: "inProgress",
      changes: [change],
    }),
    {
      type: "approval",
      method: FILE_APPROVAL_METHOD,
      params: { itemId: "move-1" },
    },
    { type: "gate", until: moved },
    itemCompleted({
      type: "fileChange",
      id: "move-1",
      status: "completed",
      changes: [change],
    }),
    { type: "complete", status: "completed" },
  ];
}

interface MoveScenario {
  readonly rig: BackendRig;
  readonly sessionId: string;
  readonly source: string;
  readonly destination: string;
  readonly promptSeq: number;
}

async function moveOnto(
  destinationContent: string | null,
): Promise<MoveScenario> {
  const rig = await openRig({ accounts: [ACCOUNT_CODEX_A] });
  const source = join(rig.cwd, "src.txt");
  const destination = join(rig.cwd, "dst.txt");
  await writeFile(source, "v0\n", "utf8");
  if (destinationContent !== null) {
    await writeFile(destination, destinationContent, "utf8");
  }
  const moved = Promise.withResolvers<undefined>();
  rig.codexContainer.scriptNext(moveScript(source, destination, moved.promise));
  await rig.call("session/start", {
    cwd: rig.cwd,
    provider: "codex",
    profile: PermissionProfile.ask,
  });
  const sessionId = (await rig.session()).id;
  const turn = rig.call("session/prompt", { sessionId, text: "move it" });
  const pending = await pendingPermission(rig);

  await rig.call("permission/answer", {
    sessionId,
    requestId: pending.requestId,
    optionId: "accept",
  });
  await rm(source, { force: true });
  await writeFile(destination, MOVED_DESTINATION, "utf8");
  moved.resolve(undefined);
  await turn;
  await turnEnded(rig);
  const promptSeq = (await rig.session()).prompts[0]?.seq ?? -1;
  await awaitPlan(rig, sessionId, promptSeq);
  return { rig, sessionId, source, destination, promptSeq };
}

it("rewind_keeps_moved_file_with_edit", async () => {
  const { rig, sessionId, source, destination, promptSeq } =
    await moveOnto(null);

  const result = await rig.call("session/rewind", {
    sessionId,
    promptSeq,
    mode: "files",
    overwrite: [],
  });

  expect(result.report?.skipped).toEqual([]);
  expect(result.report?.restored).toEqual(
    expect.arrayContaining([source, destination]),
  );
  expect(await readFile(source, "utf8")).toBe("v0\n");
  expect(await readFile(destination, "utf8")).toBe("v0\n");
});

it("rewind_restores_move_destination_original_bytes", async () => {
  const { rig, sessionId, source, destination, promptSeq } =
    await moveOnto(ORIGINAL_DESTINATION);

  const result = await rig.call("session/rewind", {
    sessionId,
    promptSeq,
    mode: "files",
    overwrite: [],
  });

  expect(result.report?.skipped).toEqual([]);
  expect(result.report?.restored).toEqual(
    expect.arrayContaining([source, destination]),
  );
  expect(await readFile(source, "utf8")).toBe("v0\n");
  expect(await readFile(destination, "utf8")).toBe(ORIGINAL_DESTINATION);
});

it("rewind_never_claims_binary_move_destination_restored", async () => {
  const { rig, sessionId, source, destination, promptSeq } =
    await moveOnto(BINARY_DESTINATION);

  const result = await rig.call("session/rewind", {
    sessionId,
    promptSeq,
    mode: "files",
    overwrite: [],
  });

  expect(result.report?.restored).toContain(source);
  expect(result.report?.restored).not.toContain(destination);
  expect(result.report?.skipped).toContainEqual({
    path: destination,
    reason: "binary",
  });
  expect(await readFile(source, "utf8")).toBe("v0\n");
  expect(await readFile(destination, "utf8")).toBe(MOVED_DESTINATION);
});
