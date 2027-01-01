// Locally revised shadcn/ui copy-in (v0.3 restyle; a later copy-in supersede — do not regen over).
import * as React from "react"

import { cn } from "../cn"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "h-(--control-h-field) w-full min-w-0 rounded-(--radius-control) border border-input bg-transparent px-2.5 py-1 text-base transition-[color,border-color,box-shadow] duration-(--duration-base) ease-(--ease-in-out) outline-none selection:bg-primary selection:text-primary-foreground file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-(length:--typo-label-12-size) file:font-medium file:text-foreground placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 md:text-(length:--typo-button-13-size) md:leading-(--typo-button-13-line) md:tracking-(--typo-button-13-tracking) md:font-(weight:--typo-button-13-weight)",
        "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50",
        "aria-invalid:border-destructive aria-invalid:ring-destructive/20",
        className
      )}
      {...props}
    />
  )
}

export { Input }
