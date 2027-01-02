// Locally revised shadcn/ui copy-in (v0.3 restyle; a later copy-in supersede — do not regen over).
import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { CircleAlert, CircleCheck, LoaderCircle } from "lucide-react"
import { Slot } from "@radix-ui/react-slot"

import { cn } from "../cn"

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 rounded-(--radius-control) text-(length:--typo-button-13-size) leading-(--typo-button-13-line) tracking-(--typo-button-13-tracking) font-(weight:--typo-button-13-weight) whitespace-nowrap transition-[color,background-color,border-color,box-shadow,transform,opacity] duration-(--duration-base) ease-(--ease-in-out) outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:border-(--button-disabled-border) disabled:bg-(--button-disabled-bg) disabled:text-(--button-disabled-fg) disabled:opacity-100 aria-invalid:border-destructive aria-invalid:ring-destructive/20 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-hover",
        destructive:
          "border border-(--button-danger-border) bg-(--button-danger-bg) text-(--button-danger-fg) hover:border-(--tone-danger-fg) active:border-(--tone-danger-fg) focus-visible:ring-(--tone-danger-fg)/30 disabled:border-(--button-disabled-border)",
        outline:
          "border border-(--border-default) bg-background hover:border-(--border-strong) hover:bg-accent hover:text-accent-foreground active:border-(--border-strong) active:bg-accent active:text-accent-foreground",
        secondary:
          "border border-(--button-secondary-border) bg-secondary text-secondary-foreground hover:bg-secondary-hover active:bg-secondary-hover",
        ghost:
          "hover:bg-accent hover:text-accent-foreground active:bg-accent active:text-accent-foreground",
        link: "text-(--focus-ring) underline-offset-4 hover:underline",
      },
      size: {
        default: "h-(--control-h-md) px-3 has-[>svg]:px-2.5",
        xs: "h-(--control-h-xs) gap-1 rounded-(--radius-control) px-2 text-(length:--typo-button-12-size) leading-(--typo-button-12-line) tracking-(--typo-button-12-tracking) font-(weight:--typo-button-12-weight) has-[>svg]:px-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--control-h-sm) gap-1.5 rounded-(--radius-control) px-[9px] text-(length:--typo-button-12-size) leading-(--typo-button-12-line) tracking-(--typo-button-12-tracking) font-(weight:--typo-button-12-weight) has-[>svg]:px-2",
        lg: "h-(--button-height-lg) rounded-(--radius-control) px-4 has-[>svg]:px-3.5",
        icon: "size-(--control-h-md)",
        "icon-xs": "size-(--control-h-xs) rounded-(--radius-control) [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-(--control-h-sm)",
        "icon-lg": "size-(--button-height-lg)",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

const BUTTON_STATUS_GLYPHS = {
  loading: LoaderCircle,
  success: CircleCheck,
  error: CircleAlert,
} as const

export type ButtonStatus = keyof typeof BUTTON_STATUS_GLYPHS

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  status,
  children,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
    status?: ButtonStatus
  }) {
  const Comp = asChild ? Slot : "button"
  const StatusGlyph = status === undefined || asChild ? null : BUTTON_STATUS_GLYPHS[status]

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      data-status={status}
      aria-busy={status === "loading" ? true : undefined}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    >
      {StatusGlyph ? (
        <>
          <StatusGlyph
            aria-hidden="true"
            className={status === "loading" ? "animate-spin motion-reduce:animate-none" : undefined}
          />
          {children}
        </>
      ) : (
        children
      )}
    </Comp>
  )
}

export { Button, buttonVariants }
