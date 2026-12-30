/**
 * note: Container review-runner entry.
 *
 * Runs INSIDE the sandbox image and is invoked by the Worker consumer via
 * `exec` (the consumer wires the runtime in):
 *
 *   bun run /opt/runner/packages/runner/src/runner.ts --level <quick|default|deep> --input <json-file>
 *
 * Contract:
 *   - `--level` is the review tier (quick | default | deep); anything else is a
 *     usage error (the runtime itself rejects unknown levels as well);
 *   - `--input <json-file>` carries the review job as JSON:
 *       - `capabilityHosts` — REQUIRED array, EMPTY on every production
 *         run: the image declares no provider and no model. The runner ALWAYS
 *         synthesizes a COMPLETE per-review models.yml
 *         (/tmp/omp-agent-<uuid>/models.yml) — the App's own declarations plus
 *         this (empty) base — and rides that directory as the runtime
 *         `agentDir` (required for every run). A non-empty entry is still
 *         accepted for a runtime that ships its own base providers;
 *       - `worktreePath` (string) — the in-container PR clone path; defaults
 *         to the process cwd;
 *       - `reconFacts` (string[]) — per-seat recon facts (owner/repo#pr, head
 *         sha, diff stats, file scope); defaults to [];
 *       - `modelOverrides` (Record<string, string>) — per-agent selector
 *         chains; shape-guarded here, the role vocabulary and
 *         selector grammar live dashboard-side; absent = the legacy runtime
 *         input shape;
 *       - `customProviders` — an OPTIONAL array of keyless
 *         declarations `{ provider_id, base_url, api, model_ids }`; merged
 *         INTO the capability-host base of the synthesized models.yml (no
 *         apiKey pin, `auth: oauth`); each provider's key pool rides the STDIN
 *         credential payload under its own provider id and is loaded into the
 *         run's in-memory credential store; a
 *         declaration whose id collides with a base provider is skipped
 *         (base wins, AL-23-1) with a structured stderr warn
 *         (id + count, no keys); absent/empty = the (empty) base alone.
 *       - `tokenUsageNonce` (string) — the consumer-issued run nonce the
 *         token-usage side document is stamped with; the consumer drops a
 *         document whose nonce is absent, malformed or foreign, so a stale
 *         document a failed clear left behind can never be read as this
 *         run's usage;
 *   - stdout carries ONLY one JSON document: the mstar.review/v1 envelope
 *     (validated by validateMstarReviewV1 inside the runtime), OR — when the
 *     runner's own deadline evidence stops the review — the
 *     mstar.review-budget-exhausted/v1 signal ({ schema, seatsDispatched,
 *     seatsStopped }) the runtime throws as `RunnerBudgetExhausted`. The
 *     signal is produced by runner code only: no model payload can supply
 *     it. All diagnostics to stderr;
 *   - optional `--recheck-out <path>` (spec review-lifecycle
 *     §7.8): when the runtime result carries a recheck document, its JSON is
 *     written to <path> BEFORE the envelope reaches stdout (a write failure
 *     → exit 1, no stdout). The round's STATUS is written to
 *     RECHECK_STATUS_PATH when a flag was given and the document write (if
 *     any) succeeded — including when the document is null (budget skip, seat
 *     failure, invalid document) — so a round that produced no document is
 *     still attributable; that write is best-effort and never fails the run.
 *     No flag writes nothing — absent flag/file leaves legacy behavior
 *     byte-identical. MSTAR_RECHECK_STATUS_PATH redirects the status target
 *     for tests only: no test may write the path a real runner uses;
 *   - optional `--report-out <path>`: the OPTIONAL report side document —
 *     written only when the runtime produced a report, BEFORE the envelope
 *     reaches stdout. Unlike the recheck document it feeds narrative only, so
 *     a write failure is a structured `report_write_failed` warn and the
 *     validated envelope still publishes (exit 0); the sections render `none`.
 *     The side-channel targets this run uses (each `--*-out` path, plus the
 *     status path when a recheck flag was given) are REMOVED before the runtime
 *     starts: the paths are fixed, so a retry or a re-delivered job would
 *     otherwise see an earlier attempt's document where a skipped/failed seat
 *     wrote nothing. A removal failure exits 1 as well;
 *   - exit codes: 0 success, 1 runtime/I-O failure, 2 usage error. There is
 *     no summary-degrade path: any seat/parse/validation failure exits 1 and
 *     the consumer must not post or persist.
 *
 * Container environment (zero secrets in the image — the process environment
 * carries NO credential):
 *   - HARNESS_PLUGIN_ROOT=/opt/mstar-harness      (image-preinstalled harness)
 *   - PI_CODING_AGENT_DIR=/opt/omp-agent           (empty agent dir; the models.yml
 *                                                   the session reads is the synthesized
 *                                                   per-review file under `agentDir`)
 *   - OMP_REVIEW_MODEL                             (comma-separated selector chain)
 *
 * Credential transport: the consumer streams a versioned JSON payload
 * (`{"version":1,"pools":{"<providerId>":["k1",…]}}` — packages/shared/src/credential-payload.ts)
 * into this process's STDIN and closes the stream. The runner validates it
 * BEFORE any credential is written, resolves each pool key to the models.yml
 * provider id it serves, and loads those keys into an IN-MEMORY credential
 * store as stored `login` api_key rows before the session starts; that exact
 * instance rides `AgentRuntimeRunInput.authStorage` and is what every
 * `createAgentSession` call receives. No credential database is ever written,
 * so the session's own read/grep/glob (which the pinned SDK admits) have no
 * file to find. Diagnostics carry the provider id and the pool size only —
 * never a key value, never the payload.
 * An absent payload (empty stdin) is the keyless run shape — and so is an
 * interactive terminal: the documented local
 * `bun run packages/runner/src/runner.ts --level <tier> --input <json-file>` has no pipe,
 * so its TTY would never send EOF; the read is skipped there instead of
 * blocking.
 * The credential directory is per-run and holds only the non-secret synthesized
 * models.yml, so it is removed once the runtime has settled, on both the
 * success and the failure path (best-effort; a removal failure never replaces
 * the run's own outcome).
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage, ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import {
  isCiStatus,
  isReviewLevel,
  REVIEW_LEVELS,
  type AgentRuntime,
  type AgentRuntimeRunInput,
  type CapabilityHost,
  type CiStatus,
  type CustomProviderDeclaration,
  type CustomProviderModelMeta,
  type CustomProviderModelsMeta,
} from "../../shared/src/runtime";
import { enrichProxyAliasesCompat } from "./alias-compat";
import { logRunnerEvent, runnerEventLine } from "./logging";
import { anchorRecheckDeadline } from "./recheck";
import { ompAgentRuntime, parseModelSelectors } from "./runtime-omp";
import {
  attributeChain,
  attributionEntries,
  formatFailureAttribution,
  walkSeatGates,
} from "./seat-failover-probe";
import {
  type ModelsProxyAliasModel,
  type ModelsProxyAliasProvider,
  type ModelsProxyMode,
  writePerReviewModelsYaml,
} from "./models-synthesis";
import type { PoolManifest } from "../../shared/src/pool-manifest";
import {
  ReviewNoOutputFailure,
  isReviewBudgetExhaustedSignal,
  RunnerBudgetExhausted,
} from "../../shared/src/budget-exhausted-wire";
import { decodeCredentialPayloadWithMode } from "../../shared/src/credential-payload";
import { APPLIED_MODEL_PATH, type AppliedModelDoc } from "../../shared/src/runtime";
import {
  RECHECK_HEAD_CATALOG_PATH,
  RECHECK_STATUS_PATH,
  type EvidenceSlice,
  type RecheckHeadCatalog,
  type RecheckInput,
  type RecheckStatus,
} from "../../shared/src/recheck-wire";
import { isReviewCoverage } from "../../shared/src/coverage-wire";
import { type PrContext } from "../../shared/src/report-wire";
import { TOKEN_USAGE_PATH, type TokenUsageBucket, type TokenUsageDoc } from "../../shared/src/token-usage-wire";
import { REDACTED, redactSecretShapes } from "../../shared/src/secret-shapes";
import { parseReviewPolicyInput, type ReviewPolicyInput } from "../../shared/src/review-rules";
import { validatePriorFindings, type PriorFinding } from "../../shared/src/prior-findings-wire";

const USAGE =
  `usage: bun run runner.ts --level <${REVIEW_LEVELS.join(", ")}> --input <json-file> ` +
  "[--recheck-out <path>] [--report-out <path>] " +
  "(input JSON: { capabilityHosts: [{ id, catalogProviderId, apiKeyEnv, baseUrl, api, auth, models }], " +
  "worktreePath?: string, reconFacts?: string[], modelOverrides?: Record<string, string>, " +
  "recheckAssignmentMaxBytes?: integer > 0, outerDeadlineEpochMs?: integer epoch ms, " +
  "tokenUsageNonce?: string, " +
  "prContext?: { prBody: string, issues: [{ number, title, body }] } })";

function parseCustomProviderEntry(entry: unknown, index: number): CustomProviderDeclaration {
  const at = `input JSON field \`customProviders\`[${index}]`;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${at} must be an object`);
  }
  const decl = entry as Record<string, unknown>;
  if (typeof decl.provider_id !== "string") {
    throw new Error(`${at}.provider_id must be a string`);
  }
  if (typeof decl.base_url !== "string") {
    throw new Error(`${at}.base_url must be a string`);
  }
  if (typeof decl.api !== "string") {
    throw new Error(`${at}.api must be a string`);
  }
  if (!Array.isArray(decl.model_ids) || decl.model_ids.some((id: unknown) => typeof id !== "string")) {
    throw new Error(`${at}.model_ids must be an array of strings`);
  }
  const declaration: CustomProviderDeclaration = {
    provider_id: decl.provider_id,
    base_url: decl.base_url,
    api: decl.api,
    model_ids: [...decl.model_ids],
  };
  if (decl.models_meta !== undefined) {
    declaration.models_meta = parseCustomProviderModelsMeta(
      decl.models_meta,
      declaration.model_ids,
      `${at}.models_meta`,
    );
  }
  return declaration;
}

function parseCustomProviderModelsMeta(
  raw: unknown,
  modelIds: readonly string[],
  at: string,
): CustomProviderModelsMeta {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${at} must be an object keyed by model id when present`);
  }
  const meta: CustomProviderModelsMeta = {};
  for (const [modelId, value] of Object.entries(raw as Record<string, unknown>)) {
    const atModel = `${at}[${JSON.stringify(modelId)}]`;
    if (!modelIds.includes(modelId)) {
      throw new Error(`${atModel} names a model that is not in model_ids`);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${atModel} must be an object`);
    }
    const entry: CustomProviderModelMeta = {};
    for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
      if (field === "contextWindow" || field === "maxTokens") {
        if (typeof fieldValue !== "number" || !Number.isInteger(fieldValue) || fieldValue <= 0) {
          throw new Error(`${atModel}.${field} must be a positive integer when present`);
        }
        entry[field] = fieldValue;
      } else if (field === "name") {
        if (typeof fieldValue !== "string") {
          throw new Error(`${atModel}.name must be a string when present`);
        }
        entry.name = fieldValue;
      } else if (field === "reasoning") {
        if (typeof fieldValue !== "boolean") {
          throw new Error(`${atModel}.reasoning must be a boolean when present`);
        }
        entry.reasoning = fieldValue;
      } else if (field === "input") {
        if (!Array.isArray(fieldValue) || fieldValue.some((modality) => typeof modality !== "string")) {
          throw new Error(`${atModel}.input must be an array of strings when present`);
        }
        entry.input = [...fieldValue];
      } else {
        throw new Error(`${atModel}.${field} is not a known model-metadata field`);
      }
    }
    meta[modelId] = entry;
  }
  return meta;
}

/** The stored snapshot's identity and the private URLs that fetch it. */
type RunnerArtifactDescriptor = {
  attemptId: string;
  headSha: string;
  bytes: number;
  digest: string;
  recheckPresent: boolean;
  prContextPresent: boolean;
  seats?: number;
  recheckAssignmentMaxBytes?: number;
} & (
  | {
      kind: "manifest";
      url: string;
      manifestBytes: number;
      manifestDigest: string;
      chunks: Array<{ key: string; bytes: number; digest: string; url: string }>;
    }
  | { kind: "object"; url: string }
);

