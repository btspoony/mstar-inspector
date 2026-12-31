import { RECONCILE_DEFAULTS, RECONCILE_LIMITS } from "../../src/contracts/reconcile-settings";
import {
  DEFAULT_LLM_PROXY_POLICY,
  LLM_PROXY_POLICY_FIELDS,
  parseLlmProxyPolicy,
} from "../../packages/shared/src/llm-proxy-policy";
import { describe, expect, jest, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window } from "happy-dom";
import { BotsPage } from "../../src/spa/admin/BotsPage";
import { FlagsPage } from "../../src/spa/admin/FlagsPage";
import { RuntimePage } from "../../src/spa/admin/RuntimePage";
import { SupportGrantsPage } from "../../src/spa/admin/SupportGrantsPage";
import { UsagePage } from "../../src/spa/admin/UsagePage";
import { UsersPage } from "../../src/spa/admin/UsersPage";
import { WorkspacesPage, WorkspacesTable } from "../../src/spa/admin/WorkspacesPage";
import { WorkspaceBillingSheet } from "../../src/spa/admin/WorkspaceBillingSheet";
import { WorkspaceCreditGrantDialog } from "../../src/spa/admin/WorkspaceCreditGrantDialog";
import { readWorkspaceBilling, type WorkspaceRow } from "../../src/spa/admin/api";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;

type Sent = { url: string; method: string; body: unknown };
type Respond = (request: Sent) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });


const LIST_KEYS = ["workspaces", "users", "bots"] as const;

/**
 * Fill in the paging envelope a list fixture did not spell out, so tests that
 * care only about rows stay focused; a fixture that sets `pagination` keeps it.
 */
async function withListPagination(response: Response): Promise<Response> {
  if (response.status !== 200) return response;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as Record<string, unknown> | null;
  if (body === null || "pagination" in body) return response;
  const key = LIST_KEYS.find((name) => Array.isArray(body[name]));
  if (key === undefined) return response;
  const total = (body[key] as unknown[]).length;
  return json({ ...body, pagination: { page: 1, limit: 50, total, totalPages: 1 } });
}

type Surface = {
  win: Window;
  container: DomElement;
  sent: Sent[];
  text: () => string;
  click: (node: DomElement | null) => Promise<void>;
  openSelect: (trigger: DomElement | null) => Promise<void>;
  pickOption: (label: string) => Promise<DomElement | null>;
  type: (target: string | DomElement | null, value: string) => Promise<void>;
  close: () => Promise<void>;
};

/**
 * The page-level list search. A card with its own workspace picker renders a
 * search input above it, so the table's one is the last in the document.
 */
function listSearch(surface: Surface): DomElement | null {
  return [...surface.container.querySelectorAll('input[type="search"]')].at(-1) ?? null;
}

