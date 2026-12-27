import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../../src/i18n";
import { App } from "../../src/spa/admin/main";
import type { SpaBoot } from "../../src/spa/boot";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;

type Mounted = {
  container: HTMLElement;
  cleanup: () => void;
};

async function mountApp(boot: SpaBoot): Promise<Mounted> {
  const { win, cleanup } = installDom("http://localhost/_internal_admin/flags");
  const bootHost = globalThis as { window?: { __BOOT__?: SpaBoot } };
  bootHost.window!.__BOOT__ = boot;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    void input;
    void init;
    return new Response(JSON.stringify({ flags: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(App)));
  await act(async () => {});
  return {
    container: container as unknown as HTMLElement,
    cleanup: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

function switchForm(container: HTMLElement): HTMLFormElement {
  const form = container.querySelector('form[action="/dashboard/locale"]');
  if (!(form instanceof HTMLFormElement)) throw new Error("locale switch form missing");
  return form;
}

function localeInput(form: HTMLFormElement): HTMLInputElement {
  const input = form.querySelector('input[name="locale"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("locale input missing");
  return input;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("admin App locale plumbing", () => {
  test("a zh_CN boot renders the shell in Chinese", async () => {
    const { container, cleanup } = await mountApp({ locale: "zh_CN", login: "op", name: null });
    const text = container.textContent ?? "";
    expect(text).toContain("平台运营");
    expect(text).toContain("服务器开关");
    expect(text).toContain("工作区");
    expect(text).toContain("用户");
    expect(text).toContain("支持访问");
    const form = switchForm(container);
    expect(form.method).toBe("post");
    expect(localeInput(form).value).toBe("en");
    expect(form.querySelector("button")?.textContent).toBe("EN");
    await cleanup();
  });

  test("standalone credit grant row and dialog labels exist atomically in EN and ZH", () => {
    expect(t("en", "admin.workspaces.grantAction")).toBe("Grant Credits");
    expect(t("zh_CN", "admin.workspaces.grantAction")).toBe("额度赠予");
    expect(t("en", "admin.workspaces.grantAria", { name: "Acme" })).toBe("Grant Credits to Acme");
    expect(t("zh_CN", "admin.workspaces.grantAria", { name: "Acme" })).toBe("为 Acme 赠予额度");
    expect(t("en", "admin.workspaces.grantDialogDescription")).not.toBe("admin.workspaces.grantDialogDescription");
    expect(t("zh_CN", "admin.workspaces.grantDialogDescription")).not.toBe("admin.workspaces.grantDialogDescription");
  });

  test("grant success and retained-key retry copy interpolates atomically in EN and ZH", () => {
    expect(t("en", "admin.workspaces.billingGrantSaved", { amount: "+50.00 Credits", name: "Acme" })).toBe(
      "Granted +50.00 Credits to Acme.",
    );
    expect(t("zh_CN", "admin.workspaces.billingGrantSaved", { amount: "+50.00 Credits", name: "Acme" })).toContain(
      "Acme",
    );
    expect(t("zh_CN", "admin.workspaces.billingGrantSaved", { amount: "+50.00 Credits", name: "Acme" })).toContain(
      "+50.00 Credits",
    );
    expect(t("en", "admin.workspaces.billingGrantRetrySubmit")).toBe("Retry Grant Credits");
    expect(t("zh_CN", "admin.workspaces.billingGrantRetrySubmit")).toBe("重试提交赠予");
    expect(t("en", "admin.workspaces.billingGrantRetryHint", { key: "intent-123" })).toContain("intent-123");
    expect(t("en", "admin.workspaces.billingGrantRetryHint", { key: "intent-123" })).toContain("Input retained");
    expect(t("zh_CN", "admin.workspaces.billingGrantRetryHint", { key: "intent-123" })).toBe(
      "已保留输入与幂等键 intent-123，可直接重试。",
    );
    expect(t("en", "admin.workspaces.copyWorkspaceId", { id: "ws_1" })).toBe("Copy ID ws_1");
    expect(t("zh_CN", "admin.workspaces.copyWorkspaceId", { id: "ws_1" })).toBe("复制 ID ws_1");
  });

  test("billing Sheet labels exist atomically in EN and ZH", () => {
    expect(t("en", "admin.workspaces.billingLotsHeading")).toBe("Credit lots");
    expect(t("zh_CN", "admin.workspaces.billingLotsHeading")).toBe("额度批次");
    expect(t("en", "admin.workspaces.billingPaymentGraceLabel")).toBe("Payment / grace");
    expect(t("zh_CN", "admin.workspaces.billingPaymentGraceLabel")).toBe("付款状态 / 宽限");
    for (const key of [
      "admin.workspaces.billingSummaryRegion",
      "admin.workspaces.billingProjectionLabel",
      "admin.workspaces.billingTabsLabel",
      "admin.workspaces.billingSourceColumn",
      "admin.workspaces.billingStatusColumn",
      "admin.workspaces.billingRemainingGrantedColumn",
      "admin.workspaces.billingExpiresAtColumn",
      "admin.workspaces.billingCreatedAtColumn",
      "admin.workspaces.billingLotIdColumn",
      "admin.workspaces.billingKindColumn",
      "admin.workspaces.billingAmountColumn",
      "admin.workspaces.billingLotColumn",
      "admin.workspaces.billingEntryIdColumn",
      "admin.workspaces.billingLotPagerLabel",
      "admin.workspaces.billingLedgerPagerLabel",
      "admin.workspaces.billingCopyId",
      "admin.workspaces.billingCopyLotId",
      "admin.workspaces.billingCopyEntryId",
      "admin.workspaces.billingLotStatusActive",
      "admin.workspaces.billingLotStatusDepleted",
      "admin.workspaces.billingLotStatusExpired",
      "admin.workspaces.billingLotSourceSubscription",
      "admin.workspaces.billingLotSourceComp",
      "admin.workspaces.billingLotSourceFree",
      "admin.workspaces.billingLotSourceTopUp",
      "admin.workspaces.billingKindGrant",
      "admin.workspaces.billingKindConsume",
      "admin.workspaces.billingKindExpire",
      "admin.workspaces.billingKindRevoke",
      "admin.workspaces.billingKindAdjust",
    ] as const) {
      expect(t("en", key).length).toBeGreaterThan(0);
      expect(t("zh_CN", key).length).toBeGreaterThan(0);
      expect(t("en", key)).not.toBe(key);
      expect(t("zh_CN", key)).not.toBe(key);
    }
    for (const [key, en, zh] of [
      ["admin.workspaces.billingLotSourceTopUp", "Top-up", "充值"],
      ["admin.workspaces.billingKindGrant", "Granted", "发放"],
      ["admin.workspaces.billingKindConsume", "Consumed", "消耗"],
      ["admin.workspaces.billingKindExpire", "Expired", "过期"],
      ["admin.workspaces.billingKindRevoke", "Revoked", "扣回"],
      ["admin.workspaces.billingKindAdjust", "Adjusted", "调整"],
    ] as const) {
      expect(t("en", key)).toBe(en);
      expect(t("zh_CN", key)).toBe(zh);
    }
  });

  test("billing inbox and deferred labels exist atomically in EN and ZH", () => {
    expect(t("en", "admin.workspaces.billingInboxHeading")).toBe("Billing event inbox");
    expect(t("zh_CN", "admin.workspaces.billingInboxHeading")).toBe("计费事件收件箱");
    expect(t("en", "admin.workspaces.billingOutcomeAll")).toBe("All");
    expect(t("zh_CN", "admin.workspaces.billingOutcomeAll")).toBe("全部");
    expect(t("en", "admin.workspaces.billingDeferredHeading")).toBe("Deferred events");
    expect(t("zh_CN", "admin.workspaces.billingDeferredHeading")).toBe("延迟事件");
    for (const key of [
      "admin.workspaces.billingOutcomeFilterLabel",
      "admin.workspaces.billingInboxSearchLabel",
      "admin.workspaces.billingInboxSearchPlaceholder",
      "admin.workspaces.billingEventTypeColumn",
      "admin.workspaces.billingOutcomeColumn",
      "admin.workspaces.billingSourceSequenceColumn",
      "admin.workspaces.billingEventIdColumn",
      "admin.workspaces.billingReceivedAtColumn",
      "admin.workspaces.billingInboxPagerLabel",
      "admin.workspaces.billingCopyEventId",
      "admin.workspaces.billingDeferredTruncated",
    ] as const) {
      expect(t("en", key).length).toBeGreaterThan(0);
      expect(t("zh_CN", key).length).toBeGreaterThan(0);
      expect(t("en", key)).not.toBe(key);
      expect(t("zh_CN", key)).not.toBe(key);
    }
    const enTruncated = t("en", "admin.workspaces.billingDeferredTruncated", { shown: 50, total: 73 });
    expect(enTruncated).toContain("first 50");
    expect(enTruncated).toContain("73");
    const zhTruncated = t("zh_CN", "admin.workspaces.billingDeferredTruncated", { shown: 50, total: 73 });
    expect(zhTruncated).toContain("50");
    expect(zhTruncated).toContain("73");
    expect(t("en", "admin.workspaces.billingDeferredStatusApplied")).toBe("applied");
    expect(t("zh_CN", "admin.workspaces.billingDeferredStatusApplied")).toBe("已应用");
    expect(t("en", "admin.workspaces.billingDeferredStatusSuperseded")).toBe("superseded");
    expect(t("zh_CN", "admin.workspaces.billingDeferredStatusSuperseded")).toBe("已取代");
  });

  test("admin save labels use the shared verb-only copy in both locales", () => {
    for (const key of [
      "admin.runtime.reconcileSave",
      "admin.runtime.sweepSave",
      "admin.workspaces.slugSave",
    ] as const) {
      expect(t("en", key)).toBe("Save");
      expect(t("zh_CN", key)).toBe("保存");
    }
  });

  test("an en boot renders the shell in English", async () => {
    const { container, cleanup } = await mountApp({ locale: "en", login: "op", name: null });
    const text = container.textContent ?? "";
    expect(text).toContain("Platform operations");
    expect(text).toContain("Server flags");
    expect(text).toContain("Support access");
    const form = switchForm(container);
    expect(localeInput(form).value).toBe("zh_CN");
    expect(form.querySelector("button")?.textContent).toBe("中文");
    await cleanup();
  });

  test("submitting the locale switch remembers the target locale in mstar-locale", async () => {
    for (const [bootLocale, expected] of [
      ["zh_CN", "en"],
      ["en", "zh"],
    ] as const) {
      const { container, cleanup } = await mountApp({ locale: bootLocale, login: "op", name: null });
      const form = switchForm(container);
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      const storage = container.ownerDocument.defaultView!.localStorage;
      expect(storage.getItem("mstar-locale")).toBe(expected);
      await cleanup();
    }
  });
});
