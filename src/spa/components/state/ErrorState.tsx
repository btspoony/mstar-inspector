import { CircleAlert } from "lucide-react";
import { t, type Locale } from "../../../i18n";
import { ApiError } from "../../api";
import { Button } from "@design-system";

const CAUSE_KEYS = {
  unauthorized: "common.errorUnauthorized",
  forbidden: "common.errorForbidden",
  server: "common.errorServer",
  network: "common.errorNetwork",
  contract: "common.errorContract",
} as const;

/** Explicit message first, then the classified ApiError cause, then the generic load fallback. */
export function errorStateMessage(locale: Locale, message?: string, error?: unknown): string {
  if (message !== undefined && message !== "") return message;
  if (error instanceof ApiError && error.cause !== "http") {
    return t(locale, CAUSE_KEYS[error.cause]);
  }
  return t(locale, "common.loadFailed");
}

export function ErrorState({
  locale,
  message,
  error,
  onRetry,
}: {
  locale: Locale;
  message?: string;
  error?: unknown;
  onRetry?: () => void;
}) {
  return (
    <div data-slot="error-state" role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
      <p className="text-sm text-foreground">{errorStateMessage(locale, message, error)}</p>
      {onRetry ? (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {t(locale, "common.retry")}
        </Button>
      ) : null}
    </div>
  );
}
