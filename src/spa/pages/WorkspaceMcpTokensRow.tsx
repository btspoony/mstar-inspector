import { useCallback, useEffect, useRef, useState, type SubmitEvent } from "react";
import { t, type Locale } from "../../i18n";
import { Button, Input, SettingsCard, StatusBadge } from "@design-system";
import { ApiError, fetchJson, postJson } from "../api";
import { readBoot } from "../boot";
import { spaClick } from "../spa-click";
import { apiBase, currentOrigin } from "../workspace-base";

const MAX_LABEL_LENGTH = 64;
const WRITE_SCOPE = "mcp:write";
const READ_SCOPE = "mcp:read";

type McpToken = {
  id: string;
  label: string;
  fingerprint: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

type CopyOutcome = { target: string; ok: boolean } | null;

function parseJsonText(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function readServerError(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = (raw as Record<string, unknown>).error;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function isRedirectApiError(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    ((err.status >= 300 && err.status < 400) || (err.cause === "unauthorized" && err.status === 0))
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseScopes(record: Record<string, unknown>): string[] | null {
  let scopes: unknown = record.scopes;
  if (!isStringArray(scopes)) {
    if (typeof record.scopesJson !== "string") return null;
    scopes = parseJsonText(record.scopesJson);
  }
  return isStringArray(scopes)
    ? scopes.map((scope) => (scope === "read" ? READ_SCOPE : scope))
    : null;
}

function parseToken(raw: unknown): McpToken | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const scopes = parseScopes(record);
  if (
    typeof record.id !== "string" ||
    typeof record.label !== "string" ||
    typeof record.fingerprint !== "string" ||
    typeof record.createdAt !== "string" ||
    scopes === null
  ) {
    return null;
  }
  return {
    id: record.id,
    label: record.label,
    fingerprint: record.fingerprint,
    scopes,
    createdAt: record.createdAt,
    lastUsedAt: typeof record.lastUsedAt === "string" ? record.lastUsedAt : null,
    revokedAt: typeof record.revokedAt === "string" ? record.revokedAt : null,
  };
}

type TokenList = {
  tokens: McpToken[];
  mcpAllowed: boolean;
  planId: string | null;
};

function parseTokenList(raw: unknown): TokenList | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.tokens)) return null;
  const parsed: McpToken[] = [];
  for (const item of record.tokens) {
    const token = parseToken(item);
    if (token === null) return null;
    parsed.push(token);
  }
  return {
    tokens: parsed,
    mcpAllowed: typeof record.mcp_allowed === "boolean" ? record.mcp_allowed : true,
    planId: typeof record.plan_id === "string" ? record.plan_id : null,
  };
}

function bootMcpEntitlement(workspaceRef: string | null): boolean | null {
  const boot = readBoot();
  if (boot.deploymentMode === "self-hosted") return true;
  if (boot.deploymentMode !== "saas") return null;
  const membership = boot.memberships?.find(
    (item) => item.slug === workspaceRef || item.id === workspaceRef,
  );
  return membership ? membership.planId !== "free" : null;
}

function formatTimestamp(value: string): string {
  return value.length >= 16 ? `${value.slice(0, 10)} ${value.slice(11, 16)} UTC` : value;
}

async function deleteTokenRequest(url: string): Promise<{ status: number; body: string }> {
  const res = await fetch(url, {
    method: "DELETE",
    credentials: "same-origin",
    redirect: "manual",
    headers: { Accept: "application/json" },
  });
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    window.location.replace(res.headers.get("Location") ?? "/dashboard/login");
    throw new ApiError(res.status, "", "unauthorized");
  }
  return { status: res.status, body: await res.text() };
}

