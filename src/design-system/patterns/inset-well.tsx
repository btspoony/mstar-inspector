import type { ComponentPropsWithoutRef } from "react";

import { cn } from "../cn";

export type InsetWellVariant = "list" | "dashed" | "plain";
export type InsetWellRowDensity = "default" | "compact";

const WELL_VARIANT_CLASS: Record<InsetWellVariant, string> = {
  list: "flex flex-col divide-y divide-(--border-subtle) overflow-hidden rounded-(--radius-control) border border-(--border-default) bg-(--surface-page)",
  dashed:
    "rounded-(--radius-control) border border-dashed border-(--border-default) bg-(--surface-page) px-4 py-5 text-center",
  plain: "rounded-(--radius-control) border border-(--border-default) bg-(--surface-page) p-4",
};

const ROW_DENSITY_CLASS: Record<InsetWellRowDensity, string> = {
  default: "px-4 py-3.5",
  compact: "px-3.5 py-2.5",
};

type InsetWellBaseProps = {
  variant?: InsetWellVariant;
  className?: string;
  "data-slot"?: string;
};

/**
 * Framed sub-panel sitting inside a `surface-card` container or dialog so
 * nested lists, notices and picker rosters keep a calm resting boundary
 * instead of disappearing until hover.
 */
export function InsetWell({
  as = "div",
  variant = "list",
  className,
  "data-slot": dataSlot = "inset-well",
  ...props
}:
  | (InsetWellBaseProps & { as?: "div" } & Omit<ComponentPropsWithoutRef<"div">, "className">)
  | (InsetWellBaseProps & { as: "ul" } & Omit<ComponentPropsWithoutRef<"ul">, "className">)) {
  const classes = cn(WELL_VARIANT_CLASS[variant], className);
  if (as === "ul") {
    return (
      <ul
        data-slot={dataSlot}
        data-well-variant={variant}
        className={classes}
        {...(props as ComponentPropsWithoutRef<"ul">)}
      />
    );
  }
  return (
    <div
      data-slot={dataSlot}
      data-well-variant={variant}
      className={classes}
      {...(props as ComponentPropsWithoutRef<"div">)}
    />
  );
}

type InsetWellRowBaseProps = {
  density?: InsetWellRowDensity;
  interactive?: boolean;
  className?: string;
  "data-slot"?: string;
};

/** Row inside an `InsetWell` list; hover stays contained inside the well. */
export function InsetWellRow({
  as = "li",
  density = "default",
  interactive = true,
  className,
  "data-slot": dataSlot = "inset-well-row",
  ...props
}:
  | (InsetWellRowBaseProps & { as?: "li" } & Omit<ComponentPropsWithoutRef<"li">, "className">)
  | (InsetWellRowBaseProps & { as: "div" } & Omit<ComponentPropsWithoutRef<"div">, "className">)) {
  const classes = cn(
    ROW_DENSITY_CLASS[density],
    interactive && "transition-colors hover:bg-(--surface-inset)",
    className,
  );
  if (as === "div") {
    return (
      <div
        data-slot={dataSlot}
        className={classes}
        {...(props as ComponentPropsWithoutRef<"div">)}
      />
    );
  }
  return (
    <li
      data-slot={dataSlot}
      className={classes}
      {...(props as ComponentPropsWithoutRef<"li">)}
    />
  );
}
