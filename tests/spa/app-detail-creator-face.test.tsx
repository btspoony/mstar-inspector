import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import { APP_ROUTES } from "../../src/dashboard/index";
import {
  parseAppDetailSearch,
  type AppDetailTab,
  type SettingsManagePayload,
  type SettingsUntargetedPayload,
} from "../../src/spa/pages/data";
import { AppDetailView, AppShareSection } from "../../src/spa/pages/AppDetailPage";
import { installDom, withMarkup } from "./dom";

const managePayload: SettingsManagePayload = {
  can_manage: true,
  can_edit_chain: false,
  viewer_relation: "created",
  official_workspace: true,
  can_configure_bot: true,
  installation: null,
  blocked: false,
  blocked_reason: null,
  workspace_id: "ws_0123456789abcdefghijkl",
  target_id: "rt-1",
  app: {
    github_slug: "demo",
    id: "app-demo",
    github_app_id: 1,
    status: "active",
    review_enabled: true,
    created_by: "mallory",
    github_name: "Demo",
    github_description: null,
    github_html_url: "https://github.com/apps/demo",
    github_avatar_url: null,
    github_metadata_synced_at: null,
    last_webhook_at: null,
    scope: "owned",
    sandbox_image_id: "omp",
    review_trigger_mode: "every_push",
    review_level: null,
    default_review_level: "default",
    github_visibility: "unknown",
  },
  check_gate: { min_score: 80, pass_verdicts: ["ship it"] },
  keys: [],
  model_chain: null,
  model_roles: {},
  model_chains: [],
  custom_providers: [],
  configured_providers: [],
  provider_catalog_version: "fixture-catalog",
  provider_eligibility: {},
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }],
  installations: [],
};

const untargetedPayload: SettingsUntargetedPayload = {
  can_manage: true,
  can_edit_chain: false,
  viewer_relation: "created",
  official_workspace: true,
  can_configure_bot: true,
  installation: null,
  blocked: false,
  blocked_reason: null,
  workspace_id: managePayload.workspace_id,
  app: {
    github_app_id: managePayload.app.github_app_id,
    id: managePayload.app.id,
    status: managePayload.app.status,
    created_by: "mallory",
    last_webhook_at: null,
    sandbox_image_id: "omp",
    scope: "owned",
    github_name: managePayload.app.github_name,
    github_slug: managePayload.app.github_slug,
    github_description: managePayload.app.github_description,
    github_html_url: managePayload.app.github_html_url,
    github_avatar_url: managePayload.app.github_avatar_url,
    github_metadata_synced_at: managePayload.app.github_metadata_synced_at,
    github_visibility: "unknown",
  },
  keys: [],
  model_chain: null,
  model_roles: {},
  model_chains: [],
  custom_providers: [],
  configured_providers: [],
  provider_catalog_version: "fixture-catalog",
  provider_eligibility: {},
  model_role_ids: [],
  custom_provider_api_ids: [],
  sandbox_images: [{ id: "omp", enabled: true }],
  installations: [],
};

const search = { tab: "settings" as const, window: "30" as const, repo: "", pr: "" };

function renderFace(payload: SettingsManagePayload | SettingsUntargetedPayload, tab: AppDetailTab = "settings") {
  return renderToStaticMarkup(
    createElement(AppDetailView, {
      locale: "en",
      appId: "1",
      payload,
      notice: null,
      search: { ...search, tab },
      onReload: async () => true,
      onSearch: () => {},
    }),
  );
}

const tabLabels = (container: HTMLElement): string[] =>
  [...(container.querySelector('[role="tablist"]')?.querySelectorAll('[role="tab"]') ?? [])].map(
    (tab) => tab.textContent ?? "",
  );

describe("creator face — three tabs, no bots tab", () => {
  test("the tab bar is exactly 应用设置 / 投递状态 / 已安装", async () => {
    expect(await withMarkup(renderFace(managePayload), tabLabels)).toEqual([
      t("en", "appDetail.tabSettings"),
      t("en", "appDetail.tabDelivery"),
      t("en", "appDetail.tabInstallations"),
    ]);
  });

  test("?tab=bots no longer names an address on this page", () => {
    expect(parseAppDetailSearch("?tab=bots").tab).toBe("settings");
  });
});

