import { isDictionaryKey, t, type DictionaryKey, type Locale } from "../../i18n";
import { removeChanged } from "./data";
import type { OpNotice } from "./PageNotice";

/**
 * SPA mirror of the server `isMcpAllowedForPlan` rule (no src/dashboard imports in SPA).
 */
export function isMcpAllowedForPlanSpa(
  planId: string | null | undefined,
  mode: string | null | undefined,
): boolean {
  return mode === "self-hosted" ? true : planId != null && planId !== "free";
}

function isParamValue(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function paramsInterpolable(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.values(value).every(isParamValue))
  );
}

function refusalBody(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function verifyReasonMessage(locale: Locale, reason: string): string {
  if (reason === "invalid_key") return t(locale, "settings.verify.invalid_key");
  if (reason === "quota_exhausted") return t(locale, "settings.verify.quota_exhausted");
  if (reason === "rate_limited") return t(locale, "settings.verify.rate_limited");
  if (reason === "unreachable") return t(locale, "settings.verify.unreachable");
  if (reason === "unsupported_provider") return t(locale, "settings.verify.unsupported_provider");
  return t(locale, "settings.verify.unexpected");
}

/**
 * The add-key refusal's face: STATUS first, body second. The status picks the
 * cause family, and inside that family a keyed JSON body wins, then a
 * recognised reason, then the family's own generic copy — so no status reaches
 * the operator as one undifferentiated "unexpected response" (I-000573).
 * `settings.verify.unexpected` survives only as the shared fallback for a
 * status no rule classifies, and never carries the body or the key material.
 */
export function verifyRefusalMessage(locale: Locale, status: number, body: string): string {
  const parsed = refusalBody(body);
  const keyed =
    parsed !== null &&
    typeof parsed.key === "string" &&
    isDictionaryKey(parsed.key) &&
    paramsInterpolable(parsed.params)
      ? { key: parsed.key as DictionaryKey, params: parsed.params as Record<string, string | number> | undefined }
      : undefined;
  if (keyed !== undefined) return t(locale, keyed.key, keyed.params);
  switch (status) {
    case 400: {
      const reason = parsed?.reason;
      return typeof reason === "string"
        ? verifyReasonMessage(locale, reason)
        : t(locale, "settings.providers.addKeyRefused");
    }
    case 403:
      return t(locale, "settings.providers.addKeyForbidden");
    case 404:
      return t(locale, "settings.providers.addKeyUnknownApp");
    case 409:
      return t(locale, "settings.providers.addKeyConflict");
    case 429:
      return t(locale, "settings.providers.addKeyRateLimited");
    case 500:
      return t(
        locale,
        parsed === null ? "settings.providers.addKeyNoMasterKey" : "settings.providers.addKeyStorageFailed",
      );
    default:
      return t(
        locale,
        parsed === null ? "settings.providers.addKeyUnreadable" : "settings.verify.unexpected",
      );
  }
}

/**
 * The SPA's one refusal → copy boundary. Copy comes only from the dictionary:
 * a body carrying a `key` this build knows renders that key's copy; anything
 * else — an unknown key from a newer server, non-interpolable params, a bare
 * token, a raw body — renders the fallback its CALL SITE names, because the
 * resolver serves both a settings write and the provider-model preview `GET`.
 * A server `message` is never rendered: it is `en`, unbounded, and carries no
 * stable identity a translator or a test could hold.
 */
export function settingsErrorMessage(
  locale: Locale,
  body: string,
  fallback: "common.loadFailed" | "common.saveFailed",
): string {
  try {
    const parsed = JSON.parse(body) as {
      key?: unknown;
      params?: unknown;
      code?: unknown;
      selector?: unknown;
    };
    if (typeof parsed.key === "string" && isDictionaryKey(parsed.key)) {
      if (!paramsInterpolable(parsed.params)) return t(locale, fallback);
      return t(locale, parsed.key, parsed.params as Record<string, string | number> | undefined);
    }
    if (parsed.code === "not_in_verified_models" && typeof parsed.selector === "string") {
      return t(locale, "settings.membership.not_in_verified_models", { selector: parsed.selector });
    }
  } catch {
  }
  return t(locale, fallback);
}

/**
 * Resolve a settings/pinned POST response to its op outcome: a mapped 4xx
 * resolves through the keyed resolver; a 2xx whose body reports
 * `changed: false` — the remove routes' tolerant no-op, where the row was
 * already gone — is a WARNING carrying the localized no-change copy, never
 * "Changes saved."; every other 2xx is the caller's success copy.
 */
export function settingsOpOutcome(
  locale: Locale,
  status: number,
  body: string,
  successMessage?: string,
): OpNotice {
  if (status < 200 || status >= 300) {
    return { kind: "error", message: settingsErrorMessage(locale, body, "common.saveFailed") };
  }
  if (removeChanged(body) === false) {
    return { kind: "warn", message: t(locale, "settings.removeNoChange") };
  }
  return { kind: "success", message: successMessage ?? t(locale, "settings.changesSaved") };
}
