import type { ReactNode } from "react";
import { Button } from "@design-system";
import { t, type Locale } from "../../i18n";
import { ErrorState } from "../components/state/ErrorState";
import { PageSkeleton } from "../components/state/PageSkeleton";
import { PageNotice } from "../pages/PageNotice";
import type { Loaded } from "./api";
import type { AdminPageId } from "./pages";

/**
 * A failed read's headline plus the server's own answer. The console exists to
 * diagnose itself, so the detail is never swallowed.
 */
export function withDetail(locale: Locale, headline: string, detail: string): string {
  return detail === "" ? headline : `${headline} ${t(locale, "admin.refusalDetail", { detail })}`;
}

export function Screen<T>({
  state,
  failed,
  onRetry,
  locale,
  children,
}: {
  state: Loaded<T>;
  failed: string;
  onRetry: () => void;
  locale: Locale;
  children: (data: T) => ReactNode;
}) {
  if (state.status === "loading") return <PageSkeleton locale={locale} kind="table" />;
  if (state.status === "error") {
    return <ErrorState locale={locale} message={withDetail(locale, failed, state.detail)} onRetry={onRetry} />;
  }
  return (
    <>
      {state.refreshError === undefined ? null : (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <PageNotice kind="error" message={withDetail(locale, failed, state.refreshError)} />
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            {t(locale, "common.retry")}
          </Button>
        </div>
      )}
      {children(state.data)}
    </>
  );
}

/** The console path beside a page title — the design's wayfinding detail. */
export function ConsolePath({ page }: { page: AdminPageId }) {
  return <code className="text-xs text-muted-foreground">/_internal_admin/{page}</code>;
}
