import { useEffect, useState, type SubmitEvent } from "react";
import { t, type Locale } from "../../i18n";
import { Button } from "@design-system";
import { fetchJson, putJson } from "../api";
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
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedCopy, setSavedCopy] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadFailed(false);
    setSaveError(null);
    setSavedCopy(null);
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

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saveDisabled) return;
    setSaving(true);
    setSaveError(null);
    setSavedCopy(null);
    try {
      const { status, body } = await putJson(`${apiBase()}/api/settings/rerun-badge`, {
        suppressPublicRepoBadge: suppress,
      });
      const parsed = status >= 200 && status < 300 ? parseSuppressFlag(parseBody(body)) ?? suppress : null;
      if (parsed === null) {
        setSaveError(t(locale, "workspace.rerunBadgeSaveFailed"));
        return;
      }
      setBaseline(parsed);
      setSuppress(parsed);
      setSavedCopy(t(locale, "workspace.rerunBadgeSaved"));
    } catch {
      setSaveError(t(locale, "workspace.rerunBadgeSaveFailed"));
    } finally {
      setSaving(false);
    }
  }

  const inputId = "workspace-rerun-badge-suppress";
  return (
    <div
      data-slot="settings-row"
      data-setting="workspace-rerun-badge"
      className="grid gap-4 border-b border-(--border-subtle) py-5 last:border-b-0 md:grid-cols-12 md:items-start md:gap-6"
    >
      <div className="flex min-w-0 flex-col gap-1 md:col-span-4">
        <h3 className="text-sm font-medium text-(--text-primary)">
          {t(locale, "workspace.rerunBadgeHeading")}
        </h3>
        <p className="text-xs leading-relaxed text-(--text-muted)">
          {t(locale, "workspace.rerunBadgeDescription")}
        </p>
      </div>
      {loadFailed ? (
        <div className="flex flex-wrap items-center gap-3 md:col-span-8">
          <p role="alert" className="text-xs text-(--tone-danger-fg)">
            {t(locale, "workspace.rerunBadgeLoadFailed")}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setReloadTick((tick) => tick + 1)}
          >
            {t(locale, "common.retry")}
          </Button>
        </div>
      ) : (
        <form className="flex flex-col gap-4 md:col-span-8" onSubmit={(event) => void submit(event)}>
          <label htmlFor={inputId} className="flex w-fit items-center gap-2 text-sm font-medium text-(--text-primary)">
            <input
              id={inputId}
              type="checkbox"
              className="size-4 accent-(--tone-accent-solid)"
              checked={suppress}
              disabled={loading || saving}
              onChange={(event) => {
                setSuppress(event.target.checked);
                setSaveError(null);
                setSavedCopy(null);
              }}
            />
            {t(locale, "workspace.rerunBadgeSuppressLabel")}
          </label>
          {saveError !== null ? (
            <p role="alert" className="text-xs text-(--tone-danger-fg)">
              {saveError}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" size="sm" disabled={saveDisabled} status={saving ? "loading" : undefined}>
              {t(locale, "common.save")}
            </Button>
            {saving ? (
              <span role="status" className="sr-only">
                {t(locale, "common.saving")}
              </span>
            ) : null}
            {savedCopy !== null ? (
              <p role="status" className="text-xs text-(--tone-success-fg)">
                {savedCopy}
              </p>
            ) : null}
          </div>
        </form>
      )}
    </div>
  );
}
