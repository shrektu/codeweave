import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeGhOptions {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}

export interface FakeGhCall {
  readonly argv: readonly string[];
  readonly cwd: string;
}

export interface FakeGh {
  readonly path: string;
  calls(): Promise<FakeGhCall[]>;
  dispose(): Promise<void>;
}

const SCRIPT_MODE = 0o755;
const WINDOWS_PLATFORM: NodeJS.Platform = "win32";
const SCRIPT_NAME = "gh";
const WINDOWS_SCRIPT_NAME = "gh.js";
const WINDOWS_SHIM_NAME = "gh.cmd";

function scriptText(recordFile: string, options: FakeGhOptions): string {
  return [
    "#!/usr/bin/env node",
    'const { appendFileSync } = require("node:fs");',
    `appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\\n");`,
    `process.stdout.write(${JSON.stringify(options.stdout ?? "")});`,
    `process.stderr.write(${JSON.stringify(options.stderr ?? "")});`,
    `process.exit(${String(options.exitCode ?? 0)});`,
    "",
  ].join("\n");
}

function shimText(scriptPath: string): string {
  return [
    "@echo off",
    `"${process.execPath}" "${scriptPath}" %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

export async function createFakeGh(
  options: FakeGhOptions = {},
): Promise<FakeGh> {
  const dir = await mkdtemp(join(tmpdir(), "cw-fake-gh-"));
  const recordFile = join(dir, "calls.jsonl");
  const windows = process.platform === WINDOWS_PLATFORM;
  const scriptPath = join(dir, windows ? WINDOWS_SCRIPT_NAME : SCRIPT_NAME);
  await writeFile(scriptPath, scriptText(recordFile, options));
  await chmod(scriptPath, SCRIPT_MODE);
  const path = windows ? join(dir, WINDOWS_SHIM_NAME) : scriptPath;
  if (windows) {
    await writeFile(path, shimText(scriptPath));
  }
  return {
    path,
    calls: async () => {
      let text: string;
      try {
        text = await readFile(recordFile, "utf8");
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          return [];
        }
        throw error;
      }
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as FakeGhCall);
    },
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}
