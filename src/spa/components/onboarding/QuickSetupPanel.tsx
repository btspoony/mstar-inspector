import { Button, Input } from "@design-system";
import { useEffect, useId, useRef, useState } from "react";
import { t, type Locale } from "../../../i18n";
import { postJson } from "../../api";
import {
  parseQuickSetupCreate,
  parseQuickSetupVerify,
  type QuickSetupCreateResult,
} from "../../pages/data";
import { QUICK_SETUP_PROVIDERS, quickSetupFailureClass } from "../../pages/onboarding-model";

type ProviderId = (typeof QUICK_SETUP_PROVIDERS)[number]["id"];
type CustomProtocol = "openai-completions" | "anthropic-messages";
type FailureClass = "invalid_key" | "quota_exhausted" | "unreachable" | "other";

type PanelError = { source: "verify"; kind: FailureClass } | { source: "create" } | { source: "baseUrl" };

export type QuickSetupPanelProps = {
  locale: Locale;
  base: string;
  readOnly: boolean;
  onReady: (result: QuickSetupCreateResult) => void;
  onAdvanced?: () => void;
  hidden?: boolean;
};

function providerLabel(locale: Locale, id: ProviderId): string {
  if (id === "custom") return t(locale, "onboarding.providerCustom");
  if (id === "openai") return "OpenAI";
  if (id === "anthropic") return "Anthropic";
  if (id === "deepseek") return "DeepSeek";
  return "OpenCode";
}


const FAILURE_COPY = {
  invalid_key: { title: "onboarding.failureInvalidKeyTitle", desc: "onboarding.failureInvalidKeyDesc" },
  quota_exhausted: { title: "onboarding.failureQuotaTitle", desc: "onboarding.failureQuotaDesc" },
  unreachable: { title: "onboarding.failureUnreachableTitle", desc: "onboarding.failureUnreachableDesc" },
  other: { title: "onboarding.failureOtherTitle", desc: "onboarding.failureOtherDesc" },
} as const;

