import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SubmitEvent,
} from "react";
import { t, type Locale } from "../../i18n";
import { Button, Input } from "@design-system";

/**
 * The outcome of one inline save. A conflict keeps the draft open beside its
 * alert so the reader can retry or cancel back to the stored value.
 */
export type SettingsRowSaveResult =
  | { ok: true; message: string; value?: string }
  | { ok: false; message: string; conflict?: boolean };

type SettingsRowProps = {
  locale: Locale;
  /** DOM id of the inline input; also marks the row for tests. */
  id: string;
  title: string;
  description: string;
  value: string;
  /** Omit for a read-only row (for example the policy link row). */
  onSave?: (next: string) => Promise<SettingsRowSaveResult>;
  /** Copy for an invalid trimmed draft, or null when it is valid. */
  validate?: (next: string) => string | null;
  inputLabel?: string;
  maxLength?: number;
  disabled?: boolean;
  /** Trailing content for a read-only row (for example a link). */
  action?: ReactNode;
};

export function SettingsRow({
  locale,
  id,
  title,
  description,
  value,
  onSave,
  validate,
  inputLabel,
  maxLength,
  disabled = false,
  action,
}: SettingsRowProps) {
  const [current, setCurrent] = useState(value);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<{ message: string; conflict: boolean } | null>(null);
  const [savedCopy, setSavedCopy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const editRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  const restoreInputFocus = useRef(false);

  useEffect(() => {
    setCurrent(value);
  }, [value]);

  useEffect(() => {
    if (!editing) {
      if (restoreFocus.current) {
        restoreFocus.current = false;
        editRef.current?.focus();
      }
      return;
    }
    if (busy) return;
    if (restoreInputFocus.current) {
      restoreInputFocus.current = false;
      inputRef.current?.focus();
      return;
    }
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing, busy]);

  const editable = onSave !== undefined;
  const trimmed = draft.trim();
  const validation = validate ? validate(trimmed) : null;
  const invalid = trimmed.length === 0 || validation !== null;
  const dirty = trimmed !== current.trim();
  const saveDisabled = busy || disabled || !dirty || invalid;
  const shownError =
    error ??
    (trimmed.length > 0 && validation !== null ? { message: validation, conflict: false } : null);
  const errorId = `${id}-error`;

  function startEdit(): void {
    setDraft(current);
    setError(null);
    setSavedCopy(null);
    setEditing(true);
  }

  function cancelEdit(): void {
    if (busy) return;
    restoreFocus.current = true;
    setDraft(current);
    setError(null);
    setEditing(false);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (onSave === undefined || busy) return;
    if (invalid) {
      setError({ message: validation ?? t(locale, "common.required"), conflict: false });
      inputRef.current?.focus();
      return;
    }
    if (!dirty || disabled) return;
    setBusy(true);
    setError(null);
    setSavedCopy(null);
    try {
      const result = await onSave(trimmed);
      if (result.ok) {
        setCurrent(result.value ?? trimmed);
        setSavedCopy(result.message);
        restoreFocus.current = true;
        setEditing(false);
      } else {
        setError({ message: result.message, conflict: result.conflict === true });
        restoreInputFocus.current = true;
      }
    } catch {
      setError({ message: t(locale, "common.saveFailed"), conflict: false });
      restoreInputFocus.current = true;
    } finally {
      setBusy(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLFormElement>): void {
    if (event.key !== "Escape" || busy) return;
    event.stopPropagation();
    cancelEdit();
  }

  return (
    <div
      data-slot="settings-row"
      data-setting={id}
      data-state={editing ? (shownError?.conflict ? "conflict" : "editing") : disabled ? "disabled" : "view"}
      className="grid gap-4 border-b border-(--border-subtle) py-5 last:border-b-0 md:grid-cols-12 md:items-start md:gap-6"
    >
      {editing ? (
        <>
          <div className="flex min-w-0 flex-col gap-1 md:col-span-4">
            <h3 className="text-sm font-medium text-(--text-primary)">{title}</h3>
            <p className="text-xs leading-relaxed text-(--text-muted)">{description}</p>
          </div>
          <form
            className="flex flex-col gap-3 md:col-span-8"
            onSubmit={(event) => void submit(event)}
            onKeyDown={handleKeyDown}
          >
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-(--text-secondary)" htmlFor={id}>
                {inputLabel ?? title}
              </label>
              <Input
                ref={inputRef}
                id={id}
                className="w-full max-w-sm"
                autoComplete="off"
                maxLength={maxLength}
                required
                disabled={busy || disabled}
                value={draft}
                aria-invalid={shownError ? true : undefined}
                aria-describedby={shownError ? errorId : undefined}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setError(null);
                }}
              />
              {shownError ? (
                <p id={errorId} role="alert" className="text-xs text-(--tone-danger-fg)">
                  {shownError.message}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || disabled}
                onClick={cancelEdit}
              >
                {t(locale, "common.cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={saveDisabled}
                status={busy ? "loading" : undefined}
              >
                {t(locale, "common.save")}
              </Button>
              {busy ? (
                <span role="status" className="sr-only">
                  {t(locale, "common.saving")}
                </span>
              ) : null}
            </div>
          </form>
        </>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-1 md:col-span-4">
            <h3 className="text-sm font-medium text-(--text-primary)">{title}</h3>
            <p className="text-xs leading-relaxed text-(--text-muted)">{description}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3 md:col-span-8">
            <span data-slot="settings-row-value" className="text-sm font-medium text-(--text-primary)">
              {current}
            </span>
            {action}
            {editable ? (
              <Button
                ref={editRef}
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={startEdit}
              >
                {t(locale, "common.edit")}
              </Button>
            ) : null}
          </div>
          {savedCopy !== null ? (
            <p role="status" className="text-xs text-(--tone-success-fg) md:col-span-8 md:col-start-5">
              {savedCopy}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
