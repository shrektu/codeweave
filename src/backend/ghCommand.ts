import { IpcError, IpcErrorCode } from "../shared/protocol";

import {
  WINDOWS_CMD_ARGS,
  WINDOWS_CMD_FALLBACK,
  WINDOWS_PLATFORM,
  WINDOWS_SHIM_PATTERN,
} from "./codex/constants";

const CMD_UNQUOTABLE_PATTERN = /["%!\r\n]/;
const CMD_QUOTE = '"';
const CMD_ARGUMENT_SEPARATOR = " ";

export interface GhCommandInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly comSpec?: string | undefined;
}

export interface GhCommand {
  readonly command: string;
  readonly args: string[];
  readonly windowsVerbatimArguments?: boolean;
}

function quoted(value: string): string {
  return `${CMD_QUOTE}${value}${CMD_QUOTE}`;
}

function runsThroughCmd(input: GhCommandInput): boolean {
  return (
    input.platform === WINDOWS_PLATFORM &&
    WINDOWS_SHIM_PATTERN.test(input.executable)
  );
}

export function buildGhCommand(input: GhCommandInput): GhCommand {
  if (!runsThroughCmd(input)) {
    return { command: input.executable, args: [...input.args] };
  }
  const parts = [input.executable, ...input.args];
  const unquotable = parts.find((part) => CMD_UNQUOTABLE_PATTERN.test(part));
  if (unquotable !== undefined) {
    throw new IpcError(
      IpcErrorCode.VALIDATION,
      `The GitHub CLI cannot be started with this value: ${JSON.stringify(unquotable)}`,
    );
  }
  return {
    command: input.comSpec ?? WINDOWS_CMD_FALLBACK,
    args: [
      ...WINDOWS_CMD_ARGS,
      quoted(parts.map(quoted).join(CMD_ARGUMENT_SEPARATOR)),
    ],
    windowsVerbatimArguments: true,
  };
}