function requestedPages(surface: Surface, path: string): string[] {
  return surface.sent
    .filter((request) => request.method === "GET" && request.url.includes(path))
    .map((request) => new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
}

function buttonNamed(surface: Surface, label: string): DomElement | null {
  return [...surface.container.querySelectorAll("button")].find((node) => node.textContent === label) ?? null;
}

async function mount(element: ReactElement, respond: Respond): Promise<Surface> {
  const { win, cleanup } = installDom("http://localhost/_internal_admin");
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: Sent = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    return withListPagination(await respond(request));
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(element));
  await act(async () => {});

  return {
    win,
    container,
    sent,
    text: () => container.textContent ?? "",
    async click(node: DomElement | null) {
      await act(async () => {
        node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
    },
    async openSelect(trigger: DomElement | null) {
      await act(async () => {
        trigger?.dispatchEvent(
          new win.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
        );
        trigger?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
    },
    async pickOption(label: string) {
      const option = [...win.document.querySelectorAll('[role="option"]')].find(
        (node) => node.textContent === label,
      );
      await act(async () => {
        option?.dispatchEvent(
          new win.PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
        );
        option?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
      return option ?? null;
    },
    async type(target: string | DomElement | null, value: string) {
      const input =
        typeof target === "string"
          ? (container.querySelector(target) ?? win.document.querySelector(target))
          : target;
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, value);
        input?.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
      await act(async () => {});
    },
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

async function flagsScreen(respond: Respond, locale: "en" | "zh_CN" = "en"): Promise<Surface> {
  return mount(createElement(FlagsPage, { locale }), respond);
}

const DURATION_REPORT = {
  window: { days: 30, startMs: 0, endMs: 1 },
  sampleSize: 0,
  total: null,
  phases: { queueWait: null, execution: null, publication: null },
  excluded: { "check-open-at-settle": 0, "no-settlement-record": 0, "no-boundary": 0, unsettled: 0, "pre-prepare": 0 },
  cutoff: null,
};

async function runtimeScreen(
  respond: Respond,
  locale: "en" | "zh_CN" = "en",
  report: unknown = DURATION_REPORT,
): Promise<Surface> {
  return mount(createElement(RuntimePage, { locale }), (request) =>
    request.url.startsWith("/_internal_admin/api/runtime/duration-report")
      ? json(report)
      : respond(request),
  );
}

async function workspacesScreen(respond: Respond, locale: "en" | "zh_CN" = "en"): Promise<Surface> {
  return mount(createElement(WorkspacesPage, { locale }), respond);
}

async function botsScreen(respond: Respond, locale: "en" | "zh_CN" = "en"): Promise<Surface> {
  return mount(createElement(BotsPage, { locale }), respond);
}

async function usersScreen(respond: Respond, locale: "en" | "zh_CN" = "en"): Promise<Surface> {
  return mount(createElement(UsersPage, { locale }), respond);
}

async function supportScreen(respond: Respond, locale: "en" | "zh_CN" = "en"): Promise<Surface> {
  return mount(createElement(SupportGrantsPage, { locale }), respond);
}

async function usageScreen(respond: Respond, locale: "en" | "zh_CN" = "en"): Promise<Surface> {
  return mount(createElement(UsagePage, { locale }), respond);
}

const never = () => new Promise<Response>(() => {});
const failed = () => new Response("boom", { status: 500 });

type Gate = { promise: Promise<Response>; resolve: (value: Response) => void };

function rowContaining(surface: Surface, needle: string): DomElement | null {
  return [...surface.container.querySelectorAll("tr")].find((row) => row.textContent?.includes(needle)) ?? null;
}

/** The rows a server-side `q` would answer with, so fixtures mirror the API. */
function serverFiltered<T>(
  rows: readonly T[],
  request: Sent,
  fields: (row: T) => Array<string | null>,
): T[] {
  const q = (new URL(request.url, "http://localhost").searchParams.get("q") ?? "").trim().toLowerCase();
  if (q === "") return [...rows];
  return rows.filter((row) =>
    fields(row).some((field) => (field ?? "").toLowerCase().includes(q)),
  );
}

const FLAGS = [
  { key: "review_global", enabled: true },
  { key: "signup_open", enabled: true },
  { key: "workspace_creation_open", enabled: false },
  { key: "billing_checkout_open", enabled: true },
];

function seatsCell(surface: Surface, needle: string): string {
  const cells = rowContaining(surface, needle)?.querySelectorAll("td") ?? [];
  return cells[3]?.textContent ?? "";
}

const WORKSPACES = [
  {
    id: "ws_1",
    name: "Acme",
    slug: "acme",
    ownerLogin: "octocat",
    memberCount: 3,
    pendingInviteCount: 1,
    planId: "free",
    planName: "Free",
    includedMembers: 5,
    createdAt: "2026-10-02T09:00:00.000Z",
  },
  {
    id: "ws_2",
    name: "Guild",
    slug: "guild",
    ownerLogin: null,
    memberCount: 5,
    pendingInviteCount: 0,
    planId: "unlimited",
    planName: "Unlimited",
    includedMembers: null,
    createdAt: "2026-09-18T09:00:00.000Z",
  },
];

const BOTS = [
  {
    botId: "bot-1",
    name: "mstar-inspector",
    githubAppId: 4803300,
    workspaceId: "ws_1",
    workspaceName: "Acme",
    isOfficial: true,
    scope: "shared",
    sharedAt: "2026-11-15T12:03:00.000Z",
    botScope: "shared",
    botSharedAt: null,
    installationCount: 2,
    liveTargetCount: 5,
  },
  {
    botId: "bot-2",
    name: "team-a-reviewer",
    githubAppId: 4803422,
    workspaceId: "ws_2",
    workspaceName: "Guild",
    isOfficial: false,
    scope: "owned",
    sharedAt: null,
    botScope: "owned",
    botSharedAt: null,
    installationCount: 0,
    liveTargetCount: 0,
  },
  {
    botId: "bot-3",
    name: "acme-bot",
    githubAppId: 4803550,
    workspaceId: "ws_1",
    workspaceName: "Acme",
    isOfficial: true,
    scope: "owned",
    sharedAt: null,
    botScope: "owned",
    botSharedAt: null,
    installationCount: 1,
    liveTargetCount: 2,
  },
];

const USERS = [
  {
    login: "octocat",
    createdAt: "2026-08-26T09:00:00.000Z",
    workspaceCount: 2,
    activeGrantCount: 0,
    isOperator: true,
  },
  {
    login: "ops",
    createdAt: "2026-08-30T09:00:00.000Z",
    workspaceCount: 1,
    activeGrantCount: 2,
    isOperator: false,
  },
  { login: "yuki", createdAt: "2026-09-18T09:00:00.000Z", workspaceCount: 1, activeGrantCount: 0, isOperator: false },
];

const GRANT = {
  id: "g1",
  workspace_id: "ws_1",
  workspace_name: "Acme",
  operator_login: "ops",
  reason: "incident 42",
  granted_by: "octocat",
  created_at: "2026-10-25T09:00:00.000Z",
  expires_at: "2026-10-26T09:00:00.000Z",
};

const GRANT2 = { ...GRANT, id: "g2", operator_login: "yuki", reason: "incident 43" };

describe("Flags screen", () => {
  test("loading renders the table skeleton", async () => {
    const surface = await flagsScreen(never);
    expect(surface.container.querySelector('[data-slot="page-skeleton"]')).not.toBeNull();
    await surface.close();
  });

  test("a failed read renders the error with a retry that reloads", async () => {
    let failing = true;
    const surface = await flagsScreen(() => (failing ? failed() : json({ flags: FLAGS })));
    expect(surface.container.querySelector('[data-slot="error-state"]')?.textContent).toContain(
      "Could not load the server flags.",
    );

    failing = false;
    await surface.click(surface.container.querySelector('[data-slot="error-state"] button'));
    expect(surface.text()).toContain("review_global");
    await surface.close();
  });

  test("an empty list renders the empty state", async () => {
    const surface = await flagsScreen(() => json({ flags: [] }));
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No flags");
    await surface.close();
  });

  test("rows show each flag, its effect and its state as ON/OFF", async () => {
    const surface = await flagsScreen(() => json({ flags: FLAGS }));
    expect(surface.text()).toContain("review_global");
    expect(surface.text()).toContain("signup_open");
    expect(surface.text()).toContain("workspace_creation_open");
    expect(surface.text()).toContain("billing_checkout_open");
    expect(surface.text()).toContain("New subscription checkout is closed.");
    expect(surface.text()).toContain("Queued work is not cancelled.");
    expect(rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]')?.textContent).toBe("ON");
    expect(
      rowContaining(surface, "workspace_creation_open")?.querySelector('[data-slot="toggle"]')?.textContent,
    ).toBe("OFF");
    await surface.close();
  });

  test("a toggle asks first: control click opens the dialog without a request", async () => {
    const surface = await flagsScreen(() => json({ flags: FLAGS }));
    const toggle = rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null;
    await surface.click(toggle);

    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    const dialog = surface.win.document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("Turn review_global from ON to OFF?");
    expect(dialog?.textContent).toContain("No new review is enqueued.");
    await surface.close();
  });

  test("confirm fires exactly one PATCH with {key, enabled} and shows ON/OFF plus saved", async () => {
    const surface = await flagsScreen((request) =>
      request.method === "PATCH" ? json({ key: "review_global", enabled: false }) : json({ flags: FLAGS }),
    );
    const toggle = rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null;
    await surface.click(toggle);
    const confirm = [...surface.win.document.querySelectorAll("button")].find(
      (node) => node.textContent === "Confirm",
    );
    await surface.click(confirm as unknown as DomElement);

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe("/_internal_admin/api/flags");
    expect(patches[0]?.body).toEqual({ key: "review_global", enabled: false });
    const row = rowContaining(surface, "review_global");
    expect(row?.querySelector('[data-slot="toggle"]')?.textContent).toBe("OFF");
    expect(row?.textContent).toContain("Saved.");
    await surface.close();
  });

  test("the Saved. note clears itself 3s after the write lands", async () => {
    jest.useFakeTimers();
    const surface = await flagsScreen((request) =>
      request.method === "PATCH" ? json({ key: "review_global", enabled: false }) : json({ flags: FLAGS }),
    );
    try {
      await surface.click(rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null);
      await surface.click(
        [...surface.win.document.querySelectorAll("button")].find(
          (node) => node.textContent === "Confirm",
        ) as unknown as DomElement,
      );
      expect(rowContaining(surface, "review_global")?.textContent).toContain("Saved.");

      await act(async () => {
        jest.advanceTimersByTime(2999);
      });
      expect(rowContaining(surface, "review_global")?.textContent).toContain("Saved.");

      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(rowContaining(surface, "review_global")?.textContent).not.toContain("Saved.");
    } finally {
      jest.useRealTimers();
      await surface.close();
    }
  });

  test("unmounting the screen cancels the note's pending auto-clear", async () => {
    jest.useFakeTimers();
    const surface = await flagsScreen((request) =>
      request.method === "PATCH" ? json({ key: "review_global", enabled: false }) : json({ flags: FLAGS }),
    );
    try {
      await surface.click(rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null);
      await surface.click(
        [...surface.win.document.querySelectorAll("button")].find(
          (node) => node.textContent === "Confirm",
        ) as unknown as DomElement,
      );
      const armed = jest.getTimerCount();
      await surface.close();
      expect(jest.getTimerCount()).toBe(armed - 1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("the confirmation dialog opens with focus on Cancel, never Confirm", async () => {
    const surface = await flagsScreen(() => json({ flags: FLAGS }));
    try {
      await surface.click(rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null);
      const dialog = surface.win.document.querySelector('[role="alertdialog"]');
      const focused = surface.win.document.activeElement;
      expect(focused?.textContent).toBe("Cancel");
      expect(focused !== null && dialog?.contains(focused)).toBe(true);
    } finally {
      await surface.close();
    }
  });

  test("a non-AdminWriteError failure names the flag, not a literal {flag}", async () => {
    const surface = await flagsScreen((request) => {
      if (request.method === "PATCH") throw new Error("network down");
      return json({ flags: FLAGS });
    });
    const toggle = rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null;
    await surface.click(toggle);
    const confirm = [...surface.win.document.querySelectorAll("button")].find(
      (node) => node.textContent === "Confirm",
    );
    await surface.click(confirm as unknown as DomElement);

    const alert = surface.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not change review_global.");
    expect(alert?.textContent).not.toContain("{flag}");
    await surface.close();
  });

  test("Escape closes the dialog without a write", async () => {
    const surface = await flagsScreen(() => json({ flags: FLAGS }));
    const toggle = rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null;
    await surface.click(toggle);
    expect(surface.win.document.querySelector('[role="alertdialog"]')).not.toBeNull();

    await act(async () => {
      surface.win.document.dispatchEvent(new surface.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => {});
    expect(surface.win.document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    await surface.close();
  });

  test("a zh_CN render shows Chinese copy and ON/OFF state", async () => {
    const surface = await flagsScreen(() => json({ flags: FLAGS }), "zh_CN");
    expect(surface.text()).toContain("服务器开关");
    expect(surface.text()).toContain("关闭时的影响");
    expect(surface.text()).not.toContain("Effect when off");
    expect(surface.text()).toContain("新的订阅结账已关闭。");
    const toggle = rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]') ?? null;
    await surface.click(toggle);
    const dialog = surface.win.document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("将 review_global 从 ON 切换为 OFF？");
    expect(rowContaining(surface, "review_global")?.querySelector('[data-slot="toggle"]')?.textContent).toBe("ON");
    await surface.close();
  });
});

describe("Runtime screen", () => {
  const CHECK_BUDGETS = {
    terminalizeMs: 10_000,
    updateMs: 5_000,
    terminalizeMin: 1_000,
    terminalizeMax: 30_000,
    updateMin: 500,
    updateMax: 15_000,
    degraded: false,
  };
  const COMMENT_CLAIM = {
    retryMs: 300_000,
    maxAttempts: 3,
    outboxCap: 20,
    retryMin: 30_000,
    retryMax: 3_600_000,
    attemptsMin: 1,
    attemptsMax: 10,
    outboxMin: 1,
    outboxMax: 100,
    degraded: false,
  };
  const RUNTIME = {
    concurrency: 24,
    min: 1,
    max: 256,
    degraded: false,
    checkBudgets: CHECK_BUDGETS,
    commentClaim: COMMENT_CLAIM,
  };

  test("reconciler fields save all settings and show persisted overrides after remount", async () => {
    let values = { ...RECONCILE_DEFAULTS };
    const respond: Respond = (request) => {
      if (request.method === "PATCH") {
        values = (request.body as { reconcile: typeof values }).reconcile;
        return json({ reconcile: values });
      }
      return json({ ...RUNTIME, reconcile: { values, limits: RECONCILE_LIMITS, degraded: false } });
    };
    const surface = await runtimeScreen(respond);
    expect((surface.container.querySelector("#reconcile-checkSelectLimit") as unknown as HTMLInputElement).value).toBe(String(RECONCILE_DEFAULTS.checkSelectLimit));
    await surface.type("#reconcile-checkSelectLimit", "1");
    await surface.click(surface.container.querySelector("#reconcile-checkSelectLimit")!.closest("form")!.querySelector('button[type="submit"]'));
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { reconcile: { ...RECONCILE_DEFAULTS, checkSelectLimit: 1 } } },
    ]);
    await surface.close();
    const refreshed = await runtimeScreen(respond);
    expect((refreshed.container.querySelector("#reconcile-checkSelectLimit") as unknown as HTMLInputElement).value).toBe("1");
    await refreshed.close();
  });

  const SWEEP_LIMITS = {
    failureThreshold: { min: 1, max: 10_000 },
    windowHours: { min: 1, max: 168 },
    webhookTimeoutMs: { min: 100, max: 15_000 },
    retentionDays: { min: 1, max: 365 },
    retentionCap: { min: 1, max: 500 },
    inviteLapseCap: { min: 1, max: 500 },
    pullRequestRetentionDays: { min: 1, max: 365 },
    pullRequestRetentionCap: { min: 1, max: 500 },
    inflightPruneCap: { min: 1, max: 500 },
    attemptLogRetentionDays: { min: 1, max: 365 },
    gateSecretsRetentionCap: { min: 1, max: 500 },
  };
  const SWEEP_STORED = {
    failureThreshold: 7,
    windowHours: 48,
    webhookTimeoutMs: 3_000,
    retentionDays: 30,
    retentionCap: 200,
    inviteLapseCap: 100,
    pullRequestRetentionDays: 60,
    pullRequestRetentionCap: 250,
    inflightPruneCap: 75,
    attemptLogRetentionDays: 30,
    gateSecretsRetentionCap: 500,
  };
  const sweepInput = (surface: Surface, field: string) =>
    surface.container.querySelector(`#sweep-${field}`) as unknown as HTMLInputElement;
  const sweepCard = (surface: Surface) => surface.container.querySelector("#sweep-windowHours")!.closest("form")!.parentElement!;

  test("an invalid sweep row keeps the valid stored values and marks only the invalid field", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ sweep: (request.body as { sweep: unknown }).sweep })
        : json({ ...RUNTIME, sweep: { values: SWEEP_STORED, limits: SWEEP_LIMITS, degraded: true, invalid: ["retentionDays"] } }),
    );
    expect(sweepInput(surface, "windowHours").value).toBe("48");
    expect(sweepInput(surface, "retentionCap").value).toBe("200");
    expect(sweepInput(surface, "inviteLapseCap").value).toBe("100");
    expect(sweepInput(surface, "inflightPruneCap").value).toBe("75");
    expect(sweepInput(surface, "retentionDays").value).toBe("");
    expect(sweepInput(surface, "retentionDays").getAttribute("aria-invalid")).toBe("true");
    expect(sweepInput(surface, "windowHours").getAttribute("aria-invalid")).toBeNull();
    const card = sweepCard(surface);
    expect(card.textContent).toContain("Stored value invalid for: Webhook retention (days).");
    expect(card.textContent).not.toContain("Retry");

    await surface.type("#sweep-retentionDays", "45");
    await surface.click(card.querySelector('button[type="submit"]'));
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { sweep: { ...SWEEP_STORED, retentionDays: 45 } } },
    ]);
    expect(sweepInput(surface, "retentionDays").getAttribute("aria-invalid")).toBeNull();
    expect(sweepCard(surface).textContent).not.toContain("Stored value invalid");
    await surface.close();
  });

  test("an unreadable sweep settings read blanks every field and offers Retry", async () => {
    const surface = await runtimeScreen(() =>
      json({ ...RUNTIME, sweep: { values: SWEEP_STORED, limits: SWEEP_LIMITS, degraded: true, invalid: [] } }),
    );
    for (const field of Object.keys(SWEEP_STORED)) expect(sweepInput(surface, field).value).toBe("");
    const card = sweepCard(surface);
    expect(card.textContent).toContain("Some sweep settings could not be read.");
    expect([...card.querySelectorAll("button")].some((button) => button.textContent === "Retry")).toBe(true);
    await surface.close();
  });

  test("a failed read renders the error with a retry that reloads", async () => {
    let failing = true;
    const surface = await runtimeScreen(() => (failing ? failed() : json(RUNTIME)));
    expect(surface.container.querySelector('[data-slot="error-state"]')?.textContent).toContain(
      "Could not load the runtime parameters.",
    );

    failing = false;
    await surface.click(surface.container.querySelector('[data-slot="error-state"] button'));
    expect(surface.text()).toContain("Effective on the next review: 24.");
    await surface.close();
  });

  test("the field shows the stored cap and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH" ? json({ concurrency: 40 }) : json(RUNTIME),
    );
    const input = surface.container.querySelector("#system-concurrency") as unknown as HTMLInputElement;
    expect(input.value).toBe("24");

    await surface.type("#system-concurrency", "40");
    await surface.click(surface.container.querySelector('button[type="submit"]'));

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { concurrency: 40 } },
    ]);
    expect((surface.container.querySelector("#system-concurrency") as unknown as HTMLInputElement).value).toBe(
      "40",
    );
    expect(
      surface.sent.filter(
        (request) => request.method === "GET" && request.url === "/_internal_admin/api/runtime",
      ),
    ).toHaveLength(1);
    expect(surface.text()).toContain("Saved.");
    await surface.close();
  });

  test("a refusal reports the generic failure plus the server's detail", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? new Response(JSON.stringify({ error: "body must be { concurrency: <integer in 1..256> }" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          })
        : json(RUNTIME),
    );
    await surface.type("#system-concurrency", "20");
    await surface.click(surface.container.querySelector('button[type="submit"]'));

    expect(surface.text()).toContain("Could not change the system concurrency.");
    expect(surface.text()).toContain("body must be { concurrency: <integer in 1..256> }");
    expect(surface.text()).toContain("Effective on the next review: 24.");
    await surface.close();
  });

  test("a degraded read warns instead of presenting the fallback as the stored cap", async () => {
    let degraded = true;
    const surface = await runtimeScreen(() =>
      json({ concurrency: 1, min: 1, max: 256, degraded, checkBudgets: CHECK_BUDGETS }),
    );
    expect(surface.text()).toContain(
      "The stored system concurrency could not be read, so every workspace is running one review at a time. Entering a value in range saves a new one, and retrying the read re-checks the stored row.",
    );
    const input = surface.container.querySelector("#system-concurrency") as unknown as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("");
    expect(surface.text()).not.toContain("Effective on the next review: 1.");

    degraded = false;
    const retry = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    );
    expect(retry).toBeDefined();
    await surface.click(retry!);
    expect(surface.text()).toContain("Effective on the next review: 1.");
    expect(surface.text()).not.toContain("could not be read");
    await surface.close();
  });

  test("a typed value repairs a degraded read; an empty submit writes nothing", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ concurrency: 41 })
        : json({ concurrency: 1, min: 1, max: 256, degraded: true, checkBudgets: CHECK_BUDGETS }),
    );
    expect(surface.text()).toContain("could not be read");
    expect(
      (surface.container.querySelector('button[type="submit"]') as unknown as HTMLButtonElement).disabled,
    ).toBe(false);

    const form = surface.container.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([]);

    await surface.type("#system-concurrency", "41");
    await surface.click(surface.container.querySelector('button[type="submit"]'));
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { concurrency: 41 } },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(surface.text()).toContain("Effective on the next review: 41.");
    await surface.close();
  });

  test("an older server without checkBudgets still renders the concurrency card", async () => {
    const surface = await runtimeScreen(() =>
      json({ concurrency: 24, min: 1, max: 256, degraded: false }),
    );
    expect(surface.text()).toContain("Effective on the next review: 24.");
    expect(surface.container.querySelector("#check-terminalize-budget")).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });

  const PRO_APP_LIMIT = { value: 5, min: 1, max: 100, degraded: false };

  test("the Pro App cap field shows the stored value and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH" ? json({ proAppLimit: 8 }) : json({ ...RUNTIME, proAppLimit: PRO_APP_LIMIT }),
    );
    const input = surface.container.querySelector("#pro-app-limit") as unknown as HTMLInputElement;
    expect(input.value).toBe("5");
    expect(surface.text()).toContain("Effective for new Apps: 5.");

    await surface.type("#pro-app-limit", "8");
    await surface.click(
      surface.container.querySelector("#pro-app-limit")!.closest("form")!.querySelector('button[type="submit"]'),
    );

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { proAppLimit: 8 } },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(surface.text()).toContain("Effective for new Apps: 8.");
    await surface.close();
  });

  test("a refused Pro App cap shows the server's detail and keeps the stored value", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ error: "pro_app_limit must be an integer in 1..100" }, 400)
        : json({ ...RUNTIME, proAppLimit: PRO_APP_LIMIT }),
    );
    await surface.type("#pro-app-limit", "101");
    const form = surface.container.querySelector("#pro-app-limit")!.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(surface.text()).toContain("Could not change the Pro App cap.");
    expect(surface.text()).toContain("pro_app_limit must be an integer in 1..100");
    expect(surface.text()).toContain("Effective for new Apps: 5.");
    await surface.close();
  });

  const FREE_SHARED_BOT_ALLOWED = { value: true, degraded: false };
  const FREE_SHARED_BOT_MIN_AGE = { value: 30, min: 0, max: 3650, degraded: false };

  test("the Free shared bot switch shows the stored value and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ freeSharedBotAllowed: false })
        : json({ ...RUNTIME, freeSharedBotAllowed: FREE_SHARED_BOT_ALLOWED }),
    );
    expect(
      surface.container.querySelector('[data-free-shared-bot-allowed="current"]')?.textContent,
    ).toBe("On — Free workspaces may use the shared bot");
    await surface.click(surface.container.querySelector("#free-shared-bot-allowed"));

    await surface.click(
      surface.container.querySelector("#free-shared-bot-allowed")!.closest("form")!.querySelector('button[type="submit"]'),
    );

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { freeSharedBotAllowed: false } },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(
      surface.container.querySelector('[data-free-shared-bot-allowed="current"]')?.textContent,
    ).toBe("Off — Free workspaces cannot use the shared bot");
    await surface.close();
  });

  test("a refused Free shared bot switch shows the server's detail and keeps the stored value", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ error: "free_shared_bot_allowed must be a boolean" }, 400)
        : json({ ...RUNTIME, freeSharedBotAllowed: FREE_SHARED_BOT_ALLOWED }),
    );
    const toggle = surface.container.querySelector("#free-shared-bot-allowed")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await surface.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    const form = toggle.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(surface.text()).toContain("Could not change the Free shared bot switch.");
    expect(surface.text()).toContain("free_shared_bot_allowed must be a boolean");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(
      surface.container.querySelector('[data-free-shared-bot-allowed="current"]')?.textContent,
    ).toBe("On — Free workspaces may use the shared bot");
    await surface.close();
  });

  const LLM_PROXY_ENABLED = { value: false, degraded: false };

  test("the LLM proxy switch shows the stored value and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ llmProxyEnabled: true })
        : json({ ...RUNTIME, llmProxyEnabled: LLM_PROXY_ENABLED }),
    );
    expect(
      surface.container.querySelector('[data-llm-proxy-enabled="current"]')?.textContent,
    ).toBe("Off — Reviews use provider keys directly");
    await surface.click(surface.container.querySelector("#llm-proxy-enabled"));

    await surface.click(
      surface.container.querySelector("#llm-proxy-enabled")!.closest("form")!.querySelector('button[type="submit"]'),
    );

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { llmProxyEnabled: true } },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(
      surface.container.querySelector('[data-llm-proxy-enabled="current"]')?.textContent,
    ).toBe("On — Reviews use the platform LLM proxy");
    await surface.close();
  });

  test("a refused LLM proxy switch shows the server's detail and keeps the stored value", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ error: "llm_proxy_enabled must be a boolean" }, 400)
        : json({ ...RUNTIME, llmProxyEnabled: LLM_PROXY_ENABLED }),
    );
    const toggle = surface.container.querySelector("#llm-proxy-enabled")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    await surface.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const form = toggle.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(surface.text()).toContain("Could not change the LLM proxy switch.");
    expect(surface.text()).toContain("llm_proxy_enabled must be a boolean");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(
      surface.container.querySelector('[data-llm-proxy-enabled="current"]')?.textContent,
    ).toBe("Off — Reviews use provider keys directly");
    await surface.close();
  });

  const LLM_PROXY_POLICY = {
    value: DEFAULT_LLM_PROXY_POLICY,
    bounds: LLM_PROXY_POLICY_FIELDS,
    degraded: false,
  };

  test("the LLM proxy policy renders 17 bounded inputs and one save PATCHes the full policy", async () => {
    let storedPolicy = DEFAULT_LLM_PROXY_POLICY;
    const surface = await runtimeScreen((request) => {
      if (request.method === "PATCH") {
        const body = request.body;
        const parsed =
          typeof body === "object" && body !== null && "llmProxyPolicy" in body
            ? parseLlmProxyPolicy(body.llmProxyPolicy)
            : null;
        if (parsed?.ok) storedPolicy = parsed.policy;
        return json({ llmProxyPolicy: storedPolicy });
      }
      return json({
        ...RUNTIME,
        llmProxyPolicy: { value: storedPolicy, bounds: LLM_PROXY_POLICY_FIELDS, degraded: false },
      });
    });
    const form = surface.container.querySelector("#llm-proxy-policy")!;
    expect(form).not.toBeNull();
    const inputs = [...form.querySelectorAll('input[type="number"]')];
    expect(inputs).toHaveLength(17);
    for (const bound of LLM_PROXY_POLICY_FIELDS) {
      const input = form.querySelector(
        `#llm-proxy-policy-${bound.key}`,
      ) as unknown as HTMLInputElement;
      expect(input, bound.key).not.toBeNull();
      expect(input.getAttribute("min"), bound.key).toBe(String(bound.min));
      expect(input.getAttribute("max"), bound.key).toBe(String(bound.max));
      expect(input.getAttribute("step"), bound.key).toBe("1");
      expect(input.value, bound.key).toBe(String(DEFAULT_LLM_PROXY_POLICY[bound.key]));
    }
    expect(surface.container.querySelector('[data-llm-proxy-policy="current"]')).not.toBeNull();
    expect(
      surface.container.querySelector('[data-llm-proxy-policy-field="maxKeyAttempts"]')?.textContent,
    ).toBe("3");

    await surface.type("#llm-proxy-policy-maxKeyAttempts", "5");
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: {
          llmProxyPolicy: { ...DEFAULT_LLM_PROXY_POLICY, maxKeyAttempts: 5 },
        },
      },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(
      surface.container.querySelector('[data-llm-proxy-policy-field="maxKeyAttempts"]')?.textContent,
    ).toBe("5");
    await surface.close();
  });

  test("a refused LLM proxy policy shows the server's detail and keeps the stored policy", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ error: "llm_proxy_policy: invalid_field" }, 400)
        : json({ ...RUNTIME, llmProxyPolicy: LLM_PROXY_POLICY }),
    );
    await surface.type("#llm-proxy-policy-maxKeyAttempts", "99");
    const form = surface.container.querySelector("#llm-proxy-policy")!;
    await act(async () => {
      form.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(surface.text()).toContain("Could not change the LLM proxy policy.");
    expect(surface.text()).toContain("llm_proxy_policy: invalid_field");
    expect(
      surface.container.querySelector('[data-llm-proxy-policy-field="maxKeyAttempts"]')?.textContent,
    ).toBe("3");
    await surface.close();
  });

  test("a degraded LLM proxy policy warns, blanks the inputs and offers Retry", async () => {
    let degraded = true;
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        llmProxyPolicy: {
          value: DEFAULT_LLM_PROXY_POLICY,
          bounds: LLM_PROXY_POLICY_FIELDS,
          degraded,
        },
      }),
    );
    const form = surface.container.querySelector("#llm-proxy-policy")!;
    expect(
      (form.querySelector("#llm-proxy-policy-maxKeyAttempts") as unknown as HTMLInputElement).value,
    ).toBe("");
    expect(surface.text()).toContain("The stored LLM proxy policy could not be read");
    expect(surface.container.querySelector('[data-llm-proxy-policy="current"]')).toBeNull();

    degraded = false;
    const retry = [...form.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    );
    expect(retry).toBeDefined();
    await surface.click(retry as unknown as DomElement);
    expect(
      (surface.container.querySelector(
        "#llm-proxy-policy-maxKeyAttempts",
      ) as unknown as HTMLInputElement).value,
    ).toBe("3");
    expect(surface.text()).not.toContain("The stored LLM proxy policy could not be read");
    await surface.close();
  });

  test("the Free shared bot minimum age shows the stored value and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ freeSharedBotMinGithubAgeDays: 45 })
        : json({ ...RUNTIME, freeSharedBotMinGithubAgeDays: FREE_SHARED_BOT_MIN_AGE }),
    );
    const input = surface.container.querySelector("#free-shared-bot-min-age-days") as unknown as HTMLInputElement;
    expect(input.value).toBe("30");
    expect(surface.text()).toContain("Accepted range: 0–3650 days.");
    expect(
      surface.container.querySelector('[data-free-shared-bot-min-age-days="current"]')?.textContent,
    ).toBe("Minimum GitHub account age for Free workspaces: 30 days.");

    await surface.type("#free-shared-bot-min-age-days", "45");
    await surface.click(
      surface.container.querySelector("#free-shared-bot-min-age-days")!.closest("form")!.querySelector('button[type="submit"]'),
    );

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { freeSharedBotMinGithubAgeDays: 45 } },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(
      surface.container.querySelector('[data-free-shared-bot-min-age-days="current"]')?.textContent,
    ).toBe("Minimum GitHub account age for Free workspaces: 45 days.");
    await surface.close();
  });

  test("a refused Free shared bot minimum age shows the server's detail and keeps the stored value", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ error: "free_shared_bot_min_github_age_days must be an integer in 0..3650" }, 400)
        : json({ ...RUNTIME, freeSharedBotMinGithubAgeDays: FREE_SHARED_BOT_MIN_AGE }),
    );
    await surface.type("#free-shared-bot-min-age-days", "3651");
    const form = surface.container.querySelector("#free-shared-bot-min-age-days")!.closest("form")!;
    await act(async () => {
      form.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(surface.text()).toContain("Could not change the minimum GitHub account age.");
    expect(surface.text()).toContain("free_shared_bot_min_github_age_days must be an integer in 0..3650");
    expect(
      surface.container.querySelector('[data-free-shared-bot-min-age-days="current"]')?.textContent,
    ).toBe("Minimum GitHub account age for Free workspaces: 30 days.");
    await surface.close();
  });

  test("the depth card shows the operator default and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ reviewLevel: { value: "deep" } })
        : json({
            ...RUNTIME,
            reviewLevel: { value: "default", levels: ["quick", "default", "deep"], degraded: false },
          }),
    );
    expect(surface.text()).toContain("Default review depth");
    expect(surface.text()).toContain("Applies to Apps that have not chosen their own review depth.");
    const trigger = surface.container.querySelector("#default-review-level");
    expect(trigger?.textContent).toContain("Standard");

    await surface.openSelect(trigger);
    await surface.pickOption("Deep — most thorough, slower");
    await surface.click(trigger!.closest("form")!.querySelector('button[type="submit"]'));

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { reviewLevel: { value: "deep" } },
      },
    ]);
    expect(surface.container.querySelector("#default-review-level")?.textContent).toContain("Deep");
    expect(surface.text()).toContain("Saved.");
    await surface.close();
  });

  test("an older server without reviewLevel hides only the depth card", async () => {
    const surface = await runtimeScreen(() => json(RUNTIME));
    expect(surface.container.querySelector("#default-review-level")).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    expect(surface.container.querySelector("#check-terminalize-budget")).not.toBeNull();
    await surface.close();
  });

  test("the preemption grace card renders the stored window and saving fires one PATCH", async () => {
    let stored = { graceMs: 5_000, min: 1_000, max: 15_000, degraded: false };
    const surface = await runtimeScreen((request) => {
      if (request.method !== "PATCH") return json({ ...RUNTIME, preemptionGrace: stored });
      stored = { ...stored, graceMs: 2_500 };
      return json({ preemptionGrace: { graceMs: 2_500 } });
    });
    expect(surface.text()).toContain("Preemption grace");
    const field = surface.container.querySelector("#preemption-grace-ms") as unknown as HTMLInputElement;
    expect(field).not.toBeNull();
    expect(field.value).toBe("5000");
    expect(surface.container.querySelector('[data-preemption-grace="current"]')?.textContent).toContain("5000");

    await surface.type("#preemption-grace-ms", "2500");
    const form = surface.container.querySelector("#preemption-grace-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { preemptionGrace: { graceMs: 2_500 } },
      },
    ]);
    expect(surface.container.querySelector('[data-preemption-grace="current"]')?.textContent).toContain("2500");
    expect(surface.text()).toContain("Saved.");
    await surface.close();
  });

  test("coordinator knobs: renders the three cards from defaults and each save PATCHes its own field", async () => {
    let stored = {
      livenessHeartbeat: { heartbeatTimeoutMs: 120_000, min: 60_000, max: 300_000, degraded: false },
      drainCushion: { cushion: 1, min: 0, max: 4, degraded: false },
      checkProgress: { progressIntervalMs: 45_000, min: 15_000, max: 120_000, degraded: false },
    };
    const surface = await runtimeScreen((request) => {
      if (request.method !== "PATCH") return json({ ...RUNTIME, ...stored });
      const body = request.body as {
        livenessHeartbeat?: { heartbeatTimeoutMs: number };
        drainCushion?: { cushion: number };
        checkProgress?: { progressIntervalMs: number };
      };
      if (body.livenessHeartbeat !== undefined) {
        const heartbeatTimeoutMs = body.livenessHeartbeat.heartbeatTimeoutMs;
        stored = {
          ...stored,
          livenessHeartbeat: { ...stored.livenessHeartbeat, heartbeatTimeoutMs },
        };
        return json({ livenessHeartbeat: { heartbeatTimeoutMs } });
      }
      if (body.drainCushion !== undefined) {
        const cushion = body.drainCushion.cushion;
        stored = { ...stored, drainCushion: { ...stored.drainCushion, cushion } };
        return json({ drainCushion: { cushion } });
      }
      const progressIntervalMs = body.checkProgress!.progressIntervalMs;
      stored = {
        ...stored,
        checkProgress: { ...stored.checkProgress, progressIntervalMs },
      };
      return json({ checkProgress: { progressIntervalMs } });
    });
    const liveness = surface.container.querySelector(
      "#liveness-heartbeat-timeout-ms",
    ) as unknown as HTMLInputElement;
    expect(liveness.value).toBe("120000");
    expect(
      (surface.container.querySelector("#drain-cushion") as unknown as HTMLInputElement).value,
    ).toBe("1");
    expect(
      (surface.container.querySelector("#check-progress-interval-ms") as unknown as HTMLInputElement)
        .value,
    ).toBe("45000");
    expect(surface.container.querySelector('[data-liveness-heartbeat="current"]')?.textContent).toContain(
      "120000",
    );
    expect(surface.container.querySelector('[data-drain-cushion="current"]')?.textContent).toContain(
      "1",
    );
    expect(surface.container.querySelector('[data-check-progress="current"]')?.textContent).toContain(
      "45000",
    );

    await surface.type("#liveness-heartbeat-timeout-ms", "90000");
    await surface.click(
      surface.container
        .querySelector("#liveness-heartbeat-timeout-ms")!
        .closest("form")!
        .querySelector('button[type="submit"]'),
    );

    await surface.type("#drain-cushion", "2");
    await surface.click(
      surface.container
        .querySelector("#drain-cushion")!
        .closest("form")!
        .querySelector('button[type="submit"]'),
    );

    await surface.type("#check-progress-interval-ms", "30000");
    await surface.click(
      surface.container
        .querySelector("#check-progress-interval-ms")!
        .closest("form")!
        .querySelector('button[type="submit"]'),
    );

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { livenessHeartbeat: { heartbeatTimeoutMs: 90_000 } },
      },
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { drainCushion: { cushion: 2 } },
      },
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { checkProgress: { progressIntervalMs: 30_000 } },
      },
    ]);
    expect(surface.container.querySelector('[data-liveness-heartbeat="current"]')?.textContent).toContain(
      "90000",
    );
    expect(surface.container.querySelector('[data-drain-cushion="current"]')?.textContent).toContain(
      "2",
    );
    expect(surface.container.querySelector('[data-check-progress="current"]')?.textContent).toContain(
      "30000",
    );
    expect(surface.text()).toContain("Saved.");
    await surface.close();
  });

  test("a zh_CN render shows the page's dictionary copy", async () => {
    const surface = await runtimeScreen(() => json(RUNTIME), "zh_CN");
    expect(surface.text()).toContain("运行时参数");
    expect(surface.text()).toContain("下一次审查生效值：24。");
    await surface.close();
  });

  test("platform scheduling cards keep localized strategy labels, dirty saves and read back after remount", async () => {
    let workspace = { value: 16, min: 1, max: 32, degraded: false };
    let multi = {
      strategy: "preempt",
      debounceMs: 8000,
      strategies: ["preempt", "coalesce_wait"],
      debounceMin: 0,
      debounceMax: 60000,
      degraded: false,
    };
    const respond: Respond = (request) => {
      if (request.method !== "PATCH") {
        return json({ ...RUNTIME, workspaceConcurrency: workspace, multiPush: multi });
      }
      const body = request.body;
      if (typeof body === "object" && body !== null && "workspaceConcurrency" in body) {
        const group = body.workspaceConcurrency;
        const value =
          typeof group === "object" && group !== null && "value" in group && typeof group.value === "number"
            ? group.value
            : null;
        if (value === null) return json({ error: "workspaceConcurrency is missing" }, 400);
        workspace = { ...workspace, value, degraded: false };
        return json({ workspaceConcurrency: workspace });
      }
      if (typeof body === "object" && body !== null && "multiPush" in body) {
        const group = body.multiPush;
        const strategy =
          typeof group === "object" &&
          group !== null &&
          "strategy" in group &&
          (group.strategy === "preempt" || group.strategy === "coalesce_wait")
            ? group.strategy
            : null;
        const debounceMs =
          typeof group === "object" &&
          group !== null &&
          "debounceMs" in group &&
          typeof group.debounceMs === "number"
            ? group.debounceMs
            : null;
        if (strategy === null || debounceMs === null) {
          return json({ error: "multiPush is missing" }, 400);
        }
        multi = { ...multi, strategy, debounceMs, degraded: false };
        return json({ multiPush: multi });
      }
      return json({ error: "unexpected group" }, 400);
    };
    const saveIn = (surface: Surface, selector: string): DomElement | null => {
      const form = surface.container.querySelector(selector)?.closest("form");
      return (
        [...(form?.querySelectorAll("button") ?? [])].find((node) => node.textContent === "Save") ??
        null
      );
    };

    const surface = await runtimeScreen(respond);
    expect(
      (surface.container.querySelector("#workspace-concurrency") as unknown as HTMLInputElement).value,
    ).toBe("16");
    expect(saveIn(surface, "#workspace-concurrency")?.hasAttribute("disabled")).toBe(true);
    await surface.type("#workspace-concurrency", "20");
    await surface.click(saveIn(surface, "#workspace-concurrency"));
    expect(surface.text()).toContain("Effective for each workspace: 20.");

    const trigger = surface.container.querySelector("#multi-push-strategy");
    expect(trigger?.textContent).toContain("Take over running review");
    expect(surface.text()).not.toContain("preempt");
    expect(surface.text()).not.toContain("coalesce_wait");
    await surface.openSelect(trigger);
    await surface.pickOption("Wait for running review");
    await surface.type("#multi-push-debounce-ms", "500");
    await surface.click(saveIn(surface, "#multi-push-debounce-ms"));
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { workspaceConcurrency: { value: 20 } },
      },
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { multiPush: { strategy: "coalesce_wait", debounceMs: 500 } },
      },
    ]);
    expect(surface.text()).toContain("Effective on the next push: Wait for running review, debounce 500 ms.");
    expect(surface.text()).not.toContain("coalesce_wait");
    await surface.close();

    const refreshed = await runtimeScreen(respond);
    expect(
      (refreshed.container.querySelector("#workspace-concurrency") as unknown as HTMLInputElement).value,
    ).toBe("20");
    expect(
      (refreshed.container.querySelector("#multi-push-debounce-ms") as unknown as HTMLInputElement).value,
    ).toBe("500");
    expect(refreshed.container.querySelector("#multi-push-strategy")?.textContent).toContain(
      "Wait for running review",
    );
    await refreshed.close();
  });

  test("the Check budgets card shows both stored values and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ checkBudgets: { terminalizeMs: 12_000, updateMs: 7_000 } })
        : json(RUNTIME),
    );
    const terminalize = surface.container.querySelector("#check-terminalize-budget") as unknown as HTMLInputElement;
    expect(terminalize.value).toBe("10000");

    await surface.type("#check-terminalize-budget", "12000");
    await surface.type("#check-update-budget", "7000");
    const budgetForm = surface.container.querySelector("#check-terminalize-budget")!.closest("form")!;
    await surface.click(budgetForm.querySelector('button[type="submit"]'));

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { checkBudgets: { terminalizeMs: 12_000, updateMs: 7_000 } },
      },
    ]);
    expect(
      (surface.container.querySelector("#check-terminalize-budget") as unknown as HTMLInputElement).value,
    ).toBe("12000");
    expect(surface.text()).toContain("Saved.");
    await surface.close();
  });

  test("a refused budget pair reports the server's relation text inside the budget card", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? new Response(
            JSON.stringify({
              error: "the terminalize timeout must be greater than the check update budget",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          )
        : json(RUNTIME),
    );
    await surface.type("#check-terminalize-budget", "4000");
    await surface.type("#check-update-budget", "5000");
    const budgetForm = surface.container.querySelector("#check-terminalize-budget")!.closest("form")!;
    await surface.click(budgetForm.querySelector('button[type="submit"]'));

    expect(surface.text()).toContain("Could not change the check budgets.");
    expect(surface.text()).toContain("the terminalize timeout must be greater than the check update budget");
    expect(surface.text()).toContain("Effective on the next review: terminalize 10000 ms, update 5000 ms.");
    await surface.close();
  });

  test("the comment-trigger card shows the stored trio and one save fires exactly one PATCH", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ commentClaim: { retryMs: 60_000, maxAttempts: 5, outboxCap: 10 } })
        : json(RUNTIME),
    );
    const retry = surface.container.querySelector("#claim-retry-budget") as unknown as HTMLInputElement;
    expect(retry.value).toBe("300000");

    await surface.type("#claim-retry-budget", "60000");
    await surface.type("#claim-attempts-budget", "5");
    await surface.type("#claim-outbox-budget", "10");
    const claimForm = surface.container.querySelector("#claim-retry-budget")!.closest("form")!;
    await surface.click(claimForm.querySelector('button[type="submit"]'));

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { commentClaim: { retryMs: 60_000, maxAttempts: 5, outboxCap: 10 } },
      },
    ]);
    expect(
      (surface.container.querySelector("#claim-retry-budget") as unknown as HTMLInputElement).value,
    ).toBe("60000");
    expect(surface.text()).toContain("Saved.");
    await surface.close();
  });

  test("the attempt-cap card calls an absent row a default, never a saved value", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        attemptCap: { capMs: 1_200_000, saved: false, min: 900_000, max: 3_600_000, degraded: false },
      }),
    );
    const field = surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement;
    expect(field).not.toBeNull();
    expect(field.value).toBe("1200000");
    expect(surface.container.querySelector('[data-attempt-cap="range"]')?.textContent).toContain(
      "900000–3600000 ms (15–60 minutes)",
    );
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 1200000 ms (platform default — no value is saved).",
    );
    await surface.close();
  });

  test("the attempt-cap card reports a saved value as saved, and one save fires one PATCH", async () => {
    let stored = { capMs: 1_800_000, saved: true, min: 900_000, max: 3_600_000, degraded: false };
    const surface = await runtimeScreen((request) => {
      if (request.method !== "PATCH") return json({ ...RUNTIME, attemptCap: stored });
      stored = { ...stored, capMs: 2_400_000 };
      return json({ attemptCap: { capMs: 2_400_000 } });
    });
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 1800000 ms (saved value).",
    );
    await surface.type("#attempt-cap-ms", "2400000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { attemptCap: { capMs: 2_400_000 } },
      },
    ]);
    expect((surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement).value).toBe(
      "2400000",
    );
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 2400000 ms (saved value).",
    );
    await surface.close();
  });

  test("a save shows the store's value, not its echo, when the row changed elsewhere", async () => {
    let serverCap = 1_200_000;
    let patches = 0;
    const capGroup = () => ({
      ...RUNTIME,
      attemptCap: { capMs: serverCap, saved: true, min: 900_000, max: 3_600_000, degraded: false },
    });
    const surface = await runtimeScreen((request) => {
      if (request.method !== "PATCH") return json(capGroup());
      patches += 1;
      if (patches === 1) {
        serverCap = 3_000_000;
        return json({ attemptCap: { capMs: 1_800_000 } });
      }
      serverCap = 2_400_000;
      return json({ attemptCap: { capMs: 2_400_000 } });
    });
    await surface.type("#attempt-cap-ms", "1800000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 3000000 ms (saved value).",
    );
    expect(surface.container.querySelector('[data-attempt-cap="changed-elsewhere"]')?.textContent).toBe(
      "Another save changed the stored value while this page was open; the effective value is now 3000000 ms, which is what the store holds.",
    );
    expect((surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement).value).toBe(
      "3000000",
    );

    await surface.type("#attempt-cap-ms", "2400000");
    await surface.click(form.querySelector('button[type="submit"]'));
    expect((surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement).value).toBe(
      "2400000",
    );
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 2400000 ms (saved value).",
    );
    expect(surface.container.querySelector('[data-attempt-cap="changed-elsewhere"]')).toBeNull();
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(2);
    await surface.close();
  });

  test("the card stops showing a number while the save request is in flight", async () => {
    let releasePatch: ((response: Response) => void) | null = null;
    let stored = false;
    const surface = await runtimeScreen((request) => {
      if (request.method === "PATCH") {
        const gate = Promise.withResolvers<Response>();
        releasePatch = gate.resolve;
        return gate.promise;
      }
      return json({
        ...RUNTIME,
        attemptCap: stored
          ? { capMs: 1_800_000, saved: true, min: 900_000, max: 3_600_000, degraded: false }
          : { capMs: 1_200_000, saved: false, min: 900_000, max: 3_600_000, degraded: false },
      });
    });
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 1200000 ms (platform default — no value is saved).",
    );
    await surface.type("#attempt-cap-ms", "1800000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')?.textContent).toContain(
      "A save was sent and the stored value is being confirmed.",
    );
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')).toBeNull();
    const field = surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement;
    expect(field.value).toBe("");
    expect(field.disabled).toBe(true);

    stored = true;
    await act(async () => {
      releasePatch?.(json({ attemptCap: { capMs: 1_800_000 } }));
    });
    await act(async () => {});
    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 1800000 ms (saved value).",
    );
    await surface.close();
  });

  test("a definite refusal shows the value a fresh read returns, never the pre-save number", async () => {
    let serverCap = 1_200_000;
    let reads = 0;
    const surface = await runtimeScreen((request) => {
      if (request.method === "PATCH") {
        serverCap = 3_000_000;
        return new Response(
          JSON.stringify({ error: "the attempt cap must be an integer in 900000..3600000 ms" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      if (request.url === "/_internal_admin/api/runtime") reads += 1;
      return json({
        ...RUNTIME,
        attemptCap: { capMs: serverCap, saved: true, min: 900_000, max: 3_600_000, degraded: false },
      });
    });
    await surface.type("#attempt-cap-ms", "1800000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.text()).toContain("Could not change the maximum review duration.");
    expect(surface.text()).toContain("must be an integer in 900000..3600000 ms");
    expect(reads).toBe(2);
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 3000000 ms (saved value).",
    );
    expect(surface.container.querySelector('[data-attempt-cap="changed-elsewhere"]')).toBeNull();
    const field = surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement;
    expect(field.disabled).toBe(false);
    expect(field.value).toBe("1800000");
    await surface.close();
  });

  test("a definite refusal whose re-read fails leaves the value unknown and offers Retry", async () => {
    let reads = 0;
    let readsFail = true;
    const surface = await runtimeScreen((request) => {
      if (request.method === "PATCH") {
        return new Response(
          JSON.stringify({ error: "the attempt cap must be an integer in 900000..3600000 ms" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      reads += 1;
      if (reads > 1 && readsFail) return new Response("unavailable", { status: 503 });
      return json({
        ...RUNTIME,
        attemptCap: { capMs: 1_200_000, saved: false, min: 900_000, max: 3_600_000, degraded: false },
      });
    });
    await surface.type("#attempt-cap-ms", "1800000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.text()).toContain("Could not change the maximum review duration.");
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="unknown"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')).not.toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="retry"]')).not.toBeNull();

    readsFail = false;
    await surface.click(surface.container.querySelector('[data-attempt-cap="retry"]'));
    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 1200000 ms (platform default — no value is saved).",
    );
    await surface.close();
  });

  test("an uncertain save (5xx) stays unknown, and the retry reads the store back", async () => {
    let stored = false;
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? new Response(JSON.stringify({ error: "upstream timeout" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          })
        : json({
            ...RUNTIME,
            attemptCap: {
              capMs: stored ? 1_800_000 : 1_200_000,
              saved: stored,
              min: 900_000,
              max: 3_600_000,
              degraded: false,
            },
          }),
    );
    await surface.type("#attempt-cap-ms", "1800000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')).not.toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="unknown"]')?.textContent).toBe(
      "The save's outcome is unknown: the request did not answer, so it may or may not have been stored. Retry reads the stored value back; no number is shown until it does.",
    );
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')).toBeNull();
    expect(surface.text()).not.toContain("Could not change the maximum review duration.");
    const field = surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement;
    expect(field.disabled).toBe(true);

    stored = true;
    await surface.click(surface.container.querySelector('[data-attempt-cap="retry"]'));
    expect(surface.container.querySelector('[data-attempt-cap="unknown"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 1800000 ms (saved value).",
    );
    expect(surface.container.querySelector('[data-attempt-cap="changed-elsewhere"]')).toBeNull();
    expect(field.disabled).toBe(false);
    await surface.close();
  });

  test("a network error leaves the save's outcome unknown", async () => {
    const surface = await runtimeScreen((request) => {
      if (request.method === "PATCH") throw new TypeError("network down");
      return json({
        ...RUNTIME,
        attemptCap: { capMs: 1_200_000, saved: false, min: 900_000, max: 3_600_000, degraded: false },
      });
    });
    await surface.type("#attempt-cap-ms", "1800000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.container.querySelector('[data-attempt-cap="unknown"]')).not.toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="retry"]')).not.toBeNull();
    expect(surface.text()).not.toContain("Could not change the maximum review duration.");
    expect((surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement).disabled).toBe(
      true,
    );
    await surface.close();
  });

  test("a save whose re-read fails shows no number, and a retry returns to one", async () => {
    let reads = 0;
    let readsFail = true;
    const surface = await runtimeScreen((request) => {
      if (request.method === "PATCH") return json({ attemptCap: { capMs: 1_800_000 } });
      reads += 1;
      if (reads > 1 && readsFail) return new Response("unavailable", { status: 503 });
      return json({
        ...RUNTIME,
        attemptCap: { capMs: 1_800_000, saved: true, min: 900_000, max: 3_600_000, degraded: false },
      });
    });
    await surface.type("#attempt-cap-ms", "1800000");
    const form = surface.container.querySelector("#attempt-cap-ms")!.closest("form")!;
    await surface.click(form.querySelector('button[type="submit"]'));

    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')?.textContent).toContain(
      "A save was sent and the stored value is being confirmed.",
    );
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')).toBeNull();
    const field = surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement;
    expect(field.value).toBe("");
    expect(field.disabled).toBe(true);
    expect((form.querySelector('button[type="submit"]') as unknown as HTMLButtonElement).disabled).toBe(true);
    expect(surface.text()).toContain("Saved.");

    readsFail = false;
    await surface.click(surface.container.querySelector('[data-attempt-cap="retry"]'));
    expect(surface.container.querySelector('[data-attempt-cap="confirming"]')).toBeNull();
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')?.textContent).toBe(
      "Effective on the next review: 1800000 ms (saved value).",
    );
    const confirmed = surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement;
    expect(confirmed.value).toBe("1800000");
    expect(confirmed.disabled).toBe(false);
    await surface.close();
  });

  test("an unreadable cap claims no effective value and starts the field empty", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        attemptCap: { capMs: 1_200_000, saved: false, min: 900_000, max: 3_600_000, degraded: true },
      }),
    );
    expect(surface.container.querySelector('[data-attempt-cap="effective"]')).toBeNull();
    expect((surface.container.querySelector("#attempt-cap-ms") as unknown as HTMLInputElement).value).toBe("");
    expect(surface.text()).toContain("no new review is admitted until it is readable again");
    await surface.close();
  });

  test("the route card calls an untrusted row off and names its raw value", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        routeWorkflow: {
          mode: "off",
          saved: false,
          degraded: true,
          reason: "untrusted",
          rejected: '"ON"',
        },
      }),
    );
    expect(surface.container.querySelector('[data-route-workflow="stored"]')?.textContent).toBe(
      'off — untrusted (stored value "ON")',
    );
    expect(surface.container.querySelector('[data-route-workflow="effective"]')?.textContent).toBe(
      "off — deliveries are refused and nothing is created",
    );
    await surface.close();
  });

  test("an older server without a routeWorkflow field hides only that card", async () => {
    const surface = await runtimeScreen(() => json(RUNTIME));
    expect(surface.container.querySelector('[data-route-workflow="stored"]')).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });

  test("the admission-drop card renders all four reasons and their 24h counts", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        admissionDrops24h: { "pr-held": 3, "system-cap": 1, "workspace-cap": 2, error: 0 },
      }),
    );
    expect(surface.text()).toContain("Admission drops (last 24 hours)");
    const rendered = Object.fromEntries(
      [...surface.container.querySelectorAll("[data-admission-drops]")].map((node) => [
        node.getAttribute("data-admission-drops"),
        node.textContent,
      ]),
    );
    expect(rendered).toEqual({ "pr-held": "3", "system-cap": "1", "workspace-cap": "2", error: "0" });
    for (const label of ["PR in flight", "System cap", "Workspace cap", "Storage error"]) {
      expect(surface.text()).toContain(label);
    }
    await surface.close();
  });

  function queueCells(surface: Surface): Record<string, string | null> {
    return Object.fromEntries(
      [...surface.container.querySelectorAll("[data-queue]")].map((node) => [
        node.getAttribute("data-queue"),
        node.textContent,
      ]),
    );
  }

  test("the queue card renders the backlog depth and how long the oldest message has waited", async () => {
    const oldest = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        queue: { backlogCount: 12, backlogBytes: 4096, oldestMessageTimestamp: oldest },
        githubRateLimited24h: 0,
      }),
    );
    expect(surface.text()).toContain("Queue backlog and GitHub rate limits");
    expect(queueCells(surface)).toEqual({ backlog: "12", oldest: "2 hours ago", "rate-limited": "0" });
    await surface.close();
  });

  test("an unread rate-limit count reads as not readable, never as a measured zero", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        queue: { backlogCount: 0, backlogBytes: 0, oldestMessageTimestamp: null },
        githubRateLimited24h: null,
      }),
    );
    expect(queueCells(surface)["rate-limited"]).toBe("Not readable");
    expect(queueCells(surface)["rate-limited"]).not.toBe("0");
    await surface.close();
  });

  test("an unreadable queue gauge reads as not readable and never hides the rate-limit count", async () => {
    const surface = await runtimeScreen(() => json({ ...RUNTIME, queue: null, githubRateLimited24h: 4 }));
    expect(queueCells(surface)).toEqual({
      backlog: "Not readable",
      oldest: "Not readable",
      "rate-limited": "4",
    });
    await surface.close();
  });

  test("a non-zero 24 h GitHub secondary-rate-limit count renders in the queue card", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...RUNTIME,
        queue: { backlogCount: 0, backlogBytes: 0, oldestMessageTimestamp: null },
        githubRateLimited24h: 7,
      }),
    );
    expect(surface.text()).toContain("GitHub secondary limits (24 h)");
    expect(queueCells(surface)["rate-limited"]).toBe("7");
    expect(queueCells(surface).oldest).toBe("Empty");
    await surface.close();
  });

  test("a populated window renders the sample, the phase rows and the tail", async () => {
    const report = {
      ...DURATION_REPORT,
      sampleSize: 4,
      total: { p50Ms: 30_000, p90Ms: 40_000, maxMs: 50_000 },
      phases: {
        queueWait: { p50Ms: 1_000, p90Ms: 2_000, maxMs: 3_000 },
        execution: { p50Ms: 20_000, p90Ms: 30_000, maxMs: 40_000 },
        publication: { p50Ms: 8_000, p90Ms: 9_000, maxMs: 10_000 },
      },
      excluded: { "check-open-at-settle": 3, "no-settlement-record": 4, "no-boundary": 2, unsettled: 1, "pre-prepare": 1 },
    };
    const surface = await runtimeScreen(() => json(RUNTIME), "en", report);
    expect(surface.text()).toContain("4 complete attempts");
    expect(surface.container.querySelector('[data-duration="queue-wait-p50"]')?.textContent).toBe("1000 ms");
    expect(surface.container.querySelector('[data-duration="total-max"]')?.textContent).toBe("50000 ms");
    expect(surface.text()).toContain("Every attempt's interval splits into these three phases.");
    expect(surface.container.querySelector('[data-duration="excluded"]')?.textContent).toBe(
      "Excluded from the percentiles: 3 with a Check not proven closed at settlement, 4 with no settlement record, 2 without a measurable boundary, 1 unsettled, 1 stopped before prepare.",
    );
    expect(surface.container.querySelector('[data-duration="failure-tail"]')?.textContent).toBe(
      "An attempt whose paid step failed without a durable result has no execution end and is excluded before its duration is measured: while its settlement is still owed it counts as unsettled; once settled, a frozen Check not proven closed at settlement is counted before the missing result; otherwise the missing result reads as a missing boundary. A durable result does not by itself make an attempt measurable — a later failure still excludes it when the settlement, the queue stamp, the boundary order or the settlement record is missing, or when the attempt froze a Check that was not proven closed at settlement.",
    );
    expect(surface.container.querySelector('[data-duration="settlement-basis"]')?.textContent).toBe(
      "A sample is measured because its settlement recorded the publication obligation as discharged; where the attempt has a frozen Check, that Check concluded no later than the settlement instant. Delivery idempotency is not part of the interval.",
    );
    expect(surface.container.querySelector('[data-duration="description"]')?.textContent).toBe(
      "Attempts admitted in the last 30 days. Percentiles use only intervals whose settlement instant is written and whose settlement recorded the publication obligation as discharged; where the attempt has a frozen Check, that Check concluded no later than that instant. An empty window stays empty — it never reads as a zero.",
    );
    await surface.close();
  });

  test("an out-of-range candidate shows the analysis range and keeps the report rendered", async () => {
    const report = {
      ...DURATION_REPORT,
      sampleSize: 2,
      total: { p50Ms: 30_000, p90Ms: 40_000, maxMs: 50_000 },
      phases: {
        queueWait: { p50Ms: 1_000, p90Ms: 2_000, maxMs: 3_000 },
        execution: { p50Ms: 20_000, p90Ms: 30_000, maxMs: 40_000 },
        publication: { p50Ms: 8_000, p90Ms: 9_000, maxMs: 10_000 },
      },
    };
    const surface = await runtimeScreen(() => json(RUNTIME), "en", report);
    const form = surface.container.querySelector("#duration-candidate-cap")!.closest("form")!;
    await surface.type("#duration-candidate-cap", "86400001");

    expect(surface.container.querySelector('[data-duration="candidate-range"]')?.textContent).toBe(
      "The analysis accepts an integer from 1 to 86400000 ms.",
    );
    expect((form.querySelector('button[type="submit"]') as unknown as HTMLButtonElement).disabled).toBe(true);
    expect(surface.container.querySelector('[data-duration="sample"]')?.textContent).toBe("2 complete attempts");
    expect(surface.text()).not.toContain("Could not load this page.");
    expect(surface.sent.filter((request) => request.url.includes("duration-report")).length).toBe(1);

    await surface.type("#duration-candidate-cap", "60000");
    expect(surface.container.querySelector('[data-duration="candidate-range"]')).toBeNull();
    await surface.click(form.querySelector('button[type="submit"]'));
    expect(surface.sent.at(-1)?.url).toBe("/_internal_admin/api/runtime/duration-report?capMs=60000");
    expect(surface.container.querySelector('[data-duration="sample"]')?.textContent).toBe("2 complete attempts");
    await surface.close();
  });

  test("an excluded-but-completed window names itself as unmeasured in both locales", async () => {
    const none = await runtimeScreen(() => json(RUNTIME));
    expect(none.text()).toContain("No attempt was admitted in this window.");
    await none.close();

    const report = {
      ...DURATION_REPORT,
      excluded: { "check-open-at-settle": 2, "no-settlement-record": 1, "no-boundary": 1, unsettled: 1, "pre-prepare": 0 },
    };
    const excluded = await runtimeScreen(() => json(RUNTIME), "en", report);
    expect(excluded.text()).toContain("No attempt was measured: all 5 admitted attempts were excluded");
    expect(excluded.text()).toContain("2 with a Check not proven closed at settlement");
    expect(excluded.text()).toContain("1 with no settlement record");
    expect(excluded.text()).toContain("1 without a measurable boundary");
    expect(excluded.text()).not.toContain("No attempt was admitted in this window.");
    await excluded.close();

    const chinese = await runtimeScreen(() => json(RUNTIME), "zh_CN", report);
    expect(chinese.text()).toContain("此窗口内没有可测量的尝试");
    expect(chinese.text()).toContain("2 个结算时 Check 未被证明关闭");
    expect(chinese.text()).toContain("1 个没有结算记录");
    expect(chinese.container.querySelector('[data-duration="failure-tail"]')?.textContent).toBe(
      "付费步骤失败且没有产出持久结果的尝试没有执行终点，因此在测量时长之前就被排除：结算时点尚未写入的计入「未结算」；已结算的，先按冻结的 Check 在结算时未被证明关闭计数；两者都不成立时，缺结果才计入「没有可测量的边界」。已经产出结果也不会让尝试自动可测：后续失败仍可能让它在结算时点、队列发送时间戳、边界顺序或结算记录缺失时被排除，或在其冻结的 Check 于结算时未被证明关闭时被排除。",
    );
    expect(chinese.container.querySelector('[data-duration="settlement-basis"]')?.textContent).toBe(
      "样本之所以可测，是因为它的这次结算把发布义务记为已解除；尝试若有冻结的 Check，该 Check 不晚于结算时点得出结论。投递幂等性不属于该区间。",
    );
    expect(chinese.container.querySelector('[data-duration="description"]')?.textContent).toBe(
      "最近 30 天内被准入的尝试。百分位只统计已写入结算时点、且该次结算把发布义务记为已解除的区间；尝试若有冻结的 Check，该 Check 须不晚于结算时点得出结论。空窗口就显示为空，绝不当作 0。",
    );
    await chinese.close();
  });

  function maintenanceCells(surface: Surface): Record<string, string | null> {
    return Object.fromEntries(
      [...surface.container.querySelectorAll("[data-maintenance]")].map((node) => [
        node.getAttribute("data-maintenance"),
        node.textContent,
      ]),
    );
  }

  test("the maintenance card renders an open window from /api/runtime", async () => {
    const surface = await runtimeScreen(() =>
      json({ ...RUNTIME, maintenance: { enabled: false, reason: null, since: null } }),
    );
    expect(surface.text()).toContain("Maintenance mode");
    expect(maintenanceCells(surface)).toEqual({ state: "Off — the platform is serving" });
    expect(surface.container.querySelector("#maintenance-reason")).not.toBeNull();
    expect(
      (surface.container.querySelector("#maintenance-reason") as unknown as HTMLInputElement).disabled,
    ).toBe(true);
    await surface.close();
  });

  test("a closed window shows its state, the operator's reason and the start time", async () => {
    const since = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const surface = await runtimeScreen(() =>
      json({ ...RUNTIME, maintenance: { enabled: true, reason: "repository backfill", since } }),
    );
    expect(maintenanceCells(surface)).toEqual({
      state: "On — the platform is closed",
      since: "3 hours ago",
      reason: "repository backfill",
    });
    await surface.close();
  });

  test("closing the platform fires exactly one PATCH with the typed reason", async () => {
    const since = "2026-11-17T09:00:00.000Z";
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ maintenance: { enabled: true, reason: "repository backfill", since } })
        : json({ ...RUNTIME, maintenance: { enabled: false, reason: null, since: null } }),
    );
    await surface.click(surface.container.querySelector('button[aria-label="Maintenance mode Off — the platform is serving"]'));
    await surface.type("#maintenance-reason", "repository backfill");
    await surface.click(
      [...surface.container.querySelectorAll("form")]
        .find((form) => form.querySelector("#maintenance-reason"))
        ?.querySelector('button[type="submit"]') ?? null,
    );

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { maintenance: { enabled: true, reason: "repository backfill" } },
      },
    ]);
    const cells = maintenanceCells(surface);
    expect(cells.state).toBe("On — the platform is closed");
    expect(cells.reason).toBe("repository backfill");
    expect(cells.since).not.toBeNull();
    expect(
      surface.sent.filter(
        (request) => request.method === "GET" && request.url === "/_internal_admin/api/runtime",
      ),
    ).toHaveLength(1);
    expect(surface.text()).toContain("Saved.");
    await surface.close();
  });

  test("an older server without a maintenance field hides only that card", async () => {
    const surface = await runtimeScreen(() => json(RUNTIME));
    expect(surface.container.querySelector("#maintenance-reason")).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });

  const reviews = (over: Record<string, unknown>) => ({
    ...RUNTIME,
    routeWorkflow: { mode: "on", saved: true, degraded: false, reason: null, rejected: null },
    reviewsRunning: {
      answer: "running",
      platform: { enabled: true, unreadable: false },
      pausedApps: 0,
      appsHref: "/dashboard/acme/apps",
      ...over,
    },
  });

  test("the reviews card states the running answer with its three gate facts", async () => {
    const surface = await runtimeScreen(() =>
      json(reviews({ pausedApps: 2, platform: { enabled: true, unreadable: false } })),
    );
    expect(surface.container.querySelector('[data-reviews-running="answer"]')?.textContent).toBe(
      "Reviews are running.",
    );
    expect(surface.container.querySelector('[data-reviews-running="platform"]')?.textContent).toBe(
      "on — reviews are allowed",
    );
    expect(surface.container.querySelector('[data-reviews-running="route"]')?.textContent).toBe(
      "on — deliveries create a Workflow instance",
    );
    expect(surface.container.querySelector('[data-reviews-running="paused-apps"]')?.textContent).toBe("2");
    expect(
      (surface.container.querySelector('a[href="/dashboard/acme/apps"]') as unknown as Element | null)
        ?.textContent,
    ).toBe("Pause or resume a single App in the App settings");
    expect(surface.container.querySelector('[data-reviews-running="precedence"]')?.textContent).toBe(
      "A read fault outranks both causes and concludes nothing. Otherwise the deployment gate is checked first: when it is not on, queued deliveries are settled as blocked, and that is the answer named here even if the platform switch is also off.",
    );
    await surface.close();
  });

  test("no workspace ref means no App link, but the answer still renders", async () => {
    const surface = await runtimeScreen(() => json(reviews({ appsHref: null })));
    expect(surface.container.querySelector("[data-reviews-running] a")).toBeNull();
    expect(surface.container.querySelector('[data-reviews-running="answer"]')?.textContent).toBe(
      "Reviews are running.",
    );
    await surface.close();
  });

  test("a platform-paused answer names the switch as the cause", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...reviews({ answer: "paused-platform", platform: { enabled: false, unreadable: false } }),
      }),
    );
    expect(surface.container.querySelector('[data-reviews-running="answer"]')?.textContent).toBe(
      "Reviews are paused by the platform switch: new deliveries are refused and queued ones end as paused.",
    );
    expect(surface.container.querySelector('[data-reviews-running="platform"]')?.textContent).toBe(
      "off — reviews are paused",
    );
    await surface.close();
  });

  test("a blocked answer states the deployment gate and never reads as running", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...reviews({ answer: "blocked-deployment-gate" }),
        routeWorkflow: { mode: "off", saved: false, degraded: false, reason: null, rejected: null },
      }),
    );
    expect(surface.container.querySelector('[data-reviews-running="answer"]')?.textContent).toBe(
      "Reviews are blocked by the deployment gate: the routing gate is not on for this deployment, so queued deliveries end as blocked.",
    );
    expect(surface.container.querySelector('[data-reviews-running="route"]')?.textContent).toBe(
      "off — queued deliveries end as blocked",
    );
    await surface.close();
  });

  test("a failed gate READ concludes nothing — it never reads as blocked or settled", async () => {
    // reason: read-failed — the row could not be asked, so no cause is provable.
    const surface = await runtimeScreen(() =>
      json({
        ...reviews({
          answer: "unreadable-state",
          platform: { enabled: true, unreadable: false },
          pausedApps: null,
        }),
        routeWorkflow: {
          mode: "off",
          saved: false,
          degraded: true,
          reason: "read-failed",
          rejected: null,
        },
      }),
    );
    const answer = surface.container.querySelector('[data-reviews-running="answer"]')?.textContent ?? "";
    expect(answer).toBe(
      "The review state could not be read: the platform switch or the routing gate did not answer, so this page concludes nothing. Queued deliveries are not settled — the queue retries them within its bounded attempts, and a batch that exhausts them lands in the dead-letter queue instead of running.",
    );
    // The read fault must not be presented as either proven cause.
    expect(answer.toLowerCase()).not.toContain("blocked by the deployment gate");
    expect(answer).not.toContain("end as blocked");
    expect(answer).toContain("not settled");
    expect(answer).toContain("bounded attempts");
    expect(surface.container.querySelector('[data-reviews-running="route"]')?.textContent).toBe(
      "unreadable — the review state cannot be concluded",
    );
    expect(surface.container.querySelector('[data-reviews-running="paused-apps"]')?.textContent).toBe(
      "not readable",
    );
    await surface.close();
  });

  test("an unreadable maintenance read names the window — never the gate beside its own on", async () => {
    const surface = await runtimeScreen(() =>
      json({
        ...reviews({
          answer: "unreadable-state",
          platform: { enabled: true, unreadable: false },
          unreadableSource: "maintenance",
          pausedApps: null,
        }),
        routeWorkflow: { mode: "on", saved: true, degraded: false, reason: null, rejected: null },
      }),
    );
    const answer = surface.container.querySelector('[data-reviews-running="answer"]')?.textContent ?? "";
    expect(answer).toContain("the maintenance window did not answer");
    expect(answer).not.toContain("routing gate did not answer");
    await surface.close();
  });

  test("a readable but untrusted gate reads as closed, and the answer says blocked", async () => {
    // The row WAS read: closed is the gate's documented safe default and the
    // queue settles it, so this must not borrow the unknowable state's copy.
    const surface = await runtimeScreen(() =>
      json({
        ...reviews({ answer: "blocked-deployment-gate", pausedApps: null }),
        routeWorkflow: {
          mode: "off",
          saved: false,
          degraded: true,
          reason: "untrusted",
          rejected: '"ON"',
        },
      }),
    );
    expect(surface.container.querySelector('[data-reviews-running="answer"]')?.textContent).toBe(
      "Reviews are blocked by the deployment gate: the routing gate is not on for this deployment, so queued deliveries end as blocked.",
    );
    expect(surface.container.querySelector('[data-reviews-running="route"]')?.textContent).toBe(
      'off — the stored value is not on or off, so deliveries end as blocked',
    );
    await surface.close();
  });

  test("the Chinese face states the unreadable answer without claiming a settlement", async () => {
    const surface = await runtimeScreen(
      () =>
        json({
          ...reviews({
            answer: "unreadable-state",
            platform: { enabled: false, unreadable: true },
            pausedApps: null,
          }),
          routeWorkflow: { mode: "off", saved: false, degraded: true, reason: "read-failed", rejected: null },
        }),
      "zh_CN",
    );
    const answer = surface.container.querySelector('[data-reviews-running="answer"]')?.textContent ?? "";
    expect(answer).toContain("无法读取审查状态");
    expect(answer).not.toContain("以阻塞结束");
    expect(answer).toContain("不会被结算");
    await surface.close();
  });

  test("an older server without a reviewsRunning block hides only that card", async () => {
    const surface = await runtimeScreen(() => json(RUNTIME));
    expect(surface.container.querySelector('[data-reviews-running="answer"]')).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });

  test("the Chinese face states the same answer and gate detail", async () => {
    const surface = await runtimeScreen(
      () => json(reviews({ answer: "blocked-deployment-gate" })),
      "zh_CN",
    );
    expect(surface.container.querySelector('[data-reviews-running="answer"]')?.textContent).toBe(
      "审查被部署门禁阻塞：本次部署的路由门禁未开启，队列中的投递会以阻塞结束。",
    );
    expect(surface.container.querySelector('[data-reviews-running="platform"]')?.textContent).toBe(
      "on — 允许审查",
    );
    await surface.close();
  });
});

