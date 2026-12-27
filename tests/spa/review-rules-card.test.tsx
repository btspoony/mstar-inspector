import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Window } from "happy-dom";
import { t, type Locale } from "../../src/i18n";
import {
  ReviewRulesCard,
  type ReviewRulesValues,
} from "../../src/spa/pages/ReviewRulesCard";
import { installDom } from "./dom";

const WORKSPACE_URL = "/dashboard/ws_acme/api/settings/review-rules";
const TARGET_URL = "/dashboard/ws_acme/api/targets/tgt_1/review-rules";

type Call = { url: string; method: string; body: string };
type RuleField = "customRules" | "pathIgnoreGlobs" | "targetBranches" | "outputLanguage";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(
  handler?: (call: Call) => Response | Promise<Response | undefined> | undefined,
): { calls: Call[]; restore: () => void } {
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
    return json({}, 404);
  }) as unknown as typeof fetch;
  return {
    calls,
    restore: () => {
      globalThis.fetch = realFetch;
    },
  };
}

const emptyRules: ReviewRulesValues = {
  customRules: "",
  pathIgnoreGlobs: [],
  targetBranches: [],
  outputLanguage: "auto",
};

const workspaceRules = (overrides: Partial<ReviewRulesValues> = {}): ReviewRulesValues => ({
  customRules: "Keep functions small",
  pathIgnoreGlobs: ["dist/**", "vendor/**"],
  targetBranches: ["main", "release/**"],
  outputLanguage: "zh-CN",
  ...overrides,
});

