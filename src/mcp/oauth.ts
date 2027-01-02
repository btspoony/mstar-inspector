import { getCookie } from "hono/cookie";
import type { Context } from "hono";
import {
  MCP_OAUTH_DEFAULT_SCOPE,
  MCP_OAUTH_SCOPES,
  consumeMcpOAuthAuthRequest,
  consumeMcpOAuthCode,
  createMcpOAuthAuthRequest,
  getMcpOAuthAuthRequest,
  getMcpOAuthClient,
  isValidPkceChallenge,
  issueMcpOAuthCode,
  registerMcpOAuthClient,
  setMcpOAuthAuthRequestCsrfHash,
  sha256Hex,
  touchMcpOAuthClient,
  type McpOAuthAuthRequest,
} from "../store/mcp-oauth";
import { mintWorkspaceMcpToken } from "../store/workspace-mcp-tokens";
import type { D1Like } from "../store/types";
import {
  SESSION_COOKIE,
  expireCookie,
  randomToken,
  readSessionValue,
  serializeCookie,
  timingSafeEqual,
} from "../dashboard/session";
import { canManageRole, workspaceMembershipsWithPlans } from "../dashboard/index";
import {
  listWorkspaceMembershipOptions,
  type WorkspaceStoreD1,
} from "../dashboard/workspace-store";
import { isMcpAllowedForPlan, resolveWorkspacePlan } from "../dashboard/entitlement";
import { deploymentModeOf, type Env } from "../worker/env";
import { DASHBOARD_THEME_SCRIPT_SHA256, taskPage } from "../dashboard/views";
import { applySecurityHeaders } from "../worker/security-headers";
import { resolveLocale, t, type Locale } from "../i18n/server";

type McpOAuthContext = Context<{ Bindings: Env }>;
type OAuthDb = D1Like & WorkspaceStoreD1;

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" } as const;
const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" } as const;
const DISCOVERY_CACHE_CONTROL = "public, max-age=300";
const CSRF_COOKIE_PREFIX = "__Host-mstar-mcp-oauth-csrf-";
const CSRF_COOKIE_MAX_AGE_SEC = 600;
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
const AUTH_REQUEST_ID_PATTERN = /^mor_[A-Za-z0-9_-]{24}$/;
const OAUTH_LABEL_PREFIX = "OAuth: ";
const MAX_TOKEN_LABEL_LENGTH = 64;
const OAUTH_RATE_LIMIT_MAX = 60;
const OAUTH_RATE_LIMIT_WINDOW_MS = 60_000;
const enc = new TextEncoder();

