import type { ReactNode } from "react";
import { cn } from "@design-system";

export function ListRowGroup({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      data-slot="list-row-group"
      className={cn(
        "flex flex-col divide-y divide-(--border-subtle) overflow-hidden",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function ListRow({
  identity,
  status,
  meta,
  actions,
}: {
  identity: ReactNode;
  status?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      data-slot="list-row"
      className="flex min-h-(--row-h-compact) flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 transition-colors hover:bg-(--surface-inset) md:h-(--row-h-compact) md:flex-nowrap md:gap-x-3 md:py-0"
    >
      <span
        data-slot="list-row-identity"
        className="min-w-19 flex-1 truncate font-mono text-(length:--typo-label-14-size) leading-(--typo-label-14-line) tracking-(--typo-label-14-tracking) font-(weight:--typo-label-14-weight) md:flex-none"
      >
        {identity}
      </span>
      {status ? (
        <span data-slot="list-row-status" className="shrink-0">
          {status}
        </span>
      ) : null}
      {meta ? (
        <span
          data-slot="list-row-meta"
          className="min-w-0 truncate text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted) max-md:order-3 max-md:basis-full"
        >
          {meta}
        </span>
      ) : null}
      {actions ? (
        <span
          data-slot="list-row-actions"
          className="ml-auto flex shrink-0 items-center gap-(--spacing-2) max-md:order-2"
        >
          {actions}
        </span>
      ) : null}
    </div>
  );
}
