import { join } from "node:path";

import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";

import { PermissionProfile } from "../../src/domain/types";
import {
  ENABLE_TOOL_SEARCH_ENV,
  FLAG_DISABLED,
} from "../../src/backend/constants";
import { TASK_LIST_STRINGS } from "../../src/renderer/components/taskListStrings";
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
const TODO_WRITE_TOOL = "TodoWrite";
const TASK_CREATE_TOOL = "TaskCreate";
const PARSER_TASK = "Write the parser";
const TESTS_TASK = "Add tests";
const TESTS_ACTIVE_FORM = "Adding tests";
const IN_PROGRESS = "in_progress";
const PENDING = "pending";
const PROMPT = "Plan the parser work";
const DONE_TEXT = "done";
const DONE_OF_TWO = 0;
const TWO_TASKS = 2;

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
      [TEST_AGENT_ENV_VAR]: JSON.stringify({
        ...rotationAgentEnv(mockUrl),
        [ENABLE_TOOL_SEARCH_ENV]: FLAG_DISABLED,
      }),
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

function taskCreateTurn(subject: string): MockTurn {
  return {
    kind: TurnKind.tool,
    name: TASK_CREATE_TOOL,
    input: { subject, description: subject, activeForm: subject },
  };
}

function taskListTurn(body: MessagesBody): MockTurn | undefined {
  const tools = (body.tools ?? []).map((tool) => tool.name);
  const { calls } = anthropicTranscript(body);
  if (tools.includes(TODO_WRITE_TOOL)) {
    return calls.length === 0
      ? {
          kind: TurnKind.tool,
          name: TODO_WRITE_TOOL,
          input: {
            todos: [
              {
                content: PARSER_TASK,
                status: IN_PROGRESS,
                activeForm: PARSER_TASK,
              },
              {
                content: TESTS_TASK,
                status: PENDING,
                activeForm: TESTS_ACTIVE_FORM,
              },
            ],
          },
        }
      : { kind: TurnKind.text, text: DONE_TEXT };
  }
  if (!tools.includes(TASK_CREATE_TOOL)) {
    throw new Error(`no task list tool offered; offered: ${tools.join(", ")}`);
  }
  switch (calls.length) {
    case 0:
      return taskCreateTurn(PARSER_TASK);
    case 1:
      return taskCreateTurn(TESTS_TASK);
    default:
      return { kind: TurnKind.text, text: DONE_TEXT };
  }
}

async function openPage(
  cleanup: ReturnType<typeof createCleanupStack>,
): Promise<Page> {
  const workspace = await createRotationWorkspace(PermissionProfile.ask);
  cleanup.add(() => workspace.dispose());
  const mock = await startAnthropicMock({
    scenarios: { [KEY_A]: MockScenario.ok, [KEY_B]: MockScenario.ok },
    toolCommand: "true",
    respond: taskListTurn,
  });
  cleanup.add(() => mock.close());
  const app = await launchApp(workspace.userData, workspace.repo, mock.url);
  cleanup.add(() => app.close());
  const page = await firstReadyWindow(app);
  await page.getByRole("button", { name: "Choose folder…" }).click();
  await page.getByPlaceholder("Describe the task").fill(PROMPT);
  await page.getByRole("button", { name: "Send" }).click();
  return page;
}

test("task_list_shows_updates_in_the_transcript_and_the_tab", async () => {
  const cleanup = createCleanupStack();
  try {
    const page = await openPage(cleanup);

    const card = page.getByRole("region", {
      name: TASK_LIST_STRINGS.cardTitle,
    });
    await expect(card).toBeVisible({ timeout: STEP_TIMEOUT_MS });
    await expect(card.getByText(PARSER_TASK)).toBeVisible({
      timeout: STEP_TIMEOUT_MS,
    });
    await expect(card.getByText(TESTS_TASK)).toBeVisible({
      timeout: STEP_TIMEOUT_MS,
    });

    const tabLabel = TASK_LIST_STRINGS.tabLabelWithProgress(
      DONE_OF_TWO,
      TWO_TASKS,
    );
    await page.getByRole("tab", { name: tabLabel }).click();
    const panel = page.getByRole("tabpanel", { name: tabLabel });
    await expect(panel.getByText(PARSER_TASK)).toBeVisible({
      timeout: STEP_TIMEOUT_MS,
    });
    await expect(panel.getByText(TESTS_TASK)).toBeVisible({
      timeout: STEP_TIMEOUT_MS,
    });
  } finally {
    await cleanup.run();
  }
});
