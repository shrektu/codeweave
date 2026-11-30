import { readFile } from "node:fs/promises";

import type { ImageMimeType } from "../domain/attachments";
import type { AgentEvent } from "../domain/events";
import type { Account, PermissionProfile } from "../domain/types";

import type { StopResult } from "./process/container";

export interface AgentToolAccess {
  readonly server: string;
  readonly url: string;
  readonly token: string;
  readonly toolNames: readonly string[];
}

export interface AgentResumeSpec {
  readonly nativeSessionId: string;
}

export interface AgentStartSpec {
  readonly account: Account;
  readonly cwd: string;
  readonly profile: PermissionProfile;
  readonly nativePlan: boolean;
  readonly runId: string;
  readonly executable: string;
  readonly tools?: AgentToolAccess;
  readonly resume?: AgentResumeSpec;
}

export const AgentStartFailure = {
  needsLogin: "needs_login",
  error: "error",
  unavailable: "unavailable",
} as const;
export type AgentStartFailure =
  (typeof AgentStartFailure)[keyof typeof AgentStartFailure];

export interface PromptImage {
  readonly path: string;
  readonly mimeType: ImageMimeType;
  readonly name: string;
}

export interface PromptImageData {
  readonly mimeType: ImageMimeType;
  readonly name: string;
  readonly dataBase64: string;
}

export async function readPromptImages(
  images: readonly PromptImage[] | undefined,
): Promise<PromptImageData[]> {
  return Promise.all(
    (images ?? []).map(async (image) => ({
      mimeType: image.mimeType,
      name: image.name,
      dataBase64: (await readFile(image.path)).toString("base64"),
    })),
  );
}

export interface TurnOptions {
  readonly model: string | null;
  readonly images?: readonly PromptImage[];
}

export interface AgentHandle {
  readonly accountId: string;
  readonly runId: string;
  readonly nativeSessionId: string | null;
  readonly resumed: boolean;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  prompt(text: string, options: TurnOptions): Promise<void>;
  compact?(): Promise<void>;
  answerPermission(requestId: string, optionId: string): void;
  setProfile(profile: PermissionProfile): Promise<void>;
  cancel(): Promise<void>;
  stop(graceMs: number): Promise<StopResult>;
}

export type AgentStartResult =
  | { readonly ok: true; readonly handle: AgentHandle }
  | {
      readonly ok: false;
      readonly reason: AgentStartFailure;
      readonly message: string;
    };

export interface AgentAdapter {
  start(spec: AgentStartSpec): Promise<AgentStartResult>;
}

export class UnknownPermissionError extends Error {
  constructor(requestId: string) {
    super(`No pending permission request: ${requestId}`);
    this.name = "UnknownPermissionError";
  }
}

export class TurnInProgressError extends Error {
  constructor(runId: string) {
    super(`A turn is already running: ${runId}`);
    this.name = "TurnInProgressError";
  }
}

export class InvalidOptionError extends Error {
  constructor(requestId: string, optionId: string) {
    super(`Option ${optionId} is not offered by request ${requestId}`);
    this.name = "InvalidOptionError";
  }
}