export function WorkspaceMcpTokensRow({
  locale,
  workspaceRef,
}: {
  locale: Locale;
  workspaceRef: string | null;
}) {
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<"read" | "write">("read");
  const [activeClient, setActiveClient] = useState<"claude-code" | "cursor" | "codex">("claude-code");
  const [minting, setMinting] = useState(false);
  const [mintError, setMintError] = useState<string | null>(null);
  const [mintedSecret, setMintedSecret] = useState<string | null>(null);
  const [list, setList] = useState<TokenList | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [copyOutcome, setCopyOutcome] = useState<CopyOutcome>(null);
  const aliveRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const tokens = list?.tokens ?? null;
  const bootAllowed = bootMcpEntitlement(workspaceRef);
  const entitlementKnown = list !== null || bootAllowed !== null;
  const mcpAllowed = list !== null ? list.mcpAllowed : bootAllowed === true;
  const endpointUrl = `${currentOrigin()}/mcp`;
  const upgradeHref = `${apiBase()}/settings?tab=plan-usage`;
  const trimmedLabel = label.trim();
  const labelInvalid = trimmedLabel.length === 0 || trimmedLabel.length > MAX_LABEL_LENGTH;
  const mintDisabled = minting || labelInvalid;
  const endpointId = "workspace-mcp-tokens-endpoint";
  const labelId = "workspace-mcp-token-label";
  const scopeId = "workspace-mcp-token-scope";
  const connectSnippets: Array<{
    id: "claude-code" | "cursor" | "codex";
    label: string;
    text: string;
  }> = [
    {
      id: "claude-code",
      label: t(locale, "workspace.mcpTokensConnectClaudeLabel"),
      text: `claude mcp add --transport http mstar-inspector ${endpointUrl}`,
    },
    {
      id: "cursor",
      label: t(locale, "workspace.mcpTokensConnectCursorLabel"),
      text: JSON.stringify({ mcpServers: { "mstar-inspector": { url: endpointUrl } } }, null, 2),
    },
    {
      id: "codex",
      label: t(locale, "workspace.mcpTokensConnectCodexLabel"),
      text: `[mcp_servers.mstar_inspector]\nurl = "${endpointUrl}"\nbearer_token_env_var = "MSI_MCP_TOKEN"`,
    },
  ];
  const activeSnippet =
    connectSnippets.find((snippet) => snippet.id === activeClient) ?? connectSnippets[0]!;

  const loadTokens = useCallback(async (): Promise<void> => {
    const seq = ++loadSeqRef.current;
    setListLoading(true);
    setLoadFailed(false);
    try {
      const raw = await fetchJson(`${apiBase()}/api/settings/mcp-tokens`);
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      const parsed = parseTokenList(raw);
      if (parsed === null) {
        setLoadFailed(true);
        return;
      }
      setList(parsed);
    } catch (err) {
      if (!aliveRef.current || seq !== loadSeqRef.current || isRedirectApiError(err)) return;
      setLoadFailed(true);
    } finally {
      if (aliveRef.current && seq === loadSeqRef.current) setListLoading(false);
    }
  }, []);

  useEffect(() => {
    if (bootAllowed === false) return;
    void loadTokens();
  }, [bootAllowed, loadTokens, workspaceRef]);

  async function copyText(target: string, value: string): Promise<void> {
    const clipboard: Clipboard | undefined =
      typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (clipboard === undefined || typeof clipboard.writeText !== "function") {
      if (aliveRef.current) setCopyOutcome({ target, ok: false });
      return;
    }
    try {
      await clipboard.writeText(value);
      if (aliveRef.current) setCopyOutcome({ target, ok: true });
    } catch {
      if (aliveRef.current) setCopyOutcome({ target, ok: false });
    }
  }

  async function mint(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (mintDisabled) return;
    setMinting(true);
    setMintError(null);
    try {
      const scopes = scope === "write" ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
      const { status, body: rawText } = await postJson(`${apiBase()}/api/settings/mcp-tokens`, {
        label: trimmedLabel,
        scopes,
      });
      if (!aliveRef.current) return;
      const body = parseJsonText(rawText);
      const errorCode = readServerError(body);
      const secret =
        typeof body === "object" && body !== null && "secret" in body && typeof body.secret === "string"
          ? body.secret
          : null;
      if (status < 200 || status >= 300 || secret === null) {
        setMintError(
          errorCode === "mcp_requires_pro"
            ? t(locale, "workspace.mcpTokensRequiresPro")
            : errorCode === "mcp_token_limit_reached"
              ? t(locale, "workspace.mcpTokensLimitReached")
              : t(locale, "workspace.mcpTokensMintFailed"),
        );
        return;
      }
      setMintedSecret(secret);
      setLabel("");
      setScope("read");
      setCopyOutcome(null);
      void loadTokens();
    } catch (err) {
      if (!aliveRef.current || isRedirectApiError(err)) return;
      setMintError(t(locale, "workspace.mcpTokensMintFailed"));
    } finally {
      if (aliveRef.current) setMinting(false);
    }
  }

  async function revoke(token: McpToken): Promise<void> {
    setRevokingId(token.id);
    setRevokeError(null);
    try {
      const { status, body: rawText } = await deleteTokenRequest(
        `${apiBase()}/api/settings/mcp-tokens/${encodeURIComponent(token.id)}`,
      );
      if (!aliveRef.current) return;
      if (status < 200 || status >= 300) {
        setConfirmingId(null);
        setRevokeError(t(locale, "workspace.mcpTokensRevokeFailed"));
        return;
      }
      const body = parseJsonText(rawText);
      const updated =
        typeof body === "object" && body !== null && "token" in body ? parseToken(body.token) : null;
      const revokedToken =
        updated ?? { ...token, revokedAt: token.revokedAt ?? new Date().toISOString() };
      setList((previous) =>
        previous === null
          ? previous
          : {
              ...previous,
              tokens: previous.tokens.map((item) => (item.id === token.id ? revokedToken : item)),
            },
      );
      setConfirmingId(null);
    } catch (err) {
      if (!aliveRef.current || isRedirectApiError(err)) return;
      setRevokeError(t(locale, "workspace.mcpTokensRevokeFailed"));
    } finally {
      if (aliveRef.current) setRevokingId(null);
    }
  }

  const copyFailed =
    copyOutcome !== null && !copyOutcome.ok ? t(locale, "workspace.mcpTokensCopyFailed") : null;

  return (
    <div
      data-slot="workspace-mcp-panel"
      data-setting="workspace-mcp-tokens"
      className="flex flex-col gap-(--spacing-4)"
    >
      <SettingsCard
        title={t(locale, "workspace.mcpTokensEndpointHeading")}
        subtitle={t(locale, "workspace.mcpTokensEndpointSubtitle")}
        badge={
          <StatusBadge tone="success" strength="soft">
            Streamable HTTP
          </StatusBadge>
        }
      >
        <div data-slot="mcp-endpoint-section">
          <div className="grid grid-cols-1 gap-3 py-3 md:grid-cols-[minmax(165px,230px)_minmax(0,1fr)_auto] md:items-start md:gap-4">
            <div className="flex min-w-0 flex-col gap-1">
              <h3 className="text-sm font-medium text-(--text-primary)">Streamable HTTP</h3>
              <p className="text-xs leading-relaxed text-(--text-muted)">
                {t(locale, "workspace.mcpTokensEndpointHint")}
              </p>
            </div>
            <div className="flex min-w-0 items-center">
              <code
                id={endpointId}
                className="min-w-0 font-mono text-xs break-all text-(--text-primary)"
              >
                {endpointUrl}
              </code>
            </div>
            <div className="flex items-center md:justify-end">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void copyText("endpoint", endpointUrl)}
              >
                {copyOutcome?.target === "endpoint" && copyOutcome.ok
                  ? t(locale, "workspace.mcpTokensCopied")
                  : t(locale, "workspace.mcpTokensCopy")}
              </Button>
            </div>
          </div>
        </div>
      </SettingsCard>

      {entitlementKnown && mcpAllowed ? (
        <SettingsCard
          title={t(locale, "workspace.mcpTokensConnectHeading")}
          subtitle={t(locale, "workspace.mcpTokensConnectOauthDescription", { endpoint: endpointUrl })}
        >
          <div data-slot="mcp-token-connect-guide" className="flex flex-col gap-3">
            <div
              role="tablist"
              aria-label={t(locale, "workspace.mcpTokensConnectHeading")}
              className="flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto border-b border-(--border-subtle)"
            >
              {connectSnippets.map((snippet, index) => {
                const selected = snippet.id === activeSnippet.id;
                return (
                  <button
                    key={snippet.id}
                    id={`mcp-client-tab-${snippet.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls="mcp-client-tabpanel"
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setActiveClient(snippet.id)}
                    onKeyDown={(event) => {
                      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
                      event.preventDefault();
                      const delta = event.key === "ArrowRight" ? 1 : -1;
                      const next =
                        connectSnippets[
                          (index + delta + connectSnippets.length) % connectSnippets.length
                        ]!;
                      setActiveClient(next.id);
                      event.currentTarget.ownerDocument
                        .getElementById(`mcp-client-tab-${next.id}`)
                        ?.focus();
                    }}
                    className={
                      selected
                        ? "-mb-px shrink-0 whitespace-nowrap border-b-2 border-(--tone-accent-fg) px-3 py-2 text-xs font-semibold text-(--text-primary) mobile:inline-flex mobile:items-center mobile:min-h-11 mobile:min-w-11"
                        : "-mb-px shrink-0 whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-xs font-medium text-(--text-muted) hover:text-(--text-primary) mobile:inline-flex mobile:items-center mobile:min-h-11 mobile:min-w-11"
                    }
                  >
                    {snippet.label}
                  </button>
                );
              })}
            </div>
            <div
              role="tabpanel"
              id="mcp-client-tabpanel"
              aria-labelledby={`mcp-client-tab-${activeSnippet.id}`}
            >
              <div data-snippet={activeSnippet.id} className="flex flex-col gap-3">
                <div className="flex flex-wrap items-start justify-between gap-3 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-3 py-2.5">
                  <pre className="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap text-(--text-primary)">
                    {activeSnippet.text}
                  </pre>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t(locale, "workspace.mcpTokensConnectCopyAria", { client: activeSnippet.label })}
                    onClick={() => void copyText(`connect-${activeSnippet.id}`, activeSnippet.text)}
                  >
                    {copyOutcome?.target === `connect-${activeSnippet.id}` && copyOutcome.ok
                      ? t(locale, "workspace.mcpTokensCopied")
                      : t(locale, "workspace.mcpTokensCopy")}
                  </Button>
                </div>
                {activeSnippet.id === "codex" ? (
                  <p className="text-xs text-(--text-muted)">{t(locale, "workspace.mcpTokensConnectHttpHint")}</p>
                ) : null}
                <div className="flex flex-col gap-1 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-3 py-2">
                  <span className="text-xs font-medium text-(--text-secondary)">
                    {t(locale, "workspace.mcpTokensConnectSamplePromptLabel")}
                  </span>
                  <p data-slot="mcp-token-connect-sample-prompt" className="text-xs leading-relaxed text-(--text-primary)">
                    {t(locale, "workspace.mcpTokensConnectSamplePrompt")}
                  </p>
                </div>
              </div>
            </div>
          </div>
        </SettingsCard>
      ) : null}

      <SettingsCard
        title={t(locale, "workspace.mcpTokensApiKeyHeading")}
        subtitle={t(locale, "workspace.mcpTokensApiKeyDescription")}
        action={
          tokens !== null ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={listLoading}
              onClick={() => void loadTokens()}
            >
              {t(locale, "workspace.mcpTokensRefreshAction")}
            </Button>
          ) : undefined
        }
      >
        <div data-slot="mcp-api-key-section" className="flex flex-col gap-4">
          {entitlementKnown && mcpAllowed ? (
            <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => void mint(event)}>
              <div className="flex w-full flex-col gap-1.5 sm:max-w-xs">
                <label htmlFor={labelId} className="text-xs font-medium text-(--text-secondary)">
                  {t(locale, "workspace.mcpTokensLabelField")}
                </label>
                <Input
                  id={labelId}
                  type="text"
                  maxLength={MAX_LABEL_LENGTH}
                  value={label}
                  disabled={minting}
                  placeholder={t(locale, "workspace.mcpTokensLabelPlaceholder")}
                  onChange={(event) => {
                    setLabel(event.target.value);
                    setMintError(null);
                  }}
                  className="bg-(--surface-recessed) font-mono text-xs"
                />
              </div>
              <div className="flex w-full flex-col gap-1.5 sm:max-w-40">
                <label htmlFor={scopeId} className="text-xs font-medium text-(--text-secondary)">
                  {t(locale, "workspace.mcpTokensScopesLabel")}
                </label>
                <select
                  id={scopeId}
                  value={scope === "write" ? WRITE_SCOPE : READ_SCOPE}
                  disabled={minting}
                  onChange={(event) => {
                    setScope(event.target.value === WRITE_SCOPE ? "write" : "read");
                    setMintError(null);
                  }}
                  className="orbit-picker h-(--control-h-md) rounded-(--radius-control) border border-(--border-default) bg-(--surface-recessed) px-2 font-mono text-xs text-(--text-primary) mobile:min-h-11"
                >
                  <option value={READ_SCOPE}>{READ_SCOPE}</option>
                  <option value={WRITE_SCOPE}>{WRITE_SCOPE}</option>
                </select>
              </div>
              <Button
                type="submit"
                size="sm"
                disabled={mintDisabled}
                status={minting ? "loading" : undefined}
              >
                {minting ? t(locale, "workspace.mcpTokensMinting") : t(locale, "workspace.mcpTokensMintAction")}
              </Button>
              {mintError !== null ? (
                <p data-slot="mcp-token-mint-error" role="alert" className="w-full text-xs text-(--tone-danger-fg)">
                  {mintError}
                </p>
              ) : null}
            </form>
          ) : entitlementKnown ? (
            <div
              data-slot="mcp-token-pro-lock"
              className="flex flex-wrap items-center justify-between gap-3 border-y border-(--border-subtle) py-3 text-xs text-(--text-secondary)"
            >
              <p>{t(locale, "workspace.mcpTokensProLockNotice")}</p>
              <a
                href={upgradeHref}
                onClick={(event) => spaClick(upgradeHref, event)}
                className="text-sm font-medium text-(--focus-ring) hover:underline mobile:inline-flex mobile:items-center mobile:min-h-11"
              >
                {t(locale, "workspace.mcpTokensUpgradeAction")}
              </a>
            </div>
          ) : null}

          {mintedSecret !== null ? (
            <div
              data-slot="mcp-token-secret"
              className="flex flex-wrap items-center justify-between gap-3 rounded-sm bg-(--surface-inset) p-3"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-xs font-medium text-(--text-primary)">
                  {t(locale, "workspace.mcpTokensSecretLabel")}
                </p>
                <p className="text-xs leading-relaxed text-(--text-secondary)">
                  {t(locale, "workspace.mcpTokensSecretOnce")}
                </p>
                <code className="font-mono text-xs break-all text-(--text-primary)">{mintedSecret}</code>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void copyText("secret", mintedSecret)}
                >
                  {copyOutcome?.target === "secret" && copyOutcome.ok
                    ? t(locale, "workspace.mcpTokensCopied")
                    : t(locale, "workspace.mcpTokensCopy")}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setMintedSecret(null)}>
                  {t(locale, "workspace.mcpTokensDismissSecret")}
                </Button>
              </div>
            </div>
          ) : null}

          {copyFailed !== null ? (
            <p data-slot="mcp-token-copy-error" role="alert" className="text-xs text-(--tone-danger-fg)">
              {copyFailed}
            </p>
          ) : null}

          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-medium text-(--text-secondary)">
                {t(locale, "workspace.mcpTokensListHeading")}
              </h4>
            </div>
            {listLoading ? (
              <p role="status" className="text-xs text-(--text-muted)">
                {t(locale, "workspace.mcpTokensLoading")}
              </p>
            ) : null}
            {loadFailed ? (
              <div className="flex flex-wrap items-center gap-3">
                <p data-slot="mcp-token-load-error" role="alert" className="text-xs text-(--tone-danger-fg)">
                  {t(locale, "workspace.mcpTokensLoadFailed")}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={listLoading}
                  onClick={() => void loadTokens()}
                >
                  {t(locale, "workspace.mcpTokensRetry")}
                </Button>
              </div>
            ) : null}
            {revokeError !== null ? (
              <p data-slot="mcp-token-revoke-error" role="alert" className="text-xs text-(--tone-danger-fg)">
                {revokeError}
              </p>
            ) : null}
            {!loadFailed && tokens !== null ? (
              tokens.length === 0 ? (
                <p className="text-xs text-(--text-muted)">{t(locale, "workspace.mcpTokensEmpty")}</p>
              ) : (
                <ul className="flex flex-col gap-1.5 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-card) p-2">
                  {tokens.map((token) => {
                    const active = token.revokedAt === null;
                    const confirming = confirmingId === token.id;
                    return (
                      <li
                        key={token.id}
                        data-token-id={token.id}
                        className="flex flex-col gap-2 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) px-3 py-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-medium text-(--text-primary)">{token.label}</span>
                          <StatusBadge tone={active ? "success" : "neutral"}>
                            {t(
                              locale,
                              active ? "workspace.mcpTokensStatusActive" : "workspace.mcpTokensStatusRevoked",
                            )}
                          </StatusBadge>
                        </div>
                        <dl className="grid gap-1 text-xs text-(--text-muted) sm:grid-cols-2">
                          <div className="flex gap-1.5">
                            <dt>{t(locale, "workspace.mcpTokensFingerprintLabel")}:</dt>
                            <dd className="font-mono text-(--text-primary)">{token.fingerprint}</dd>
                          </div>
                          <div className="flex gap-1.5">
                            <dt>{t(locale, "workspace.mcpTokensScopesLabel")}:</dt>
                            <dd className="font-mono text-(--text-primary)">{token.scopes.join(", ")}</dd>
                          </div>
                          <div className="flex gap-1.5">
                            <dt>{t(locale, "workspace.mcpTokensCreatedLabel")}:</dt>
                            <dd className="text-(--text-primary)">{formatTimestamp(token.createdAt)}</dd>
                          </div>
                          <div className="flex gap-1.5">
                            <dt>{t(locale, "workspace.mcpTokensLastUsedLabel")}:</dt>
                            <dd className="text-(--text-primary)">
                              {token.lastUsedAt === null
                                ? t(locale, "workspace.mcpTokensNeverUsed")
                                : formatTimestamp(token.lastUsedAt)}
                            </dd>
                          </div>
                        </dl>
                        {active ? (
                          confirming ? (
                            <div className="flex flex-wrap items-center justify-end gap-2">
                              <p className="w-full text-xs text-(--text-muted)">
                                {t(locale, "workspace.mcpTokensRevokeConfirmHint", { label: token.label })}
                              </p>
                              <div className="flex flex-wrap items-center gap-2">
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={revokingId !== null}
                                  onClick={() => setConfirmingId(null)}
                                >
                                  {t(locale, "workspace.mcpTokensRevokeCancel")}
                                </Button>
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="sm"
                                  disabled={revokingId !== null}
                                  onClick={() => void revoke(token)}
                                >
                                  {t(locale, "workspace.mcpTokensRevokeConfirm")}
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex justify-end">
                              <Button
                                type="button"
                                variant="destructive"
                                size="sm"
                                onClick={() => {
                                  setConfirmingId(token.id);
                                  setRevokeError(null);
                                }}
                              >
                                {t(locale, "workspace.mcpTokensRevokeAction")}
                              </Button>
                            </div>
                          )
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )
            ) : null}
          </div>
        </div>
      </SettingsCard>
    </div>
  );
}