/** Validated shape of the --input JSON file. */
export type RunnerInputJson = {
  artifact?: RunnerArtifactDescriptor;
  capabilityHosts: CapabilityHost[];
  worktreePath?: string;
  reconFacts?: string[];
  modelOverrides?: Record<string, string>;
  customProviders?: CustomProviderDeclaration[];
  recheck?: RecheckInput;
  recheckAssignmentMaxBytes?: number;
  outerDeadlineEpochMs?: number;
  seats?: number;
  prContext?: PrContext;
  prChangedPaths?: readonly string[];
  ciStatus?: CiStatus;
  priorFindings?: PriorFinding[];
  reviewPolicy?: ReviewPolicyInput;
  contextIncomplete?: boolean;
  tokenUsageNonce?: string;
  proxyMode?: ModelsProxyMode;
  poolManifest?: PoolManifest;
};

function parseArgs(argv: string[]): {
  level: string;
  inputPath: string;
  recheckOutPath?: string;
  reportOutPath?: string;
} {
  let level: string | undefined;
  let inputPath: string | undefined;
  let recheckOutPath: string | undefined;
  let reportOutPath: string | undefined;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--level" && value !== undefined && level === undefined) {
      level = value;
    } else if (flag === "--input" && value !== undefined && inputPath === undefined) {
      inputPath = value;
    } else if (flag === "--recheck-out" && value !== undefined && recheckOutPath === undefined) {
      recheckOutPath = value;
    } else if (flag === "--report-out" && value !== undefined && reportOutPath === undefined) {
      reportOutPath = value;
    } else {
      throw new Error(USAGE);
    }
  }
  if (level === undefined || inputPath === undefined) {
    throw new Error(USAGE);
  }
  return { level, inputPath, recheckOutPath, reportOutPath };
}

