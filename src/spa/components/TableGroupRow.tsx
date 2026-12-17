import type { ReactNode } from "react";
import { TableCell, TableRow } from "@design-system";

/**
 * A grouped table's band row: the group count sits inline beside the title
 * rather than trailing across the value columns.
 */
export function TableGroupRow({
  colSpan,
  title,
  count,
  hint,
}: {
  colSpan: number;
  title: ReactNode;
  count: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <TableRow data-slot="table-group-row" className="hover:bg-inherit">
      <TableCell
        colSpan={colSpan}
        className="border-b border-(--border-subtle) bg-(--surface-shell) whitespace-normal"
      >
        <div className="flex flex-col gap-0.5">
          <div className="inline-flex items-center gap-2">
            <span className="text-xs font-semibold text-(--text-secondary)">{title}</span>
            <span className="text-xs tabular-nums text-(--text-muted)">{count}</span>
          </div>
          {hint === undefined ? null : <span className="text-xs text-(--text-muted)">{hint}</span>}
        </div>
      </TableCell>
    </TableRow>
  );
}
