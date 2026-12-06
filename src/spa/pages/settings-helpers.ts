import { isDictionaryKey, t, type DictionaryKey, type Locale } from "../../i18n";
import { postForm } from "../api";
import { removeChanged } from "./data";
import type { OpNotice } from "./PageNotice";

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

/**
 * THE pending-installation bind flow, shared by the Apps list and the App
 * detail's install block: POST the bind, follow GitHub's authorize redirect
 * when the route asks for the account proof, hand the caller to the scoped
 * repo-claim setup when the route answers `repo_claims_available` (an App with
 * a stored secret binds per repository, never installation-wide), else report
 * that the bind landed and let the caller reload what it shows.
 *
 * `appGithubAppId` is the numeric GitHub App id the route parses — never the
 * local App row id — and the path carries `/api`, which is where the route is
 * registered.
 */
export async function postInstallationBind(
  base: string,
  appGithubAppId: number,
  installationId: number,
  /** Last check before a GitHub OAuth redirect; false leaves the page where it is. */
  beforeAuthorize: () => boolean = () => true,
): Promise<"authorize" | "bound" | "setup" | "failed"> {
  let status: number;
  let body: string;
  try {
    ({ status, body } = await postForm(`${base}/api/apps/${appGithubAppId}/bind-installation`, {
      installationId: String(installationId),
    }));
  } catch {
    return "failed";
  }
  if (status === 409) {
    // The one refusal with a supported recovery: the server names the scoped
    // setup page. Only a same-site setup path is followed — never an off-site
    // or relative-to-elsewhere URL.
    try {
      const refusal = JSON.parse(body) as { error?: unknown; setup_path?: unknown };
      const setupPath = refusal.setup_path;
      if (refusal.error === "repo_claims_available" && typeof setupPath === "string" && setupPath.startsWith("/setup/")) {
        if (beforeAuthorize()) window.location.assign(setupPath);
        return "setup";
      }
    } catch {
      // A body that is not the refusal JSON falls through to the generic failure.
    }
  }
  if (status !== 200) return "failed";
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "failed";
  }
  const authorizeUrl = (parsed as { authorize_url?: unknown } | null)?.authorize_url;
  if (typeof authorizeUrl === "string") {
    // A bind completing after a workspace switch must not navigate the user
    // away from the workspace they are now in.
    if (beforeAuthorize()) window.location.assign(authorizeUrl);
    return "authorize";
  }
  return "bound";
}
