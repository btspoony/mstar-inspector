import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { WorkspaceRerunBadgeRow } from "../../src/spa/pages/WorkspaceRerunBadgeRow";
import { installDom } from "./dom";

const PATH = "/dashboard/ws_acme/settings?tab=review-policy";

const baseBoot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "self-hosted",
  memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

type Call = {
  url: string;
  method: string;
  body: string;
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(handler?: (call: Call) => Response | Promise<Response | undefined> | undefined): {
  calls: Call[];
  restore: () => void;
} {
  const calls: Call[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
    };
    calls.push(call);
    const handled = await handler?.(call);
    if (handled !== undefined) return handled;
    if (call.url.endsWith("/api/settings/bot-pr-policy") && call.method === "GET") {
      return json({ mode: "ignore", allowlist: [] });
    }
    if (call.url.endsWith("/api/targets/all") && call.method === "GET") {
      return json({
        defaults: {
          trigger_mode: "open",
          review_level: "default",
          check_min_score: 80,
          check_pass_verdicts: ["approve"],
          check_pass_verdicts_readable: true,
          review_drafts: false,
          review_enabled: true,
        },
        target_count: 1,
      });
    }
    if (call.url.endsWith("/api/settings/review-rules") && call.method === "GET") {
      return json({ customRules: "", pathIgnoreGlobs: [], targetBranches: [], outputLanguage: "auto" });
    }
    if (call.url.endsWith("/api/settings/rerun-badge") && call.method === "GET") {
      return json({ suppressPublicRepoBadge: false });
    }
    return json({ grants: [] });
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await act(async () => {});
}

const MODE_LABELS = {
  ignore: () => t("en", "workspace.botPrPolicyModeIgnore"),
  allow_list: () => t("en", "workspace.botPrPolicyModeAllowList"),
  all: () => t("en", "workspace.botPrPolicyModeAll"),
};

async function chooseMode(
  win: Window,
  combobox: HTMLInputElement | null,
  label: string,
): Promise<void> {
  if (combobox === null) throw new Error("mode combobox missing");
  await click(win, combobox);
  const option = [...win.document.querySelectorAll('[role="option"]')].find(
    (node) => node.textContent === label,
  );
  if (option === undefined) throw new Error(`mode option missing: ${label}`);
  await click(win, option as unknown as Element);
}

async function typeTextarea(
  win: Window,
  textarea: HTMLTextAreaElement | null,
  value: string,
): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(textarea, value);
    textarea?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  await flush();
}

