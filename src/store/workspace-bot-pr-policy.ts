/**
 * Per-workspace bot-PR review policy (migration 0178).
 *
 * Controls whether PRs authored by `[bot]` accounts are reviewed:
 * - `ignore` (default when columns are NULL or unreadable): skip all bot PRs.
 * - `allow_list`: admit only bots whose normalized login appears in `allowlist`.
 * - `all`: admit all bots EXCEPT this App's own bot login (`appSlug`).
 *
 * Anti-self-loop guarantee: `isBotLoginAllowed` ALWAYS rejects the App's own
 * bot login regardless of mode or allowlist contents.
 */

export const BOT_PR_POLICY_MODES = ["ignore", "allow_list", "all"] as const;

export type BotPrPolicyMode = (typeof BOT_PR_POLICY_MODES)[number];

export type BotPrPolicy = {
  mode: BotPrPolicyMode;
  allowlist: string[];
};

export const DEFAULT_BOT_PR_POLICY: BotPrPolicy = Object.freeze({
  mode: "ignore",
  allowlist: Object.freeze([] as string[]) as string[],
});

export const BOT_PR_ALLOWLIST_MAX_ENTRIES = 50;
export const BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH = 100;

const BOT_LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

type BotPrPolicyStatement = {
  bind(...values: unknown[]): BotPrPolicyStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
};

export type BotPrPolicyDb = {
  prepare(query: string): BotPrPolicyStatement;
};

type StoredBotPrPolicyRow = {
  review_bot_prs: string | null;
  review_bot_allowlist_json: string | null;
};

function freshDefaultPolicy(): BotPrPolicy {
  return { mode: "ignore", allowlist: [] };
}

function toAsciiLower(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
}

function isBotPrPolicyMode(value: unknown): value is BotPrPolicyMode {
  return typeof value === "string" && (BOT_PR_POLICY_MODES as readonly string[]).includes(value);
}

/**
 * Normalize a GitHub bot login for comparison and storage: trim whitespace,
 * ASCII lowercase, and strip a single trailing `[bot]` (case-insensitive).
 */
export function normalizeBotLogin(login: string): string {
  const lower = toAsciiLower(login.trim());
  return lower.endsWith("[bot]") ? lower.slice(0, -5) : lower;
}

/**
 * Check whether a raw allowlist entry is syntactically valid before storing.
 * Enforces the raw trimmed length bound (1..100) and GitHub-style slug syntax
 * on the normalized login.
 */
export function isValidBotAllowlistEntry(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > BOT_PR_ALLOWLIST_MAX_ENTRY_LENGTH) {
    return false;
  }
  return BOT_LOGIN_PATTERN.test(normalizeBotLogin(trimmed));
}

/**
 * Validate and normalize an untrusted bot-PR policy input payload.
 * Validates `allowlist` strictly even when `mode !== 'allow_list'` so
 * malformed arrays are never silently persisted.
 */
export function parseBotPrPolicyInput(
  raw: unknown,
): { ok: true; policy: BotPrPolicy } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "bot PR policy must be a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  if (!isBotPrPolicyMode(record.mode)) {
    return {
      ok: false,
      error: `mode must be one of: ${BOT_PR_POLICY_MODES.join(", ")}`,
    };
  }
  const rawAllowlist = record.allowlist;
  if (rawAllowlist === undefined) {
    return { ok: true, policy: { mode: record.mode, allowlist: [] } };
  }
  if (!Array.isArray(rawAllowlist)) {
    return { ok: false, error: "allowlist must be an array of bot login strings" };
  }
  if (rawAllowlist.length > BOT_PR_ALLOWLIST_MAX_ENTRIES) {
    return {
      ok: false,
      error: `allowlist must contain at most ${BOT_PR_ALLOWLIST_MAX_ENTRIES} entries`,
    };
  }
  const allowlist: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawAllowlist) {
    if (typeof entry !== "string" || !isValidBotAllowlistEntry(entry)) {
      return { ok: false, error: "allowlist contains an invalid bot login" };
    }
    const normalized = normalizeBotLogin(entry);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      allowlist.push(normalized);
    }
  }
  return { ok: true, policy: { mode: record.mode, allowlist } };
}