function csrfCookieName(reqId: string): string {
  return `${CSRF_COOKIE_PREFIX}${reqId}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function htmlResponse(
  html: string,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({ ...HTML_HEADERS, "cache-control": "no-store", ...extraHeaders });
  applySecurityHeaders(headers, { scriptHashes: [DASHBOARD_THEME_SCRIPT_SHA256] });
  return new Response(html, { status, headers });
}

function oauthErrorPage(message: string, locale: Locale): string {
  return taskPage({
    title: t(locale, "mcpOAuth.error.title"),
    heading: t(locale, "mcpOAuth.error.title"),
    notice: { tone: "danger", text: escapeHtml(message) },
    refusal: true,
    locale,
  });
}

function errorHtmlResponse(message: string, status: number, locale: Locale): Response {
  return htmlResponse(oauthErrorPage(message, locale), status);
}

function rateLimitedResponse(locale: Locale | null, retryAfterSec: number): Response {
  const retryAfter = String(retryAfterSec);
  if (locale === null) {
    return jsonResponse(
      { error: "rate_limited", error_description: "Too many requests. Retry later." },
      429,
      { "retry-after": retryAfter, "cache-control": "no-store" },
    );
  }
  return htmlResponse(oauthErrorPage(t(locale, "mcpOAuth.error.rateLimited"), locale), 429, {
    "retry-after": retryAfter,
  });
}

function redirectResponse(location: string, setCookie?: string): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  if (setCookie !== undefined) headers.set("set-cookie", setCookie);
  return new Response(null, { status: 302, headers });
}

function redirectWithParams(
  redirectUri: string,
  params: Record<string, string | null>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null) url.searchParams.set(key, value);
  }
  return url.toString();
}

function tokenJsonResponse(body: unknown, status = 200): Response {
  return jsonResponse(body, status, { "cache-control": "no-store", pragma: "no-cache" });
}

function invalidClientMetadata(description: string): Response {
  return jsonResponse(
    { error: "invalid_client_metadata", error_description: description },
    400,
    { "cache-control": "no-store" },
  );
}

function parseScope(raw: string | undefined): string | null {
  if (raw === undefined) return MCP_OAUTH_DEFAULT_SCOPE;
  const parts = raw.trim().split(/\s+/).filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  const allowed = new Set<string>(MCP_OAUTH_SCOPES);
  for (const part of parts) {
    if (!allowed.has(part)) return null;
  }
  return parts.join(" ");
}

function oauthDbOf(c: McpOAuthContext): OAuthDb | null {
  return (c.env.DB as unknown as OAuthDb | undefined) ?? null;
}

/** Fixed-window per-IP cap on unauthenticated OAuth D1 writes; null when allowed. */
async function oauthRateLimitRetryAfter(
  c: McpOAuthContext,
  endpoint: "register" | "authorize",
): Promise<number | null> {
  const kv = c.env.IDEMPOTENCY_KV as Env["IDEMPOTENCY_KV"] | undefined;
  if (kv === undefined || kv === null) return null;
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const now = Date.now();
  const windowStart = Math.floor(now / OAUTH_RATE_LIMIT_WINDOW_MS) * OAUTH_RATE_LIMIT_WINDOW_MS;
  const key = `mcp-oauth-rate:${endpoint}:${ip}:${windowStart}`;
  let count = 0;
  try {
    const current = await kv.get(key);
    count = current === null ? 0 : Number.parseInt(current, 10) || 0;
  } catch {
    return null;
  }
  if (count >= OAUTH_RATE_LIMIT_MAX) {
    return Math.max(1, Math.ceil((windowStart + OAUTH_RATE_LIMIT_WINDOW_MS - now) / 1000));
  }
  try {
    await kv.put(key, String(count + 1), {
      expirationTtl: Math.ceil(OAUTH_RATE_LIMIT_WINDOW_MS / 1000) + 60,
    });
  } catch {
    // Rate-limit storage is best effort; a KV fault must not block a valid request.
  }
  return null;
}

export function handleOAuthProtectedResourceMetadata(c: McpOAuthContext): Response {
  const origin = new URL(c.req.url).origin;
  return jsonResponse(
    {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: [...MCP_OAUTH_SCOPES],
    },
    200,
    { "cache-control": DISCOVERY_CACHE_CONTROL },
  );
}

export function handleOAuthAuthorizationServerMetadata(c: McpOAuthContext): Response {
  const origin = new URL(c.req.url).origin;
  return jsonResponse(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/mcp/oauth/authorize`,
      token_endpoint: `${origin}/mcp/oauth/token`,
      registration_endpoint: `${origin}/mcp/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...MCP_OAUTH_SCOPES],
    },
    200,
    { "cache-control": DISCOVERY_CACHE_CONTROL },
  );
}

export async function handleOAuthRegister(c: McpOAuthContext): Promise<Response> {
  const db = oauthDbOf(c);
  if (db === null) {
    return jsonResponse(
      { error: "server_error", error_description: "Dashboard storage is not configured." },
      503,
      { "cache-control": "no-store" },
    );
  }
  const limited = await oauthRateLimitRetryAfter(c, "register");
  if (limited !== null) return rateLimitedResponse(null, limited);
  let body: unknown;
  try {
    body = JSON.parse(await c.req.text());
  } catch {
    return invalidClientMetadata("Request body must be valid JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return invalidClientMetadata("Request body must be a JSON object.");
  }
  const record = body as Record<string, unknown>;
  const rawName = record.client_name;
  if (rawName !== undefined && rawName !== null && typeof rawName !== "string") {
    return invalidClientMetadata("client_name must be a string.");
  }
  const outcome = await registerMcpOAuthClient(db, {
    clientName: typeof rawName === "string" ? rawName : null,
    redirectUris: record.redirect_uris,
  });
  if (outcome.kind === "invalid") return invalidClientMetadata(outcome.error);
  return jsonResponse(
    {
      client_id: outcome.client.clientId,
      client_name: outcome.client.clientName,
      redirect_uris: outcome.client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
    201,
    { "cache-control": "no-store" },
  );
}

function renderWorkspacePicker(input: {
  login: string;
  clientName: string;
  reqId: string;
  csrf: string;
  locale: Locale;
  scope: string;
  rows: Array<{
    id: string;
    slug: string;
    name: string;
    plan: string;
    allowed: boolean;
  }>;
}): string {
  let firstAllowed = true;
  const rowsHtml = input.rows
    .map((row) => {
      const checked = row.allowed && firstAllowed;
      if (checked) firstAllowed = false;
      const upgradeHref = `/dashboard/${encodeURIComponent(row.slug)}/settings?tab=plan-usage`;
      const restriction = row.allowed
        ? ""
        : ` <span class="pill">${escapeHtml(t(input.locale, "mcpOAuth.proRequired"))}</span> <a class="task-link" href="${escapeHtml(upgradeHref)}">${escapeHtml(t(input.locale, "mcpOAuth.upgradeToPro"))}</a>`;
      const radioState = row.allowed ? (checked ? " checked" : "") : " disabled";
      return `          <li>
            <label><input type="radio" name="workspace_id" value="${escapeHtml(row.id)}"${radioState}> <span class="pick">${escapeHtml(row.name)}</span> <span class="pill">${escapeHtml(row.plan)}</span>${restriction}</label>
          </li>`;
    })
    .join("\n");
  const rowsBlock =
    rowsHtml === ""
      ? `        <p>${escapeHtml(t(input.locale, "mcpOAuth.noWorkspaces"))}</p>\n`
      : `        <ul class="rows choices">\n${rowsHtml}\n        </ul>\n`;
  const hasAllowed = input.rows.some((row) => row.allowed);
  const approveButton = hasAllowed
    ? `            <button type="submit" name="decision" value="approve" class="btn btn-primary">${escapeHtml(t(input.locale, "mcpOAuth.approve"))}</button>\n`
    : "";
  const hasWriteScope = input.scope.split(/\s+/).includes("mcp:write");
  const scopeBlock = `        <p class="task-note">${escapeHtml(t(input.locale, "mcpOAuth.scopeSummary", { scope: input.scope }))}</p>
        <p class="task-note">${escapeHtml(t(input.locale, hasWriteScope ? "mcpOAuth.scopeWriteWarning" : "mcpOAuth.scopeReadOnly"))}</p>
`;
  const content = `      <form method="post" action="/mcp/oauth/authorize">
        <input type="hidden" name="req" value="${escapeHtml(input.reqId)}">
        <input type="hidden" name="csrf" value="${escapeHtml(input.csrf)}">
${scopeBlock}${rowsBlock}        <div class="task-actions">
${approveButton}            <button type="submit" name="decision" value="deny" class="btn btn-secondary">${escapeHtml(t(input.locale, "mcpOAuth.deny"))}</button>
        </div>
      </form>
`;
  return taskPage({
    title: t(input.locale, "mcpOAuth.title"),
    heading: t(input.locale, "mcpOAuth.heading", { client: input.clientName }),
    lede: t(input.locale, "mcpOAuth.lede"),
    content,
    who: input.login,
    locale: input.locale,
  });
}

export async function handleOAuthAuthorizeGet(c: McpOAuthContext): Promise<Response> {
  const locale = resolveLocale(c.req.raw);
  const db = oauthDbOf(c);
  if (db === null) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.storageNotConfigured"), 503, locale);
  }
  const limited = await oauthRateLimitRetryAfter(c, "authorize");
  if (limited !== null) return rateLimitedResponse(locale, limited);
  const now = new Date().toISOString();
  let authRequest: McpOAuthAuthRequest;
  let clientName: string;

  const reqParam = c.req.query("req");
  if (reqParam !== undefined) {
    const existing = await getMcpOAuthAuthRequest(db, reqParam);
    if (
      existing === null ||
      existing.consumedAt !== null ||
      Date.parse(existing.expiresAt) <= Date.parse(now)
    ) {
      return errorHtmlResponse(t(locale, "mcpOAuth.error.requestInvalidOrExpired"), 400, locale);
    }
    const client = await getMcpOAuthClient(db, existing.clientId);
    if (client === null) return errorHtmlResponse(t(locale, "mcpOAuth.error.unknownClient"), 400, locale);
    authRequest = existing;
    clientName = client.clientName;
  } else {
    if (c.req.query("response_type") !== "code") {
      return errorHtmlResponse(t(locale, "mcpOAuth.error.unsupportedResponseType"), 400, locale);
    }
    const clientId = c.req.query("client_id");
    if (clientId === undefined || clientId === "") {
      return errorHtmlResponse(t(locale, "mcpOAuth.error.missingClientId"), 400, locale);
    }
    const client = await getMcpOAuthClient(db, clientId);
    if (client === null) return errorHtmlResponse(t(locale, "mcpOAuth.error.unknownClient"), 400, locale);
    const redirectUri = c.req.query("redirect_uri");
    if (redirectUri === undefined || !client.redirectUris.includes(redirectUri)) {
      return errorHtmlResponse(t(locale, "mcpOAuth.error.invalidRedirectUri"), 400, locale);
    }
    if (c.req.query("code_challenge_method") !== "S256") {
      return errorHtmlResponse(t(locale, "mcpOAuth.error.unsupportedChallengeMethod"), 400, locale);
    }
    const codeChallenge = c.req.query("code_challenge");
    if (codeChallenge === undefined || !isValidPkceChallenge(codeChallenge)) {
      return errorHtmlResponse(t(locale, "mcpOAuth.error.invalidCodeChallenge"), 400, locale);
    }
    const scope = parseScope(c.req.query("scope"));
    if (scope === null) return errorHtmlResponse(t(locale, "mcpOAuth.error.invalidScope"), 400, locale);
    const stateRaw = c.req.query("state");
    const state = stateRaw === undefined || stateRaw === "" ? null : stateRaw;
    authRequest = await createMcpOAuthAuthRequest(db, {
      clientId: client.clientId,
      redirectUri,
      codeChallenge,
      state,
      scope,
      now,
    });
    clientName = client.clientName;
  }

  const sessionSecret = c.env.DASHBOARD_SESSION_SECRET;
  const session = sessionSecret
    ? await readSessionValue(getCookie(c, SESSION_COOKIE), sessionSecret)
    : null;
  if (session === null) {
    const returnTo = `/mcp/oauth/authorize?req=${authRequest.id}`;
    return redirectResponse(`/dashboard/login?return_to=${encodeURIComponent(returnTo)}`);
  }

  const csrf = randomToken(24);
  await setMcpOAuthAuthRequestCsrfHash(db, {
    id: authRequest.id,
    csrfTokenHash: await sha256Hex(csrf),
  });

  const options = await listWorkspaceMembershipOptions(db, session.login);
  const manageable = options.filter((row) => canManageRole(row.role));
  const withPlans = await workspaceMembershipsWithPlans(c.env, manageable);
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const rows = withPlans.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    plan: row.plan,
    allowed: isMcpAllowedForPlan(row.planId, mode),
  }));
  const html = renderWorkspacePicker({
    login: session.login,
    clientName,
    reqId: authRequest.id,
    csrf,
    rows,
    locale,
    scope: authRequest.scope,
  });
  const headers = new Headers({
    ...HTML_HEADERS,
    "cache-control": "private, no-store",
    "set-cookie": serializeCookie(csrfCookieName(authRequest.id), csrf, CSRF_COOKIE_MAX_AGE_SEC),
  });
  applySecurityHeaders(headers, { scriptHashes: [DASHBOARD_THEME_SCRIPT_SHA256] });
  return new Response(html, { status: 200, headers });
}

export async function handleOAuthAuthorizePost(c: McpOAuthContext): Promise<Response> {
  const locale = resolveLocale(c.req.raw);
  const db = oauthDbOf(c);
  if (db === null) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.storageNotConfigured"), 503, locale);
  }
  const sessionSecret = c.env.DASHBOARD_SESSION_SECRET;
  const session = sessionSecret
    ? await readSessionValue(getCookie(c, SESSION_COOKIE), sessionSecret)
    : null;
  if (session === null) return errorHtmlResponse(t(locale, "mcpOAuth.error.signInRequired"), 403, locale);

  let body: Record<string, unknown>;
  try {
    body = (await c.req.parseBody()) as unknown as Record<string, unknown>;
  } catch {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.invalidFormSubmission"), 400, locale);
  }
  const fieldValue = (name: string): string | null => {
    const value = body[name];
    return typeof value === "string" ? value : null;
  };

  const reqId = fieldValue("req");
  if (reqId === null || reqId === "") {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.missingAuthRequest"), 400, locale);
  }
  if (!AUTH_REQUEST_ID_PATTERN.test(reqId)) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.requestInvalidOrExpired"), 400, locale);
  }

  const csrf = fieldValue("csrf");
  const csrfCookie = getCookie(c, csrfCookieName(reqId));
  if (
    csrf === null ||
    csrfCookie === undefined ||
    !CSRF_TOKEN_PATTERN.test(csrf) ||
    !CSRF_TOKEN_PATTERN.test(csrfCookie) ||
    !timingSafeEqual(enc.encode(csrfCookie), enc.encode(csrf))
  ) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.csrfFailed"), 403, locale);
  }

  const now = new Date().toISOString();
  const authRequest = await getMcpOAuthAuthRequest(db, reqId);
  if (
    authRequest === null ||
    authRequest.consumedAt !== null ||
    Date.parse(authRequest.expiresAt) <= Date.parse(now)
  ) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.requestInvalidOrExpired"), 400, locale);
  }
  if (authRequest.csrfTokenHash === null || authRequest.csrfTokenHash === "") {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.csrfFailed"), 403, locale);
  }
  const csrfHash = await sha256Hex(csrf);
  if (!timingSafeEqual(enc.encode(csrfHash), enc.encode(authRequest.csrfTokenHash))) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.csrfFailed"), 403, locale);
  }

  const decision = fieldValue("decision");
  if (decision !== "approve" && decision !== "deny") {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.invalidDecision"), 400, locale);
  }

  if (decision === "deny") {
    const consumed = await consumeMcpOAuthAuthRequest(db, { id: authRequest.id, now });
    if (consumed === null) {
      return errorHtmlResponse(t(locale, "mcpOAuth.error.requestInvalidOrExpired"), 400, locale);
    }
    const location = redirectWithParams(consumed.redirectUri, {
      error: "access_denied",
      state: consumed.state,
    });
    return redirectResponse(location, expireCookie(csrfCookieName(authRequest.id)));
  }

  const workspaceId = fieldValue("workspace_id");
  if (workspaceId === null || workspaceId === "") {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.chooseWorkspace"), 403, locale);
  }
  const options = await listWorkspaceMembershipOptions(db, session.login);
  const manageable = options.filter((row) => canManageRole(row.role));
  if (!manageable.some((row) => row.id === workspaceId)) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.workspacePermission"), 403, locale);
  }
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  const plan = await resolveWorkspacePlan(db, workspaceId, mode, { includeAppCaps: false });
  if (!isMcpAllowedForPlan(plan.id, mode)) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.proRequired"), 403, locale);
  }
  const consumed = await consumeMcpOAuthAuthRequest(db, { id: authRequest.id, now });
  if (consumed === null) {
    return errorHtmlResponse(t(locale, "mcpOAuth.error.requestInvalidOrExpired"), 400, locale);
  }
  const issued = await issueMcpOAuthCode(db, {
    clientId: consumed.clientId,
    workspaceId,
    actor: session.login,
    redirectUri: consumed.redirectUri,
    codeChallenge: consumed.codeChallenge,
    scope: consumed.scope,
    now,
  });
  await touchMcpOAuthClient(db, { clientId: consumed.clientId, now });
  const location = redirectWithParams(consumed.redirectUri, {
    code: issued.code,
    state: consumed.state,
  });
  return redirectResponse(location, expireCookie(csrfCookieName(authRequest.id)));
}

async function readTokenRequest(c: McpOAuthContext): Promise<Record<string, string> | null> {
  const contentType = (c.req.header("content-type") ?? "").toLowerCase();
  let raw: string;
  try {
    raw = await c.req.text();
  } catch {
    return null;
  }
  if (contentType.includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const out: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(raw)) out[key] = value;
    return out;
  }
  return null;
}

function oauthTokenLabel(clientName: string, clientId: string): string {
  const full = `${OAUTH_LABEL_PREFIX}${clientName}`;
  if (full.length <= MAX_TOKEN_LABEL_LENGTH) return full.trim();
  const suffix = `#${clientId.slice(-4)}`;
  const maxNameLength = MAX_TOKEN_LABEL_LENGTH - OAUTH_LABEL_PREFIX.length - suffix.length;
  return `${OAUTH_LABEL_PREFIX}${clientName.slice(0, maxNameLength).trim()}${suffix}`;
}

