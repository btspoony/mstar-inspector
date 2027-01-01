import type { ComponentProps } from "react";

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

export function StatusBadge({
  tone,
  strength = "bare",
  className,
  ...props
}: ComponentProps<"span"> & {
  tone: StatusTone;
  strength?: StatusStrength;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center whitespace-nowrap text-(length:--typo-label-11-size) leading-(--typo-label-11-line) tracking-(--typo-label-11-tracking) font-(weight:--typo-label-11-weight)",
        strength === "bare" ? "gap-1.5" : "rounded-(--radius-pill) border px-1.75 py-0.5",
        FACES[strength][tone],
        className,
      )}
      {...props}
      data-slot="status-badge"
      data-tone={tone}
      data-strength={strength}
    />
  );
}
