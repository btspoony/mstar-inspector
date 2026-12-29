import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window as DomWindow } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { TargetDetailPage } from "../../src/spa/pages/TargetsPage";
import { TargetConnectionTab } from "../../src/spa/pages/TargetConnectionTab";
import type { TargetPolicyPayload } from "../../src/spa/pages/TargetSettingsTab";
import { withLocation } from "./browser-stub";
import { installDom } from "./dom";

const BOOT: SpaBoot = {
  locale: "en",
  login: "mallory",
  name: null,
  workspaceRef: "acme",
  memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

const MEMBER_BOOT: SpaBoot = {
  ...BOOT,
  memberships: [{ id: "acme", slug: "acme", name: "Acme", role: "member", plan: "Free", planId: "free" }],
};

function payload(): TargetPolicyPayload {
  return {
    target: {
      target_id: "t-1",
      repo_owner: "acme",
      repo_name: "api",
      app_name: "Acme Inspector",
      app_id: 9401,
      app_avatar_url: null,
      review_enabled: 1,
      follow_workspace_defaults: 0,
      review_drafts: 1,
    },
    effective: {
      trigger_mode: "every_push",
      review_level: "deep",
      check_min_score: 45,
      check_pass_verdicts: ["ship it"],
      check_pass_verdicts_readable: true,
      review_drafts: true,
      review_enabled: true,
    },
    defaults: {
      trigger_mode: "open",
      review_level: "default",
      check_min_score: 60,
      check_pass_verdicts: ["ship it", "blocked"],
      check_pass_verdicts_readable: true,
      review_drafts: true,
      review_enabled: true,
    },
    overrides: {
      trigger_mode: true,
      review_level: true,
      check_min_score: true,
      check_pass_verdicts: true,
      review_drafts: true,
      review_enabled: true,
    },
  };
}

function renderTab(canManage: boolean): string {
  return withLocation("/dashboard/acme/repos/t-1", () =>
    renderToStaticMarkup(
      createElement(TargetConnectionTab, {
        locale: "en",
        payload: payload(),
        canManage,
        onNotice: () => {},
        onRemoved: () => {},
      }),
    ),
  );
}

describe("target connection tab (static SSR)", () => {
  test("a manager sees the bound App identity, the retention copy and the remove action", () => {
    const markup = renderTab(true);
    expect(markup).toContain(t("en", "targets.connection.boundApp"));
    expect(markup).toContain("Acme Inspector");
    expect(markup).toContain("acme/api");
    expect(markup).toContain(t("en", "targets.connection.dangerTitle"));
    expect(markup).toContain(t("en", "targets.connection.removeAction"));
    // Retention, stop and release are all stated before the operator confirms
    // (the static markup escapes the apostrophe, so assert apostrophe-free spans).
    expect(markup).toContain("Detaching stops new reviews");
    expect(markup).toContain("complete review history are kept");
  });

  test("bound App sits in a card and danger zone uses right-aligned destructive action", () => {
    const markup = renderTab(true);
    expect(markup).toContain('data-slot="target-danger-zone"');
    expect(markup).toContain("justify-between");
    expect(markup).toContain("bg-(--button-danger-bg)");
    expect(markup).not.toContain("md:border-l");
  });

  test("a member sees the identity read-only with no remove action", () => {
    const markup = renderTab(false);
    expect(markup).toContain("Acme Inspector");
    expect(markup).toContain(t("en", "targets.connection.memberReadOnly"));
    expect(markup).not.toContain(t("en", "targets.connection.removeAction"));
  });
});

type Wire = { url: string; method: string; body: string | null };

const wireJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type MountedDetail = {
  win: DomWindow;
  sent: Wire[];
  container: DomElement;
  click: (node: DomElement | null | undefined) => Promise<void>;
  button: (label: string) => DomElement | undefined;
  unmount: () => Promise<void>;
};

async function mountDetail(
  boot: SpaBoot,
  respond: (wire: Wire) => Response | Promise<Response>,
  path = "http://localhost/dashboard/acme/repos/t-1",
): Promise<MountedDetail> {
  const { win, cleanup } = installDom(path);
  const realFetch = globalThis.fetch;
  const sent: Wire[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const wire: Wire = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : null,
    };
    sent.push(wire);
    return await respond(wire);
  }) as unknown as typeof fetch;
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = async () => {
    for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
  };
  await act(async () => root.render(createElement(TargetDetailPage, { boot, targetId: "t-1" })));
  await settle();
  const click = async (node: DomElement | null | undefined) => {
    await act(async () => {
      node?.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await settle();
  };
  const button = (label: string) =>
    [...win.document.querySelectorAll("button")].find((node) => node.textContent === label);
  return {
    win,
    sent,
    container,
    click,
    button,
    unmount: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

const openConnectionTab = async (view: MountedDetail) => {
  const tab = [...view.win.document.querySelectorAll('[role="tab"]')].find(
    (node) => node.textContent === t("en", "targets.connection.heading"),
  );
  expect(tab).toBeDefined();
  await view.click(tab);
};

const dialogText = (view: MountedDetail) =>
  view.win.document.querySelector('[role="dialog"]')?.textContent ?? "";

describe("repository detail tab naming", () => {
  test("single-repo tabs read 评审配置 / 仓库设置 (zh) and Review configuration / Repository settings (en), with no 连接/Connection copy", async () => {
    for (const [locale, settingsLabel, repoLabel] of [
      ["zh_CN", "评审配置", "仓库设置"],
      ["en", "Review configuration", "Repository settings"],
    ] as const) {
      const view = await mountDetail(
        { ...BOOT, locale },
        (wire) =>
          wire.url.endsWith("/api/targets/t-1") ? wireJson(payload()) : wireJson({}, 500),
        "http://localhost/dashboard/acme/repos/t-1?tab=connection",
      );
      try {
        const tabs = [...view.win.document.querySelectorAll('[role="tab"]')].map(
          (node) => node.textContent ?? "",
        );
        expect(tabs).toContain(settingsLabel);
        expect(tabs).toContain(repoLabel);
        for (const label of tabs) {
          expect(label).not.toContain("连接");
          expect(label).not.toContain("Connection");
          expect(label).not.toContain("仓库配置");
          expect(label).not.toContain("Repository configuration");
        }
        expect(t(locale, "targets.connection.heading")).toBe(repoLabel);
        // ?tab=connection stays live: bound App and remove repository render immediately.
        expect(view.win.document.querySelector('[role="tab"][data-state="active"]')?.textContent).toBe(
          repoLabel,
        );
        expect(view.container.textContent ?? "").toContain(t(locale, "targets.connection.boundApp"));
        expect(view.container.textContent ?? "").toContain("Acme Inspector");
        expect(view.container.textContent ?? "").toContain(
          t(locale, "targets.connection.removeAction"),
        );
      } finally {
        await view.unmount();
      }
    }
  });
});

describe("target connection tab (mounted)", () => {
  test("opening the tab renders both sections and cancel sends nothing", async () => {
    const view = await mountDetail(BOOT, (wire) =>
      wire.url.endsWith("/api/targets/t-1") ? wireJson(payload()) : wireJson({}, 500),
    );
    try {
      await openConnectionTab(view);
      expect(view.container.textContent ?? "").toContain(t("en", "targets.connection.dangerTitle"));

      await view.click(view.button(t("en", "targets.connection.removeAction")));
      expect(dialogText(view)).toContain(t("en", "targets.connection.removeTitle", { repo: "acme/api" }));
      expect(dialogText(view)).toContain(t("en", "targets.connection.removeBody"));

      const posts = view.sent.filter((wire) => wire.method === "POST");
      expect(posts).toHaveLength(0);
      await view.click(view.button(t("en", "common.cancel")));
      expect(view.sent.filter((wire) => wire.method === "POST")).toHaveLength(0);
      expect(view.win.document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("confirm posts to the remove route and navigates back to the repository list", async () => {
    const view = await mountDetail(BOOT, (wire) => {
      if (wire.url.endsWith("/api/targets/t-1/remove")) {
        expect(wire.method).toBe("POST");
        return wireJson({ removed: true });
      }
      return wire.url.endsWith("/api/targets/t-1") ? wireJson(payload()) : wireJson({}, 500);
    });
    try {
      await openConnectionTab(view);
      await view.click(view.button(t("en", "targets.connection.removeAction")));
      await view.click(view.button(t("en", "targets.connection.removeConfirm")));

      const remove = view.sent.find((wire) => wire.url.endsWith("/api/targets/t-1/remove"));
      expect(remove?.method).toBe("POST");
      expect(view.win.location.pathname).toBe("/dashboard/acme/repos");
    } finally {
      await view.unmount();
    }
  });

  test("a member sees the identity but no remove action, and the tab posts nothing", async () => {
    const view = await mountDetail(MEMBER_BOOT, (wire) =>
      wire.url.endsWith("/api/targets/t-1") ? wireJson(payload()) : wireJson({}, 500),
    );
    try {
      await openConnectionTab(view);
      const text = view.container.textContent ?? "";
      expect(text).toContain("Acme Inspector");
      expect(text).toContain(t("en", "targets.connection.memberReadOnly"));
      expect(text).not.toContain(t("en", "targets.connection.removeAction"));
      expect(view.sent.filter((wire) => wire.method === "POST")).toHaveLength(0);
    } finally {
      await view.unmount();
    }
  });
});
