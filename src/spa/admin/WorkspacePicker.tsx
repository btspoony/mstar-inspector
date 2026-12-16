import { useCallback, useDeferredValue, useEffect, useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@design-system";
import { t, type DictionaryKey } from "../../i18n";
import type { Locale } from "../../i18n";
import { LongListPagination } from "../components/LongListPagination";
import { readWorkspaces, useLoaded, type WorkspaceRow } from "./api";
import { Screen } from "./screen";
import { TableSearch } from "./TableSearch";

/**
 * A workspace choice that searches and pages on the server, so a deployment
 * past the first page is still reachable — a plain `limit=200` first page is not.
 */
export function WorkspacePicker({
  locale,
  id,
  ariaLabelKey,
  placeholderKey,
  value,
  selectedLabel,
  onChange,
}: {
  locale: Locale;
  id: string;
  ariaLabelKey: DictionaryKey;
  placeholderKey: DictionaryKey;
  value: string;
  /** Optional server-resolved label for a preselected ID not yet seen on a loaded page. */
  selectedLabel?: string | null;
  onChange: (row: WorkspaceRow) => void;
}) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [remembered, setRemembered] = useState<{ id: string; name: string } | null>(null);
  const deferredSearch = useDeferredValue(search);
  const query = deferredSearch.trim();
  const read = useCallback(() => readWorkspaces({ page, q: query }), [page, query]);
  const { state, reload } = useLoaded(read);
  const loadedRows = state.status === "ready" ? state.data.workspaces : undefined;

  useEffect(() => {
    if (value === "" || !loadedRows) return;
    const matched = loadedRows.find((candidate) => candidate.id === value);
    if (!matched) return;
    setRemembered((previous) =>
      previous?.id === matched.id && previous.name === matched.name
        ? previous
        : { id: matched.id, name: matched.name },
    );
  }, [loadedRows, value]);

  return (
    <Screen
      state={state}
      failed={t(locale, "admin.workspaces.loadFailed")}
      onRetry={reload}
      locale={locale}
    >
      {(loaded) => {
        const matched =
          value === "" ? undefined : loaded.workspaces.find((candidate) => candidate.id === value);
        const displayLabel =
          value === ""
            ? undefined
            : matched?.name ??
              (selectedLabel && selectedLabel.length > 0 ? selectedLabel : undefined) ??
              (remembered?.id === value ? remembered.name : undefined) ??
              value;

        return (
          <div className="flex flex-col gap-2">
            <TableSearch
              locale={locale}
              value={search}
              onChange={(next) => {
                setSearch(next);
                setPage(1);
              }}
              shown={loaded.workspaces.length}
              total={loaded.pagination.total}
              placeholderKey="admin.search.placeholder"
              pending={deferredSearch !== search || loaded.pagination.page !== page}
            />
            <LongListPagination
              mode="paged"
              items={[loaded.workspaces]}
              getItemKey={() => "workspace-select"}
              renderItem={(rows) => (
                <Select
                  value={value}
                  onValueChange={(next) => {
                    const row = rows.find((candidate) => candidate.id === next);
                    if (!row) return;
                    setRemembered({ id: row.id, name: row.name });
                    onChange(row);
                  }}
                >
                  <SelectTrigger id={id} aria-label={t(locale, ariaLabelKey)}>
                    <SelectValue placeholder={t(locale, placeholderKey)}>{displayLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {rows.map((row) => (
                      <SelectItem key={row.id} value={row.id}>
                        {row.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              loading={loaded.pagination.page !== page}
              error={null}
              onRetry={reload}
              emptyState={null}
              ariaLabel={t(locale, "admin.pagination.label")}
              loadedCount={loaded.workspaces.length}
              page={loaded.pagination.page}
              pageSize={loaded.pagination.limit}
              total={loaded.pagination.total}
              onPageChange={setPage}
            />
          </div>
        );
      }}
    </Screen>
  );
}