export function QuickSetupPanel({ locale, base, readOnly, onReady, onAdvanced, hidden = false }: QuickSetupPanelProps) {
  const idPrefix = useId();
  const [providerId, setProviderId] = useState<ProviderId>("openai");
  const [customApi, setCustomApi] = useState<CustomProtocol>("openai-completions");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [models, setModels] = useState<string[] | null>(null);
  const [modelId, setModelId] = useState("");
  const [error, setError] = useState<PanelError | null>(null);
  const [busy, setBusy] = useState<"verify" | "create" | null>(null);
  const [created, setCreated] = useState(false);
  const verifySeqRef = useRef(0);

  useEffect(() => {
    return () => {
      verifySeqRef.current += 1;
    };
  }, []);

  const isCustom = providerId === "custom";
  const customBody = isCustom ? { custom: { api: customApi, baseUrl } } : {};

  function resetVerified(): void {
    verifySeqRef.current += 1;
    setModels(null);
    setModelId("");
    setError(null);
    setCreated(false);
    setBusy((prev) => (prev === "verify" ? null : prev));
  }

  async function runVerify() {
    if (readOnly || busy !== null) return;
    if (isCustom && !baseUrl.trim().startsWith("https://")) {
      setError({ source: "baseUrl" });
      return;
    }
    const seq = ++verifySeqRef.current;
    setBusy("verify");
    try {
      const { status, body } = await postJson(`${base}/api/review-bots/quick-setup/verify`, {
        providerId,
        apiKey,
        ...customBody,
      });
      if (seq !== verifySeqRef.current) return;
      let raw: unknown = null;
      try {
        raw = JSON.parse(body);
      } catch {
        raw = null;
      }
      const parsed = parseQuickSetupVerify(raw);
      if (status >= 200 && status < 300 && parsed?.ok === true) {
        setModels(parsed.models);
        setModelId((prev) => (prev !== "" && parsed.models.includes(prev) ? prev : parsed.defaultModel));
        setError(null);
      } else {
        const reason = parsed && !parsed.ok ? parsed.reason : "other";
        setError({ source: "verify", kind: quickSetupFailureClass(reason) });
      }
    } catch {
      if (seq !== verifySeqRef.current) return;
      setError({ source: "verify", kind: "unreachable" });
    } finally {
      if (seq === verifySeqRef.current) {
        setBusy(null);
      }
    }
  }

  async function runCreate() {
    if (readOnly || busy !== null || created) return;
    setBusy("create");
    try {
      const { status, body } = await postJson(`${base}/api/review-bots/quick-setup`, {
        providerId,
        apiKey,
        modelId,
        ...customBody,
      });
      let raw: unknown = null;
      try {
        raw = JSON.parse(body);
      } catch {
        raw = null;
      }
      const parsed = parseQuickSetupCreate(raw);
      if (status >= 200 && status < 300 && parsed !== null) {
        setError(null);
        setCreated(true);
        onReady(parsed);
      } else {
        setError({ source: "create" });
      }
    } catch {
      setError({ source: "create" });
    } finally {
      setBusy(null);
    }
  }

  const failureKeys = error?.source === "verify" ? FAILURE_COPY[error.kind] : null;
  // Stay mounted while hidden so toggles retain local form state without rendering hidden inputs.
  if (hidden) return null;

  return (
    <section
      aria-label={t(locale, "onboarding.quickSetupTitle")}
      className="flex flex-col gap-4 rounded-xl border border-(--border-subtle) bg-card p-4 text-card-foreground"
    >
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold">{t(locale, "onboarding.quickSetupTitle")}</h3>
        <p className="text-xs text-muted-foreground">{t(locale, "onboarding.quickSetupSubtitle")}</p>
      </div>

      <div role="group" aria-label={t(locale, "onboarding.providerGroupLabel")} className="flex flex-wrap gap-2">
        {QUICK_SETUP_PROVIDERS.map((provider) => (
          <Button
            key={provider.id}
            type="button"
            size="sm"
            variant={providerId === provider.id ? "default" : "outline"}
            data-slot="quick-setup-provider"
            data-provider={provider.id}
            aria-pressed={providerId === provider.id}
            disabled={readOnly}
            onClick={() => {
              setProviderId(provider.id);
              resetVerified();
            }}
          >
            {providerLabel(locale, provider.id)}
          </Button>
        ))}
      </div>

      {isCustom ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1 text-xs font-medium">
            <label htmlFor={`${idPrefix}-protocol`}>{t(locale, "onboarding.protocolLabel")}</label>
            <select
              id={`${idPrefix}-protocol`}
              data-slot="quick-setup-protocol"
              value={customApi}
              disabled={readOnly}
              onChange={(event) => {
                setCustomApi(event.target.value as CustomProtocol);
                resetVerified();
              }}
              className="h-(--control-h-md) w-full rounded-sm border border-input bg-background px-3 py-1 text-sm text-foreground outline-none focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="openai-completions">OpenAI-compatible</option>
              <option value="anthropic-messages">Anthropic-compatible</option>
            </select>
          </div>
          <div className="flex flex-col gap-1 text-xs font-medium">
            <label htmlFor={`${idPrefix}-baseurl`}>{t(locale, "onboarding.baseUrlLabel")}</label>
            <Input
              id={`${idPrefix}-baseurl`}
              type="url"
              data-slot="quick-setup-base-url"
              value={baseUrl}
              placeholder={t(locale, "onboarding.baseUrlPlaceholder")}
              autoComplete="off"
              disabled={readOnly}
              onChange={(event) => {
                setBaseUrl(event.target.value);
                resetVerified();
              }}
            />
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-1 text-xs font-medium">
        <label htmlFor={`${idPrefix}-key`}>
          {t(locale, "onboarding.apiKeyLabel", { provider: providerLabel(locale, providerId) })}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1">
            <Input
              id={`${idPrefix}-key`}
              type={showKey ? "text" : "password"}
              data-slot="quick-setup-api-key"
              value={apiKey}
              autoComplete="off"
              disabled={readOnly}
              onChange={(event) => {
                setApiKey(event.target.value);
                resetVerified();
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-slot="quick-setup-toggle-key"
              aria-label={t(locale, "onboarding.toggleKeyVisibility")}
              disabled={readOnly}
              onClick={() => setShowKey((prev) => !prev)}
            >
              {t(locale, showKey ? "onboarding.hideKey" : "onboarding.showKey")}
            </Button>
          </div>
          <Button
            type="button"
            data-slot="quick-setup-verify"
            disabled={readOnly || busy !== null}
            onClick={runVerify}
          >
            {t(locale, busy === "verify" ? "onboarding.verifying" : "onboarding.verifyKey")}
          </Button>
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="flex flex-col items-start gap-2 rounded-sm border border-(--tone-danger-border) bg-(--tone-danger-bg) p-3 text-xs text-(--tone-danger-fg)"
        >
          {failureKeys ? (
            <>
              <strong className="font-semibold">{t(locale, failureKeys.title)}</strong>
              <p>{t(locale, failureKeys.desc)}</p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-slot="quick-setup-retry-verify"
                disabled={readOnly || busy !== null}
                onClick={runVerify}
              >
                {t(locale, "onboarding.retryVerify")}
              </Button>
            </>
          ) : error.source === "baseUrl" ? (
            <p>{t(locale, "onboarding.baseUrlInvalid")}</p>
          ) : (
            <p>{t(locale, "onboarding.createFailed")}</p>
          )}
        </div>
      ) : null}

      {models !== null ? (
        <div className="flex flex-col gap-3 rounded-sm border border-(--border-subtle) bg-(--surface-inset) p-3">
          <div className="flex flex-col gap-1 text-xs font-medium">
            <label htmlFor={`${idPrefix}-models`}>{t(locale, "onboarding.modelsLabel")}</label>
            <select
              id={`${idPrefix}-models`}
              data-slot="quick-setup-models"
              value={modelId}
              disabled={readOnly}
              onChange={(event) => {
                setModelId(event.target.value);
                setCreated(false);
              }}
              className="h-(--control-h-md) w-full rounded-sm border border-input bg-background px-3 py-1 text-sm text-foreground outline-none focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              {models.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </div>
          <div>
            <Button
              type="button"
              size="sm"
              data-slot="quick-setup-create"
              disabled={readOnly || busy !== null || created}
              onClick={runCreate}
            >
              {t(locale, busy === "create" ? "onboarding.creating" : "onboarding.createAndUse")}
            </Button>
          </div>
        </div>
      ) : null}

      <div className="flex justify-end">
        <a
          href={`${base}/bots`}
          data-slot="quick-setup-advanced"
          aria-disabled={readOnly || undefined}
          onClick={(event) => {
            if (readOnly) {
              event.preventDefault();
              return;
            }
            if (onAdvanced) {
              event.preventDefault();
              onAdvanced();
            }
          }}
          className="text-xs font-medium text-(--focus-ring) underline-offset-4 hover:underline"
        >
          {t(locale, "onboarding.advancedSetup")} →
        </a>
      </div>
    </section>
  );
}