/**
 * Parse a stored `workspaces` policy row without throwing.
 * Missing rows, NULL columns, or unrecognized modes fall back to `ignore` with
 * an empty allowlist. Unreadable or invalid allowlist JSON fails safe to `[]`.
 */
export function parseStoredBotPrPolicy(row: StoredBotPrPolicyRow | null): BotPrPolicy {
  if (row === null || row.review_bot_prs === null || !isBotPrPolicyMode(row.review_bot_prs)) {
    return freshDefaultPolicy();
  }
  const mode = row.review_bot_prs;
  let allowlist: string[] = [];
  if (typeof row.review_bot_allowlist_json === "string" && row.review_bot_allowlist_json.length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.review_bot_allowlist_json);
      if (Array.isArray(parsed) && parsed.length <= BOT_PR_ALLOWLIST_MAX_ENTRIES) {
        const normalized: string[] = [];
        const seen = new Set<string>();
        let allValid = true;
        for (const entry of parsed) {
          if (typeof entry !== "string" || !isValidBotAllowlistEntry(entry)) {
            allValid = false;
            break;
          }
          const value = normalizeBotLogin(entry);
          if (!seen.has(value)) {
            seen.add(value);
            normalized.push(value);
          }
        }
        if (allValid) {
          allowlist = normalized;
        }
      }
    } catch {
      allowlist = [];
    }
  }
  return { mode, allowlist };
}

/**
 * Decide whether a bot-authored PR login is admitted under `policy`.
 * Hard anti-self-loop guards:
 * - Under non-`ignore` modes, an empty/unsynced `appSlug` fails closed so this
 *   App can never accidentally review its own bot PRs.
 * - This App's own bot login (`appSlug`) is ALWAYS denied regardless of `mode`
 *   or `allowlist`.
 */
export function isBotLoginAllowed(
  login: string,
  policy: BotPrPolicy,
  appSlug?: string,
): boolean {
  if (policy.mode === "ignore") {
    return false;
  }
  const normalizedLogin = normalizeBotLogin(login);
  if (normalizedLogin.length === 0) {
    return false;
  }
  if (typeof appSlug !== "string" || appSlug.trim().length === 0) {
    return false;
  }
  if (normalizedLogin === normalizeBotLogin(appSlug)) {
    return false;
  }
  if (policy.mode === "all") {
    return true;
  }
  return policy.allowlist.some((entry) => normalizeBotLogin(entry) === normalizedLogin);
}

/** Read a live workspace's bot-PR review policy from D1. */
export async function readWorkspaceBotPrPolicy(
  db: BotPrPolicyDb,
  workspaceId: string,
): Promise<BotPrPolicy> {
  const row = await db
    .prepare(
      `SELECT review_bot_prs, review_bot_allowlist_json
         FROM workspaces
        WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(workspaceId)
    .first<StoredBotPrPolicyRow>();
  return parseStoredBotPrPolicy(row);
}

/**
 * Persist a workspace's bot-PR review policy. Re-validates before writing and
 * returns `true` when a live workspace row was updated.
 */
export async function setWorkspaceBotPrPolicy(
  db: BotPrPolicyDb,
  workspaceId: string,
  policy: BotPrPolicy,
): Promise<boolean> {
  const parsed = parseBotPrPolicyInput(policy);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const result = await db
    .prepare(
      `UPDATE workspaces
          SET review_bot_prs = ?,
              review_bot_allowlist_json = ?
        WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(parsed.policy.mode, JSON.stringify(parsed.policy.allowlist), workspaceId)
    .run();
  return result.meta.changes > 0;
}
