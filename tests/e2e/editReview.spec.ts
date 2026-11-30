import { readFile, writeFile } from "node:fs/promises";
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
import { DIFF_REVIEW_STRINGS } from "../../src/renderer/components/diffReviewStrings";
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
const NOTES_FILE = "notes.txt";
const PROMPT = "Update the notes file";
const EDIT_TOOL = "Edit";
const DONE_TEXT = "notes updated";
const INITIAL_NOTES = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "hotel",
  "india",
  "juliet",
  "",
].join("\n");
const FULLY_APPLIED_NOTES = [
  "alpha",
  "BRAVO",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "HOTEL",
  "india",
  "juliet",
  "",
].join("\n");
interface EditChange {
  readonly oldString: string;
  readonly newString: string;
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

function editTurn(notesPath: string, change: EditChange): MockTurn {
  return {
    kind: TurnKind.tool,
    name: EDIT_TOOL,
    input: {
      file_path: notesPath,
      old_string: change.oldString,
      new_string: change.newString,
    },
  };
}

function respondWith(
  notesPath: string,
  changes: readonly EditChange[],
): (body: MessagesBody) => MockTurn {
  const turns = changes.map((change) => editTurn(notesPath, change));
  return (body) => {
    const { calls } = anthropicTranscript(body);
    return turns[calls.length] ?? { kind: TurnKind.text, text: DONE_TEXT };
  };
}

async function startEditSession(
  cleanup: ReturnType<typeof createCleanupStack>,
  changes: readonly EditChange[],
): Promise<{ readonly page: Page; readonly notesPath: string }> {
  const workspace = await createRotationWorkspace(PermissionProfile.ask);
  cleanup.add(() => workspace.dispose());
  const notesPath = join(workspace.repo, NOTES_FILE);
  await writeFile(notesPath, INITIAL_NOTES);
  const mock = await startAnthropicMock({
    scenarios: { [KEY_A]: MockScenario.ok, [KEY_B]: MockScenario.ok },
    toolCommand: ROTATION_COMMAND,
    respond: respondWith(notesPath, changes),
  });
  cleanup.add(() => mock.close());
  const app = await launchApp(workspace.userData, workspace.repo, mock.url);
  cleanup.add(() => app.close());
  const page = await firstReadyWindow(app);
  await page.getByRole("button", { name: "Choose folder…" }).click();
  await page.getByPlaceholder("Describe the task").fill(PROMPT);
  await page.getByRole("button", { name: "Send" }).click();
  return { page, notesPath };
}

function editCard(page: Page): Locator {
  return page.getByRole("group", { name: DIFF_REVIEW_STRINGS.reviewCardTitle });
}

async function approveEdit(page: Page, addedLine: string): Promise<void> {
  const card = editCard(page);
  await expect(card).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await expect(card.getByText(addedLine)).toBeVisible({
    timeout: STEP_TIMEOUT_MS,
  });
  await card
    .getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewAccept })
    .click();
  await expect(card).toHaveCount(0, { timeout: STEP_TIMEOUT_MS });
}

test("edit_review_approves_and_refuses_claude_revert", async () => {
  const cleanup = createCleanupStack();
  try {
    const { page, notesPath } = await startEditSession(cleanup, [
      { oldString: "bravo", newString: "BRAVO" },
      { oldString: "hotel", newString: "HOTEL" },
    ]);

    await approveEdit(page, "+BRAVO");
    await approveEdit(page, "+HOTEL");
    await expect
      .poll(() => readFile(notesPath, "utf8"), { timeout: STEP_TIMEOUT_MS })
      .toBe(FULLY_APPLIED_NOTES);

    await page.getByRole("tab", { name: /Edited files/ }).click();
    const panel = page.getByRole("tabpanel", { name: /Edited files/ });
    await expect(
      panel.getByText(DIFF_REVIEW_STRINGS.revertExplainer),
    ).toBeVisible({ timeout: STEP_TIMEOUT_MS });
    await panel.getByRole("button", { name: /notes\.txt/ }).click();
    const hunkButtons = panel.getByRole("button", {
      name: new RegExp(DIFF_REVIEW_STRINGS.revertHunk),
    });
    await expect(hunkButtons).toHaveCount(2, { timeout: STEP_TIMEOUT_MS });
    for (const hunk of await hunkButtons.all()) {
      await expect(hunk).toBeDisabled();
      await expect(hunk).toHaveAccessibleDescription(
        DIFF_REVIEW_STRINGS.revertUnavailableInexact,
      );
    }
    const fileButton = panel.getByRole("button", {
      name: DIFF_REVIEW_STRINGS.revertFile,
    });
    await expect(fileButton).toBeDisabled();
    await expect(fileButton).toHaveAccessibleDescription(
      DIFF_REVIEW_STRINGS.revertUnavailableInexact,
    );
    expect(await readFile(notesPath, "utf8")).toBe(FULLY_APPLIED_NOTES);
  } finally {
    await cleanup.run();
  }
});

test("edit_review_reject_leaves_the_file_unchanged", async () => {
  const cleanup = createCleanupStack();
  try {
    const { page, notesPath } = await startEditSession(cleanup, [
      { oldString: "bravo", newString: "BRAVO" },
    ]);

    await expect(editCard(page)).toBeVisible({ timeout: STEP_TIMEOUT_MS });
    await editCard(page)
      .getByRole("button", { name: DIFF_REVIEW_STRINGS.reviewReject })
      .click();
    await expect(editCard(page)).toHaveCount(0, { timeout: STEP_TIMEOUT_MS });

    expect(await readFile(notesPath, "utf8")).toBe(INITIAL_NOTES);
  } finally {
    await cleanup.run();
  }
});
