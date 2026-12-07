import { posix, win32 } from "node:path";

import { expect, it, vi } from "vitest";

import { MAX_PRE_WRITE_SNAPSHOTS } from "./constants";
import { SnapshotKind, type StampedSnapshot } from "./fileSnapshot";
import { createPreWriteSnapshots, snapshotKeyPath } from "./preWriteSnapshots";

const SCOPE = "scope-1";
const TOOL_CALL = "tool-1";

function snapshotOf(text: string): StampedSnapshot {
  return { snapshot: { kind: SnapshotKind.text, text } };
}

it("first_capture_wins", async () => {
  const reads: string[] = [];
  const snapshots = createPreWriteSnapshots({
    readSnapshot: (path) => {
      reads.push(path);
      return Promise.resolve(
        snapshotOf(`read-${String(reads.length)}-${path}`),
      );
    },
  });

  await snapshots.capture(SCOPE, TOOL_CALL, [
    { path: "/repo/a.txt", key: "/repo/a.txt" },
  ]);
  await snapshots.capture(SCOPE, TOOL_CALL, [
    { path: "/repo/a.txt", key: "/repo/a.txt" },
  ]);

  expect(reads).toEqual(["/repo/a.txt"]);
  await expect(
    snapshots.take(SCOPE, TOOL_CALL, "/repo/a.txt"),
  ).resolves.toEqual(snapshotOf("read-1-/repo/a.txt"));
});

it("take_removes_snapshot", async () => {
  const snapshots = createPreWriteSnapshots({
    readSnapshot: () => Promise.resolve(snapshotOf("before")),
  });
  await snapshots.capture(SCOPE, TOOL_CALL, [
    { path: "/repo/a.txt", key: "/repo/a.txt" },
  ]);

  await expect(
    snapshots.take(SCOPE, TOOL_CALL, "/repo/a.txt"),
  ).resolves.toEqual(snapshotOf("before"));
  expect(snapshots.take(SCOPE, TOOL_CALL, "/repo/a.txt")).toBeUndefined();
});

it("read_error_yields_null", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const snapshots = createPreWriteSnapshots({
    readSnapshot: () => Promise.reject(new Error("unreadable")),
  });

  await snapshots.capture(SCOPE, TOOL_CALL, [
    { path: "/repo/a.txt", key: "/repo/a.txt" },
  ]);

  await expect(
    snapshots.take(SCOPE, TOOL_CALL, "/repo/a.txt"),
  ).resolves.toBeNull();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});

it("evicts_beyond_limit", async () => {
  const snapshots = createPreWriteSnapshots({
    readSnapshot: (path) => Promise.resolve(snapshotOf(path)),
  });
  const paths = Array.from(
    { length: MAX_PRE_WRITE_SNAPSHOTS + 1 },
    (_, index) => `/repo/file-${String(index)}.txt`,
  );

  await snapshots.capture(
    SCOPE,
    TOOL_CALL,
    paths.map((path) => ({ path, key: path })),
  );

  expect(snapshots.take(SCOPE, TOOL_CALL, paths[0] ?? "")).toBeUndefined();
  await expect(
    snapshots.take(SCOPE, TOOL_CALL, paths.at(-1) ?? ""),
  ).resolves.toEqual(snapshotOf(paths.at(-1) ?? ""));
});

it("keys_separate_tool_calls", async () => {
  const snapshots = createPreWriteSnapshots({
    readSnapshot: () => Promise.resolve(snapshotOf("before")),
  });
  await snapshots.capture(SCOPE, "denied-call", [
    { path: "/repo/a.txt", key: "/repo/a.txt" },
  ]);

  expect(snapshots.take(SCOPE, "other-call", "/repo/a.txt")).toBeUndefined();
  await expect(
    snapshots.take(SCOPE, "denied-call", "/repo/a.txt"),
  ).resolves.toEqual(snapshotOf("before"));
});

it("windows_style_paths_are_distinct_keys", async () => {
  const snapshots = createPreWriteSnapshots({
    readSnapshot: (path) => Promise.resolve(snapshotOf(path)),
  });
  const first = "C:\\repo\\src\\a.ts";
  const second = "C:\\repo\\src\\A.ts";
  await snapshots.capture(SCOPE, TOOL_CALL, [
    { path: first, key: first },
    { path: second, key: second },
  ]);

  await expect(snapshots.take(SCOPE, TOOL_CALL, first)).resolves.toEqual(
    snapshotOf(first),
  );
  await expect(snapshots.take(SCOPE, TOOL_CALL, second)).resolves.toEqual(
    snapshotOf(second),
  );
});

it("capture_waits_for_in_flight_read_of_same_key", async () => {
  const gate = Promise.withResolvers<undefined>();
  const reads: string[] = [];
  const snapshots = createPreWriteSnapshots({
    readSnapshot: async (path) => {
      reads.push(path);
      await gate.promise;
      return snapshotOf("gated");
    },
  });

  const first = snapshots.capture(SCOPE, TOOL_CALL, [
    { path: "/repo/a.txt", key: "/repo/a.txt" },
  ]);
  let secondSettled = false;
  const second = snapshots
    .capture(SCOPE, TOOL_CALL, [{ path: "/repo/a.txt", key: "/repo/a.txt" }])
    .then(() => {
      secondSettled = true;
    });

  await Promise.resolve();
  await Promise.resolve();
  expect(secondSettled).toBe(false);

  gate.resolve(undefined);
  await Promise.all([first, second]);

  expect(secondSettled).toBe(true);
  expect(reads).toEqual(["/repo/a.txt"]);
});

it("win32_snapshot_key_ignores_drive_and_case", () => {
  expect(snapshotKeyPath("C:\\repo", "C:\\Repo\\a.ts", win32)).toBe(
    snapshotKeyPath("C:\\repo", "c:\\repo\\A.ts", win32),
  );
});

it("win32_snapshot_key_normalises_separators", () => {
  expect(snapshotKeyPath("C:\\repo", "C:/repo/src/a.ts", win32)).toBe(
    snapshotKeyPath("C:\\repo", "C:\\repo\\src\\a.ts", win32),
  );
});

it("win32_relative_path_resolves_against_cwd", () => {
  expect(snapshotKeyPath("C:\\repo", "src\\a.ts", win32)).toBe(
    snapshotKeyPath("C:\\repo", "C:\\repo\\src\\a.ts", win32),
  );
});

it("posix_snapshot_key_is_case_sensitive", () => {
  expect(snapshotKeyPath("/repo", "src/a.ts", posix)).not.toBe(
    snapshotKeyPath("/repo", "src/A.ts", posix),
  );
});