/** Validate the untrusted --input JSON with small type guards (no schema dep here). */
export function parseRunnerInput(parsed: unknown): RunnerInputJson {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("input JSON must be an object");
  }
  const record = parsed as Record<string, unknown>;
  const input = {} as RunnerInputJson;
  if (!Array.isArray(record.capabilityHosts)) {
    throw new Error("input JSON field `capabilityHosts` must be an array of capability hosts");
  }

  input.capabilityHosts = record.capabilityHosts.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`input JSON field \`capabilityHosts\`[${index}] must be an object`);
    }
    const host = entry as Record<string, unknown>;
    for (const key of ["id", "catalogProviderId", "apiKeyEnv", "baseUrl", "api", "auth"] as const) {
      if (typeof host[key] !== "string") {
        throw new Error(`input JSON field \`capabilityHosts\`[${index}].${key} must be a string`);
      }
    }
    if (!Array.isArray(host.models)) {
      throw new Error(`input JSON field \`capabilityHosts\`[${index}].models must be an array of models`);
    }
    const models = host.models.map((model, modelIndex) => {
      if (model === null || typeof model !== "object" || Array.isArray(model)) {
        throw new Error(`input JSON field \`capabilityHosts\`[${index}].models[${modelIndex}] must be an object`);
      }
      const m = model as Record<string, unknown>;
      if (typeof m.id !== "string" || typeof m.name !== "string") {
        throw new Error(
          `input JSON field \`capabilityHosts\`[${index}].models[${modelIndex}].id/.name must be strings`,
        );
      }
      if (typeof m.reasoning !== "boolean") {
        throw new Error(
          `input JSON field \`capabilityHosts\`[${index}].models[${modelIndex}].reasoning must be a boolean`,
        );
      }
      if (!Array.isArray(m.input) || m.input.some((modality: unknown) => typeof modality !== "string")) {
        throw new Error(
          `input JSON field \`capabilityHosts\`[${index}].models[${modelIndex}].input must be an array of strings`,
        );
      }
      if (
        typeof m.contextWindow !== "number" ||
        !Number.isFinite(m.contextWindow) ||
        typeof m.maxTokens !== "number" ||
        !Number.isFinite(m.maxTokens)
      ) {
        throw new Error(
          `input JSON field \`capabilityHosts\`[${index}].models[${modelIndex}].contextWindow/.maxTokens must be finite numbers`,
        );
      }
      return {
        id: m.id as string,
        name: m.name as string,
        reasoning: m.reasoning as boolean,
        input: [...(m.input as string[])],
        contextWindow: m.contextWindow as number,
        maxTokens: m.maxTokens as number,
      };
    });
    return {
      id: host.id as string,
      catalogProviderId: host.catalogProviderId as string,
      apiKeyEnv: host.apiKeyEnv as string,
      baseUrl: host.baseUrl as string,
      api: host.api as string,
      auth: host.auth as string,
      models,
    };
  });
  if (record.worktreePath !== undefined) {
    if (typeof record.worktreePath !== "string") {
      throw new Error("input JSON field `worktreePath` must be a string when present");
    }
    input.worktreePath = record.worktreePath;
  }
  if (record.reconFacts !== undefined) {
    if (!Array.isArray(record.reconFacts) || record.reconFacts.some((fact) => typeof fact !== "string")) {
      throw new Error("input JSON field `reconFacts` must be an array of strings when present");
    }
    input.reconFacts = record.reconFacts;
  }
  if (record.modelOverrides !== undefined) {
    const map = record.modelOverrides;
    if (map === null || typeof map !== "object" || Array.isArray(map)) {
      throw new Error("input JSON field `modelOverrides` must be an object of string selectors when present");
    }
    for (const [role, selector] of Object.entries(map)) {
      if (typeof selector !== "string") {
        throw new Error(
          `input JSON field \`modelOverrides\`[${JSON.stringify(role)}] must be a string when present`,
        );
      }
    }
    input.modelOverrides = map as Record<string, string>;
  }
  if (record.customProviders !== undefined) {
    // invariant: (AL-23-1): shape validation ONLY here — the id
    // pattern/baseUrl/api-enum/model bounds live dashboard-side
    // (assertCustomProvider). The declarations carry NO keys: each key rides
    // the STDIN credential payload under its provider id (packages/shared/src/credential-payload.ts)
    // and the runner loads it into the run's in-memory credential store (zero
    // key literals in any file).
    const list = record.customProviders;
    if (!Array.isArray(list)) {
      throw new Error(
        "input JSON field `customProviders` must be an array of declarations when present " +
          "(keys ride the stdin credential payload, never the input)",
      );
    }
    input.customProviders = list.map((entry, index) => parseCustomProviderEntry(entry, index));
  }
  if (record.recheck !== undefined) {
    const doc = record.recheck;
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
      throw new Error("input JSON field `recheck` must be an object when present");
    }
    const recheck = doc as Record<string, unknown>;
    if (recheck.schema !== "mstar.recheck-input/v1") {
      throw new Error('input JSON field `recheck`.schema must be "mstar.recheck-input/v1"');
    }
    if (typeof recheck.headSha !== "string" || recheck.headSha.length === 0) {
      throw new Error("input JSON field `recheck`.headSha must be a nonempty string");
    }
    if (!Array.isArray(recheck.targets) || !Array.isArray(recheck.evidence)) {
      throw new Error("input JSON field `recheck`.targets/.evidence must be arrays");
    }
    if (recheck.discussion === null || typeof recheck.discussion !== "object" || Array.isArray(recheck.discussion)) {
      throw new Error("input JSON field `recheck`.discussion must be an object");
    }
    input.recheck = doc as RecheckInput;
  }
  if (record.recheckAssignmentMaxBytes !== undefined) {
    const maxBytes = record.recheckAssignmentMaxBytes;
    if (typeof maxBytes !== "number" || !Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new Error("input JSON field `recheckAssignmentMaxBytes` must be a positive integer when present");
    }
    input.recheckAssignmentMaxBytes = maxBytes;
  }
  if (record.outerDeadlineEpochMs !== undefined) {
    const outerDeadlineEpochMs = record.outerDeadlineEpochMs;
    if (
      typeof outerDeadlineEpochMs !== "number" ||
      !Number.isInteger(outerDeadlineEpochMs) ||
      outerDeadlineEpochMs <= 0 ||
      outerDeadlineEpochMs > Number.MAX_SAFE_INTEGER
    ) {
      throw new Error(
        "input JSON field `outerDeadlineEpochMs` must be a positive integer epoch in ms when present",
      );
    }
    input.outerDeadlineEpochMs = outerDeadlineEpochMs;
  }
  if (record.seats !== undefined) {
    const seats = record.seats;
    if (typeof seats !== "number" || !Number.isInteger(seats) || seats < 1) {
      throw new Error("input JSON field `seats` must be a positive integer when present");
    }
    input.seats = seats;
  }
  if (record.prContext !== undefined) {
    const context = record.prContext;
    if (context === null || typeof context !== "object" || Array.isArray(context)) {
      throw new Error("input JSON field `prContext` must be an object when present");
    }
    const prContext = context as Record<string, unknown>;
    if (typeof prContext.prBody !== "string") {
      throw new Error("input JSON field `prContext`.prBody must be a string");
    }
    if (!Array.isArray(prContext.issues)) {
      throw new Error("input JSON field `prContext`.issues must be an array");
    }
    const issues = prContext.issues.map((entry, index) => {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`input JSON field \`prContext\`.issues[${index}] must be an object`);
      }
      const issue = entry as Record<string, unknown>;
      if (typeof issue.number !== "number" || !Number.isInteger(issue.number) || issue.number <= 0) {
        throw new Error(`input JSON field \`prContext\`.issues[${index}].number must be a positive integer`);
      }
      if (typeof issue.title !== "string" || typeof issue.body !== "string") {
        throw new Error(`input JSON field \`prContext\`.issues[${index}].title/.body must be strings`);
      }
      return { number: issue.number, title: issue.title, body: issue.body };
    });
    input.prContext = { prBody: prContext.prBody, issues };
  }
  if (record.prChangedPaths !== undefined) {
    if (
      !Array.isArray(record.prChangedPaths) ||
      record.prChangedPaths.some(
        (path) => typeof path !== "string" || path.trim() === "" || /[\r\n]/.test(path),
      )
    ) {
      throw new Error("input JSON field `prChangedPaths` must be an array of single-line non-blank strings when present");
    }
    input.prChangedPaths = record.prChangedPaths;
  }
  if (record.ciStatus !== undefined) {
    if (!isCiStatus(record.ciStatus)) {
      throw new Error("input JSON field `ciStatus` must be one of green | failing | pending | none when present");
    }
    input.ciStatus = record.ciStatus;
  }
  if (record.contextIncomplete !== undefined) {
    if (typeof record.contextIncomplete !== "boolean") {
      throw new Error("input JSON field `contextIncomplete` must be a boolean when present");
    }
    input.contextIncomplete = record.contextIncomplete;
  }
  if (record.priorFindings !== undefined) {
    const priorFindings = validatePriorFindings(record.priorFindings);
    if (!priorFindings.ok) {
      throw new Error(`input JSON field \`priorFindings\` is malformed: ${priorFindings.error}`);
    }
    input.priorFindings = priorFindings.findings;
  }
  if (record.reviewPolicy !== undefined) {
    const policy = parseReviewPolicyInput(record.reviewPolicy);
    if (!policy.ok) {
      throw new Error(`input JSON field \`reviewPolicy\` is malformed: ${policy.error}`);
    }
    input.reviewPolicy = policy.value;
  }
  if (record.tokenUsageNonce !== undefined) {
    const nonce = record.tokenUsageNonce;
    if (typeof nonce !== "string" || nonce.trim() === "") {
      throw new Error("input JSON field `tokenUsageNonce` must be a non-blank string when present");
    }
    input.tokenUsageNonce = nonce;
  }
  if (record.proxyMode !== undefined) {
    const proxyMode = record.proxyMode;
    if (proxyMode === null || typeof proxyMode !== "object" || Array.isArray(proxyMode)) {
      throw new Error("input JSON field `proxyMode` must be an object when present");
    }
    const mode = proxyMode as Record<string, unknown>;
    if (typeof mode.host !== "string" || mode.host.trim() === "") {
      throw new Error("input JSON field `proxyMode`.host must be a non-empty string when present");
    }
    const parsedProxyMode: ModelsProxyMode = { host: mode.host };
    if (mode.builtinProviders !== undefined) {
      const rawBuiltin = mode.builtinProviders;
      if (!Array.isArray(rawBuiltin)) {
        throw new Error(
          "input JSON field `proxyMode.builtinProviders` must be an array when present",
        );
      }
      const builtinProviders = rawBuiltin.map((entry, index) => {
        const at = `input JSON field \`proxyMode.builtinProviders\`[${index}]`;
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          throw new Error(`${at} must be an object`);
        }
        const value = entry as Record<string, unknown>;
        if (typeof value.id !== "string" || value.id === "") {
          throw new Error(`${at}.id must be a non-empty string`);
        }
        if (value.wideScope !== undefined && value.wideScope !== true) {
          throw new Error(`${at}.wideScope must be true when present`);
        }
        if (value.wideScope === true) {
          if (
            !Array.isArray(value.modelIds) ||
            value.modelIds.some((id: unknown) => typeof id !== "string" || id === "")
          ) {
            throw new Error(`${at}.modelIds must be an array of non-empty strings`);
          }
          return {
            id: value.id,
            wideScope: true as const,
            modelIds: [...(value.modelIds as string[])],
          };
        }
        if (typeof value.api !== "string" || value.api === "") {
          throw new Error(`${at}.api must be a non-empty string`);
        }
        if (!Array.isArray(value.models)) {
          throw new Error(`${at}.models must be an array`);
        }
        const models = value.models.map((model, modelIndex) => {
          const modelAt = `${at}.models[${modelIndex}]`;
          if (model === null || typeof model !== "object" || Array.isArray(model)) {
            throw new Error(`${modelAt} must be an object`);
          }
          const m = model as Record<string, unknown>;
          if (typeof m.id !== "string" || m.id === "" || typeof m.api !== "string" || m.api === "") {
            throw new Error(`${modelAt}.id/.api must be non-empty strings`);
          }
          return { id: m.id, api: m.api };
        });
        return { id: value.id, api: value.api, models };
      });
      parsedProxyMode.builtinProviders = builtinProviders;
    }
    if (mode.aliases !== undefined) {
      const at = "input JSON field `proxyMode.aliases`";
      const rawAliases = mode.aliases;
      if (!Array.isArray(rawAliases)) {
        throw new Error(`${at} must be an array when present`);
      }
      type Compat = NonNullable<ModelsProxyAliasModel["compat"]>;
      type CompatValue = Compat[string];
      const parseUpstreamProvider = (raw: unknown, fieldAt: string): string => {
        if (typeof raw !== "string" || raw.trim() === "") {
          throw new Error(`${fieldAt} must be a non-empty string`);
        }
        return raw;
      };
      const parseUpstreamBaseUrl = (raw: unknown, fieldAt: string): string => {
        if (typeof raw !== "string" || raw.trim() === "") {
          throw new Error(`${fieldAt} must be a non-empty https URL`);
        }
        let url: URL;
        try {
          url = new URL(raw);
        } catch {
          throw new Error(`${fieldAt} must be a non-empty https URL`);
        }
        if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
          throw new Error(`${fieldAt} must be a non-empty https URL`);
        }
        return raw;
      };
      const parseCompatMap = (
        raw: Record<string, unknown>,
        fieldAt: string,
        depth: number,
      ): Compat => {
        if (depth > 4) {
          throw new Error(`${fieldAt} exceeds compat nesting depth 4`);
        }
        const proto = Object.getPrototypeOf(raw);
        if (proto !== Object.prototype && proto !== null) {
          throw new Error(`${fieldAt} must be a plain object`);
        }
        const result: Record<string, CompatValue> = {};
        for (const key of Object.keys(raw)) {
          if (key === "" || key === "__proto__" || key === "constructor" || key === "prototype") {
            throw new Error(`${fieldAt} has invalid compat key \`${key}\``);
          }
          result[key] = parseCompatValue(raw[key], `${fieldAt}.${key}`, depth);
        }
        return result;
      };
      const parseCompatValue = (
        raw: unknown,
        fieldAt: string,
        depth: number,
      ): CompatValue => {
        if (raw === null || typeof raw === "boolean" || typeof raw === "string") return raw;
        if (typeof raw === "number") {
          if (!Number.isFinite(raw)) {
            throw new Error(`${fieldAt} must be a finite number`);
          }
          return raw;
        }
        if (Array.isArray(raw)) {
          if (raw.some((item: unknown) => typeof item !== "string")) {
            throw new Error(`${fieldAt} must be an array of strings`);
          }
          return [...(raw as string[])];
        }
        if (typeof raw === "object") {
          return parseCompatMap(raw as Record<string, unknown>, fieldAt, depth + 1);
        }
        throw new Error(`${fieldAt} has an unsupported compat value`);
      };
      const seenAliases = new Set<string>();
      parsedProxyMode.aliases = rawAliases.map((entry, index): ModelsProxyAliasProvider => {
        const entryAt = `${at}[${index}]`;
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          throw new Error(`${entryAt} must be an object`);
        }
        const value = entry as Record<string, unknown>;
        for (const key of Object.keys(value)) {
          if (
            ![
              "alias",
              "api",
              "models",
              "wideScopeModelIds",
              "upstreamProvider",
              "upstreamBaseUrl",
            ].includes(key)
          ) {
            throw new Error(`${entryAt} has unknown key \`${key}\``);
          }
        }
        if (typeof value.alias !== "string" || !/^[A-Za-z0-9_-]+$/.test(value.alias)) {
          throw new Error(`${entryAt}.alias must match /^[A-Za-z0-9_-]+$/`);
        }
        if (seenAliases.has(value.alias)) {
          throw new Error(`${entryAt}.alias duplicates \`${value.alias}\``);
        }
        seenAliases.add(value.alias);
        if (value.api !== null && (typeof value.api !== "string" || value.api === "")) {
          throw new Error(`${entryAt}.api must be a non-empty string or null`);
        }
        let upstreamProvider: string | undefined;
        if (value.upstreamProvider !== undefined) {
          upstreamProvider = parseUpstreamProvider(
            value.upstreamProvider,
            `${entryAt}.upstreamProvider`,
          );
        }
        let upstreamBaseUrl: string | undefined;
        if (value.upstreamBaseUrl !== undefined) {
          upstreamBaseUrl = parseUpstreamBaseUrl(value.upstreamBaseUrl, `${entryAt}.upstreamBaseUrl`);
        }
        let models: ModelsProxyAliasModel[] | undefined;
        if (value.models !== undefined) {
          if (!Array.isArray(value.models)) {
            throw new Error(`${entryAt}.models must be an array when present`);
          }
          models = value.models.map((model, modelIndex): ModelsProxyAliasModel => {
            const modelAt = `${entryAt}.models[${modelIndex}]`;
            if (model === null || typeof model !== "object" || Array.isArray(model)) {
              throw new Error(`${modelAt} must be an object`);
            }
            const m = model as Record<string, unknown>;
            for (const key of Object.keys(m)) {
              if (
                ![
                  "id",
                  "api",
                  "name",
                  "reasoning",
                  "input",
                  "contextWindow",
                  "maxTokens",
                  "upstreamProvider",
                  "upstreamBaseUrl",
                  "compat",
                ].includes(key)
              ) {
                throw new Error(`${modelAt} has unknown key \`${key}\``);
              }
            }
            if (typeof m.id !== "string" || m.id === "") {
              throw new Error(`${modelAt}.id must be a non-empty string`);
            }
            const parsed: ModelsProxyAliasModel = { id: m.id };
            if (m.api !== undefined) {
              if (typeof m.api !== "string" || m.api === "") {
                throw new Error(`${modelAt}.api must be a non-empty string`);
              }
              parsed.api = m.api;
            }
            if (m.name !== undefined) {
              if (typeof m.name !== "string") {
                throw new Error(`${modelAt}.name must be a string`);
              }
              parsed.name = m.name;
            }
            if (m.reasoning !== undefined) {
              if (typeof m.reasoning !== "boolean") {
                throw new Error(`${modelAt}.reasoning must be a boolean`);
              }
              parsed.reasoning = m.reasoning;
            }
            if (m.input !== undefined) {
              if (!Array.isArray(m.input) || m.input.some((modality: unknown) => typeof modality !== "string")) {
                throw new Error(`${modelAt}.input must be an array of strings`);
              }
              parsed.input = [...(m.input as string[])];
            }
            if (m.contextWindow !== undefined) {
              if (
                typeof m.contextWindow !== "number" ||
                !Number.isSafeInteger(m.contextWindow) ||
                m.contextWindow <= 0
              ) {
                throw new Error(`${modelAt}.contextWindow must be a safe positive integer`);
              }
              parsed.contextWindow = m.contextWindow;
            }
            if (m.maxTokens !== undefined) {
              if (
                typeof m.maxTokens !== "number" ||
                !Number.isSafeInteger(m.maxTokens) ||
                m.maxTokens <= 0
              ) {
                throw new Error(`${modelAt}.maxTokens must be a safe positive integer`);
              }
              parsed.maxTokens = m.maxTokens;
            }
            if (m.upstreamProvider !== undefined) {
              parsed.upstreamProvider = parseUpstreamProvider(
                m.upstreamProvider,
                `${modelAt}.upstreamProvider`,
              );
            }
            if (m.upstreamBaseUrl !== undefined) {
              parsed.upstreamBaseUrl = parseUpstreamBaseUrl(
                m.upstreamBaseUrl,
                `${modelAt}.upstreamBaseUrl`,
              );
            }
            if (m.compat !== undefined) {
              if (m.compat === null || typeof m.compat !== "object" || Array.isArray(m.compat)) {
                throw new Error(`${modelAt}.compat must be an object`);
              }
              parsed.compat = parseCompatMap(
                m.compat as Record<string, unknown>,
                `${modelAt}.compat`,
                1,
              );
            }
            return parsed;
          });
        }
        let wideScopeModelIds: string[] | undefined;
        if (value.wideScopeModelIds !== undefined) {
          if (
            !Array.isArray(value.wideScopeModelIds) ||
            value.wideScopeModelIds.some((id: unknown) => typeof id !== "string" || id === "")
          ) {
            throw new Error(`${entryAt}.wideScopeModelIds must be an array of non-empty strings`);
          }
          wideScopeModelIds = [...(value.wideScopeModelIds as string[])];
        }
        const hasApi = value.api !== null;
        if (hasApi === (wideScopeModelIds !== undefined)) {
          throw new Error(`${entryAt} must declare exactly one of api with models or wideScopeModelIds`);
        }
        if (hasApi && (models === undefined || models.length === 0)) {
          throw new Error(`${entryAt}.models must be a non-empty array when api is set`);
        }
        const parsed: ModelsProxyAliasProvider = { alias: value.alias, api: value.api as string | null };
        if (models !== undefined) parsed.models = models;
        if (wideScopeModelIds !== undefined) parsed.wideScopeModelIds = wideScopeModelIds;
        if (upstreamProvider !== undefined) parsed.upstreamProvider = upstreamProvider;
        if (upstreamBaseUrl !== undefined) parsed.upstreamBaseUrl = upstreamBaseUrl;
        return parsed;
      });
    }
    input.proxyMode = parsedProxyMode;
  }
  if (record.poolManifest !== undefined) {
    const at = "input JSON field `poolManifest`";
    const raw = record.poolManifest;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${at} must be an object when present`);
    }
    const manifest = raw as Record<string, unknown>;
    const manifestKeys = Object.keys(manifest);
    if (manifestKeys.length !== 1 || manifestKeys[0] !== "providers") {
      throw new Error(`${at} must contain only the \`providers\` key`);
    }
    if (!Array.isArray(manifest.providers)) {
      throw new Error(`${at}.providers must be an array`);
    }
    const providers = manifest.providers.map((entry, index) => {
      const entryAt = `${at}.providers[${index}]`;
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`${entryAt} must be an object`);
      }
      const value = entry as Record<string, unknown>;
      const entryKeys = Object.keys(value);
      if (
        entryKeys.length !== 2 ||
        !Object.hasOwn(value, "provider") ||
        !Object.hasOwn(value, "configured")
      ) {
        throw new Error(`${entryAt} must contain only \`provider\` and \`configured\` keys`);
      }
      if (typeof value.provider !== "string" || value.provider.trim() === "") {
        throw new Error(`${entryAt}.provider must be a non-empty string`);
      }
      if (typeof value.configured !== "boolean") {
        throw new Error(`${entryAt}.configured must be a boolean`);
      }
      return { provider: value.provider, configured: value.configured };
    });
    input.poolManifest = { providers };
  }
  if (record.artifact !== undefined) {
    input.artifact = parseArtifactDescriptor(record.artifact);
  }
  return input;
}

