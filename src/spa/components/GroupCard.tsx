import type { ComponentProps, ReactNode } from "react";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  cn,
} from "@design-system";

export function GroupCard({ className, ...props }: ComponentProps<typeof Card>) {
  return (
    <Card
      data-slot="group-card"
      className={cn(
        "gap-0 rounded-none border-0 border-b border-(--border-subtle) bg-transparent p-0",
        className,
      )}
      {...props}
    />
  );
}

export function GroupCardHeader({
  title,
  badge,
  summary,
  actions,
}: {
  title: ReactNode;
  badge?: ReactNode;
  summary?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <CardHeader className="flex min-h-(--row-h-comfort) flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2">
      <div className="flex min-w-0 flex-1 basis-full flex-col gap-1 sm:basis-auto">
        <CardTitle className="flex flex-wrap items-center gap-2 text-(length:--typo-heading-16-size) leading-(--typo-heading-16-line) tracking-(--typo-heading-16-tracking)">
          {title}
          {badge}
        </CardTitle>
        {summary ? (
          <CardDescription className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">
            {summary}
          </CardDescription>
        ) : null}
      </div>
      {actions ? (
        <CardAction className="col-auto row-span-1 row-start-auto min-w-0 w-full max-w-full sm:w-auto">
          {actions}
        </CardAction>
      ) : null}
    </CardHeader>
  );
}

export function GroupCardBody({ children }: { children: ReactNode }) {
  return <CardContent className="px-4 pt-0 pb-3.5">{children}</CardContent>;
}
