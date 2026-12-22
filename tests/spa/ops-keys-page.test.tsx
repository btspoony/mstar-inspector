import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window } from "happy-dom";
import { t, type DictionaryKey } from "../../src/i18n";
import { enAdmin } from "../../src/i18n/admin/en";
import { zhCNAdmin } from "../../src/i18n/admin/zh-CN";
import { ADMIN_PAGES } from "../../src/spa/admin/pages";
import { OpsKeysPage, applyOptimisticRevoke } from "../../src/spa/admin/OpsKeysPage";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;

type Sent = { url: string; method: string; body: unknown };
type Respond = (request: Sent) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const KEY_A = {
  id: "11111111-1111-4111-8111-111111111111",
  label: "staging-primary",
  fingerprint: "sha256:aaaaaaaaaaaa",
  createdBy: "ops-demo",
  createdAt: "2026-12-22T09:00:00.000Z",
  revokedAt: null,
  revokedBy: null,
};

const KEY_B = {
  id: "22222222-2222-4222-8222-222222222222",
  label: "staging-rotating",
  fingerprint: "sha256:bbbbbbbbbbbb",
  createdBy: "ops-demo",
  createdAt: "2026-12-21T09:00:00.000Z",
  revokedAt: "2026-12-21T12:00:00.000Z",
  revokedBy: "ops-demo",
};

const SYNTHETIC_SECRET = "SYNTHETIC-ONLY-NOT-A-REAL-OPS-SECRET-0001";

type Surface = {
  win: Window;
  container: DomElement;
  sent: Sent[];
  copied: string[];
  text: () => string;
  button: (label: string, scope?: unknown) => DomElement | null;
  click: (node: DomElement | null) => Promise<void>;
  type: (input: DomElement | null, value: string) => Promise<void>;
  submit: (form: DomElement | null) => Promise<void>;
  settle: (times?: number) => Promise<void>;
  close: () => Promise<void>;
};

