import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { BotsPage } from "../../src/spa/admin/BotsPage";
import { RuntimePage } from "../../src/spa/admin/RuntimePage";
import { UsersPage } from "../../src/spa/admin/UsersPage";
import * as adminApi from "../../src/spa/admin/api";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Sent = { url: string; method: string; body: unknown };
type Respond = (request: Sent) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const LIST_KEYS = ["workspaces", "users", "bots"] as const;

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
  pickLastOption: () => Promise<void>;
  type: (target: string | DomElement | null, value: string) => Promise<void>;
  close: () => Promise<void>;
};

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
    async pickLastOption() {
      const options = [...win.document.querySelectorAll('[role="option"]')];
      const option = options.at(-1) ?? null;
      await act(async () => {
        option?.dispatchEvent(
          new win.PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
        );
        option?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
    },
    async type(target: string | DomElement | null, value: string) {
      const input =
        typeof target === "string"
          ? (container.querySelector(target) ?? win.document.querySelector(target))
          : target;
      if (input === null) return;
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, value);
        input.dispatchEvent(new win.Event("input", { bubbles: true }));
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

function rowContaining(surface: Surface, needle: string): DomElement | null {
  return [...surface.container.querySelectorAll("tr")].find((row) => row.textContent?.includes(needle)) ?? null;
}

const DURATION_REPORT = {
  window: { days: 30, startMs: 0, endMs: 1 },
  sampleSize: 0,
  total: null,
  phases: { queueWait: null, execution: null, publication: null },
  excluded: { "check-open-at-settle": 0, "no-settlement-record": 0, "no-boundary": 0, unsettled: 0, "pre-prepare": 0 },
  cutoff: null,
};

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
const SWEEP_VALUES = {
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

async function runtimeScreen(respond: Respond): Promise<Surface> {
  return mount(createElement(RuntimePage, { locale: "en" }), (request) =>
    request.url.startsWith("/_internal_admin/api/runtime/duration-report")
      ? json(DURATION_REPORT)
      : respond(request),
  );
}

async function botsScreen(respond: Respond): Promise<Surface> {
  return mount(createElement(BotsPage, { locale: "en" }), respond);
}

async function usersScreen(respond: Respond): Promise<Surface> {
  return mount(createElement(UsersPage, { locale: "en" }), respond);
}

async function chooseLastValue(surface: Surface, control: DomElement): Promise<void> {
  if (control.tagName === "SELECT") {
    const select = control as unknown as { options: Array<{ value: string }>; value: string };
    const last = select.options[select.options.length - 1]?.value ?? "";
    const setter = Object.getOwnPropertyDescriptor(surface.win.HTMLSelectElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(select, last);
      control.dispatchEvent(new surface.win.Event("change", { bubbles: true }));
    });
    await act(async () => {});
    return;
  }
  await surface.openSelect(control);
  await surface.pickLastOption();
}

const APP_BOT = {
  botId: "app-bot",
  name: "Alpha App Bot",
  githubAppId: 7001,
  workspaceId: "default",
  workspaceName: "Default",
  isOfficial: true,
  scope: "owned",
  sharedAt: null,
  botScope: "owned",
  botSharedAt: null,
  installationCount: 0,
  liveTargetCount: 0,
  deletedAt: null,
};
const STANDALONE_BOT = {
  botId: "bot-standalone",
  name: "Zulu Review Bot",
  githubAppId: null,
  workspaceId: "ws-standalone",
  workspaceName: "Standalone Workspace",
  isOfficial: true,
  scope: null,
  sharedAt: null,
  botScope: "shared",
  botSharedAt: "2026-11-15T12:03:00.000Z",
  installationCount: 0,
  liveTargetCount: 0,
  deletedAt: null,
};

const USERS = [
  { login: "octocat", createdAt: "2026-08-26T09:00:00.000Z", workspaceCount: 2, activeGrantCount: 0, isOperator: true },
  { login: "target-user", createdAt: "2026-09-18T09:00:00.000Z", workspaceCount: 1, activeGrantCount: 0, isOperator: false },
];

describe("H2 — SPA runtime reviewLevel API", () => {
  test("readRuntime parses reviewLevel { value, levels, degraded }", async () => {
    globalThis.fetch = (async () =>
      json({
        ...RUNTIME,
        reviewLevel: { value: "quick", levels: ["quick", "default", "deep"], degraded: false },
      })) as unknown as typeof fetch;
    const parsed = (await adminApi.readRuntime()) as unknown as Record<string, unknown>;
    expect(parsed.reviewLevel).toEqual({
      value: "quick",
      levels: ["quick", "default", "deep"],
      degraded: false,
    });
  });

  test("saveReviewLevel PATCHes /runtime with { reviewLevel: { value } }", async () => {
    const saveReviewLevel = (adminApi as unknown as Record<string, unknown>).saveReviewLevel;
    expect(typeof saveReviewLevel).toBe("function");
    if (typeof saveReviewLevel !== "function") return;
    const sent: Sent[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return json({ reviewLevel: { value: "deep", levels: ["quick", "default", "deep"], degraded: false } });
    }) as typeof fetch;

    await (saveReviewLevel as (value: string) => Promise<unknown>)("deep");
    expect(sent).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { reviewLevel: { value: "deep" } },
      },
    ]);
  });

  test("RuntimePage renders the review-level control and saves through PATCH /runtime", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ reviewLevel: { value: "deep", levels: ["quick", "default", "deep"], degraded: false } })
        : json({
            ...RUNTIME,
            reviewLevel: { value: "default", levels: ["quick", "default", "deep"], degraded: false },
          }),
    );
    const control = surface.container.querySelector("#default-review-level");
    expect(control).not.toBeNull();
    await chooseLastValue(surface, control!);
    const submit = surface.container.querySelector("#default-review-level")?.closest("form")?.querySelector('button[type="submit"]') ?? null;
    await surface.click(submit);
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { reviewLevel: { value: "deep" } },
      },
    ]);
    await surface.close();
  });
});

