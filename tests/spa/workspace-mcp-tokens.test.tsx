import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { WorkspaceSettingsPage } from "../../src/spa/pages/WorkspaceSettingsPage";
import { WorkspaceMcpTokensRow } from "../../src/spa/pages/WorkspaceMcpTokensRow";
import { clearQueryCache } from "../../src/spa/query-cache";
import { installDom } from "./dom";

const PATH = "/dashboard/ws_acme/settings?tab=mcp";

const baseBoot: SpaBoot = {
  locale: "en",
  login: "dana",
  name: "Dana",
  workspaceRef: "ws_acme",
  deploymentMode: "self-hosted",
  memberships: [{ id: "ws_acme", slug: "acme", name: "Acme", role: "owner", plan: "Free", planId: "free" }],
};

const ACTIVE_TOKEN = {
  id: "11111111-1111-4111-8111-111111111111",
  label: "Laptop CLI",
  fingerprint: "sha256:abc123def456",
  scopesJson: '["read"]',
  createdBy: "dana",
  createdAt: "2026-12-20T10:30:00.000Z",
  lastUsedAt: null,
  revokedAt: null,
  revokedBy: null,
};

const USED_TOKEN = {
  ...ACTIVE_TOKEN,
  id: "22222222-2222-4222-8222-222222222222",
  label: "CI reader",
  fingerprint: "sha256:999888777666",
  lastUsedAt: "2026-12-27T08:15:00.000Z",
};

const REVOKED_TOKEN = {
  ...ACTIVE_TOKEN,
  id: "33333333-3333-4333-8333-333333333333",
  label: "Old token",
  revokedAt: "2026-12-26T00:00:00.000Z",
  revokedBy: "dana",
};

type Call = { url: string; method: string; body: string };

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
    if (call.url.endsWith("/api/settings/bot-pr-policy")) {
      return json({ mode: "ignore", allowlist: [] });
    }
    if (call.url.endsWith("/api/settings/mcp-tokens") && call.method === "GET") {
      return json({ tokens: [] });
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

function stubClipboard(win: Window, writeText: ((text: string) => Promise<void>) | undefined): void {
  Object.defineProperty(win.navigator, "clipboard", {
    configurable: true,
    value: writeText === undefined ? undefined : { writeText },
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await act(async () => {});
}

async function click(win: Window, node: Element | null | undefined): Promise<void> {
  await act(async () => {
    node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }) as never);
  });
  await flush();
}

async function keyDown(win: Window, node: Element | null | undefined, key: string): Promise<void> {
  await act(async () => {
    node?.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never);
  });
  await flush();
}

