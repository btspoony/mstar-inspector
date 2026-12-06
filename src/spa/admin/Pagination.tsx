import { Button } from "@design-system";
import { t } from "../../i18n";
import type { Locale } from "../../i18n";
import type { AdminPagination } from "./api";

/**
 * One server page's previous/next control. Each press asks the page for the
 * neighbouring page number; the page re-reads its list, never the document.
 */
export function Pagination({
  locale,
  pagination,
  pending = false,
  onPage,
}: {
  locale: Locale;
  pagination: AdminPagination;
  pending?: boolean;
  onPage: (page: number) => void;
}) {
  const totalPages = Math.max(1, pagination.totalPages);
  const page = Math.min(Math.max(1, pagination.page), totalPages);
  return (
    <nav
      className="flex items-center gap-3"
      aria-label={t(locale, "admin.pagination.label")}
      aria-busy={pending}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending || page <= 1}
        onClick={() => onPage(page - 1)}
      >
        {t(locale, "admin.pagination.previous")}
      </Button>
      <span className="text-sm tabular-nums text-muted-foreground">
        {t(locale, "admin.pagination.page", { page, totalPages })}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending || page >= totalPages}
        onClick={() => onPage(page + 1)}
      >
        {t(locale, "admin.pagination.next")}
      </Button>
    </nav>
  );
}