async function mount(respond: Respond, locale: "en" | "zh_CN" = "en"): Promise<Surface> {
  const { win, cleanup } = installDom("http://localhost/_internal_admin/ops-keys");
  const sent: Sent[] = [];
  const copied: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: Sent = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    return respond(request);
  }) as typeof fetch;
  Object.defineProperty(win.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (value: string) => {
        copied.push(value);
      },
    },
  });

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(OpsKeysPage, { locale })));
  await act(async () => {});

  return {
    win,
    container,
    sent,
    copied,
    text: () => win.document.body.textContent ?? "",
    button: (label, scope) =>
      [
        ...((scope ?? container) as DomElement).querySelectorAll("button"),
      ].find((node) => node.textContent === label) ?? null,
    async click(node) {
      await act(async () => {
        node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      await act(async () => {});
    },
    async type(input, value) {
      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, value);
        input?.dispatchEvent(new win.Event("input", { bubbles: true }));
      });
      await act(async () => {});
    },
    async submit(form) {
      await act(async () => {
        form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {});
    },
    async settle(times = 6) {
      for (let index = 0; index < times; index += 1) await act(async () => {});
    },
    async close() {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("ops keys page — metadata-only list", () => {
  test("renders metadata rows and never renders secret_enc or ciphertext", async () => {
    const surface = await mount(() =>
      json({
        keys: [
          { ...KEY_A, secret_enc: "v1.kid.ciphertext-must-not-render", secretEnc: "also-hidden" },
          KEY_B,
        ],
      }),
    );
    try {
      expect(surface.text()).toContain("staging-primary");
      expect(surface.text()).toContain("sha256:aaaaaaaaaaaa");
      expect(surface.text()).toContain("ops-demo");
      expect(surface.text()).toContain(t("en", "admin.opsKeys.statusActive"));
      expect(surface.text()).toContain(t("en", "admin.opsKeys.statusRevoked"));
      expect(surface.text()).toContain("2026-12-21 12:00 UTC");
      expect(surface.text()).not.toContain("secret_enc");
      expect(surface.text()).not.toContain("secretEnc");
      expect(surface.text()).not.toContain("ciphertext-must-not-render");
    } finally {
      await surface.close();
    }
  });

  test("empty list renders the localized empty state", async () => {
    const surface = await mount(() => json({ keys: [] }));
    try {
      expect(surface.text()).toContain(t("en", "admin.opsKeys.emptyTitle"));
      expect(surface.text()).toContain(t("en", "admin.opsKeys.emptyDescription"));
    } finally {
      await surface.close();
    }
  });
});

describe("ops keys page — shown-once creation", () => {
  test("submitting a label posts it, shows the secret once and reloads the metadata list", async () => {
    let keys: unknown[] = [KEY_B];
    const surface = await mount((request) => {
      if (request.method === "POST" && request.url.endsWith("/ops-keys")) {
        keys = [KEY_A, ...keys];
        return json({ key: KEY_A, secret: SYNTHETIC_SECRET }, 201);
      }
      if (request.method === "GET" && request.url.endsWith("/ops-keys")) return json({ keys });
      return json({ error: "unexpected" }, 404);
    });
    try {
      const input = surface.container.querySelector("#ops-key-label") as DomElement | null;
      await surface.type(input, "  staging-primary  ");
      await surface.submit(surface.container.querySelector("form"));

      const posts = surface.sent.filter((request) => request.method === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]?.url).toBe("/_internal_admin/api/ops-keys");
      expect(posts[0]?.body).toEqual({ label: "staging-primary" });
      expect(surface.sent.filter((request) => request.method === "GET")).toHaveLength(2);

      const banner = surface.container.querySelector('[data-slot="ops-key-secret"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain(t("en", "admin.opsKeys.secretWarning"));
      expect(banner?.textContent).toContain(SYNTHETIC_SECRET);
      expect(surface.text()).toContain("staging-primary");
      const occurrences = surface.text().split(SYNTHETIC_SECRET).length - 1;
      expect(occurrences).toBe(1);
      expect(surface.container.querySelector("table")?.textContent).not.toContain(SYNTHETIC_SECRET);
    } finally {
      await surface.close();
    }
  });

  test("blocks a second mint while the banner is shown until Dismiss", async () => {
    const secondSecret = "SYNTHETIC-ONLY-NOT-A-REAL-OPS-SECRET-0002";
    let minted = 0;
    const surface = await mount((request) => {
      if (request.method === "POST") {
        minted += 1;
        return json(
          { key: { ...KEY_A, label: `key-${minted}` }, secret: minted === 1 ? SYNTHETIC_SECRET : secondSecret },
          201,
        );
      }
      return json({ keys: [KEY_A] });
    });
    try {
      const input = surface.container.querySelector("#ops-key-label") as DomElement | null;
      await surface.type(input, "first-key");
      await surface.submit(surface.container.querySelector("form"));
      expect(surface.text()).toContain(SYNTHETIC_SECRET);

      const generate = surface.button(t("en", "admin.opsKeys.generateAction"));
      expect(input?.hasAttribute("disabled")).toBe(true);
      expect(generate?.hasAttribute("disabled")).toBe(true);

      await surface.type(input, "second-key");
      await surface.click(generate);
      await surface.submit(surface.container.querySelector("form"));
      await surface.settle();

      expect(surface.sent.filter((request) => request.method === "POST")).toHaveLength(1);
      expect(surface.text()).toContain(SYNTHETIC_SECRET);
      expect(surface.text()).not.toContain(secondSecret);

      await surface.click(surface.button(t("en", "admin.opsKeys.dismissAction")));
      expect(input?.hasAttribute("disabled")).toBe(false);
      expect(generate?.hasAttribute("disabled")).toBe(false);

      await surface.type(input, "second-key");
      await surface.submit(surface.container.querySelector("form"));
      expect(surface.sent.filter((request) => request.method === "POST")).toHaveLength(2);
      expect(surface.text()).toContain(secondSecret);
    } finally {
      await surface.close();
    }
  });

  test("copy writes the shown-once secret to the clipboard and confirms", async () => {
    const surface = await mount((request) => {
      if (request.method === "POST") return json({ key: KEY_A, secret: SYNTHETIC_SECRET }, 201);
      return json({ keys: [KEY_A] });
    });
    try {
      const input = surface.container.querySelector("#ops-key-label") as DomElement | null;
      await surface.type(input, "staging-primary");
      await surface.submit(surface.container.querySelector("form"));
      await surface.click(surface.button(t("en", "admin.opsKeys.copyAction")));

      expect(surface.copied).toEqual([SYNTHETIC_SECRET]);
      expect(surface.text()).toContain(t("en", "admin.opsKeys.copiedAction"));
    } finally {
      await surface.close();
    }
  });

  test("clipboard rejection shows a localized failure notice and never claims Copied", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const surface = await mount((request) => {
        if (request.method === "POST") return json({ key: KEY_A, secret: SYNTHETIC_SECRET }, 201);
        return json({ keys: [KEY_A] });
      }, locale);
      try {
        const input = surface.container.querySelector("#ops-key-label") as DomElement | null;
        await surface.type(input, "staging-primary");
        await surface.submit(surface.container.querySelector("form"));
        Object.defineProperty(surface.win.navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async () => {
              throw new Error("clipboard denied");
            },
          },
        });

        await surface.click(surface.button(t(locale, "admin.opsKeys.copyAction")));
        await surface.settle();

        expect(surface.text()).toContain(t(locale, "admin.opsKeys.copyFailed"));
        expect(surface.text()).not.toContain(t(locale, "admin.opsKeys.copiedAction"));
        expect(surface.button(t(locale, "admin.opsKeys.copyAction"))).not.toBeNull();
      } finally {
        await surface.close();
      }
    }
  });

  test("dismiss removes the banner and secret from the document", async () => {
    const surface = await mount((request) => {
      if (request.method === "POST") return json({ key: KEY_A, secret: SYNTHETIC_SECRET }, 201);
      return json({ keys: [KEY_A] });
    });
    try {
      const input = surface.container.querySelector("#ops-key-label") as DomElement | null;
      await surface.type(input, "staging-primary");
      await surface.submit(surface.container.querySelector("form"));
      expect(surface.text()).toContain(SYNTHETIC_SECRET);

      await surface.click(surface.button(t("en", "admin.opsKeys.dismissAction")));
      expect(surface.container.querySelector('[data-slot="ops-key-secret"]')).toBeNull();
      expect(surface.text()).not.toContain(SYNTHETIC_SECRET);
    } finally {
      await surface.close();
    }
  });

  test("reloading the page clears the secret", async () => {
    let keys: unknown[] = [];
    const respond: Respond = (request) => {
      if (request.method === "POST") {
        keys = [KEY_A];
        return json({ key: KEY_A, secret: SYNTHETIC_SECRET }, 201);
      }
      return json({ keys });
    };
    const first = await mount(respond);
    try {
      const input = first.container.querySelector("#ops-key-label") as DomElement | null;
      await first.type(input, "staging-primary");
      await first.submit(first.container.querySelector("form"));
      expect(first.text()).toContain(SYNTHETIC_SECRET);
    } finally {
      await first.close();
    }

    const reloaded = await mount(respond);
    try {
      expect(reloaded.text()).toContain("staging-primary");
      expect(reloaded.text()).not.toContain(SYNTHETIC_SECRET);
      expect(reloaded.container.querySelector('[data-slot="ops-key-secret"]')).toBeNull();
    } finally {
      await reloaded.close();
    }
  });

  test("create, copy, dismiss and remount leave localStorage and sessionStorage unchanged", async () => {
    let keys: unknown[] = [];
    const respond: Respond = (request) => {
      if (request.method === "POST") {
        keys = [KEY_A];
        return json({ key: KEY_A, secret: SYNTHETIC_SECRET }, 201);
      }
      return json({ keys });
    };
    const first = await mount(respond);
    first.win.localStorage.setItem("sentinel", "local-unchanged");
    first.win.sessionStorage.setItem("sentinel", "session-unchanged");
    try {
      const expectUnchanged = () => {
        expect(first.win.localStorage.length).toBe(1);
        expect(first.win.localStorage.getItem("sentinel")).toBe("local-unchanged");
        expect(first.win.sessionStorage.length).toBe(1);
        expect(first.win.sessionStorage.getItem("sentinel")).toBe("session-unchanged");
      };
      expectUnchanged();
      const input = first.container.querySelector("#ops-key-label") as DomElement | null;
      await first.type(input, "staging-primary");
      await first.submit(first.container.querySelector("form"));
      expect(first.text()).toContain(SYNTHETIC_SECRET);
      expectUnchanged();
      await first.click(first.button(t("en", "admin.opsKeys.copyAction")));
      expect(first.copied).toEqual([SYNTHETIC_SECRET]);
      expectUnchanged();
      await first.click(first.button(t("en", "admin.opsKeys.dismissAction")));
      expect(first.text()).not.toContain(SYNTHETIC_SECRET);
      expectUnchanged();
    } finally {
      await first.close();
    }

    const reloaded = await mount(respond);
    try {
      expect(reloaded.text()).not.toContain(SYNTHETIC_SECRET);
      expect(reloaded.win.localStorage.length).toBe(0);
      expect(reloaded.win.sessionStorage.length).toBe(0);
    } finally {
      await reloaded.close();
    }
  });
});

