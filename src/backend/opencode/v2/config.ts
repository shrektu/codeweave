import {
  bearerHeaders,
  declaredModels,
  type ApiKeyCredentials,
  type SessionConfigInput,
} from "../config";
import {
  FILE_REFERENCE_PREFIX,
  FILE_REFERENCE_SUFFIX,
  MCP_SERVER_TYPE_REMOTE,
  OPENAI_COMPATIBLE_PACKAGE,
  SHARE_DISABLED,
} from "../constants";

import {
  OpencodeV2Action,
  OpencodeV2Effect,
  POLICY_PROVIDER_USE,
  RESOURCE_WILDCARD,
  UPDATE_DISABLED,
} from "./constants";

export interface OpencodeV2Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: OpencodeV2Effect;
}

export interface OpencodeV2ProviderConfig {
  readonly package?: string;
  readonly settings: { readonly apiKey: string; readonly baseURL?: string };
  readonly models?: Readonly<Record<string, { readonly name: string }>>;
}

export interface OpencodeV2McpServer {
  readonly type: typeof MCP_SERVER_TYPE_REMOTE;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly codemode: false;
}

export interface OpencodeV2SessionConfig {
  readonly mcp?: {
    readonly servers: Readonly<Record<string, OpencodeV2McpServer>>;
  };
  readonly model: string;
  readonly update: typeof UPDATE_DISABLED;
  readonly share: typeof SHARE_DISABLED;
  readonly experimental: { readonly todo: true };
  readonly agents: { readonly title: { readonly model: string } };
  readonly permissions: readonly OpencodeV2Rule[];
  readonly policies: readonly OpencodeV2Rule[];
  readonly providers: Readonly<Record<string, OpencodeV2ProviderConfig>>;
}

const ASKED_ACTIONS: readonly string[] = [
  OpencodeV2Action.shell,
  OpencodeV2Action.edit,
  OpencodeV2Action.webfetch,
  OpencodeV2Action.externalDirectory,
];

function providerConfig(
  credentials: ApiKeyCredentials,
  keyFilePath: string,
): OpencodeV2ProviderConfig {
  const apiKey = `${FILE_REFERENCE_PREFIX}${keyFilePath}${FILE_REFERENCE_SUFFIX}`;
  if (credentials.baseUrl === null) {
    return { settings: { apiKey } };
  }
  return {
    package: OPENAI_COMPATIBLE_PACKAGE,
    settings: { apiKey, baseURL: credentials.baseUrl },
    models: declaredModels(credentials),
  };
}

export interface OpencodeV2CatalogConfig {
  readonly update: typeof UPDATE_DISABLED;
  readonly share: typeof SHARE_DISABLED;
  readonly policies: readonly OpencodeV2Rule[];
  readonly providers: Readonly<Record<string, OpencodeV2ProviderConfig>>;
}

export function buildV2CatalogConfig(
  keyFile: string,
  providerIds: readonly string[],
): OpencodeV2CatalogConfig {
  const apiKey = `${FILE_REFERENCE_PREFIX}${keyFile}${FILE_REFERENCE_SUFFIX}`;
  return {
    update: UPDATE_DISABLED,
    share: SHARE_DISABLED,
    policies: [
      {
        action: POLICY_PROVIDER_USE,
        resource: RESOURCE_WILDCARD,
        effect: OpencodeV2Effect.deny,
      },
      ...providerIds.map((id) => ({
        action: POLICY_PROVIDER_USE,
        resource: id,
        effect: OpencodeV2Effect.allow,
      })),
    ],
    providers: Object.fromEntries(
      providerIds.map((id) => [id, { settings: { apiKey } }]),
    ),
  };
}

export function buildV2SessionConfig(
  input: SessionConfigInput,
): OpencodeV2SessionConfig {
  const { credentials } = input;
  const qualified = `${credentials.providerId}/${credentials.model}`;
  return {
    ...(input.tools === undefined
      ? {}
      : {
          mcp: {
            servers: {
              [input.tools.server]: {
                type: MCP_SERVER_TYPE_REMOTE,
                url: input.tools.url,
                headers: bearerHeaders(input.tools),
                codemode: false,
              },
            },
          },
        }),
    model: qualified,
    update: UPDATE_DISABLED,
    share: SHARE_DISABLED,
    experimental: { todo: true },
    agents: { title: { model: qualified } },
    permissions: ASKED_ACTIONS.map((action) => ({
      action,
      resource: RESOURCE_WILDCARD,
      effect: OpencodeV2Effect.ask,
    })),
    policies: [
      {
        action: POLICY_PROVIDER_USE,
        resource: RESOURCE_WILDCARD,
        effect: OpencodeV2Effect.deny,
      },
      {
        action: POLICY_PROVIDER_USE,
        resource: credentials.providerId,
        effect: OpencodeV2Effect.allow,
      },
    ],
    providers:
      input.keyFilePath === null
        ? {}
        : {
            [credentials.providerId]: providerConfig(
              input.credentials,
              input.keyFilePath,
            ),
          },
  };
}