async function submit(win: Window, form: Element | null): Promise<void> {
  await act(async () => {
    form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
  await flush();
}

async function click(win: Window, node: Element | null | undefined): Promise<void> {
  await act(async () => {
    node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as never);
  });
  await flush();
}

async function openPolicyEditor(win: Window, row: Element | null | undefined): Promise<void> {
  const edit = row?.querySelector('[data-slot="settings-row-edit"]');
  await click(win, edit);
}

async function mountConfig(options: {
  locale?: SpaBoot["locale"];
  memberships?: NonNullable<SpaBoot["memberships"]>;
} = {}) {
  const { locale = "en", memberships = baseBoot.memberships } = options;
  const activeBoot: SpaBoot = { ...baseBoot, locale, memberships };
  const { win, cleanup } = installDom(`http://localhost${PATH}`);
  const raw = win.document.createElement("div");
  win.document.body.appendChild(raw);
  const root = createRoot(raw as unknown as Element);
  await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot: activeBoot })));
  await flush();
  return {
    win,
    container: raw as unknown as Element,
    rerender: async (nextLocale: SpaBoot["locale"]) => {
      await act(async () =>
        root.render(createElement(WorkspaceSettingsPage, { boot: { ...activeBoot, locale: nextLocale } })),
      );
      await flush();
    },
    row: () => (raw as unknown as Element).querySelector('[data-setting="workspace-bot-pr-policy"]'),
    modeSelect: () =>
      (raw as unknown as Element).querySelector("#workspace-bot-pr-policy-mode") as HTMLInputElement | null,
    allowlist: () =>
      (raw as unknown as Element).querySelector(
        "#workspace-bot-pr-policy-allowlist",
      ) as HTMLTextAreaElement | null,
    saveButton: (loc: SpaBoot["locale"] = locale) =>
      [...((raw as unknown as Element).querySelector('[data-setting="workspace-bot-pr-policy"]')?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent?.trim() === t(loc, "common.save"),
      ) as HTMLButtonElement | undefined,
    async close() {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

describe("workspace bot-PR policy row", () => {
  test("owner and admin see a summary row with edit affordance; member does not see or fetch it", async () => {
    for (const role of ["owner", "admin"] as const) {
      const fetchStub = stubFetch();
      const page = await mountConfig({
        memberships: [{ ...baseBoot.memberships![0]!, role }],
      });
      try {
        const row = page.row();
        expect(row, role).not.toBeNull();
        expect(row?.getAttribute("data-slot")).toBe("settings-row");
        expect(row?.textContent).toContain(t("en", "workspace.botPrPolicyHeading"));
        const editButtons = [...(row?.querySelectorAll("button") ?? [])].filter(
          (node) => node.textContent?.trim() === t("en", "settingsRow.edit"),
        );
        expect(editButtons).toHaveLength(1);
        expect(row?.querySelector("form")).toBeNull();
        expect(
          fetchStub.calls.filter((call) => call.url === "/dashboard/ws_acme/api/settings/bot-pr-policy"),
        ).toHaveLength(1);
      } finally {
        await page.close();
        fetchStub.restore();
      }
    }

    const memberFetch = stubFetch();
    const member = await mountConfig({
      memberships: [{ ...baseBoot.memberships![0]!, role: "member" }],
    });
    try {
      expect(member.row()).toBeNull();
      expect(memberFetch.calls.some((call) => call.url.includes("bot-pr-policy"))).toBe(false);
    } finally {
      await member.close();
      memberFetch.restore();
    }
  });

  test("loads stored policy as a summary and shows allowlist only when mode is allow_list", async () => {
    const fetchStub = stubFetch((call) =>
      call.url.endsWith("/api/settings/bot-pr-policy")
        ? json({ mode: "allow_list", allowlist: ["dependabot", "renovate"] })
        : undefined,
    );
    const page = await mountConfig();
    try {
      expect(page.modeSelect()).toBeNull();
      expect(page.allowlist()).toBeNull();
      expect(page.row()?.querySelector('[data-slot="settings-row-value"]')?.textContent).toContain("dependabot");
      await openPolicyEditor(page.win, page.row());
      expect(page.row()?.querySelector("select")).toBeNull();
      expect(page.modeSelect()?.getAttribute("role")).toBe("combobox");
      expect(page.modeSelect()?.value).toBe(MODE_LABELS.allow_list());
      expect(page.allowlist()?.value).toBe("dependabot\nrenovate");
      expect(page.row()?.textContent).toContain(
        t("en", "workspace.botPrPolicyAllowlistHint", { max: 50 }),
      );
      expect(page.saveButton()?.disabled).toBe(true);

      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.ignore());
      expect(page.allowlist()).toBeNull();
      expect(page.saveButton()?.disabled).toBe(false);

      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.all());
      expect(page.allowlist()).toBeNull();
      expect(page.saveButton()?.disabled).toBe(false);

      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.allow_list());
      expect(page.allowlist()?.value).toBe("dependabot\nrenovate");
      expect(page.saveButton()?.disabled).toBe(true);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("validates invalid entries, length bounds, and max entry count client-side", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig();
    try {
      await openPolicyEditor(page.win, page.row());
      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.allow_list());

      await typeTextarea(page.win, page.allowlist(), "bad_bot!");
      expect(page.saveButton()?.disabled).toBe(true);
      expect(page.row()?.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "workspace.botPrPolicyAllowlistInvalid", { maxLen: 100 }),
      );

      await typeTextarea(page.win, page.allowlist(), "a".repeat(101));
      expect(page.saveButton()?.disabled).toBe(true);
      expect(page.row()?.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "workspace.botPrPolicyAllowlistInvalid", { maxLen: 100 }),
      );

      const tooMany = Array.from({ length: 51 }, (_, i) => `bot-${i}`).join(", ");
      await typeTextarea(page.win, page.allowlist(), tooMany);
      expect(page.saveButton()?.disabled).toBe(true);
      expect(page.row()?.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "workspace.botPrPolicyAllowlistTooMany", { max: 50 }),
      );

      // Switching away from allow_list lets the user save ignore/all without being blocked by hidden draft.
      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.all());
      expect(page.row()?.querySelector('[role="alert"]')).toBeNull();
      expect(page.saveButton()?.disabled).toBe(false);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("valid PUT normalizes, dedupes, updates baseline, and renders role=status confirmation", async () => {
    const fetchStub = stubFetch((call) => {
      if (call.url.endsWith("/api/settings/bot-pr-policy") && call.method === "PUT") {
        return json({ mode: "allow_list", allowlist: ["dependabot", "renovate"] });
      }
      return undefined;
    });
    const page = await mountConfig();
    try {
      await openPolicyEditor(page.win, page.row());
      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.allow_list());
      await typeTextarea(
        page.win,
        page.allowlist(),
        "  Dependabot[BOT], renovate\nDEPENDABOT[bot]  ",
      );
      expect(page.saveButton()?.disabled).toBe(false);

      await submit(page.win, page.row()?.querySelector('[data-slot="settings-row-editor"]') ?? null);

      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([
        {
          url: "/dashboard/ws_acme/api/settings/bot-pr-policy",
          method: "PUT",
          body: JSON.stringify({ mode: "allow_list", allowlist: ["dependabot", "renovate"] }),
        },
      ]);
      expect(page.allowlist()).toBeNull();
      expect(page.row()?.querySelector('[data-slot="settings-row-value"]')?.textContent).toContain("dependabot");
      expect(page.row()?.querySelector('[role="status"]')?.textContent).toBe(
        t("en", "workspace.botPrPolicySaved"),
      );
      expect(page.row()?.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("server 400 and 500 errors render role=alert without losing the draft", async () => {
    let reply = () => json({ error: "allowlist contains an invalid bot login" }, 400);
    const fetchStub = stubFetch((call) => {
      if (call.url.endsWith("/api/settings/bot-pr-policy") && call.method === "PUT") {
        return reply();
      }
      return undefined;
    });
    const page = await mountConfig();
    try {
      await openPolicyEditor(page.win, page.row());
      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.allow_list());
      await typeTextarea(page.win, page.allowlist(), "dependabot[bot]");
      await submit(page.win, page.row()?.querySelector("form") ?? null);

      expect(page.row()?.querySelector('[role="alert"]')?.textContent).toBe(
        "allowlist contains an invalid bot login",
      );
      expect(page.allowlist()?.value).toBe("dependabot[bot]");
      expect(page.row()?.querySelector('[role="status"]')).toBeNull();

      reply = () => json({}, 500);
      await submit(page.win, page.row()?.querySelector("form") ?? null);

      expect(page.row()?.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "workspace.botPrPolicySaveFailed"),
      );
      expect(page.allowlist()?.value).toBe("dependabot[bot]");
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("load failure surfaces retryable alert and recovers cleanly", async () => {
    let mode: "malformed" | "ok" = "malformed";
    const fetchStub = stubFetch((call) => {
      if (call.url.endsWith("/api/settings/bot-pr-policy") && call.method === "GET") {
        return mode === "malformed"
          ? json({ grants: [] })
          : json({ mode: "all", allowlist: [] });
      }
      return undefined;
    });
    const page = await mountConfig();
    try {
      expect(page.row()?.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "workspace.botPrPolicyLoadFailed"),
      );
      const retry = [...(page.row()?.querySelectorAll("button") ?? [])].find(
        (node) => node.textContent?.trim() === t("en", "workspace.botPrPolicyRetry"),
      );
      expect(retry).toBeDefined();

      mode = "ok";
      await click(page.win, retry);
      expect(page.row()?.querySelector('[role="alert"]')).toBeNull();
      await openPolicyEditor(page.win, page.row());
      expect(page.modeSelect()?.value).toBe(MODE_LABELS.all());
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("switching workspace reloads policy for the new workspace ref and renders zh-CN copy", async () => {
    const fetchStub = stubFetch((call) => {
      if (call.url === "/dashboard/ws_acme/api/settings/bot-pr-policy") {
        return json({ mode: "ignore", allowlist: [] });
      }
      if (call.url === "/dashboard/ws_beta/api/settings/bot-pr-policy") {
        return json({ mode: "allow_list", allowlist: ["renovate"] });
      }
      return undefined;
    });
    const page = await mountConfig({
      locale: "zh_CN",
      memberships: [
        ...baseBoot.memberships!,
        { id: "ws_beta", slug: "beta", name: "Beta", role: "owner", plan: "Free", planId: "free" },
      ],
    });
    try {
      expect(page.row()?.textContent).toContain(t("zh_CN", "workspace.botPrPolicyHeading"));
      expect(page.modeSelect()).toBeNull();
      await openPolicyEditor(page.win, page.row());
      expect(page.modeSelect()?.value).toBe(t("zh_CN", "workspace.botPrPolicyModeIgnore"));
      expect(page.allowlist()).toBeNull();

      await act(async () => {
        page.win.history.pushState(null, "", "/dashboard/ws_beta/settings?tab=review-policy");
        page.win.dispatchEvent(new page.win.Event("popstate") as never);
      });
      await flush();

      await openPolicyEditor(page.win, page.row());
      expect(page.modeSelect()?.value).toBe(t("zh_CN", "workspace.botPrPolicyModeAllowList"));
      expect(page.allowlist()?.value).toBe("renovate");
      expect(
        fetchStub.calls.some((call) => call.url === "/dashboard/ws_beta/api/settings/bot-pr-policy"),
      ).toBe(true);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("a 302 redirect on GET redirects to login without rendering an inline alert", async () => {
    const replaced: string[] = [];
    const fetchStub = stubFetch((call) => {
      if (call.url.endsWith("/api/settings/bot-pr-policy") && call.method === "GET") {
        return new Response(null, {
          status: 302,
          headers: { Location: "/dashboard/login" },
        });
      }
      return undefined;
    });
    const { win, cleanup } = installDom(`http://localhost${PATH}`);
    const realReplace = win.location.replace.bind(win.location);
    win.location.replace = (url: string | URL) => {
      replaced.push(String(url));
    };
    const raw = win.document.createElement("div");
    win.document.body.appendChild(raw);
    const root = createRoot(raw as unknown as Element);
    try {
      await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot: baseBoot })));
      await flush();

      expect(replaced).toEqual(["/dashboard/login"]);
      const row = (raw as unknown as Element).querySelector('[data-setting="workspace-bot-pr-policy"]');
      expect(row?.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      win.location.replace = realReplace;
      cleanup();
      fetchStub.restore();
    }
  });

  test("switching locale while editing does not refetch or lose unsaved draft", async () => {
    const fetchStub = stubFetch((call) =>
      call.url.endsWith("/api/settings/bot-pr-policy") && call.method === "GET"
        ? json({ mode: "ignore", allowlist: [] })
        : undefined,
    );
    const page = await mountConfig({ locale: "en" });
    try {
      expect(
        fetchStub.calls.filter((call) => call.url.endsWith("/api/settings/bot-pr-policy")),
      ).toHaveLength(1);

      await openPolicyEditor(page.win, page.row());
      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.allow_list());
      await typeTextarea(page.win, page.allowlist(), "dependabot[bot]");

      await page.rerender("zh_CN");

      expect(
        fetchStub.calls.filter((call) => call.url.endsWith("/api/settings/bot-pr-policy")),
      ).toHaveLength(1);
      expect(page.row()?.textContent).toContain(t("zh_CN", "workspace.botPrPolicyHeading"));
      expect(page.modeSelect()?.value).toBe(t("zh_CN", "workspace.botPrPolicyModeAllowList"));
      expect(page.allowlist()?.value).toBe("dependabot[bot]");
      expect(page.saveButton("zh_CN")?.disabled).toBe(false);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("Escape cancels an open draft and reverts the editor to the baseline", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig();
    try {
      await openPolicyEditor(page.win, page.row());
      await chooseMode(page.win, page.modeSelect(), MODE_LABELS.allow_list());
      await typeTextarea(page.win, page.allowlist(), "dependabot[bot]");
      const editor = page.row()?.querySelector('[data-slot="settings-row-editor"]')!;
      await act(async () => {
        editor.querySelector("textarea")!.dispatchEvent(
          new page.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as never,
        );
      });
      await flush();
      expect(page.modeSelect()).toBeNull();
      expect(page.allowlist()).toBeNull();
      expect(fetchStub.calls.some((call) => call.method === "PUT")).toBe(false);

      await openPolicyEditor(page.win, page.row());
      expect(page.modeSelect()?.value).toBe(t("en", "workspace.botPrPolicyModeIgnore"));
      expect(page.allowlist()).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });
});

describe("workspace rerun badge SettingsRow", () => {
  test("shows enabled/disabled summary and saves or cancels the inline toggle", async () => {
    const puts: string[] = [];
    const fetchStub = stubFetch((call) => {
      if (call.url.endsWith("/api/settings/rerun-badge") && call.method === "PUT") {
        puts.push(call.body);
        return json({ suppressPublicRepoBadge: JSON.parse(call.body).suppressPublicRepoBadge });
      }
      if (call.url.endsWith("/api/settings/rerun-badge") && call.method === "GET") {
        return json({ suppressPublicRepoBadge: false });
      }
      return undefined;
    });
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings?tab=review-policy");
    const raw = win.document.createElement("div");
    win.document.body.appendChild(raw);
    const root = createRoot(raw as unknown as Element);
    await act(async () =>
      root.render(createElement(WorkspaceRerunBadgeRow, { locale: "en", workspaceRef: "ws_acme" })),
    );
    await flush();
    const row = () =>
      (raw as unknown as Element).querySelector('[data-setting="workspace-rerun-badge"]') as Element;
    const checkbox = () => row().querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    try {
      expect(row().getAttribute("data-slot")).toBe("settings-row");
      expect(row().querySelector('[data-slot="settings-row-value"]')?.textContent).toContain(
        t("en", "workspace.rerunBadgeStateEnabled"),
      );
      expect(checkbox()).toBeNull();

      await click(win, row().querySelector('[data-slot="settings-row-edit"]'));
      const editorBox = row().querySelector('[data-slot="settings-row-editor"]');
      expect(editorBox?.className).toContain("bg-(--surface-recessed)");
      expect(checkbox()?.checked).toBe(false);
      await click(win, checkbox());
      expect(checkbox()?.checked).toBe(true);
      await click(win, buttonIn(row(), t("en", "common.cancel")));
      expect(checkbox()).toBeNull();
      expect(puts).toEqual([]);

      await click(win, row().querySelector('[data-slot="settings-row-edit"]'));
      await click(win, checkbox());
      await click(win, buttonIn(row(), t("en", "common.save")));
      expect(puts).toEqual([JSON.stringify({ suppressPublicRepoBadge: true })]);
      expect(checkbox()).toBeNull();
      expect(row().querySelector('[data-slot="settings-row-value"]')?.textContent).toContain(
        t("en", "workspace.rerunBadgeStateDisabled"),
      );
      expect(row().querySelector('[role="status"]')?.textContent).toBe(t("en", "workspace.rerunBadgeSaved"));
    } finally {
      await act(async () => root.unmount());
      cleanup();
      fetchStub.restore();
    }
  });
});

function buttonIn(scope: Element, label: string): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
}
