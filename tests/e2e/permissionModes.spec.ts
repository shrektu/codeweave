import { join } from "node:path";

import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page,
} from "@playwright/test";

import { PermissionProfile } from "../../src/domain/types";
import { MockScenario, startAnthropicMock } from "../fakes/anthropicMock";

import { firstReadyWindow } from "./appWindow";
import {
  KEY_A,
  KEY_B,
  ROTATION_COMMAND,
  ROTATION_PROMPT,
  createCleanupStack,
  createRotationWorkspace,
  rotationAgentEnv,
} from "./rotationFixture";

const ROOT_DIR = join(import.meta.dirname, "..", "..");
const USER_DATA_DIR_ENV = "CODEWEAVE_USER_DATA_DIR";
const TEST_AGENT_ENV_VAR = "CODEWEAVE_TEST_AGENT_ENV";
const STEP_TIMEOUT_MS = 120_000;
const SANDBOX_FLAGS =
  process.env.CI !== undefined && process.platform === "linux"
    ? ["--no-sandbox"]
    : [];
const MODE_SELECT_LABEL = "Permission mode";
const RULE_TEXT = "npm test";
const BYPASS_CHIP = ".mode-chip";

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

async function openSettings(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Settings" }).click();
  return page.getByRole("dialog", { name: "Settings" });
}

test("allowlist_rule_persists_across_settings_reopen", async () => {
  const cleanup = createCleanupStack();
  try {
    const workspace = await createRotationWorkspace(PermissionProfile.ask);
    cleanup.add(() => workspace.dispose());
    const mock = await startAnthropicMock({
      scenarios: { [KEY_A]: MockScenario.ok, [KEY_B]: MockScenario.ok },
      toolCommand: ROTATION_COMMAND,
      replyText: () => "ok",
    });
    cleanup.add(() => mock.close());
    const app = await launchApp(workspace.userData, workspace.repo, mock.url);
    cleanup.add(() => app.close());
    const page = await firstReadyWindow(app);

    const settings = await openSettings(page);
    const allowlist = settings.getByRole("group", { name: "Allowlist" });
    await expect(allowlist.getByText("No rules added yet.")).toBeVisible();
    await allowlist.getByRole("textbox", { name: "Rule" }).fill(RULE_TEXT);
    await allowlist.getByRole("button", { name: "Add rule" }).click();
    await expect(allowlist.getByText(RULE_TEXT)).toBeVisible();
    await settings.getByRole("button", { name: "Close" }).click();
    await expect(settings).toHaveCount(0);

    const reopened = await openSettings(page);
    const rules = reopened.getByRole("group", { name: "Allowlist" });
    await expect(rules.getByText(RULE_TEXT)).toBeVisible();
    await rules.getByRole("button", { name: `Remove ${RULE_TEXT}` }).click();
    await expect(rules.getByText(RULE_TEXT)).toHaveCount(0);
  } finally {
    await cleanup.run();
  }
});

test("session_mode_switches_to_ask_and_confirms_bypass", async () => {
  const cleanup = createCleanupStack();
  try {
    const workspace = await createRotationWorkspace(
      PermissionProfile.unattended,
    );
    cleanup.add(() => workspace.dispose());
    const mock = await startAnthropicMock({
      scenarios: { [KEY_A]: MockScenario.ok, [KEY_B]: MockScenario.ok },
      toolCommand: ROTATION_COMMAND,
      replyText: () => "ok",
    });
    cleanup.add(() => mock.close());
    const app = await launchApp(workspace.userData, workspace.repo, mock.url);
    cleanup.add(() => app.close());
    const page = await firstReadyWindow(app);

    await page.getByRole("button", { name: "Choose folder…" }).click();
    await page.getByPlaceholder("Describe the task").fill(ROTATION_PROMPT);
    await page.getByRole("button", { name: "Send" }).click();

    const modeSelect = page.getByRole("combobox", {
      name: MODE_SELECT_LABEL,
    });
    await expect(modeSelect).toBeVisible({ timeout: STEP_TIMEOUT_MS });

    await modeSelect.selectOption("ask");
    await expect(modeSelect).toHaveValue("ask");

    await modeSelect.selectOption("bypass");
    const confirm = page.getByRole("dialog", {
      name: "Switch to Bypass mode?",
    });
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "Switch to Bypass" }).click();

    await expect(page.locator(BYPASS_CHIP)).toHaveText("Bypass", {
      timeout: STEP_TIMEOUT_MS,
    });
  } finally {
    await cleanup.run();
  }
});
