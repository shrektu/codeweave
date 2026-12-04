import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";

import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";

import {
  FLOW_WORKTREES_DIR,
  SESSION_BRANCH_PREFIX,
} from "../../src/backend/constants";
import { PermissionProfile } from "../../src/domain/types";
import { WORKTREE_STRINGS } from "../../src/renderer/components/worktreeStrings";
import {
  MockScenario,
  startAnthropicMock,
  type MessagesBody,
} from "../fakes/anthropicMock";
import { TurnKind, type MockTurn } from "../fakes/mockTurn";

import { firstReadyWindow } from "./appWindow";
import { anthropicTranscript } from "./orchestratorScript";
import {
  KEY_A,
  KEY_B,
  ROTATION_COMMAND,
  ROTATION_PROMPT,
  createCleanupStack,
  createRotationWorkspace,
  gitOutput,
  readEffectLines,
  rotationAgentEnv,
  type CleanupStack,
  type RotationWorkspace,
} from "./rotationFixture";

const ROOT_DIR = join(import.meta.dirname, "..", "..");
const USER_DATA_DIR_ENV = "CODEWEAVE_USER_DATA_DIR";
const TEST_AGENT_ENV_VAR = "CODEWEAVE_TEST_AGENT_ENV";
const STEP_TIMEOUT_MS = 120_000;
const SANDBOX_FLAGS =
  process.env.CI !== undefined && process.platform === "linux"
    ? ["--no-sandbox"]
    : [];
const BASH_TOOL = "Bash";
const DONE_TEXT = "done";
const EFFECTS_FILE = "effects.log";
const EFFECT_LINE = "deploy-side-effect";
const WORKTREE_TITLE_PREFIX = `${WORKTREE_STRINGS.headerPathLabel}: `;
const WORKTREE_BRANCH_PATTERN = new RegExp(`^${SESSION_BRANCH_PREFIX}`);

interface SessionApp {
  readonly page: Page;
  readonly workspace: RotationWorkspace;
}

async function launchApp(
  userData: string,
  repo: string,
  mockUrl: string,
): Promise<ElectronApplication> {
  const app = await electron.launch({
    args: [".", ...SANDBOX_FLAGS],
    cwd: ROOT_DIR,
    env: {
      ...process.env,
      [USER_DATA_DIR_ENV]: userData,
      [TEST_AGENT_ENV_VAR]: JSON.stringify(rotationAgentEnv(mockUrl)),
    },
  });
  await app.evaluate(
    ({ dialog }, { folder }) => {
      dialog.showOpenDialog = () =>
        Promise.resolve({ canceled: false, filePaths: [folder] });
    },
    { folder: repo },
  );
  return app;
}

function sessionTurn(body: MessagesBody): MockTurn {
  return anthropicTranscript(body).calls.length === 0
    ? {
        kind: TurnKind.tool,
        name: BASH_TOOL,
        input: { command: ROTATION_COMMAND, description: "record effect" },
      }
    : { kind: TurnKind.text, text: DONE_TEXT };
}

function worktreePathOf(title: string | null): string {
  if (title?.startsWith(WORKTREE_TITLE_PREFIX) !== true) {
    throw new Error(`worktree header has no path title: ${String(title)}`);
  }
  return title.slice(WORKTREE_TITLE_PREFIX.length);
}

async function openSessionApp(cleanup: CleanupStack): Promise<SessionApp> {
  const workspace = await createRotationWorkspace(PermissionProfile.unattended);
  cleanup.add(() => workspace.dispose());
  const mock = await startAnthropicMock({
    scenarios: { [KEY_A]: MockScenario.ok, [KEY_B]: MockScenario.ok },
    toolCommand: ROTATION_COMMAND,
    respond: sessionTurn,
  });
  cleanup.add(() => mock.close());
  const app = await launchApp(workspace.userData, workspace.repo, mock.url);
  cleanup.add(() => app.close());
  const page = await firstReadyWindow(app);
  return { page, workspace };
}