export async function handleOAuthToken(c: McpOAuthContext): Promise<Response> {
  const db = oauthDbOf(c);
  if (db === null) {
    return tokenJsonResponse(
      { error: "server_error", error_description: "Dashboard storage is not configured." },
      503,
    );
  }
  const params = await readTokenRequest(c);
  if (params === null) return tokenJsonResponse({ error: "invalid_request" }, 400);
  const grantType = params.grant_type;
  if (grantType === undefined || grantType === "") {
    return tokenJsonResponse({ error: "invalid_request" }, 400);
  }
  if (grantType !== "authorization_code") {
    return tokenJsonResponse({ error: "unsupported_grant_type" }, 400);
  }
  const code = params.code;
  const clientId = params.client_id;
  const redirectUri = params.redirect_uri;
  const codeVerifier = params.code_verifier;
  if (
    code === undefined ||
    code === "" ||
    clientId === undefined ||
    clientId === "" ||
    redirectUri === undefined ||
    redirectUri === "" ||
    codeVerifier === undefined ||
    codeVerifier === ""
  ) {
    return tokenJsonResponse({ error: "invalid_request" }, 400);
  }
  const now = new Date().toISOString();
  const consumed = await consumeMcpOAuthCode(db, { code, clientId, redirectUri, codeVerifier, now });
  if (consumed.kind !== "ok") return tokenJsonResponse({ error: "invalid_grant" }, 400);
  const issued = consumed.code;

  const workspace = await db
    .prepare("SELECT id FROM workspaces WHERE id = ? AND deleted_at IS NULL")
    .bind(issued.workspaceId)
    .first<{ id: string }>();
  const mode = deploymentModeOf(c.env.DEPLOYMENT_MODE);
  if (workspace === null) {
    return tokenJsonResponse(
      { error: "access_denied", error_description: "Remote MCP requires a Pro workspace plan." },
      403,
    );
  }
  const plan = await resolveWorkspacePlan(db, issued.workspaceId, mode, { includeAppCaps: false });
  if (!isMcpAllowedForPlan(plan.id, mode)) {
    return tokenJsonResponse(
      { error: "access_denied", error_description: "Remote MCP requires a Pro workspace plan." },
      403,
    );
  }

  const client = await getMcpOAuthClient(db, issued.clientId);
  const clientName = client?.clientName ?? "MCP Client";
  const label = oauthTokenLabel(clientName, issued.clientId);
  const minted = await mintWorkspaceMcpToken(db, {
    workspaceId: issued.workspaceId,
    label,
    createdBy: issued.actor,
    now,
    masterKey: c.env.DASHBOARD_ENCRYPTION_KEY,
    scopes: issued.scope.split(/\s+/).filter((scope) => scope.length > 0),
  });
  if (minted.kind === "limit_reached") {
    return tokenJsonResponse(
      { error: "invalid_request", error_description: "Workspace MCP token limit reached." },
      400,
    );
  }
  if (minted.kind === "unconfigured") {
    return tokenJsonResponse(
      { error: "server_error", error_description: "MCP token signing is not configured." },
      503,
    );
  }
  return tokenJsonResponse({
    access_token: minted.secret,
    token_type: "Bearer",
    scope: issued.scope,
    workspace_id: issued.workspaceId,
  });
}