describe("ops keys page — revoke confirmation and in-flight protection", () => {
  test("optimistic revoke never fabricates revokedBy from createdBy", () => {
    const revokedAt = "2026-12-22T10:00:00.000Z";
    const optimistic = applyOptimisticRevoke(KEY_A, revokedAt);
    expect(optimistic.revokedAt).toBe(revokedAt);
    expect(optimistic.revokedBy).toBeNull();
    expect(optimistic.revokedBy).not.toBe(KEY_A.createdBy);
    expect(applyOptimisticRevoke({ ...KEY_A, revokedBy: "ops-other" }, revokedAt).revokedBy).toBe(
      "ops-other",
    );
  });
  test("revoke opens an alertdialog, cancellation sends nothing, confirmation disables in flight then reloads", async () => {
    let keys: unknown[] = [KEY_A, KEY_B];
    const gate = Promise.withResolvers<void>();
    const surface = await mount(async (request) => {
      if (request.method === "DELETE") {
        await gate.promise;
        return json({ ok: true, id: KEY_A.id, revokedAt: "2026-12-22T10:00:00.000Z" });
      }
      if (request.method === "GET" && request.url.endsWith("/ops-keys")) return json({ keys });
      return json({ error: "unexpected" }, 404);
    });
    try {
      const activeRow = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
      expect(activeRow).not.toBeNull();
      const revoke = surface.button(t("en", "admin.opsKeys.revokeAction"), activeRow ?? undefined);
      expect(revoke).not.toBeNull();
      await surface.click(revoke);

      expect(surface.sent.filter((request) => request.method === "DELETE")).toHaveLength(0);
      const dialog = surface.win.document.querySelector('[role="alertdialog"]');
      expect(dialog?.textContent).toContain(
        t("en", "admin.opsKeys.revokeConfirmTitle", { label: KEY_A.label }),
      );
      expect(dialog?.textContent).toContain(t("en", "admin.opsKeys.revokeConfirmDescription"));

      await surface.click(surface.button(t("en", "admin.opsKeys.cancelAction"), (dialog as DomElement | null) ?? undefined));
      expect(surface.win.document.querySelector('[role="alertdialog"]')).toBeNull();
      expect(surface.sent.filter((request) => request.method === "DELETE")).toHaveLength(0);

      await surface.click(surface.button(t("en", "admin.opsKeys.revokeAction"), activeRow ?? undefined));
      const opened = surface.win.document.querySelector('[role="alertdialog"]');
      await surface.click(surface.button(t("en", "admin.opsKeys.confirmRevokeAction"), opened ?? undefined));
      await surface.settle(2);

      const deletes = surface.sent.filter((request) => request.method === "DELETE");
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.url).toBe(`/_internal_admin/api/ops-keys/${KEY_A.id}`);
      const rowDuring = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
      const buttonDuring = surface.button(t("en", "admin.opsKeys.revokeAction"), rowDuring ?? undefined);
      expect(buttonDuring?.hasAttribute("disabled")).toBe(true);

      keys = [{ ...KEY_A, revokedAt: "2026-12-22T10:00:00.000Z", revokedBy: "ops-demo" }, KEY_B];
      await act(async () => gate.resolve());
      await surface.settle();

      const rowAfter = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
      expect(rowAfter?.textContent).toContain(t("en", "admin.opsKeys.statusRevoked"));
      expect(rowAfter?.textContent).toContain("2026-12-22 10:00 UTC");
      expect(surface.button(t("en", "admin.opsKeys.revokeAction"), rowAfter ?? undefined)).toBeNull();
      expect(surface.sent.filter((request) => request.method === "GET")).toHaveLength(2);
    } finally {
      await surface.close();
    }
  });

  test("the confirmation dialog opens with focus on Cancel, never Confirm", async () => {
    const surface = await mount(() => json({ keys: [KEY_A] }));
    try {
      const activeRow = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
      await surface.click(surface.button(t("en", "admin.opsKeys.revokeAction"), activeRow ?? undefined));
      const dialog = surface.win.document.querySelector('[role="alertdialog"]');
      const focused = surface.win.document.activeElement;
      expect(focused?.textContent).toBe(t("en", "admin.opsKeys.cancelAction"));
      expect(focused !== null && dialog?.contains(focused)).toBe(true);
    } finally {
      await surface.close();
    }
  });
});