function parseArtifactDescriptor(raw: unknown): RunnerArtifactDescriptor {
  const at = "input JSON field `artifact`";
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${at} must be an object`);
  const value = raw as Record<string, unknown>;
  if (typeof value.attemptId !== "string" || value.attemptId === "") throw new Error(`${at}.attemptId must be a nonempty string`);
  if (typeof value.headSha !== "string" || value.headSha === "") throw new Error(`${at}.headSha must be a nonempty string`);
  if (typeof value.bytes !== "number" || !Number.isInteger(value.bytes) || value.bytes < 0) {
    throw new Error(`${at}.bytes must be a non-negative integer`);
  }
  if (typeof value.digest !== "string" || !/^[0-9a-f]{64}$/.test(value.digest)) {
    throw new Error(`${at}.digest must be a lowercase sha256`);
  }
  if (typeof value.recheckPresent !== "boolean" || typeof value.prContextPresent !== "boolean") {
    throw new Error(`${at}.recheckPresent/.prContextPresent must be booleans`);
  }
  if (value.seats !== undefined && (typeof value.seats !== "number" || !Number.isInteger(value.seats) || value.seats < 1)) {
    throw new Error(`${at}.seats must be a positive integer when present`);
  }
  if (
    value.recheckAssignmentMaxBytes !== undefined &&
    (typeof value.recheckAssignmentMaxBytes !== "number" ||
      !Number.isInteger(value.recheckAssignmentMaxBytes) ||
      value.recheckAssignmentMaxBytes <= 0)
  ) {
    throw new Error(`${at}.recheckAssignmentMaxBytes must be a positive integer when present`);
  }
  const identity = {
    attemptId: value.attemptId,
    headSha: value.headSha,
    bytes: value.bytes,
    digest: value.digest,
    recheckPresent: value.recheckPresent,
    prContextPresent: value.prContextPresent,
    ...(value.seats === undefined ? {} : { seats: value.seats as number }),
    ...(value.recheckAssignmentMaxBytes === undefined
      ? {}
      : { recheckAssignmentMaxBytes: value.recheckAssignmentMaxBytes as number }),
  };
  if (value.kind === "object") {
    if (typeof value.url !== "string" || !value.url.startsWith("https://")) {
      throw new Error(`${at}.url must be an https URL`);
    }
    return { ...identity, kind: "object", url: value.url };
  }
  if (value.kind !== "manifest") throw new Error(`${at}.kind must be "manifest" or "object"`);
  if (typeof value.url !== "string" || !value.url.startsWith("https://")) {
    throw new Error(`${at}.url must be an https URL`);
  }
  if (typeof value.manifestBytes !== "number" || !Number.isInteger(value.manifestBytes) || value.manifestBytes <= 0) {
    throw new Error(`${at}.manifestBytes must be a positive integer`);
  }
  if (typeof value.manifestDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.manifestDigest)) {
    throw new Error(`${at}.manifestDigest must be a lowercase sha256`);
  }
  if (!Array.isArray(value.chunks)) throw new Error(`${at}.chunks must be an array`);
  const chunks = value.chunks.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${at}.chunks[${index}] must be an object`);
    }
    const chunk = entry as Record<string, unknown>;
    if (typeof chunk.key !== "string" || chunk.key === "") throw new Error(`${at}.chunks[${index}].key must be a string`);
    if (typeof chunk.digest !== "string" || !/^[0-9a-f]{64}$/.test(chunk.digest)) {
      throw new Error(`${at}.chunks[${index}].digest must be a lowercase sha256`);
    }
    if (typeof chunk.bytes !== "number" || !Number.isInteger(chunk.bytes) || chunk.bytes <= 0) {
      throw new Error(`${at}.chunks[${index}].bytes must be a positive integer`);
    }
    if (typeof chunk.url !== "string" || !chunk.url.startsWith("https://")) {
      throw new Error(`${at}.chunks[${index}].url must be an https URL`);
    }
    return {
      key: chunk.key,
      digest: chunk.digest,
      bytes: chunk.bytes,
      url: chunk.url,
    };
  });
  return {
    ...identity,
    kind: "manifest",
    url: value.url,
    manifestBytes: value.manifestBytes,
    manifestDigest: value.manifestDigest,
    chunks,
  };
}

