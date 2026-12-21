import { useState, type SubmitEvent } from "react";
import { ChevronRight } from "lucide-react";
import { Button, CardContent, CardHeader, cn, Input } from "@design-system";
import { quotaMonth, quotaStartsOn } from "../../store/quota-store";
import { isByokRateBps, isRpCeiling, isRpPerCredit } from "../../contracts/rp-limits";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import { PageHeader } from "../components/PageHeader";
import { SectionCard, SectionCardTitle } from "../components/SectionCard";
import { PageNotice } from "../pages/PageNotice";
import {
  AdminWriteError,
  createQuotaVersion,
  previewQuotaVersion,
  readQuotaVersions,
  useLoaded,
  type QuotaCandidate,
  type QuotaImpact,
  type QuotaVersionRow,
  type QuotaVersionsData,
} from "./api";
import { ConsolePath, Screen } from "./screen";

const STATE_COPY = {
  current: "admin.quotaVersions.statusCurrent",
  scheduled: "admin.quotaVersions.statusScheduled",
  past: "admin.quotaVersions.statusHistorical",
} as const satisfies Record<QuotaVersionRow["state"], DictionaryKey>;

const todayDate = (): string => new Date().toISOString().slice(0, 10);
const monthStartDate = (): string => quotaMonth(new Date()).startIso.slice(0, 10);

/**
 * When workspaces already bound to a version adopt the candidate: a version
 * effective at or before the current UTC month's 1st is already covered by
 * the month's binding, so adoption waits for the next UTC month boundary;
 * otherwise the version's first covered month start (quotaStartsOn).
 */
function boundAdoptionDate(effectiveFrom: string, now: Date = new Date()): string {
  const currentMonthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const at = new Date(`${effectiveFrom}T00:00:00.000Z`).getTime();
  if (at <= currentMonthStart) {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 10);
  }
  return quotaStartsOn(effectiveFrom);
}

function wholeNumber(raw: string): number | null {
  return /^\d+$/.test(raw.trim()) && Number(raw) > 0 ? Number(raw) : null;
}

/**
 * The rate the operator types is a decimal fraction of the level weight; the
 * wire carries basis points. The digits convert without floating point, so
 * `0.05`, `.05` and `0.05000` are exactly 500 — a trailing zero is the same
 * rate. A fifth SIGNIFICANT decimal cannot be stored, so it is reported as
 * such instead of being rounded away, and `domain` covers everything else.
 */
function parseRate(raw: string): { bps: number } | { problem: "precision" | "domain" } {
  const text = raw.trim();
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text.startsWith(".") ? `0${text}` : text);
  const fraction = (match?.[2] ?? "").replace(/0+$/, "");
  if (match === null || !/\d/.test(text) || fraction.length > 4) {
    return { problem: fraction.length > 4 ? "precision" : "domain" };
  }
  const bps = Number(match[1] || 0) * 10_000 + Number(fraction.padEnd(4, "0"));
  return isByokRateBps(bps) ? { bps } : { problem: "domain" };
}

/** Basis points back to the decimal the operator reads and types. */
function decimalRate(bps: number): string {
  const fraction = String(bps % 10_000).padStart(4, "0").replace(/0+$/, "");
  return fraction.length === 0 ? String(Math.floor(bps / 10_000)) : `${Math.floor(bps / 10_000)}.${fraction}`;
}

type CeilingDraft = { raw: string; legacyRp: number | null; uncovered: boolean };

type Drafts = {
  effectiveFrom: string;
  quick: string;
  standard: string;
  deep: string;
  rpPerCredit: string;
  byokRate: string;
  notes: string;
  ceilings: Record<string, CeilingDraft>;
};

type Allowance =
  | { kind: "unlimited" }
  | { kind: "credits"; rp: number }
  | { kind: "error"; problem: "whole" | "domain" };

function evaluateAllowance(raw: string, rate: number): Allowance {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: "unlimited" };
  if (!/^\d+$/.test(trimmed)) return { kind: "error", problem: "whole" };
  const credits = Number(trimmed);
  if (!Number.isSafeInteger(credits)) return { kind: "error", problem: "domain" };
  if (credits <= 0) return { kind: "error", problem: "whole" };
  const rp = credits * rate;
  if (!Number.isSafeInteger(rp) || !isRpCeiling(rp)) return { kind: "error", problem: "domain" };
  return { kind: "credits", rp };
}

function isWholeCredits(rp: number, rate: number): boolean {
  return Number.isSafeInteger(rp) && Number.isSafeInteger(rate) && rate > 0 && rp % rate === 0;
}

