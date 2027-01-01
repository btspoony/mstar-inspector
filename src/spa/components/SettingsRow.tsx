import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SubmitEvent,
} from "react";
import { t, type Locale } from "../../i18n";
import { Button, cn, Input } from "@design-system";

/**
 * The outcome of one inline save. A conflict keeps the draft open beside its
 * alert so the reader can retry or cancel back to the stored value.
 */
export type SettingsRowSaveResult =
  | { ok: true; message: string; value?: string }
  | { ok: false; message: string; conflict?: boolean };

export type SettingsRowEditorApi = {
  close: () => void;
  cancel: () => void;
  busy: boolean;
};

export type SettingsRowProps = {
  locale: Locale;
  /** DOM id of the inline text input (or row prefix for custom editors); also marks the row. */
  id: string;
  title: string;
  description: string;
  value: ReactNode;
  badge?: ReactNode;
  /** Omit for a read-only row or pass a custom `editor` + `onEditorSave`. */
  onSave?: (next: string) => Promise<SettingsRowSaveResult>;
  /** Copy for an invalid trimmed draft, or null when it is valid. */
  validate?: (next: string) => string | null;
  inputLabel?: string;
  maxLength?: number;
  disabled?: boolean;
  /** Trailing summary content for a read-only row (for example a link). */
  action?: ReactNode;
  /** Custom inline editor content or render callback; rendered below the 3 summary columns. */
  editor?: ReactNode | ((api: SettingsRowEditorApi) => ReactNode);
  /** Save handler for `editor`; returning `{ ok: true }` closes the editor, `{ ok: false }` shows its message. */
  onEditorSave?: () => Promise<SettingsRowSaveResult | void> | SettingsRowSaveResult | void;
  /** Disables the shell's custom-editor Save button. */
  saveDisabled?: boolean;
  /** Set false when the custom editor renders its own save/cancel buttons and errors. */
  editorActions?: boolean;
  /** External error copy shown inside an open editor, or below the summary while closed. */
  error?: string | null;
  /** External confirmation copy (for example after a restore). */
  statusMessage?: string | null;
  /** Controlled open state; omit for uncontrolled open state. */
  editing?: boolean;
  onEdit?: () => void;
  onCancel?: () => void;
  onRestore?: () => void;
  restoreLabel?: ReactNode;
  restoreDisabled?: boolean;
  restoreAriaLabel?: string;
  restoreTitle?: string;
  editAriaLabel?: string;
  editTitle?: string;
  collapseLabel?: string;
  rowSlot?: string;
  valueLabel?: string;
  dataSetting?: string;
  dataState?: string;
  className?: string;
  registerEditButton?: (node: HTMLButtonElement | null) => void;
};

const EDITOR_FOCUSABLE =
  'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [role="combobox"]:not([disabled])';

