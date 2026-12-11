import { useEffect, useRef, useState, type ReactNode } from "react";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import {
  Button,
  cn,
  FlowSection,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  ToggleGroup,
  ToggleGroupItem,
} from "@design-system";
import { postJson } from "../api";
import { spaClick } from "../spa-click";
import { apiBase } from "../workspace-base";
import {
  PR_VERDICTS,
  isReviewLevel,
  isReviewTriggerMode,
  type ReviewLevel,
  type ReviewTriggerMode,
} from "./data";
import {
  REVIEW_DEPTH_INHERIT,
  reviewDepthOptions,
  type ReviewDepthChoice,
} from "./SettingsPage";
import { settingsOpOutcome } from "./settings-helpers";
import type { OpNotice } from "./PageNotice";
/**
 * The four policy answers as the server states them — `effective` and
 * `defaults` share this shape. `review_level: null` means "follow the operator
 * default", never "unset".
 */
export type TargetPolicySettings = {
  trigger_mode: ReviewTriggerMode;
  review_level: ReviewLevel | null;
  check_min_score: number;
  check_pass_verdicts: string[];
  check_pass_verdicts_readable: boolean;
  review_drafts: boolean;
  review_enabled: boolean;
};
/**
 * `GET /:ref/api/targets/:targetId`. Named apart from `data.ts`'s
 * `TargetSettingsPayload`, which is the App-settings payload's manage/blocked
 * union — a different wire face with a colliding name.
 */
export const REVIEW_CONFIG_WIRE_KEYS = [
  "trigger_mode",
  "review_level",
  "check_min_score",
  "check_pass_verdicts",
  "review_drafts",
  "review_enabled",
] as const;
export type ReviewConfigWireKey = (typeof REVIEW_CONFIG_WIRE_KEYS)[number];
export type TargetPolicyOverrides = Record<ReviewConfigWireKey, boolean>;
export type RepositorySettingKey = "trigger" | "depth" | "gate" | "drafts" | "paused";

const SETTING_RESTORE_KEYS: Record<RepositorySettingKey, readonly ReviewConfigWireKey[]> = {
  trigger: ["trigger_mode"],
  depth: ["review_level"],
  gate: ["check_min_score", "check_pass_verdicts"],
  drafts: ["review_drafts"],
  paused: ["review_enabled"],
};
export type TargetPolicyPayload = {
  target: {
    target_id: string;
    repo_owner: string | null;
    repo_name: string | null;
    app_name: string | null;
    app_id: number | null;
    app_avatar_url: string | null;
    review_enabled: number;
    follow_workspace_defaults: number;
    review_drafts: 0 | 1;
  };
  effective: TargetPolicySettings;
  defaults: TargetPolicySettings;
  overrides: TargetPolicyOverrides;
};
function isPolicySettings(value: unknown): value is TargetPolicySettings {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    isReviewTriggerMode(row.trigger_mode) &&
    (row.review_level === null || isReviewLevel(row.review_level)) &&
    typeof row.check_min_score === "number" &&
    Array.isArray(row.check_pass_verdicts) &&
    row.check_pass_verdicts.every((verdict) => typeof verdict === "string") &&
    typeof row.check_pass_verdicts_readable === "boolean" &&
    typeof row.review_drafts === "boolean" &&
    typeof row.review_enabled === "boolean"
  );
}
function parsePolicyOverrides(value: unknown): TargetPolicyOverrides | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  if (!REVIEW_CONFIG_WIRE_KEYS.every((key) => typeof row[key] === "boolean")) return null;
  return Object.fromEntries(
    REVIEW_CONFIG_WIRE_KEYS.map((key) => [key, row[key] as boolean]),
  ) as TargetPolicyOverrides;
}
/**
 * The detail read, all-or-nothing: a payload missing `effective` or `defaults`
 * would render a policy nobody stored, so a drifted body is no payload (the
 * `parseTargets` rule). A warm pre-upgrade cache body without `overrides`
 * falls back to the legacy global follow flag. The read itself lives with the page.
 */