function seedDrafts(data: QuotaVersionsData): Drafts {
  const current = data.versions.find((row) => row.version === data.judgingVersion);
  const ceilings: Record<string, CeilingDraft> = {};
  for (const plan of data.plans) {
    if (current === undefined) {
      ceilings[plan.id] = { raw: "", legacyRp: null, uncovered: false };
      continue;
    }
    if (!Object.hasOwn(current.monthlyRp, plan.id)) {
      ceilings[plan.id] = { raw: "", legacyRp: null, uncovered: true };
      continue;
    }
    const rp = current.monthlyRp[plan.id] ?? null;
    if (rp === null) {
      ceilings[plan.id] = { raw: "", legacyRp: null, uncovered: false };
      continue;
    }
    ceilings[plan.id] = isWholeCredits(rp, current.rpPerCredit)
      ? { raw: String(rp / current.rpPerCredit), legacyRp: null, uncovered: false }
      : { raw: "", legacyRp: rp, uncovered: false };
  }
  return {
    effectiveFrom: todayDate(),
    quick: String(current?.base.quick ?? ""),
    standard: String(current?.base.default ?? ""),
    deep: String(current?.base.deep ?? ""),
    rpPerCredit: String(current?.rpPerCredit ?? ""),
    byokRate: current === undefined ? "" : decimalRate(current.byokRateBps),
    notes: "",
    ceilings,
  };
}

function candidateOf(drafts: Drafts, data: QuotaVersionsData): QuotaCandidate | null {
  const quick = wholeNumber(drafts.quick);
  const standard = wholeNumber(drafts.standard);
  const deep = wholeNumber(drafts.deep);
  const rpPerCredit = wholeNumber(drafts.rpPerCredit);
  if (quick === null || standard === null || deep === null) return null;
  if (rpPerCredit === null || !isRpPerCredit(rpPerCredit)) return null;
  const rate = parseRate(drafts.byokRate);
  if (!("bps" in rate)) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(drafts.effectiveFrom)) return null;
  const monthlyRp: Record<string, number | null> = {};
  for (const plan of data.plans) {
    const draft = drafts.ceilings[plan.id] ?? { raw: "", legacyRp: null, uncovered: true };
    if (draft.legacyRp !== null) return null;
    if (draft.uncovered && draft.raw.trim().length === 0) return null;
    const allowance = evaluateAllowance(draft.raw, rpPerCredit);
    if (allowance.kind === "error") return null;
    monthlyRp[plan.id] = allowance.kind === "unlimited" ? null : allowance.rp;
  }
  return {
    effectiveFrom: drafts.effectiveFrom,
    base: { quick, default: standard, deep },
    rpPerCredit,
    byokRateBps: rate.bps,
    monthlyRp,
  };
}

export function QuotaVersionsPage({ locale }: { locale: Locale }) {
  const { state, reload } = useLoaded(readQuotaVersions);
  const [openVersionId, setOpenVersionId] = useState<string | null>(null);

  const columns: DataTableColumn<QuotaVersionRow>[] = [
    {
      header: t(locale, "admin.quotaVersions.versionColumn"),
      cell: (row) => {
        const open = row.id === openVersionId;
        return (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="font-medium tabular-nums text-foreground"
            aria-expanded={open}
            aria-controls={open ? `details-${row.id}` : undefined}
            // The name states the action the press performs now: opening while
            // closed, hiding while open, after the foldLabel / hideDetails shape.
            aria-label={t(
              locale,
              open ? "admin.quotaVersions.detailsHideToggle" : "admin.quotaVersions.detailsShowToggle",
              { version: row.version },
            )}
            onClick={() => setOpenVersionId(open ? null : row.id)}
          >
            <ChevronRight aria-hidden="true" className={cn("transition-transform", open && "rotate-90")} />
            v{row.version}
          </Button>
        );
      },
      meta: (row) => row.notes,
    },
    {
      header: t(locale, "admin.quotaVersions.intervalColumn"),
      cell: (row) => (
        <span className="text-sm tabular-nums">
          {row.effectiveFrom.slice(0, 10)} → {row.effectiveTo?.slice(0, 10) ?? "—"}
        </span>
      ),
    },
    {
      header: t(locale, "admin.quotaVersions.statusColumn"),
      cell: (row) => <span className="text-sm">{t(locale, STATE_COPY[row.state])}</span>,
    },
  ];

  return (
    <section className="flex flex-col gap-6">
      <PageHeader
        title={t(locale, "admin.nav.quotaVersions")}
        description={t(locale, "admin.quotaVersions.description")}
        actions={<ConsolePath page="quota-versions" />}
      />
      <Screen
        state={state}
        failed={t(locale, "admin.quotaVersions.loadFailed")}
        onRetry={reload}
        locale={locale}
      >
        {(data) => (
          <div className="flex flex-col gap-6">
            {data.judgingVersion === null ? (
              <PageNotice
                kind="warn"
                message={t(locale, "admin.quotaVersions.noVersion", {
                  plans: data.plans.map((plan) => plan.name).join(", "),
                })}
              />
            ) : data.uncoveredPlanIds.length === 0 ? null : (
              <PageNotice
                kind="error"
                message={t(locale, "admin.quotaVersions.uncoveredPlans", {
                  version: data.judgingVersion,
                  plans: data.uncoveredPlanIds
                    .map((id) => data.plans.find((plan) => plan.id === id)?.name ?? id)
                    .join(", "),
                })}
              />
            )}
            <DataTable
              columns={columns}
              rows={data.versions}
              rowKey={(row) => row.id}
              details={(row) => <QuotaVersionDetails locale={locale} row={row} plans={data.plans} />}
              expandedKey={openVersionId}
            />
            <CreateQuotaVersionForm
              key={data.judgingVersion ?? 0}
              locale={locale}
              data={data}
              onPublished={reload}
            />
          </div>
        )}
      </Screen>
    </section>
  );
}