async function startWorktreeSession(page: Page, repo: string): Promise<string> {
  const currentBranch = (
    await gitOutput(repo, ["branch", "--show-current"])
  ).trim();
  await page
    .getByRole("checkbox", { name: WORKTREE_STRINGS.startToggle })
    .check();
  await page.getByRole("button", { name: "Choose folder…" }).click();
  const base = page.getByRole("combobox", {
    name: WORKTREE_STRINGS.baseBranchLabel,
  });
  await expect(base).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await expect(base).toHaveValue(currentBranch);
  await page.getByRole("button", { name: "Start session" }).click();
  const header = page.getByLabel(WORKTREE_STRINGS.headerBranchLabel);
  await expect(header).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await expect(header).toHaveText(WORKTREE_BRANCH_PATTERN);
  const worktreePath = worktreePathOf(await header.getAttribute("title"));
  const worktreesDir = join(dirname(repo), FLOW_WORKTREES_DIR);
  expect(worktreePath.startsWith(`${worktreesDir}${sep}`)).toBe(true);
  return worktreePath;
}

async function runAgentInWorktree(
  page: Page,
  worktreePath: string,
): Promise<void> {
  await page.getByPlaceholder("Describe the task").fill(ROTATION_PROMPT);
  await page.getByRole("button", { name: "Send" }).click();
  const effectsPath = join(worktreePath, EFFECTS_FILE);
  await expect
    .poll(() => existsSync(effectsPath), { timeout: STEP_TIMEOUT_MS })
    .toBe(true);
  await expect
    .poll(async () => readEffectLines(worktreePath), {
      timeout: STEP_TIMEOUT_MS,
    })
    .toContain(EFFECT_LINE);
}

async function removeWorktree(page: Page, worktreePath: string): Promise<void> {
  await page.getByRole("button", { name: "End session" }).click();
  await page.getByRole("button", { name: "Close session" }).click();
  const dialog = page.getByRole("dialog", {
    name: WORKTREE_STRINGS.dialogTitle,
  });
  await expect(dialog).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await dialog
    .getByRole("button", { name: WORKTREE_STRINGS.removeAction })
    .click();
  await expect(
    dialog.getByRole("heading", { name: WORKTREE_STRINGS.confirmTitle }),
  ).toBeVisible();
  await dialog
    .getByRole("button", { name: WORKTREE_STRINGS.confirmAction })
    .click();
  await expect
    .poll(() => existsSync(worktreePath), { timeout: STEP_TIMEOUT_MS })
    .toBe(false);
}

async function expectWorktreeBranchGone(repo: string): Promise<void> {
  await expect
    .poll(
      async () =>
        (
          await gitOutput(repo, [
            "branch",
            "--list",
            `${SESSION_BRANCH_PREFIX}*`,
          ])
        ).trim(),
      { timeout: STEP_TIMEOUT_MS },
    )
    .toBe("");
}

test("session_worktree_runs_agent_in_its_own_worktree_and_removes_it", async () => {
  const cleanup = createCleanupStack();
  try {
    const { page, workspace } = await openSessionApp(cleanup);
    const worktreePath = await startWorktreeSession(page, workspace.repo);
    await runAgentInWorktree(page, worktreePath);
    expect(existsSync(join(workspace.repo, EFFECTS_FILE))).toBe(false);
    await removeWorktree(page, worktreePath);
    await expectWorktreeBranchGone(workspace.repo);
  } finally {
    await cleanup.run();
  }
});

test("unchecked_folder_pick_starts_in_the_project_folder", async () => {
  const cleanup = createCleanupStack();
  try {
    const { page, workspace } = await openSessionApp(cleanup);
    await page.getByRole("button", { name: "Choose folder…" }).click();
    await expect(page.locator(".session-head .cwd")).toHaveText(
      workspace.repo,
      { timeout: STEP_TIMEOUT_MS },
    );
    await expect(
      page.getByRole("button", { name: "Start session" }),
    ).toHaveCount(0);
    await expect(
      page.getByLabel(WORKTREE_STRINGS.headerBranchLabel),
    ).toHaveCount(0);
  } finally {
    await cleanup.run();
  }
});
