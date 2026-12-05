import { Input } from "@design-system";
import { t, type DictionaryKey } from "../../i18n";
import type { Locale } from "../../i18n";

export function TableSearch({
  locale,
  value,
  onChange,
  shown,
  total,
  placeholderKey,
  pending = false,
}: {
  locale: Locale;
  value: string;
  onChange: (value: string) => void;
  shown: number;
  total: number;
  placeholderKey: DictionaryKey;
  /** The rows behind the counter still belong to the previous keystroke. */
  pending?: boolean;
}) {
  const placeholder = t(locale, placeholderKey);
  return (
    <div className="flex items-center gap-3" aria-busy={pending}>
      <Input
        type="search"
        className="max-w-xs"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <span className="text-sm tabular-nums text-muted-foreground">
        {t(locale, "admin.search.counter", { shown, total })}
      </span>
    </div>
  );
}