async function submit(win: Window, form: Element | null): Promise<void> {
  await act(async () => {
    form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
  await flush();
}

async function typeInput(win: Window, input: HTMLInputElement | null, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(input, value);
    input?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  await flush();
}

function findButton(root: Element | null | undefined, text: string): HTMLButtonElement | undefined {
  return [...(root?.querySelectorAll("button") ?? [])].find(
    (node) => node.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined;
}

function snippetBox(root: Element | null | undefined, id: string): Element | null {
  return root?.querySelector(`[data-snippet="${id}"]`) ?? null;
}

async function mountConfig(options: {
  locale?: SpaBoot["locale"];
  deploymentMode?: SpaBoot["deploymentMode"];
  memberships?: NonNullable<SpaBoot["memberships"]>;
} = {}) {
  const { locale = "en", deploymentMode = baseBoot.deploymentMode, memberships = baseBoot.memberships } =
    options;
  clearQueryCache();
  const activeBoot: SpaBoot = { ...baseBoot, locale, deploymentMode, memberships };
  const { win, cleanup } = installDom(`http://localhost${PATH}`);
  (win as unknown as { __BOOT__?: SpaBoot }).__BOOT__ = activeBoot;
  const raw = win.document.createElement("div");
  win.document.body.appendChild(raw);
  const container = raw as unknown as Element;
  const root = createRoot(raw as unknown as Element);
  await act(async () => root.render(createElement(WorkspaceSettingsPage, { boot: activeBoot })));
  await flush();
  return {
    win,
    container,
    rerender: async (nextLocale: SpaBoot["locale"]) => {
      await act(async () =>
        root.render(createElement(WorkspaceSettingsPage, { boot: { ...activeBoot, locale: nextLocale } })),
      );
      await flush();
    },
    row: () => container.querySelector('[data-setting="workspace-mcp-tokens"]'),
    labelInput: () => container.querySelector("#workspace-mcp-token-label") as HTMLInputElement | null,
    async close() {
      await act(async () => root.unmount());
      clearQueryCache();
      cleanup();
    },
  };
}

async function mountRow(options: {
  locale?: SpaBoot["locale"];
  deploymentMode?: SpaBoot["deploymentMode"];
  memberships?: NonNullable<SpaBoot["memberships"]>;
} = {}) {
  const { locale = "en", deploymentMode = baseBoot.deploymentMode, memberships = baseBoot.memberships } =
    options;
  clearQueryCache();
  const activeBoot: SpaBoot = { ...baseBoot, locale, deploymentMode, memberships };
  const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings?tab=mcp");
  (win as unknown as { __BOOT__?: SpaBoot }).__BOOT__ = activeBoot;
  const raw = win.document.createElement("div");
  win.document.body.appendChild(raw);
  const container = raw as unknown as Element;
  const root = createRoot(raw as unknown as Element);
  await act(async () => root.render(createElement(WorkspaceMcpTokensRow, { locale, workspaceRef: "ws_acme" })));
  await flush();
  return {
    win,
    container,
    row: () => container.querySelector('[data-setting="workspace-mcp-tokens"]'),
    rerender: async (nextLocale: SpaBoot["locale"]) => {
      await act(async () =>
        root.render(createElement(WorkspaceMcpTokensRow, { locale: nextLocale, workspaceRef: "ws_acme" })),
      );
      await flush();
    },
    async close() {
      await act(async () => root.unmount());
      clearQueryCache();
      cleanup();
    },
  };
}

describe("workspace MCP tokens row", () => {
  test("renders three-part MCP panel on the mcp tab for owner/admin and read-only notice for member", async () => {
    for (const role of ["owner", "admin"] as const) {
      const fetchStub = stubFetch();
      const page = await mountConfig({ memberships: [{ ...baseBoot.memberships![0]!, role }] });
      try {
        const row = page.row();
        expect(row).not.toBeNull();
        expect(row?.getAttribute("data-slot")).toBe("workspace-mcp-panel");
        expect(row?.closest('[data-slot="workspace-configuration"]')).toBeNull();
        expect(row?.querySelector('[data-slot="mcp-endpoint-section"]')).not.toBeNull();
        expect(row?.querySelector('[data-slot="mcp-token-connect-guide"]')).not.toBeNull();
        expect(row?.querySelector('[data-slot="mcp-api-key-section"]')).not.toBeNull();
        for (const section of row?.querySelectorAll("section") ?? []) {
          expect(section.getAttribute("data-slot")).toBe("settings-card");
          expect(section.className).toContain("bg-(--surface-card)");
          expect(section.className).toContain("border-(--border-subtle)");
        }
        expect(row?.textContent).toContain("http://localhost/mcp");
        expect(row?.textContent).toContain(t("en", "workspace.mcpTokensEndpointHint"));
        expect(
          row
            ?.querySelector('[data-slot="mcp-api-key-section"]')
            ?.closest('[data-slot="settings-card"]')?.textContent,
        ).toContain("Authorization: Bearer");
        expect(page.labelInput()).not.toBeNull();
        expect(findButton(page.row(), t("en", "workspace.mcpTokensLoadAction"))).toBeUndefined();
        expect(
          fetchStub.calls.filter(
            (call) => call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens"),
          ),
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
      expect(member.container.textContent).toContain(t("en", "workspace.settingsOwnerOnly"));
      expect(member.row()).toBeNull();
      expect(member.labelInput()).toBeNull();
      expect(memberFetch.calls.some((call) => call.url.includes("mcp-tokens"))).toBe(false);
    } finally {
      await member.close();
      memberFetch.restore();
    }
  });

  test("renders three SettingsCard sections with 3-column endpoint hairline row", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig();
    try {
      const row = page.row()!;
      const settingsCards = [...row.querySelectorAll('section[data-slot="settings-card"]')];
      expect(settingsCards).toHaveLength(3);
      for (const flow of settingsCards) {
        expect(flow.querySelector('[data-slot="settings-card-header"] h2')).not.toBeNull();
        expect(flow.className).toContain("bg-(--surface-card)");
        expect(flow.className).toContain("border-(--border-subtle)");
      }

      const endpointSlot = row.querySelector('[data-slot="mcp-endpoint-section"]')!;
      expect(endpointSlot.closest('[data-slot="settings-card"]')).not.toBeNull();
      const endpointCode = endpointSlot.querySelector("code#workspace-mcp-tokens-endpoint");
      expect(endpointCode).not.toBeNull();
      expect(endpointCode?.textContent).toBe("http://localhost/mcp");
      expect(endpointCode?.className).toContain("font-mono");
      expect(endpointCode?.className).toContain("break-all");
      expect(endpointCode?.className).not.toContain("bg-(--surface-card)");

      const gridRow = endpointCode?.parentElement?.parentElement;
      expect(gridRow).not.toBeNull();
      expect(gridRow?.className.split(/\s+/)).toContain("grid");
      expect(gridRow?.className.split(/\s+/)).not.toContain("border-y");
      const cells = [...(gridRow?.children ?? [])];
      expect(cells).toHaveLength(3);
      expect(cells[0]?.querySelector("h3")?.textContent).toBe("Streamable HTTP");
      expect(cells[0]?.textContent).not.toBe(t("en", "workspace.mcpTokensEndpointLabel"));
      expect(cells[0]?.textContent).toContain(t("en", "workspace.mcpTokensEndpointHint"));
      expect(cells[1]?.querySelector("code#workspace-mcp-tokens-endpoint")).toBe(endpointCode);
      expect(findButton(cells[2], t("en", "workspace.mcpTokensCopy"))).toBeDefined();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("endpoint URL copies in one click", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig();
    const writes: string[] = [];
    stubClipboard(page.win, async (text) => {
      writes.push(text);
    });
    try {
      const endpointSection = page.row()?.querySelector('[data-slot="mcp-endpoint-section"]');
      await click(page.win, findButton(endpointSection, t("en", "workspace.mcpTokensCopy")));
      expect(writes).toEqual(["http://localhost/mcp"]);
      expect(findButton(endpointSection, t("en", "workspace.mcpTokensCopied"))).toBeDefined();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("GET list renders label, fingerprint, scopes, created/last-used timestamps and active/revoked status", async () => {
    const fetchStub = stubFetch((call) =>
      call.url === "/dashboard/ws_acme/api/settings/mcp-tokens" && call.method === "GET"
        ? json({ tokens: [ACTIVE_TOKEN, USED_TOKEN, REVOKED_TOKEN] })
        : undefined,
    );
    const page = await mountConfig();
    try {
      expect(fetchStub.calls.filter((call) => call.url.endsWith("/api/settings/mcp-tokens"))).toHaveLength(1);
      const items = [...(page.row()?.querySelectorAll("li[data-token-id]") ?? [])];
      expect(items).toHaveLength(3);

      expect(items[0]?.textContent).toContain("Laptop CLI");
      expect(items[0]?.textContent).toContain("sha256:abc123def456");
      expect(items[0]?.textContent).toContain("read");
      expect(items[0]?.textContent).toContain("2026-12-20 10:30 UTC");
      expect(items[0]?.textContent).toContain(t("en", "workspace.mcpTokensNeverUsed"));
      expect(items[0]?.textContent).toContain(t("en", "workspace.mcpTokensStatusActive"));
      expect(findButton(items[0], t("en", "workspace.mcpTokensRevokeAction"))).toBeDefined();
      expect(findButton(items[0], t("en", "workspace.mcpTokensRevokeAction"))?.getAttribute("data-variant")).toBe(
        "destructive",
      );

      expect(items[1]?.textContent).toContain("2026-12-27 08:15 UTC");
      expect(items[2]?.textContent).toContain(t("en", "workspace.mcpTokensStatusRevoked"));
      expect(findButton(items[2], t("en", "workspace.mcpTokensRevokeAction"))).toBeUndefined();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("mint POST reveals one-time plaintext, refreshes list, and copies secret on success", async () => {
    const writes: string[] = [];
    const secret = "msm_test_secret_value_once";
    let listReads = 0;
    const fetchStub = stubFetch((call) => {
      if (call.url.endsWith("/api/settings/mcp-tokens") && call.method === "POST") {
        return json({ token: ACTIVE_TOKEN, secret }, 201);
      }
      if (call.url.endsWith("/api/settings/mcp-tokens") && call.method === "GET") {
        listReads += 1;
        return json({ tokens: listReads > 1 ? [ACTIVE_TOKEN] : [] });
      }
      return undefined;
    });
    const page = await mountConfig();
    stubClipboard(page.win, async (text) => {
      writes.push(text);
    });
    try {
      expect(listReads).toBe(1);
      await typeInput(page.win, page.labelInput(), "  Laptop CLI  ");
      await submit(page.win, page.labelInput()?.closest("form") ?? null);

      const postCalls = fetchStub.calls.filter((call) => call.method === "POST");
      expect(postCalls).toHaveLength(1);
      expect(postCalls[0]?.url).toBe("/dashboard/ws_acme/api/settings/mcp-tokens");
      const postedBody: unknown = JSON.parse(postCalls[0]?.body ?? "{}");
      if (postedBody === null || typeof postedBody !== "object") {
        throw new Error("unexpected mint POST body");
      }
      expect(postedBody).toMatchObject({ label: "Laptop CLI", scopes: ["mcp:read"] });
      const secretBox = page.row()?.querySelector('[data-slot="mcp-token-secret"]');
      expect(secretBox?.className).toContain("bg-(--surface-inset)");
      expect(secretBox?.className).not.toContain("bg-(--surface-card)");
      expect(secretBox?.textContent).toContain(secret);
      expect(secretBox?.textContent).toContain(t("en", "workspace.mcpTokensSecretOnce"));
      expect(page.labelInput()?.value).toBe("");
      expect(listReads).toBe(2);
      expect(page.row()?.textContent).toContain("Laptop CLI");

      await click(page.win, findButton(secretBox, t("en", "workspace.mcpTokensCopy")));
      expect(writes).toEqual([secret]);
      expect(findButton(secretBox, t("en", "workspace.mcpTokensCopied"))).toBeDefined();

      await click(page.win, findButton(secretBox, t("en", "workspace.mcpTokensDismissSecret")));
      expect(page.row()?.querySelector('[data-slot="mcp-token-secret"]')).toBeNull();
      expect(page.row()?.textContent).not.toContain(secret);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("renders an explicit scope selector and posts the chosen mcp:write scope", async () => {
    const fetchStub = stubFetch((call) =>
      call.method === "POST" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ token: { ...ACTIVE_TOKEN, scopesJson: '["mcp:read","mcp:write"]' }, secret: "msm_w" }, 201)
        : undefined,
    );
    const page = await mountConfig();
    try {
      const form = page.labelInput()?.closest("form") ?? null;
      expect(form).not.toBeNull();
      const writeControl = [
        ...(form?.querySelectorAll(
          'option, input, [data-scope], [role="radio"], [role="checkbox"]',
        ) ?? []),
      ].find((node) => {
        const values = [
          node.getAttribute("value"),
          node.getAttribute("data-scope"),
          node.textContent,
        ];
        return values.some((value) => value !== null && value.includes("mcp:write"));
      });
      expect(writeControl).toBeDefined();
      expect(
        form?.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length,
      ).toBeGreaterThan(0);

      if (writeControl?.tagName === "OPTION") {
        const select = writeControl.closest("select") as unknown as HTMLSelectElement;
        const setValue = Object.getOwnPropertyDescriptor(
          page.win.HTMLSelectElement.prototype,
          "value",
        )?.set;
        await act(async () => {
          setValue?.call(select, writeControl.getAttribute("value"));
          select.dispatchEvent(new page.win.Event("input", { bubbles: true }) as unknown as Event);
          select.dispatchEvent(new page.win.Event("change", { bubbles: true }) as unknown as Event);
        });
        await flush();
      } else if (writeControl !== undefined && writeControl.tagName !== "SELECT") {
        await click(page.win, writeControl);
        await act(async () => {
          writeControl.dispatchEvent(new page.win.Event("change", { bubbles: true }) as unknown as Event);
        });
        await flush();
      }

      await typeInput(page.win, page.labelInput(), "Writer token");
      await submit(page.win, page.labelInput()?.closest("form") ?? null);
      const postCalls = fetchStub.calls.filter((call) => call.method === "POST");
      expect(postCalls).toHaveLength(1);
      const postedBody: unknown = JSON.parse(postCalls[0]?.body ?? "{}");
      if (
        postedBody === null ||
        typeof postedBody !== "object" ||
        !("scopes" in postedBody) ||
        !Array.isArray(postedBody.scopes)
      ) {
        throw new Error("mint POST body did not carry a scopes array");
      }
      expect(postedBody.scopes).toContain("mcp:write");
      for (const scope of postedBody.scopes) {
        expect(["mcp:read", "mcp:write"]).toContain(scope);
      }
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("clipboard rejection or missing capability shows honest error and never Copied", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig();
    let rejectWrites = true;
    const writes: string[] = [];
    stubClipboard(page.win, async (text) => {
      writes.push(text);
      if (rejectWrites) throw new Error("clipboard denied");
    });
    try {
      const endpointButton = findButton(page.row(), t("en", "workspace.mcpTokensCopy"));
      await click(page.win, endpointButton);

      const alert = page.row()?.querySelector('[data-slot="mcp-token-copy-error"]');
      expect(alert?.textContent).toBe(t("en", "workspace.mcpTokensCopyFailed"));
      expect(page.row()?.textContent).not.toContain(t("en", "workspace.mcpTokensCopied"));

      // A prior success must also be cleared by a later rejection.
      rejectWrites = false;
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensCopy")));
      expect(page.row()?.textContent).toContain(t("en", "workspace.mcpTokensCopied"));
      expect(page.row()?.querySelector('[data-slot="mcp-token-copy-error"]')).toBeNull();

      rejectWrites = true;
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensCopied")));
      expect(page.row()?.textContent).not.toContain(t("en", "workspace.mcpTokensCopied"));
      expect(page.row()?.querySelector('[data-slot="mcp-token-copy-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensCopyFailed"),
      );

      // Missing clipboard API is handled without throwing and without Copied.
      stubClipboard(page.win, undefined);
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensCopy")));
      expect(page.row()?.textContent).not.toContain(t("en", "workspace.mcpTokensCopied"));
      expect(page.row()?.querySelector('[data-slot="mcp-token-copy-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensCopyFailed"),
      );
      expect(writes).toHaveLength(3);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("revoke confirms then DELETEs and updates the row; failed DELETE keeps token active", async () => {
    let failRevoke = true;
    const updatedToken = { ...ACTIVE_TOKEN, revokedAt: "2026-12-27T09:00:00.000Z" };
    const fetchStub = stubFetch((call) => {
      if (call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")) {
        return json({ tokens: [ACTIVE_TOKEN] });
      }
      if (call.method === "DELETE" && call.url.endsWith(`/api/settings/mcp-tokens/${ACTIVE_TOKEN.id}`)) {
        return failRevoke
          ? json({ error: "mcp_token_not_found" }, 404)
          : json({ token: updatedToken });
      }
      return undefined;
    });
    const page = await mountConfig();
    try {
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRevokeAction")));
      expect(page.row()?.textContent).toContain(
        t("en", "workspace.mcpTokensRevokeConfirmHint", { label: ACTIVE_TOKEN.label }),
      );
      expect(fetchStub.calls.filter((call) => call.method === "DELETE")).toHaveLength(0);

      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRevokeConfirm")));
      expect(fetchStub.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
      expect(page.row()?.querySelector('[data-slot="mcp-token-revoke-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensRevokeFailed"),
      );
      expect(findButton(page.row(), t("en", "workspace.mcpTokensRevokeAction"))).toBeDefined();

      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRevokeAction")));
      failRevoke = false;
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRevokeConfirm")));

      const deletes = fetchStub.calls.filter((call) => call.method === "DELETE");
      expect(deletes.map((call) => call.url)).toEqual([
        `/dashboard/ws_acme/api/settings/mcp-tokens/${ACTIVE_TOKEN.id}`,
        `/dashboard/ws_acme/api/settings/mcp-tokens/${ACTIVE_TOKEN.id}`,
      ]);
      expect(page.row()?.querySelector('[data-slot="mcp-token-revoke-error"]')).toBeNull();
      expect(page.row()?.textContent).toContain(t("en", "workspace.mcpTokensStatusRevoked"));
      expect(page.row()?.textContent).not.toContain(t("en", "workspace.mcpTokensStatusActive"));
      expect(findButton(page.row(), t("en", "workspace.mcpTokensRevokeAction"))).toBeUndefined();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("load failure shows retryable alert and recovers on retry", async () => {
    let failLoad = true;
    const fetchStub = stubFetch((call) => {
      if (call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")) {
        return failLoad ? json({ error: "boom" }, 500) : json({ tokens: [USED_TOKEN] });
      }
      return undefined;
    });
    const page = await mountConfig();
    try {
      expect(page.row()?.querySelector('[data-slot="mcp-token-load-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensLoadFailed"),
      );

      failLoad = false;
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRetry")));
      expect(page.row()?.querySelector('[data-slot="mcp-token-load-error"]')).toBeNull();
      expect(page.row()?.textContent).toContain("CI reader");
      expect(page.row()?.textContent).toContain("2026-12-27 08:15 UTC");
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("mint validation bounds and 409 limit refusal surface honest feedback", async () => {
    const fetchStub = stubFetch((call) =>
      call.method === "POST" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ error: "mcp_token_limit_reached" }, 409)
        : undefined,
    );
    const page = await mountConfig();
    try {
      const mintButton = findButton(page.row(), t("en", "workspace.mcpTokensMintAction"));
      expect(mintButton?.disabled).toBe(true);
      expect(page.labelInput()?.classList.contains("h-(--control-h-md)")).toBe(true);
      expect(mintButton?.classList.contains("h-(--control-h-sm)")).toBe(true);
      expect(mintButton?.classList.contains("h-7.5")).toBe(false);
      const mintClasses = mintButton?.className.split(/\s+/) ?? [];
      expect(mintClasses).toContain("disabled:bg-(--button-disabled-bg)");
      expect(mintClasses).toContain("disabled:text-(--button-disabled-fg)");
      expect(mintClasses).toContain("disabled:opacity-100");
      const fixture = JSON.parse(
        readFileSync(join(import.meta.dir, "../../src/design-system/fixture.json"), "utf8"),
      ) as { themes: Record<"dark" | "light", { component: Record<string, string> }> };
      const luminance = (hex: string): number => {
        const channels = hex
          .slice(1)
          .match(/../g)!
          .map((pair) => Number.parseInt(pair, 16) / 255)
          .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
        return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
      };
      for (const theme of ["dark", "light"] as const) {
        const tokens = fixture.themes[theme].component;
        const fg = luminance(tokens["button-disabled-fg"]!);
        const bg = luminance(tokens["button-disabled-bg"]!);
        const contrast = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
        expect(contrast).toBeGreaterThanOrEqual(4.5);
      }
      await typeInput(page.win, page.labelInput(), "   ");
      expect(findButton(page.row(), t("en", "workspace.mcpTokensMintAction"))?.disabled).toBe(true);
      await typeInput(page.win, page.labelInput(), "Valid label");
      expect(findButton(page.row(), t("en", "workspace.mcpTokensMintAction"))?.disabled).toBe(false);
      await submit(page.win, page.labelInput()?.closest("form") ?? null);
      expect(page.row()?.querySelector('[data-slot="mcp-token-mint-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensLimitReached"),
      );
      expect(page.row()?.querySelector('[data-slot="mcp-token-secret"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("mcp_allowed false shows Pro lock and upgrade link, hides mint form, and keeps legacy revoke working", async () => {
    const updatedToken = { ...ACTIVE_TOKEN, revokedAt: "2026-12-27T10:00:00.000Z" };
    const fetchStub = stubFetch((call) => {
      if (call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")) {
        return json({ tokens: [ACTIVE_TOKEN], mcp_allowed: false, plan_id: "free" });
      }
      if (call.method === "DELETE" && call.url.endsWith(`/api/settings/mcp-tokens/${ACTIVE_TOKEN.id}`)) {
        return json({ token: updatedToken });
      }
      return undefined;
    });
    const page = await mountConfig();
    try {
      const lock = page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]');
      expect(lock?.textContent).toContain(t("en", "workspace.mcpTokensProLockNotice"));
      const upgradeLink = lock?.querySelector("a");
      expect(upgradeLink?.textContent).toBe(t("en", "workspace.mcpTokensUpgradeAction"));
      expect(upgradeLink?.getAttribute("href")).toBe("/dashboard/ws_acme/settings?tab=plan-usage");
      expect(page.labelInput()).toBeNull();
      expect(page.row()?.querySelector("form")).toBeNull();

      const items = [...(page.row()?.querySelectorAll("li[data-token-id]") ?? [])];
      expect(items).toHaveLength(1);
      expect(items[0]?.textContent).toContain("Laptop CLI");
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRevokeAction")));
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRevokeConfirm")));

      expect(fetchStub.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
      expect(page.row()?.textContent).toContain(t("en", "workspace.mcpTokensStatusRevoked"));
      expect(page.row()?.textContent).not.toContain(t("en", "workspace.mcpTokensStatusActive"));
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("SaaS Free boot shows Pro lock on mount before loading tokens and links to Plan & Usage", async () => {
    const fetchStub = stubFetch();
    const page = await mountRow({
      deploymentMode: "saas",
      memberships: [{ ...baseBoot.memberships![0]!, planId: "free", plan: "Free" }],
    });
    try {
      const lock = page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]');
      expect(lock).not.toBeNull();
      expect(lock?.className).not.toContain("bg-(--surface-card)");
      expect(lock?.textContent).toContain(t("en", "workspace.mcpTokensProLockNotice"));
      expect(lock?.querySelector("a")?.getAttribute("href")).toBe(
        "/dashboard/ws_acme/settings?tab=plan-usage",
      );
      expect(page.row()?.querySelector("#workspace-mcp-token-label")).toBeNull();
      expect(page.row()?.querySelector("form")).toBeNull();
      expect(
        fetchStub.calls.filter(
          (call) => call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens"),
        ),
      ).toEqual([]);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("SaaS Pro boot shows mint form on mount before loading tokens", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig({
      deploymentMode: "saas",
      memberships: [{ ...baseBoot.memberships![0]!, planId: "pro", plan: "Pro" }],
    });
    try {
      expect(page.labelInput()).not.toBeNull();
      expect(page.row()?.querySelector("form")).not.toBeNull();
      expect(page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("mcp_allowed true keeps mint form visible and lock notice absent", async () => {
    const fetchStub = stubFetch((call) =>
      call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ tokens: [], mcp_allowed: true, plan_id: "pro" })
        : undefined,
    );
    const page = await mountConfig();
    try {
      expect(page.labelInput()).not.toBeNull();
      expect(page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("legacy GET response without mcp_allowed defaults to allowed mint form", async () => {
    const fetchStub = stubFetch((call) =>
      call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ tokens: [] })
        : undefined,
    );
    const page = await mountConfig();
    try {
      expect(page.labelInput()).not.toBeNull();
      expect(page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("POST 403 mcp_requires_pro shows Pro-required error and no secret box", async () => {
    const fetchStub = stubFetch((call) =>
      call.method === "POST" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ error: "mcp_requires_pro" }, 403)
        : undefined,
    );
    const page = await mountConfig();
    try {
      await typeInput(page.win, page.labelInput(), "Laptop CLI");
      await submit(page.win, page.labelInput()?.closest("form") ?? null);
      expect(page.row()?.querySelector('[data-slot="mcp-token-mint-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensRequiresPro"),
      );
      expect(page.row()?.querySelector('[data-slot="mcp-token-secret"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("locked notice and upgrade label switch EN to ZH without refetching", async () => {
    const fetchStub = stubFetch((call) =>
      call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ tokens: [], mcp_allowed: false, plan_id: "free" })
        : undefined,
    );
    const page = await mountConfig({ locale: "en" });
    try {
      expect(page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]')?.textContent).toContain(
        t("en", "workspace.mcpTokensProLockNotice"),
      );

      await page.rerender("zh_CN");
      const lock = page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]');
      expect(lock?.textContent).toContain(t("zh_CN", "workspace.mcpTokensProLockNotice"));
      expect(lock?.querySelector("a")?.textContent).toBe(t("zh_CN", "workspace.mcpTokensUpgradeAction"));
      expect(
        fetchStub.calls.filter((call) => call.url.endsWith("/api/settings/mcp-tokens") && call.method === "GET"),
      ).toHaveLength(1);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("switches EN and ZH copy without refetching or dropping loaded tokens", async () => {
    const fetchStub = stubFetch((call) =>
      call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ tokens: [USED_TOKEN] })
        : undefined,
    );
    const page = await mountConfig({ locale: "en" });
    try {
      expect(page.row()?.textContent).toContain(t("en", "workspace.mcpTokensApiKeyHeading"));

      await page.rerender("zh_CN");
      expect(page.row()?.textContent).toContain(t("zh_CN", "workspace.mcpTokensApiKeyHeading"));
      expect(page.row()?.textContent).toContain(t("zh_CN", "workspace.mcpTokensStatusActive"));
      expect(page.row()?.textContent).toContain(t("zh_CN", "workspace.mcpTokensLastUsedLabel"));
      expect(page.row()?.textContent).toContain(t("zh_CN", "workspace.mcpTokensRefreshAction"));
      expect(page.row()?.textContent).toContain("CI reader");
      expect(
        fetchStub.calls.filter((call) => call.url.endsWith("/api/settings/mcp-tokens") && call.method === "GET"),
      ).toHaveLength(1);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("connect guide auto-loads and shows for allowed plans and hides when the API reports locked", async () => {
    let apiMcpAllowed = true;
    const fetchStub = stubFetch((call) =>
      call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens")
        ? json({ tokens: [], mcp_allowed: apiMcpAllowed })
        : undefined,
    );
    try {
      const selfHosted = await mountRow();
      try {
        expect(selfHosted.row()?.querySelector('[data-slot="mcp-token-connect-guide"]') !== null).toBe(true);
      } finally {
        await selfHosted.close();
      }

      const saasPro = await mountRow({
        deploymentMode: "saas",
        memberships: [{ ...baseBoot.memberships![0]!, planId: "pro", plan: "Pro" }],
      });
      try {
        expect(saasPro.row()?.querySelector('[data-slot="mcp-token-connect-guide"]') !== null).toBe(true);
      } finally {
        await saasPro.close();
      }

      const saasFree = await mountRow({
        deploymentMode: "saas",
        memberships: [{ ...baseBoot.memberships![0]!, planId: "free", plan: "Free" }],
      });
      try {
        expect(saasFree.row()?.querySelector('[data-slot="mcp-token-connect-guide"]')).toBeNull();
        expect(saasFree.row()?.querySelector('[data-slot="mcp-token-pro-lock"]') !== null).toBe(true);
      } finally {
        await saasFree.close();
      }

      apiMcpAllowed = false;
      const apiLocked = await mountRow({
        deploymentMode: "saas",
        memberships: [{ ...baseBoot.memberships![0]!, planId: "pro", plan: "Pro" }],
      });
      try {
        expect(apiLocked.row()?.querySelector('[data-slot="mcp-token-connect-guide"]')).toBeNull();
        expect(apiLocked.row()?.querySelector('[data-slot="mcp-token-pro-lock"]') !== null).toBe(true);
      } finally {
        await apiLocked.close();
      }
    } finally {
      fetchStub.restore();
    }
  });

  test("horizontal client tabs render exactly one snippet and sample prompt at a time and switch on click", async () => {
    let apiMcpAllowed = true;
    const fetchStub = stubFetch((call) =>
      call.url.endsWith("/api/settings/mcp-tokens") && call.method === "GET"
        ? json({ tokens: [], mcp_allowed: apiMcpAllowed, plan_id: apiMcpAllowed ? "pro" : "free" })
        : undefined,
    );
    const page = await mountConfig();
    const clientTab = (label: string): Element | undefined => {
      const guide = page.row()?.querySelector('[data-slot="mcp-token-connect-guide"]');
      return [...(guide?.querySelectorAll('[role="tablist"] [role="tab"]') ?? [])].find(
        (node) => node.textContent?.trim() === label,
      );
    };
    try {
      const guide = () => page.row()?.querySelector('[data-slot="mcp-token-connect-guide"]');
      const explanation = guide()?.closest('[data-slot="settings-card"]')?.textContent ?? "";
      expect(explanation).toContain("OAuth 2.1");
      expect(explanation).toContain("http://localhost/mcp");
      expect(explanation).toContain("OAuth: <client>");
      expect(explanation).toContain("revoked at any time");

      const tablist = guide()?.querySelector('[role="tablist"]');
      expect(tablist?.className.split(/\s+/)).toContain("flex");
      expect(tablist?.className.split(/\s+/)).toContain("flex-nowrap");
      expect(tablist?.className.split(/\s+/)).not.toContain("flex-wrap");
      expect(tablist?.className.split(/\s+/)).not.toContain("flex-col");
      expect(tablist?.className).not.toContain("bg-(--surface-inset)");
      expect(clientTab("Claude Code")?.className).toContain("border-(--tone-accent-fg)");
      const commandWell = guide()?.querySelector('[data-snippet="claude-code"] pre')?.parentElement;
      expect(commandWell?.className).toContain("bg-(--surface-recessed)");
      expect(commandWell?.className).toContain("border-(--border-subtle)");
      expect(commandWell?.className).not.toContain("bg-(--surface-inset)");
      const clientTabs = [...(guide()?.querySelectorAll('[role="tablist"] [role="tab"]') ?? [])];
      expect(clientTabs.map((tab) => tab.textContent?.trim())).toEqual([
        "Claude Code",
        "Cursor",
        "Codex",
      ]);

      const visibleSnippets = () => [...(guide()?.querySelectorAll("[data-snippet]") ?? [])];
      const snippetText = (id: string): string =>
        snippetBox(page.row(), id)?.querySelector("pre")?.textContent ?? "";

      expect(visibleSnippets()).toHaveLength(1);
      expect(visibleSnippets()[0]?.getAttribute("data-snippet")).toBe("claude-code");
      expect(clientTab("Claude Code")?.getAttribute("aria-selected")).toBe("true");
      const panel = guide()?.querySelector('[role="tabpanel"]');
      expect(panel?.getAttribute("id")).toBe("mcp-client-tabpanel");
      expect(clientTab("Claude Code")?.getAttribute("aria-controls")).toBe("mcp-client-tabpanel");
      expect(panel?.getAttribute("aria-labelledby")).toBe(clientTab("Claude Code")?.getAttribute("id"));
      expect(snippetText("claude-code")).toBe(
        "claude mcp add --transport http mstar-inspector http://localhost/mcp",
      );
      expect(
        guide()?.querySelector('[data-slot="mcp-token-connect-sample-prompt"]')?.textContent,
      ).toBe(t("en", "workspace.mcpTokensConnectSamplePrompt"));
      expect(snippetBox(page.row(), "cursor")).toBeNull();
      expect(snippetBox(page.row(), "codex")).toBeNull();

      await click(page.win, clientTab("Cursor"));
      expect(visibleSnippets()).toHaveLength(1);
      expect(visibleSnippets()[0]?.getAttribute("data-snippet")).toBe("cursor");
      expect(clientTab("Cursor")?.getAttribute("aria-selected")).toBe("true");
      expect(clientTab("Claude Code")?.getAttribute("aria-selected")).toBe("false");
      const cursorConfig = JSON.parse(snippetText("cursor")) as {
        mcpServers: Record<string, { url: string }>;
      };
      expect(cursorConfig.mcpServers["mstar-inspector"]?.url).toBe("http://localhost/mcp");
      expect(snippetText("cursor")).not.toContain("claude mcp add");
      expect(
        guide()?.querySelector('[data-slot="mcp-token-connect-sample-prompt"]')?.textContent,
      ).toBe(t("en", "workspace.mcpTokensConnectSamplePrompt"));

      await click(page.win, clientTab("Codex"));
      expect(visibleSnippets()).toHaveLength(1);
      expect(visibleSnippets()[0]?.getAttribute("data-snippet")).toBe("codex");
      expect(snippetBox(page.row(), "claude-code")).toBeNull();
      expect(snippetBox(page.row(), "cursor")).toBeNull();
      expect(snippetText("codex")).toContain("[mcp_servers.mstar_inspector]");
      expect(snippetText("codex")).toContain('url = "http://localhost/mcp"');
      expect(snippetText("codex")).toContain('bearer_token_env_var = "MSI_MCP_TOKEN"');
      expect(snippetBox(page.row(), "codex")?.querySelector("button")?.getAttribute("aria-label")).toBeTruthy();
      expect(
        guide()?.querySelector('[data-slot="mcp-token-connect-sample-prompt"]')?.textContent,
      ).toBe(t("en", "workspace.mcpTokensConnectSamplePrompt"));

      await keyDown(page.win, clientTab("Codex"), "ArrowRight");
      expect(clientTab("Claude Code")?.getAttribute("aria-selected")).toBe("true");
      expect(visibleSnippets().map((node) => node.getAttribute("data-snippet"))).toEqual(["claude-code"]);
      expect((page.win.document.activeElement as unknown as HTMLElement | null)?.id ?? null).toBe(
        "mcp-client-tab-claude-code",
      );

      await keyDown(page.win, clientTab("Claude Code"), "ArrowLeft");
      expect(clientTab("Codex")?.getAttribute("aria-selected")).toBe("true");
      expect(visibleSnippets().map((node) => node.getAttribute("data-snippet"))).toEqual(["codex"]);

      // A refresh reporting mcp_allowed=false hides the guide again.
      apiMcpAllowed = false;
      await click(page.win, findButton(page.row(), t("en", "workspace.mcpTokensRefreshAction")));
      expect(guide()).toBeNull();
      expect(page.row()?.querySelector('[data-slot="mcp-token-pro-lock"]')).not.toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("each connect snippet copies its own text and surfaces copied or failed feedback", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig();
    const writes: string[] = [];
    let rejectCopy = false;
    stubClipboard(page.win, async (text) => {
      if (rejectCopy) throw new Error("clipboard denied");
      writes.push(text);
    });
    const selectClient = async (label: string) => {
      const tab = [...page.row()!.querySelectorAll('[role="tablist"] [role="tab"]')].find(
        (node) => node.textContent?.trim() === label,
      );
      await click(page.win, tab);
    };
    try {
      const cursorExpected = JSON.stringify(
        { mcpServers: { "mstar-inspector": { url: "http://localhost/mcp" } } },
        null,
        2,
      );
      const steps = [
        { id: "claude-code", label: "Claude Code", text: "claude mcp add --transport http mstar-inspector http://localhost/mcp" },
        { id: "cursor", label: "Cursor", text: cursorExpected },
        {
          id: "codex",
          label: "Codex",
          text: '[mcp_servers.mstar_inspector]\nurl = "http://localhost/mcp"\nbearer_token_env_var = "MSI_MCP_TOKEN"',
        },
      ] as const;
      for (const step of steps) {
        await selectClient(step.label);
        expect(page.row()?.querySelectorAll("[data-snippet]")).toHaveLength(1);
        expect(snippetBox(page.row(), step.id)).not.toBeNull();
        await click(page.win, snippetBox(page.row(), step.id)?.querySelector("button"));
        expect(writes.at(-1)).toBe(step.text);
        const box = snippetBox(page.row(), step.id);
        expect(findButton(box, t("en", "workspace.mcpTokensCopied"))).toBeDefined();
        expect(box?.querySelector('[role="alert"]')).toBeNull();
      }
      expect(writes).toEqual(steps.map((step) => step.text));

      rejectCopy = true;
      await selectClient("Codex");
      const codexBox = snippetBox(page.row(), "codex");
      await click(page.win, codexBox?.querySelector("button"));
      expect(codexBox?.textContent).not.toContain(t("en", "workspace.mcpTokensCopyFailed"));
      expect(codexBox?.querySelector('[role="alert"]')).toBeNull();
      expect(codexBox?.textContent).not.toContain(t("en", "workspace.mcpTokensCopied"));
      expect(page.row()?.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(page.row()?.querySelector('[data-slot="mcp-token-copy-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensCopyFailed"),
      );

      stubClipboard(page.win, undefined);
      await selectClient("Claude Code");
      await click(page.win, snippetBox(page.row(), "claude-code")?.querySelector("button"));
      expect(snippetBox(page.row(), "claude-code")?.textContent).not.toContain(
        t("en", "workspace.mcpTokensCopyFailed"),
      );
      expect(page.row()?.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(page.row()?.querySelectorAll('[data-slot="mcp-token-copy-error"]')).toHaveLength(1);
      expect(page.row()?.querySelector('[data-slot="mcp-token-copy-error"]')?.textContent).toBe(
        t("en", "workspace.mcpTokensCopyFailed"),
      );
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("connect guide and sample prompt switch EN and ZH_CN", async () => {
    const fetchStub = stubFetch();
    const page = await mountConfig({ locale: "en" });
    try {
      const guide = () => page.row()?.querySelector('[data-slot="mcp-token-connect-guide"]');
      const sample = () =>
        page.row()?.querySelector('[data-slot="mcp-token-connect-sample-prompt"]')?.textContent;
      const flowSection = () => guide()?.closest('[data-slot="settings-card"]');
      expect(flowSection()?.textContent).toContain(t("en", "workspace.mcpTokensConnectHeading"));
      expect(sample()).toBe(t("en", "workspace.mcpTokensConnectSamplePrompt"));
      expect(sample()).not.toBe(t("zh_CN", "workspace.mcpTokensConnectSamplePrompt"));

      await page.rerender("zh_CN");
      expect(flowSection()?.textContent).toContain(t("zh_CN", "workspace.mcpTokensConnectHeading"));
      expect(flowSection()?.textContent).toContain(t("zh_CN", "workspace.mcpTokensConnectOauthDescription", {
        endpoint: "http://localhost/mcp",
      }));
      expect(sample()).toBe(t("zh_CN", "workspace.mcpTokensConnectSamplePrompt"));
      expect(
        fetchStub.calls.filter(
          (call) => call.method === "GET" && call.url.endsWith("/api/settings/mcp-tokens"),
        ),
      ).toHaveLength(1);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });
});
