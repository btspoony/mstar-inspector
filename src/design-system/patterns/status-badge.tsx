import type { ComponentProps, ReactNode } from "react";

import { cn } from "../cn";

export type StatusTone = "neutral" | "accent" | "success" | "warn" | "danger";
export type StatusStrength = "bare" | "quiet" | "soft" | "solid";

const FACES: Record<StatusStrength, Record<StatusTone, string>> = {
  bare: {
    neutral: "text-(--tone-neutral-fg)",
    accent: "text-(--tone-accent-fg)",
    success: "text-(--tone-success-fg)",
    warn: "text-(--tone-warn-fg)",
    danger: "text-(--tone-danger-fg)",
  },
  quiet: {
    neutral: "border-(--tone-neutral-border) bg-transparent text-(--tone-neutral-fg)",
    accent: "border-(--tone-accent-border) bg-transparent text-(--tone-accent-fg)",
    success: "border-(--tone-success-border) bg-transparent text-(--tone-success-fg)",
    warn: "border-(--tone-warn-border) bg-transparent text-(--tone-warn-fg)",
    danger: "border-(--tone-danger-border) bg-transparent text-(--tone-danger-fg)",
  },
  soft: {
    neutral: "border-(--tone-neutral-border) bg-(--tone-neutral-bg) text-(--tone-neutral-fg)",
    accent: "border-(--tone-accent-border) bg-(--tone-accent-bg) text-(--tone-accent-fg)",
    success: "border-(--tone-success-border) bg-(--tone-success-bg) text-(--tone-success-fg)",
    warn: "border-(--tone-warn-border) bg-(--tone-warn-bg) text-(--tone-warn-fg)",
    danger: "border-(--tone-danger-border) bg-(--tone-danger-bg) text-(--tone-danger-fg)",
  },
  solid: {
    neutral: "border-transparent bg-(--tone-neutral-solid) text-(--surface-page)",
    accent: "border-transparent bg-(--tone-accent-solid) text-(--on-brand)",
    success: "border-transparent bg-(--tone-success-solid) text-(--surface-page)",
    warn: "border-transparent bg-(--tone-warn-solid) text-(--surface-page)",
    danger: "border-transparent bg-(--tone-danger-solid) text-(--surface-page)",
  },
};

const ICON_GLYPHS: Record<StatusTone, ReactNode> = {
  neutral: <circle cx="12" cy="12" r="8.5" strokeDasharray="3" />,
  accent: (
    <>
      <path d="M12 3a9 9 0 0 1 9 9" strokeWidth="2" />
      <circle cx="12" cy="12" r="8.5" opacity="0.25" />
    </>
  ),
  success: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M8.5 12.2l2.3 2.3 4.8-5" />
    </>
  ),
  warn: (
    <>
      <path d="M12 3l9 9-9 9-9-9z" />
      <path d="M12 8.5v4.5M12 15.8v0.2" />
    </>
  ),
  danger: (
    <>
      <path d="M12 3l9 9-9 9-9-9z" />
      <path d="M8.5 12h7" />
    </>
  ),
};

function DefaultStatusIcon({ tone }: { tone: StatusTone }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      data-slot="status-badge-icon"
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", tone === "accent" && "animate-spin motion-reduce:animate-none")}
    >
      {ICON_GLYPHS[tone]}
    </svg>
  );
}

export function StatusBadge({
  tone,
  strength = "bare",
  icon,
  className,
  children,
  ...props
}: ComponentProps<"span"> & {
  tone: StatusTone;
  strength?: StatusStrength;
  /** Overrides the default bare glyph; `null` hides it. */
  icon?: ReactNode;
}) {
  const bare = strength === "bare";
  const glyph = bare ? (icon === undefined ? <DefaultStatusIcon tone={tone} /> : icon) : null;
  return (
    <span
      className={cn(
        "inline-flex items-center whitespace-nowrap text-(length:--typo-meta-12-size) leading-(--typo-meta-12-line) font-medium",
        bare ? "gap-1.25" : "rounded-(--radius-pill) border px-1.75 py-0.5",
        FACES[strength][tone],
        className,
      )}
      {...props}
      data-slot="status-badge"
      data-tone={tone}
      data-strength={strength}
    >
      {glyph}
      {children}
    </span>
  );
}