const URL_RE = /https?:\/\/[^\s"'<>]+/g;

/** Every URL is a bearer secret: strip it before any message can leave. */
function redactUrls(message: string): string {
  return message.replace(URL_RE, "[redacted-url]");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Download one URL with no redirects and a deadline that covers the transfer. */
async function fetchArtifactBytes(
  url: string,
  expectedBytes: number,
  deadlineMs: number | undefined,
): Promise<Uint8Array> {
  const remaining = deadlineMs === undefined ? 120_000 : deadlineMs - Date.now();
  if (remaining <= 0) throw new Error("the review input download window is spent");
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(remaining),
  });
  if (response.status !== 200) {
    throw new Error(`the review input download failed with status ${response.status}`);
  }
  const declared = response.headers.get("content-length");
  const body = new Uint8Array(await response.arrayBuffer());
  if (declared !== null && Number(declared) !== body.byteLength) {
    throw new Error("the review input download contradicted its declared length");
  }
  if (body.byteLength !== expectedBytes) throw new Error("the review input download contradicted its expected size");
  return body;
}

type StoredSnapshot = {
  version?: unknown;
  ref?: { attemptId?: unknown };
    prepared?: {
    headSha?: unknown;
    recheckInput?: unknown;
    recheckAssignmentMaxBytes?: unknown;
    prContext?: unknown;
    prChangedPaths?: unknown;
    ciStatus?: unknown;
    priorFindings?: unknown;
    reviewPolicy?: unknown;
    captureFailed?: unknown;
    pendingApplyFailed?: unknown;
    seatSelection?: { seats?: unknown };
  };
};

/**
 * Fetch the exact artifact the admission approved, validate every boundary and
 * merge the snapshot's side documents with the runtime-only configuration.
 * Every failure message is URL-redacted before it can reach stderr.
 */