function QuotaVersionDetails({
  locale,
  row,
  plans,
}: {
  locale: Locale;
  row: QuotaVersionRow;
  plans: QuotaVersionsData["plans"];
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm font-medium">{t(locale, "admin.quotaVersions.detailsTitle")}</p>
      <p className="text-sm tabular-nums">
        {t(locale, "admin.quotaVersions.detailsWeights", {
          quick: row.base.quick,
          standard: row.base.default,
          deep: row.base.deep,
        })}
      </p>
      <p className="text-sm tabular-nums">
        {t(locale, "admin.quotaVersions.detailsRpPerCredit", { value: row.rpPerCredit })}
      </p>
      <p className="text-sm tabular-nums">
        {t(locale, "admin.quotaVersions.detailsByokRate", { rate: decimalRate(row.byokRateBps) })}
      </p>
      <ul className="flex flex-col gap-0.5">
        {plans.map((plan) => {
          // An absent own key — Object.hasOwn, matching the server's coverage
          // test — means this version does not cover the plan at all; an
          // explicit null means covered without a ceiling. A covered plan
          // renders through the unit-bearing ceiling template — either as its
          // number or as the unlimited spelling — while an uncovered plan gets
          // its own unitless sentence.
          const covered = Object.hasOwn(row.monthlyRp, plan.id);
          const rp = covered ? row.monthlyRp[plan.id] : undefined;
          if (rp === undefined) {
            return (
              <li key={plan.id} className="text-sm tabular-nums">
                {t(locale, "admin.quotaVersions.detailsNotCovered", { plan: plan.name })}
              </li>
            );
          }
          if (rp === null) {
            return (
              <li key={plan.id} className="text-sm tabular-nums">
                {t(locale, "admin.quotaVersions.detailsCeilingUnlimited", { plan: plan.name })}
              </li>
            );
          }
          if (!isWholeCredits(rp, row.rpPerCredit)) {
            return (
              <li key={plan.id} className="text-sm tabular-nums">
                {t(locale, "admin.quotaVersions.detailsCeilingUnrepresentable", {
                  plan: plan.name,
                  rp,
                  rate: row.rpPerCredit,
                })}
              </li>
            );
          }
          return (
            <li key={plan.id} className="flex flex-wrap items-baseline gap-x-2 text-sm tabular-nums">
              <span>
                {t(locale, "admin.quotaVersions.detailsCeiling", {
                  plan: plan.name,
                  credits: rp / row.rpPerCredit,
                })}
              </span>
              <span className="text-xs text-muted-foreground">
                {t(locale, "admin.quotaVersions.detailsCeilingRp", { rp })}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function CreateQuotaVersionForm({
  locale,
  data,
  onPublished,
}: {
  locale: Locale;
  data: QuotaVersionsData;
  onPublished: () => void;
}) {
  const [drafts, setDrafts] = useState<Drafts>(() => seedDrafts(data));
  const [preview, setPreview] = useState<{ fingerprint: string; impact: QuotaImpact } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewFailure, setPreviewFailure] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  const patch = (change: Partial<Drafts>) => setDrafts((previous) => ({ ...previous, ...change }));
  const candidate = candidateOf(drafts, data);
  const rate = parseRate(drafts.byokRate);
  const creditRate = wholeNumber(drafts.rpPerCredit);
  const validCreditRate = creditRate !== null && isRpPerCredit(creditRate) ? creditRate : null;
  // A blank field is incomplete, not wrong: only a value the operator actually
  // typed gets a rejection sentence.
  const rateError =
    drafts.byokRate.trim().length === 0 || "bps" in rate
      ? null
      : t(
          locale,
          rate.problem === "precision"
            ? "admin.quotaVersions.byokRatePrecision"
            : "admin.quotaVersions.byokRateDomain",
        );
  const fingerprint = candidate === null ? null : JSON.stringify(candidate);
  const fresh = preview !== null && fingerprint !== null && preview.fingerprint === fingerprint;

  async function runPreview() {
    if (candidate === null) return;
    setPreviewing(true);
    setPreviewFailure(null);
    setNotice(null);
    try {
      const impact = await previewQuotaVersion(candidate);
      setPreview({ fingerprint: JSON.stringify(candidate), impact });
    } catch (error) {
      setPreview(null);
      setPreviewFailure(
        error instanceof AdminWriteError
          ? t(locale, "admin.quotaVersions.previewLoadFailed", { detail: error.message })
          : t(locale, "admin.quotaVersions.previewUnreachable"),
      );
    } finally {
      setPreviewing(false);
    }
  }

  async function publish(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (candidate === null || preview === null || !fresh) return;
    setPublishing(true);
    setNotice(null);
    try {
      const version = await createQuotaVersion(
        candidate,
        drafts.notes.trim().length === 0 ? null : drafts.notes.trim(),
        preview.impact,
      );
      setPreview(null);
      setNotice({
        kind: "success",
        message: t(locale, "admin.quotaVersions.published", { version }),
      });
      onPublished();
    } catch (error) {
      const generic = t(locale, "admin.quotaVersions.publishFailed");
      setNotice({
        kind: "error",
        message:
          error instanceof AdminWriteError
            ? `${generic} ${t(locale, "admin.refusalDetail", { detail: error.message })}`
            : generic,
      });
    } finally {
      setPublishing(false);
    }
  }

  const field = (
    id: string,
    label: string,
    value: string,
    onChange: (next: string) => void,
    extra?: {
      hint?: string;
      error?: string | null;
      inputMode?: "numeric";
      required?: boolean;
    },
  ) => {
    // The same association the runtime form uses: the hint and a rejection are
    // described-by that input, and a rejection marks it invalid.
    const describedBy =
      [
        extra?.hint === undefined ? null : `${id}-hint`,
        extra?.error === undefined || extra.error === null ? null : `${id}-error`,
      ]
        .filter((part): part is string => part !== null)
        .join(" ") || undefined;
    return (
      <div className="flex flex-col gap-1.5" key={id}>
        <label className="text-sm font-medium" htmlFor={id}>
          {label}
        </label>
        <Input
          id={id}
          className="w-32"
          autoComplete="off"
          required={extra?.required ?? true}
          value={value}
          aria-invalid={extra?.error ? true : undefined}
          aria-describedby={describedBy}
          onChange={(event) => onChange(event.target.value)}
          {...(extra?.inputMode === "numeric" ? { type: "number", min: 1, step: 1 } : {})}
        />
        {extra?.hint === undefined ? null : (
          <p className="text-xs text-muted-foreground" id={`${id}-hint`}>
            {extra.hint}
          </p>
        )}
        {extra?.error === undefined || extra.error === null ? null : (
          <p className="text-xs text-destructive" id={`${id}-error`}>
            {extra.error}
          </p>
        )}
      </div>
    );
  };

  return (
    <SectionCard tier="secondary">
      <CardHeader>
        <SectionCardTitle>{t(locale, "admin.quotaVersions.formTitle")}</SectionCardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground">{t(locale, "admin.quotaVersions.formCopy")}</p>
        {notice === null ? null : <PageNotice kind={notice.kind} message={notice.message} />}
        <form className="mt-4 flex flex-col gap-4" onSubmit={(event) => void publish(event)}>
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">{t(locale, "admin.quotaVersions.fieldVersion")}</span>
              <span className="text-sm tabular-nums">v{data.nextVersion}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-sm font-medium" htmlFor="quota-effective-from">
                {t(locale, "admin.quotaVersions.fieldEffectiveFrom")}
              </label>
              <Input
                id="quota-effective-from"
                type="date"
                className="w-44"
                required
                min={monthStartDate()}
                value={drafts.effectiveFrom}
                onChange={(event) => patch({ effectiveFrom: event.target.value })}
              />
              <p className="text-xs text-muted-foreground">
                {t(locale, "admin.quotaVersions.effectiveFromHint")}
              </p>
              <p className="text-xs text-muted-foreground">
                {/^\d{4}-\d{2}-\d{2}$/.test(drafts.effectiveFrom)
                  ? t(locale, "admin.quotaVersions.effectiveFromJudges", {
                      date: boundAdoptionDate(drafts.effectiveFrom),
                    })
                  : null}
              </p>
            </div>
            <div className="flex min-w-60 flex-col gap-1.5">
              <label className="text-sm font-medium" htmlFor="quota-notes">
                {t(locale, "admin.quotaVersions.fieldNotes")}
              </label>
              <Input
                id="quota-notes"
                autoComplete="off"
                placeholder={t(locale, "admin.quotaVersions.notesPlaceholder")}
                value={drafts.notes}
                onChange={(event) => patch({ notes: event.target.value })}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            {field("quota-base-quick", t(locale, "admin.quotaVersions.fieldBaseQuick"), drafts.quick, (next) => patch({ quick: next }), { inputMode: "numeric" })}
            {field("quota-base-standard", t(locale, "admin.quotaVersions.fieldBaseStandard"), drafts.standard, (next) => patch({ standard: next }), { inputMode: "numeric" })}
            {field("quota-base-deep", t(locale, "admin.quotaVersions.fieldBaseDeep"), drafts.deep, (next) => patch({ deep: next }), { inputMode: "numeric" })}
            {field("quota-rp-per-credit", t(locale, "admin.quotaVersions.fieldRpPerCredit"), drafts.rpPerCredit, (next) => patch({ rpPerCredit: next }), { inputMode: "numeric" })}
            {field("quota-byok-rate", t(locale, "admin.quotaVersions.fieldByokRate"), drafts.byokRate, (next) => patch({ byokRate: next }), { hint: t(locale, "admin.quotaVersions.byokRateHint"), error: rateError })}
          </div>
          <div className="flex flex-wrap items-end gap-3">
            {data.plans.map((plan) => {
              const draft = drafts.ceilings[plan.id] ?? { raw: "", legacyRp: null, uncovered: true };
              let error: string | null = null;
              let hint = t(locale, "admin.quotaVersions.monthlyCreditsHint");
              if (draft.uncovered) {
                error = t(locale, "admin.quotaVersions.monthlyCreditsUncovered", { plan: plan.name });
              } else if (draft.legacyRp !== null) {
                error = t(locale, "admin.quotaVersions.monthlyCreditsLegacy", {
                  rp: draft.legacyRp,
                  rate: drafts.rpPerCredit.trim(),
                });
              } else if (validCreditRate !== null) {
                const allowance = evaluateAllowance(draft.raw, validCreditRate);
                if (allowance.kind === "error") {
                  error = t(
                    locale,
                    allowance.problem === "whole"
                      ? "admin.quotaVersions.monthlyCreditsWhole"
                      : "admin.quotaVersions.monthlyCreditsDomain",
                  );
                } else if (allowance.kind === "credits") {
                  hint = t(locale, "admin.quotaVersions.monthlyCreditsDerived", { rp: allowance.rp });
                }
              }
              return field(
                `quota-monthly-${plan.id}`,
                t(locale, "admin.quotaVersions.fieldMonthlyCredits", { plan: plan.name }),
                draft.raw,
                (next) =>
                  patch({
                    ceilings: {
                      ...drafts.ceilings,
                      [plan.id]: { raw: next, legacyRp: null, uncovered: false },
                    },
                  }),
                { hint, error, inputMode: "numeric", required: false },
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={candidate === null || previewing}
              onClick={() => void runPreview()}
            >
              {t(locale, "admin.quotaVersions.previewAction")}
            </Button>
            <Button type="submit" disabled={candidate === null || !fresh || publishing}>
              {t(locale, "admin.quotaVersions.publish")}
            </Button>
          </div>
        </form>
        {previewFailure !== null ? (
          <PageNotice kind="error" message={previewFailure} />
        ) : fresh && preview !== null ? (
          <div className="flex flex-col gap-1">
            <p className="text-sm">
              {preview.impact.count === 0
                ? t(locale, "admin.quotaVersions.previewNone")
                : t(locale, "admin.quotaVersions.previewCount", {
                    count: preview.impact.count,
                    total: preview.impact.total,
                  })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t(locale, "admin.quotaVersions.previewStartsOn", {
                date: boundAdoptionDate(drafts.effectiveFrom),
              })}
            </p>
          </div>
        ) : (
          <PageNotice kind="warn" message={t(locale, "admin.quotaVersions.previewRequired")} />
        )}
      </CardContent>
    </SectionCard>
  );
}
