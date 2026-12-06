import { useCallback, useDeferredValue, useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@design-system";
import { t, type DictionaryKey } from "../../i18n";
import type { Locale } from "../../i18n";
import { readWorkspaces, useLoaded, type WorkspaceRow } from "./api";
import { Screen } from "./screen";
import { Pagination } from "./Pagination";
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
  onChange,
}: {
  locale: Locale;
  id: string;
  ariaLabelKey: DictionaryKey;
  placeholderKey: DictionaryKey;
  value: string;
  onChange: (row: WorkspaceRow) => void;
}) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const query = deferredSearch.trim();
  const read = useCallback(() => readWorkspaces({ page, q: query }), [page, query]);
  const { state, reload } = useLoaded(read);
  return (
    <Screen
      state={state}
      failed={t(locale, "admin.workspaces.loadFailed")}
      onRetry={reload}
      locale={locale}
    >
      {(loaded) => (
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
          <Select
            value={value}
            onValueChange={(next) => {
              const row = loaded.workspaces.find((candidate) => candidate.id === next);
              if (row) onChange(row);
            }}
          >
            <SelectTrigger id={id} aria-label={t(locale, ariaLabelKey)}>
              <SelectValue placeholder={t(locale, placeholderKey)} />
            </SelectTrigger>
            <SelectContent>
              {loaded.workspaces.map((row) => (
                <SelectItem key={row.id} value={row.id}>
                  {row.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Pagination
            locale={locale}
            pagination={loaded.pagination}
            pending={loaded.pagination.page !== page}
            onPage={setPage}
          />
        </div>
      )}
    </Screen>
  );
}