export async function hydrateArtifact(input: RunnerInputJson): Promise<void> {
  const artifact = input.artifact;
  if (artifact === undefined) return;
  try {
    let snapshotBytes: Uint8Array;
    if (artifact.kind === "manifest") {
      const manifestBytes = await fetchArtifactBytes(artifact.url, artifact.manifestBytes, input.outerDeadlineEpochMs);
      if ((await sha256Hex(manifestBytes)) !== artifact.manifestDigest) {
        throw new Error("the review input manifest contradicted its expected digest");
      }
      const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as Record<string, unknown>;
      const chunks = manifest.chunks;
      if (
        manifest.version !== 1 ||
        manifest.attemptId !== artifact.attemptId ||
        manifest.headSha !== artifact.headSha ||
        manifest.bytes !== artifact.bytes ||
        manifest.digest !== artifact.digest ||
        !Array.isArray(chunks)
      ) {
        throw new Error("the review input manifest contradicted the admitted identity");
      }
      const urls = new Map(artifact.chunks.map((chunk) => [chunk.key, chunk]));
      const assembled = new Uint8Array(artifact.bytes);
      let offset = 0;
      for (let index = 0; index < chunks.length; index += 1) {
        const chunk = chunks[index] as Record<string, unknown>;
        if (
          typeof chunk.key !== "string" ||
          typeof chunk.digest !== "string" ||
          typeof chunk.bytes !== "number" ||
          !Number.isInteger(chunk.bytes) ||
          chunk.bytes <= 0
        ) {
          throw new Error("the review input manifest named a malformed chunk");
        }
        const url = urls.get(chunk.key);
        if (url === undefined || url.bytes !== chunk.bytes || url.digest !== chunk.digest) {
          throw new Error("the review input manifest named a chunk without a matching URL");
        }
        const body = await fetchArtifactBytes(url.url, chunk.bytes, input.outerDeadlineEpochMs);
        if ((await sha256Hex(body)) !== chunk.digest) throw new Error("a review input chunk contradicted its digest");
        assembled.set(body, offset);
        offset += body.byteLength;
      }
      if (offset !== artifact.bytes || (await sha256Hex(assembled)) !== artifact.digest) {
        throw new Error("the reassembled review input contradicted its expected digest");
      }
      snapshotBytes = assembled;
    } else {
      snapshotBytes = await fetchArtifactBytes(artifact.url, artifact.bytes, input.outerDeadlineEpochMs);
      if ((await sha256Hex(snapshotBytes)) !== artifact.digest) {
        throw new Error("the review input contradicted its expected digest");
      }
    }
    const snapshot = JSON.parse(new TextDecoder().decode(snapshotBytes)) as StoredSnapshot;
    if (snapshot.ref?.attemptId !== artifact.attemptId || snapshot.prepared?.headSha !== artifact.headSha) {
      throw new Error("the stored review input belongs to another attempt or head");
    }
    const prepared = snapshot.prepared;
    if (prepared === undefined) throw new Error("the stored review input has no prepared snapshot");
    const recheckPresent = prepared.recheckInput !== undefined;
    const prContextPresent = prepared.prContext !== undefined;
    if (recheckPresent !== artifact.recheckPresent || prContextPresent !== artifact.prContextPresent) {
      throw new Error("the stored review input contradicted its admitted side-document presence");
    }
    if (
      artifact.seats !== undefined &&
      prepared.seatSelection?.seats !== artifact.seats
    ) {
      throw new Error("the stored review input contradicted its admitted seat count");
    }
    if (
      artifact.recheckAssignmentMaxBytes !== undefined &&
      prepared.recheckAssignmentMaxBytes !== artifact.recheckAssignmentMaxBytes
    ) {
      throw new Error("the stored review input contradicted its admitted recheck budget");
    }
    if (prepared.recheckInput !== undefined) input.recheck = prepared.recheckInput as RecheckInput;
    if (prepared.recheckAssignmentMaxBytes !== undefined) {
      input.recheckAssignmentMaxBytes = prepared.recheckAssignmentMaxBytes as number;
    }
    if (prepared.prContext !== undefined) input.prContext = prepared.prContext as PrContext;
    if (prepared.prChangedPaths !== undefined) {
      if (
        !Array.isArray(prepared.prChangedPaths) ||
        prepared.prChangedPaths.some(
          (path) => typeof path !== "string" || path.trim() === "" || /[\r\n]/.test(path),
        )
      ) {
        throw new Error("the stored review input carries malformed prChangedPaths");
      }
      input.prChangedPaths = prepared.prChangedPaths as string[];
    }
    if (prepared.ciStatus !== undefined) {
      if (!isCiStatus(prepared.ciStatus)) {
        throw new Error("the stored review input carries a malformed ciStatus");
      }
      input.ciStatus = prepared.ciStatus;
    }
    if (prepared.captureFailed === true || prepared.pendingApplyFailed === true) input.contextIncomplete = true;
    if (prepared.priorFindings !== undefined) {
      const priorFindings = validatePriorFindings(prepared.priorFindings);
      if (!priorFindings.ok) {
        throw new Error(`the stored review input carries malformed prior findings: ${priorFindings.error}`);
      }
      input.priorFindings = priorFindings.findings;
    }
    if (prepared.reviewPolicy !== undefined) {
      const policy = parseReviewPolicyInput(prepared.reviewPolicy);
      if (!policy.ok) {
        throw new Error(`the stored review input carries a malformed review policy: ${policy.error}`);
      }
      input.reviewPolicy = policy.value;
    }
    if (prepared.seatSelection?.seats !== undefined) input.seats = prepared.seatSelection.seats as number;
  } catch (error) {
    throw new Error(redactUrls((error as Error).message));
  }
}

function poolProviders(
  json: RunnerInputJson,
  poolKeys: readonly string[],
): Array<{ providerId: string; poolKey: string }> {
  const baseIds = new Set(json.capabilityHosts.map((host) => host.id));
  const claimedKeys = new Set<string>();
  const claimedProviderIds = new Set<string>();
  const providers: Array<{ providerId: string; poolKey: string }> = [];
  const add = (poolKey: string, providerId: string): void => {
    if (claimedKeys.has(poolKey) || claimedProviderIds.has(providerId)) return;
    claimedKeys.add(poolKey);
    claimedProviderIds.add(providerId);
    providers.push({ providerId, poolKey });
  };
  for (const host of json.capabilityHosts) add(host.catalogProviderId, host.id);
  for (const decl of json.customProviders ?? []) {
    if (baseIds.has(decl.provider_id)) continue;
    add(decl.provider_id, decl.provider_id);
  }
  for (const poolKey of poolKeys) add(poolKey, poolKey);
  return providers;
}

/**
 * The run's credential store — IN MEMORY, and the ONLY place it is constructed.
 *
 * Exported so every runtime entry point shares this one definition: the
 * container runner (below) and `scripts/live-smoke-evidence.ts`. A caller that
 * builds its own store can drift back to a file path, which is how the
 * exposure returned once already. The signature takes NO path for that reason
 * — there is no argument through which a caller could make it disk-backed.
 * `:memory:` is SQLite's in-memory database: no `<agentDir>/agent.db`, no
 * `-wal`/`-shm`, so the review agent's own read/grep/glob have nothing to find.
 */
export function createInMemoryAuthStorage(): Promise<AuthStorage> {
  return AuthStorage.create(":memory:");
}

/**
 * safety: Load the transported credential pool into the run's credential store.
 *
 * The store is IN MEMORY (`createInMemoryAuthStorage`): `<agentDir>` keeps
 * only the synthesized models.yml, so there is no credential database for the
 * session's own read/grep/glob tools to find — the review agent cannot read
 * the App's key pool out of its own run directory. The returned instance is
 * the one every `createAgentSession` call must receive; without it the SDK
 * recreates `<agentDir>/agent.db` and the exposure returns.
 *
 * One `{type:"api_key", source:"login"}` row per transported key, in payload
 * order (the entry is an array for a provider). `source: "login"` ranks ABOVE
 * the provider env var in the SDK's credential cascade, which is what lets the
 * runtime rotate across the pool — the synthesized models.yml deliberately pins
 * no `apiKey` (a tier-2 config override would suppress this pool entirely).
 *
 * Fail-closed, and BEFORE anything is written: the stdin payload is validated
 * (packages/shared/src/credential-payload.ts) as the first statement, so an unreadable payload, a
 * missing/empty pool array or a non-string/empty entry aborts the run before
 * any credential exists and before the runtime starts — never a partial pool.
 * Diagnostics carry provider id + pool size only; key VALUES are never logged
 * or thrown.
 */
async function loadCredentialPool(json: RunnerInputJson, payload: string): Promise<AuthStorage> {
  const { pools, capability } = decodeCredentialPayloadWithMode(payload);
  const loaded: Array<{ providerId: string; keys: string[] }> = [];
  for (const { providerId, poolKey } of poolProviders(json, Object.keys(pools))) {
    const keys = pools[poolKey];
    if (keys === undefined) continue;
    loaded.push({ providerId, keys });
  }
  const storage = await createInMemoryAuthStorage();
  if (loaded.length === 0) return storage;

  try {
    for (const { providerId, keys } of loaded) {
      await storage.credentials.set(
        providerId,
        keys.map((key) => ({ type: "api_key" as const, key, source: "login" as const })),
      );
      if (capability) {
        logRunnerEvent({ event: "credential_pool", provider: providerId, auth_mode: "capability" });
      } else {
        logRunnerEvent({ event: "credential_pool", provider: providerId, pool_size: keys.length });
      }
    }
  } catch (error) {
    storage.close();
    throw error;
  }
  return storage;
}

/**
 * The credential payload source: this process's STDIN — the exec pipe the
 * consumer writes the payload into.
 *
 * The payload is a self-describing JSON document, so its END IS KNOWABLE
 * WITHOUT EOF: the read stops as soon as the accumulated text parses. That
 * matters because relying on EOF makes the run hostage to the pipe close: when
 * a write-side close does not surface as EOF, the read never returns, the
 * process emits nothing on either stream, and the only visible symptom is the
 * outer exec bound killing a silent run.
 *
 * EOF remains a legitimate end (an empty stream is the keyless run shape), and
 * so does a TTY — there is no pipe to read, so the run is keyless. The wait is
 * additionally BOUNDED: a pipe that delivers neither a complete document nor
 * EOF is a broken transport, and the rejection names it instead of hiding
 * behind a timeout.
 */
export const CREDENTIAL_STDIN_TIMEOUT_MS = 30_000;

async function* defaultStdinChunks(): AsyncGenerator<Uint8Array> {
  if (process.stdin.isTTY) return;
  for await (const chunk of Bun.stdin.stream()) yield chunk;
}

