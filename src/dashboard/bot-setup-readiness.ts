import { getSandboxImage, type SandboxImageDefinition } from "../contracts/sandbox-images";
import {
  CUSTOM_PROVIDER_API_IDS,
  CUSTOM_PROVIDER_ID_PATTERN,
  DEFAULT_CHAIN_NAME,
  MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH,
  MODEL_ROLE_IDS,
  PROVIDER_IDS,
  assertCustomProviderModelIds,
  assertCustomProviderModelsMeta,
  botSetupConfigsStatements,
  decodeBotSetupConfigs,
  isLegacyRuntimeClaimedId,
  isValidCustomProviderBaseUrl,
  parseModelChain,
  type AppConfigBatchResult,
  type AppConfigD1,
  type AppConfigStatement,
  type BotSetupConfig,
} from "./app-config-store";
import { runtimeProviderId } from "../contracts/provider-catalog.generated";
import { findFailingSelector, selectorBase } from "./model-membership";

export type BotSetupReadiness = {
  ready: boolean;
  reason:
    | "unavailable"
    | "archived"
    | "runtime_unavailable"
    | "model_chain_missing"
    | "provider_configuration_missing"
    | "configuration_invalid"
    | "shared_unconfigured"
    | null;
};

function notReady(reason: Exclude<BotSetupReadiness["reason"], null>): BotSetupReadiness {
  return { ready: false, reason };
}

export function classifyBotSetupReadiness(
  config: BotSetupConfig | null,
  image: SandboxImageDefinition | undefined,
): BotSetupReadiness {
  if (!image?.enabled || image.runtime !== "omp") return notReady("runtime_unavailable");
  if (config === null) return notReady("configuration_invalid");
  const defaultChain = config.chains.find((row) => row.name === DEFAULT_CHAIN_NAME);
  if (!defaultChain || parseModelChain(defaultChain.chain).length === 0) return notReady("model_chain_missing");
  if (defaultChain.is_default !== 1 || config.chains.some((row) => row !== defaultChain && row.is_default !== 0)) {
    return notReady("configuration_invalid");
  }
  const chains = new Map(config.chains.map((row) => [row.name, row.chain]));
  const referenced = new Set([DEFAULT_CHAIN_NAME]);
  for (const seat of config.seats) {
    if (!MODEL_ROLE_IDS.includes(seat.role) || !chains.has(seat.chain_name)) {
      return notReady("configuration_invalid");
    }
    referenced.add(seat.chain_name);
  }
  const custom = new Map(config.custom.map((row) => [row.provider_id, row]));
  for (const name of referenced) {
    const selectors = parseModelChain(chains.get(name));
    if (selectors.length === 0) return notReady("configuration_invalid");
    for (const selector of selectors) {
      const parsed = selectorBase(selector);
      if (parsed === null || parsed.literal.trim() === "") return notReady("configuration_invalid");
      // A materialized template/custom declaration owns its provider id even
      // when that id was also a retired builtin (openai, anthropic) — the same
      // declaration-first precedence the selector membership check uses.
      const declaration = custom.get(parsed.provider);
      if (declaration !== undefined) {
        if (!declaration.has_keys) return notReady("provider_configuration_missing");
        if (!CUSTOM_PROVIDER_ID_PATTERN.test(declaration.provider_id) ||
            !CUSTOM_PROVIDER_API_IDS.includes(declaration.api) ||
            !isValidCustomProviderBaseUrl(declaration.base_url) ||
            declaration.base_url.length > MAX_CUSTOM_PROVIDER_BASE_URL_LENGTH) {
          return notReady("configuration_invalid");
        }
        try {
          assertCustomProviderModelIds(declaration.model_ids);
          assertCustomProviderModelsMeta(declaration.models_meta, declaration.model_ids);
        } catch {
          return notReady("configuration_invalid");
        }
        continue;
      }
      // The builtin tier is `opencode` alone, but ids it retired keep working
      // for stored keys and chains; both are compared by runtime id so a
      // `gemini` selector is satisfied by a stored `google` key.
      if (PROVIDER_IDS.includes(parsed.provider) || isLegacyRuntimeClaimedId(parsed.provider)) {
        const runtime = runtimeProviderId(parsed.provider);
        if (!config.providers.some((provider) => runtimeProviderId(provider) === runtime)) {
          return notReady("provider_configuration_missing");
        }
        continue;
      }
      return notReady("provider_configuration_missing");
    }
    if (findFailingSelector(selectors, config.verified, config.custom) !== null) {
      return notReady("configuration_invalid");
    }
  }
  return { ready: true, reason: null };
}

type AccessibleBot = {
  id: string;
  workspace_id: string;
  sandbox_image_id: string;
  archived_at: string | null;
};

export function botSetupReadinessStatements(
  db: AppConfigD1,
  workspaceId: string,
  botIds: readonly string[],
): AppConfigStatement[] {
  const ids = [...new Set(botIds)];
  if (ids.length === 0) return [];
  return [
    db
      .prepare(
        `SELECT b.id, b.workspace_id, b.sandbox_image_id, b.archived_at
           FROM review_bots b
           JOIN workspaces owner ON owner.id = b.workspace_id AND owner.deleted_at IS NULL
          WHERE b.id IN (SELECT value FROM json_each(?1))
            AND b.deleted_at IS NULL
            AND (b.workspace_id = ?2 OR b.scope = 'shared')
            AND EXISTS (SELECT 1 FROM workspaces viewer WHERE viewer.id = ?2 AND viewer.deleted_at IS NULL)`,
      )
      .bind(JSON.stringify(ids), workspaceId),
    ...botSetupConfigsStatements(db, ids),
  ];
}

export function decodeBotSetupReadiness(
  workspaceId: string,
  botIds: readonly string[],
  results: readonly Pick<AppConfigBatchResult, "results">[],
): Map<string, BotSetupReadiness> {
  const ids = [...new Set(botIds)];
  const readiness = new Map(ids.map((id) => [id, notReady("unavailable")]));
  if (ids.length === 0) return readiness;
  const botRows = (results[0]?.results ?? []) as AccessibleBot[];
  const unarchivedIds = botRows.filter((bot) => bot.archived_at === null).map((bot) => bot.id);
  const configs = decodeBotSetupConfigs(unarchivedIds, results.slice(1));
  for (const bot of botRows) {
    const status =
      bot.archived_at !== null
        ? notReady("archived")
        : classifyBotSetupReadiness(configs.get(bot.id) ?? null, getSandboxImage(bot.sandbox_image_id));
    const sharedConfigMissing =
      status.reason === "model_chain_missing" ||
      status.reason === "provider_configuration_missing" ||
      status.reason === "configuration_invalid";
    const shared = sharedConfigMissing ? notReady("shared_unconfigured") : notReady("unavailable");
    readiness.set(bot.id, bot.workspace_id === workspaceId || status.ready ? status : shared);
  }
  return readiness;
}

export async function readBotSetupReadiness(
  db: AppConfigD1,
  workspaceId: string,
  botIds: readonly string[],
): Promise<Map<string, BotSetupReadiness>> {
  const statements = botSetupReadinessStatements(db, workspaceId, botIds);
  if (statements.length === 0) return new Map();
  const results = await db.batch(statements);
  return decodeBotSetupReadiness(workspaceId, botIds, results);
}