function targetRules(input: {
  effective?: Partial<ReviewRulesValues>;
  defaults?: Partial<ReviewRulesValues>;
  overrides?: Partial<Record<RuleField, boolean>>;
} = {}) {
  return {
    target: {
      target_id: "tgt_1",
      workspace_id: "ws_acme",
      repo_owner: "acme",
      repo_name: "web",
    },
    effective: { ...emptyRules, ...input.effective },
    defaults: { ...emptyRules, ...input.defaults },
    overrides: {
      customRules: false,
      pathIgnoreGlobs: false,
      targetBranches: false,
      outputLanguage: false,
      ...input.overrides,
    },
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await act(async () => {});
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

async function changeSelect(
  win: Window,
  select: HTMLSelectElement | null,
  value: string,
): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(select, value);
    select?.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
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

const control = (
  container: Element,
  mode: "workspace" | "repository",
  name: string,
): HTMLTextAreaElement | HTMLSelectElement | null =>
  container.querySelector(`#review-rules-${mode}-${name}`) as
    | HTMLTextAreaElement
    | HTMLSelectElement
    | null;

const fieldWrap = (container: Element, field: string): Element | null =>
  container.querySelector(`[data-review-field="${field}"]`);

const badge = (container: Element, field: string): string | undefined =>
  fieldWrap(container, field)
    ?.querySelector('[data-slot="status-badge"]')
    ?.textContent?.trim() ?? undefined;

const fieldAlert = (container: Element, field: string): string | undefined =>
  fieldWrap(container, field)?.querySelector('[role="alert"]')?.textContent?.trim() ?? undefined;

const restoreButton = (container: Element, field: string): HTMLButtonElement | null =>
  (fieldWrap(container, field)?.querySelector("button") ?? null) as HTMLButtonElement | null;

const saveButton = (container: Element, locale: Locale = "en"): HTMLButtonElement | undefined =>
  [...container.querySelectorAll('button[type="submit"]')].find(
    (node) => node.textContent?.trim() === t(locale, "common.save"),
  ) as HTMLButtonElement | undefined;

async function mountCard(options: {
  locale?: Locale;
  mode?: "workspace" | "repository";
  targetId?: string;
  canManage?: boolean;
  onReload?: (options?: { background?: boolean }) => Promise<boolean>;
} = {}) {
  const {
    locale = "en",
    mode = "workspace",
    targetId,
    canManage = true,
    onReload,
  } = options;
  const path =
    mode === "workspace"
      ? "/dashboard/ws_acme/repos/all?tab=settings"
      : "/dashboard/ws_acme/repos/tgt_1?tab=settings";
  const { win, cleanup } = installDom(`http://localhost${path}`);
  const raw = win.document.createElement("div");
  win.document.body.appendChild(raw);
  const root = createRoot(raw as unknown as Element);
  const render = async (nextLocale: Locale): Promise<void> => {
    await act(async () => {
      root.render(
        createElement(ReviewRulesCard, {
          locale: nextLocale,
          mode,
          targetId,
          canManage,
          onReload,
        }),
      );
    });
    await flush();
  };
  await render(locale);
  return {
    win,
    container: raw as unknown as Element,
    rerender: render,
    async close() {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

describe("ReviewRulesCard", () => {
  test("workspace mode loads defaults, normalizes drafts, saves all fields, and reloads", async () => {
    const reloads: Array<{ background?: boolean } | undefined> = [];
    const initial = workspaceRules();
    const saved = workspaceRules({
      customRules: "Use British spelling",
      pathIgnoreGlobs: ["dist/**", "vendor/**", "tmp/"],
      targetBranches: ["main", "release/**", "feat/*"],
      outputLanguage: "ja",
    });
    const fetchStub = stubFetch((call) => {
      if (call.url === WORKSPACE_URL && call.method === "GET") return json(initial);
      if (call.url === WORKSPACE_URL && call.method === "PUT") return json(saved);
      return undefined;
    });
    const page = await mountCard({
      onReload: async (options) => {
        reloads.push(options);
        return true;
      },
    });
    try {
      expect(
        page.container
          .querySelector('[data-slot="review-rules-card"]')
          ?.getAttribute("data-mode"),
      ).toBe("workspace");
      expect(page.container.textContent).toContain(t("en", "reviewRules.heading"));
      expect(page.container.textContent).toContain(t("en", "reviewRules.descriptionWorkspace"));
      expect(page.container.textContent).toContain(
        t("en", "reviewRules.customRulesHint", { max: 4000 }),
      );
      expect(page.container.textContent).toContain(
        t("en", "reviewRules.pathIgnoreGlobsHint", { max: 50, maxLen: 200 }),
      );
      expect(page.container.textContent).toContain(
        t("en", "reviewRules.targetBranchesHint", { max: 30, maxLen: 120 }),
      );

      const customRules = control(page.container, "workspace", "custom-rules") as HTMLTextAreaElement;
      const globs = control(page.container, "workspace", "path-ignore-globs") as HTMLTextAreaElement;
      const branches = control(page.container, "workspace", "target-branches") as HTMLTextAreaElement;
      const language = control(page.container, "workspace", "output-language") as HTMLSelectElement;
      expect(customRules.value).toBe("Keep functions small");
      expect(globs.value).toBe("dist/**\nvendor/**");
      expect(branches.value).toBe("main\nrelease/**");
      expect(language.value).toBe("zh-CN");
      expect(saveButton(page.container)?.disabled).toBe(true);

      await typeTextarea(page.win, customRules, "Use British spelling");
      await typeTextarea(page.win, globs, "dist/**\nvendor/**\n./tmp/");
      await typeTextarea(page.win, branches, "main\nrelease/**\nfeat/*");
      await changeSelect(page.win, language, "ja");
      expect(saveButton(page.container)?.disabled).toBe(false);

      await submit(page.win, page.container.querySelector("form"));
      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([
        { url: WORKSPACE_URL, method: "PUT", body: JSON.stringify(saved) },
      ]);
      expect((control(page.container, "workspace", "custom-rules") as HTMLTextAreaElement).value).toBe(
        "Use British spelling",
      );
      expect(
        (control(page.container, "workspace", "path-ignore-globs") as HTMLTextAreaElement).value,
      ).toBe("dist/**\nvendor/**\ntmp/");
      expect(
        (control(page.container, "workspace", "target-branches") as HTMLTextAreaElement).value,
      ).toBe("main\nrelease/**\nfeat/*");
      expect(
        (control(page.container, "workspace", "output-language") as HTMLSelectElement).value,
      ).toBe("ja");
      expect(saveButton(page.container)?.disabled).toBe(true);
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(
        t("en", "reviewRules.saved"),
      );
      expect(reloads).toEqual([{ background: true }]);
      expect(page.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("repository mode loads effective values with per-field Inherited and Overridden badges", async () => {
    const fetchStub = stubFetch((call) =>
      call.url === TARGET_URL && call.method === "GET"
        ? json(
            targetRules({
              effective: {
                customRules: "Repository rules",
                pathIgnoreGlobs: ["generated/**"],
                targetBranches: ["main"],
                outputLanguage: "ja",
              },
              defaults: {
                customRules: "Workspace rules",
                pathIgnoreGlobs: [],
                targetBranches: [],
                outputLanguage: "auto",
              },
              overrides: {
                customRules: true,
                pathIgnoreGlobs: false,
                targetBranches: true,
                outputLanguage: false,
              },
            }),
          )
        : undefined,
    );
    const page = await mountCard({ mode: "repository", targetId: "tgt_1" });
    try {
      expect(fetchStub.calls.filter((call) => call.url === TARGET_URL)).toHaveLength(1);
      expect(page.container.textContent).toContain(t("en", "reviewRules.descriptionRepository"));
      expect(
        (control(page.container, "repository", "custom-rules") as HTMLTextAreaElement).value,
      ).toBe("Repository rules");
      expect(
        (control(page.container, "repository", "path-ignore-globs") as HTMLTextAreaElement).value,
      ).toBe("generated/**");
      expect(
        (control(page.container, "repository", "target-branches") as HTMLTextAreaElement).value,
      ).toBe("main");
      expect(
        (control(page.container, "repository", "output-language") as HTMLSelectElement).value,
      ).toBe("ja");
      expect(badge(page.container, "customRules")).toBe(t("en", "reviewRules.overriddenBadge"));
      expect(badge(page.container, "pathIgnoreGlobs")).toBe(t("en", "reviewRules.inheritedBadge"));
      expect(badge(page.container, "targetBranches")).toBe(t("en", "reviewRules.overriddenBadge"));
      expect(badge(page.container, "outputLanguage")).toBe(t("en", "reviewRules.inheritedBadge"));
      expect(restoreButton(page.container, "customRules")).not.toBeNull();
      expect(restoreButton(page.container, "pathIgnoreGlobs")).toBeNull();
      expect(restoreButton(page.container, "targetBranches")).not.toBeNull();
      expect(restoreButton(page.container, "outputLanguage")).toBeNull();
      expect(saveButton(page.container)?.disabled).toBe(true);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("repository save sends only changed fields and turns edited inherited fields into overrides", async () => {
    const initial = targetRules({
      effective: {
        customRules: "Repository rules",
        pathIgnoreGlobs: ["generated/**"],
        targetBranches: ["main"],
        outputLanguage: "ja",
      },
      defaults: {
        customRules: "Workspace rules",
        pathIgnoreGlobs: [],
        targetBranches: [],
        outputLanguage: "auto",
      },
      overrides: { customRules: true, pathIgnoreGlobs: false, targetBranches: true },
    });
    const updated = targetRules({
      effective: {
        customRules: "Repository rules",
        pathIgnoreGlobs: ["docs/**"],
        targetBranches: ["main"],
        outputLanguage: "ja",
      },
      defaults: initial.defaults,
      overrides: { customRules: true, pathIgnoreGlobs: true, targetBranches: true },
    });
    const fetchStub = stubFetch((call) => {
      if (call.url === TARGET_URL && call.method === "GET") return json(initial);
      if (call.url === TARGET_URL && call.method === "PUT") return json(updated);
      return undefined;
    });
    const page = await mountCard({ mode: "repository", targetId: "tgt_1" });
    try {
      await typeTextarea(
        page.win,
        control(page.container, "repository", "path-ignore-globs") as HTMLTextAreaElement,
        "docs/**",
      );
      expect(saveButton(page.container)?.disabled).toBe(false);
      await submit(page.win, page.container.querySelector("form"));
      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([
        { url: TARGET_URL, method: "PUT", body: JSON.stringify({ pathIgnoreGlobs: ["docs/**"] }) },
      ]);
      expect(badge(page.container, "pathIgnoreGlobs")).toBe(t("en", "reviewRules.overriddenBadge"));
      expect(restoreButton(page.container, "pathIgnoreGlobs")).not.toBeNull();
      expect(
        (control(page.container, "repository", "path-ignore-globs") as HTMLTextAreaElement).value,
      ).toBe("docs/**");
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(
        t("en", "reviewRules.saved"),
      );
      expect(saveButton(page.container)?.disabled).toBe(true);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("repository save preserves newer draft edits made while busy and keeps inputs disabled", async () => {
    const initial = targetRules({
      effective: { customRules: "Repo rules", pathIgnoreGlobs: ["generated/**"] },
      defaults: { customRules: "Workspace rules" },
      overrides: { customRules: true },
    });
    const saved = targetRules({
      effective: { customRules: "Saved rules", pathIgnoreGlobs: ["generated/**"] },
      defaults: initial.defaults,
      overrides: { customRules: true },
    });
    const { promise: putResponse, resolve: resolvePut } = Promise.withResolvers<Response>();
    const fetchStub = stubFetch((call) => {
      if (call.url === TARGET_URL && call.method === "GET") return json(initial);
      if (call.url === TARGET_URL && call.method === "PUT") return putResponse;
      return undefined;
    });
    const page = await mountCard({ mode: "repository", targetId: "tgt_1" });
    try {
      const customRules = control(page.container, "repository", "custom-rules") as HTMLTextAreaElement;
      const globs = control(page.container, "repository", "path-ignore-globs") as HTMLTextAreaElement;
      await typeTextarea(page.win, customRules, "Saved rules");
      await submit(page.win, page.container.querySelector("form"));
      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([
        { url: TARGET_URL, method: "PUT", body: JSON.stringify({ customRules: "Saved rules" }) },
      ]);
      expect(customRules.disabled).toBe(true);
      expect(globs.disabled).toBe(true);

      await typeTextarea(page.win, globs, "docs/**");
      expect(globs.value).toBe("docs/**");

      await act(async () => {
        resolvePut(json(saved));
      });
      await flush();

      expect(
        (control(page.container, "repository", "path-ignore-globs") as HTMLTextAreaElement).value,
      ).toBe("docs/**");
      expect(
        (control(page.container, "repository", "custom-rules") as HTMLTextAreaElement).value,
      ).toBe("Saved rules");
      expect(globs.disabled).toBe(false);
      expect(saveButton(page.container)?.disabled).toBe(false);
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(
        t("en", "reviewRules.saved"),
      );
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("per-field restore sends null, reports errors, and returns the field to inherited", async () => {
    const initial = targetRules({
      effective: {
        customRules: "Repository rules",
        pathIgnoreGlobs: ["generated/**"],
        targetBranches: ["main"],
        outputLanguage: "ja",
      },
      defaults: {
        customRules: "Workspace rules",
        pathIgnoreGlobs: [],
        targetBranches: [],
        outputLanguage: "auto",
      },
      overrides: { customRules: true, pathIgnoreGlobs: false, targetBranches: true },
    });
    const restored = targetRules({
      effective: {
        customRules: "Repository rules",
        pathIgnoreGlobs: ["generated/**"],
        targetBranches: [],
        outputLanguage: "ja",
      },
      defaults: initial.defaults,
      overrides: { customRules: true, pathIgnoreGlobs: false, targetBranches: false },
    });
    let fail = true;
    const fetchStub = stubFetch((call) => {
      if (call.url === TARGET_URL && call.method === "GET") return json(initial);
      if (call.url === TARGET_URL && call.method === "PUT") {
        return fail ? json({}, 500) : json(restored);
      }
      return undefined;
    });
    const page = await mountCard({ mode: "repository", targetId: "tgt_1" });
    try {
      const button = restoreButton(page.container, "targetBranches");
      expect(button?.textContent?.trim()).toBe(t("en", "reviewRules.restoreAction"));
      expect(button?.getAttribute("aria-label")).toBe(
        t("en", "reviewRules.restoreFieldAria", { field: t("en", "reviewRules.targetBranchesLabel") }),
      );
      await click(page.win, button);
      expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "reviewRules.restoreFailed"),
      );
      expect(badge(page.container, "targetBranches")).toBe(t("en", "reviewRules.overriddenBadge"));

      fail = false;
      await click(page.win, restoreButton(page.container, "targetBranches"));
      const puts = fetchStub.calls.filter((call) => call.method === "PUT");
      expect(puts).toEqual([
        { url: TARGET_URL, method: "PUT", body: JSON.stringify({ targetBranches: null }) },
        { url: TARGET_URL, method: "PUT", body: JSON.stringify({ targetBranches: null }) },
      ]);
      expect(page.container.querySelector('[role="alert"]')).toBeNull();
      expect(badge(page.container, "targetBranches")).toBe(t("en", "reviewRules.inheritedBadge"));
      expect(
        (control(page.container, "repository", "target-branches") as HTMLTextAreaElement).value,
      ).toBe("");
      expect(restoreButton(page.container, "targetBranches")).toBeNull();
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(
        t("en", "reviewRules.restored"),
      );
      expect(saveButton(page.container)?.disabled).toBe(true);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("malformed load surfaces a retryable alert and recovers on retry", async () => {
    let mode: "malformed" | "ok" = "malformed";
    const fetchStub = stubFetch((call) => {
      if (call.url === WORKSPACE_URL && call.method === "GET") {
        return mode === "malformed" ? json({ grants: [] }) : json(workspaceRules());
      }
      return undefined;
    });
    const page = await mountCard();
    try {
      expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "reviewRules.loadFailed"),
      );
      expect(page.container.querySelector("textarea")).toBeNull();
      const retry = [...page.container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === t("en", "reviewRules.retry"),
      );
      expect(retry).toBeDefined();
      mode = "ok";
      await click(page.win, retry);
      expect(page.container.querySelector('[role="alert"]')).toBeNull();
      expect(
        (control(page.container, "workspace", "custom-rules") as HTMLTextAreaElement).value,
      ).toBe("Keep functions small");
      expect(
        fetchStub.calls.filter((call) => call.url === WORKSPACE_URL && call.method === "GET"),
      ).toHaveLength(2);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("save errors surface the server message then the localized fallback without losing the draft", async () => {
    let reply: () => Response = () => json({ error: "customRules contains a forbidden tag" }, 400);
    const fetchStub = stubFetch((call) => {
      if (call.url === WORKSPACE_URL && call.method === "GET") return json(workspaceRules());
      if (call.url === WORKSPACE_URL && call.method === "PUT") return reply();
      return undefined;
    });
    const page = await mountCard();
    try {
      const customRules = control(page.container, "workspace", "custom-rules") as HTMLTextAreaElement;
      await typeTextarea(page.win, customRules, "Draft rules");
      await submit(page.win, page.container.querySelector("form"));
      expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
        "customRules contains a forbidden tag",
      );
      expect(customRules.value).toBe("Draft rules");
      expect(page.container.querySelector('[role="status"]')).toBeNull();

      reply = () => json({}, 500);
      await submit(page.win, page.container.querySelector("form"));
      expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "reviewRules.saveFailed"),
      );
      expect(customRules.value).toBe("Draft rules");
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("client-side validation enforces bounds for custom rules, globs, and branches", async () => {
    const fetchStub = stubFetch((call) =>
      call.url === WORKSPACE_URL && call.method === "GET" ? json(emptyRules) : undefined,
    );
    const page = await mountCard();
    try {
      const customRules = control(page.container, "workspace", "custom-rules") as HTMLTextAreaElement;
      const globs = control(page.container, "workspace", "path-ignore-globs") as HTMLTextAreaElement;
      const branches = control(page.container, "workspace", "target-branches") as HTMLTextAreaElement;

      await typeTextarea(page.win, customRules, "a".repeat(4001));
      expect(fieldAlert(page.container, "customRules")).toBe(
        t("en", "reviewRules.customRulesInvalid", { max: 4000 }),
      );
      expect(customRules.getAttribute("aria-invalid")).toBe("true");
      expect(saveButton(page.container)?.disabled).toBe(true);
      await typeTextarea(page.win, customRules, "ok");
      expect(fieldAlert(page.container, "customRules")).toBeUndefined();

      await typeTextarea(
        page.win,
        globs,
        Array.from({ length: 51 }, (_, index) => `dir${index}/**`).join("\n"),
      );
      expect(fieldAlert(page.container, "pathIgnoreGlobs")).toBe(
        t("en", "reviewRules.pathIgnoreGlobsTooMany", { max: 50 }),
      );
      expect(saveButton(page.container)?.disabled).toBe(true);
      await typeTextarea(page.win, globs, "a".repeat(201));
      expect(fieldAlert(page.container, "pathIgnoreGlobs")).toBe(
        t("en", "reviewRules.pathIgnoreGlobsInvalid", { maxLen: 200 }),
      );
      await typeTextarea(page.win, globs, "dist/**");
      expect(fieldAlert(page.container, "pathIgnoreGlobs")).toBeUndefined();

      await typeTextarea(
        page.win,
        branches,
        Array.from({ length: 31 }, (_, index) => `branch-${index}`).join("\n"),
      );
      expect(fieldAlert(page.container, "targetBranches")).toBe(
        t("en", "reviewRules.targetBranchesTooMany", { max: 30 }),
      );
      await typeTextarea(page.win, branches, "a".repeat(121));
      expect(fieldAlert(page.container, "targetBranches")).toBe(
        t("en", "reviewRules.targetBranchesInvalid", { maxLen: 120 }),
      );
      expect(saveButton(page.container)?.disabled).toBe(true);
      await typeTextarea(page.win, branches, "main");
      expect(fieldAlert(page.container, "targetBranches")).toBeUndefined();
      expect(saveButton(page.container)?.disabled).toBe(false);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("read-only members issue no fetch and see only the read-only notice in both modes", async () => {
    const fetchStub = stubFetch(
      () => json({ error: "forbidden" }, 403),
    );
    const expectReadOnlyNoticeOnly = (container: Element, mode: "workspace" | "repository"): void => {
      expect(
        container.querySelector('[data-slot="review-rules-card"]')?.getAttribute("data-mode"),
      ).toBe(mode);
      expect(container.textContent).toContain(t("en", "reviewRules.readOnlyNotice"));
      expect(container.textContent).not.toContain(t("en", "reviewRules.loading"));
      expect(container.textContent).not.toContain(t("en", "reviewRules.loadFailed"));
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(
        [...container.querySelectorAll("button")].some(
          (node) => node.textContent?.trim() === t("en", "reviewRules.retry"),
        ),
      ).toBe(false);
    };

    const workspacePage = await mountCard({ mode: "workspace", canManage: false });
    try {
      expectReadOnlyNoticeOnly(workspacePage.container, "workspace");
    } finally {
      await workspacePage.close();
    }

    const repositoryPage = await mountCard({
      mode: "repository",
      targetId: "tgt_1",
      canManage: false,
    });
    try {
      expectReadOnlyNoticeOnly(repositoryPage.container, "repository");
    } finally {
      await repositoryPage.close();
      fetchStub.restore();
    }
    expect(fetchStub.calls).toEqual([]);
  });

  test("renders localized EN and ZH copy and keeps the draft when the locale changes", async () => {
    const fetchStub = stubFetch((call) => {
      if (call.url === WORKSPACE_URL && call.method === "GET") return json(workspaceRules());
      if (call.url === TARGET_URL && call.method === "GET") {
        return json(
          targetRules({
            effective: { customRules: "Repository rules", targetBranches: ["main"] },
            overrides: { customRules: true, targetBranches: true },
          }),
        );
      }
      return undefined;
    });
    const page = await mountCard({ locale: "en" });
    try {
      const initialReads = fetchStub.calls.filter(
        (call) => call.url === WORKSPACE_URL && call.method === "GET",
      ).length;
      await typeTextarea(
        page.win,
        control(page.container, "workspace", "custom-rules") as HTMLTextAreaElement,
        "Unsaved draft",
      );
      await page.rerender("zh_CN");
      expect(
        fetchStub.calls.filter((call) => call.url === WORKSPACE_URL && call.method === "GET"),
      ).toHaveLength(initialReads);
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.heading"));
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.descriptionWorkspace"));
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.customRulesLabel"));
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.pathIgnoreGlobsLabel"));
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.targetBranchesLabel"));
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.outputLanguageLabel"));
      expect(page.container.textContent).toContain(
        t("zh_CN", "reviewRules.customRulesHint", { max: 4000 }),
      );
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.languageAuto"));
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.languageZhCN"));
      expect(
        (control(page.container, "workspace", "custom-rules") as HTMLTextAreaElement).value,
      ).toBe("Unsaved draft");
      expect(saveButton(page.container, "zh_CN")?.disabled).toBe(false);
    } finally {
      await page.close();
    }

    const repositoryPage = await mountCard({
      locale: "zh_CN",
      mode: "repository",
      targetId: "tgt_1",
    });
    try {
      expect(repositoryPage.container.textContent).toContain(
        t("zh_CN", "reviewRules.descriptionRepository"),
      );
      expect(badge(repositoryPage.container, "customRules")).toBe(
        t("zh_CN", "reviewRules.overriddenBadge"),
      );
      expect(badge(repositoryPage.container, "pathIgnoreGlobs")).toBe(
        t("zh_CN", "reviewRules.inheritedBadge"),
      );
      expect(restoreButton(repositoryPage.container, "customRules")?.textContent?.trim()).toBe(
        t("zh_CN", "reviewRules.restoreAction"),
      );
    } finally {
      await repositoryPage.close();
      fetchStub.restore();
    }
  });
});