export function parseTargetPolicyPayload(data: unknown): TargetPolicyPayload | null {
  if (typeof data !== "object" || data === null) return null;
  const { target, effective, defaults, overrides } = data as Record<string, unknown>;
  if (typeof target !== "object" || target === null) return null;
  const row = target as Record<string, unknown>;
  if (typeof row.target_id !== "string") return null;
  const repoOwner = row.repo_owner;
  const repoName = row.repo_name;
  const appName = row.app_name;
  if (repoOwner !== null && typeof repoOwner !== "string") return null;
  if (repoName !== null && typeof repoName !== "string") return null;
  if (appName !== null && typeof appName !== "string") return null;
  const appId = row.app_id;
  const appAvatarUrl = row.app_avatar_url;
  if (appId !== undefined && appId !== null && typeof appId !== "number") return null;
  if (appAvatarUrl !== undefined && appAvatarUrl !== null && typeof appAvatarUrl !== "string")
    return null;
  if (typeof row.review_enabled !== "number") return null;
  if (typeof row.follow_workspace_defaults !== "number") return null;
  const draftSwitch = row.review_drafts;
  if (draftSwitch !== 0 && draftSwitch !== 1) return null;
  if (!isPolicySettings(effective) || !isPolicySettings(defaults)) return null;
  const parsedOverrides =
    overrides === undefined
      ? (Object.fromEntries(
          REVIEW_CONFIG_WIRE_KEYS.map((key) => [key, row.follow_workspace_defaults !== 1]),
        ) as TargetPolicyOverrides)
      : parsePolicyOverrides(overrides);
  if (parsedOverrides === null) return null;
  return {
    target: {
      target_id: row.target_id,
      repo_owner: repoOwner,
      repo_name: repoName,
      app_name: appName,
      app_id: appId ?? null,
      app_avatar_url: appAvatarUrl ?? null,
      review_enabled: row.review_enabled,
      follow_workspace_defaults: row.follow_workspace_defaults,
      review_drafts: draftSwitch,
    },
    effective,
    defaults,
    overrides: parsedOverrides,
  };
}
const TRIGGER_LABEL_KEYS: Record<ReviewTriggerMode, DictionaryKey> = {
  open: "settings.triggerModeOpen",
  every_push: "settings.triggerModeEveryPush",
  manual: "settings.triggerModeManual",
};
const TRIGGER_HINT_KEYS: Record<ReviewTriggerMode, DictionaryKey> = {
  open: "targets.settings.triggerHintOpen",
  every_push: "targets.settings.triggerHintEveryPush",
  manual: "targets.settings.triggerHintManual",
};
const SETTING_TITLE_KEYS: Record<RepositorySettingKey, DictionaryKey> = {
  trigger: "settings.triggerMode",
  depth: "settings.reviewDepth",
  gate: "settings.reviewGate",
  drafts: "settings.reviewDrafts",
  paused: "settings.pauseReviews",
};
const SETTING_DESC_KEYS: Record<RepositorySettingKey, DictionaryKey> = {
  trigger: "targets.settings.triggerDesc",
  depth: "targets.settings.depthDesc",
  gate: "targets.settings.gateDesc",
  drafts: "targets.settings.draftsDesc",
  paused: "targets.settings.pausedDesc",
};
const SWITCH_CLASS = "size-4 accent-(--tone-accent-solid)";
type ReviewPolicyProps = {
  locale: Locale;
  settings: TargetPolicySettings;
  levelDefault: ReviewLevel | null;
  readOnly: boolean;
  onSave: (fields: Record<string, unknown>) => Promise<void>;
};
export function ReviewTriggerField({
  locale,
  settings,
  readOnly,
  onSave,
}: Pick<ReviewPolicyProps, "locale" | "settings" | "readOnly" | "onSave">) {
  return (
    <div className="w-fit">
      <ToggleGroup
        type="single"
        variant="outline"
        size="sm"
        value={settings.trigger_mode}
        disabled={readOnly}
        onValueChange={(value) => {
          if (value !== "") void onSave({ trigger_mode: value });
        }}
        aria-label={t(locale, "settings.triggerMode")}
      >
        {(Object.keys(TRIGGER_LABEL_KEYS) as ReviewTriggerMode[]).map((mode) => (
          <ToggleGroupItem key={mode} value={mode} title={mode}>
            {t(locale, TRIGGER_LABEL_KEYS[mode])}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );
}
/**
 * The two admission switches — draft PRs and the pause — as the server states
 * them. The pause checkbox is checked when reviews are paused, so it inverts
 * `review_enabled`.
 */
export function ReviewAdmissionFields({
  locale,
  settings,
  readOnly,
  onSave,
}: Pick<ReviewPolicyProps, "locale" | "settings" | "readOnly" | "onSave">) {
  return (
    <>
      <label className="flex w-fit items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          className={SWITCH_CLASS}
          checked={settings.review_drafts}
          disabled={readOnly}
          onChange={(event) => void onSave({ review_drafts: event.target.checked })}
        />
        {t(locale, "settings.reviewDrafts")}
      </label>
      <label className="flex w-fit items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          className={SWITCH_CLASS}
          checked={!settings.review_enabled}
          disabled={readOnly}
          onChange={(event) => void onSave({ review_enabled: !event.target.checked })}
        />
        {t(locale, settings.review_enabled ? "settings.pauseReviews" : "settings.resumeReviews")}
      </label>
    </>
  );
}
export function ReviewDepthField({
  locale,
  settings,
  levelDefault,
  readOnly,
  onSave,
}: Pick<ReviewPolicyProps, "locale" | "settings" | "levelDefault" | "readOnly" | "onSave">) {
  const level: ReviewDepthChoice = settings.review_level ?? REVIEW_DEPTH_INHERIT;
  const levelOptions = reviewDepthOptions(locale, levelDefault ?? "default");
  const levelLabel = t(locale, "settings.reviewDepth");
  return (
    <div className="w-fit max-w-xs">
      <Select
        value={level}
        disabled={readOnly}
        onValueChange={(value) => {
          void onSave({ review_level: value === REVIEW_DEPTH_INHERIT ? null : value });
        }}
      >
        <SelectTrigger aria-label={levelLabel}>
          <SelectValue>
            {levelOptions.find((option) => option.value === level)?.label ?? levelLabel}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {levelOptions.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
/**
 * The gate is the one cluster with a draft (two fields, one button): the score
 * and the verdict set stage locally until the save. The fieldset's visible
 * title is the section heading, so `aria-label` names it instead of a legend.
 */
export function ReviewGateField({
  locale,
  settings,
  readOnly,
  onSave,
}: Pick<ReviewPolicyProps, "locale" | "settings" | "readOnly" | "onSave">) {
  const [score, setScore] = useState(String(settings.check_min_score));
  const [verdicts, setVerdicts] = useState<string[]>([...settings.check_pass_verdicts]);
  const storedVerdicts = settings.check_pass_verdicts.join(",");
  useEffect(() => {
    setScore(String(settings.check_min_score));
    setVerdicts([...settings.check_pass_verdicts]);
  }, [settings.check_min_score, storedVerdicts]);
  function toggleVerdict(verdict: string): void {
    setVerdicts((current) =>
      current.includes(verdict)
        ? current.filter((entry) => entry !== verdict)
        : [...current, verdict],
    );
  }
  return (
    <fieldset className="flex flex-col gap-3" aria-label={t(locale, "settings.reviewGate")}>
      {settings.check_pass_verdicts_readable ? (
        <>
          <label className="flex w-fit flex-col gap-1.5 text-sm font-medium">
            {t(locale, "settings.reviewGateScore")}
            <Input
              type="number"
              min={0}
              max={100}
              step={1}
              className="w-28"
              value={score}
              disabled={readOnly}
              onChange={(event) => setScore(event.target.value)}
            />
          </label>
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">{t(locale, "settings.reviewGateVerdicts")}</span>
            {PR_VERDICTS.map((verdict) => (
              <label key={verdict} className="flex w-fit items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className={SWITCH_CLASS}
                  checked={verdicts.includes(verdict)}
                  disabled={readOnly}
                  onChange={() => toggleVerdict(verdict)}
                />
                {verdict}
              </label>
            ))}
          </div>
          {verdicts.length === 0 ? (
            <p role="status" className="text-sm text-(--tone-warn-fg)">
              {t(locale, "settings.reviewGateFailClosed")}
            </p>
          ) : null}
          <div>
            <Button
              type="button"
              disabled={readOnly || score.trim() === "" || Number.isNaN(Number(score))}
              onClick={() =>
                void onSave({
                  check_min_score: Number(score),
                  check_pass_verdicts: PR_VERDICTS.filter((verdict) => verdicts.includes(verdict)),
                })
              }
            >
              {t(locale, "settings.reviewGateSave")}
            </Button>
          </div>
        </>
      ) : (
        <p role="status" className="text-sm text-(--tone-warn-fg)">
          {t(locale, "settings.reviewGateUnreadable")}
        </p>
      )}
    </fieldset>
  );
}
/**
 * The three policy sections — trigger, depth, gate — shared by the
 * workspace-defaults tab's form.
 */
export function ReviewPolicySections({
  locale,
  settings,
  levelDefault,
  readOnly,
  afterTrigger,
  onSave,
}: ReviewPolicyProps & { afterTrigger?: ReactNode }) {
  return (
    <>
      <FlowSection title={t(locale, "settings.triggerMode")}>
        <ReviewTriggerField
          locale={locale}
          settings={settings}
          readOnly={readOnly}
          onSave={onSave}
        />
        {afterTrigger}
      </FlowSection>
      <FlowSection title={t(locale, "settings.reviewDepth")}>
        <ReviewDepthField
          locale={locale}
          settings={settings}
          levelDefault={levelDefault}
          readOnly={readOnly}
          onSave={onSave}
        />
      </FlowSection>
      <FlowSection title={t(locale, "settings.reviewGate")}>
        <ReviewGateField locale={locale} settings={settings} readOnly={readOnly} onSave={onSave} />
      </FlowSection>
    </>
  );
}
function RepositorySettingRow({
  locale,
  settingKey,
  overridden,
  gateUnreadable,
  readOnly,
  editing,
  error,
  value,
  description,
  registerEditButton,
  onEdit,
  onCancel,
  onRestore,
  children,
}: {
  locale: Locale;
  settingKey: RepositorySettingKey;
  overridden: boolean;
  gateUnreadable: boolean;
  readOnly: boolean;
  editing: boolean;
  error: string | null;
  value: ReactNode;
  description?: string;
  registerEditButton: (node: HTMLButtonElement | null) => void;
  onEdit: () => void;
  onCancel: () => void;
  onRestore: () => void;
  children?: ReactNode;
}) {
  const unreadable = settingKey === "gate" && gateUnreadable;
  const title = t(locale, SETTING_TITLE_KEYS[settingKey]);
  const editLabel = t(locale, "common.edit");
  const collapseLabel = t(locale, "targets.settings.collapse");
  const restoreLabel = t(locale, "targets.settings.restore");
  return (
    <div
      data-slot="repo-config-row"
      data-setting={settingKey}
      data-state={unreadable ? "unreadable" : overridden ? "overridden" : "inherited"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && editing) {
          event.stopPropagation();
          onCancel();
        }
      }}
      className={cn(
        "grid grid-cols-1 gap-3 border-b border-(--border-subtle) px-4 py-4 last:border-b-0 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.3fr)_auto] md:items-center md:gap-4 md:px-6",
        unreadable
          ? "border-l-2 border-l-(--tone-danger-solid)"
          : overridden
            ? "border-l-2 border-l-(--tone-warn-solid)"
            : "",
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-(--text-primary)">{title}</h3>
          {unreadable ? (
            <StatusBadge tone="danger" strength="quiet">
              {t(locale, "targets.settings.unreadableBadge")}
            </StatusBadge>
          ) : null}
          <StatusBadge tone={overridden ? "warn" : "neutral"} strength="quiet">
            {t(locale, overridden ? "targets.settings.overriddenBadge" : "targets.settings.inheritedBadge")}
          </StatusBadge>
        </div>
        <p className="mt-1 text-xs text-(--text-muted)">
          {description ?? t(locale, SETTING_DESC_KEYS[settingKey])}
        </p>
      </div>
      <div className="min-w-0 md:border-l md:border-(--border-subtle) md:pl-4">
        <span className="sr-only">{t(locale, "targets.settings.currentValue")}: </span>
        {value}
      </div>
      <div className="flex flex-col items-start justify-center gap-1.5 md:items-end">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            ref={registerEditButton}
            type="button"
            size="sm"
            variant="outline"
            disabled={readOnly || unreadable}
            title={unreadable ? t(locale, "targets.settings.unreadableLocked") : undefined}
            aria-label={`${editing ? collapseLabel : editLabel}: ${title}`}
            aria-expanded={editing}
            onClick={editing ? onCancel : onEdit}
          >
            {editing ? collapseLabel : editLabel}
          </Button>
          {overridden || unreadable ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={readOnly || unreadable}
              title={unreadable ? t(locale, "targets.settings.unreadableLocked") : undefined}
              aria-label={`${restoreLabel}: ${title}`}
              onClick={onRestore}
            >
              {restoreLabel}
            </Button>
          ) : null}
        </div>
        {unreadable ? (
          <p className="text-xs text-(--tone-danger-fg)">
            {t(locale, "targets.settings.unreadableLocked")}
          </p>
        ) : null}
        {error && !editing ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {children}
    </div>
  );
}

function RepositorySettingEditor({
  locale,
  settingKey,
  settings,
  levelDefault,
  busy,
  overridden,
  error,
  onCancel,
  onSave,
}: {
  locale: Locale;
  settingKey: RepositorySettingKey;
  settings: TargetPolicySettings;
  levelDefault: ReviewLevel | null;
  busy: boolean;
  overridden: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (fields: Record<string, unknown>) => Promise<boolean>;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [trigger, setTrigger] = useState(settings.trigger_mode);
  const [depth, setDepth] = useState<ReviewDepthChoice>(settings.review_level ?? REVIEW_DEPTH_INHERIT);
  const [score, setScore] = useState(String(settings.check_min_score));
  const [verdicts, setVerdicts] = useState<string[]>([...settings.check_pass_verdicts]);
  const [switchOn, setSwitchOn] = useState(
    settingKey === "drafts" ? settings.review_drafts : !settings.review_enabled,
  );
  const [scoreError, setScoreError] = useState(false);

  useEffect(() => {
    containerRef.current
      ?.querySelector<HTMLElement>(
        'input:not([disabled]), button:not([disabled]), [role="combobox"]:not([disabled])',
      )
      ?.focus();
  }, []);

  async function submit(): Promise<void> {
    if (settingKey === "trigger") {
      await onSave({ trigger_mode: trigger });
    } else if (settingKey === "depth") {
      await onSave({ review_level: depth === REVIEW_DEPTH_INHERIT ? null : depth });
    } else if (settingKey === "gate") {
      const raw = score.trim();
      const parsed = Number(raw);
      if (raw === "" || !Number.isInteger(parsed) || parsed < 0 || parsed > 100) {
        setScoreError(true);
        containerRef.current?.querySelector<HTMLInputElement>('input[type="number"]')?.focus();
        return;
      }
      setScoreError(false);
      await onSave({
        check_min_score: parsed,
        check_pass_verdicts: PR_VERDICTS.filter((verdict) => verdicts.includes(verdict)),
      });
    } else if (settingKey === "drafts") {
      await onSave({ review_drafts: switchOn });
    } else {
      await onSave({ review_enabled: !switchOn });
    }
  }

  const levelOptions = reviewDepthOptions(locale, levelDefault ?? "default");
  return (
    <div
      ref={containerRef}
      data-slot="repo-config-editor"
      data-setting={settingKey}
      className="flex flex-col gap-3 rounded-sm border border-(--border-default) bg-(--surface-raised) p-4 md:col-span-3"
    >
      <p className="text-xs text-(--text-muted)">
        {t(locale, overridden ? "targets.settings.editHintOverridden" : "targets.settings.editHintInherited")}
      </p>
      <div className="flex flex-wrap items-center gap-4">
        {settingKey === "trigger" ? (
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={trigger}
            disabled={busy}
            onValueChange={(value) => {
              if (value !== "") setTrigger(value as ReviewTriggerMode);
            }}
            aria-label={t(locale, "settings.triggerMode")}
          >
            {(Object.keys(TRIGGER_LABEL_KEYS) as ReviewTriggerMode[]).map((mode) => (
              <ToggleGroupItem key={mode} value={mode} title={mode}>
                {t(locale, TRIGGER_LABEL_KEYS[mode])}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        ) : null}
        {settingKey === "depth" ? (
          <Select
            value={depth}
            disabled={busy}
            onValueChange={(value) => setDepth(value as ReviewDepthChoice)}
          >
            <SelectTrigger aria-label={t(locale, "settings.reviewDepth")} className="max-w-full">
              <SelectValue>
                {levelOptions.find((option) => option.value === depth)?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {levelOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {settingKey === "gate" ? (
          <>
            <label className="flex w-fit flex-col gap-1.5 text-sm font-medium">
              {t(locale, "settings.reviewGateScore")}
              <Input
                type="number"
                min={0}
                max={100}
                step={1}
                className="w-28"
                value={score}
                disabled={busy}
                aria-invalid={scoreError || undefined}
                aria-describedby={scoreError ? "gate-score-error" : undefined}
                onChange={(event) => {
                  setScore(event.target.value);
                  if (scoreError) setScoreError(false);
                }}
              />
            </label>
            <fieldset className="flex flex-wrap items-center gap-3">
              <legend className="sr-only">{t(locale, "settings.reviewGateVerdicts")}</legend>
              {PR_VERDICTS.map((verdict) => (
                <label key={verdict} className="flex w-fit items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className={SWITCH_CLASS}
                    checked={verdicts.includes(verdict)}
                    disabled={busy}
                    onChange={() =>
                      setVerdicts((current) =>
                        current.includes(verdict)
                          ? current.filter((entry) => entry !== verdict)
                          : [...current, verdict],
                      )
                    }
                  />
                  {verdict}
                </label>
              ))}
            </fieldset>
            {verdicts.length === 0 ? (
              <p role="status" className="w-full text-xs text-(--tone-warn-fg)">
                {t(locale, "settings.reviewGateFailClosed")}
              </p>
            ) : null}
          </>
        ) : null}
        {settingKey === "drafts" || settingKey === "paused" ? (
          <label className="flex w-fit items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              className={SWITCH_CLASS}
              checked={switchOn}
              disabled={busy}
              onChange={(event) => setSwitchOn(event.target.checked)}
            />
            {t(locale, settingKey === "drafts" ? "settings.reviewDrafts" : "settings.pauseReviews")}
          </label>
        ) : null}
      </div>
      {scoreError ? (
        <p id="gate-score-error" role="alert" className="text-xs text-destructive">
          {t(locale, "targets.settings.scoreError")}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" disabled={busy} onClick={() => void submit()}>
          {t(locale, busy ? "common.saving" : "common.save")}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {t(locale, "common.cancel")}
        </Button>
      </div>
    </div>
  );
}

export function TargetSettingsTab({
  locale,
  payload,
  canManage = true,
  onReload,
}: {
  locale: Locale;
  payload: TargetPolicyPayload;
  canManage?: boolean;
  onReload: (options?: { background?: boolean }) => Promise<boolean>;
  onNotice: (notice: OpNotice) => void;
}) {
  const { effective, defaults, overrides } = payload;
  const gateUnreadable = !effective.check_pass_verdicts_readable;
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<RepositorySettingKey | null>(null);
  const [rowError, setRowError] = useState<{ key: RepositorySettingKey; message: string } | null>(null);
  const editButtons = useRef<Partial<Record<RepositorySettingKey, HTMLButtonElement | null>>>({});
  const pendingFocus = useRef<RepositorySettingKey | null>(null);
  const path = `${apiBase()}/api/targets/${encodeURIComponent(payload.target.target_id)}`;
  const defaultsHref = `${apiBase()}/repos/all?tab=settings`;

  useEffect(() => {
    if (busy || pendingFocus.current === null) return;
    const key = pendingFocus.current;
    pendingFocus.current = null;
    const frame = requestAnimationFrame(() => editButtons.current[key]?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editing, payload, busy]);

  const isOverridden = (key: RepositorySettingKey): boolean =>
    SETTING_RESTORE_KEYS[key].some((wireKey) => overrides[wireKey]);
  const overriddenCount = (Object.keys(SETTING_RESTORE_KEYS) as RepositorySettingKey[]).filter(
    isOverridden,
  ).length;
  const inheritedCount = 5 - overriddenCount;
  const summaryTone =
    overriddenCount === 0 ? "success" : overriddenCount === 5 ? "warn" : "accent";

  async function save(
    key: RepositorySettingKey,
    fields: Record<string, unknown>,
  ): Promise<boolean> {
    setBusy(true);
    setRowError(null);
    try {
      const { status, body } = await postJson(path, fields);
      const outcome = settingsOpOutcome(locale, status, body);
      if (outcome.kind === "error") {
        setRowError({ key, message: outcome.message });
        return false;
      }
      pendingFocus.current = key;
      setEditing(null);
      await onReload({ background: true });
      return true;
    } catch {
      setRowError({ key, message: t(locale, "common.saveFailed") });
      return false;
    } finally {
      setBusy(false);
    }
  }

  function closeEditor(key: RepositorySettingKey): void {
    pendingFocus.current = key;
    setRowError(null);
    setEditing(null);
  }

  function currentValue(key: RepositorySettingKey): ReactNode {
    if (key === "trigger") {
      return (
        <>
          <div className="text-sm font-medium text-(--text-primary)">
            {t(locale, TRIGGER_LABEL_KEYS[effective.trigger_mode])}
          </div>
          <span className="mt-0.5 block text-xs text-(--text-muted)">
            {t(locale, TRIGGER_HINT_KEYS[effective.trigger_mode])}
          </span>
        </>
      );
    }
    if (key === "depth") {
      const level: ReviewDepthChoice = effective.review_level ?? REVIEW_DEPTH_INHERIT;
      const option = reviewDepthOptions(locale, defaults.review_level ?? "default").find(
        (entry) => entry.value === level,
      );
      return <div className="text-sm font-medium text-(--text-primary)">{option?.label}</div>;
    }
    if (key === "gate") {
      if (gateUnreadable) {
        return (
          <>
            <div className="text-sm font-semibold text-(--tone-danger-fg)">
              {t(locale, "targets.settings.unreadableValue")}
            </div>
            <span className="mt-0.5 block text-xs text-(--text-muted)">
              {t(locale, "targets.settings.unreadableHint")}
            </span>
          </>
        );
      }
      return (
        <>
          <div className="text-sm font-medium text-(--text-primary)">
            {t(locale, "targets.settings.gateScoreValue", { score: effective.check_min_score })}
          </div>
          <div className="mt-1 flex flex-wrap gap-1">
            {effective.check_pass_verdicts.map((verdict) => (
              <StatusBadge key={verdict} tone="neutral" strength="quiet">
                {verdict}
              </StatusBadge>
            ))}
          </div>
          {effective.check_pass_verdicts.length === 0 ? (
            <p role="status" className="mt-1 text-xs text-(--tone-warn-fg)">
              {t(locale, "settings.reviewGateFailClosed")}
            </p>
          ) : null}
        </>
      );
    }
    const on = key === "drafts" ? effective.review_drafts : !effective.review_enabled;
    const hintKey =
      key === "drafts"
        ? on
          ? "targets.settings.draftsHintOn"
          : "targets.settings.draftsHintOff"
        : on
          ? "targets.settings.pausedHintOn"
          : "targets.settings.pausedHintOff";
    return (
      <>
        <div className="text-sm font-medium text-(--text-primary)">
          {t(locale, on ? "targets.settings.switchOn" : "targets.settings.switchOff")}
        </div>
        <span className="mt-0.5 block text-xs text-(--text-muted)">{t(locale, hintKey)}</span>
      </>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl text-xs text-(--text-muted)">{t(locale, "targets.settings.description")}</p>
        <a
          href={defaultsHref}
          onClick={(event) => spaClick(defaultsHref, event)}
          className="text-xs font-medium text-(--tone-accent-fg) hover:underline"
        >
          {t(locale, "targets.settings.manageShared")}
        </a>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={summaryTone} strength="soft">
          {t(
            locale,
            overriddenCount === 0
              ? "targets.settings.stateAllInherited"
              : overriddenCount === 5
                ? "targets.settings.stateAllOverridden"
                : "targets.settings.statePartial",
          )}
        </StatusBadge>
        <span className="text-xs text-(--text-muted)">
          {t(locale, "targets.settings.summary", {
            inherited: inheritedCount,
            overridden: overriddenCount,
          })}
        </span>
      </div>
      {!canManage ? (
        <div className="rounded-sm border border-(--tone-warn-border) bg-(--tone-warn-bg) px-4 py-3 text-sm text-(--tone-warn-fg)">
          {t(locale, "targets.settings.readOnlyNotice")}
        </div>
      ) : null}
      {gateUnreadable ? (
        <div
          role="status"
          className="rounded-sm border border-(--tone-danger-border) bg-(--tone-danger-bg) px-4 py-3 text-(--tone-danger-fg)"
        >
          <strong className="block text-sm font-semibold">
            {t(locale, "targets.settings.unreadableBannerTitle")}
          </strong>
          <p className="mt-0.5 text-xs">{t(locale, "targets.settings.unreadableBannerBody")}</p>
        </div>
      ) : null}

      <section className="overflow-hidden rounded-md border border-(--border-default) bg-(--surface-card)">
        {(["trigger", "depth", "gate"] as const).map((key) => (
          <RepositorySettingRow
            key={key}
            locale={locale}
            settingKey={key}
            overridden={isOverridden(key)}
            gateUnreadable={gateUnreadable}
            readOnly={busy || !canManage}
            editing={editing === key}
            error={rowError?.key === key ? rowError.message : null}
            value={currentValue(key)}
            registerEditButton={(node) => {
              editButtons.current[key] = node;
            }}
            onEdit={() => {
              setRowError(null);
              setEditing(key);
            }}
            onCancel={() => closeEditor(key)}
            onRestore={() => void save(key, { restore: [...SETTING_RESTORE_KEYS[key]] })}
          >
            {editing === key ? (
              <RepositorySettingEditor
                locale={locale}
                settingKey={key}
                settings={effective}
                levelDefault={defaults.review_level}
                busy={busy}
                overridden={isOverridden(key)}
                error={rowError?.key === key ? rowError.message : null}
                onCancel={() => closeEditor(key)}
                onSave={(fields) => save(key, fields)}
              />
            ) : null}
          </RepositorySettingRow>
        ))}
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-y border-(--border-default) bg-(--surface-shell) px-4 py-3 md:px-6">
          <div>
            <h2 className="text-sm font-semibold text-(--text-primary)">
              {t(locale, "targets.settings.sectionState")}
            </h2>
            <p className="mt-0.5 text-xs text-(--text-muted)">
              {t(locale, "targets.settings.sectionStateHint")}
            </p>
          </div>
        </div>
        {(["drafts", "paused"] as const).map((key) => (
          <RepositorySettingRow
            key={key}
            locale={locale}
            settingKey={key}
            overridden={isOverridden(key)}
            gateUnreadable={false}
            readOnly={busy || !canManage}
            editing={editing === key}
            error={rowError?.key === key ? rowError.message : null}
            value={currentValue(key)}
            description={
              key === "paused" && !effective.review_enabled
                ? t(locale, "targets.settings.pausedHintOn")
                : undefined
            }
            registerEditButton={(node) => {
              editButtons.current[key] = node;
            }}
            onEdit={() => {
              setRowError(null);
              setEditing(key);
            }}
            onCancel={() => closeEditor(key)}
            onRestore={() => void save(key, { restore: [...SETTING_RESTORE_KEYS[key]] })}
          >
            {editing === key ? (
              <RepositorySettingEditor
                locale={locale}
                settingKey={key}
                settings={effective}
                levelDefault={defaults.review_level}
                busy={busy}
                overridden={isOverridden(key)}
                error={rowError?.key === key ? rowError.message : null}
                onCancel={() => closeEditor(key)}
                onSave={(fields) => save(key, fields)}
              />
            ) : null}
          </RepositorySettingRow>
        ))}
      </section>
    </div>
  );
}