describe("H3 — SPA bot scope parsing and editing", () => {
  test("readBots preserves botScope/botSharedAt and accepts a standalone review bot row", async () => {
    globalThis.fetch = (async () =>
      json({
        bots: [APP_BOT, STANDALONE_BOT],
        pagination: { page: 1, limit: 50, total: 2, totalPages: 1 },
      })) as unknown as typeof fetch;
    const page = await adminApi.readBots({ page: 1, q: "" });
    expect(page.bots).toHaveLength(2);
    const rows = page.bots as unknown as Array<Record<string, unknown>>;
    const standalone = rows.find((row) => row.botId === "bot-standalone");
    expect(standalone).toMatchObject({
      botId: "bot-standalone",
      githubAppId: null,
      scope: null,
      botScope: "shared",
      botSharedAt: "2026-11-15T12:03:00.000Z",
    });
    const app = rows.find((row) => row.botId === "app-bot");
    expect(app).toMatchObject({
      githubAppId: 7001,
      scope: "owned",
      botScope: "owned",
      botSharedAt: null,
    });
  });

  test("BotsPage renders standalone vs App-backed rows and edits standalone scope via /review-bots/:botId/scope", async () => {
    const surface = await botsScreen((request) => {
      if (request.method === "PATCH") {
        if (request.url.includes("/review-bots/")) {
          return json({ botId: "bot-standalone", scope: "owned", sharedAt: null });
        }
        return json({ botId: "app-bot", scope: "shared", sharedAt: "2026-12-01T00:00:00.000Z" });
      }
      return json({ bots: [APP_BOT, STANDALONE_BOT] });
    });

    const appRow = rowContaining(surface, "Alpha App Bot");
    expect(appRow).not.toBeNull();
    expect(appRow?.textContent).toContain("app 7001");

    const standaloneRow = rowContaining(surface, "Zulu Review Bot");
    expect(standaloneRow).not.toBeNull();
    expect(standaloneRow?.textContent).toContain("shared");
    expect(standaloneRow?.textContent).toContain("2026-11-15 12:03");
    const action = [...(standaloneRow?.querySelectorAll("button") ?? [])].find(
      (button) => !(button as unknown as HTMLButtonElement).disabled,
    );
    expect(action).toBeDefined();
    await surface.click(action ?? null);

    const dialog = surface.win.document.querySelector('[data-slot="dialog-content"]');
    if (dialog !== null) {
      expect(surface.sent.filter((request) => request.method === "PATCH")).toHaveLength(0);
      const confirm = [...dialog.querySelectorAll("button")].at(-1) ?? null;
      await surface.click(confirm);
    }
    const patch = surface.sent.find((request) => request.method === "PATCH");
    expect(patch).toEqual({
      url: "/_internal_admin/api/review-bots/bot-standalone/scope",
      method: "PATCH",
      body: { scope: "owned", confirm: true },
    });
    await surface.close();
  });
});