describe("ops keys page — refusals", () => {
  test("create refusal renders localized primary copy plus the server detail", async () => {
    const surface = await mount((request) => {
      if (request.method === "POST") return json({ error: "ops_key_limit_reached" }, 409);
      return json({ keys: [KEY_B] });
    });
    try {
      const input = surface.container.querySelector("#ops-key-label") as DomElement | null;
      await surface.type(input, "sixth-key");
      await surface.submit(surface.container.querySelector("form"));

      const alert = surface.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(t("en", "admin.opsKeys.createFailed"));
      expect(alert?.textContent).toContain(
        t("en", "admin.refusalDetail", { detail: "ops_key_limit_reached" }),
      );
      expect(surface.container.querySelector('[data-slot="ops-key-secret"]')).toBeNull();
    } finally {
      await surface.close();
    }
  });

  test("a lost create response reloads the list and shows localized recovery guidance", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      let keys: unknown[] = [KEY_B];
      const surface = await mount((request) => {
        if (request.method === "POST") {
          keys = [KEY_A, ...keys];
          return new Response("not json", { status: 201 });
        }
        return json({ keys });
      }, locale);
      try {
        const input = surface.container.querySelector("#ops-key-label") as DomElement | null;
        await surface.type(input, KEY_A.label);
        await surface.submit(surface.container.querySelector("form"));
        await surface.settle();

        const alert = surface.container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain(t(locale, "admin.opsKeys.createFailed"));
        expect(surface.container.querySelector('[data-slot="ops-key-secret"]')).toBeNull();
        expect(surface.sent.filter((request) => request.method === "GET")).toHaveLength(2);
        const committedRow = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`);
        expect(committedRow?.textContent).toContain(KEY_A.label);
      } finally {
        await surface.close();
      }
    }
  });

  test("revoke refusal keeps the row and shows localized primary copy plus detail", async () => {
    const surface = await mount((request) => {
      if (request.method === "DELETE") return json({ error: "ops_key_not_found" }, 404);
      return json({ keys: [KEY_A] });
    });
    try {
      const activeRow = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
      await surface.click(surface.button(t("en", "admin.opsKeys.revokeAction"), activeRow ?? undefined));
      const dialog = surface.win.document.querySelector('[role="alertdialog"]');
      await surface.click(surface.button(t("en", "admin.opsKeys.confirmRevokeAction"), (dialog as DomElement | null) ?? undefined));
      await surface.settle();

      const alert = surface.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(t("en", "admin.opsKeys.revokeFailed"));
      expect(alert?.textContent).toContain(
        t("en", "admin.refusalDetail", { detail: "ops_key_not_found" }),
      );
      const rowAfter = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
      expect(rowAfter?.textContent).toContain(t("en", "admin.opsKeys.statusActive"));
      const buttonAfter = surface.button(t("en", "admin.opsKeys.revokeAction"), rowAfter ?? undefined);
      expect(buttonAfter?.hasAttribute("disabled")).toBe(false);
    } finally {
      await surface.close();
    }
  });

  test("a failed revoke after server-side revocation reloads Revoked state and keeps localized refusal", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      let keys: unknown[] = [KEY_A, KEY_B];
      const surface = await mount((request) => {
        if (request.method === "DELETE") {
          keys = [
            { ...KEY_A, revokedAt: "2026-12-22T10:00:00.000Z", revokedBy: "ops-other" },
            KEY_B,
          ];
          return json({ error: "ops_key_not_found" }, 404);
        }
        return json({ keys });
      }, locale);
      try {
        const activeRow = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
        await surface.click(surface.button(t(locale, "admin.opsKeys.revokeAction"), activeRow ?? undefined));
        const dialog = surface.win.document.querySelector('[role="alertdialog"]');
        await surface.click(
          surface.button(t(locale, "admin.opsKeys.confirmRevokeAction"), (dialog as DomElement | null) ?? undefined),
        );
        await surface.settle();

        const alert = surface.container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain(t(locale, "admin.opsKeys.revokeFailed"));
        expect(alert?.textContent).toContain(
          t(locale, "admin.refusalDetail", { detail: "ops_key_not_found" }),
        );
        const rowAfter = surface.container.querySelector(`tr[data-key-id="${KEY_A.id}"]`) as DomElement | null;
        expect(rowAfter?.textContent).toContain(t(locale, "admin.opsKeys.statusRevoked"));
        expect(rowAfter?.textContent).not.toContain(t(locale, "admin.opsKeys.statusActive"));
        expect(surface.button(t(locale, "admin.opsKeys.revokeAction"), rowAfter ?? undefined)).toBeNull();
        expect(surface.sent.filter((request) => request.method === "GET")).toHaveLength(2);
      } finally {
        await surface.close();
      }
    }
  });
});

describe("ops keys page — registration and locale parity", () => {
  test("is registered in ADMIN_PAGES", () => {
    const entry = ADMIN_PAGES.find((page) => page.id === "ops-keys");
    expect(entry).toEqual({ id: "ops-keys", labelKey: "admin.nav.opsKeys" });
  });

  test("every EN and ZH ops-key and nav key resolves to localized copy", () => {
    const enKeys = Object.keys(enAdmin.admin.opsKeys);
    const zhKeys = Object.keys(zhCNAdmin.admin.opsKeys);
    expect(zhKeys.sort()).toEqual(enKeys.sort());
    for (const key of enKeys) {
      const path = `admin.opsKeys.${key}` as DictionaryKey;
      for (const locale of ["en", "zh_CN"] as const) {
        const value = t(locale, path);
        expect(value, `${locale} ${path}`).not.toBe(path);
        expect(value.length).toBeGreaterThan(0);
      }
    }
    for (const locale of ["en", "zh_CN"] as const) {
      expect(t(locale, "admin.nav.opsKeys")).not.toBe("admin.nav.opsKeys");
      expect(t(locale, "admin.nav.opsKeys").length).toBeGreaterThan(0);
    }
    expect(t("zh_CN", "admin.opsKeys.generateAction")).not.toBe(t("en", "admin.opsKeys.generateAction"));
    expect(t("zh_CN", "admin.nav.opsKeys")).not.toBe(t("en", "admin.nav.opsKeys"));
  });
});