describe("creator face — one merged GitHub App section", () => {
  test("the credential state is a sub-row of the App info section, not its own block", async () => {
    const markup = renderFace(managePayload);
    expect(markup).not.toContain('data-slot="app-credentials"');
    const found = await withMarkup(markup, (container) => {
      const section = [...container.querySelectorAll('[data-slot="flow-section"]')].find((node) =>
        (node.textContent ?? "").includes(t("en", "settings.appInfo")),
      );
      return section === undefined
        ? null
        : {
            privateKey: (section.textContent ?? "").includes(t("en", "appDetail.credentialsPrivateKey")),
            webhookSecret: (section.textContent ?? "").includes(t("en", "appDetail.credentialsWebhookSecret")),
          };
    });
    expect(found).toEqual({ privateKey: true, webhookSecret: true });
  });

  test("no repository notice renders, targeted or not", () => {
    for (const payload of [managePayload, untargetedPayload] as const) {
      const markup = renderFace(payload);
      expect(markup).not.toContain(t("en", "appDetail.noRepository"));
      expect(markup).not.toContain(t("en", "appDetail.targetsMany"));
    }
  });

  test("no 24h refusal figure rides this face", () => {
    const markup = renderFace({
      ...managePayload,
      delivery_summary: {
        latest: { event_name: "push", outcome: "ok", status_code: 200, created_at: "2026-01-01 00:00:00" },
        rejected24h: 7,
      },
    });
    expect(markup).not.toContain("24h");
  });
});

/**
 * The App share section's own mount, mirroring the bot share switch's harness:
 * one captured PATCH, one reload counter, and an optional gate so a test can
 * hold the write in flight.
 */
