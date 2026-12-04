import { defineConfig } from "@playwright/test";

const TEST_TIMEOUT_MS = 60_000;

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.spec.ts",
  testIgnore: [
    "rotation.spec.ts",
    "codexRotation.spec.ts",
    "opencodeRotation.spec.ts",
    "agyRotation.spec.ts",
    "agyEditDiff.spec.ts",
    "editReview.spec.ts",
    "flowRun.spec.ts",
    "flowLibrary.spec.ts",
    "agentEditor.spec.ts",
    "orchestrator.spec.ts",
    "transcript.spec.ts",
    "permissionModes.spec.ts",
    "noFolderStart.spec.ts",
    "taskList.spec.ts",
    "sessionWorktree.spec.ts",
  ],
  timeout: TEST_TIMEOUT_MS,
  workers: 1,
  reporter: "list",
});
