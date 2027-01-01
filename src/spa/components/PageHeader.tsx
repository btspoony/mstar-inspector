import type { ReactNode } from "react";

export function PageHeader({
  title,
  description,
  actions,
  backLink,
  metrics,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  backLink?: ReactNode;
  metrics?: ReactNode;
}) {
  return (
    <header data-slot="page-header" className="flex flex-col">
      <div className="flex flex-col gap-3 pb-(--spacing-4)">
        {backLink}
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-start justify-between gap-(--spacing-4)">
            <h1
              data-slot="page-header-title"
              className="font-display font-semibold text-(length:--typo-display-24-size) leading-(--typo-display-24-line) tracking-(--typo-display-24-tracking)"
            >
              {title}
            </h1>
            {actions ? (
              <div
                data-slot="page-header-actions"
                className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2"
              >
                {actions}
              </div>
            ) : null}
          </div>
          {description ? (
            <p
              data-slot="page-header-subtitle"
              className="text-(length:--typo-meta-12-size) leading-(--typo-meta-12-line) tracking-(--typo-meta-12-tracking) font-medium text-(--text-muted)"
            >
              {description}
            </p>
          ) : null}
        </div>
      </div>
      {metrics}
    </header>
  );
}