describe("Workspaces screen", () => {
  test("loading renders the table skeleton", async () => {
    const surface = await workspacesScreen(never);
    expect(surface.container.querySelector('[data-slot="page-skeleton"]')).not.toBeNull();
    await surface.close();
  });

  test("a failed read renders the error state", async () => {
    const surface = await workspacesScreen(failed);
    expect(surface.container.querySelector('[data-slot="error-state"]')?.textContent).toContain(
      "Could not load the workspace list.",
    );
    await surface.close();
  });

  test("an empty list renders the empty state", async () => {
    const surface = await workspacesScreen(() => json({ workspaces: [] }));
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No workspaces");
    await surface.close();
  });

  test("rows show owner, counts, seat headroom, plan name and creation date", async () => {
    const surface = await workspacesScreen(() => json({ workspaces: WORKSPACES }));
    const acme = rowContaining(surface, "Acme");
    expect(acme?.textContent).toContain("acme");
    expect(acme?.querySelector('[data-slot="workspace-slug-tag"]')?.getAttribute("title")).toContain("ws_1");
    expect(acme?.textContent).toContain("octocat");
    expect(acme?.textContent).toContain("3");
    expect(acme?.textContent).toContain("1 pending");
    expect(acme?.textContent).toContain("2026-10-02");
    expect(acme?.querySelector('[data-slot="select-trigger"]')?.textContent).toBe("Free");
    expect(seatsCell(surface, "Acme")).toBe("3 / 5");
    expect(rowContaining(surface, "Guild")?.textContent).toContain("—");
    await surface.close();
  });

  test("an unlimited seat cap renders as —, never 0", async () => {
    const surface = await workspacesScreen(() => json({ workspaces: WORKSPACES }));
    expect(seatsCell(surface, "Guild")).toBe("—");
    expect(surface.text()).not.toContain("/ 0");
    await surface.close();
  });

  test("the plan picker issues exactly one PATCH for the chosen plan", async () => {
    const after = { ...WORKSPACES[0]!, planId: "pro", planName: "Pro" };
    let written = false;
    const surface = await workspacesScreen((request) => {
      if (request.method === "PATCH") {
        written = true;
        return json({ workspaceId: "ws_1", planId: "pro" });
      }
      return json({ workspaces: written ? [after] : WORKSPACES });
    });
    const row = rowContaining(surface, "Acme");
    const trigger = row?.querySelector('[data-slot="select-trigger"]') ?? null;
    await surface.openSelect(trigger);
    const picked = await surface.pickOption("Pro");
    expect(picked).not.toBeNull();

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe("/_internal_admin/api/workspaces/ws_1/plan");
    expect(patches[0]?.body).toEqual({ planId: "pro" });
    expect(rowContaining(surface, "Acme")?.querySelector('[data-slot="select-trigger"]')?.textContent).toBe("Pro");
    await surface.close();
  });

  test("a search asks the server for q and shows the matching counter", async () => {
    const respond = (request: Sent) =>
      json({
        workspaces: serverFiltered(WORKSPACES, request, (row) => [
          row.name,
          row.id,
          row.slug,
          row.ownerLogin,
        ]),
      });
    const surface = await workspacesScreen(respond);
    expect(surface.text()).toContain("2 / 2");
    await surface.type(listSearch(surface), "guild");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(surface.text()).toContain("Guild");
    expect(surface.container.querySelector("tbody")?.textContent).not.toContain("Acme");
    expect(surface.text()).toContain("1 / 1");
    expect(surface.sent.at(-1)?.url).toContain("q=guild");
    await surface.type(listSearch(surface), "octocat");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(surface.text()).toContain("Acme");
    expect(surface.text()).toContain("1 / 1");
    await surface.close();
  });

  test("a non-matching search shows the shared empty state, not the page one", async () => {
    const surface = await workspacesScreen((request) =>
      json({
        workspaces: serverFiltered(WORKSPACES, request, (row) => [row.name, row.id, row.slug]),
      }),
    );
    await surface.type(listSearch(surface), "zzz");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No matches");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).not.toContain("No workspaces");
    await surface.close();
  });

  test("an empty list with no query still shows the page empty state", async () => {
    const surface = await workspacesScreen(() => json({ workspaces: [] }));
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No workspaces");
    await surface.close();
  });

  test("a typed query over an empty table reads as no matches", async () => {
    const surface = await workspacesScreen(() => json({ workspaces: [] }));
    await surface.type(listSearch(surface), "zzz");
    const empty = surface.container.querySelector('[data-slot="empty-state"]');
    expect(empty?.textContent).toContain("No matches");
    expect(empty?.textContent).not.toContain("No workspaces");
    await surface.close();
  });

  test("an overlong query is clipped to the server's bound and keeps the screen", async () => {
    const surface = await workspacesScreen((request) =>
      json({
        workspaces: serverFiltered(WORKSPACES, request, (row) => [row.name, row.id, row.slug]),
      }),
    );
    await surface.type(listSearch(surface), "x".repeat(201));

    const sentQ = new URL(surface.sent.at(-1)?.url ?? "", "http://localhost").searchParams.get("q") ?? "";
    expect(sentQ.length).toBe(200);
    const input = listSearch(surface) as unknown as HTMLInputElement | null;
    expect(input?.value.length).toBe(200);
    expect(surface.container.querySelector('[data-slot="error-state"]')).toBeNull();
    await surface.close();
  });

  test("a failed search keeps the input and stale rows, and Retry recovers", async () => {
    let failing = false;
    const surface = await workspacesScreen((request) =>
      failing
        ? failed()
        : json({
            workspaces: serverFiltered(WORKSPACES, request, (row) => [row.name, row.id, row.slug]),
          }),
    );
    failing = true;
    await surface.type(listSearch(surface), "guild");

    expect(surface.container.querySelector('[data-slot="error-state"]')).toBeNull();
    expect(listSearch(surface)).not.toBeNull();
    expect(surface.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not load the workspace list.",
    );
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(2);

    failing = false;
    const retry = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    );
    await surface.click(retry ?? null);

    expect(surface.container.querySelector('[role="alert"]')).toBeNull();
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(surface.text()).toContain("Guild");
    expect(surface.text()).toContain("1 / 1");
    await surface.close();
  });

  test("a successful slug change refetches the filtered rows, so a row that no longer matches leaves", async () => {
    const row = {
      ...WORKSPACES[0]!,
      id: "ws_old",
      name: "Northwind",
      slug: "old-co",
    };
    let slug = "old-co";
    const surface = await workspacesScreen((request) => {
      if (request.method === "PATCH") {
        slug = "fresh-co";
        return json({ workspaceId: "ws_old", slug });
      }
      return json({
        workspaces: serverFiltered([{ ...row, slug }, WORKSPACES[1]!], request, (item) => [
          item.name,
          item.id,
          item.slug,
        ]),
      });
    });

    await surface.type(listSearch(surface), "old-co");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(surface.text()).toContain("1 / 1");

    const action = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Edit slug",
    );
    await surface.click(action ?? null);
    await surface.type('[data-slot="dialog-content"] input', "fresh-co");
    await act(async () => {
      surface.win.document
        .querySelector('[data-slot="dialog-content"] form')
        ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    // The server-owned search result is refetched under the active query: the
    // renamed row cannot match it, and the total no longer counts it.
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(surface.container.querySelector("tbody")?.textContent ?? "").not.toContain("Northwind");
    expect(surface.text()).toContain("0 / 0");
    expect(surface.sent.at(-1)?.url).toContain("q=old-co");
    await surface.close();
  });

  test("a slug rename that empties the last page restarts on a valid page with q kept", async () => {
    let slug = "co-guild";
    const surface = await workspacesScreen((request) => {
      if (request.method === "PATCH") {
        slug = "guild";
        return json({ workspaceId: "ws_2", slug });
      }
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      const matching = serverFiltered(
        [{ ...WORKSPACES[0]!, slug: "co-alpha" }, { ...WORKSPACES[1]!, slug }],
        request,
        (row) => [row.name, row.id, row.slug],
      );
      return json({
        workspaces: matching.slice(page - 1, page),
        officialWorkspaceId: null,
        pagination: { page, limit: 1, total: matching.length, totalPages: Math.ceil(matching.length) },
      });
    });
    const button = (label: string) =>
      [...surface.container.querySelectorAll("button")].filter((node) => node.textContent === label).at(-1) ??
      null;

    await surface.type(listSearch(surface), "co");
    expect(rowContaining(surface, "Acme")).not.toBeNull();
    expect(surface.text()).toContain("Page 1 of 2");
    await surface.click(button("Next"));
    expect(rowContaining(surface, "Guild")).not.toBeNull();
    expect(surface.text()).toContain("Page 2 of 2");

    // The only row on page 2 stops matching the active query, so page 2 no
    // longer exists: the screen must land on a page that still has rows.
    await surface.click(button("Edit slug"));
    await surface.type('[data-slot="dialog-content"] input', "guild");
    await act(async () => {
      surface.win.document
        .querySelector('[data-slot="dialog-content"] form')
        ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    expect(surface.text()).toContain("Page 1 of 1");
    expect(rowContaining(surface, "Acme")).not.toBeNull();
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    const last = surface.sent.filter((request) => request.method === "GET").at(-1)?.url ?? "";
    expect(last).toContain("page=1");
    expect(last).toContain("q=co");
    await surface.close();
  });

  test("a zh_CN render shows Chinese copy for the page and the search control", async () => {
    const surface = await workspacesScreen(
      (request) =>
        json({
          workspaces: serverFiltered(WORKSPACES, request, (row) => [row.name, row.id, row.slug]),
        }),
      "zh_CN",
    );
    expect(surface.text()).toContain("所有在线工作区。");
    const input = listSearch(surface);
    expect(input?.getAttribute("placeholder")).toBe("搜索");
    expect(surface.text()).toContain("2 / 2");
    await surface.type(listSearch(surface), "zzz");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("无匹配结果");
    await surface.close();
  });

  test("the pager asks the server for the next page and keeps the document", async () => {
    const surface = await workspacesScreen((request) => {
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      return json({
        workspaces: page === 2 ? [WORKSPACES[1]!] : [WORKSPACES[0]!],
        officialWorkspaceId: null,
        pagination: { page, limit: 1, total: 2, totalPages: 2 },
      });
    });
    // The official-workspace card's picker has its own pager above the table's.
    const navButton = (label: string) =>
      [...surface.container.querySelectorAll("button")].filter((node) => node.textContent === label).at(-1) ??
      null;
    const disabled = (label: string): boolean | undefined =>
      (navButton(label) as unknown as HTMLButtonElement | null)?.disabled;

    expect(surface.text()).toContain("Page 1 of 2");
    expect(surface.text()).toContain("1 / 2");
    expect(rowContaining(surface, "Acme")).not.toBeNull();
    expect(disabled("Previous")).toBe(true);

    await surface.click(navButton("Next"));
    expect(surface.sent.filter((request) => request.method === "GET").at(-1)?.url).toContain(
      "page=2",
    );
    expect(rowContaining(surface, "Guild")).not.toBeNull();
    expect(rowContaining(surface, "Acme")).toBeNull();
    expect(surface.text()).toContain("Page 2 of 2");
    expect(disabled("Previous")).toBe(false);
    expect(disabled("Next")).toBe(true);
    await surface.close();
  });

  test("a plan id outside the catalogue keeps the server's name", async () => {
    const legacy = [{ ...WORKSPACES[0]!, planId: "legacy-tier", planName: "Legacy Tier" }];
    const surface = await workspacesScreen(() => json({ workspaces: legacy }), "zh_CN");
    const trigger = rowContaining(surface, "Acme")?.querySelector('[data-slot="select-trigger"]') ?? null;
    await surface.openSelect(trigger);
    const labels = [...surface.win.document.querySelectorAll('[role="option"]')].map(
      (node) => node.textContent,
    );
    expect(labels).toContain("Legacy Tier");
    expect(labels).toContain("专业版");
    expect(labels).toContain("无限版");
    await surface.close();
  });

  test("a zh_CN render localises the plan picker's catalogue labels", async () => {
    const surface = await workspacesScreen(() => json({ workspaces: WORKSPACES }), "zh_CN");
    const trigger = rowContaining(surface, "Acme")?.querySelector('[data-slot="select-trigger"]') ?? null;
    expect(trigger?.textContent).toBe("免费版");
    await surface.openSelect(trigger);
    const labels = [...surface.win.document.querySelectorAll('[role="option"]')].map(
      (node) => node.textContent,
    );
    expect(labels).toContain("免费版");
    expect(labels).toContain("专业版");
    expect(labels).toContain("无限版");
    await surface.close();
  });

  test("a refused plan change in zh_CN keeps a localised primary message with the server detail secondary", async () => {
    const surface = await workspacesScreen(
      (request) =>
        request.method === "PATCH"
          ? json({ error: "seat limit reached" }, 403)
          : json({ workspaces: WORKSPACES }),
      "zh_CN",
    );
    const row = rowContaining(surface, "Acme");
    await surface.openSelect(row?.querySelector('[data-slot="select-trigger"]') ?? null);
    await surface.pickOption("专业版");

    const alert = surface.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("无法更改 Acme 的套餐。");
    expect(alert?.textContent).toContain("服务器返回：seat limit reached");
    expect(rowContaining(surface, "Acme")?.querySelector('[data-slot="select-trigger"]')?.textContent).toBe("免费版");
    await surface.close();
  });

  test("the slug dialog starts at the current slug, submits one PATCH and updates the row", async () => {
    const after = { ...WORKSPACES[0]!, slug: "acme-hq" };
    let written = false;
    const surface = await workspacesScreen((request) => {
      if (request.method === "PATCH") {
        written = true;
        return json({ workspaceId: "ws_1", slug: "acme-hq" });
      }
      return json({ workspaces: written ? [after, WORKSPACES[1]!] : WORKSPACES });
    });
    expect(rowContaining(surface, "Acme")?.textContent).toContain("acme");

    const action = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Edit slug",
    );
    await surface.click(action ?? null);
    const input = surface.win.document.querySelector('[data-slot="dialog-content"] input') as DomElement | null;
    expect((input as unknown as HTMLInputElement | null)?.value).toBe("acme");
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);

    await surface.type('[data-slot="dialog-content"] input', "acme-hq");
    await act(async () => {
      surface.win.document
        .querySelector('[data-slot="dialog-content"] form')
        ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe("/_internal_admin/api/workspaces/ws_1/slug");
    expect(patches[0]?.body).toEqual({ slug: "acme-hq" });
    expect(surface.win.document.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(rowContaining(surface, "Acme")?.textContent).toContain("acme-hq");
    await surface.close();
  });

  test("the save button is disabled while the draft equals the stored slug", async () => {
    const surface = await workspacesScreen(() => json({ workspaces: WORKSPACES }));
    const action = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Edit slug",
    );
    await surface.click(action ?? null);

    const save = () =>
      [...surface.win.document.querySelectorAll('[data-slot="dialog-content"] button')].find(
        (button) => button.textContent === "Save",
      ) as unknown as HTMLButtonElement | undefined;
    expect(save()?.disabled).toBe(true);
    await surface.type('[data-slot="dialog-content"] input', "acme-hq");
    expect(save()?.disabled).toBe(false);
    await surface.type('[data-slot="dialog-content"] input', "acme");
    expect(save()?.disabled).toBe(true);
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    await surface.close();
  });

  test("a refused slug write keeps the dialog open with the localised primary message", async () => {
    const surface = await workspacesScreen(
      (request) => (request.method === "PATCH" ? json({ error: "slug is reserved" }, 409) : json({ workspaces: WORKSPACES })),
      "zh_CN",
    );
    const action = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "编辑 slug",
    );
    await surface.click(action ?? null);
    await surface.type('[data-slot="dialog-content"] input', "members");
    await act(async () => {
      surface.win.document
        .querySelector('[data-slot="dialog-content"] form')
        ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
    expect(dialog).not.toBeNull();
    const alert = dialog?.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("无法更改 Acme 的 slug。");
    expect(alert?.textContent).toContain("服务器返回：slug is reserved");
    expect(surface.container.querySelector('[role="alert"]')).toBeNull();
    expect(rowContaining(surface, "Acme")?.textContent).toContain("acme");
    await surface.close();
  });

  test("an urgent keystroke re-renders the page shell but not the memoized table", async () => {
    let rowReads = 0;
    const row = {
      get id() {
        rowReads += 1;
        return "ws_1";
      },
      name: "Acme",
      slug: "acme",
      ownerLogin: "octocat",
      memberCount: 3,
      pendingInviteCount: 1,
      planId: "free",
      planName: "Free",
      includedMembers: 5,
      createdAt: "2026-10-02T09:00:00.000Z",
    } as unknown as WorkspaceRow;
    const rows = [row];
    const noop = (): void => {};
    const { win, cleanup } = installDom("http://localhost/_internal_admin");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const view = (tick: number, nextRows: WorkspaceRow[]) =>
      createElement(
        "div",
        null,
        createElement("span", { "data-tick": String(tick) }, String(tick)),
        createElement(WorkspacesTable, {
          locale: "en" as const,
          rows: nextRows,
          query: "",
          busy: false,
          onPlanChange: noop,
          onEditSlug: noop,
          onOpenGrant: noop,
        }),
      );
    try {
      await act(async () => root.render(view(0, rows)));
      const rendered = rowReads;
      expect(rendered).toBeGreaterThan(0);

      // The search field's own keystroke updates the page (tick), while the
      // deferred query — and therefore every table prop — is unchanged.
      await act(async () => root.render(view(1, rows)));
      expect(rowReads).toBe(rendered);

      // The deferred value committing yields new rows, so the table renders.
      await act(async () => root.render(view(2, [...rows])));
      expect(rowReads).toBeGreaterThan(rendered);
    } finally {
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("Workspaces screen — official workspace card", () => {
  async function page(
    officialWorkspaceId: string | null,
    respond: Respond = () => json({ workspaces: WORKSPACES }),
    locale: "en" | "zh_CN" = "en",
  ): Promise<Surface> {
    return mount(createElement(WorkspacesPage, { locale }), (request) =>
      request.method === "GET" && new URL(request.url, "http://localhost").pathname.endsWith("/api/workspaces")
        ? json({
            workspaces: WORKSPACES,
            officialWorkspaceId,
            officialWorkspaceName:
              officialWorkspaceId === null
                ? null
                : (WORKSPACES.find((row) => row.id === officialWorkspaceId)?.name ?? null),
          })
        : respond(request),
    );
  }

  const designation = (surface: Surface): string =>
    surface.container.querySelector("[data-official-workspace]")?.textContent ?? "";

  const button = (surface: Surface, label: string): DomElement | null =>
    [...surface.container.querySelectorAll("button")].find((node) => node.textContent === label) ?? null;

  test("the card names the designated workspace and its id", async () => {
    const surface = await page("ws_1");
    expect(surface.text()).toContain("Official workspace");
    expect(designation(surface)).toBe("Acme");
    expect(
      surface.container.querySelector('[data-official-workspace="ws_1"]')?.parentElement?.textContent,
    ).toContain("ws_1");
    await surface.close();
  });

  test("no designation paints no selection and withholds Save until the selector changes", async () => {
    const surface = await page(null);
    const trigger = surface.container.querySelector("#official-workspace");
    expect(trigger?.hasAttribute("data-placeholder")).toBe(true);
    expect((button(surface, "Save") as unknown as HTMLButtonElement | null)?.disabled).toBe(true);

    await surface.openSelect(trigger);
    await surface.pickOption("Guild");
    expect((button(surface, "Save") as unknown as HTMLButtonElement | null)?.disabled).toBe(false);
    await surface.close();
  });

  test("a submit with no explicit pick writes nothing, designated or not", async () => {
    const submit = async (surface: Surface): Promise<void> => {
      const form = surface.container.querySelector("form");
      await act(async () => {
        form?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {});
    };

    const designated = await page("ws_1");
    await submit(designated);
    expect(designated.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    expect(designation(designated)).toBe("Acme");

    await designated.openSelect(designated.container.querySelector("#official-workspace"));
    await designated.pickOption("Acme");
    expect((button(designated, "Save") as unknown as HTMLButtonElement | null)?.disabled).toBe(true);
    await submit(designated);
    expect(designated.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    await designated.close();

    const empty = await page(null);
    await submit(empty);
    expect(empty.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    expect(designation(empty)).toBe("Not specified");
    await empty.close();
  });

  test("the picker's search box is outside the designation form, so Enter cannot submit it", async () => {
    const surface = await page(null);
    await surface.openSelect(surface.container.querySelector("#official-workspace"));
    await surface.pickOption("Guild");
    expect((button(surface, "Save") as unknown as HTMLButtonElement | null)?.disabled).toBe(false);

    const search = surface.container.querySelector(
      'input[type="search"]',
    ) as unknown as HTMLInputElement;
    // Implicit submission follows form ownership: a search box owned by no
    // form cannot submit the platform-wide designation write.
    expect(search.form).toBeNull();
    const submits = surface.container.querySelectorAll('button[type="submit"]');
    expect(submits).toHaveLength(1);
    expect(submits[0]?.textContent).toBe("Save");

    await surface.type(search as unknown as DomElement, "guild");
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    await surface.close();
  });

  test("no designation reads as the empty state and withholds Clear", async () => {
    const surface = await page(null);
    expect(
      surface.container.querySelector('[data-official-workspace="none"]')?.textContent,
    ).toBe("Not specified");
    expect((button(surface, "Clear") as unknown as HTMLButtonElement | null)?.disabled).toBe(true);
    await surface.close();
  });

  test("Save writes the selected workspace with one PATCH and updates the card", async () => {
    const surface = await page("ws_1");
    expect((button(surface, "Save") as unknown as HTMLButtonElement | null)?.disabled).toBe(true);

    await surface.openSelect(surface.container.querySelector("#official-workspace"));
    await surface.pickOption("Guild");
    await surface.click(button(surface, "Save"));

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe("/_internal_admin/api/official-workspace");
    expect(patches[0]?.body).toEqual({ workspaceId: "ws_2" });
    expect(designation(surface)).toBe("Guild");
    expect(surface.container.querySelector('[role="status"]')?.textContent).toContain(
      "Official workspace saved.",
    );
    await surface.close();
  });

  test("Clear writes null — an explicit action, never an empty save", async () => {
    const surface = await page("ws_1");
    await surface.click(button(surface, "Clear"));

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe("/_internal_admin/api/official-workspace");
    expect(patches[0]?.body).toEqual({ workspaceId: null });
    expect(
      surface.container.querySelector('[data-official-workspace="none"]')?.textContent,
    ).toBe("Not specified");
    expect(surface.container.querySelector('[role="status"]')?.textContent).toContain(
      "Shares already granted stay revocable.",
    );
    await surface.close();
  });

  test("Clear stays available when a search leaves the page with no rows", async () => {
    const surface = await mount(createElement(WorkspacesPage, { locale: "en" }), (request) => {
      if (request.method === "PATCH") return json({ workspaceId: null });
      const q = new URL(request.url, "http://localhost").searchParams.get("q") ?? "";
      const rows = q === "" ? WORKSPACES : [];
      return json({
        workspaces: rows,
        officialWorkspaceId: "ws_1",
        officialWorkspaceName: "Acme",
        pagination: { page: 1, limit: 50, total: rows.length, totalPages: rows.length === 0 ? 0 : 1 },
      });
    });

    expect((button(surface, "Clear") as unknown as HTMLButtonElement | null)?.disabled).toBe(false);
    await surface.type(listSearch(surface), "zzz");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(0);

    const clear = button(surface, "Clear");
    expect(clear).not.toBeNull();
    expect((clear as unknown as HTMLButtonElement | null)?.disabled).toBe(false);
    await surface.click(clear);

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toEqual({ workspaceId: null });
    expect(
      surface.container.querySelector('[data-official-workspace="none"]')?.textContent,
    ).toBe("Not specified");
    await surface.close();
  });

  test("a refused write keeps the localised primary message with the server detail secondary", async () => {
    const surface = await page("ws_1", (request) =>
      request.method === "PATCH"
        ? json({ error: "workspace not found" }, 400)
        : json({ workspaces: WORKSPACES }),
    );
    await surface.click(button(surface, "Clear"));

    const alert = surface.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not change the official workspace.");
    expect(alert?.textContent).toContain("Server: workspace not found");
    expect(designation(surface)).toBe("Acme");
    await surface.close();
  });

  test("the card is fed by the list read, never a second runtime request", async () => {
    const surface = await page("ws_1");
    expect(designation(surface)).toBe("Acme");
    expect(surface.sent.filter((request) => request.url.endsWith("/api/runtime"))).toHaveLength(0);
    await surface.close();
  });

  test("names a designation outside the current page from the server payload", async () => {
    const surface = await mount(createElement(WorkspacesPage, { locale: "en" }), (request) => {
      if (request.method !== "GET") return json({});
      return json({
        workspaces: [WORKSPACES[1]!],
        officialWorkspaceId: "ws_old",
        officialWorkspaceName: "Old Hall",
        pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
      });
    });

    expect(designation(surface)).toBe("Old Hall");
    expect(surface.container.querySelector('[data-official-workspace="ws_old"]')).not.toBeNull();
    await surface.close();
  });

  test("a zero-match table search keeps the designation, and its picker still reaches workspaces outside that page", async () => {
    const surface = await mount(createElement(WorkspacesPage, { locale: "en" }), (request) => {
      if (request.method === "PATCH") return json({ workspaceId: "ws_2" });
      const q = new URL(request.url, "http://localhost").searchParams.get("q") ?? "";
      const rows = q === "" ? [WORKSPACES[0]!] : q === "guild" ? [WORKSPACES[1]!] : [];
      return json({
        workspaces: rows,
        officialWorkspaceId: null,
        officialWorkspaceName: null,
        pagination: { page: 1, limit: 50, total: rows.length, totalPages: rows.length === 0 ? 0 : 1 },
      });
    });

    // The table page holds only Acme; a zero-match query empties it.
    await surface.type(listSearch(surface), "zzz");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(surface.container.querySelector("#official-workspace")).not.toBeNull();
    expect((button(surface, "Save") as unknown as HTMLButtonElement | null)?.disabled).toBe(true);

    // The card picker searches on its own, so Guild is designatable even
    // though it is on no table page the operator can see.
    const cardSearch = surface.container.querySelector('input[type="search"]');
    await surface.type(cardSearch as DomElement, "guild");
    expect(surface.sent.some((request) => request.url.includes("q=guild"))).toBe(true);
    await surface.openSelect(surface.container.querySelector("#official-workspace"));
    await surface.pickOption("Guild");
    await surface.click(button(surface, "Save"));

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toEqual({ workspaceId: "ws_2" });
    expect(designation(surface)).toBe("Guild");
    await surface.close();
  });

  test("the picker keeps showing an off-page designation and retains a searched pick across query resets", async () => {
    const surface = await mount(createElement(WorkspacesPage, { locale: "en" }), (request) => {
      const q = new URL(request.url, "http://localhost").searchParams.get("q") ?? "";
      const rows = q === "guild" ? [WORKSPACES[1]!] : [WORKSPACES[0]!];
      return json({
        workspaces: rows,
        officialWorkspaceId: "ws_old",
        officialWorkspaceName: "Old Hall",
        pagination: { page: 1, limit: 50, total: rows.length, totalPages: 1 },
      });
    });

    const trigger = (): DomElement | null => surface.container.querySelector("#official-workspace");
    expect(trigger()?.hasAttribute("data-placeholder")).toBe(false);
    expect(trigger()?.textContent).toContain("Old Hall");

    const cardSearch = surface.container.querySelector('input[type="search"]');
    await surface.type(cardSearch as DomElement, "guild");
    await surface.openSelect(trigger());
    await surface.pickOption("Guild");

    await surface.type(cardSearch as DomElement, "");
    expect(trigger()?.hasAttribute("data-placeholder")).toBe(false);
    expect(trigger()?.textContent).toContain("Guild");
    expect((button(surface, "Save") as unknown as HTMLButtonElement | null)?.disabled).toBe(false);
    await surface.close();
  });
});


describe("Workspace billing Sheet (Variant B)", () => {
  const LOT_PAGE_SIZE = 10;
  const LOT_TOTAL = 25;
  const LEDGER_TOTAL = 32;

  const lotFixture = (index: number) => ({
    id: index === 0 ? "lot_000_long_abcdefgh" : `lot_${String(index).padStart(3, "0")}_abcdefghijk`,
    source: ["comp", "subscription", "free", "top_up"][index % 4]!,
    grantedMicros: 100_000_000,
    remainingMicros: index === 1 ? 0 : 75_000_000,
    expiresAt: index === 2 ? "2020-01-01T00:00:00.000Z" : null,
    createdAt: "2026-11-15T00:00:00.000Z",
  });

  const entryFixture = (index: number) => {
    const kind = ["grant", "consume", "expire", "revoke", "adjust"][index % 5]!;
    return {
      id: `entry_${String(index).padStart(3, "0")}_zyxwvutsrqp`,
      lotId: index % 2 === 0 ? "lot_000_long_abcdefgh" : null,
      lotSource: index % 2 === 0 ? "comp" : null,
      kind,
      amountMicros:
        kind === "grant"
          ? 100_000_000
          : kind === "consume"
            ? -25_000_000
            : kind === "adjust"
              ? 5_000_000
              : -10_000_000,
      createdAt: "2026-11-16T12:34:56.000Z",
    };
  };

  const billingFixture = (lotsPage = 1, ledgerPage = 1, limit = LOT_PAGE_SIZE) => {
    const lotStart = (lotsPage - 1) * limit;
    const ledgerStart = (ledgerPage - 1) * limit;
    return {
      workspace: { id: "ws_1", name: "Acme", slug: "acme" },
      plan: { id: "pro", name: "Pro" },
      subscription: {
        status: "active",
        paymentStatus: "current",
        currentPeriodStart: "2026-11-15T00:00:00.000Z",
        currentPeriodEnd: "2026-12-15T00:00:00.000Z",
        cancelAtPeriodEnd: false,
        graceUntil: "2026-12-20T00:00:00.000Z",
        catalogVersionId: null,
      },
      projection: {
        balanceMicros: 75_000_000,
        reservedMicros: 12_500_000,
        includedRemainingMicros: 62_500_000,
        updatedAt: "2026-11-16T00:00:00.000Z",
      },
      lots: Array.from({ length: Math.min(limit, Math.max(0, LOT_TOTAL - lotStart)) }, (_, i) =>
        lotFixture(lotStart + i),
      ),
      ledger: Array.from({ length: Math.min(limit, Math.max(0, LEDGER_TOTAL - ledgerStart)) }, (_, i) =>
        entryFixture(ledgerStart + i),
      ),
      inbox: [],
      deferred: [],
      pagination: {
        lots: { page: lotsPage, limit, total: LOT_TOTAL, pageCount: Math.ceil(LOT_TOTAL / limit) },
        ledger: {
          page: ledgerPage,
          limit,
          total: LEDGER_TOTAL,
          pageCount: Math.ceil(LEDGER_TOTAL / limit),
        },
        inbox: { page: 1, limit, total: 0, pageCount: 0 },
      },
      totals: { lots: LOT_TOTAL, ledger: LEDGER_TOTAL, inbox: 0, deferred: 0 },
    };
  };

  const defaultBillingRespond = (request: Sent): Response => {
    const url = new URL(request.url, "http://localhost");
    return json(
      billingFixture(
        Number(url.searchParams.get("lotsPage") ?? "1"),
        Number(url.searchParams.get("ledgerPage") ?? "1"),
        Number(url.searchParams.get("limit") ?? String(LOT_PAGE_SIZE)),
      ),
    );
  };

  const sheetContent = (surface: Surface): DomElement | null =>
    surface.win.document.querySelector('[data-slot="sheet-content"]');

  const billingRowButton = (surface: Surface, rowLabel: string, action: string): DomElement | null =>
    [...(rowContaining(surface, rowLabel)?.querySelectorAll("button") ?? [])].find(
      (node) => node.textContent === action,
    ) ?? null;

  async function selectSheetTab(surface: Surface, prefix: string): Promise<void> {
    const trigger = [...surface.win.document.querySelectorAll('[data-slot="tabs-trigger"]')].find(
      (node) => node.textContent?.startsWith(prefix),
    );
    await act(async () => {
      trigger?.dispatchEvent(
        new surface.win.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    await act(async () => {});
  }

  async function pressEscape(surface: Surface): Promise<void> {
    await act(async () => {
      surface.win.document.dispatchEvent(
        new surface.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {});
  }

  test("opens a wide right-side Sheet with identity/copy, summary strip, live counts and structured lots columns", async () => {
    const copied: string[] = [];
    const surface = await workspacesScreen((request) =>
      request.url.includes("/api/workspaces/ws_1/billing")
        ? defaultBillingRespond(request)
        : json({ workspaces: WORKSPACES }),
    );
    Object.defineProperty(surface.win.navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value: string) => void copied.push(value) },
    });
    surface.win.document.documentElement.setAttribute("data-surface", "ops");
    try {
      await surface.click(billingRowButton(surface, "Acme", "Billing"));
      const sheet = sheetContent(surface);
      expect(sheet).not.toBeNull();
      expect(sheet?.getAttribute("role")).toBe("dialog");
      expect(sheet?.getAttribute("aria-modal")).toBe("true");
      expect(sheet?.className).toContain("right-0");
      expect(sheet?.className).toContain("sm:max-w-4xl");
      expect(sheet?.className).toContain("w-full");
      expect(surface.win.document.querySelector('[data-slot="dialog-content"]')).toBeNull();
      expect(sheet?.closest('[data-surface="ops"]')).not.toBeNull();

      expect(sheet?.textContent).toContain("Acme");
      expect(sheet?.textContent).toContain("acme");
      expect(sheet?.textContent).toContain("ws_1");
      await surface.click(sheet?.querySelector('button[aria-label="Copy ID"]') ?? null);
      expect(copied).toContain("ws_1");

      const summary = sheet?.querySelector('[data-slot="billing-summary"]');
      expect(summary).not.toBeNull();
      for (const expected of [
        "Pro",
        "active",
        "current",
        "2026-12-20",
        "2026-11-15",
        "2026-12-15",
        "75.00 Credits",
        "12.50 Credits",
        "62.50 Credits",
      ]) {
        expect(summary?.textContent).toContain(expected);
      }

      const triggers = [...(sheet?.querySelectorAll('[role="tab"]') ?? [])];
      expect(triggers.map((node) => node.textContent)).toEqual([
        "Credit lots (25)",
        "Credit ledger (32)",
        "Billing event inbox (0)",
      ]);
      expect(triggers[0]?.getAttribute("aria-selected")).toBe("true");
      expect(sheet?.querySelectorAll('[role="tabpanel"]:not([hidden])')).toHaveLength(1);
      for (const inactive of sheet?.querySelectorAll('[role="tabpanel"][data-state="inactive"]') ?? []) {
        expect(inactive.hasAttribute("hidden")).toBe(true);
      }

      const panel = sheet?.querySelector('[role="tabpanel"]:not([hidden])');
      expect(panel?.getAttribute("data-state")).toBe("active");
      const headers = [...(panel?.querySelectorAll("th") ?? [])].map((node) => node.textContent);
      expect(headers).toEqual([
        "Source",
        "Status",
        "Remaining / granted (Credits)",
        "Expires (UTC)",
        "Created (UTC)",
        "Lot ID",
      ]);
      expect(panel?.textContent).toContain("Comp grant");
      expect(panel?.textContent).toContain("75.00 Credits / 100.00 Credits");
      expect(panel?.textContent).toContain("2026-11-15");
      expect(panel?.textContent).toContain("UTC");
      expect(panel?.textContent).not.toContain("Entry ID");

      const badges = [...(panel?.querySelectorAll('[data-slot="status-badge"]') ?? [])].map(
        (node) => node.textContent,
      );
      for (const label of ["Active", "Depleted", "Expired"]) expect(badges).toContain(label);

      const lotIdCode = panel?.querySelector('code[title="lot_000_long_abcdefgh"]');
      expect(lotIdCode).not.toBeNull();
      expect(lotIdCode?.textContent?.length).toBeLessThan("lot_000_long_abcdefgh".length);
      await surface.click(panel?.querySelector('button[aria-label="Copy lot ID"]') ?? null);
      expect(copied).toContain("lot_000_long_abcdefgh");
    } finally {
      await surface.close();
    }
  });

  test("lots and ledger tabs paginate independently with LongListPagination, keep inactive panels hidden, and retain rows on failed page retry", async () => {
    const failPages = new Set(["ledger:2"]);
    const surface = await mount(
      createElement(WorkspaceBillingSheet, {
        locale: "en" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      (request) => {
        const url = new URL(request.url, "http://localhost");
        const lotsPage = url.searchParams.get("lotsPage") ?? "1";
        const ledgerPage = url.searchParams.get("ledgerPage") ?? "1";
        if (failPages.has(`lots:${lotsPage}`)) return json({ error: "lots unavailable" }, 503);
        if (failPages.has(`ledger:${ledgerPage}`)) return json({ error: "ledger unavailable" }, 503);
        return defaultBillingRespond(request);
      },
    );
    const activePanel = () =>
      sheetContent(surface)?.querySelector('[role="tabpanel"]:not([hidden])') ?? null;
    const activePagerDisabled = () =>
      [...(activePanel()?.querySelectorAll('[data-slot="long-list-nav"] button') ?? [])].map(
        (button) => (button as unknown as HTMLButtonElement).disabled,
      );
    const bannerRetry = () =>
      sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"] button') ?? null;
    try {
      const hasRow = (id: string) =>
        sheetContent(surface)?.querySelector(`code[title="${id}"]`) != null;
      expect(
        sheetContent(surface)?.querySelectorAll('[data-slot="long-list-pagination"][data-mode="paged"]'),
      ).toHaveLength(1);
      expect(hasRow("lot_000_long_abcdefgh")).toBe(true);

      await selectSheetTab(surface, "Credit ledger");
      let sheet = sheetContent(surface)!;
      expect(sheet.querySelectorAll('[role="tabpanel"]:not([hidden])')).toHaveLength(1);
      for (const inactive of sheet.querySelectorAll('[role="tabpanel"][data-state="inactive"]')) {
        expect(inactive.hasAttribute("hidden")).toBe(true);
      }
      expect(sheet.querySelector('[role="tabpanel"]:not([hidden])')?.getAttribute("data-state")).toBe("active");
      const ledgerHeaders = [...sheet.querySelectorAll("th")].map((node) => node.textContent);
      expect(ledgerHeaders).toEqual([
        "Type",
        "Amount (Credits)",
        "Source lot",
        "Created (UTC)",
        "Entry ID",
      ]);
      expect(sheet.textContent).toContain("+100.00 Credits");
      expect(sheet.textContent).toContain("-25.00 Credits");
      expect(sheet.textContent).toContain("2026-11-16");

      // Ledger page 2 fails: page 1 rows stay mounted and banner retry re-requests ledgerPage=2.
      await surface.click(sheet.querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      sheet = sheetContent(surface)!;
      expect(sheet.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(sheet.querySelector('[data-slot="billing-refresh-error"]')).not.toBeNull();
      expect(hasRow("entry_000_zyxwvutsrqp")).toBe(true);
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 1 of 4");
      expect(activePagerDisabled()).toEqual([true, true]);
      const failedPager = activePanel()?.querySelector('[data-slot="long-list-pagination"]');
      expect(failedPager?.getAttribute("aria-busy")).not.toBe("true");
      expect(failedPager?.querySelector("nav")?.getAttribute("aria-busy")).not.toBe("true");
      expect(failedPager?.querySelector('[data-slot="long-list-status"]')?.textContent).not.toContain(
        "Loading",
      );
      expect(surface.win.document.activeElement === bannerRetry()).toBe(true);
      const beforeLedgerRetry = surface.sent.length;
      failPages.delete("ledger:2");
      await surface.click(bannerRetry());
      const ledgerRetryUrls = surface.sent
        .slice(beforeLedgerRetry)
        .map((request) => new URL(request.url, "http://localhost"));
      expect(ledgerRetryUrls).toHaveLength(1);
      expect(ledgerRetryUrls[0]?.searchParams.get("ledgerPage")).toBe("2");
      expect(hasRow("entry_010_zyxwvutsrqp")).toBe(true);
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 2 of 4");
      expect(activePagerDisabled()).toEqual([false, false]);

      // Lots page is still at 1 independently, then reaches page 2.
      await selectSheetTab(surface, "Credit lots");
      sheet = sheetContent(surface)!;
      expect(sheet.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("1");
      await surface.click(sheet.querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(hasRow("lot_010_abcdefghijk")).toBe(true);
      expect(sheetContent(surface)?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("2");

      // Switching to ledger and back preserves lots page 2; a failed lots page 3 keeps page 2 rows and retries page 3.
      await selectSheetTab(surface, "Credit ledger");
      expect(sheetContent(surface)?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("2");
      expect(hasRow("entry_010_zyxwvutsrqp")).toBe(true);
      await selectSheetTab(surface, "Credit lots");
      failPages.add("lots:3");
      await surface.click(sheetContent(surface)?.querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(sheetContent(surface)?.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]')).not.toBeNull();
      expect(hasRow("lot_010_abcdefghijk")).toBe(true);
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 2 of 3");
      expect(activePagerDisabled()).toEqual([true, true]);
      expect(surface.win.document.activeElement === bannerRetry()).toBe(true);
      const beforeLotsRetry = surface.sent.length;
      failPages.delete("lots:3");
      await surface.click(bannerRetry());
      const lotsRetryUrl = new URL(surface.sent[beforeLotsRetry]!.url, "http://localhost");
      expect(lotsRetryUrl.searchParams.get("lotsPage")).toBe("3");
      expect(hasRow("lot_020_abcdefghijk")).toBe(true);
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 3 of 3");
      expect(activePagerDisabled()).toEqual([false, true]);
    } finally {
      await surface.close();
    }
  });

  test("a failed lots page renders the banner and names the loaded page", async () => {
    let failLotsPage3 = true;
    const surface = await mount(
      createElement(WorkspaceBillingSheet, {
        locale: "en" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      (request) => {
        const url = new URL(request.url, "http://localhost");
        if (failLotsPage3 && url.searchParams.get("lotsPage") === "3") {
          return json({ error: "lots unavailable" }, 503);
        }
        return defaultBillingRespond(request);
      },
    );
    const activePanel = () =>
      sheetContent(surface)?.querySelector('[role="tabpanel"]:not([hidden])') ?? null;
    const activePagerDisabled = () =>
      [...(activePanel()?.querySelectorAll('[data-slot="long-list-nav"] button') ?? [])].map(
        (button) => (button as unknown as HTMLButtonElement).disabled,
      );
    const bannerRetry = () =>
      sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"] button') ?? null;
    try {
      await surface.click(activePanel()?.querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 2 of 3");

      await surface.click(activePanel()?.querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(activePanel()?.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]')).not.toBeNull();
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 2 of 3");
      expect(activePagerDisabled()).toEqual([true, true]);
      expect(surface.win.document.activeElement === bannerRetry()).toBe(true);
      const failedPager = activePanel()?.querySelector('[data-slot="long-list-pagination"]');
      expect(failedPager?.getAttribute("aria-busy")).not.toBe("true");
      expect(failedPager?.querySelector('[data-slot="long-list-status"]')?.textContent).not.toContain(
        "Loading",
      );

      await selectSheetTab(surface, "Credit ledger");
      expect(activePanel()?.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 1 of 4");
      expect(activePagerDisabled()).toEqual([true, false]);

      await selectSheetTab(surface, "Credit lots");
      expect(activePanel()?.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 2 of 3");
      expect(activePagerDisabled()).toEqual([true, true]);
      expect(surface.win.document.activeElement === bannerRetry()).toBe(true);
      const beforeRetry = surface.sent.length;
      failLotsPage3 = false;
      await surface.click(bannerRetry());
      const retryUrl = new URL(surface.sent[beforeRetry]!.url, "http://localhost");
      expect(retryUrl.searchParams.get("lotsPage")).toBe("3");
      expect(sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]')).toBeNull();
      expect(sheetContent(surface)?.querySelector('code[title="lot_020_abcdefghijk"]')).not.toBeNull();
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 3 of 3");
      expect(activePagerDisabled()).toEqual([false, true]);
    } finally {
      await surface.close();
    }
  });

  test("failed pager stays idle in aria-busy and restores prior connected focus after banner recovery", async () => {
    let failLotsPage3 = true;
    const surface = await mount(
      createElement(WorkspaceBillingSheet, {
        locale: "en" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      (request) => {
        const url = new URL(request.url, "http://localhost");
        if (failLotsPage3 && url.searchParams.get("lotsPage") === "3") {
          return json({ error: "lots unavailable" }, 503);
        }
        return defaultBillingRespond(request);
      },
    );
    const activePanel = () =>
      sheetContent(surface)?.querySelector('[role="tabpanel"]:not([hidden])') ?? null;
    const navButton = (index: number) =>
      activePanel()?.querySelectorAll('[data-slot="long-list-nav"] button')[index] ?? null;
    const bannerRetry = () =>
      sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"] button') ?? null;
    try {
      await surface.click(navButton(1));
      expect(activePanel()?.querySelector('[data-slot="long-list-page"]')?.textContent).toContain(
        "Page 2 of 3",
      );

      const previous = navButton(0);
      await act(async () => {
        (previous as unknown as HTMLElement).focus();
      });
      await surface.click(navButton(1));

      const pager = activePanel()?.querySelector('[data-slot="long-list-pagination"]');
      expect(pager?.getAttribute("aria-busy")).not.toBe("true");
      expect(pager?.querySelector("nav")?.getAttribute("aria-busy")).not.toBe("true");
      expect(pager?.getAttribute("data-state")).toBe("ready");
      expect(pager?.querySelector('[data-slot="long-list-status"]')?.textContent).not.toContain(
        "Loading",
      );
      expect(activePanel()?.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(
        [...(activePanel()?.querySelectorAll('[data-slot="long-list-nav"] button') ?? [])].map(
          (button) => (button as unknown as HTMLButtonElement).disabled,
        ),
      ).toEqual([true, true]);
      expect(surface.win.document.activeElement === bannerRetry()).toBe(true);

      failLotsPage3 = false;
      await surface.click(bannerRetry());
      expect(sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]')).toBeNull();
      expect(surface.win.document.activeElement === previous).toBe(true);
    } finally {
      await surface.close();
    }
  });

  test("billing banner failure and re-render keep inbox search focus, and Retry clears the banner", async () => {
    let failInboxSearch = true;
    const surface = await mount(
      createElement(WorkspaceBillingSheet, {
        locale: "en" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      (request) => {
        const url = new URL(request.url, "http://localhost");
        if (failInboxSearch && (url.searchParams.get("inboxQuery") ?? "") !== "") {
          return json({ error: "inbox search unavailable" }, 503);
        }
        return defaultBillingRespond(request);
      },
    );
    const activePanel = () =>
      sheetContent(surface)?.querySelector('[role="tabpanel"]:not([hidden])') ?? null;
    const refreshBanner = () =>
      sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]') ?? null;
    try {
      await selectSheetTab(surface, "Billing event inbox");
      const search = activePanel()?.querySelector('input[type="search"]') ?? null;
      expect(search).not.toBeNull();
      await act(async () => {
        (search as unknown as HTMLElement).focus();
      });
      await surface.type(search, "refund");
      expect(refreshBanner()).not.toBeNull();
      expect(surface.win.document.activeElement === search).toBe(true);

      await surface.type(search, "refunds");
      expect(refreshBanner()).not.toBeNull();
      expect(surface.win.document.activeElement === search).toBe(true);

      failInboxSearch = false;
      await surface.click(refreshBanner()?.querySelector("button") ?? null);
      expect(refreshBanner()).toBeNull();
    } finally {
      await surface.close();
    }
  });

  test("billing banner Retry does not steal focus from an open grant dialog", async () => {
    const pageTwoGate = Promise.withResolvers<Response>();
    let holdPageTwo = false;
    const surface = await mount(
      createElement(WorkspaceBillingSheet, {
        locale: "en" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      (request) => {
        const url = new URL(request.url, "http://localhost");
        if (holdPageTwo && url.searchParams.get("lotsPage") === "2") return pageTwoGate.promise;
        return defaultBillingRespond(request);
      },
    );
    try {
      holdPageTwo = true;
      const nextButton =
        sheetContent(surface)?.querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null;
      await surface.click(nextButton);
      const grantTrigger = [...(sheetContent(surface)?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Grant Credits",
      );
      await surface.click(grantTrigger ?? null);
      const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
      expect(dialog).not.toBeNull();
      const cancelButton =
        [...(dialog?.querySelectorAll("button") ?? [])].find((node) => node.textContent === "Cancel") ??
        null;
      expect(cancelButton).not.toBeNull();
      await act(async () => {
        (cancelButton as unknown as HTMLElement).focus();
      });
      expect(cancelButton?.closest('[role="dialog"]')).not.toBeNull();

      holdPageTwo = false;
      await act(async () => {
        pageTwoGate.resolve(json({ error: "lots unavailable" }, 503));
      });
      await act(async () => {});
      await act(async () => {});
      const bannerRetry =
        sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"] button') ?? null;
      expect(bannerRetry).not.toBeNull();
      expect(surface.win.document.activeElement === cancelButton).toBe(true);
    } finally {
      await surface.close();
    }
  });

  test("initial-load Retry disables and shows the loading label while a retry is in flight", async () => {
    const gates: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
    const surface = await mount(
      createElement(WorkspaceBillingSheet, {
        locale: "en" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      () => {
        const gate = Promise.withResolvers<Response>();
        gates.push(gate);
        return gate.promise;
      },
    );
    const retryButton = () =>
      [...(sheetContent(surface)?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Retry" || node.textContent === "Loading billing state…",
      ) ?? null;
    try {
      expect(gates).toHaveLength(1);
      await act(async () => {
        gates[0]!.resolve(json({ error: "billing unavailable" }, 503));
      });
      await act(async () => {});
      expect(retryButton()?.textContent).toBe("Retry");
      expect((retryButton() as unknown as HTMLButtonElement).disabled).toBe(false);

      await surface.click(retryButton());
      expect(gates).toHaveLength(2);
      expect(retryButton()?.textContent).toBe("Loading billing state…");
      expect((retryButton() as unknown as HTMLButtonElement).disabled).toBe(true);

      await act(async () => {
        gates[1]!.resolve(json(billingFixture()));
      });
      await act(async () => {});
      expect(sheetContent(surface)?.querySelector('[data-slot="billing-summary"]')).not.toBeNull();
    } finally {
      await surface.close();
    }
  });

  test("billing Sheet preserves Workspaces search, page and scroll across close-button and Escape dismissal", async () => {
    const allRows = Array.from({ length: 6 }, (_, i) => ({
      ...WORKSPACES[0]!,
      id: `ws_search_${i + 1}`,
      name: `Acme ${i + 1}`,
      slug: `acme-${i + 1}`,
    }));
    const surface = await workspacesScreen((request) => {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.endsWith("/billing")) return defaultBillingRespond(request);
      const page = Number(url.searchParams.get("page") ?? "1");
      const q = url.searchParams.get("q") ?? "";
      const filtered = allRows.filter((row) => row.name.toLowerCase().includes(q.toLowerCase()));
      return json({
        workspaces: filtered.slice((page - 1) * 2, page * 2),
        pagination: { page, limit: 2, total: filtered.length, totalPages: Math.ceil(filtered.length / 2) },
      });
    });
    try {
      await surface.type(listSearch(surface), "ac");
      const outerNav = [...surface.container.querySelectorAll('[data-slot="long-list-nav"]')].at(-1);
      await surface.click(outerNav?.querySelectorAll("button")[1] ?? null);
      expect(surface.container.textContent).toContain("Acme 3");
      surface.win.scrollTo(0, 240);

      await surface.click(billingRowButton(surface, "Acme 3", "Billing"));
      expect(sheetContent(surface)).not.toBeNull();
      await surface.click(sheetContent(surface)?.querySelector('button[aria-label="Close"]') ?? null);
      expect(sheetContent(surface)).toBeNull();
      expect((listSearch(surface) as unknown as HTMLInputElement).value).toBe("ac");
      expect(surface.container.textContent).toContain("Acme 3");
      expect([...surface.container.querySelectorAll('[data-slot="long-list-page"]')].at(-1)?.textContent).toContain("2");
      expect(surface.win.scrollY).toBe(240);

      await surface.click(billingRowButton(surface, "Acme 3", "Billing"));
      expect(sheetContent(surface)).not.toBeNull();
      await pressEscape(surface);
      expect(sheetContent(surface)).toBeNull();
      expect((listSearch(surface) as unknown as HTMLInputElement).value).toBe("ac");
      expect(surface.container.textContent).toContain("Acme 3");
      expect([...surface.container.querySelectorAll('[data-slot="long-list-page"]')].at(-1)?.textContent).toContain("2");
      expect(surface.win.scrollY).toBe(240);
    } finally {
      await surface.close();
    }
  });

  test("Sheet quick Grant Credits opens standalone dialog and refreshes current Sheet pages after success", async () => {
    let billingReads = 0;
    const surface = await workspacesScreen((request) => {
      if (request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")) {
        return json({ grantId: "g-sheet" }, 201);
      }
      if (request.url.includes("/api/workspaces/ws_1/billing")) {
        billingReads += 1;
        return defaultBillingRespond(request);
      }
      return json({ workspaces: WORKSPACES });
    });
    try {
      await surface.click(billingRowButton(surface, "Acme", "Billing"));
      expect(billingReads).toBe(1);
      await surface.click(sheetContent(surface)?.querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(billingReads).toBe(2);

      const quickGrant = [...(sheetContent(surface)?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Grant Credits",
      );
      await surface.click(quickGrant ?? null);
      const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.className).toContain("sm:max-w-lg");
      expect(sheetContent(surface)).not.toBeNull();
      expect(billingReads).toBe(2);

      await surface.type('input[name="amountCredits"]', "3.5");
      await surface.type('input[name="reason"]', "sheet quick grant");
      await act(async () => {
        dialog
          ?.querySelector("form")
          ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {});

      expect(surface.win.document.querySelector('[data-slot="dialog-content"]')).toBeNull();
      expect(sheetContent(surface)).not.toBeNull();
      expect(billingReads).toBeGreaterThan(2);
      const refreshUrl = new URL(
        surface.sent.filter((r) => r.url.includes("/billing")).at(-1)!.url,
        "http://localhost",
      );
      expect(refreshUrl.searchParams.get("lotsPage")).toBe("2");
      expect(surface.sent.filter((r) => r.method === "POST").at(-1)?.body).toMatchObject({
        amountMicros: 3_500_000,
        reason: "sheet quick grant",
      });
    } finally {
      await surface.close();
    }
  });

  test("a same-facts refresh error survives tab switches, keeps stale rows, and retries the identical request", async () => {
    let billingReads = 0;
    let failRefresh = false;
    const surface = await workspacesScreen((request) => {
      if (request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")) {
        return json({ grantId: "g-refresh" }, 201);
      }
      if (request.url.includes("/api/workspaces/ws_1/billing")) {
        billingReads += 1;
        if (failRefresh) return json({ error: "billing temporarily unavailable" }, 500);
        return defaultBillingRespond(request);
      }
      return json({ workspaces: WORKSPACES });
    });
    const refreshBanner = () =>
      sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]') ?? null;
    const activePage = () =>
      sheetContent(surface)
        ?.querySelector('[role="tabpanel"]:not([hidden]) [data-slot="long-list-page"]')
        ?.textContent ?? null;
    const expectSingleBannerOutsideScroll = () => {
      const scrollBody = sheetContent(surface)?.querySelector(".overflow-y-auto") ?? null;
      const alerts = [...(sheetContent(surface)?.querySelectorAll('[role="alert"]') ?? [])];
      const alertNode = alerts[0] ?? null;
      expect(scrollBody).not.toBeNull();
      expect(alerts).toHaveLength(1);
      expect(scrollBody!.contains(alertNode!)).toBe(false);
      expect(refreshBanner()?.contains(alertNode!)).toBe(true);
      expect(sheetContent(surface)?.querySelector('[data-slot="long-list-error"]')).toBeNull();
      const pagerButtons = [
        ...(sheetContent(surface)?.querySelectorAll(
          '[role="tabpanel"]:not([hidden]) [data-slot="long-list-nav"] button',
        ) ?? []),
      ];
      expect(pagerButtons.every((button) => (button as unknown as HTMLButtonElement).disabled)).toBe(true);
      // Persistent banner sits outside the scroll body so it stays visible above scrolling rows.
      expect(alertNode?.textContent).toContain("Could not load this workspace's billing state.");
      expect(alertNode?.textContent).toContain("HTTP 500");
      expect(alertNode?.textContent).toContain("billing temporarily unavailable");
      const enabledRetries = [...(sheetContent(surface)?.querySelectorAll("button") ?? [])].filter(
        (node) => node.textContent === "Retry" && !node.disabled,
      );
      expect(enabledRetries).toHaveLength(1);
      expect(refreshBanner()?.contains(enabledRetries[0]!)).toBe(true);
    };
    try {
      await surface.click(billingRowButton(surface, "Acme", "Billing"));
      expect(billingReads).toBe(1);
      expect(sheetContent(surface)?.querySelector('code[title="lot_000_long_abcdefgh"]')).not.toBeNull();
      const initialSearch = new URL(
        surface.sent.find((request) => request.url.includes("/api/workspaces/ws_1/billing"))!.url,
        "http://localhost",
      ).search;

      const quickGrant = [...(sheetContent(surface)?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Grant Credits",
      );
      await surface.click(quickGrant ?? null);
      const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
      expect(dialog).not.toBeNull();
      await surface.type('input[name="amountCredits"]', "1");
      await surface.type('input[name="reason"]', "refresh fails");
      failRefresh = true;
      await act(async () => {
        dialog
          ?.querySelector("form")
          ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {});
      expect(billingReads).toBe(2);
      expectSingleBannerOutsideScroll();
      const focusedRetry = [...(refreshBanner()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Retry",
      );
      expect(surface.win.document.activeElement === focusedRetry).toBe(true);
      expect(activePage()).toContain("Page 1 of");
      expect(sheetContent(surface)?.querySelector('code[title="lot_000_long_abcdefgh"]')).not.toBeNull();

      await selectSheetTab(surface, "Billing event inbox");
      expectSingleBannerOutsideScroll();

      await selectSheetTab(surface, "Credit ledger");
      expectSingleBannerOutsideScroll();
      expect(activePage()).toContain("Page 1 of");
      expect(sheetContent(surface)?.querySelector('code[title="entry_000_zyxwvutsrqp"]')).not.toBeNull();

      const bannerRetry = [...(refreshBanner()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Retry",
      );
      const beforeRetry = surface.sent.length;
      failRefresh = false;
      await surface.click(bannerRetry ?? null);
      const retryBilling = surface.sent
        .slice(beforeRetry)
        .filter((request) => request.url.includes("/api/workspaces/ws_1/billing"));
      expect(retryBilling).toHaveLength(1);
      expect(new URL(retryBilling[0]!.url, "http://localhost").search).toBe(initialSearch);
      expect(refreshBanner()).toBeNull();
      expect(sheetContent(surface)?.querySelector('[role="alert"]')).toBeNull();
      expect(sheetContent(surface)?.querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(sheetContent(surface)?.querySelector('code[title="entry_000_zyxwvutsrqp"]')).not.toBeNull();
      const recoveredPager = [
        ...(sheetContent(surface)?.querySelectorAll(
          '[role="tabpanel"]:not([hidden]) [data-slot="long-list-nav"] button',
        ) ?? []),
      ].map((button) => (button as unknown as HTMLButtonElement).disabled);
      expect(recoveredPager).toEqual([true, false]);
    } finally {
      await surface.close();
    }
  });

  test("Sheet exposes EN/ZH labels for tabs and columns", async () => {
    const zh = await mount(
      createElement(WorkspaceBillingSheet, {
        locale: "zh_CN" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      defaultBillingRespond,
    );
    try {
      const sheet = zh.win.document.querySelector('[data-slot="sheet-content"]');
      expect(sheet?.textContent).toContain("额度赠予");
      expect(sheet?.textContent).toContain("额度批次 (25)");
      expect(sheet?.textContent).toContain("额度账本 (32)");
      expect([...sheet!.querySelectorAll("th")].map((node) => node.textContent)).toEqual([
        "来源",
        "状态",
        "剩余 / 发放 (Credits)",
        "到期时间 (UTC)",
        "创建时间 (UTC)",
        "批次 ID",
      ]);
    } finally {
      await zh.close();
    }
  });

  test("renders every shipped ledger entry kind and top_up lot source in EN and ZH", async () => {
    for (const [locale, expected] of [
      [
        "en",
        {
          lotsTab: "Credit lots",
          ledgerTab: "Credit ledger",
          kinds: ["Granted", "Consumed", "Expired", "Revoked", "Adjusted"],
          topUp: "Top-up",
        },
      ],
      [
        "zh_CN",
        {
          lotsTab: "额度批次",
          ledgerTab: "额度账本",
          kinds: ["发放", "消耗", "过期", "扣回", "调整"],
          topUp: "充值",
        },
      ],
    ] as const) {
      const surface = await mount(
        createElement(WorkspaceBillingSheet, {
          locale,
          workspace: { id: "ws_1", name: "Acme", slug: "acme" },
          onClose: () => {},
        }),
        defaultBillingRespond,
      );
      try {
        const activeText = () =>
          sheetContent(surface)?.querySelector('[role="tabpanel"]:not([hidden])')?.textContent ?? "";
        expect(activeText()).toContain(expected.topUp);
        expect(activeText()).not.toContain("top_up");
        await selectSheetTab(surface, expected.ledgerTab);
        for (const label of expected.kinds) expect(activeText()).toContain(label);
        for (const raw of ["consume", "revoke", "adjust"]) expect(activeText()).not.toContain(raw);
      } finally {
        await surface.close();
      }
    }
  });

  const INBOX_TOTAL = 125;
  const DEFERRED_TOTAL = 73;

  const ALL_INBOX_ROWS = Array.from({ length: INBOX_TOTAL }, (_, i) => ({
    source: i % 2 === 0 ? "stripe" : "billing",
    sourceEventId: `evt_${String(i).padStart(3, "0")}_abcdefghijklmno`,
    sequence: 1000 + i,
    type: i % 3 === 0 ? "subscription.renewed" : i % 3 === 1 ? "credit.top_up" : "workspace.custom",
    occurredAt: "2026-11-16T12:00:00.000Z",
    effectiveAt: "2026-11-16T12:00:00.000Z",
    outcome: (["applied", "ignored_stale", "deferred"] as const)[i % 3]!,
    receivedAt: `2026-11-16T13:${String(i % 60).padStart(2, "0")}:00.000Z`,
  }));

  const inboxBillingRespond = (request: Sent, deferredTotal = DEFERRED_TOTAL): Response => {
    const url = new URL(request.url, "http://localhost");
    const limit = Number(url.searchParams.get("limit") ?? String(LOT_PAGE_SIZE));
    const inboxPage = Number(url.searchParams.get("inboxPage") ?? "1");
    const outcome = url.searchParams.get("inboxOutcome");
    const query = (url.searchParams.get("inboxQuery") ?? "").trim().toLowerCase();
    const base = billingFixture(
      Number(url.searchParams.get("lotsPage") ?? "1"),
      Number(url.searchParams.get("ledgerPage") ?? "1"),
      limit,
    );
    const filtered = ALL_INBOX_ROWS.filter(
      (row) =>
        (outcome === null || row.outcome === outcome) &&
        (query === "" ||
          row.type.toLowerCase().includes(query) ||
          row.source.toLowerCase().includes(query) ||
          row.sourceEventId.toLowerCase().includes(query) ||
          String(row.sequence).includes(query)),
    );
    const deferred = Array.from({ length: Math.min(50, deferredTotal) }, (_, i) => ({
      source: "stripe",
      sourceEventId: `evt_def_${String(i).padStart(3, "0")}_zyxwvutsrqponml`,
      dueAt: "2026-11-20T00:00:00.000Z",
      appliedAt: null,
      supersededAt: null,
    }));
    return json({
      ...base,
      inbox: filtered.slice((inboxPage - 1) * limit, inboxPage * limit),
      deferred,
      pagination: {
        ...base.pagination,
        inbox: {
          page: inboxPage,
          limit,
          total: filtered.length,
          pageCount: Math.ceil(filtered.length / limit),
        },
      },
      totals: { lots: LOT_TOTAL, ledger: LEDGER_TOTAL, inbox: filtered.length, deferred: deferredTotal },
    });
  };

  const mountInboxSheet = async (
    respond: Respond = inboxBillingRespond,
    locale: "en" | "zh_CN" = "en",
  ): Promise<Surface> =>
    mount(
      createElement(WorkspaceBillingSheet, {
        locale,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {},
      }),
      respond,
    );

  const activePanel = (surface: Surface): DomElement =>
    sheetContent(surface)!.querySelector('[role="tabpanel"]:not([hidden])')!;

  const lastBillingUrl = (surface: Surface): URL =>
    new URL(
      surface.sent.filter((request) => request.url.includes("/billing")).at(-1)!.url,
      "http://localhost",
    );

  test("third inbox tab shows live totals, structured columns, outcome StatusBadge, copyable single-line event id, and hidden inactive panels", async () => {
    const copied: string[] = [];
    const surface = await mountInboxSheet(inboxBillingRespond);
    Object.defineProperty(surface.win.navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value: string) => void copied.push(value) },
    });
    try {
      expect(
        [...sheetContent(surface)!.querySelectorAll('[role="tab"]')].map((node) => node.textContent),
      ).toEqual(["Credit lots (25)", "Credit ledger (32)", "Billing event inbox (125)"]);
      expect(activePanel(surface).querySelector('[data-slot="billing-deferred-panel"]')).toBeNull();

      await selectSheetTab(surface, "Billing event inbox");
      const panel = activePanel(surface);
      for (const inactive of sheetContent(surface)!.querySelectorAll('[role="tabpanel"][data-state="inactive"]')) {
        expect(inactive.hasAttribute("hidden")).toBe(true);
      }
      expect(
        [...panel.querySelectorAll("th")].map((node) => node.textContent),
      ).toEqual(["Event type", "Outcome", "Source / sequence", "Event ID", "Received (UTC)"]);

      const badges = [...panel.querySelectorAll('[data-slot="status-badge"]')].map(
        (node) => node.textContent,
      );
      for (const outcome of ["applied", "ignored_stale", "deferred"]) {
        expect(badges).toContain(outcome);
      }

      const first = ALL_INBOX_ROWS[0]!;
      const code = panel.querySelector(`code[title="${first.sourceEventId}"]`);
      expect(code).not.toBeNull();
      expect(code?.textContent?.length).toBeLessThan(first.sourceEventId.length);
      expect(panel.textContent).toContain(`${first.source} · #${first.sequence}`);
      expect(panel.querySelector(`time[datetime="${first.receivedAt}"]`)?.textContent).toContain("UTC");

      const idCell = code!.closest("td")!;
      const copyButton = [...idCell.querySelectorAll("button")].find(
        (node) => node.getAttribute("aria-label") === "Copy event ID",
      );
      await surface.click(copyButton ?? null);
      expect(copied).toContain(first.sourceEventId);
    } finally {
      await surface.close();
    }
  });

  test("inbox outcome filter and case-insensitive search reset to page 1, paginate to page 2, and leave lots/ledger pages independent", async () => {
    const surface = await mountInboxSheet();
    try {
      await selectSheetTab(surface, "Billing event inbox");

      // Reach inbox page 2 unfiltered, then apply outcome filter to reset back to page 1.
      await surface.click(activePanel(surface).querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(lastBillingUrl(surface).searchParams.get("inboxPage")).toBe("2");
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[10]!.sourceEventId}"]`)).not.toBeNull();

      const group = sheetContent(surface)!.querySelector('[role="group"][aria-label="Outcome filter"]')!;
      const appliedButton = [...group.querySelectorAll("button")].find((node) => node.textContent === "applied")!;
      await surface.click(appliedButton);
      expect(appliedButton.getAttribute("aria-pressed")).toBe("true");
      const afterOutcome = lastBillingUrl(surface);
      expect(afterOutcome.searchParams.get("inboxPage")).toBe("1");
      expect(afterOutcome.searchParams.get("inboxOutcome")).toBe("applied");
      expect(sheetContent(surface)!.textContent).toContain("Billing event inbox (42)");

      // Search with mixed case on page 2: query is forwarded, page resets to 1, and matching rows render.
      await surface.click(activePanel(surface).querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(lastBillingUrl(surface).searchParams.get("inboxPage")).toBe("2");
      await surface.type('input[aria-label="Search billing events"]', "ReNeWeD");
      const afterSearch = lastBillingUrl(surface);
      expect(afterSearch.searchParams.get("inboxPage")).toBe("1");
      expect(afterSearch.searchParams.get("inboxOutcome")).toBe("applied");
      expect(afterSearch.searchParams.get("inboxQuery")).toBe("ReNeWeD");
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[0]!.sourceEventId}"]`)).not.toBeNull();
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[1]!.sourceEventId}"]`)).toBeNull();

      // Search results still reach page 2 and lots/ledger page state stays independent at page 1.
      await surface.click(activePanel(surface).querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(lastBillingUrl(surface).searchParams.get("inboxPage")).toBe("2");
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[30]!.sourceEventId}"]`)).not.toBeNull();
      await selectSheetTab(surface, "Credit lots");
      expect(lastBillingUrl(surface).searchParams.get("lotsPage")).toBe("1");
      expect(sheetContent(surface)!.querySelector('[data-slot="long-list-page"]')?.textContent).toContain("1");
    } finally {
      await surface.close();
    }
  });

  test("inbox search reaches an event by its numeric sequence", async () => {
    const surface = await mountInboxSheet();
    try {
      await selectSheetTab(surface, "Billing event inbox");
      await surface.type('input[aria-label="Search billing events"]', "1007");
      expect(lastBillingUrl(surface).searchParams.get("inboxQuery")).toBe("1007");
      expect(lastBillingUrl(surface).searchParams.get("inboxPage")).toBe("1");
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[7]!.sourceEventId}"]`)).not.toBeNull();
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[8]!.sourceEventId}"]`)).toBeNull();
    } finally {
      await surface.close();
    }
  });

  test("pinned deferred panel stays above the inbox table across page/filter changes and discloses 50-of-total truncation truthfully", async () => {
    const surface = await mountInboxSheet();
    try {
      await selectSheetTab(surface, "Billing event inbox");
      const panel = activePanel(surface);
      const deferredPanel = panel.querySelector('[data-slot="billing-deferred-panel"]');
      expect(deferredPanel).not.toBeNull();
      expect(deferredPanel?.textContent).toContain("73");
      expect(deferredPanel?.textContent).toContain("Showing the first 50 of 73 deferred events.");
      expect(deferredPanel?.querySelector('code[title="evt_def_000_zyxwvutsrqponml"]')).not.toBeNull();

      const ordered = [...panel.querySelectorAll('[data-slot="billing-deferred-panel"], table')];
      expect(ordered[0] ?? null).toBe(deferredPanel);
      expect(ordered[1]?.tagName.toLowerCase()).toBe("table");

      // Changing inbox filter and reaching page 2 never filters or unpins the deferred panel.
      const group = panel.querySelector('[role="group"][aria-label="Outcome filter"]')!;
      const deferredFilter = [...group.querySelectorAll("button")].find((node) => node.textContent === "deferred")!;
      await surface.click(deferredFilter);
      await surface.click(activePanel(surface).querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(lastBillingUrl(surface).searchParams.get("inboxPage")).toBe("2");
      expect(lastBillingUrl(surface).searchParams.get("inboxOutcome")).toBe("deferred");
      const pinned = activePanel(surface).querySelector('[data-slot="billing-deferred-panel"]');
      expect(pinned?.textContent).toContain("Showing the first 50 of 73 deferred events.");
      expect(pinned?.querySelector('code[title="evt_def_000_zyxwvutsrqponml"]')).not.toBeNull();
    } finally {
      await surface.close();
    }

    const bounded = await mountInboxSheet((request) => inboxBillingRespond(request, 12));
    try {
      await selectSheetTab(bounded, "Billing event inbox");
      const panel = activePanel(bounded).querySelector('[data-slot="billing-deferred-panel"]');
      expect(panel).not.toBeNull();
      expect(panel?.textContent).toContain("12");
      expect(panel?.textContent).not.toContain("Showing the first");
    } finally {
      await bounded.close();
    }

    const empty = await mountInboxSheet((request) => inboxBillingRespond(request, 0));
    try {
      await selectSheetTab(empty, "Billing event inbox");
      expect(activePanel(empty).querySelector('[data-slot="billing-deferred-panel"]')).toBeNull();
    } finally {
      await empty.close();
    }
  });

  test("failed inbox page keeps loaded rows and pinned deferred list and retries the exact page, outcome, and search facts", async () => {
    let failInboxPage2 = true;
    const surface = await mountInboxSheet((request) => {
      const url = new URL(request.url, "http://localhost");
      if (failInboxPage2 && url.searchParams.get("inboxPage") === "2") {
        return json({ error: "inbox unavailable" }, 503);
      }
      return inboxBillingRespond(request);
    });
    try {
      await selectSheetTab(surface, "Billing event inbox");
      const group = activePanel(surface).querySelector('[role="group"][aria-label="Outcome filter"]')!;
      const appliedButton = [...group.querySelectorAll("button")].find((node) => node.textContent === "applied")!;
      await surface.click(appliedButton);
      await surface.type('input[aria-label="Search billing events"]', "ReNeWeD");
      expect(lastBillingUrl(surface).searchParams.get("inboxPage")).toBe("1");
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[0]!.sourceEventId}"]`)).not.toBeNull();

      await surface.click(activePanel(surface).querySelectorAll('[data-slot="long-list-nav"] button')[1] ?? null);
      expect(activePanel(surface).querySelector('[data-slot="long-list-error"]')).toBeNull();
      expect(sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]')).not.toBeNull();
      expect(activePanel(surface).querySelector('[data-slot="long-list-page"]')?.textContent).toContain("Page 1 of 5");
      // Loaded page 1 rows and pinned deferred list remain mounted on the failed page 2 request.
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[0]!.sourceEventId}"]`)).not.toBeNull();
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[3]!.sourceEventId}"]`)).not.toBeNull();
      expect(activePanel(surface).querySelector('[data-slot="billing-deferred-panel"]')).not.toBeNull();

      const beforeRetry = surface.sent.length;
      failInboxPage2 = false;
      await surface.click(sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"] button') ?? null);
      const retryBilling = surface.sent
        .slice(beforeRetry)
        .filter((request) => request.url.includes("/billing"));
      expect(retryBilling).toHaveLength(1);
      const retryUrl = new URL(retryBilling[0]!.url, "http://localhost");
      expect(retryUrl.searchParams.get("inboxPage")).toBe("2");
      expect(retryUrl.searchParams.get("inboxOutcome")).toBe("applied");
      expect(retryUrl.searchParams.get("inboxQuery")).toBe("ReNeWeD");
      expect(sheetContent(surface)?.querySelector('[data-slot="billing-refresh-error"]')).toBeNull();
      expect(activePanel(surface).querySelector(`code[title="${ALL_INBOX_ROWS[30]!.sourceEventId}"]`)).not.toBeNull();
    } finally {
      await surface.close();
    }
  });

  test("inbox tab and deferred panel expose Chinese labels and atomically paired filter/search copy", async () => {
    const surface = await mountInboxSheet(inboxBillingRespond, "zh_CN");
    try {
      expect(
        [...sheetContent(surface)!.querySelectorAll('[role="tab"]')].map((node) => node.textContent),
      ).toEqual(["额度批次 (25)", "额度账本 (32)", "计费事件收件箱 (125)"]);
      await selectSheetTab(surface, "计费事件收件箱");
      const panel = activePanel(surface);
      expect([...panel.querySelectorAll("th")].map((node) => node.textContent)).toEqual([
        "事件类型",
        "结果",
        "来源 / 序列号",
        "事件 ID",
        "接收时间 (UTC)",
      ]);
      const group = panel.querySelector('[role="group"][aria-label="事件结果筛选"]');
      expect(group).not.toBeNull();
      expect([...group!.querySelectorAll("button")].map((node) => node.textContent)).toEqual([
        "全部",
        "applied",
        "ignored_stale",
        "deferred",
      ]);
      expect(panel.querySelector('input[aria-label="搜索计费事件"]')).not.toBeNull();
      const deferredPanel = panel.querySelector('[data-slot="billing-deferred-panel"]');
      expect(deferredPanel?.textContent).toContain("延迟事件");
      expect(deferredPanel?.textContent).toContain("仅显示前 50");
      expect(deferredPanel?.textContent).toContain("73");
    } finally {
      await surface.close();
    }
  });

  test("deferred status labels render localized applied, superseded, and pending copy in EN and ZH", async () => {
    const deferredRows = [
      {
        source: "stripe",
        sourceEventId: "evt_def_applied_abc",
        dueAt: "2026-11-20T00:00:00.000Z",
        appliedAt: "2026-11-21T00:00:00.000Z",
        supersededAt: null,
      },
      {
        source: "stripe",
        sourceEventId: "evt_def_superseded_def",
        dueAt: "2026-11-20T00:00:00.000Z",
        appliedAt: null,
        supersededAt: "2026-11-22T00:00:00.000Z",
      },
      {
        source: "stripe",
        sourceEventId: "evt_def_pending_ghi",
        dueAt: "2026-11-20T00:00:00.000Z",
        appliedAt: null,
        supersededAt: null,
      },
    ];
    const respond: Respond = async (request) => {
      const body = (await inboxBillingRespond(request).json()) as Record<string, unknown>;
      const totals = body.totals as Record<string, number>;
      return json({ ...body, deferred: deferredRows, totals: { ...totals, deferred: deferredRows.length } });
    };
    for (const [locale, expected] of [
      ["en", ["applied", "superseded", "pending"]],
      ["zh_CN", ["已应用", "已取代", "待处理"]],
    ] as const) {
      const surface = await mountInboxSheet(respond, locale);
      try {
        await selectSheetTab(
          surface,
          locale === "en" ? "Billing event inbox" : "计费事件收件箱",
        );
        const badges = [
          ...(activePanel(surface).querySelectorAll(
            '[data-slot="billing-deferred-panel"] [data-slot="status-badge"]',
          ) ?? []),
        ].map((node) => node.textContent);
        expect(badges).toEqual([...expected]);
      } finally {
        await surface.close();
      }
    }
  });
});

describe("Workspaces row identity and standalone Credit grant", () => {
  const BILLING_VIEW_WITH_PAGINATION = {
    workspace: { id: "ws_1", name: "Acme", slug: "acme" },
    plan: { id: "pro", name: "Pro" },
    subscription: {
      status: "active",
      paymentStatus: "current",
      currentPeriodStart: "2026-11-15T00:00:00.000Z",
      currentPeriodEnd: "2026-12-15T00:00:00.000Z",
      cancelAtPeriodEnd: false,
      graceUntil: null,
      catalogVersionId: null,
    },
    projection: null,
    lots: [],
    ledger: [],
    inbox: [],
    deferred: [],
    pagination: {
      lots: { page: 1, limit: 50, total: 1, pageCount: 1 },
      ledger: { page: 1, limit: 50, total: 1, pageCount: 1 },
      inbox: { page: 1, limit: 50, total: 1, pageCount: 1 },
    },
    totals: { lots: 1, ledger: 1, inbox: 1, deferred: 0 },
  };

  const rowAction = (surface: Surface, rowLabel: string, actionLabel: string): DomElement | null =>
    [...(rowContaining(surface, rowLabel)?.querySelectorAll("button") ?? [])].find(
      (node) => node.textContent === actionLabel,
    ) ?? null;

  const lineOne = (surface: Surface, rowLabel: string): HTMLElement => {
    const line1 = rowContaining(surface, rowLabel)?.querySelector('[data-slot="workspace-identity"]');
    if (!(line1 instanceof HTMLElement)) throw new Error("workspace line 1 missing");
    return line1;
  };

  const lineTwo = (surface: Surface, rowLabel: string): HTMLElement => {
    const line2 = rowContaining(surface, rowLabel)?.querySelector('[data-slot="workspace-actions"]');
    if (!(line2 instanceof HTMLElement)) throw new Error("workspace line 2 missing");
    return line2;
  };

  const submitDialog = async (surface: Surface): Promise<void> => {
    await act(async () => {
      surface.win.document
        .querySelector('[data-slot="dialog-content"] form')
        ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});
  };

  test("line 1 deduplicates slug === id, keeps raw id off line 1 in a tooltip when slug !== id, and line 2 has only ghost xs actions", async () => {
    const identical = { ...WORKSPACES[0]!, id: "ws_identical_9", slug: "ws_identical_9", name: "Alpha" };
    const distinct = { ...WORKSPACES[1]!, id: "ws_raw_7f3a", slug: "guild", name: "Guild" };
    const surface = await workspacesScreen(() => json({ workspaces: [identical, distinct] }));
    try {
      const sameLine1 = lineOne(surface, "Alpha");
      expect(sameLine1.textContent).toContain("ws_identical_9");
      expect(sameLine1.textContent?.split("ws_identical_9")).toHaveLength(2);

      const diffLine1 = lineOne(surface, "Guild");
      expect(diffLine1.textContent).toContain("guild");
      expect(diffLine1.textContent).not.toContain("ws_raw_7f3a");
      expect(diffLine1.querySelector('[data-slot="workspace-slug-tag"]')?.getAttribute("title")).toContain("ws_raw_7f3a");

      for (const [label, expected] of [
        ["Alpha", ["Edit slug", "Billing", "Grant Credits"]],
        ["Guild", ["Edit slug", "Billing", "Grant Credits"]],
      ] as const) {
        const buttons = [...lineTwo(surface, label).querySelectorAll("button")];
        expect(buttons.map((node) => node.textContent)).toEqual([...expected]);
      }

      const zh = await workspacesScreen(() => json({ workspaces: [distinct] }), "zh_CN");
      try {
        expect(
          [...lineTwo(zh, "Guild").querySelectorAll("button")].map((node) => node.textContent),
        ).toEqual(["编辑 slug", "账单", "额度赠予"]);
      } finally {
        await zh.close();
      }
    } finally {
      await surface.close();
    }
  });

  test("row mono tag copies raw id, gives every row a slug+id tooltip, and separates line-2 actions", async () => {
    const identical = { ...WORKSPACES[0]!, id: "ws_identical_9", slug: "ws_identical_9", name: "Alpha" };
    const rawId = "ws_raw_7f3a_long_full_identifier";
    const distinct = { ...WORKSPACES[1]!, id: rawId, slug: "guild", name: "Guild" };
    const surface = await workspacesScreen(() => json({ workspaces: [identical, distinct] }));
    const copied: string[] = [];
    Object.defineProperty(surface.win.navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (value: string) => void copied.push(value) },
    });
    try {
      const sameLine1 = lineOne(surface, "Alpha");
      expect(sameLine1.textContent?.split("ws_identical_9")).toHaveLength(2);
      expect(sameLine1.querySelector('[data-slot="workspace-slug-tag"]')?.getAttribute("title")).toBe(
        "slug: ws_identical_9\nid: ws_identical_9",
      );

      const diffLine1 = lineOne(surface, "Guild");
      const tag = diffLine1.querySelector('[data-slot="workspace-slug-tag"]');
      expect(tag).not.toBeNull();
      expect(tag?.getAttribute("title")).toBe(`slug: guild\nid: ${rawId}`);
      expect(diffLine1.textContent).not.toContain(rawId);

      const copyButton = (tag?.querySelector(`button[aria-label="Copy ID ${rawId}"]`) ?? null) as unknown as DomElement | null;
      await surface.click(copyButton);
      expect(copied).toEqual([rawId]);

      Object.defineProperty(surface.win.navigator, "clipboard", {
        configurable: true,
        value: { writeText: async () => Promise.reject(new Error("denied")) },
      });
      await surface.click(copyButton);
      expect(diffLine1.textContent).not.toContain(rawId);

      const actions = lineTwo(surface, "Guild");
      expect(actions.querySelectorAll("button")).toHaveLength(3);
      expect([...actions.children].map((node) => node.textContent)).toEqual([
        "Edit slug",
        "·",
        "Billing",
        "·",
        "Grant Credits",
      ]);
      for (const node of actions.children) {
        if (node.tagName !== "BUTTON") expect(node.getAttribute("aria-hidden")).toBe("true");
      }
    } finally {
      await surface.close();
    }
  });

  test("readWorkspaceBilling serializes query parameters and parses pagination and totals", async () => {
    const { cleanup } = installDom("http://localhost/_internal_admin");
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return json(BILLING_VIEW_WITH_PAGINATION);
    }) as typeof fetch;
    try {
      const view = await readWorkspaceBilling("ws_1", {
        lotsPage: 2,
        ledgerPage: 3,
        inboxPage: 4,
        limit: 25,
        inboxOutcome: "deferred",
        inboxQuery: "evt-1",
      });
      expect(view.pagination.lots).toEqual({ page: 1, limit: 50, total: 1, pageCount: 1 });
      expect(view.totals).toEqual({ lots: 1, ledger: 1, inbox: 1, deferred: 0 });
      const url = new URL(urls[0]!, "http://localhost");
      expect(url.pathname).toBe("/_internal_admin/api/workspaces/ws_1/billing");
      expect(url.searchParams.get("lotsPage")).toBe("2");
      expect(url.searchParams.get("ledgerPage")).toBe("3");
      expect(url.searchParams.get("inboxPage")).toBe("4");
      expect(url.searchParams.get("limit")).toBe("25");
      expect(url.searchParams.get("inboxOutcome")).toBe("deferred");
      expect(url.searchParams.get("inboxQuery")).toBe("evt-1");

      await readWorkspaceBilling("ws_1");
      expect(urls[1]).toBe("/_internal_admin/api/workspaces/ws_1/billing");
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("row Grant Credits opens a sm:max-w-lg dialog with name/slug/id and issues zero billing-history fetches", async () => {
    const surface = await workspacesScreen((request) => {
      if (request.url.includes("/api/workspaces/ws_1/billing")) {
        return json(BILLING_VIEW_WITH_PAGINATION);
      }
      return json({ workspaces: WORKSPACES });
    });
    try {
      await surface.click(rowAction(surface, "Acme", "Grant Credits"));
      const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.className).toContain("sm:max-w-lg");
      expect(dialog?.textContent).toContain("Acme");
      expect(dialog?.textContent).toContain("acme");
      expect(dialog?.textContent).toContain("ws_1");
      expect(
        surface.sent.filter(
          (request) => request.method === "GET" && request.url.includes("/api/workspaces/ws_1/billing"),
        ),
      ).toHaveLength(0);
    } finally {
      await surface.close();
    }
  });

  test("grant amount parses up to six decimals, rejects non-positive or 7+ decimals, keeps expiry optional and reason required", async () => {
    const surface = await workspacesScreen((request) => {
      if (request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")) {
        return json({ grantId: "g1" }, 201);
      }
      return json({ workspaces: WORKSPACES });
    });
    try {
      await surface.click(rowAction(surface, "Acme", "Grant Credits"));
      const dialog = () => surface.win.document.querySelector('[data-slot="dialog-content"]')!;

      await surface.type('input[name="amountCredits"]', "0");
      await surface.type('input[name="reason"]', "round down");
      await submitDialog(surface);
      await surface.type('input[name="amountCredits"]', "1.1234567");
      await submitDialog(surface);
      await surface.type('input[name="amountCredits"]', "1e2");
      await submitDialog(surface);
      expect(surface.sent.filter((request) => request.method === "POST")).toHaveLength(0);
      expect(dialog().textContent).toContain("Enter a positive Credit amount and a reason.");

      await surface.type('input[name="amountCredits"]', " 12.345678 ");
      await surface.type('input[name="reason"]', "   ");
      await submitDialog(surface);
      expect(surface.sent.filter((request) => request.method === "POST")).toHaveLength(0);

      await surface.type('input[name="reason"]', "  fractional grant  ");
      await submitDialog(surface);
      let posts = surface.sent.filter((request) => request.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.body).toMatchObject({ amountMicros: 12_345_678, reason: "fractional grant" });
      expect("expiresAt" in (posts[0]?.body as object)).toBe(false);

      await surface.click(rowAction(surface, "Acme", "Grant Credits"));
      await surface.type('input[name="amountCredits"]', "0.000001");
      await surface.type('input[name="expiresOn"]', "2027-03-31");
      await surface.type('input[name="reason"]', "one micro");
      await submitDialog(surface);
      posts = surface.sent.filter((request) => request.method === "POST");
      expect(posts).toHaveLength(2);
      expect(posts[1]?.body).toMatchObject({
        amountMicros: 1,
        expiresAt: "2027-03-31T23:59:59.000Z",
        reason: "one micro",
      });
    } finally {
      await surface.close();
    }
  });

  test("failed grant keeps the draft and retries unchanged facts with the same intentKey", async () => {
    let failures = 3;
    const surface = await workspacesScreen((request) => {
      if (request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")) {
        if (failures > 0) {
          failures -= 1;
          return json({ error: "temporary refusal" }, 503);
        }
        return json({ grantId: "g-ok" }, 201);
      }
      return json({ workspaces: WORKSPACES });
    });
    try {
      await surface.click(rowAction(surface, "Acme", "Grant Credits"));
      await surface.type('input[name="amountCredits"]', "50.25");
      await surface.type('input[name="expiresOn"]', "2027-03-31");
      await surface.type('input[name="reason"]', "outage compensation");
      await submitDialog(surface);
      const firstAlert = surface.win.document.querySelector('[role="alert"]')?.textContent ?? "";
      const firstSentBody = surface.sent.filter((request) => request.method === "POST")[0]?.body as { intentKey: string };
      const firstIntentKey = firstSentBody.intentKey;
      expect(firstAlert).toContain("Input retained");
      expect(firstAlert).toContain(firstIntentKey);
      expect(firstAlert).toContain("Could not grant Credits. Server: temporary refusal. Input retained");
      const firstRetryLabel = surface.win.document.querySelector('[data-slot="dialog-content"] button[type="submit"]')?.textContent;
      expect(firstRetryLabel).toBe("Retry Grant Credits");

      await submitDialog(surface);

      const postsBeforeSuccess = surface.sent.filter((request) => request.method === "POST");
      expect(postsBeforeSuccess).toHaveLength(2);
      const firstBody = postsBeforeSuccess[0]?.body as { intentKey: string };
      const secondBody = postsBeforeSuccess[1]?.body as { intentKey: string };
      expect(firstBody.intentKey).toBeTruthy();
      expect(secondBody.intentKey).toBe(firstBody.intentKey);
      expect(surface.win.document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
      expect(surface.win.document.querySelector('[role="alert"]')?.textContent).toContain("Could not grant Credits.");
      expect(
        (surface.win.document.querySelector('input[name="amountCredits"]') as unknown as HTMLInputElement).value,
      ).toBe("50.25");
      expect(
        (surface.win.document.querySelector('input[name="expiresOn"]') as unknown as HTMLInputElement).value,
      ).toBe("2027-03-31");
      expect(
        (surface.win.document.querySelector('input[name="reason"]') as unknown as HTMLInputElement).value,
      ).toBe("outage compensation");

      await surface.type('input[name="reason"]', "changed reason");
      await submitDialog(surface);
      const thirdPost = surface.sent.filter((request) => request.method === "POST")[2]?.body as {
        intentKey: string;
      };
      expect(thirdPost.intentKey).not.toBe(firstBody.intentKey);
      expect(surface.win.document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
    } finally {
      await surface.close();
    }
  });

  test("a pending grant cannot be dismissed and same-mount retry reuses its intentKey", async () => {
    const gate = Promise.withResolvers<Response>();
    let posts = 0;
    const surface = await workspacesScreen((request) => {
      if (request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")) {
        posts += 1;
        if (posts === 1) return gate.promise;
        return json({ grantId: "g-same-mount" }, 201);
      }
      return json({ workspaces: WORKSPACES });
    });
    const dialog = () => surface.win.document.querySelector('[data-slot="dialog-content"]');
    try {
      await surface.click(rowAction(surface, "Acme", "Grant Credits"));
      await surface.type('input[name="amountCredits"]', "7");
      await surface.type('input[name="reason"]', "pending grant");
      await submitDialog(surface);
      expect(dialog()).not.toBeNull();

      const cancel = [...(dialog()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Cancel",
      );
      expect((cancel as unknown as HTMLButtonElement | undefined)?.disabled).toBe(true);
      await surface.click(cancel ?? null);
      expect(dialog()).not.toBeNull();

      await act(async () => {
        surface.win.document.dispatchEvent(
          new surface.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      await act(async () => {});
      expect(dialog()).not.toBeNull();

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const overlay = surface.win.document.querySelector('[data-slot="dialog-overlay"]');
      await act(async () => {
        overlay?.dispatchEvent(
          new surface.win.PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: "mouse",
          }),
        );
        overlay?.dispatchEvent(
          new surface.win.MouseEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }),
        );
        overlay?.dispatchEvent(
          new surface.win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(dialog()).not.toBeNull();

      const firstKey = (surface.sent.filter((request) => request.method === "POST")[0]?.body as {
        intentKey: string;
      }).intentKey;
      expect(firstKey).toBeTruthy();
      await act(async () => {
        gate.resolve(json({ error: "temporary refusal" }, 503));
      });
      await act(async () => {});
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("temporary refusal");

      await submitDialog(surface);
      const postsAfter = surface.sent.filter((request) => request.method === "POST");
      expect(postsAfter).toHaveLength(2);
      expect((postsAfter[1]?.body as { intentKey: string }).intentKey).toBe(firstKey);
      expect(dialog()).toBeNull();
    } finally {
      await surface.close();
    }
  });

  test("successful grant closes the dialog, notifies the page, and refreshes via onGranted", async () => {
    const pageSurface = await workspacesScreen((request) => {
      if (request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")) {
        return json({ grantId: "g-1" }, 201);
      }
      return json({ workspaces: WORKSPACES });
    });
    try {
      const readsBefore = pageSurface.sent.filter(
        (request) => request.method === "GET" && request.url.startsWith("/_internal_admin/api/workspaces"),
      ).length;
      await pageSurface.click(rowAction(pageSurface, "Acme", "Grant Credits"));
      await pageSurface.type('input[name="amountCredits"]', "2.5");
      await pageSurface.type('input[name="reason"]', "manual correction");
      await submitDialog(pageSurface);
      expect(pageSurface.win.document.querySelector('[data-slot="dialog-content"]')).toBeNull();
      expect(
        [...pageSurface.container.querySelectorAll('[role="status"]')].some((node) =>
          node.textContent?.includes("Granted +2.50 Credits to Acme."),
        ),
      ).toBe(true);
      expect(
        pageSurface.sent.filter(
          (request) => request.method === "GET" && request.url.startsWith("/_internal_admin/api/workspaces"),
        ).length,
      ).toBeGreaterThan(readsBefore);
    } finally {
      await pageSurface.close();
    }

    const onGranted = jest.fn();
    let closed = 0;
    const standalone = await mount(
      createElement(WorkspaceCreditGrantDialog, {
        locale: "en" as const,
        workspace: { id: "ws_1", name: "Acme", slug: "acme" },
        onClose: () => {
          closed += 1;
        },
        onGranted,
      }),
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")
          ? json({ grantId: "g-direct" }, 201)
          : json({ workspaces: WORKSPACES }),
    );
    try {
      await standalone.type('input[name="amountCredits"]', "1.25");
      await standalone.type('input[name="reason"]', "direct grant");
      await submitDialog(standalone);
      expect(onGranted).toHaveBeenCalledTimes(1);
      expect(onGranted).toHaveBeenCalledWith(1_250_000);
      expect(closed).toBe(1);
      expect(standalone.sent.some((request) => request.url.includes("/billing"))).toBe(false);
    } finally {
      await standalone.close();
    }
  });

  test("grant from the billing Sheet notifies inside the Sheet with workspace and formatted amount", async () => {
    let billingReads = 0;
    const surface = await workspacesScreen((request) => {
      if (request.method === "POST" && request.url.endsWith("/api/workspaces/ws_1/credit-grants")) {
        return json({ grantId: "g-sheet" }, 201);
      }
      if (request.url.includes("/api/workspaces/ws_1/billing")) {
        billingReads += 1;
        return json(BILLING_VIEW_WITH_PAGINATION);
      }
      return json({ workspaces: WORKSPACES });
    });
    try {
      await surface.click(rowAction(surface, "Acme", "Billing"));
      const sheet = () => surface.win.document.querySelector('[data-slot="sheet-content"]');
      expect(sheet()).not.toBeNull();
      const grantTrigger = [...(sheet()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent === "Grant Credits",
      );
      await surface.click(grantTrigger ?? null);
      await surface.type('input[name="amountCredits"]', "50");
      await surface.type('input[name="reason"]', "sheet compensation");
      await submitDialog(surface);

      expect(surface.win.document.querySelector('[data-slot="dialog-content"]')).toBeNull();
      const sheetStatuses = [...(sheet()?.querySelectorAll('[role="status"]') ?? [])].map(
        (node) => node.textContent,
      );
      expect(sheetStatuses.some((text) => text?.includes("Granted +50.00 Credits to Acme."))).toBe(true);
      const savedNotices = [...surface.win.document.querySelectorAll('[role="status"]')].filter((node) =>
        node.textContent?.includes("Granted +50.00 Credits to Acme."),
      );
      expect(savedNotices).toHaveLength(1);
      expect(savedNotices[0] !== undefined && sheet()?.contains(savedNotices[0]) === true).toBe(true);
      expect(billingReads).toBeGreaterThan(1);
    } finally {
      await surface.close();
    }
  });
});

describe("Bots screen", () => {
  const rowAction = (surface: Surface, needle: string, label: string): DomElement | null =>
    [...(rowContaining(surface, needle)?.querySelectorAll("button") ?? [])].find(
      (node) => node.textContent === label,
    ) ?? null;

  const confirmButton = (surface: Surface): DomElement | null =>
    [...surface.win.document.querySelectorAll('[data-slot="dialog-content"] button')].find(
      (node) => node.textContent === "Confirm",
    ) ?? null;

  test("loading renders the table skeleton", async () => {
    const surface = await botsScreen(never);
    expect(surface.container.querySelector('[data-slot="page-skeleton"]')).not.toBeNull();
    await surface.close();
  });

  test("a failed read renders the error state", async () => {
    const surface = await botsScreen(failed);
    expect(surface.container.querySelector('[data-slot="error-state"]')?.textContent).toContain(
      "Could not load the bot list.",
    );
    await surface.close();
  });

  test("an empty list renders the empty state", async () => {
    const surface = await botsScreen(() => json({ bots: [] }));
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No bots");
    await surface.close();
  });

  test("rows carry the bot, its workspace, scope, stamp and counts", async () => {
    const surface = await botsScreen(() => json({ bots: BOTS }));
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(3);

    const shared = rowContaining(surface, "mstar-inspector");
    expect(shared?.textContent).toContain("app 4803300");
    expect(shared?.textContent).toContain("Acme");
    expect(shared?.querySelector('[data-slot="status-badge"]')?.textContent).toBe("official");
    expect(shared?.textContent).toContain("shared");
    expect(shared?.textContent).toContain("2026-11-15 12:03");
    expect(shared?.textContent).toContain("2");
    expect(
      [...(rowContaining(surface, "team-a-reviewer")?.querySelectorAll('[data-slot="status-badge"]') ?? [])].map(
        (node) => node.textContent,
      ),
    ).toEqual(["owned"]);
    expect(rowContaining(surface, "acme-bot")?.textContent).toContain("—");
    await surface.close();
  });

  test("the action is disabled with the reason outside the official workspace", async () => {
    const surface = await botsScreen(() => json({ bots: BOTS }));
    const action = rowAction(surface, "team-a-reviewer", "Sharing unavailable");
    expect(action).not.toBeNull();
    expect((action as unknown as HTMLButtonElement).disabled).toBe(true);
    expect(rowContaining(surface, "team-a-reviewer")?.textContent).toContain(
      "Only bots in the official workspace can be shared.",
    );
    await surface.close();
  });

  test("a share that outlived the designation stays revocable", async () => {
    const stale = [{ ...BOTS[1]!, scope: "shared", sharedAt: "2026-11-01T09:00:00.000Z" }];
    const surface = await botsScreen(() => json({ bots: stale }));
    const action = rowAction(surface, "team-a-reviewer", "Unshare");
    expect(action).not.toBeNull();
    expect((action as unknown as HTMLButtonElement).disabled).toBe(false);
    await surface.close();
  });

  test("sharing writes one PATCH and re-reads the list", async () => {
    const surface = await botsScreen((request) =>
      request.method === "PATCH" ? json({ botId: "bot-3", scope: "shared", sharedAt: "x" }) : json({ bots: BOTS }),
    );
    await surface.click(rowAction(surface, "acme-bot", "Share"));

    const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
    expect(dialog?.textContent).toContain("Share acme-bot platform-wide?");
    expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
    await surface.click(confirmButton(surface));

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.url).toBe("/_internal_admin/api/bots/bot-3/scope");
    expect(patches[0]?.body).toEqual({ scope: "shared" });
    expect(surface.sent.filter((request) => request.method === "GET")).toHaveLength(2);
    await surface.close();
  });

  test("unsharing asks first and names the consequence before writing", async () => {
    const surface = await botsScreen((request) =>
      request.method === "PATCH" ? json({ botId: "bot-1", scope: "owned", sharedAt: null }) : json({ bots: BOTS }),
    );
    await surface.click(rowAction(surface, "mstar-inspector", "Unshare"));

    const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
    expect(dialog?.textContent).toContain("Stop sharing mstar-inspector?");
    // D9/F13: a consumer's chain may hold other bots, so the consequence is
    // chain fall-through, not a Blocked target.
    expect(dialog?.textContent).toContain(
      "Workspaces using this bot skip it from then on: a delivery falls through to the next bot in its chain, or is refused when none is left, until it is shared again.",
    );
    await surface.click(confirmButton(surface));

    const patches = surface.sent.filter((request) => request.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toEqual({ scope: "owned", confirm: true });
    await surface.close();
  });

  test("a search asks the server for q and shows the matching counter", async () => {
    const surface = await botsScreen((request) =>
      json({ bots: serverFiltered(BOTS, request, (row) => [row.name]) }),
    );
    expect(surface.text()).toContain("3 / 3");
    await surface.type('input[type="search"]', "team");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(rowContaining(surface, "team-a-reviewer")).not.toBeNull();
    expect(surface.text()).toContain("1 / 1");
    expect(surface.sent.at(-1)?.url).toContain("q=team");

    await surface.type('input[type="search"]', "zzz");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain(
      "No matches",
    );
    await surface.close();
  });

  test("the pager moves a bot table between server pages", async () => {
    const surface = await botsScreen((request) => {
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      return json({
        bots: page === 2 ? [BOTS[2]!] : [BOTS[0]!, BOTS[1]!],
        pagination: { page, limit: 2, total: 3, totalPages: 2 },
      });
    });
    const navButton = (label: string) =>
      [...surface.container.querySelectorAll("button")].find((node) => node.textContent === label) ??
      null;
    const disabled = (label: string): boolean | undefined =>
      (navButton(label) as unknown as HTMLButtonElement | null)?.disabled;

    expect(surface.text()).toContain("Page 1 of 2");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(disabled("Next")).toBe(false);
    await surface.click(navButton("Next"));
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(rowContaining(surface, "acme-bot")).not.toBeNull();
    expect(surface.text()).toContain("Page 2 of 2");
    expect(disabled("Next")).toBe(true);
    await surface.close();
  });

  test("a refused share keeps the localised primary message with the server detail", async () => {
    const surface = await botsScreen((request) =>
      request.method === "PATCH"
        ? json({ error: "bot is outside the official workspace" }, 409)
        : json({ bots: BOTS }),
    );
    await surface.click(rowAction(surface, "acme-bot", "Share"));
    await surface.click(confirmButton(surface));

    const alert = surface.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not change the sharing of acme-bot.");
    expect(alert?.textContent).toContain("Server: bot is outside the official workspace");
    await surface.close();
  });
});

describe("Users screen", () => {
  test("loading renders the table skeleton", async () => {
    const surface = await usersScreen(never);
    expect(surface.container.querySelector('[data-slot="page-skeleton"]')).not.toBeNull();
    await surface.close();
  });

  test("a failed read renders the error state", async () => {
    const surface = await usersScreen(failed);
    expect(surface.container.querySelector('[data-slot="error-state"]')?.textContent).toContain(
      "Could not load the user list.",
    );
    await surface.close();
  });

  test("an empty list renders the empty state", async () => {
    const surface = await usersScreen(() => json({ users: [] }));
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No users");
    await surface.close();
  });

  test("rows separate operator status from live support access", async () => {
    const surface = await usersScreen(() => json({ users: USERS }));
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(rowContaining(surface, "octocat")?.textContent).toContain("Operator");
    expect(rowContaining(surface, "octocat")?.textContent).toContain("2026-08-26");
    expect(rowContaining(surface, "ops")?.textContent).toContain("Support (2)");
    expect(rowContaining(surface, "yuki")?.textContent).toContain("User");
    expect(surface.container.querySelectorAll('[data-tone="accent"]')).toHaveLength(1);
    expect(
      rowContaining(surface, "octocat")?.querySelector('[data-slot="status-badge"]')?.getAttribute("data-tone"),
    ).toBe("accent");
    await surface.close();
  });

  test("a search asks the server for q and shows the matching counter", async () => {
    const surface = await usersScreen((request) =>
      json({ users: serverFiltered(USERS, request, (row) => [row.login]) }),
    );
    expect(surface.text()).toContain("3 / 3");
    await surface.type('input[type="search"]', "yuki");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(surface.text()).toContain("1 / 1");
    expect(surface.sent.at(-1)?.url).toContain("q=yuki");
    await surface.type('input[type="search"]', "OCTO");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(rowContaining(surface, "octocat")).not.toBeNull();
    await surface.close();
  });

  test("a non-matching search shows the shared empty state", async () => {
    const surface = await usersScreen((request) =>
      json({ users: serverFiltered(USERS, request, (row) => [row.login]) }),
    );
    await surface.type('input[type="search"]', "zzz");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No matches");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).not.toContain("No users");
    await surface.close();
  });

  test("a typed query over an empty table reads as no matches", async () => {
    const surface = await usersScreen(() => json({ users: [] }));
    await surface.type('input[type="search"]', "zzz");
    const empty = surface.container.querySelector('[data-slot="empty-state"]');
    expect(empty?.textContent).toContain("No matches");
    expect(empty?.textContent).not.toContain("No users");
    await surface.close();
  });

  test("a zh_CN render shows Chinese copy for the page and the search control", async () => {
    const surface = await usersScreen(
      (request) => json({ users: serverFiltered(USERS, request, (row) => [row.login]) }),
      "zh_CN",
    );
    expect(surface.text()).toContain("此平台上的所有账号。");
    const input = surface.container.querySelector('input[type="search"]');
    expect(input?.getAttribute("placeholder")).toBe("搜索");
    await surface.type('input[type="search"]', "yuki");
    expect(surface.text()).toContain("1 / 1");
    await surface.close();
  });
});

describe("Support access screen", () => {
  const respondWith =
    (grants: () => unknown): Respond =>
    (request) => {
      if (request.method !== "GET") return json({}, 201);
      return json(
        request.url.endsWith("/support-grants") ? { grants: grants() } : { workspaces: WORKSPACES },
      );
    };

  test("loading renders the table skeleton", async () => {
    const surface = await supportScreen(never);
    expect(surface.container.querySelector('[data-slot="page-skeleton"]')).not.toBeNull();
    await surface.close();
  });

  test("a failed read renders the error state", async () => {
    const surface = await supportScreen(failed);
    expect(surface.container.querySelector('[data-slot="error-state"]')?.textContent).toContain(
      "Could not load the support grants.",
    );
    await surface.close();
  });

  test("no open window renders the empty state beside the create form", async () => {
    const surface = await supportScreen(respondWith(() => []));
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain(
      "No open support windows",
    );
    expect(surface.container.querySelector("#grant-operator")).not.toBeNull();
    await surface.close();
  });

  test("rows name the operator, workspace, reason and expiry in UTC", async () => {
    const surface = await supportScreen(respondWith(() => [GRANT]));
    const row = rowContaining(surface, "incident 42");
    expect(row?.textContent).toContain("ops");
    expect(row?.textContent).toContain("Acme");
    expect(row?.textContent).toContain("2026-10-26 09:00 UTC");
    await surface.close();
  });

  test("names a granted workspace from its own row, not from any loaded workspace page", async () => {
    const aged = {
      ...GRANT,
      id: "g_old",
      workspace_id: "ws_old",
      workspace_name: "Old Hall",
      reason: "aged tenant",
    };
    const surface = await supportScreen((request) =>
      request.method === "GET" && request.url.endsWith("/support-grants")
        ? json({ grants: [aged] })
        : json({ workspaces: WORKSPACES }),
    );

    const row = rowContaining(surface, "aged tenant");
    expect(row?.textContent).toContain("Old Hall");
    expect(row?.textContent).not.toContain("ws_old");
    await surface.close();
  });

  test("the form creates one grant and the row revokes it", async () => {
    let created = false;
    const surface = await supportScreen((request) => {
      if (request.method === "POST") {
        created = true;
        return json({ grant: GRANT }, 201);
      }
      if (request.method === "DELETE") return json({ id: GRANT.id, workspaceId: GRANT.workspace_id });
      return json(
        request.url.endsWith("/support-grants") ? { grants: created ? [GRANT] : [] } : { workspaces: WORKSPACES },
      );
    });

    await surface.openSelect(surface.container.querySelector("#grant-workspace"));
    await surface.pickOption("Acme");
    await surface.type("#grant-operator", "ops");
    await surface.type("#grant-reason", "incident 42");
    await act(async () => {
      surface.container
        .querySelector("form")
        ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    const posts = surface.sent.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe("/_internal_admin/api/support-grants");
    expect(posts[0]?.body).toEqual({
      workspaceId: "ws_1",
      operatorLogin: "ops",
      reason: "incident 42",
      ttlHours: 24,
    });

    expect(rowContaining(surface, "incident 42")?.textContent).toContain("Acme");

    const revoke = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Revoke",
    );
    await surface.click(revoke ?? null);

    const deletes = surface.sent.filter((request) => request.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.url).toBe("/_internal_admin/api/support-grants/g1");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain(
      "No open support windows",
    );
    await surface.close();
  });

  test("the form renders inside CardContent under a CardHeader title", async () => {
    const surface = await supportScreen(respondWith(() => []));
    const header = surface.container.querySelector('[data-slot="card-header"]');
    expect(header?.textContent).toContain("New support window");
    const content = surface.container.querySelector('[data-slot="card-content"]');
    expect(content).not.toBeNull();
    expect(content?.querySelector("#grant-operator")).not.toBeNull();
    await surface.close();
  });

  test("revoking one row leaves the other revoke buttons enabled", async () => {
    const deleteGate = Promise.withResolvers<Response>();
    const surface = await supportScreen((request) => {
      if (request.method === "DELETE") return deleteGate.promise;
      return json(
        request.url.endsWith("/support-grants") ? { grants: [GRANT, GRANT2] } : { workspaces: WORKSPACES },
      );
    });

    const inFlightButton = rowContaining(surface, "incident 42")?.querySelector("button");
    await surface.click(inFlightButton ?? null);
    expect(inFlightButton?.disabled).toBe(true);

    const otherButton = rowContaining(surface, "incident 43")?.querySelector("button");
    expect(otherButton?.disabled).toBe(false);

    deleteGate.resolve(json({ id: GRANT.id, workspaceId: GRANT.workspace_id }));
    await act(async () => {});
    expect(rowContaining(surface, "incident 42")).toBeNull();
    await surface.close();
  });

  test("a second submit while the create flies sends no second POST", async () => {
    const createGate = Promise.withResolvers<Response>();
    const surface = await supportScreen((request) => {
      if (request.method === "POST") return createGate.promise;
      return json(
        request.url.endsWith("/support-grants") ? { grants: [] } : { workspaces: WORKSPACES },
      );
    });

    await surface.openSelect(surface.container.querySelector("#grant-workspace"));
    await surface.pickOption("Acme");
    await surface.type("#grant-operator", "ops");
    await surface.type("#grant-reason", "incident 42");
    const submitButton = surface.container.querySelector("button[type=submit]");

    await surface.click(submitButton ?? null);
    expect((submitButton as unknown as HTMLButtonElement | null)?.disabled).toBe(true);
    await surface.click(submitButton ?? null);
    expect(surface.sent.filter((request) => request.method === "POST")).toHaveLength(1);

    createGate.resolve(json({ grant: GRANT }, 201));
    await act(async () => {});
    expect((submitButton as unknown as HTMLButtonElement | null)?.disabled).toBe(false);
    await surface.close();
  });

  test("two concurrent revokes keep both rows disabled independently", async () => {
    const gates = new Map<string, Gate>();
    const surface = await supportScreen((request) => {
      if (request.method === "DELETE") {
        const gate = Promise.withResolvers<Response>();
        gates.set(request.url, gate);
        return gate.promise;
      }
      return json(
        request.url.endsWith("/support-grants") ? { grants: [GRANT, GRANT2] } : { workspaces: WORKSPACES },
      );
    });

    const firstButton = rowContaining(surface, "incident 42")?.querySelector("button");
    const secondButton = rowContaining(surface, "incident 43")?.querySelector("button");
    await surface.click(firstButton ?? null);
    await surface.click(secondButton ?? null);
    expect(firstButton?.disabled).toBe(true);
    expect(secondButton?.disabled).toBe(true);

    gates.get("/_internal_admin/api/support-grants/g1")?.resolve(json({ id: GRANT.id, workspaceId: GRANT.workspace_id }));
    await act(async () => {});
    expect(rowContaining(surface, "incident 42")).toBeNull();
    expect(rowContaining(surface, "incident 43")?.querySelector("button")?.disabled).toBe(true);

    gates.get("/_internal_admin/api/support-grants/g2")?.resolve(json({ id: GRANT2.id, workspaceId: GRANT2.workspace_id }));
    await act(async () => {});
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain(
      "No open support windows",
    );
    await surface.close();
  });

  test("the workspace picker searches past the first 200 workspaces", async () => {
    const many = Array.from({ length: 205 }, (_, index) => ({
      ...WORKSPACES[0]!,
      id: `ws-${index + 1}`,
      name: `Workspace ${index + 1}`,
      slug: `workspace-${index + 1}`,
    }));
    const surface = await supportScreen((request) => {
      if (request.url.endsWith("/support-grants")) return json({ grants: [] });
      const url = new URL(request.url, "http://localhost");
      const page = Number(url.searchParams.get("page") ?? "1");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const matches = many.filter((row) => q === "" || row.name.toLowerCase().includes(q));
      return json({
        workspaces: matches.slice((page - 1) * limit, page * limit),
        pagination: { page, limit, total: matches.length, totalPages: Math.ceil(matches.length / limit) },
      });
    });

    expect(surface.text()).toContain("Page 1 of 5");
    await surface.type('input[type="search"]', "Workspace 205");
    expect(surface.sent.some((request) => request.url.includes("q=Workspace%20205"))).toBe(true);

    await surface.openSelect(surface.container.querySelector("#grant-workspace"));
    expect(await surface.pickOption("Workspace 205")).not.toBeNull();
    await surface.type("#grant-operator", "ops");
    await surface.type("#grant-reason", "incident 42");
    await act(async () => {
      surface.container
        .querySelector("form")
        ?.dispatchEvent(new surface.win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});

    const posts = surface.sent.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    expect((posts[0]?.body as { workspaceId?: string } | undefined)?.workspaceId).toBe("ws-205");
    await surface.close();
  });

  test("a failed picker page refresh reports it and Retry loads the requested page", async () => {
    const many = Array.from({ length: 120 }, (_, index) => ({
      ...WORKSPACES[0]!,
      id: `ws-${index + 1}`,
      name: `Workspace ${index + 1}`,
      slug: `workspace-${index + 1}`,
    }));
    let failing = false;
    const surface = await supportScreen((request) => {
      if (request.url.endsWith("/support-grants")) return json({ grants: [] });
      if (failing) return failed();
      const url = new URL(request.url, "http://localhost");
      const page = Number(url.searchParams.get("page") ?? "1");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      return json({
        workspaces: many.slice((page - 1) * limit, page * limit),
        pagination: { page, limit, total: many.length, totalPages: Math.ceil(many.length / limit) },
      });
    });

    expect(surface.text()).toContain("Page 1 of 3");
    failing = true;
    const next = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Next",
    );
    await surface.click(next ?? null);

    expect(surface.sent.some((request) => request.url.includes("page=2"))).toBe(true);
    expect(surface.container.querySelector('[data-slot="error-state"]')).toBeNull();
    expect(surface.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not load the workspace list.",
    );
    // The stale page stays labelled as page 1, not as the requested page 2.
    expect(surface.text()).toContain("Page 1 of 3");
    expect(next?.disabled).toBe(true);

    failing = false;
    const retry = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry",
    );
    await surface.click(retry ?? null);

    expect(surface.container.querySelector('[role="alert"]')).toBeNull();
    expect(surface.text()).toContain("Page 2 of 3");
    const nextAfterRetry = [...surface.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Next",
    );
    expect(nextAfterRetry?.disabled).toBe(false);
    await surface.close();
  });

  test("the picker's search box is outside the grant form, so Enter cannot submit it", async () => {
    const surface = await supportScreen((request) => {
      if (request.method === "POST") return json({ grant: GRANT }, 201);
      return json(
        request.url.endsWith("/support-grants") ? { grants: [] } : { workspaces: WORKSPACES },
      );
    });

    await surface.openSelect(surface.container.querySelector("#grant-workspace"));
    await surface.pickOption("Acme");
    await surface.type("#grant-operator", "ops");
    await surface.type("#grant-reason", "incident 42");

    const search = surface.container.querySelector(
      'input[type="search"]',
    ) as unknown as HTMLInputElement;
    expect(search.form).toBeNull();
    expect(surface.container.querySelectorAll('form button[type="submit"]')).toHaveLength(1);

    await surface.type(search as unknown as DomElement, "guild");
    expect(surface.sent.filter((request) => request.method === "POST")).toHaveLength(0);
    await surface.close();
  });

  test("the picker keeps showing the selected workspace name after paging or searching away", async () => {
    const many = Array.from({ length: 60 }, (_, index) => ({
      ...WORKSPACES[0]!,
      id: `ws-${index + 1}`,
      name: `Workspace ${index + 1}`,
      slug: `workspace-${index + 1}`,
    }));
    const surface = await supportScreen((request) => {
      if (request.method === "POST") return json({ grant: GRANT }, 201);
      if (request.url.endsWith("/support-grants")) return json({ grants: [] });
      const url = new URL(request.url, "http://localhost");
      const page = Number(url.searchParams.get("page") ?? "1");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const matches = many.filter((row) => q === "" || row.name.toLowerCase().includes(q));
      return json({
        workspaces: matches.slice((page - 1) * limit, page * limit),
        pagination: { page, limit, total: matches.length, totalPages: Math.ceil(matches.length / limit) },
      });
    });

    const trigger = (): DomElement | null => surface.container.querySelector("#grant-workspace");
    await surface.openSelect(trigger());
    await surface.pickOption("Workspace 1");
    expect(trigger()?.textContent).toContain("Workspace 1");
    expect(trigger()?.hasAttribute("data-placeholder")).toBe(false);

    const nextButton = [...surface.container.querySelectorAll("button")].find(
      (node) => node.textContent === "Next",
    );
    await surface.click(nextButton ?? null);
    expect(surface.text()).toContain("Page 2 of 2");
    expect(trigger()?.textContent).toContain("Workspace 1");
    expect(trigger()?.hasAttribute("data-placeholder")).toBe(false);

    await surface.type('input[type="search"]', "Workspace 60");
    expect(surface.sent.some((request) => request.url.includes("q=Workspace%2060"))).toBe(true);
    expect(trigger()?.textContent).toContain("Workspace 1");
    expect(trigger()?.hasAttribute("data-placeholder")).toBe(false);

    await surface.type("#grant-operator", "ops");
    await surface.type("#grant-reason", "incident 42");
    await surface.click(surface.container.querySelector("form button[type=submit]"));

    const posts = surface.sent.filter((request) => request.method === "POST");
    expect(posts).toHaveLength(1);
    expect((posts[0]?.body as { workspaceId?: string } | undefined)?.workspaceId).toBe("ws-1");
    await surface.close();
  });

  test("a zh_CN render shows the page's dictionary copy", async () => {
    const surface = await supportScreen(respondWith(() => []), "zh_CN");
    expect(surface.text()).toContain("支持访问");
    expect(surface.container.querySelector('[data-slot="card-header"]')?.textContent).toContain("新建支持窗口");
    expect(surface.container.querySelector('[data-slot="card-content"] #grant-operator')).not.toBeNull();
    expect(surface.container.querySelector("button[type=submit]")?.textContent).toContain("授予访问");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain(
      "没有开放的支持窗口",
    );
    await surface.close();
  });
});

const USAGE = {
  month: "2026-11",
  workspaces: [
    { workspaceId: "ws-alpha", workspaceName: "Alpha", workspaceSlug: "acme", sharedReviews: 12, ownReviews: 4 },
    { workspaceId: "ws-gamma", workspaceName: "Gamma", workspaceSlug: "guild", sharedReviews: 0, ownReviews: 9 },
    { workspaceId: "ws-beta", workspaceName: "Beta", workspaceSlug: "beta", sharedReviews: 0, ownReviews: 0 },
  ],
};

function usageCells(surface: Surface, needle: string): [string, string] {
  const cells = rowContaining(surface, needle)?.querySelectorAll("td") ?? [];
  return [cells[1]?.textContent ?? "", cells[2]?.textContent ?? ""];
}

describe("Usage screen", () => {
  test("the heading names the window the read answered for", async () => {
    const surface = await usageScreen(() => json(USAGE));
    expect(surface.text()).toContain("Reviews per workspace · 2026-11 (UTC)");
    await surface.close();
  });

  test("rows carry the workspace and the two counts, zeros included", async () => {
    const surface = await usageScreen(() => json(USAGE));
    expect([...surface.container.querySelectorAll("th")].map((th) => th.textContent)).toEqual([
      "Workspace",
      "Shared bot",
      "Own bots",
    ]);
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(rowContaining(surface, "Alpha")?.textContent).toContain("acme");
    expect(usageCells(surface, "Alpha")).toEqual(["12", "4"]);
    expect(usageCells(surface, "Gamma")).toEqual(["0", "9"]);
    expect(usageCells(surface, "Beta")).toEqual(["0", "0"]);
    await surface.close();
  });

  test("a search asks the server for q and shows the matching counter", async () => {
    const surface = await usageScreen((request) =>
      json({
        month: USAGE.month,
        workspaces: serverFiltered(USAGE.workspaces, request, (row) => [
          row.workspaceName,
          row.workspaceSlug,
        ]),
      }),
    );
    expect(surface.text()).toContain("3 / 3");
    await surface.type('input[type="search"]', "guild");
    expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(surface.text()).toContain("1 / 1");
    expect(rowContaining(surface, "Gamma")).not.toBeNull();
    await surface.close();
  });

  test("a non-matching search and an empty deployment borrow the existing empty states", async () => {
    const surface = await usageScreen((request) =>
      json({
        month: USAGE.month,
        workspaces: serverFiltered(USAGE.workspaces, request, (row) => [
          row.workspaceName,
          row.workspaceSlug,
        ]),
      }),
    );
    await surface.type('input[type="search"]', "zzz");
    expect(surface.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No matches");
    await surface.close();

    const empty = await usageScreen(() => json({ month: "2026-11", workspaces: [] }));
    expect(empty.container.querySelector('[data-slot="empty-state"]')?.textContent).toContain("No workspaces");
    await empty.close();
  });
});

describe("Pager stale-page recovery", () => {
  const flush = async () => {
    for (let turn = 0; turn < 8; turn += 1) await act(async () => {});
  };

  test("workspaces table recovers an overrange page to the valid last page", async () => {
    let stale = false;
    const surface = await workspacesScreen((request) => {
      if (request.method !== "GET" || !request.url.includes("/api/workspaces")) return json({});
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      if (page === 3) {
        stale = true;
        return json({
          workspaces: [],
          officialWorkspaceId: null,
          officialWorkspaceName: null,
          pagination: { page: 3, limit: 1, total: 2, totalPages: 2 },
        });
      }
      const total = stale ? 2 : 3;
      return json({
        workspaces: [page === 2 ? WORKSPACES[1]! : WORKSPACES[0]!],
        officialWorkspaceId: null,
        officialWorkspaceName: null,
        pagination: { page, limit: 1, total, totalPages: total },
      });
    });
    try {
      const next = () =>
        [...surface.container.querySelectorAll("button")].filter((button) => button.textContent === "Next").at(-1) ??
        null;
      expect(rowContaining(surface, "Acme")).not.toBeNull();
      await surface.click(next());
      expect(rowContaining(surface, "Guild")).not.toBeNull();
      await surface.click(next());
      await flush();
      expect(requestedPages(surface, "/api/workspaces")).toEqual(["1", "1", "2", "3", "2"]);
      const pager = [...surface.container.querySelectorAll('[data-slot="long-list-pagination"]')].at(-1)!;
      expect(pager.querySelector('[data-slot="long-list-page"]')?.textContent).toBe("Page 2 of 2");
      expect(pager.querySelector('[data-slot="long-list-status"]')?.textContent).toBe("2–2 / 2");
      expect(rowContaining(surface, "Guild")).not.toBeNull();
      expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    } finally {
      await surface.close();
    }
  });

  test("bots table recovers an overrange page to the valid last page", async () => {
    let stale = false;
    const surface = await botsScreen((request) => {
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      if (page === 3) {
        stale = true;
        return json({ bots: [], pagination: { page: 3, limit: 1, total: 2, totalPages: 2 } });
      }
      const total = stale ? 2 : 3;
      return json({
        bots: [page === 2 ? BOTS[1]! : BOTS[0]!],
        pagination: { page, limit: 1, total, totalPages: total },
      });
    });
    try {
      const next = () => buttonNamed(surface, "Next");
      await surface.click(next());
      await surface.click(next());
      await flush();
      expect(requestedPages(surface, "/api/bots")).toEqual(["1", "2", "3", "2"]);
      expect(surface.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe("Page 2 of 2");
      expect(surface.container.querySelector('[data-slot="long-list-status"]')?.textContent).toBe("2–2 / 2");
      expect(rowContaining(surface, "team-a-reviewer")).not.toBeNull();
      expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    } finally {
      await surface.close();
    }
  });

  test("users table recovers an overrange page to the valid last page", async () => {
    let stale = false;
    const surface = await usersScreen((request) => {
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      if (page === 3) {
        stale = true;
        return json({ users: [], pagination: { page: 3, limit: 1, total: 2, totalPages: 2 } });
      }
      const total = stale ? 2 : 3;
      return json({
        users: [page === 2 ? USERS[1]! : USERS[0]!],
        pagination: { page, limit: 1, total, totalPages: total },
      });
    });
    try {
      const next = () => buttonNamed(surface, "Next");
      await surface.click(next());
      await surface.click(next());
      await flush();
      expect(requestedPages(surface, "/api/users")).toEqual(["1", "2", "3", "2"]);
      expect(surface.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe("Page 2 of 2");
      expect(surface.container.querySelector('[data-slot="long-list-status"]')?.textContent).toBe("2–2 / 2");
      expect(rowContaining(surface, "ops")).not.toBeNull();
      expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    } finally {
      await surface.close();
    }
  });

  test("usage table recovers an overrange page to the valid last page", async () => {
    let stale = false;
    const surface = await usageScreen((request) => {
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      if (page === 3) {
        stale = true;
        return json({
          month: USAGE.month,
          workspaces: [],
          pagination: { page: 3, limit: 1, total: 2, totalPages: 2 },
        });
      }
      const total = stale ? 2 : 3;
      return json({
        month: USAGE.month,
        workspaces: [page === 2 ? USAGE.workspaces[1]! : USAGE.workspaces[0]!],
        pagination: { page, limit: 1, total, totalPages: total },
      });
    });
    try {
      const next = () => buttonNamed(surface, "Next");
      await surface.click(next());
      await surface.click(next());
      await flush();
      expect(requestedPages(surface, "/api/usage")).toEqual(["1", "2", "3", "2"]);
      expect(surface.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe("Page 2 of 2");
      expect(surface.container.querySelector('[data-slot="long-list-status"]')?.textContent).toBe("2–2 / 2");
      expect(rowContaining(surface, "Gamma")).not.toBeNull();
      expect(surface.container.querySelectorAll("tbody tr")).toHaveLength(1);
    } finally {
      await surface.close();
    }
  });

  test("workspace picker recovers an overrange page to the valid last page", async () => {
    let stale = false;
    const surface = await supportScreen((request) => {
      if (request.method !== "GET") return json({ grants: [] });
      if (request.url.endsWith("/support-grants")) return json({ grants: [] });
      const page = Number(new URL(request.url, "http://localhost").searchParams.get("page") ?? "1");
      if (page === 3) {
        stale = true;
        return json({ workspaces: [], pagination: { page: 3, limit: 1, total: 2, totalPages: 2 } });
      }
      const total = stale ? 2 : 3;
      return json({
        workspaces: [page === 2 ? WORKSPACES[1]! : WORKSPACES[0]!],
        pagination: { page, limit: 1, total, totalPages: total },
      });
    });
    try {
      const next = () =>
        [...surface.container.querySelectorAll('[data-slot="long-list-nav"] button')].find(
          (button) => button.textContent === "Next",
        ) ?? null;
      expect(surface.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe("Page 1 of 3");
      await surface.click(next());
      expect(surface.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe("Page 2 of 3");
      await surface.click(next());
      await flush();
      expect(requestedPages(surface, "/api/workspaces")).toEqual(["1", "2", "3", "2"]);
      expect(surface.container.querySelector('[data-slot="long-list-page"]')?.textContent).toBe("Page 2 of 2");
      expect(surface.container.querySelector('[data-slot="long-list-status"]')?.textContent).toBe("2–2 / 2");
      await surface.openSelect(surface.container.querySelector("#grant-workspace"));
      const options = [...surface.win.document.querySelectorAll('[role="option"]')].map(
        (option) => option.textContent,
      );
      expect(options).toContain("Guild");
      expect(options).not.toContain("Acme");
    } finally {
      await surface.close();
    }
  });
});
