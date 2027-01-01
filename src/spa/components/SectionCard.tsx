import type { ComponentProps } from "react";
import { Card, CardTitle, cn } from "@design-system";

type SectionTier = "primary" | "secondary";

const TIER_FACES: Record<SectionTier, string> = {
  primary: "border-b border-(--border-strong)",
  secondary: "border-b border-(--border-default)",
};

export function SectionCard({
  tier,
  className,
  ...props
}: ComponentProps<typeof Card> & { tier: SectionTier }) {
  return (
    <Card
      data-tier={tier}
      className={cn("rounded-none border-0 bg-transparent", TIER_FACES[tier], className)}
      {...props}
    />
  );
}

export function SectionCardTitle({ className, ...props }: ComponentProps<typeof CardTitle>) {
  return (
    <CardTitle
      className={cn(
        "text-(length:--typo-title-16-size) leading-(--typo-title-16-line) tracking-(--typo-title-16-tracking)",
        className,
      )}
      {...props}
    />
  );
}