export function SettingsRow({
  locale,
  id,
  title,
  description,
  value,
  badge,
  onSave,
  validate,
  inputLabel,
  maxLength,
  disabled = false,
  action,
  editor,
  onEditorSave,
  saveDisabled = false,
  editorActions = true,
  error,
  statusMessage,
  editing: controlledEditing,
  onEdit,
  onCancel,
  onRestore,
  restoreLabel,
  restoreDisabled = false,
  restoreAriaLabel,
  restoreTitle,
  editAriaLabel,
  editTitle,
  collapseLabel,
  rowSlot = "settings-row",
  valueLabel,
  dataSetting,
  dataState,
  className,
  registerEditButton,
}: SettingsRowProps) {
  const [currentText, setCurrentText] = useState(typeof value === "string" ? value : "");
  const [draft, setDraft] = useState(typeof value === "string" ? value : "");
  const [internalEditing, setInternalEditing] = useState(false);
  const [internalError, setInternalError] = useState<{ message: string; conflict: boolean } | null>(null);
  const [savedCopy, setSavedCopy] = useState<string | null>(null);
  const [internalBusy, setInternalBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const customEditorRef = useRef<HTMLElement | null>(null);
  const editRef = useRef<HTMLButtonElement | null>(null);
  const wasEditing = useRef(false);
  const refocusAfterBusy = useRef(false);

  const editing = controlledEditing ?? internalEditing;
  const isCustom = editor !== undefined;
  const editable = onSave !== undefined || isCustom || controlledEditing !== undefined || onEdit !== undefined;
  const busy = internalBusy;
  const trimmed = draft.trim();
  const validation = !isCustom && validate ? validate(trimmed) : null;
  const invalid = trimmed.length === 0 || validation !== null;
  const dirty = trimmed !== currentText.trim();
  const textSaveDisabled = busy || disabled || !dirty || invalid;
  const textError =
    internalError ??
    (error !== undefined && error !== null
      ? { message: error, conflict: false }
      : trimmed.length > 0 && validation !== null
        ? { message: validation, conflict: false }
        : null);
  const customError = internalError?.message ?? error ?? null;
  const shownStatus = statusMessage ?? savedCopy;
  const errorId = `${id}-error`;

  useEffect(() => {
    if (typeof value === "string") setCurrentText(value);
  }, [value]);

  useEffect(() => {
    if (editing && !busy) {
      if (!wasEditing.current) {
        if (isCustom) {
          customEditorRef.current?.querySelector<HTMLElement>(EDITOR_FOCUSABLE)?.focus();
        } else {
          inputRef.current?.focus();
          inputRef.current?.select();
        }
      } else if (refocusAfterBusy.current) {
        refocusAfterBusy.current = false;
        if (isCustom) {
          customEditorRef.current?.querySelector<HTMLElement>(EDITOR_FOCUSABLE)?.focus();
        } else {
          inputRef.current?.focus();
        }
      }
    }
    if (!editing && wasEditing.current) {
      editRef.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing, busy, isCustom]);

  function setOpen(next: boolean): void {
    if (controlledEditing === undefined) setInternalEditing(next);
  }

  function closeCustom(): void {
    setInternalError(null);
    setOpen(false);
    if (controlledEditing !== undefined) onCancel?.();
  }

  function startEdit(): void {
    if (busy) return;
    setDraft(currentText);
    setInternalError(null);
    setSavedCopy(null);
    setOpen(true);
    onEdit?.();
  }

  function cancelEdit(): void {
    if (busy) return;
    setDraft(currentText);
    setInternalError(null);
    setOpen(false);
    onCancel?.();
  }

  async function submitText(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (onSave === undefined || busy) return;
    if (invalid) {
      setInternalError({ message: validation ?? t(locale, "common.required"), conflict: false });
      inputRef.current?.focus();
      return;
    }
    if (!dirty || disabled) return;
    setInternalBusy(true);
    setInternalError(null);
    setSavedCopy(null);
    try {
      const result = await onSave(trimmed);
      if (result.ok) {
        const next = result.value ?? trimmed;
        setCurrentText(next);
        setDraft(next);
        setSavedCopy(result.message);
        setOpen(false);
      } else {
        setInternalError({ message: result.message, conflict: result.conflict === true });
        refocusAfterBusy.current = true;
      }
    } catch {
      setInternalError({ message: t(locale, "common.saveFailed"), conflict: false });
      refocusAfterBusy.current = true;
    } finally {
      setInternalBusy(false);
    }
  }

  async function runCustomSave(): Promise<void> {
    if (onEditorSave === undefined || busy || disabled || saveDisabled) return;
    setInternalBusy(true);
    setInternalError(null);
    setSavedCopy(null);
    try {
      const result = await onEditorSave();
      if (result === undefined) return;
      if (result.ok) {
        setSavedCopy(result.message);
        setOpen(false);
      } else {
        setInternalError({ message: result.message, conflict: result.conflict === true });
        refocusAfterBusy.current = true;
      }
    } catch {
      setInternalError({ message: t(locale, "common.saveFailed"), conflict: false });
      refocusAfterBusy.current = true;
    } finally {
      setInternalBusy(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key !== "Escape" || busy) return;
    event.preventDefault();
    event.stopPropagation();
    cancelEdit();
  }

  const editorApi: SettingsRowEditorApi = {
    close: closeCustom,
    cancel: cancelEdit,
    busy,
  };
  const editorNode = typeof editor === "function" ? editor(editorApi) : editor;
  const editorBoxClass =
    "col-span-full flex flex-col gap-3 rounded-(--radius-control) border border-(--border-subtle) bg-(--surface-recessed) p-3";
  const customFooter = (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={busy || disabled} onClick={cancelEdit}>
        {t(locale, "common.cancel")}
      </Button>
      <Button
        type="button"
        size="sm"
        disabled={busy || disabled || saveDisabled || onEditorSave === undefined}
        status={busy ? "loading" : undefined}
        onClick={() => void runCustomSave()}
      >
        {t(locale, "common.save")}
      </Button>
      {busy ? (
        <span role="status" className="sr-only">
          {t(locale, "common.saving")}
        </span>
      ) : null}
    </div>
  );

  return (
    <div
      data-slot={rowSlot}
      data-setting={dataSetting ?? id}
      data-state={
        dataState ??
        (editing
          ? textError?.conflict || internalError?.conflict
            ? "conflict"
            : "editing"
          : disabled
            ? "disabled"
            : "view")
      }
      className={cn(
        "grid grid-cols-1 gap-3 border-b border-(--border-subtle) py-3.5 last:border-b-0 md:grid-cols-[minmax(180px,240px)_minmax(0,1fr)_auto] md:items-start md:gap-3.5",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-(length:--typo-label-13-size) leading-(--typo-label-13-line) tracking-(--typo-label-13-tracking) font-(weight:--typo-label-13-weight) text-(--text-primary)">{title}</h3>
          {badge}
        </div>
        <p className="text-(length:--typo-label-12-size) leading-(--typo-label-12-line) tracking-(--typo-label-12-tracking) font-(weight:--typo-label-12-weight) text-(--text-muted)">{description}</p>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <span className="sr-only">{valueLabel ?? t(locale, "settingsRow.currentValue")}: </span>
        <div data-slot="settings-row-value" className="min-w-0 text-(length:--typo-copy-13-size) leading-(--typo-copy-13-line) tracking-(--typo-copy-13-tracking) font-(weight:--typo-copy-13-weight) text-(--text-primary)">
          {isCustom || typeof value !== "string" ? value : currentText}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 md:justify-end">
        {action}
        {editable ? (
          <Button
            ref={(node) => {
              editRef.current = node;
              registerEditButton?.(node);
            }}
            data-slot="settings-row-edit"
            type="button"
            variant="outline"
            size="sm"
            className="orbit-capsule mobile:min-h-11 mobile:min-w-11"
            disabled={disabled}
            aria-label={editAriaLabel}
            aria-expanded={editing}
            title={editTitle}
            onClick={editing ? cancelEdit : startEdit}
          >
            {editing ? (collapseLabel ?? t(locale, "settingsRow.collapse")) : t(locale, "settingsRow.edit")}
          </Button>
        ) : null}
        {onRestore !== undefined ? (
          <Button
            data-slot="settings-row-restore"
            type="button"
            variant="ghost"
            size="sm"
            className="orbit-capsule mobile:min-h-11 mobile:min-w-11"
            disabled={disabled || busy || restoreDisabled}
            aria-label={restoreAriaLabel}
            title={restoreTitle}
            onClick={onRestore}
          >
            {restoreLabel ?? t(locale, "settingsRow.restoreDefault")}
          </Button>
        ) : null}
      </div>

      {editing && isCustom ? (
        editorActions && onEditorSave !== undefined ? (
          <form
            ref={(node) => {
              customEditorRef.current = node;
            }}
            data-slot="settings-row-editor"
            className={editorBoxClass}
            onSubmit={(event) => {
              event.preventDefault();
              if (!saveDisabled) void runCustomSave();
            }}
            onKeyDown={handleKeyDown}
            onChange={() => {
              if (internalError !== null) setInternalError(null);
            }}
          >
            {editorNode}
            {customError !== null ? (
              <p id={errorId} role="alert" className="text-xs text-(--tone-danger-fg)">
                {customError}
              </p>
            ) : null}
            {customFooter}
          </form>
        ) : (
          <div
            ref={(node) => {
              customEditorRef.current = node;
            }}
            data-slot="settings-row-editor"
            className={editorBoxClass}
            onKeyDown={handleKeyDown}
            onChange={() => {
              if (internalError !== null) setInternalError(null);
            }}
          >
            {editorNode}
            {customError !== null ? (
              <p id={errorId} role="alert" className="text-xs text-(--tone-danger-fg)">
                {customError}
              </p>
            ) : null}
            {editorActions ? customFooter : null}
          </div>
        )
      ) : null}

      {editing && !isCustom ? (
        <form
          data-slot="settings-row-editor"
          className={editorBoxClass}
          onSubmit={(event) => void submitText(event)}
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
              aria-invalid={textError ? true : undefined}
              aria-describedby={textError ? errorId : undefined}
              onChange={(event) => {
                setDraft(event.target.value);
                setInternalError(null);
              }}
            />
            {textError ? (
              <p id={errorId} role="alert" className="text-xs text-(--tone-danger-fg)">
                {textError.message}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy || disabled} onClick={cancelEdit}>
              {t(locale, "common.cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={textSaveDisabled}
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
      ) : null}

      {!editing && error !== undefined && error !== null && (!isCustom || editorActions) ? (
        <p role="alert" className="col-span-full text-xs text-(--tone-danger-fg)">
          {error}
        </p>
      ) : null}
      {!busy && shownStatus !== null ? (
        <p role="status" className="col-span-full text-xs text-(--tone-success-fg)">
          {shownStatus}
        </p>
      ) : null}
    </div>
  );
}