async function mountShare(
  scope: "owned" | "shared",
  status = 200,
  body = "{}",
  gate?: Promise<void>,
  /** What the page's reload does when the section asks for one. Defaults to the
   * successful landing: paint the post-write scope and answer true. */
  reload?: (next: "owned" | "shared") => Promise<boolean>,
) {
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/apps/1");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const sent: { path: string; method: string; body: unknown }[] = [];
  const reloads: number[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      path: new URL(String(input), "http://localhost").pathname,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if ((init?.method ?? "GET") === "PATCH") await gate;
    return new Response(body, { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  // Painting is exactly what the page's reload does: a fresh payload object (so
  // the section sees a new `app` identity, same scope included) reconciled in
  // place, which keeps the section's own state across the landing.
  async function paint(next: "owned" | "shared"): Promise<void> {
    await act(async () => {
      root.render(
        createElement(AppShareSection, {
          locale: "en" as const,
          appId: "1",
          app: { scope: next },
          onReload: () => {
            reloads.push(1);
            return reloadFn(next);
          },
        }),
      );
    });
  }
  // A default reload is resolved after `paint` exists: a parameter default
  // cannot reach a declaration in the function body.
  const reloadFn =
    reload ??
    (async (next: "owned" | "shared") => {
      await paint(next === "owned" ? "shared" : "owned");
      return true;
    });
  // A setup failure must leave nothing behind: the mounted root and the installed
  // window would both leak into the next test otherwise.
  try {
    await paint(scope);
    await act(async () => {});
  } catch (err) {
    globalThis.fetch = originalFetch;
    try {
      await act(async () => root.unmount());
    } finally {
      cleanup();
    }
    throw err;
  }
  const switchControl = () => container.querySelector('[role="switch"]') as unknown as HTMLButtonElement | null;
  const dialog = () => win.document.querySelector('[role="dialog"]') as unknown as HTMLElement | null;
  const buttonIn = (host: Element | null, label: string) =>
    ([...(host?.querySelectorAll("button") ?? [])] as HTMLButtonElement[]).find(
      (button) => button.textContent === label,
    ) ?? null;
  const click = async (target: Element | null) => {
    await act(async () => {
      target?.dispatchEvent(
        new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as unknown as Event,
      );
    });
  };
  return {
    container,
    sent,
    reloads,
    switchControl,
    dialog,
    buttonIn,
    click,
    /** Re-render with the server's truth, mimicking the page's next successful read. */
    land: (next: "owned" | "shared") => paint(next),
    scopeCalls: () => sent.filter((row) => row.path.endsWith("/scope")),
    cleanup: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = originalFetch;
      cleanup();
    },
  };
}

/** The route table is the address's authority — a rename fails here, not silently. */
function registeredAppScopePath(appId: string): string {
  const route = APP_ROUTES.find((row) => row.method === "patch" && row.path === "/api/apps/:appId/scope");
  if (route === undefined) throw new Error("no PATCH /api/apps/:appId/scope route is registered");
  return `/dashboard/acme${route.path.replace(":appId", appId)}`;
}

describe("creator face — the share block is one framed section", () => {
  test("the share block is a FlowSection and its control is a switch", async () => {
    const markup = renderToStaticMarkup(
      createElement(AppShareSection, {
        locale: "en" as const,
        appId: "1",
        app: { scope: "owned" },
        onReload: async () => true,
      }),
    );
    const found = await withMarkup(markup, (container) => {
      const section = [...container.querySelectorAll('[data-slot="flow-section"]')].find(
        (node) => node.querySelector('[data-slot="app-share"]') !== null,
      );
      const control = section?.querySelector('[role="switch"]') ?? null;
      return {
        framed: section !== undefined,
        checked: control?.getAttribute("aria-checked") ?? null,
        label: control?.textContent ?? null,
        // The section frame carries the header the neighbours have.
        header: section?.querySelector('[data-slot="flow-section-header"]')?.textContent ?? null,
      };
    });
    expect(found).toEqual({
      framed: true,
      checked: "false",
      label: t("en", "apps.shareAppSwitch"),
      header: t("en", "bots.fieldSharing"),
    });
  });

  test("the switch matches sharing state in label, variant and aria-checked", async () => {
    const read = async (scope: "owned" | "shared", locale: "en" | "zh_CN" = "en") =>
      withMarkup(
        renderToStaticMarkup(
          createElement(AppShareSection, {
            locale,
            appId: "1",
            app: { scope },
            onReload: async () => true,
          }),
        ),
        (container) => {
          const control = container.querySelector('[role="switch"]');
          const all = [...container.querySelectorAll("[class]")];
          return {
            name: control?.textContent ?? null,
            checked: control?.getAttribute("aria-checked") ?? null,
            // Solid destructive stays reserved for the confirmation dialog;
            // when shared, the toggle itself uses destructive-outline.
            solidDestructive: all.filter(
              (node) =>
                node.className.includes("bg-destructive") &&
                node.className.includes("text-destructive-foreground"),
            ).length,
            destructiveOutline:
              (control?.className.includes("border-destructive") ?? false) &&
              (control?.className.includes("text-destructive") ?? false),
            secondary: control?.className.includes("bg-secondary") ?? false,
          };
        },
      );
    expect(await read("owned")).toEqual({
      name: t("en", "apps.shareAppSwitch"),
      checked: "false",
      solidDestructive: 0,
      destructiveOutline: false,
      secondary: true,
    });
    expect(await read("shared")).toEqual({
      name: t("en", "apps.shareAppStop"),
      checked: "true",
      solidDestructive: 0,
      destructiveOutline: true,
      secondary: false,
    });
    expect(await read("shared", "zh_CN")).toMatchObject({
      name: t("zh_CN", "apps.shareAppStop"),
      checked: "true",
      destructiveOutline: true,
    });
  });

  test("turning sharing on writes at once — no dialog, no confirm flag", async () => {
    const view = await mountShare("owned");
    try {
      await view.click(view.switchControl());
      expect(view.dialog()).toBeNull();
      expect(view.scopeCalls()).toEqual([
        { path: registeredAppScopePath("1"), method: "PATCH", body: { scope: "shared" } },
      ]);
      expect(view.reloads).toHaveLength(1);
    } finally {
      await view.cleanup();
    }
  });

  test("turning sharing off asks first and writes only after confirming", async () => {
    const view = await mountShare("shared");
    try {
      expect(view.switchControl()?.getAttribute("aria-checked")).toBe("true");
      await view.click(view.switchControl());
      expect(view.scopeCalls()).toEqual([]);
      expect(view.dialog()?.textContent).toContain(t("en", "apps.shareAppConfirmOff"));

      const confirm = view.buttonIn(view.dialog(), t("en", "apps.shareAppStop"));
      // The one destructive-variant control in the section is this dialog action:
      // its variant paints both halves the shared base does not.
      expect(confirm?.className.includes("bg-destructive")).toBe(true);
      expect(confirm?.className.includes("text-destructive-foreground")).toBe(true);
      await view.click(confirm);

      expect(view.scopeCalls()).toEqual([
        { path: registeredAppScopePath("1"), method: "PATCH", body: { scope: "owned", confirm: true } },
      ]);
      expect(view.reloads).toHaveLength(1);
    } finally {
      await view.cleanup();
    }
  });

  test("a write in flight disables the switch, so a second toggle cannot fire", async () => {
    const { promise: gate, resolve: land } = Promise.withResolvers<void>();
    const view = await mountShare("owned", 200, "{}", gate);
    try {
      await view.click(view.switchControl());
      expect(view.switchControl()?.disabled).toBe(true);
      // The second activation is attempted while the first write is held.
      await view.click(view.switchControl());
      expect(view.scopeCalls()).toHaveLength(1);
    } finally {
      land();
      await act(async () => {});
      await view.cleanup();
    }
  });

  test("a successful write whose re-read fails withholds the switch and never re-sends the share", async () => {
    const view = await mountShare("owned", 200, "{}", undefined, async () => false);
    try {
      await view.click(view.switchControl());

      // The write landed (one PATCH, one reload attempt) but the read did not,
      // so the section says both things and refuses to act on the old scope.
      expect(view.scopeCalls()).toEqual([
        { path: registeredAppScopePath("1"), method: "PATCH", body: { scope: "shared" } },
      ]);
      expect(view.reloads).toHaveLength(1);
      expect(view.container.textContent).toContain(t("en", "apps.shareAppSaved"));
      expect(view.container.textContent).toContain(t("en", "bots.staleAfterSave"));
      expect(view.container.textContent).toContain(t("en", "apps.shareAppStateOff"));
      expect(view.switchControl()?.getAttribute("aria-checked")).toBe("false");
      expect(view.switchControl()?.disabled).toBe(true);

      await view.click(view.switchControl());
      expect(view.scopeCalls()).toHaveLength(1);
      expect(view.dialog()).toBeNull();
    } finally {
      await view.cleanup();
    }
  });

  test("the next successful read lands the fresh scope and releases the switch", async () => {
    const view = await mountShare("owned", 200, "{}", undefined, async () => false);
    try {
      await view.click(view.switchControl());
      expect(view.switchControl()?.disabled).toBe(true);

      await view.land("shared");

      expect(view.switchControl()?.getAttribute("aria-checked")).toBe("true");
      expect(view.switchControl()?.disabled).toBe(false);
      // The landed state is the server's: the next activation is the revoke path.
      await view.click(view.switchControl());
      expect(view.dialog()?.textContent).toContain(t("en", "apps.shareAppConfirmOff"));
      expect(view.scopeCalls()).toHaveLength(1);
    } finally {
      await view.cleanup();
    }
  });

  test("a landing during the write cannot vouch for it — the failed read still locks", async () => {
    const { promise: patchGate, resolve: landPatch } = Promise.withResolvers<void>();
    const { promise: readSettled, resolve: readDone } = Promise.withResolvers<void>();
    // The page's own read lands the old scope *while the PATCH is still pending*,
    // then the write succeeds and the section's reload genuinely fails.
    const view = await mountShare("owned", 200, "{}", patchGate, async () => {
      readDone();
      return false;
    });
    try {
      await view.click(view.switchControl());
      expect(view.switchControl()?.disabled).toBe(true);

      await view.land("owned"); // a read that predates the write: same scope, new identity
      landPatch();
      await readSettled;
      await act(async () => {});

      // No read has seen the write, so the switch keeps its pre-write direction
      // and stays locked rather than re-sending the share.
      expect(view.container.textContent).toContain(t("en", "bots.staleAfterSave"));
      expect(view.switchControl()?.getAttribute("aria-checked")).toBe("false");
      expect(view.switchControl()?.disabled).toBe(true);
      await view.click(view.switchControl());
      expect(view.scopeCalls()).toHaveLength(1);
      expect(view.dialog()).toBeNull();
    } finally {
      landPatch();
      await act(async () => {});
      await view.cleanup();
    }
  });

  test("a newer read that supersedes the section's reload releases the switch onto it", async () => {
    const { promise: reloadStarted, resolve: reloadBegan } = Promise.withResolvers<void>();
    const { promise: newerRead, resolve: landNewer } = Promise.withResolvers<void>();
    // The PATCH resolves at once, the section starts its reload, and only then a
    // newer read wins the sequence — so this reload answers false while the
    // landed payload really is the post-write truth.
    const view = await mountShare("owned", 200, "{}", undefined, async () => {
      reloadBegan();
      await newerRead;
      return false;
    });
    try {
      await view.click(view.switchControl());
      await reloadStarted;
      expect(view.switchControl()?.disabled).toBe(true);

      await view.land("shared");
      landNewer();
      await act(async () => {});

      expect(view.switchControl()?.getAttribute("aria-checked")).toBe("true");
      expect(view.switchControl()?.disabled).toBe(false);
      expect(view.container.textContent).toContain(t("en", "apps.shareAppSaved"));
      expect(view.container.textContent).not.toContain(t("en", "bots.staleAfterSave"));
    } finally {
      landNewer();
      await act(async () => {});
      await view.cleanup();
    }
  });

  test("a same-scope landing after the reload started also releases the lock", async () => {
    const { promise: reloadStarted, resolve: reloadBegan } = Promise.withResolvers<void>();
    const { promise: landing, resolve: landLanding } = Promise.withResolvers<void>();
    const view = await mountShare("owned", 200, "{}", undefined, async () => {
      reloadBegan();
      await landing;
      return false;
    });
    try {
      await view.click(view.switchControl());
      await reloadStarted;

      // The server still reads `owned`: the lock means "no read has seen this
      // write", not "the scope changed", so this landing releases it too.
      await view.land("owned");
      landLanding();
      await act(async () => {});

      expect(view.container.textContent).not.toContain(t("en", "bots.staleAfterSave"));
      expect(view.switchControl()?.disabled).toBe(false);
    } finally {
      landLanding();
      await act(async () => {});
      await view.cleanup();
    }
  });

  test("a refusal renders the section's write fallback and never the server prose", async () => {
    const view = await mountShare("owned", 409, JSON.stringify({ error: "app is outside the official workspace" }));
    try {
      await view.click(view.switchControl());
      expect(view.container.textContent).toContain(t("en", "common.saveFailed"));
      expect(view.container.textContent).not.toContain("app is outside the official workspace");
    } finally {
      await view.cleanup();
    }
  });
});

describe("creator face — the share switch is the official workspace's", () => {
  test("the official workspace gets the full switch", () => {
    const markup = renderFace(managePayload);
    expect(markup).toContain(t("en", "apps.shareAppSwitch"));
    expect(markup).not.toContain('data-slot="app-share-readonly"');
  });

  test("any other workspace gets the read-only state line, never the switch", () => {
    const markup = renderFace({ ...managePayload, official_workspace: false });
    expect(markup).not.toContain(t("en", "apps.shareAppSwitch"));
    expect(markup).toContain(t("en", "apps.shareAppOff"));
    expect(markup).toContain('data-slot="app-share-readonly"');
  });
});