function isCompletePayload(text: string): boolean {
  if (!text.trimEnd().endsWith("}")) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export async function readCredentialStdin(
  chunks: AsyncIterable<Uint8Array> = defaultStdinChunks(),
  timeoutMs: number = CREDENTIAL_STDIN_TIMEOUT_MS,
): Promise<string> {
  const collect = (async (): Promise<string> => {
    const decoder = new TextDecoder();
    let acc = "";
    for await (const chunk of chunks) {
      acc += decoder.decode(chunk, { stream: true });
      if (isCompletePayload(acc)) return acc;
    }
    return acc;
  })();
  const { promise: bound, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () =>
      reject(
        new Error(`credential stdin delivered neither a complete payload nor EOF within ${timeoutMs}ms`),
      ),
    timeoutMs,
  );
  try {
    return await Promise.race([collect, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Write the recheck round's status document to `path` (production:
 * RECHECK_STATUS_PATH; `MSTAR_RECHECK_STATUS_PATH` redirects it for tests, so
 * no suite writes the file a real runner owns). The target is a parameter
 * only so a test can write into its own temp dir instead of the one path a
 * real runner uses. Best-effort by contract: the status is attribution
 * evidence, so a failure to write it must never turn a completed review into
 * a failed run — it is logged and swallowed. Exported so the write path is
 * testable without a container.
 */
export function writeRecheckStatus(
  status: RecheckStatus,
  path: string = process.env.MSTAR_RECHECK_STATUS_PATH?.trim() || RECHECK_STATUS_PATH,
): void {
  try {
    writeFileSync(path, JSON.stringify(status));
  } catch (error) {
    console.error(`review: cannot write recheck status ${path}: ${(error as Error).message}`);
  }
}

/**
 * Write the runner-supplemented current-HEAD evidence slices sidecar to `path`
 * (production: RECHECK_HEAD_CATALOG_PATH; `MSTAR_RECHECK_HEAD_CATALOG_PATH`
 * redirects it for tests). Best-effort by contract, matching
 * `writeRecheckStatus`: written on every recheck round, overwriting any stale
 * or forged file with the current head's slices (including empty catalogs).
 */
export function writeRecheckHeadCatalog(
  headSha: string,
  slices: readonly EvidenceSlice[],
  path: string = process.env.MSTAR_RECHECK_HEAD_CATALOG_PATH?.trim() || RECHECK_HEAD_CATALOG_PATH,
): void {
  const doc: RecheckHeadCatalog = {
    schema: "mstar.recheck-head-catalog/v1",
    headSha,
    slices: [...slices],
  };
  try {
    writeFileSync(path, JSON.stringify(doc));
  } catch (error) {
    console.error(`review: cannot write recheck head catalog ${path}: ${(error as Error).message}`);
  }
}

/**
 * The failed round's per-selector disposition, produced by the seat-failover
 * probe's OWN gate walker (one rule, one place). No live context exists at
 * this point, so the context gate is reported as not evaluated rather than
 * guessed. A throw here is swallowed into a BOUNDED line — every failure
 * path shares the formatter's budget, including this one: attribution is
 * diagnosis, never a second failure.
 */
export function chainAttributionBlock(
  cause: string,
  chain: readonly string[],
  agentDir: string,
  authStorage: AuthStorage,
  poolManifest?: PoolManifest,
): string {
  try {
    const registry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
    return formatFailureAttribution(
      cause,
      attributionEntries(
        attributeChain(
          walkSeatGates({
            registry,
            chain,
            ...(poolManifest === undefined ? {} : { poolManifest }),
          }),
        ),
      ),
    );
  } catch (error) {
    return formatFailureAttribution(cause, [`chain attribution unavailable: ${(error as Error).message}`]);
  }
}
export function writeTokenUsageDoc(path: string, doc: TokenUsageDoc): void {
  const part = `${path}.part`;
  try {
    writeFileSync(part, JSON.stringify(doc));
    renameSync(part, path);
  } catch (error) {
    logRunnerEvent({
      event: "token_usage_write_failed",
      path,
      reason: (error as Error).message,
    });
  }
}

function clearTokenUsageDoc(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch (error) {
    logRunnerEvent({
      event: "token_usage_clear_failed",
      path,
      reason: (error as Error).message,
    });
  }
  try {
    writeFileSync(path, "");
  } catch {}
  return false;
}

/**
 * The structured evidence one terminal process fault leaves on stderr. The
 * consumer reads stderr for the last stage; a bare crash otherwise says only
 * that the runner died. Message only — no stack, never a credential shape.
 */
export type RunnerFatalEvent = {
  event: "runner_fatal";
  kind: "uncaught_exception" | "unhandled_rejection";
  message: string;
};

const FATAL_MESSAGE_MAX_CHARS = 500;

let fatalRedactValues: readonly string[] = [];

/**
 * Every string leaf of the credential payload (key pools and their custom
 * provider entries). A key too short to be a credential is skipped: exact
 * redaction of such a value would rewrite ordinary prose.
 */
function credentialValues(payload: string): string[] {
  const values: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") {
      if (value.length >= 8) values.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value)) collect(item);
    }
  };
  try {
    collect(JSON.parse(payload));
  } catch {}
  return values;
}

/**
 * The credential values a fatal message must never echo. Set once the runner
 * has read its credential payload; unshaped keys have no pattern of their own.
 */
export function setFatalRedactValues(values: readonly string[]): void {
  fatalRedactValues = values;
}

export function runnerFatalEvent(
  kind: RunnerFatalEvent["kind"],
  reason: unknown,
  redact: readonly string[] = fatalRedactValues,
): RunnerFatalEvent {
  const raw = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
  // A fatal message may embed a serialized payload, so remove both the raw and
  // the JSON-escaped form of every known credential before the cut.
  const forms = new Set<string>();
  for (const value of redact) {
    if (value === "") continue;
    forms.add(value);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== "") forms.add(escaped);
  }
  let exact = raw;
  for (const form of forms) exact = exact.split(form).join(REDACTED);
  // Exact before shape and before the cut: a credential crossing the 500-char
  // boundary must be replaced whole, never survive as a partial fragment.
  return { event: "runner_fatal", kind, message: redactSecretShapes(exact).slice(0, FATAL_MESSAGE_MAX_CHARS) };
}

/**
 * A liveness line for the WHOLE executable review: a long model call can leave
 * stderr silent while the exec channel is otherwise healthy. The interval is
 * unref'd so it can never keep the process alive on its own; the caller stops
 * it in `finally`.
 */
export type RunnerHeartbeatEvent = {
  event: "runner_heartbeat";
  elapsed_ms: number;
  level?: string;
};

const RUNNER_HEARTBEAT_INTERVAL_MS = 30_000;

export function startRunnerHeartbeat(
  level?: string,
  emit: (line: string) => void = (line) => console.error(line),
): () => void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const event: RunnerHeartbeatEvent = {
      event: "runner_heartbeat",
      elapsed_ms: Date.now() - startedAt,
      ...(level === undefined || level === "" ? {} : { level }),
    };
    emit(runnerEventLine(event));
  }, RUNNER_HEARTBEAT_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** The tier flag the heartbeat labels itself with, when argv carries one. */
function argvLevel(argv: readonly string[]): string | undefined {
  const index = argv.indexOf("--level");
  return index >= 0 ? argv[index + 1] : undefined;
}

type FatalListenerTarget = {
  on(event: "uncaughtException" | "unhandledRejection", listener: (reason: unknown) => void): unknown;
};

/**
 * Terminal-fault evidence. Installed ONLY when this module is the entry
 * point: an importing test must never take over the host process. The line
 * goes to stderr (stdout stays the envelope channel) and exits 1 — the
 * consumer's fail-closed path.
 */
export function installFatalHandlers(
  target: FatalListenerTarget = process,
  emit: (line: string) => void = (line) => console.error(line),
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  const handle = (kind: RunnerFatalEvent["kind"]) => (reason: unknown): void => {
    emit(runnerEventLine(runnerFatalEvent(kind, reason)));
    exit(1);
  };
  target.on("uncaughtException", handle("uncaught_exception"));
  target.on("unhandledRejection", handle("unhandled_rejection"));
}

type StopListenerTarget = {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
};

/** Graceful stop: the handler only requests abort; the entry decides the final exit code. */
export function installStopHandlers(target: StopListenerTarget, onSignal: () => void): void {
  target.on("SIGTERM", onSignal);
  target.on("SIGINT", onSignal);
}

/**
 * Run the CLI. Returns the process exit code; prints the mstar.review/v1
 * envelope JSON to stdout and diagnostics to stderr. Exported for
 * deterministic tests, which inject a fake `runtime` AND a fake credential
 * source (mock.module on this shared specifier is process-global and leaks
 * across bun test files).
 */
