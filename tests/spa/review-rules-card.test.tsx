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

const FIELD_NAME: Record<RuleField, string> = {
  customRules: "custom-rules",
  pathIgnoreGlobs: "path-ignore-globs",
  targetBranches: "target-branches",
  outputLanguage: "output-language",
};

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

async function typeCombobox(
  win: Window,
  input: HTMLInputElement | null,
  value: string,
): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    input?.focus();
    input?.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }) as unknown as Event);
    setValue?.call(input, value);
    input?.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  await flush();
}

async function keyCombobox(win: Window, input: HTMLInputElement | null, key: string): Promise<void> {
  await act(async () => {
    input?.dispatchEvent(
      new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event,
    );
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
): HTMLTextAreaElement | HTMLInputElement | null =>
  container.querySelector(`#review-rules-${mode}-${name}`) as
    | HTMLTextAreaElement
    | HTMLInputElement
    | null;

const fieldWrap = (container: Element, field: RuleField): Element | null =>
  container.querySelector(`[data-review-field="${field}"]`);

const fieldValue = (
  container: Element,
  mode: "workspace" | "repository",
  field: RuleField,
): HTMLTextAreaElement | HTMLInputElement | null =>
  control(container, mode, FIELD_NAME[field]);

const badge = (container: Element, field: RuleField): string | undefined =>
  fieldWrap(container, field)
    ?.querySelector('[data-slot="status-badge"]')
    ?.textContent?.trim() ?? undefined;

const fieldAlert = (container: Element, field: RuleField): string | undefined =>
  fieldWrap(container, field)?.querySelector('[role="alert"]')?.textContent?.trim() ?? undefined;

const summaryText = (container: Element, field: RuleField): string =>
  fieldWrap(container, field)?.querySelector('[data-slot="settings-row-value"]')?.textContent ?? "";

const editButton = (container: Element, field: RuleField): Element | null =>
  fieldWrap(container, field)?.querySelector('[data-slot="settings-row-edit"]') ?? null;

const restoreButton = (container: Element, field: RuleField): HTMLButtonElement | null =>
  (fieldWrap(container, field)?.querySelector('[data-slot="settings-row-restore"]') ?? null) as HTMLButtonElement | null;

const fieldSaveButton = (
  container: Element,
  field: RuleField,
  locale: Locale = "en",
): HTMLButtonElement | undefined =>
  [...(fieldWrap(container, field)?.querySelectorAll("button") ?? [])].find(
    (node) => node.textContent?.trim() === t(locale, "common.save"),
  ) as HTMLButtonElement | undefined;

async function openField(
  win: Window,
  container: Element,
  field: RuleField,
): Promise<HTMLTextAreaElement | HTMLInputElement> {
  await click(win, editButton(container, field));
  const mode = container.querySelector('[data-slot="review-rules-card"]')?.getAttribute("data-mode");
  const controlNode = fieldValue(container, mode === "repository" ? "repository" : "workspace", field);
  if (controlNode === null) throw new Error(`editor for ${field} did not open`);
  return controlNode;
}

async function saveField(win: Window, container: Element, field: RuleField): Promise<void> {
  await click(win, fieldSaveButton(container, field));
}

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
  test("four fields render as summary SettingsRows with no flat inputs and expand inline editors", async () => {
    const fetchStub = stubFetch((call) =>
      call.url === WORKSPACE_URL && call.method === "GET"
        ? json(workspaceRules({ customRules: "Keep functions small\nPrefer pure helpers" }))
        : undefined,
    );
    const page = await mountCard();
    try {
      expect(page.container.querySelectorAll('[data-slot="review-rules-card"] [data-slot="settings-row"]')).toHaveLength(4);
      expect(page.container.querySelector("textarea")).toBeNull();
      expect(page.container.querySelector("select")).toBeNull();
      expect(page.container.querySelector('input:not([type="hidden"])')).toBeNull();

      expect(summaryText(page.container, "customRules")).toContain("Keep functions small");
      expect(summaryText(page.container, "customRules")).not.toContain("Prefer pure helpers");
      expect(summaryText(page.container, "pathIgnoreGlobs")).toContain("dist/**");
      expect(summaryText(page.container, "targetBranches")).toContain("main");
      expect(summaryText(page.container, "outputLanguage")).toBe(t("en", "reviewRules.languageZhCN"));

      for (const field of ["customRules", "pathIgnoreGlobs", "targetBranches", "outputLanguage"] as const) {
        const opened = await openField(page.win, page.container, field);
        expect(opened.value).not.toBeUndefined();
        const editorBox = fieldWrap(page.container, field)?.querySelector('[data-slot="settings-row-editor"]');
        expect(editorBox?.className).toContain("bg-(--surface-recessed)");
        expect(fieldSaveButton(page.container, field)?.disabled).toBe(true);
        await click(page.win, editButton(page.container, field));
      }
      expect(page.container.querySelector("textarea")).toBeNull();
      expect(page.container.querySelector("select")).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("workspace mode edits and saves fields via the existing PUT API and reloads", async () => {
    const reloads: Array<{ background?: boolean } | undefined> = [];
    const initial = workspaceRules();
    let stored = initial;
    const fetchStub = stubFetch((call) => {
      if (call.url === WORKSPACE_URL && call.method === "GET") return json(stored);
      if (call.url === WORKSPACE_URL && call.method === "PUT") {
        const patch = JSON.parse(call.body) as Partial<ReviewRulesValues>;
        stored = { ...stored, ...patch };
        if (Array.isArray(stored.pathIgnoreGlobs)) {
          stored = {
            ...stored,
            pathIgnoreGlobs: stored.pathIgnoreGlobs.map((glob) => glob.replace(/^\.\//, "")),
          };
        }
        return json(stored);
      }
      return undefined;
    });
    const page = await mountCard({
      onReload: async (options) => {
        reloads.push(options);
        return true;
      },
    });
    try {
      const customRules = (await openField(page.win, page.container, "customRules")) as HTMLTextAreaElement;
      expect(customRules.value).toBe("Keep functions small");
      expect(page.container.textContent).toContain(
        t("en", "reviewRules.customRulesHint", { max: 4000 }),
      );
      await typeTextarea(page.win, customRules, "Use British spelling");
      expect(fieldSaveButton(page.container, "customRules")?.disabled).toBe(false);
      await saveField(page.win, page.container, "customRules");
      expect(fieldValue(page.container, "workspace", "customRules")).toBeNull();
      expect(summaryText(page.container, "customRules")).toContain("Use British spelling");
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(t("en", "reviewRules.saved"));

      const globs = (await openField(page.win, page.container, "pathIgnoreGlobs")) as HTMLTextAreaElement;
      await typeTextarea(page.win, globs, "dist/**\nvendor/**\n./tmp/");
      await saveField(page.win, page.container, "pathIgnoreGlobs");
      expect(summaryText(page.container, "pathIgnoreGlobs")).toContain("tmp/");

      const branches = (await openField(page.win, page.container, "targetBranches")) as HTMLTextAreaElement;
      await typeTextarea(page.win, branches, "main\nrelease/**\nfeat/*");
      await saveField(page.win, page.container, "targetBranches");
      expect(summaryText(page.container, "targetBranches")).toContain("feat/*");

      const language = (await openField(page.win, page.container, "outputLanguage")) as HTMLInputElement;
      expect(language.getAttribute("role")).toBe("combobox");
      await typeCombobox(page.win, language, t("en", "reviewRules.languageJa"));
      expect(
        [...page.container.querySelectorAll('[data-review-field="outputLanguage"] [role="option"]')].map(
          (node) => node.textContent,
        ),
      ).toEqual([t("en", "reviewRules.languageJa")]);
      await keyCombobox(page.win, language, "ArrowDown");
      await keyCombobox(page.win, language, "Enter");
      await saveField(page.win, page.container, "outputLanguage");
      expect(summaryText(page.container, "outputLanguage")).toBe(t("en", "reviewRules.languageJa"));

      const puts = fetchStub.calls.filter((call) => call.method === "PUT").map((call) => JSON.parse(call.body));
      expect(puts).toEqual([
        { customRules: "Use British spelling" },
        { pathIgnoreGlobs: ["dist/**", "vendor/**", "tmp/"] },
        { targetBranches: ["main", "release/**", "feat/*"] },
        { outputLanguage: "ja" },
      ]);
      expect(reloads).toEqual([
        { background: true },
        { background: true },
        { background: true },
        { background: true },
      ]);
      expect(page.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("repository mode shows Inherited/Overridden badges and restore buttons only on overrides, with summary values", async () => {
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
      expect(page.container.querySelector("textarea")).toBeNull();
      expect(page.container.querySelector("select")).toBeNull();
      expect(summaryText(page.container, "customRules")).toContain("Repository rules");
      expect(summaryText(page.container, "pathIgnoreGlobs")).toContain("generated/**");
      expect(summaryText(page.container, "targetBranches")).toContain("main");
      expect(summaryText(page.container, "outputLanguage")).toBe(t("en", "reviewRules.languageJa"));
      expect(badge(page.container, "customRules")).toBe(t("en", "reviewRules.overriddenBadge"));
      expect(badge(page.container, "pathIgnoreGlobs")).toBe(t("en", "reviewRules.inheritedBadge"));
      expect(badge(page.container, "targetBranches")).toBe(t("en", "reviewRules.overriddenBadge"));
      expect(badge(page.container, "outputLanguage")).toBe(t("en", "reviewRules.inheritedBadge"));
      expect(restoreButton(page.container, "customRules")).not.toBeNull();
      expect(restoreButton(page.container, "pathIgnoreGlobs")).toBeNull();
      expect(restoreButton(page.container, "targetBranches")).not.toBeNull();
      expect(restoreButton(page.container, "outputLanguage")).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("output language combobox override saves and restores in repository mode", async () => {
    let lang: ReviewRulesValues["outputLanguage"] = "auto";
    let overridden = false;
    const fetchStub = stubFetch((call) => {
      if (call.url !== TARGET_URL) return undefined;
      if (call.method === "PUT") {
        const body = JSON.parse(call.body) as { outputLanguage?: string | null };
        if (body.outputLanguage === null || body.outputLanguage === undefined) {
          lang = "auto";
          overridden = false;
        } else {
          lang = body.outputLanguage as ReviewRulesValues["outputLanguage"];
          overridden = true;
        }
      }
      return json(
        targetRules({
          effective: { outputLanguage: lang },
          defaults: { outputLanguage: "auto" },
          overrides: { outputLanguage: overridden },
        }),
      );
    });
    const page = await mountCard({ mode: "repository", targetId: "tgt_1" });
    try {
      expect(badge(page.container, "outputLanguage")).toBe(t("en", "reviewRules.inheritedBadge"));
      const input = (await openField(page.win, page.container, "outputLanguage")) as HTMLInputElement;
      expect(input.tagName).toBe("INPUT");
      expect(input.getAttribute("role")).toBe("combobox");
      await typeCombobox(page.win, input, t("en", "reviewRules.languageDe"));
      await keyCombobox(page.win, input, "ArrowDown");
      await keyCombobox(page.win, input, "Enter");
      await saveField(page.win, page.container, "outputLanguage");
      expect(badge(page.container, "outputLanguage")).toBe(t("en", "reviewRules.overriddenBadge"));
      expect(summaryText(page.container, "outputLanguage")).toBe(t("en", "reviewRules.languageDe"));
      expect(restoreButton(page.container, "outputLanguage")).not.toBeNull();

      await click(page.win, restoreButton(page.container, "outputLanguage"));
      expect(fetchStub.calls.filter((call) => call.method === "PUT").map((call) => JSON.parse(call.body))).toEqual([
        { outputLanguage: "de" },
        { outputLanguage: null },
      ]);
      expect(badge(page.container, "outputLanguage")).toBe(t("en", "reviewRules.inheritedBadge"));
      expect(summaryText(page.container, "outputLanguage")).toBe(t("en", "reviewRules.languageAuto"));
      expect(restoreButton(page.container, "outputLanguage")).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("repository inline save sends only the edited field and turns an inherited field into an override", async () => {
    const initial = targetRules({
      effective: { customRules: "Repository rules", pathIgnoreGlobs: ["generated/**"] },
      defaults: { customRules: "Workspace rules", pathIgnoreGlobs: [] },
      overrides: { customRules: true, pathIgnoreGlobs: false },
    });
    const updated = targetRules({
      effective: { customRules: "Repository rules", pathIgnoreGlobs: ["docs/**"] },
      defaults: initial.defaults,
      overrides: { customRules: true, pathIgnoreGlobs: true },
    });
    const fetchStub = stubFetch((call) => {
      if (call.url === TARGET_URL && call.method === "GET") return json(initial);
      if (call.url === TARGET_URL && call.method === "PUT") return json(updated);
      return undefined;
    });
    const page = await mountCard({ mode: "repository", targetId: "tgt_1" });
    try {
      const globs = (await openField(page.win, page.container, "pathIgnoreGlobs")) as HTMLTextAreaElement;
      expect(globs.value).toBe("generated/**");
      await typeTextarea(page.win, globs, "docs/**");
      expect(fieldSaveButton(page.container, "pathIgnoreGlobs")?.disabled).toBe(false);
      await saveField(page.win, page.container, "pathIgnoreGlobs");
      expect(fetchStub.calls.filter((call) => call.method === "PUT")).toEqual([
        { url: TARGET_URL, method: "PUT", body: JSON.stringify({ pathIgnoreGlobs: ["docs/**"] }) },
      ]);
      expect(badge(page.container, "pathIgnoreGlobs")).toBe(t("en", "reviewRules.overriddenBadge"));
      expect(restoreButton(page.container, "pathIgnoreGlobs")).not.toBeNull();
      expect(summaryText(page.container, "pathIgnoreGlobs")).toContain("docs/**");
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(t("en", "reviewRules.saved"));
      expect(fieldValue(page.container, "repository", "pathIgnoreGlobs")).toBeNull();
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("repository save preserves newer edits in another open row while the saving row stays disabled", async () => {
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
      const customRules = (await openField(page.win, page.container, "customRules")) as HTMLTextAreaElement;
      const globs = (await openField(page.win, page.container, "pathIgnoreGlobs")) as HTMLTextAreaElement;
      await typeTextarea(page.win, customRules, "Saved rules");
      await act(async () => {
        customRules.closest("form")?.dispatchEvent(
          new page.win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event,
        );
      });
      await flush();
      expect(customRules.disabled).toBe(true);
      expect(globs.disabled).toBe(false);

      await typeTextarea(page.win, globs, "docs/**");
      await act(async () => {
        resolvePut(json(saved));
      });
      await flush();

      expect(fieldValue(page.container, "repository", "customRules")).toBeNull();
      expect(summaryText(page.container, "customRules")).toContain("Saved rules");
      expect((fieldValue(page.container, "repository", "pathIgnoreGlobs") as HTMLTextAreaElement).value).toBe("docs/**");
      expect(globs.disabled).toBe(false);
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(t("en", "reviewRules.saved"));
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
      const button = restoreButton(page.container, "targetBranches")!;
      expect(button.textContent?.trim()).toBe(t("en", "reviewRules.restoreAction"));
      expect(button.getAttribute("aria-label")).toBe(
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
      expect(restoreButton(page.container, "targetBranches")).toBeNull();
      expect(page.container.querySelector('[role="status"]')?.textContent).toBe(t("en", "reviewRules.restored"));
      const reopened = (await openField(page.win, page.container, "targetBranches")) as HTMLTextAreaElement;
      expect(reopened.value).toBe("");
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("malformed load surfaces a retryable alert and recovers on retry", async () => {
    let state: "malformed" | "ok" = "malformed";
    const fetchStub = stubFetch((call) => {
      if (call.url === WORKSPACE_URL && call.method === "GET") {
        return state === "malformed" ? json({ grants: [] }) : json(workspaceRules());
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
      state = "ok";
      await click(page.win, retry);
      expect(page.container.querySelector('[role="alert"]')).toBeNull();
      expect(summaryText(page.container, "customRules")).toContain("Keep functions small");
      expect(
        fetchStub.calls.filter((call) => call.url === WORKSPACE_URL && call.method === "GET"),
      ).toHaveLength(2);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("save errors surface inside the open editor without losing the draft", async () => {
    let reply: () => Response = () => json({ error: "customRules contains a forbidden tag" }, 400);
    const fetchStub = stubFetch((call) => {
      if (call.url === WORKSPACE_URL && call.method === "GET") return json(workspaceRules());
      if (call.url === WORKSPACE_URL && call.method === "PUT") return reply();
      return undefined;
    });
    const page = await mountCard();
    try {
      const customRules = (await openField(page.win, page.container, "customRules")) as HTMLTextAreaElement;
      await typeTextarea(page.win, customRules, "Draft rules");
      await saveField(page.win, page.container, "customRules");
      const alert = fieldWrap(page.container, "customRules")?.querySelector('[data-slot="settings-row-editor"] [role="alert"]');
      expect(alert?.textContent).toBe("customRules contains a forbidden tag");
      expect(customRules.value).toBe("Draft rules");
      expect(page.container.querySelector('[role="status"]')).toBeNull();

      reply = () => json({}, 500);
      await saveField(page.win, page.container, "customRules");
      expect(fieldWrap(page.container, "customRules")?.querySelector('[role="alert"]')?.textContent).toBe(
        t("en", "reviewRules.saveFailed"),
      );
      expect(customRules.value).toBe("Draft rules");
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("client-side validation enforces bounds inside inline editors", async () => {
    const fetchStub = stubFetch((call) =>
      call.url === WORKSPACE_URL && call.method === "GET" ? json(emptyRules) : undefined,
    );
    const page = await mountCard();
    try {
      const customRules = (await openField(page.win, page.container, "customRules")) as HTMLTextAreaElement;
      await typeTextarea(page.win, customRules, "a".repeat(4001));
      expect(fieldAlert(page.container, "customRules")).toBe(
        t("en", "reviewRules.customRulesInvalid", { max: 4000 }),
      );
      expect(customRules.getAttribute("aria-invalid")).toBe("true");
      expect(fieldSaveButton(page.container, "customRules")?.disabled).toBe(true);
      await typeTextarea(page.win, customRules, "ok");
      expect(fieldAlert(page.container, "customRules")).toBeUndefined();

      const globs = (await openField(page.win, page.container, "pathIgnoreGlobs")) as HTMLTextAreaElement;
      await typeTextarea(
        page.win,
        globs,
        Array.from({ length: 51 }, (_, index) => `dir${index}/**`).join("\n"),
      );
      expect(fieldAlert(page.container, "pathIgnoreGlobs")).toBe(
        t("en", "reviewRules.pathIgnoreGlobsTooMany", { max: 50 }),
      );
      expect(fieldSaveButton(page.container, "pathIgnoreGlobs")?.disabled).toBe(true);
      await typeTextarea(page.win, globs, "a".repeat(201));
      expect(fieldAlert(page.container, "pathIgnoreGlobs")).toBe(
        t("en", "reviewRules.pathIgnoreGlobsInvalid", { maxLen: 200 }),
      );
      await typeTextarea(page.win, globs, "dist/**");
      expect(fieldAlert(page.container, "pathIgnoreGlobs")).toBeUndefined();

      const branches = (await openField(page.win, page.container, "targetBranches")) as HTMLTextAreaElement;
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
      expect(fieldSaveButton(page.container, "targetBranches")?.disabled).toBe(true);
      await typeTextarea(page.win, branches, "main");
      expect(fieldAlert(page.container, "targetBranches")).toBeUndefined();
      expect(fieldSaveButton(page.container, "targetBranches")?.disabled).toBe(false);
    } finally {
      await page.close();
      fetchStub.restore();
    }
  });

  test("read-only members issue no fetch and see only the read-only notice in both modes", async () => {
    const fetchStub = stubFetch(() => json({ error: "forbidden" }, 403));
    const expectReadOnlyNoticeOnly = (container: Element, mode: "workspace" | "repository"): void => {
      expect(container.querySelector('[data-slot="review-rules-card"]')?.getAttribute("data-mode")).toBe(mode);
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

    const repositoryPage = await mountCard({ mode: "repository", targetId: "tgt_1", canManage: false });
    try {
      expectReadOnlyNoticeOnly(repositoryPage.container, "repository");
    } finally {
      await repositoryPage.close();
      fetchStub.restore();
    }
    expect(fetchStub.calls).toEqual([]);
  });

  test("renders localized EN and ZH copy and keeps the open draft when the locale changes", async () => {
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
        (await openField(page.win, page.container, "customRules")) as HTMLTextAreaElement,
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
      expect(page.container.textContent).toContain(t("zh_CN", "reviewRules.languageZhCN"));
      const langInput = (await openField(page.win, page.container, "outputLanguage")) as HTMLInputElement;
      expect(langInput.getAttribute("role")).toBe("combobox");
      await act(async () => {
        langInput.focus();
        langInput.dispatchEvent(new page.win.FocusEvent("focusin", { bubbles: true }) as unknown as Event);
      });
      expect(
        page.container.querySelector('[data-review-field="outputLanguage"] [role="listbox"]')?.textContent,
      ).toContain(t("zh_CN", "reviewRules.languageAuto"));
      expect((fieldValue(page.container, "workspace", "customRules") as HTMLTextAreaElement).value).toBe("Unsaved draft");
      expect(fieldSaveButton(page.container, "customRules", "zh_CN")?.disabled).toBe(false);
    } finally {
      await page.close();
    }

    const repositoryPage = await mountCard({ locale: "zh_CN", mode: "repository", targetId: "tgt_1" });
    try {
      expect(repositoryPage.container.textContent).toContain(
        t("zh_CN", "reviewRules.descriptionRepository"),
      );
      expect(badge(repositoryPage.container, "customRules")).toBe(t("zh_CN", "reviewRules.overriddenBadge"));
      expect(badge(repositoryPage.container, "pathIgnoreGlobs")).toBe(t("zh_CN", "reviewRules.inheritedBadge"));
      expect(restoreButton(repositoryPage.container, "customRules")?.textContent?.trim()).toBe(
        t("zh_CN", "reviewRules.restoreAction"),
      );
    } finally {
      await repositoryPage.close();
      fetchStub.restore();
    }
  });
});
