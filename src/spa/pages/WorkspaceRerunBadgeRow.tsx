import { useEffect, useState } from "react";
import { t, type Locale } from "../../i18n";
import { Button } from "@design-system";
import { fetchJson, putJson } from "../api";
import { SettingsRow, type SettingsRowSaveResult } from "../components/SettingsRow";
import { apiBase } from "../workspace-base";

function parseSuppressFlag(raw: unknown): boolean | null {
  if (typeof raw !== "object" || raw === null || !("suppressPublicRepoBadge" in raw)) return null;
  const value = raw.suppressPublicRepoBadge;
  return typeof value === "boolean" ? value : null;
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function WorkspaceRerunBadgeRow({
  locale,
  workspaceRef,
}: {
  locale: Locale;
  workspaceRef: string | null;
}) {
  const [baseline, setBaseline] = useState<boolean | null>(null);
  const [suppress, setSuppress] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadFailed(false);
    void (async () => {
      try {
        const raw = await fetchJson(`${apiBase()}/api/settings/rerun-badge`);
        if (!alive) return;
        const parsed = parseSuppressFlag(raw);
        if (parsed === null) {
          setLoadFailed(true);
          return;
        }
        setBaseline(parsed);
        setSuppress(parsed);
      } catch {
        if (alive) setLoadFailed(true);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [workspaceRef, reloadTick]);

  const dirty = baseline !== null && suppress !== baseline;
  const saveDisabled = loading || saving || loadFailed || baseline === null || !dirty;

  async function saveRerunBadge(): Promise<SettingsRowSaveResult> {
    if (saveDisabled) return { ok: false, message: t(locale, "workspace.rerunBadgeSaveFailed") };
    setSaving(true);
    try {
      const { status, body } = await putJson(`${apiBase()}/api/settings/rerun-badge`, {
        suppressPublicRepoBadge: suppress,
      });
      const parsed = status >= 200 && status < 300 ? parseSuppressFlag(parseBody(body)) ?? suppress : null;
      if (parsed === null) {
        return { ok: false, message: t(locale, "workspace.rerunBadgeSaveFailed") };
      }
      setBaseline(parsed);
      setSuppress(parsed);
      return { ok: true, message: t(locale, "workspace.rerunBadgeSaved") };
    } catch {
      return { ok: false, message: t(locale, "workspace.rerunBadgeSaveFailed") };
    } finally {
      setSaving(false);
    }
  }

  const inputId = "workspace-rerun-badge-suppress";
  const title = t(locale, "workspace.rerunBadgeHeading");
  const description = t(locale, "workspace.rerunBadgeDescription");

  if (loadFailed) {
    return (
      <SettingsRow
        locale={locale}
        id="workspace-rerun-badge"
        title={title}
        description={description}
        value={
          <span role="alert" className="text-xs text-(--tone-danger-fg)">
            {t(locale, "workspace.rerunBadgeLoadFailed")}
          </span>
        }
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            {t(locale, "common.retry")}
          </Button>
        }
      />
    );
  }

  if (baseline === null) {
    return (
      <SettingsRow
        locale={locale}
        id="workspace-rerun-badge"
        title={title}
        description={description}
        value={t(locale, "settingsRow.loading")}
      />
    );
  }

  return (
    <SettingsRow
      locale={locale}
      id="workspace-rerun-badge"
      title={title}
      description={description}
      value={
        <div className="flex flex-col gap-0.5">
          <span>
            {t(locale, baseline ? "workspace.rerunBadgeStateDisabled" : "workspace.rerunBadgeStateEnabled")}
          </span>
          <span className="text-xs font-normal text-(--text-muted)">
            {t(locale, baseline ? "workspace.rerunBadgeHiddenHint" : "workspace.rerunBadgeVisibleHint")}
          </span>
        </div>
      }
      disabled={loading || saving}
      editor={({ busy }) => (
        <label htmlFor={inputId} className="flex w-fit items-center gap-2 text-sm font-medium text-(--text-primary)">
          <input
            id={inputId}
            type="checkbox"
            className="orbit-checkbox size-4 accent-(--tone-accent-fg) mobile:min-h-11 mobile:min-w-11"
            checked={suppress}
            disabled={loading || saving || busy}
            onChange={(event) => setSuppress(event.target.checked)}
          />
          {t(locale, "workspace.rerunBadgeSuppressLabel")}
        </label>
      )}
      onEditorSave={saveRerunBadge}
      saveDisabled={saveDisabled}
      onEdit={() => setSuppress(baseline)}
      onCancel={() => setSuppress(baseline)}
    />
  );
}
