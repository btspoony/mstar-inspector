import type { ReactNode } from "react";

import { cn } from "../cn";

export type SettingsCardTone = "default" | "danger";

/**
 * The unified `.pn` settings surface: one card grammar shared by every
 * workspace settings tab and single-repository settings page.
 *
 * Surface: `--surface-card`, 1px `--border-subtle` (danger: `--tone-danger-border`),
 * container radius. Header band: `px-5 py-3.5` with a bottom hairline, optional
 * subtitle / badge / action. Body: `p-0` when `flush` (edge-to-edge DataTable),
 * otherwise `px-5 py-4` with the caller's row dividers.
 */
export function SettingsCard({
  title,
  subtitle,
  badge,
  action,
  tone = "default",
  flush = false,
  className,
  children,
  id,
  ariaLabel,
  ariaLabelledby,
  dataRegion,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  action?: ReactNode;
  tone?: SettingsCardTone;
  flush?: boolean;
  className?: string;
  children?: ReactNode;
  id?: string;
  ariaLabel?: string;
  ariaLabelledby?: string;
  dataRegion?: string;
}) {
  const danger = tone === "danger";
  const hasBody = children !== undefined && children !== null;
  return (
    <section
      data-slot="settings-card"
      data-tone={tone}
      data-region={dataRegion}
      id={id}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledby}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-(--radius-container) border border-(--border-subtle) bg-(--surface-card)",
        danger && "border-(--tone-danger-border)",
        className,
      )}
    >
      <div
        data-slot="settings-card-header"
        className={cn(
          "flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 max-sm:px-3.5 max-sm:py-3",
          hasBody && "border-b border-(--border-subtle)",
          danger && "bg-(--tone-danger-bg)",
          danger && hasBody && "border-b-(--tone-danger-border)",
        )}
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              className={cn(
                "m-0 text-(length:--typo-label-14-size) leading-(--typo-label-14-line) tracking-(--typo-label-14-tracking) font-semibold text-(--text-primary)",
                danger && "text-(--tone-danger-fg)",
              )}
            >
              {title}
            </h2>
            {badge}
          </div>
          {subtitle ? (
            <p className="m-0 text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
              {subtitle}
            </p>
          ) : null}
        </div>
        {action ? <div className="flex flex-wrap items-center gap-2">{action}</div> : null}
      </div>
      {hasBody ? (
        <div
          data-slot="settings-card-body"
          className={
            flush
              ? "p-0 [&_[data-slot='settings-row']]:px-5 [&_[data-slot='settings-row']]:py-3.5 max-sm:[&_[data-slot='settings-row']]:px-3.5 max-sm:[&_[data-slot='settings-row']]:py-3 [&_[data-slot='repo-config-row']]:px-5 [&_[data-slot='repo-config-row']]:py-3.5 max-sm:[&_[data-slot='repo-config-row']]:px-3.5 max-sm:[&_[data-slot='repo-config-row']]:py-3"
              : "px-5 py-4 max-sm:px-3.5 max-sm:py-3.5"
          }
        >
          {children}
        </div>
      ) : null}
    </section>
  );
}