describe("H4 — SPA operator controls", () => {
  test("UsersPage deletes a user only after explicit confirmation and re-reads", async () => {
    const surface = await usersScreen((request) =>
      request.method === "DELETE" ? json({ deleted: true }) : json({ users: USERS }),
    );
    const row = rowContaining(surface, "target-user");
    expect(row).not.toBeNull();
    const buttons = [...(row?.querySelectorAll("button") ?? [])];
    expect(buttons.length).toBeGreaterThan(0);
    await surface.click(buttons[0] ?? null);
    expect(surface.sent.filter((request) => request.method === "DELETE")).toHaveLength(0);

    const dialog = surface.win.document.querySelector('[data-slot="dialog-content"], [role="alertdialog"]');
    expect(dialog).not.toBeNull();
    const confirm = [...(dialog?.querySelectorAll("button") ?? [])].at(-1) ?? null;
    await surface.click(confirm);
    expect(surface.sent.filter((request) => request.method === "DELETE")).toEqual([
      {
        url: "/_internal_admin/api/users/target-user",
        method: "DELETE",
        body: undefined,
      },
    ]);
    await surface.close();
  });

  test.each([
    { code: "self_removal_forbidden", status: 400 },
    { code: "user_removal_refused", status: 409 },
  ])("UsersPage surfaces $code truthfully on a refused delete", async ({ code, status }) => {
    const surface = await usersScreen((request) =>
      request.method === "DELETE" ? json({ error: code }, status) : json({ users: USERS }),
    );
    const row = rowContaining(surface, "target-user");
    const button = [...(row?.querySelectorAll("button") ?? [])][0] ?? null;
    expect(button).not.toBeNull();
    await surface.click(button);
    const dialog = surface.win.document.querySelector('[data-slot="dialog-content"], [role="alertdialog"]');
    const confirm = [...(dialog?.querySelectorAll("button") ?? [])].at(-1) ?? null;
    await surface.click(confirm);
    expect(surface.text()).toContain(code);
    await surface.close();
  });

  test("bot multipliers from GET /runtime/bot-multipliers render on RuntimePage or BotsPage", async () => {
    const report = {
      groups: [
        { multiplier: 1.5, count: 2, bots: [{ botId: "bot-mult", name: "Alpha Multiplier Bot", workspaceId: "ws" }] },
      ],
    };
    const respond: Respond = (request) => {
      if (request.url.includes("/runtime/bot-multipliers")) return json(report);
      if (request.url.includes("/api/runtime")) return json(RUNTIME);
      if (request.url.includes("/api/bots")) return json({ bots: [] });
      return json({});
    };
    const runtimeSurface = await runtimeScreen(respond);
    const runtimeLoaded = runtimeSurface.sent.some(
      (request) => request.method === "GET" && request.url.includes("/runtime/bot-multipliers"),
    );
    if (runtimeLoaded) {
      expect(runtimeSurface.text()).toContain("1.5");
      expect(runtimeSurface.text()).toContain("Alpha Multiplier Bot");
      await runtimeSurface.close();
      return;
    }
    await runtimeSurface.close();

    const botsSurface = await botsScreen(respond);
    expect(
      botsSurface.sent.some(
        (request) => request.method === "GET" && request.url.includes("/runtime/bot-multipliers"),
      ),
    ).toBe(true);
    expect(botsSurface.text()).toContain("1.5");
    expect(botsSurface.text()).toContain("Alpha Multiplier Bot");
    await botsSurface.close();
  });

  test("RuntimePage replays a maintenance-deferred failure", async () => {
    const surface = await runtimeScreen((request) => {
      if (request.method === "POST") return json({ failureId: "fail-123", state: "queued" }, 202);
      return json({ ...RUNTIME, maintenance: { enabled: false, reason: null, since: null } });
    });
    const input = surface.container.querySelector("#maintenance-replay-failure-id");
    expect(input).not.toBeNull();
    await surface.type("#maintenance-replay-failure-id", "fail-123");
    const submit = input!.closest("form")?.querySelector('button[type="submit"]') ?? null;
    await surface.click(submit);
    expect(surface.sent.filter((request) => request.method === "POST")).toEqual([
      {
        url: "/_internal_admin/api/maintenance-deferred/fail-123/replay",
        method: "POST",
        body: undefined,
      },
    ]);
    await surface.close();
  });

  test("RuntimePage submits a lifecycle retry through POST /lifecycle/retry", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "POST" ? json({ retried: true }) : json(RUNTIME),
    );
    const lifeSelectors = [
      "#lifecycle-retry-app-id",
      "#lifecycle-retry-installation-id",
      "#lifecycle-retry-owner",
      "#lifecycle-retry-repo",
      "#lifecycle-retry-pr-number",
      "#lifecycle-retry-publication-id",
      "#lifecycle-retry-reason",
    ];
    for (const selector of lifeSelectors) {
      expect(surface.container.querySelector(selector), selector).not.toBeNull();
    }
    const appId = "11111111-2222-3333-4444-555555555555";
    await surface.type("#lifecycle-retry-app-id", appId);
    await surface.type("#lifecycle-retry-installation-id", "123");
    await surface.type("#lifecycle-retry-owner", "acme");
    await surface.type("#lifecycle-retry-repo", "widgets");
    await surface.type("#lifecycle-retry-pr-number", "42");
    await surface.type("#lifecycle-retry-publication-id", "pub-1");
    await surface.type("#lifecycle-retry-reason", "replay the parked publication");
    const submit =
      surface.container.querySelector("#lifecycle-retry-reason")?.closest("form")?.querySelector('button[type="submit"]') ??
      null;
    expect(submit).not.toBeNull();
    await surface.click(submit);
    expect(surface.sent.filter((request) => request.method === "POST")).toEqual([
      {
        url: "/_internal_admin/api/lifecycle/retry",
        method: "POST",
        body: {
          scope: { appId, installationId: 123, owner: "acme", repo: "widgets", prNumber: 42 },
          publicationId: "pub-1",
          reason: "replay the parked publication",
        },
      },
    ]);
    await surface.close();
  });
});

