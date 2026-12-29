/**
 * Task 9 — the /bots list (prototype screen 5): one table with two group bands
 * instead of a filter, the create action in the page header and only for a
 * manager, a dialog that POSTs the create route, the muted archived row with
 * its pill, and Credits at the payload's own rate.
 */
import { describe, expect, jest, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { BotsPage, BotsView, CreateBotDialog, type BotsReadState } from "../../src/spa/pages/BotsPage";
import { effectiveMultiplier } from "../../src/spa/pages/credits";
import { formatCreditMicros, type ReviewEstimates, type SharedBotEligibility, type UsableBotsPayload } from "../../src/spa/pages/data";
import { PREFETCH_INTENT_MS } from "../../src/spa/query-cache";
import { withLocation } from "./browser-stub";
import { installDom, withMarkup } from "./dom";

const OWNED = {
  id: "bot-owned",
  name: "Studio Reviewer",
  description: "Default code review bot",
  workspace_id: "acme",
  workspace_name: "Acme",
  owned: true,
  can_manage: true,
  scope: "owned" as const,
  multiplier: 1,
  month_used_rp: 1240,
  effective_ceiling: null,
  archived: false,
};

const OWNED_BOT = {
  id: "bot-other-owned",
  name: "Nightly Linter",
  description: "Runs once a day",
  workspace_id: "acme",
  workspace_name: "Acme",
  owned: true,
  can_manage: true,
  scope: "owned" as const,
  multiplier: 2,
  month_used_rp: 30,
  effective_ceiling: null,
  archived: false,
};

const SHARED = {
  id: "bot-shared",
  name: "Docs Scanner",
  description: null,
  workspace_id: "ws-platform",
  workspace_name: "Platform",
  owned: false,
  can_manage: false,
  scope: "shared" as const,
  multiplier: 4,
  month_used_rp: 90,
  effective_ceiling: 5000,
  archived: false,
};

const payload = (bots: UsableBotsPayload["bots"] = [OWNED, SHARED]): UsableBotsPayload => ({
  workspace_id: "acme",
  plan_monthly_rp: null,
  rp_per_credit: 1000,
  shared_bot_allowed: true,
  bots,
});

const render = (
  bots: UsableBotsPayload,
  canCreate = true,
  locale: "en" | "zh_CN" = "en",
  extra: { deploymentMode?: "self-hosted" | "saas"; planId?: string | null } = {},
): string =>
  withLocation("/dashboard/acme/bots", () =>
    renderToStaticMarkup(
      createElement(BotsView, {
        locale,
        base: "/dashboard/acme",
        state: { kind: "ok", payload: bots } as BotsReadState,
        canCreate,
        deploymentMode: extra.deploymentMode,
        planId: extra.planId,
        onCreated: () => {},
      }),
    ),
  );

describe("two sections, not a filter", () => {
  test("owned and shared rows land in their own sections", () => {
    const html = render(payload());
    const ownedAt = html.indexOf(t("en", "bots.list.ownedSection"));
    const sharedAt = html.indexOf(t("en", "bots.list.sharedSection"));
    expect(ownedAt).toBeGreaterThanOrEqual(0);
    expect(sharedAt).toBeGreaterThan(ownedAt);
    const ownedRow = html.indexOf(OWNED.name);
    const sharedRow = html.indexOf(SHARED.name);
    expect(ownedRow).toBeGreaterThan(ownedAt);
    expect(ownedRow).toBeLessThan(sharedAt);
    expect(sharedRow).toBeGreaterThan(sharedAt);
    // No filter control: the split IS the two sections.
    expect(html).not.toContain('data-slot="bots-filter"');
  });

  test("zh_CN keeps 自有机器人 and 共享机器人 band headers with rows in their own bands", async () => {
    const html = render(payload([OWNED, OWNED_BOT, SHARED]), true, "zh_CN");
    await withMarkup(html, (container) => {
      const groups = [...container.querySelectorAll('[data-slot="table-group-row"]')];
      expect(groups.map((row) => row.textContent)).toEqual([
        `${t("zh_CN", "bots.list.ownedSection")}2`,
        `${t("zh_CN", "bots.list.sharedSection")}1`,
      ]);
      const ownedText: string[] = [];
      for (let node = groups[0]!.nextElementSibling; node !== null && node !== groups[1]; node = node.nextElementSibling) {
        ownedText.push(node.textContent ?? "");
      }
      const sharedText: string[] = [];
      for (let node = groups[1]!.nextElementSibling; node !== null; node = node.nextElementSibling) {
        sharedText.push(node.textContent ?? "");
      }
      expect(ownedText.join(" ")).toContain(OWNED.name);
      expect(ownedText.join(" ")).toContain(OWNED_BOT.name);
      expect(ownedText.join(" ")).not.toContain(SHARED.name);
      expect(sharedText).toHaveLength(1);
      expect(sharedText[0]).toContain(SHARED.name);
    });
  });

  test("the description rides the row and the name links to the detail page", () => {
    const html = render(payload());
    expect(html).toContain(OWNED.description);
    expect(html).toContain('href="/dashboard/acme/bots/bot-owned"');
  });

  test("the create action is the page header's primary button, before the table", () => {
    const manager = render(payload(), true);
    const member = render(payload(), false);
    expect(manager).toContain(t("en", "bots.create.open"));
    expect(member).not.toContain(t("en", "bots.create.open"));
    // It lives in the header, above the one panel — not in a group band.
    const headerEnd = manager.indexOf("</header>");
    const createAt = manager.indexOf(t("en", "bots.create.open"));
    const ownedAt = manager.indexOf(t("en", "bots.list.ownedSection"));
    expect(headerEnd).toBeGreaterThan(0);
    expect(createAt).toBeGreaterThan(0);
    expect(createAt).toBeLessThan(headerEnd);
    expect(createAt).toBeLessThan(ownedAt);
  });

  test("one panel, no group card, and both groups are band rows in it", () => {
    const html = render(payload());
    expect(html).not.toContain('data-slot="group-card"');
    expect(html).not.toContain('data-slot="empty-state"');
    expect(html).toContain("bg-(--surface-card)");
    expect(html).toContain("border-(--border-subtle)");
    expect(html).toContain("h-(--control-h-sm)");
    expect(html).toContain("text-(length:--typo-label-11-size)");
    expect(html).not.toContain("text-xs font-medium");
    expect(html.split('data-slot="table"').length - 1).toBe(1);
    const ownedAt = html.indexOf(t("en", "bots.list.ownedSection"));
    const sharedAt = html.indexOf(t("en", "bots.list.sharedSection"));
    expect(html.indexOf(OWNED.name)).toBeGreaterThan(ownedAt);
    expect(html.indexOf(SHARED.name)).toBeGreaterThan(sharedAt);
  });

  test("shared_bot_allowed false keeps the shared header and one Free notice row with zero shared rows", async () => {
    const secondShared = { ...SHARED, id: "bot-shared-2", name: "Legacy Shared Scanner" };
    const free = { ...payload([OWNED, SHARED, secondShared]), shared_bot_allowed: false };

    const managerHtml = render(free, true);
    expect(managerHtml).toContain(OWNED.name);
    expect(managerHtml).toContain(OWNED.description);
    expect(managerHtml).not.toContain(SHARED.name);
    expect(managerHtml).not.toContain(SHARED.id);
    expect(managerHtml).not.toContain(secondShared.name);
    expect(managerHtml).not.toContain('data-slot="metric-band"');
    expect(managerHtml).toContain(t("en", "credits.usedThisMonthColumn"));
    await withMarkup(managerHtml, (container) => {
      const table = container.querySelector('[data-slot="table"]');
      expect(table).not.toBeNull();
      const groups = [...table!.querySelectorAll('[data-slot="table-group-row"]')];
      expect(groups.map((row) => row.textContent)).toEqual([
        `${t("en", "bots.list.ownedSection")}1`,
        `${t("en", "bots.list.sharedSection")}0`,
      ]);
      const sharedHeader = groups[1]!;
      const noticeRows = table!.querySelectorAll('[data-slot="shared-free-notice"]');
      expect(noticeRows).toHaveLength(1);
      const notice = noticeRows[0]!;
      expect(notice.querySelector("td")?.getAttribute("colspan")).toBe("4");
      expect(notice.textContent).toContain(t("en", "bots.sharedFree.upgradeBody"));
      expect(notice.textContent).toContain(t("en", "bots.sharedFree.upgradeAction"));
      expect(notice.textContent).not.toContain(t("en", "bots.sharedFree.memberHint"));
      const link = notice.querySelector("a");
      expect(link?.getAttribute("href")).toBe("/dashboard/acme/settings?tab=plan-usage");
      // The notice row sits inside the shared group, right after its band.
      expect(sharedHeader.nextElementSibling).toBe(notice);
      // Zero-leak: after the shared band the only row is the Free notice, and
      // no bot-detail link survives anywhere outside the owned group.
      const sharedSectionRows: Element[] = [];
      let cursor = sharedHeader.nextElementSibling;
      while (cursor !== null) {
        sharedSectionRows.push(cursor);
        cursor = cursor.nextElementSibling;
      }
      expect(sharedSectionRows).toHaveLength(1);
      expect(sharedSectionRows[0]).toBe(notice);
      expect(sharedSectionRows[0]!.querySelectorAll('a[href*="/bots/"]')).toHaveLength(0);
      expect(table!.querySelectorAll('a[href="/dashboard/acme/bots/bot-shared"]')).toHaveLength(0);
      expect(table!.querySelectorAll('a[href="/dashboard/acme/bots/bot-owned"]')).toHaveLength(1);
      expect(notice.textContent).not.toContain(t("en", "apps.bots.emptySharedTitle"));
    });

    const memberHtml = render(free, false);
    await withMarkup(memberHtml, (container) => {
      expect(container.querySelectorAll('[data-slot="table-group-row"]')).toHaveLength(2);
      expect(container.querySelectorAll('[data-slot="shared-free-notice"]')).toHaveLength(1);
      const notice = container.querySelector('[data-slot="shared-free-notice"]');
      expect(notice?.textContent).toContain(t("en", "bots.sharedFree.memberHint"));
      expect(notice?.querySelector("a")).toBeNull();
      expect(container.querySelector("tbody")?.textContent).not.toContain(SHARED.name);
      expect(memberHtml).not.toContain(SHARED.name);
    });
  });

  test("shared_bot_allowed false with no owned bots still renders the one Free notice row", async () => {
    const html = render({ ...payload([SHARED]), shared_bot_allowed: false });
    await withMarkup(html, (container) => {
      const ownedBand = container.querySelectorAll('[data-slot="table-group-row"]')[0]!;
      expect(ownedBand.textContent).toBe(`${t("en", "bots.list.ownedSection")}0`);
      expect(container.querySelectorAll('[data-slot="shared-free-notice"]')).toHaveLength(1);
      expect(container.textContent).not.toContain(SHARED.name);
    });
  });

  test("shared_bot_allowed false renders zh_CN shared header and notice copy", async () => {
    const html = render({ ...payload([OWNED, SHARED]), shared_bot_allowed: false }, false, "zh_CN");
    expect(html).toContain(t("zh_CN", "bots.list.sharedSection"));
    expect(html).toContain(t("zh_CN", "bots.sharedFree.upgradeBody"));
    expect(html).toContain(t("zh_CN", "bots.sharedFree.memberHint"));
    expect(html).not.toContain(SHARED.name);
  });
});

describe("inline group counts", () => {
  test("each group row puts its count beside the title, and no metric band renders", async () => {
    const html = render(payload([OWNED, OWNED_BOT, SHARED]));
    expect(html).not.toContain('data-slot="metric-band"');
    await withMarkup(html, (container) => {
      const groupRows = [...container.querySelectorAll('[data-slot="table-group-row"]')];
      expect(groupRows.map((row) => row.textContent)).toEqual([
        `${t("en", "bots.list.ownedSection")}2`,
        `${t("en", "bots.list.sharedSection")}1`,
      ]);
      for (const row of groupRows) {
        expect(row.innerHTML).not.toContain("justify-between");
      }
    });
    const loading = withLocation("/dashboard/acme/bots", () =>
      renderToStaticMarkup(
        createElement(BotsView, {
          locale: "en",
          base: "/dashboard/acme",
          state: { kind: "loading" } as BotsReadState,
          canCreate: true,
          onCreated: () => {},
        }),
      ),
    );
    expect(loading).not.toContain('data-slot="metric-band"');
  });
});

describe("row facts", () => {
  test("sharing state pill, multiplier and pure Credits values under the unit-headed column", () => {
    const html = render(payload());
    expect(html).toContain(t("en", "bots.stateShared"));
    expect(html).not.toContain(t("en", "bots.fieldSharing"));
    expect(html).toContain("×4");
    expect(html).toContain(t("en", "credits.usedThisMonthColumn"));
    // SHARED: 90 RP used against a 5,000 RP ceiling at 1,000 RP/Credit.
    expect(html).toContain("0.09 / 5.00");
    expect(html).not.toContain("0.09 / 5.00 Credits");
    // OWNED: 1,240 RP used, unlimited (own bot).
    expect(html).toContain("1.24 /");
    expect(html).toContain(t("en", "credits.unboundedOwn"));
    // The unit is Credits, never RP.
    expect(html).not.toMatch(/\bRP\b/);
  });

  test("an archived row stays listed, muted, with 已归档 — and still links", () => {
    const archived = { ...SHARED, id: "bot-archived", name: "Security Scanner", archived: true };
    const html = render(payload([OWNED, archived]));
    expect(html).toContain("Security Scanner");
    expect(html).toContain(t("en", "bots.list.archived"));
    expect(html).toContain('href="/dashboard/acme/bots/bot-archived"');
    // The archived state replaces the sharing pill on that row only.
    const archivedRow = html.split("<tr ").find((part) => part.includes("Security Scanner")) ?? "";
    expect(archivedRow).toContain(t("en", "bots.list.archived"));
    expect(archivedRow).toContain(t("en", "bots.stateShared"));
    const archivedFirstCell = archivedRow.match(/<td[^>]*>([\s\S]*?)<\/td>/)?.[1] ?? "";
    expect(archivedFirstCell).toContain(t("en", "bots.list.archived"));
  });

  test("owner-shared rows show stored 0.6 and 3 while unshared rows stay ×1", () => {
    const published06 = { ...OWNED, id: "bot-published-06", name: "Published 06", scope: "shared" as const, multiplier: 0.6 };
    const published3 = { ...OWNED, id: "bot-published-3", name: "Published 3", scope: "shared" as const, multiplier: 3 };
    const unshared3 = { ...OWNED, id: "bot-unshared-3", name: "Unshared 3", scope: "owned" as const, multiplier: 3 };
    const html = render(payload([unshared3, published06, published3, SHARED]));
    const rowFor = (name: string) => html.split("<tr ").find((part) => part.includes(name)) ?? "";
    expect(rowFor(published06.name)).toContain("×0.6");
    expect(rowFor(published3.name)).toContain("×3");
    expect(rowFor(unshared3.name)).toContain("×1");
    expect(rowFor(unshared3.name)).not.toContain("×3");
    // A consumer's shared row continues to show the stored multiplier.
    expect(rowFor(SHARED.name)).toContain("×4");
  });

  test("an owned bot published as shared reads 共享, not 未共享", () => {
    const published = { ...OWNED, scope: "shared" as const };
    const html = render(payload([published, SHARED]));
    const row = html.split("<tr ").find((part) => part.includes(OWNED.name)) ?? "";
    expect(row).toContain(t("en", "bots.stateShared"));
    expect(row).not.toContain(t("en", "bots.stateOwn"));
    // Ownership still decides the section, not the pill.
    const ownedAt = html.indexOf(t("en", "bots.list.ownedSection"));
    const sharedAt = html.indexOf(t("en", "bots.list.sharedSection"));
    expect(html.indexOf(OWNED.name)).toBeGreaterThan(ownedAt);
    expect(html.indexOf(OWNED.name)).toBeLessThan(sharedAt);
  });

  test("an empty read offers each section its own empty face", () => {
    const html = render(payload([]));
    expect(html).toContain(t("en", "apps.bots.emptyMineTitle"));
    expect(html).toContain(t("en", "apps.bots.emptySharedTitle"));
  });

  test("an empty group is one full-width row inside the one table, not a card", async () => {
    // Only an owned bot: the shared group has to render its own empty face.
    const html = render(payload([OWNED]));
    expect(html.split('data-slot="table"').length - 1).toBe(1);
    await withMarkup(html, (container) => {
      const table = container.querySelector('[data-slot="table"]');
      const emptyCell = [...(table?.querySelectorAll("td[colspan='4']") ?? [])].find(
        (cell) => cell.textContent?.includes(t("en", "apps.bots.emptySharedTitle")),
      );
      expect(emptyCell).toBeTruthy();
      // One row only: the spanning cell carries the title alone.
      expect(emptyCell?.textContent).toBe(t("en", "apps.bots.emptySharedTitle"));
      expect(emptyCell?.querySelectorAll("p")).toHaveLength(1);
      expect(container.querySelectorAll('[data-slot="empty-state"]').length).toBe(0);
    });
  });
});

describe("the create dialog posts the create route", () => {
  test("a named bot POSTs to /api/review-bots and reloads", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const sent: Array<{ path: string; body: unknown }> = [];
    const originalFetch = globalThis.fetch;
    let reloads = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({
        path: new URL(String(input), "http://localhost").pathname,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return Response.json({ id: "bot-new" }, { status: 201 });
    }) as unknown as typeof fetch;
    try {
      await act(async () => {
        root.render(
          createElement(CreateBotDialog, {
            locale: "en",
            base: "/dashboard/acme",
            onCreated: () => {
              reloads += 1;
            },
          }),
        );
      });
      const trigger = [...win.document.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "bots.create.open"),
      );
      await act(async () => {
        trigger?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      const name = win.document.querySelector("#create-bot-name") as HTMLInputElement | null;
      const description = win.document.querySelector("#create-bot-description") as HTMLInputElement | null;
      expect(name).not.toBeNull();
      expect(description).not.toBeNull();
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(name, "  Nightly Bot  ");
        name!.dispatchEvent(
          new win.Event("input", { bubbles: true }) as unknown as Parameters<HTMLInputElement["dispatchEvent"]>[0],
        );
        setValue?.call(description, "Runs at night");
        description!.dispatchEvent(
          new win.Event("input", { bubbles: true }) as unknown as Parameters<HTMLInputElement["dispatchEvent"]>[0],
        );
      });
      await act(async () => {
        win.document
          .querySelector('[role="dialog"] form')
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.path).toBe("/dashboard/acme/api/review-bots");
      expect(sent[0]!.body).toEqual({ name: "Nightly Bot", description: "Runs at night" });
      expect(reloads).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });

  test("an empty name is refused in place, with no request", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return Response.json({ id: "never" }, { status: 201 });
    }) as unknown as typeof fetch;
    try {
      await act(async () => {
        root.render(createElement(CreateBotDialog, { locale: "en", base: "/dashboard/acme", onCreated: () => {} }));
      });
      await act(async () => {
        [...win.document.querySelectorAll("button")]
          .find((node) => node.textContent === t("en", "bots.create.open"))
          ?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {
        win.document
          .querySelector('[role="dialog"] form')
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(calls).toBe(0);
      expect(win.document.querySelector('[role="dialog"]')?.textContent).toContain(
        t("en", "bots.create.nameRequired"),
      );
    } finally {
      globalThis.fetch = originalFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("the created-bot reload", () => {
  test("a creation re-read keeps the table mounted instead of flashing a skeleton", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots");
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    const realFetch = globalThis.fetch;
    let reads = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/review-bots") && (init?.method ?? "GET") === "POST") {
        return Response.json({ id: "bot-new" }, { status: 201 });
      }
      if (url.endsWith("/api/review-bots")) {
        reads += 1;
        if (reads > 1) await held;
        return Response.json(payload());
      }
      return Response.json({}, { status: 200 });
    }) as unknown as typeof fetch;
    const boot = {
      locale: "en" as const,
      login: "mallory",
      name: null,
      workspaceRef: "acme",
      memberships: [
        { id: "acme", slug: "acme", name: "Acme", role: "owner" as const, plan: "Pro", planId: "pro" },
      ],
    };
    try {
      await act(async () => root.render(createElement(BotsPage, { boot })));
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(container.textContent).toContain("Studio Reviewer");

      const trigger = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "bots.create.open"),
      );
      await act(async () => {
        trigger?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      const name = win.document.querySelector("#create-bot-name") as HTMLInputElement | null;
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(name, "Nightly Bot");
        name?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {
        win.document
          .querySelector('[role="dialog"] form')
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
      });
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});

      // The reload is still in flight: the table is the frame, not a skeleton.
      expect(reads).toBe(2);
      expect(container.querySelector('[data-slot="page-skeleton"]')).toBeNull();
      expect(container.textContent).toContain("Studio Reviewer");

      release();
      for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      expect(container.textContent).toContain("Studio Reviewer");
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

/**
 * The bot detail page reads cold, so a row hover has no cache consumer; it must
 * not spend a detail request the destination never reuses.
 */
describe("bot rows issue no speculative detail read", () => {
  test("hovering a bot name issues no detail request", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/acme/bots");
    const realFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    try {
      await act(async () =>
        root.render(
          createElement(BotsView, {
            locale: "en",
            base: "/dashboard/acme",
            state: { kind: "ok", payload: payload() } as BotsReadState,
            canCreate: true,
            onCreated: () => {},
          }),
        ),
      );
      const link = [...win.document.querySelectorAll("a")].find(
        (anchor) => anchor.getAttribute("href") === "/dashboard/acme/bots/bot-owned",
      );
      expect(link).toBeDefined();
      jest.useFakeTimers();
      try {
        await act(async () => {
          link?.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
          link?.dispatchEvent(new win.FocusEvent("focus", { bubbles: true }));
        });
        jest.advanceTimersByTime(PREFETCH_INTENT_MS + 1);
        for (let flush = 0; flush < 4; flush += 1) await act(async () => {});
      } finally {
        jest.useRealTimers();
      }
      expect(requested.filter((url) => url.includes("/review-bots/"))).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
      await act(async () => root.unmount());
      cleanup();
    }
  });
});

describe("Bot Standard cost column and shared eligibility locks", () => {
  const ESTIMATES: ReviewEstimates = {
    byokRateBps: 10000,
    shared: {
      quick: { costMicros: 800_000, reviews: 45 },
      standard: { costMicros: 1_200_000, reviews: 30 },
      deep: { costMicros: 2_400_000, reviews: 15 },
    },
    byok: {
      quick: { costMicros: 1_600_000, reviews: 22 },
      standard: { costMicros: 2_500_000, reviews: 14 },
      deep: { costMicros: 5_000_000, reviews: 7 },
    },
  };

  const eligibleEligibility: SharedBotEligibility = {
    allowed: true,
    reason: "eligible",
    minGithubAgeDays: 30,
    currentAccountAgeDays: 90,
    remainingDays: 0,
  };

  const ownedPriced = { ...OWNED, standardCostMicros: 2_500_000, eligible: true };
  const sharedPriced = { ...SHARED, standardCostMicros: 1_200_000, eligible: true };

  test("renders Cost / rev (Standard) from standardCostMicros when review_estimates is non-null", async () => {
    const html = render({
      ...payload([ownedPriced, sharedPriced]),
      review_estimates: ESTIMATES,
      shared_bot_eligibility: eligibleEligibility,
    });
    expect(html).toContain(t("en", "bots.list.costStandardColumn"));
    await withMarkup(html, (container) => {
      const headers = [...container.querySelectorAll("thead th")].map((th) => th.textContent);
      expect(headers).toHaveLength(6);
      expect(headers[3]).toBe(t("en", "bots.list.costStandardColumn"));
      expect(headers[4]).toBe(t("en", "bots.list.estReviewsColumn"));
      const rows = [...container.querySelectorAll("tbody tr")].filter(
        (tr) => tr.querySelector('[data-slot="cell-primary"], a') && !tr.querySelector('[data-slot="table-group-row"]') && tr.querySelectorAll("td").length === 6,
      );
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain(formatCreditMicros(2_500_000));
      expect(rows[1]!.textContent).toContain(formatCreditMicros(1_200_000));
      expect(container.textContent).not.toMatch(/\bRP\b/);
    });
  });

  test("renders no cost column when review_estimates is null or absent, even if row cost exists", async () => {
    for (const extra of [{ review_estimates: null }, {}]) {
      const html = render({
        ...payload([ownedPriced, sharedPriced]),
        ...extra,
        shared_bot_eligibility: eligibleEligibility,
      });
      expect(html).not.toContain(t("en", "bots.list.costStandardColumn"));
      expect(html).not.toContain(t("en", "bots.list.estReviewsColumn"));
      expect(html).not.toContain(formatCreditMicros(2_500_000));
      await withMarkup(html, (container) => {
        expect(container.querySelectorAll("thead th")).toHaveLength(4);
        const sharedFreeNotice = container.querySelector('[data-slot="shared-free-notice"]');
        expect(sharedFreeNotice).toBeNull();
      });
    }
  });

  test("widens full-width band rows to 7 columns when the estimate columns are shown", async () => {
    const html = render({
      ...payload([ownedPriced]),
      review_estimates: ESTIMATES,
    });
    await withMarkup(html, (container) => {
      const emptyCell = [...container.querySelectorAll("td[colspan='6']")].find(
        (cell) => cell.textContent === t("en", "apps.bots.emptySharedTitle"),
      );
      expect(emptyCell).toBeTruthy();
    });
  });

  test("a null standardCostMicros row shows a placeholder instead of a number", async () => {
    const html = render({
      ...payload([{ ...OWNED, standardCostMicros: null }]),
      review_estimates: ESTIMATES,
    });
    await withMarkup(html, (container) => {
      const cell = container.querySelector('[data-slot="bot-cost-standard"]');
      expect(cell?.textContent).toBe("—");
    });
  });

  test("preserves a three-decimal standard cost per review", async () => {
    const html = render({
      ...payload([{ ...OWNED, standardCostMicros: 25_000 }]),
      review_estimates: ESTIMATES,
    });
    await withMarkup(html, (container) => {
      const cell = container.querySelector('[data-slot="bot-cost-standard"]');
      expect(cell?.textContent).toBe("0.025 Credits");
    });
  });

  test.each([
    ["account_too_new", "Locked · 5d left"],
    ["account_age_unverified", "Re-verify needed"],
    ["disabled_by_platform", "Paused"],
  ] as const)("keeps locked shared rows with the %s badge (shared_bot_allowed false)", async (reason, label) => {
    const shared = { ...SHARED, name: `Shared-${reason}`, eligible: false };
    const eligibility: SharedBotEligibility = {
      allowed: false,
      reason,
      minGithubAgeDays: 30,
      currentAccountAgeDays: 25,
      remainingDays: 5,
    };
    // B1 serves shared_bot_allowed = eligibility.allowed alongside the locked rows.
    const html = render({
      ...payload([OWNED, shared]),
      shared_bot_allowed: false,
      shared_bot_eligibility: eligibility,
      review_estimates: ESTIMATES,
    });
    expect(html).toContain(shared.name);
    await withMarkup(html, (container) => {
      const badges = [...container.querySelectorAll('[data-locked="true"]')];
      expect(badges).toHaveLength(1);
      expect(badges[0]!.textContent).toBe(label);
      const expectedTone =
        reason === "account_too_new" ? "danger" : reason === "account_age_unverified" ? "warn" : "neutral";
      expect(badges[0]!.getAttribute("data-tone")).toBe(expectedTone);
      if (reason === "disabled_by_platform") {
        expect(badges[0]!.getAttribute("data-reason")).toBe("disabled_by_platform");
      }
      const row = badges[0]!.closest("tr");
      expect(row?.textContent).toContain(shared.name);
      expect(row?.textContent).not.toContain(OWNED.name);
      // Locked shared rows are plain text (their detail route would 404).
      expect(row?.querySelector("a")).toBeNull();
      // Shared rows were not collapsed into the old Free upgrade notice row.
      expect(container.querySelector('[data-slot="shared-free-notice"]')).toBeNull();
    });
  });

  test("generic locked reason renders a neutral tone", async () => {
    const shared = { ...SHARED, name: "Shared-generic-lock", eligible: false };
    const html = render({
      ...payload([OWNED, shared]),
      shared_bot_allowed: false,
      shared_bot_eligibility: {
        allowed: false,
        reason: "not_in_plan",
        minGithubAgeDays: 30,
        currentAccountAgeDays: null,
        remainingDays: null,
      },
    });
    await withMarkup(html, (container) => {
      const badge = container.querySelector('[data-locked="true"]') as HTMLElement;
      expect(badge).not.toBeNull();
      expect(badge.getAttribute("data-reason")).toBe("not_in_plan");
      expect(badge.getAttribute("data-tone")).toBe("neutral");
      expect(badge.textContent).toBe(t("en", "bots.list.lockedGeneric"));
    });
  });

  test("reads account_too_new remainingDays from the server (— when absent) and localizes zh_CN", async () => {
    const shared = { ...SHARED, eligible: false };
    for (const locale of ["en", "zh_CN"] as const) {
      const withDays = render(
        {
          ...payload([shared]),
          shared_bot_allowed: false,
          shared_bot_eligibility: {
            allowed: false,
            reason: "account_too_new",
            minGithubAgeDays: 30,
            currentAccountAgeDays: 22,
            remainingDays: 8,
          } satisfies SharedBotEligibility,
        },
        false,
        locale,
      );
      expect(withDays).toContain(t(locale, "bots.list.lockedTooNew", { days: 8 }));

      const absentDays = render(
        {
          ...payload([shared]),
          shared_bot_allowed: false,
          shared_bot_eligibility: {
            allowed: false,
            reason: "account_too_new",
            minGithubAgeDays: 30,
            currentAccountAgeDays: 22,
            remainingDays: null,
          } satisfies SharedBotEligibility,
        },
        false,
        locale,
      );
      expect(absentDays).toContain(t(locale, "bots.list.lockedTooNew", { days: "—" }));
    }
  });

  test("marks a row with eligible === false as locked even without eligibility payload, and keeps HF-MULT", () => {
    const shared = { ...SHARED, eligible: false };
    const published06 = { ...OWNED, id: "bot-pub", name: "Pub 06", scope: "shared" as const, multiplier: 0.6 };
    const html = render({
      ...payload([shared, published06, OWNED]),
      shared_bot_eligibility: { ...eligibleEligibility },
      review_estimates: ESTIMATES,
    });
    const rowFor = (name: string) => html.split("<tr ").find((part) => part.includes(name)) ?? "";
    expect(rowFor(shared.name)).toContain('data-locked="true"');
    const lockedFirstCell =
      rowFor(shared.name).match(/<td[^>]*>([\s\S]*?)<\/td>/)?.[1] ?? "";
    expect(lockedFirstCell).toContain('data-locked="true"');
    expect(rowFor(published06.name)).not.toContain('data-locked="true"');
    expect(rowFor(OWNED.name)).not.toContain('data-locked="true"');
    // HF-MULT: owner and consumer both see stored 0.6 on a shared Bot, ×1 on unshared.
    expect(rowFor(published06.name)).toContain("×0.6");
    expect(rowFor(OWNED.name)).toContain("×1");
    expect(rowFor(shared.name)).toContain("×4");
    // usageCeilingDisplay survives next to the new cost column.
    expect(rowFor(shared.name)).toContain("0.09 / 5.00");
  });

  test("effectiveMultiplier returns stored factor for shared and 1 for owned", () => {
    expect(effectiveMultiplier("shared", 0.6)).toBe(0.6);
    expect(effectiveMultiplier("shared", 4)).toBe(4);
    expect(effectiveMultiplier("owned", 3)).toBe(1);
    expect(effectiveMultiplier("owned", 0.6)).toBe(1);
  });
});

describe("CP2 memo-002 Bots list parity", () => {
  const ESTIMATES: ReviewEstimates = {
    byokRateBps: 800,
    shared: {
      quick: { costMicros: 500_000, reviews: 20 },
      standard: { costMicros: 1_000_000, reviews: 10 },
      deep: { costMicros: 4_000_000, reviews: 2 },
    },
    byok: {
      quick: { costMicros: 40_000, reviews: 250 },
      standard: { costMicros: 80_000, reviews: 125 },
      deep: { costMicros: 320_000, reviews: 31 },
    },
  };

  test("Est. reviews renders per-row Standard count from review_estimates and hides for Unlimited/self-hosted", async () => {
    const ownedPriced = { ...OWNED, standardCostMicros: 80_000 };
    const sharedPriced = { ...SHARED, standardCostMicros: 1_000_000 };
    const base = {
      ...payload([ownedPriced, sharedPriced]),
      review_estimates: ESTIMATES,
    };
    await withMarkup(render(base), (container) => {
      const headers = [...container.querySelectorAll("thead th")].map((th) => th.textContent);
      expect(headers).toContain("Est. reviews");
      const rowFor = (name: string) =>
        [...container.querySelectorAll("tbody tr")].find((tr) => tr.textContent?.includes(name));
      expect(
        rowFor(OWNED.name)?.querySelector('[data-slot="bot-reviews-standard"]')?.textContent,
      ).toContain(String(ESTIMATES.byok.standard.reviews));
      expect(
        rowFor(SHARED.name)?.querySelector('[data-slot="bot-reviews-standard"]')?.textContent,
      ).toContain(String(ESTIMATES.shared.standard.reviews));
    });

    const zh = render(base, true, "zh_CN");
    expect(zh).toContain("当前余额可审");

    for (const extra of [{ review_estimates: null }, { review_estimates: undefined }]) {
      const html = render({ ...base, ...extra });
      expect(html).not.toContain("Est. reviews");
      expect(html).not.toContain(t("en", "bots.list.costStandardColumn"));
    }
  });

  test("self-hosted BotsSections renders owned group only — no shared group band or shared rows", () => {
    const p: UsableBotsPayload = {
      ...payload([OWNED, SHARED]),
      shared_bot_allowed: true,
      shared_bot_eligibility: {
        allowed: true,
        reason: "not_in_plan",
        minGithubAgeDays: 0,
        currentAccountAgeDays: null,
        remainingDays: null,
      },
    };
    const html = render(p, true, "en", { deploymentMode: "self-hosted", planId: null });
    expect(html).toContain(OWNED.name);
    expect(html).toContain(t("en", "bots.list.ownedSection"));
    expect(html).not.toContain(SHARED.name);
    expect(html).not.toContain(t("en", "bots.list.sharedSection"));
    expect(html).not.toContain('data-slot="shared-free-notice"');

    // Control: SaaS with the same payload keeps the shared band and row.
    const saas = render(p, true, "en", { deploymentMode: "saas", planId: "pro" });
    expect(saas).toContain(t("en", "bots.list.sharedSection"));
    expect(saas).toContain(SHARED.name);
  });

  test("self-hosted filters shared-scope rows even when owned; SaaS renders them", () => {
    const ownedShared = { ...OWNED_BOT, id: "bot-owned-shared", name: "Owned Shared Scanner", scope: "shared" as const };
    const p = payload([OWNED, ownedShared, SHARED]);
    const html = render(p, true, "en", { deploymentMode: "self-hosted", planId: null });
    expect(html).toContain(OWNED.name);
    expect(html).not.toContain(ownedShared.name);
    expect(html).not.toContain(SHARED.name);
    expect(html).not.toContain(t("en", "bots.list.sharedSection"));

    const saas = render(p, true, "en", { deploymentMode: "saas", planId: "pro" });
    expect(saas).toContain(OWNED.name);
    expect(saas).toContain(ownedShared.name);
    expect(saas).toContain(SHARED.name);
    expect(saas).toContain(t("en", "bots.list.sharedSection"));
  });

  test("self-hosted and Unlimited suppress the Free/Pro shared upgrade notice", async () => {
    const legacyLocked = { ...payload([OWNED]), shared_bot_allowed: false };
    for (const extra of [
      { deploymentMode: "self-hosted" as const, planId: null },
      { deploymentMode: "saas" as const, planId: "unlimited" },
      { deploymentMode: "saas" as const, planId: null, review_estimates: null },
    ]) {
      const withPayload =
        "review_estimates" in extra
          ? { ...legacyLocked, review_estimates: extra.review_estimates }
          : legacyLocked;
      const html = render(withPayload, true, "en", extra);
      expect(html).not.toContain('data-slot="shared-free-notice"');
      expect(html).not.toContain(t("en", "bots.sharedFree.upgradeBody"));
      expect(html).not.toContain(t("en", "bots.sharedFree.upgradeAction"));
      expect(html).not.toContain(t("en", "bots.sharedFree.title"));
    }

    // Control: a Free SaaS payload without estimates still shows the notice.
    expect(render(legacyLocked, true, "en", { deploymentMode: "saas", planId: "free" })).toContain(
      'data-slot="shared-free-notice"',
    );
  });

  test("CreateBotDialog disabled prop disables its trigger button", () => {
    const html = renderToStaticMarkup(
      createElement(CreateBotDialog, {
        locale: "en",
        base: "/dashboard/acme",
        disabled: true,
        onCreated: () => {},
      }),
    );
    return withMarkup(html, (container) => {
      const button = [...container.querySelectorAll("button")].find(
        (node) => node.textContent === t("en", "bots.create.open"),
      ) as HTMLButtonElement | undefined;
      expect(button?.disabled).toBe(true);
    });
  });
});
