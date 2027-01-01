import { useState } from "react";
import { ChevronDown, Plus } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@design-system";
import type { SpaBoot } from "../boot";
import { t, type DictionaryKey, type Locale } from "../../i18n";
import { navigate } from "../router";
import { SPA_POST_FORM_HEADER, SPA_POST_FORM_VALUE } from "../post-form-headers";
import { replaceWorkspaceRef } from "../routes";
import type { WorkspaceSwitcherModel } from "../shell";
import { CreateWorkspaceDialog } from "./CreateWorkspaceDialog";

type BlockedReason = NonNullable<SpaBoot["createWorkspaceBlockedReason"]>;

const BLOCKED_REASON_KEY: Record<BlockedReason, DictionaryKey> = {
  free_slot: "nav.newWorkspaceBlockedFreeSlot",
  flag: "nav.newWorkspaceBlockedFlag",
};

const PLAN_PILL_LABEL_KEYS: Record<string, DictionaryKey> = {
  free: "nav.planFree",
  pro: "nav.planPro",
  unlimited: "nav.planUnlimited",
};

function planPillLabel(locale: Locale, planId: string, fallback: string): string {
  if (!Object.hasOwn(PLAN_PILL_LABEL_KEYS, planId)) return fallback;
  return t(locale, PLAN_PILL_LABEL_KEYS[planId]!);
}

let preferenceAbort: AbortController | null = null;

function persistWorkspacePreference(nextRef: string): void {
  if (typeof fetch !== "function") return;
  try {
    preferenceAbort?.abort();
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    preferenceAbort = controller;
    void Promise.resolve(
      fetch(`/dashboard/${encodeURIComponent(nextRef)}/api/workspace-preference`, {
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        ...(controller === null ? {} : { signal: controller.signal }),
        headers: { [SPA_POST_FORM_HEADER]: SPA_POST_FORM_VALUE },
      }),
    ).catch(() => {});
  } catch {
  }
}

/**
 * Point the page at another workspace and hand the router the new path: either
 * rewrite the current path's workspace segment, or — on a path that names no
 * workspace — open that workspace's repository overview, the dashboard
 * default. Also persists the chosen workspace via a best-effort POST so later
 * `/dashboard` visits return to it. Billing return parameters are dropped so
 * a stale return banner never follows into another workspace. False when a
 * rewrite was asked for and the pathname names no workspace to rewrite.
 */
const BILLING_RETURN_QUERY_KEYS = ["billing", "code", "session_id", "sig"] as const;

export function switchWorkspace(
  nextRef: string,
  target: WorkspaceSwitcherModel["target"] = "replace",
  pathname: string = window.location.pathname,
  search: string = window.location.search,
  hash: string = window.location.hash,
): boolean {
  if (target === "repos") {
    persistWorkspacePreference(nextRef);
    navigate(`/dashboard/${nextRef}/repos`);
    return true;
  }
  const path = replaceWorkspaceRef(pathname, nextRef);
  if (path === null) return false;
  const params = new URLSearchParams(search);
  for (const key of BILLING_RETURN_QUERY_KEYS) params.delete(key);
  const query = params.toString();
  const nextSearch = query === "" ? "" : `?${query}`;
  persistWorkspacePreference(nextRef);
  navigate(`${path}${nextSearch}${hash}`);
  return true;
}

export function WorkspaceSwitcher({
  model,
  boot,
}: {
  model: WorkspaceSwitcherModel | null;
  boot: SpaBoot;
}) {
  const [creating, setCreating] = useState(false);
  if (model === null) return null;
  const locale = boot.locale;
  const current = model.options.find((option) => option.ref === model.currentRef);
  const plan = boot.deploymentMode === "saas" ? model.currentPlan : undefined;
  const currentMembership =
    model.currentRef === null
      ? undefined
      : boot.memberships?.find((m) => m.id === model.currentRef || m.slug === model.currentRef);
  const blockedReason: BlockedReason | null =
    boot.canCreateWorkspace === false ? (boot.createWorkspaceBlockedReason ?? null) : null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            title={current?.name ?? model.label}
            className="h-auto min-h-7 max-md:min-h-11 w-full max-w-full min-w-0 shrink gap-1.5 rounded-md border-(--border-subtle) bg-(--surface-card) px-2 py-1 text-(length:--typo-label-12-size) font-semibold whitespace-normal hover:border-(--border-default)"
          >
            <span
              data-slot="workspace-switcher-name"
              title={current?.name ?? model.label}
              className="min-w-0 flex-1 text-left text-(length:--typo-label-12-size) leading-tight font-semibold break-words"
            >
              {current?.name ?? model.label}
            </span>
            {plan === undefined ? null : (
              <span className="hidden shrink-0 rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) px-1 text-(length:--typo-label-12-size) text-(--tone-accent-fg) sm:inline-flex">
                {planPillLabel(locale, currentMembership?.planId ?? "", plan)}
              </span>
            )}
            <ChevronDown aria-hidden="true" className="shrink-0 opacity-50" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          <DropdownMenuLabel>{model.label}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={model.currentRef ?? ""}
            onValueChange={(ref) => void switchWorkspace(ref, model.target)}
          >
            {model.options.map((option) => {
              const optionMembership =
                boot.deploymentMode === "saas"
                  ? boot.memberships?.find((m) => m.id === option.ref || m.slug === option.ref)
                  : undefined;
              return (
                <DropdownMenuRadioItem key={option.ref} value={option.ref}>
                  <span className="truncate">{option.name}</span>
                  {optionMembership === undefined ? null : (
                    <span
                      data-slot="workspace-plan-pill"
                      className="ml-auto shrink-0 rounded-sm border border-(--tone-accent-border) bg-(--tone-accent-bg) px-1 text-(length:--typo-label-12-size) text-(--tone-accent-fg)"
                    >
                      {planPillLabel(locale, optionMembership.planId, optionMembership.plan)}
                    </span>
                  )}
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={boot.canCreateWorkspace === false} onSelect={() => setCreating(true)}>
            <Plus aria-hidden="true" />
            <span className="flex flex-col">
              <span>{t(locale, "nav.newWorkspace")}</span>
              {blockedReason === null ? null : (
                <span className="text-xs text-muted-foreground">{t(locale, BLOCKED_REASON_KEY[blockedReason])}</span>
              )}
            </span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateWorkspaceDialog boot={boot} open={creating} onOpenChange={setCreating} />
    </>
  );
}