describe("M4 — SPA runtime settings", () => {
  test("readRuntime parses the two new sweep fields and ciStatusTimeout", async () => {
    globalThis.fetch = (async () =>
      json({
        ...RUNTIME,
        sweep: { values: SWEEP_VALUES, limits: SWEEP_LIMITS, degraded: false, invalid: [] },
        ciStatusTimeout: { value: 3100, min: 500, max: 15000, degraded: false },
      })) as unknown as typeof fetch;
    const parsed = (await adminApi.readRuntime()) as unknown as Record<string, unknown>;
    const sweep = parsed.sweep as { values: Record<string, unknown>; limits: Record<string, unknown> };
    expect(sweep.values.attemptLogRetentionDays).toBe(30);
    expect(sweep.values.gateSecretsRetentionCap).toBe(500);
    expect(sweep.limits.attemptLogRetentionDays).toEqual({ min: 1, max: 365 });
    expect(sweep.limits.gateSecretsRetentionCap).toEqual({ min: 1, max: 500 });
    expect(parsed.ciStatusTimeout).toEqual({ value: 3100, min: 500, max: 15000, degraded: false });
  });

  test("RuntimePage renders and saves attemptLogRetentionDays and gateSecretsRetentionCap in the sweep group", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ sweep: (request.body as { sweep: unknown }).sweep })
        : json({
            ...RUNTIME,
            sweep: { values: SWEEP_VALUES, limits: SWEEP_LIMITS, degraded: false, invalid: [] },
          }),
    );
    const attemptInput = surface.container.querySelector("#sweep-attemptLogRetentionDays") as unknown as HTMLInputElement | null;
    const capInput = surface.container.querySelector("#sweep-gateSecretsRetentionCap") as unknown as HTMLInputElement | null;
    expect(attemptInput).not.toBeNull();
    expect(capInput).not.toBeNull();
    expect(attemptInput?.value).toBe("30");
    expect(capInput?.value).toBe("500");

    await surface.type("#sweep-attemptLogRetentionDays", "14");
    await surface.type("#sweep-gateSecretsRetentionCap", "200");
    const submit = surface.container.querySelector("#sweep-attemptLogRetentionDays")!.closest("form")!.querySelector('button[type="submit"]');
    await surface.click(submit);
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { sweep: { ...SWEEP_VALUES, attemptLogRetentionDays: 14, gateSecretsRetentionCap: 200 } },
      },
    ]);
    await surface.close();
  });

  test("RuntimePage renders and saves ciStatusTimeout as { ciStatusTimeout: { value } }", async () => {
    const surface = await runtimeScreen((request) =>
      request.method === "PATCH"
        ? json({ ciStatusTimeout: { value: 3500, min: 500, max: 15000, degraded: false } })
        : json({ ...RUNTIME, ciStatusTimeout: { value: 4321, min: 500, max: 15000, degraded: false } }),
    );
    const input = surface.container.querySelector("#ci-status-timeout-ms");
    expect(input).not.toBeNull();
    const inputValue = (input as unknown as { value: string }).value;
    expect(inputValue).toBe("4321");
    await surface.type("#ci-status-timeout-ms", "3500");
    const submit = input!.closest("form")?.querySelector('button[type="submit"]') ?? null;
    await surface.click(submit);
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { ciStatusTimeout: { value: 3500 } },
      },
    ]);
    await surface.close();
  });
});