export async function main(
  argv: string[],
  runtime: AgentRuntime = ompAgentRuntime,
  readStdin: () => Promise<string> = readCredentialStdin,
  statusPath: string = process.env.MSTAR_RECHECK_STATUS_PATH?.trim() || RECHECK_STATUS_PATH,
  appliedModelPath: string = APPLIED_MODEL_PATH,
  tokenUsagePath: string = TOKEN_USAGE_PATH,
  signal?: AbortSignal,
  headCatalogPath: string = process.env.MSTAR_RECHECK_HEAD_CATALOG_PATH?.trim() || RECHECK_HEAD_CATALOG_PATH,
): Promise<number> {
  const stoppedCode = (code: number): number => (signal?.aborted === true ? 143 : code);
  let level: string;
  let inputPath: string;
  let recheckOutPath: string | undefined;
  let reportOutPath: string | undefined;
  try {
    ({ level, inputPath, recheckOutPath, reportOutPath } = parseArgs(argv));
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  if (!isReviewLevel(level)) {
    console.error(
      `review: unknown level ${JSON.stringify(level)} (expected one of: ${REVIEW_LEVELS.join(", ")})`,
    );
    return 2;
  }
  const stale: string[] = [];
  if (recheckOutPath !== undefined) stale.push(recheckOutPath, statusPath, headCatalogPath);
  if (reportOutPath !== undefined) stale.push(reportOutPath);
  stale.push(appliedModelPath);
  for (const path of stale) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      console.error(`review: cannot remove stale side-channel file ${path}: ${(error as Error).message}`);
      return 1;
    }
  }
  const tokenUsageClearFailed = !clearTokenUsageDoc(tokenUsagePath);
  let tokenUsageNonce: string | undefined;
  const flushTokenUsage = (buckets: TokenUsageBucket[]): void => {
    if (tokenUsageNonce === undefined || tokenUsageClearFailed) return;
    writeTokenUsageDoc(tokenUsagePath, { version: 1, nonce: tokenUsageNonce, buckets });
  };
  let agentDir: string | undefined;
  const removeAgentDir = (): void => {
    if (agentDir === undefined) return;
    try {
      rmSync(agentDir, { recursive: true, force: true });
    } catch (error) {
      console.error(`review: cannot remove credential directory ${agentDir}: ${(error as Error).message}`);
    }
  };
  let authStorage: AuthStorage | undefined;

  try {
    const chain = parseModelSelectors(Bun.env.OMP_REVIEW_MODEL);
    let poolManifest: PoolManifest | undefined;
    let input: AgentRuntimeRunInput;
    try {
      const parsed: unknown = JSON.parse(readFileSync(inputPath, "utf8"));
      const json = parseRunnerInput(parsed);
      poolManifest = json.poolManifest;
      await hydrateArtifact(json);
      tokenUsageNonce = json.tokenUsageNonce;
      anchorRecheckDeadline(Date.now(), level, json.outerDeadlineEpochMs);
      const skippedCollisions: string[] = [];
      const enrichedProxyMode = enrichProxyAliasesCompat(json.proxyMode);
      const dir = await writePerReviewModelsYaml(
        json.capabilityHosts,
        json.customProviders ?? [],
        (providerId) => {
          skippedCollisions.push(providerId);
        },
        enrichedProxyMode,
      );
      agentDir = dir;
      for (const providerId of skippedCollisions) {
        logRunnerEvent({
          event: "custom_provider_collision",
          provider_id: providerId,
          count: skippedCollisions.length,
        });
      }
      const credentialPayload = await readStdin();
      setFatalRedactValues(credentialValues(credentialPayload));
      try {
        authStorage = await loadCredentialPool(json, credentialPayload);
      } catch (error) {
        console.error(`review: credential pool rejected: ${(error as Error).message}`);
        return 1;
      }

      input = {
        level,
        worktreePath: json.worktreePath ?? process.cwd(),
        reconFacts: json.reconFacts ?? [],
        modelSelectors: chain,
        ...(json.modelOverrides !== undefined ? { modelOverrides: json.modelOverrides } : {}),
        ...(json.recheck !== undefined ? { recheck: json.recheck } : {}),
        ...(json.recheckAssignmentMaxBytes !== undefined
          ? { recheckAssignmentMaxBytes: json.recheckAssignmentMaxBytes }
          : {}),
        ...(json.outerDeadlineEpochMs !== undefined
          ? { outerDeadlineEpochMs: json.outerDeadlineEpochMs }
          : {}),
        ...(json.prContext !== undefined ? { prContext: json.prContext } : {}),
        ...(json.prChangedPaths !== undefined ? { prChangedPaths: json.prChangedPaths } : {}),
        ...(json.ciStatus !== undefined ? { ciStatus: json.ciStatus } : {}),
        ...(json.priorFindings !== undefined ? { priorFindings: json.priorFindings } : {}),
        ...(json.reviewPolicy !== undefined ? { reviewPolicy: json.reviewPolicy } : {}),
        ...(json.contextIncomplete === true ? { contextIncomplete: true } : {}),
        ...(json.seats !== undefined ? { seats: json.seats } : {}),
        ...(signal === undefined ? {} : { signal }),
        agentDir: dir,
        authStorage,
        onTokenUsage: flushTokenUsage,
      };
    } catch (error) {
      console.error(`review: cannot read runner input ${inputPath}: ${redactUrls((error as Error).message)}`);
      return 1;
    }

    try {
      const { envelope, coverage, recheck, recheckStatus, recheckHeadSlices, report, appliedModel, tokenUsage } = await runtime.runReview(input);
      if (appliedModel === undefined) {
        try {
          rmSync(appliedModelPath, { force: true });
        } catch (error) {
          logRunnerEvent({
            event: "applied_model_clear_failed",
            path: appliedModelPath,
            reason: (error as Error).message,
          });
        }
      } else {
        try {
          writeFileSync(appliedModelPath, JSON.stringify({ appliedModel } satisfies AppliedModelDoc));
        } catch (error) {
          logRunnerEvent({
            event: "applied_model_write_failed",
            path: appliedModelPath,
            reason: (error as Error).message,
          });
        }
      }
      if (tokenUsageClearFailed || tokenUsageNonce === undefined || tokenUsage === undefined || tokenUsage.length === 0) {
        clearTokenUsageDoc(tokenUsagePath);
      } else {
        writeTokenUsageDoc(tokenUsagePath, {
          version: 1,
          nonce: tokenUsageNonce,
          buckets: tokenUsage,
        } satisfies TokenUsageDoc);
      }
      if (recheckOutPath !== undefined && recheck !== null) {
        try {
          writeFileSync(recheckOutPath, JSON.stringify(recheck));
        } catch (error) {
          console.error(`review: cannot write recheck output ${recheckOutPath}: ${(error as Error).message}`);
          return 1;
        }
        writeRecheckHeadCatalog(recheck.headSha, recheckHeadSlices ?? [], headCatalogPath);
      }
      if (reportOutPath !== undefined && report !== null) {
        try {
          writeFileSync(reportOutPath, JSON.stringify(report));
        } catch (error) {
          logRunnerEvent({
            event: "report_write_failed",
            path: reportOutPath,
            reason: (error as Error).message,
          });
        }
      }
      if (recheckOutPath !== undefined && recheckStatus !== undefined) {
        writeRecheckStatus(recheckStatus, statusPath);
      }
      if (coverage !== undefined && !isReviewCoverage(coverage)) {
        console.error(
          `review: coverage block failed its own shape: ${JSON.stringify(coverage).slice(0, 300)}`,
        );
        return 1;
      }
      console.log(JSON.stringify(coverage === undefined ? envelope : { ...envelope, coverage }));
      return stoppedCode(0);
    } catch (error) {
      if (error instanceof RunnerBudgetExhausted) {
        const signal = error.signal();
        if (!isReviewBudgetExhaustedSignal(signal)) {
          console.error(`review: budget-exhausted signal failed its own shape: ${JSON.stringify(signal)}`);
          return 1;
        }
        if (error.appliedModel !== undefined) {
          try {
            writeFileSync(appliedModelPath, JSON.stringify({ appliedModel: error.appliedModel } satisfies AppliedModelDoc));
          } catch (writeError) {
            logRunnerEvent({
              event: "applied_model_write_failed",
              path: appliedModelPath,
              reason: (writeError as Error).message,
            });
          }
        }
        if (recheckOutPath !== undefined && error.recheck !== null) {
          try {
            writeFileSync(recheckOutPath, JSON.stringify(error.recheck));
          } catch (writeError) {
            console.error(`review: cannot write recheck output ${recheckOutPath}: ${(writeError as Error).message}`);
          }
        }
        if (recheckOutPath !== undefined && error.recheckStatus !== undefined) {
          writeRecheckStatus(error.recheckStatus, statusPath);
        }
        console.log(JSON.stringify(signal));
        return stoppedCode(0);
      }
      if (error instanceof ReviewNoOutputFailure) {
        if (recheckOutPath !== undefined && error.recheck !== null) {
          try {
            writeFileSync(recheckOutPath, JSON.stringify(error.recheck));
          } catch (writeError) {
            console.error(`review: cannot write recheck output ${recheckOutPath}: ${(writeError as Error).message}`);
          }
        }
        if (recheckOutPath !== undefined && error.recheckStatus !== undefined) {
          writeRecheckStatus(error.recheckStatus, statusPath);
        }
      }
      const cause = (error as Error).message;
      if (agentDir !== undefined && authStorage !== undefined) {
        console.error(chainAttributionBlock(cause, chain, agentDir, authStorage, poolManifest));
      } else {
        console.error(formatFailureAttribution(cause, []));
      }
      return stoppedCode(1);
    }
  } finally {
    authStorage?.close();
    removeAgentDir();
  }
}

if (import.meta.main) {
  installFatalHandlers();
  const argv = Bun.argv.slice(2);
  const stopHeartbeat = startRunnerHeartbeat(argvLevel(argv));
  const stop = new AbortController();
  let abortRequested = false;
  installStopHandlers(process, () => {
    abortRequested = true;
    stop.abort();
    setTimeout(() => process.exit(143), 2_000).unref();
  });
  try {
    const code = await main(argv, undefined, undefined, undefined, undefined, undefined, stop.signal);
    process.exitCode = abortRequested ? 143 : code;
  } finally {
    stopHeartbeat();
  }
}
