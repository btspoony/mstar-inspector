import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, test } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { Window, type Element as DomElement, type Window as DomWindow } from "happy-dom";
import { isDictionaryKey, t, type DictionaryKey, type Locale } from "../../src/i18n";
import type { SpaBoot } from "../../src/spa/boot";
import { TargetDetailPage } from "../../src/spa/pages/TargetsPage";
import { parseTargetDetailTab, targetDetailTabQuery } from "../../src/spa/pages/data";
import {
  ReviewSettingsCards,
  type TargetPolicySettings,
} from "../../src/spa/pages/TargetSettingsTab";
import { reviewDepthOptions } from "../../src/spa/pages/SettingsPage";
import { installDom, withMarkup } from "./dom";

type SettingKey = "trigger" | "depth" | "gate" | "drafts" | "paused";
type RowState = "inherited" | "overridden" | "unreadable";
type GateValue = { score: number; verdicts: string[] };
type RawGate = { raw: string; error: string };
type SettingValues = Record<SettingKey, unknown>;

type FixtureScenario = {
  role: "owner" | "member";
  readOnly: boolean;
  gateUnreadable: boolean;
  overrides: Partial<Record<SettingKey, { value: unknown }>>;
  expected: {
    summaryKey: DictionaryKey;
    stateKey: DictionaryKey;
    overriddenCount: number;
    inheritedCount: number;
    states: Record<SettingKey, RowState>;
    values: Record<SettingKey, unknown>;
    editable: SettingKey[];
    restorable: SettingKey[];
  };
};

type FixtureInteraction = {
  id: string;
  scenario?: string;
  action: string;
  setting?: SettingKey;
  expectedBody?: Record<string, unknown>;
  expectedWarningKey?: DictionaryKey;
  expectedPosts?: number;
  expectedStatus?: number;
  expectedError?: string;
  forgedBody?: Record<string, unknown>;
  cases?: Array<Record<string, unknown>>;
};

type PrototypeFixture = {
  version: number;
  prototype: string;
  tabs: {
    order: Array<"pull-requests" | "insights" | "settings" | "connection">;
    default: "pull-requests";
    labels: Record<Locale, string[]>;
    deepLinks: Record<string, string>;
    sharedDefaultsTab: string;
  };
  slots: { row: string; editor: string };
  settingMapping: Record<SettingKey, { wireKeys: string[]; restoreFields: string[] }>;
  sharedDefaults: SettingValues;
  scenarios: Record<string, FixtureScenario>;
  interactions: FixtureInteraction[];
};

const SETTING_KEYS: readonly SettingKey[] = ["trigger", "depth", "gate", "drafts", "paused"];
const WIRE_KEYS: Record<SettingKey, readonly string[]> = {
  trigger: ["trigger_mode"],
  depth: ["review_level"],
  gate: ["check_min_score", "check_pass_verdicts"],
  drafts: ["review_drafts"],
  paused: ["review_enabled"],
};

const FIXTURE: PrototypeFixture = JSON.parse(
  readFileSync(
    new URL("../../src/design-system/prototypes/repository-review-config.fixture.json", import.meta.url),
    "utf8",
  ),
) as PrototypeFixture;
const PROTOTYPE_HTML = readFileSync(
  new URL("../../src/design-system/prototypes/repository-review-config.html", import.meta.url),
  "utf8",
);

const TAB_LABEL_KEYS = [
  "targets.tabPullRequests",
  "targets.tabInsights",
  "targets.settings.heading",
  "targets.connection.heading",
] as const;

const TRIGGER_VALUE_KEYS = {
  open: { label: "settings.triggerModeOpen", hint: "targets.settings.triggerHintOpen" },
  every_push: { label: "settings.triggerModeEveryPush", hint: "targets.settings.triggerHintEveryPush" },
  manual: { label: "settings.triggerModeManual", hint: "targets.settings.triggerHintManual" },
} as const;

function expectedRowValueText(key: SettingKey, scenario: FixtureScenario, locale: Locale): string {
  const value = scenario.expected.values[key];
  if (key === "trigger") {
    const keys = TRIGGER_VALUE_KEYS[value as keyof typeof TRIGGER_VALUE_KEYS];
    return `${t(locale, keys.label)} ${t(locale, keys.hint)}`;
  }
  if (key === "depth") {
    const level = value === "standard" ? "default" : value;
    const option = reviewDepthOptions(locale).find((entry) => entry.value === level);
    if (!option) throw new Error(`unknown fixture depth: ${String(value)}`);
    return option.label;
  }
  if (key === "gate") {
    if (value === null) {
      return `${t(locale, "targets.settings.unreadableValue")} ${t(locale, "targets.settings.unreadableHint")}`;
    }
    const gate = value as GateValue;
    return [
      t(locale, "targets.settings.gateScoreValue", { score: gate.score }),
      ...gate.verdicts,
    ].join(" ");
  }
  const on = Boolean(value);
  if (key === "drafts") {
    return `${t(locale, on ? "targets.settings.switchOn" : "targets.settings.switchOff")} ${t(locale, on ? "targets.settings.draftsHintOn" : "targets.settings.draftsHintOff")}`;
  }
  return `${t(locale, on ? "targets.settings.switchOn" : "targets.settings.switchOff")} ${t(locale, on ? "targets.settings.pausedHintOn" : "targets.settings.pausedHintOff")}`;
}

/** Reads the visible leaf texts of a value cell after its sr-only label. */
function visibleValueText(cell: DomElement, srOnlyLabel: string): string {
  const srOnly = cell.querySelector(".sr-only");
  expect(srOnly?.textContent?.trim().startsWith(srOnlyLabel)).toBe(true);
  return [...cell.querySelectorAll("*")]
    .filter((node) => !node.classList.contains("sr-only") && node.children.length === 0)
    .map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" ");
}

function readSpaRowValue(row: DomElement, locale: Locale): string {
  const label = t(locale, "targets.settings.currentValue");
  const cells = [...row.children].filter((child) =>
    child.querySelector(".sr-only")?.textContent?.trim().startsWith(label),
  );
  expect(cells, `current value cell for ${row.getAttribute("data-setting")}`).toHaveLength(1);
  return visibleValueText(cells[0]!, label);
}

function mountPrototype(scenario: string) {
  const match = PROTOTYPE_HTML.match(/<script>([\s\S]*?)<\/script>/);
  if (!match) throw new Error("prototype inline script is missing");
  const win = new Window({
    url: `http://localhost/repository-review-config.html?scenario=${scenario}&theme=dark`,
  });
  win.document.write(PROTOTYPE_HTML.replace(match[0], ""));
  vm.runInContext(match[1]!, win as unknown as vm.Context);
  return win;
}

function scenarioById(id: string): FixtureScenario {
  const scenario = FIXTURE.scenarios[id];
  if (!scenario) throw new Error(`unknown fixture scenario: ${id}`);
  return scenario;
}

function effectiveValues(scenario: FixtureScenario): SettingValues {
  const merged: SettingValues = { ...FIXTURE.sharedDefaults };
  for (const key of SETTING_KEYS) {
    const entry = scenario.overrides[key];
    if (entry && "value" in entry && !(entry.value as RawGate).raw) {
      merged[key] = structuredClone(entry.value);
    }
  }
  return merged;
}

/** Maps the fixture's prototype vocabulary onto the shared wire contract. */
function wireSettingsFrom(values: SettingValues, gateUnreadable: boolean): TargetPolicySettings {
  const gate = values.gate as GateValue;
  return {
    trigger_mode: values.trigger as TargetPolicySettings["trigger_mode"],
    review_level:
      values.depth === "standard" ? "default" : (values.depth as TargetPolicySettings["review_level"]),
    check_min_score: gate.score,
    check_pass_verdicts: gateUnreadable ? [] : [...gate.verdicts],
    check_pass_verdicts_readable: !gateUnreadable,
    review_drafts: Boolean(values.drafts),
    review_enabled: !values.paused,
  };
}

function overrideFlags(scenario: FixtureScenario): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  for (const key of SETTING_KEYS) {
    for (const field of WIRE_KEYS[key]) flags[field] = Boolean(scenario.overrides[key]);
  }
  return flags;
}

type ServerState = {
  values: SettingValues;
  flags: Record<string, boolean>;
  gateUnreadable: boolean;
};

function createServerState(scenario: FixtureScenario): ServerState {
  return {
    values: effectiveValues(scenario),
    flags: overrideFlags(scenario),
    gateUnreadable: scenario.gateUnreadable,
  };
}

function serverPayload(state: ServerState) {
  const overridden = Object.values(state.flags).some(Boolean);
  return {
    target: {
      target_id: "t-1",
      repo_owner: "btspoony",
      repo_name: "mstar-policy-service",
      app_name: "Wood's Inspector",
      app_id: null,
      app_avatar_url: null,
      review_enabled: state.values.paused ? 0 : 1,
      follow_workspace_defaults: overridden ? 0 : 1,
      review_drafts: state.values.drafts ? 1 : 0,
    },
    effective: wireSettingsFrom(state.values, state.gateUnreadable),
    defaults: wireSettingsFrom(FIXTURE.sharedDefaults, false),
    overrides: { ...state.flags },
  };
}

/** Applies the shared patch/restore wire contract without snapshotting siblings. */
function applyServerWrite(
  state: ServerState,
  body: Record<string, unknown>,
): { status: number; body: unknown } {
  if (body.follow === 1) {
    for (const field of Object.keys(state.flags)) state.flags[field] = false;
    return { status: 200, body: serverPayload(state) };
  }
  const restore = Array.isArray(body.restore)
    ? body.restore.filter((field): field is string => typeof field === "string")
    : null;
  const touchesGate =
    "check_min_score" in body ||
    "check_pass_verdicts" in body ||
    Boolean(restore?.some((field) => WIRE_KEYS.gate.includes(field)));
  if (state.gateUnreadable && touchesGate) {
    return { status: 400, body: { error: "review_gate_unreadable" } };
  }
  if (restore) {
    for (const field of restore) {
      if (field === "trigger_mode") state.values.trigger = FIXTURE.sharedDefaults.trigger;
      if (field === "review_level") state.values.depth = FIXTURE.sharedDefaults.depth;
      if (WIRE_KEYS.gate.includes(field)) {
        state.values.gate = structuredClone(FIXTURE.sharedDefaults.gate);
      }
      if (field === "review_drafts") state.values.drafts = FIXTURE.sharedDefaults.drafts;
      if (field === "review_enabled") state.values.paused = FIXTURE.sharedDefaults.paused;
      if (field in state.flags) state.flags[field] = false;
    }
    return { status: 200, body: serverPayload(state) };
  }
  if ("trigger_mode" in body) {
    state.values.trigger = body.trigger_mode;
    state.flags.trigger_mode = true;
  }
  if ("review_level" in body) {
    state.values.depth = body.review_level === "default" ? "standard" : body.review_level;
    state.flags.review_level = true;
  }
  if ("check_min_score" in body || "check_pass_verdicts" in body) {
    const previous = state.values.gate as GateValue;
    state.values.gate = {
      score:
        typeof body.check_min_score === "number" ? body.check_min_score : previous.score,
      verdicts: Array.isArray(body.check_pass_verdicts)
        ? (body.check_pass_verdicts.filter((v): v is string => typeof v === "string"))
        : [...previous.verdicts],
    };
    state.flags.check_min_score = true;
    state.flags.check_pass_verdicts = true;
  }
  if ("review_drafts" in body) {
    state.values.drafts = Boolean(body.review_drafts);
    state.flags.review_drafts = true;
  }
  if ("review_enabled" in body) {
    state.values.paused = !body.review_enabled;
    state.flags.review_enabled = true;
  }
  if (body.follow === 0) {
    for (const field of Object.keys(state.flags)) state.flags[field] = true;
  }
  return { status: 200, body: serverPayload(state) };
}

const wireJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

type WireCall = { url: string; method: string; body: Record<string, unknown> | null };

async function settle(): Promise<void> {
  for (let flush = 0; flush < 6; flush += 1) await act(async () => {});
}

async function click(win: DomWindow, node: DomElement | null | undefined): Promise<void> {
  await act(async () => {
    node?.dispatchEvent(
      new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
  });
  await settle();
}

async function pressKey(win: DomWindow, node: DomElement | null, key: string): Promise<void> {
  await act(async () => {
    node?.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await settle();
}

async function setInputValue(win: DomWindow, input: DomElement | null, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    if (!input) return;
    setValue?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
  await settle();
}

async function mountComponent<T extends Record<string, unknown>>(
  component: (props: T) => ReactElement,
  props: Omit<T, "locale">,
  locale: Locale = "en",
): Promise<{
  win: DomWindow;
  container: DomElement;
  rerender: (next: Omit<T, "locale">) => Promise<void>;
  unmount: () => Promise<void>;
}> {
  const { win, cleanup } = installDom("http://localhost/dashboard/acme/repos/t-1?tab=settings");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(createElement(component, { ...props, locale } as unknown as T));
  });
  await settle();
  return {
    win,
    container: container as unknown as DomElement,
    rerender: async (next) => {
      await act(async () => {
        root.render(createElement(component, { ...next, locale } as unknown as T));
      });
      await settle();
    },
    unmount: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

async function mountDetailScenario(
  scenario: FixtureScenario,
  options: { locale?: Locale; path?: string } = {},
) {
  const locale = options.locale ?? "en";
  const state = createServerState(scenario);
  const boot: SpaBoot = {
    locale,
    login: "mallory",
    name: null,
    workspaceRef: "acme",
    memberships: [
      { id: "acme", slug: "acme", name: "Acme", role: scenario.role, plan: "Pro", planId: "pro" },
    ],
  };
  const { win, cleanup } = installDom(
    `http://localhost${options.path ?? `/dashboard/acme/repos/t-1${FIXTURE.tabs.sharedDefaultsTab}`}`,
  );
  const realFetch = globalThis.fetch;
  const sent: WireCall[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    sent.push({ url, method, body });
    if (method === "POST" && body) {
      const result = applyServerWrite(state, body);
      return wireJson(result.body, result.status);
    }
    if (url.includes("/api/pull-requests")) return wireJson({ pull_requests: [], repos: [] });
    if (url.includes("/api/insights")) return wireJson({});
    return wireJson(serverPayload(state));
  }) as unknown as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => {
    root.render(createElement(TargetDetailPage, { boot, targetId: "t-1" }));
  });
  await settle();

  const row = (key: SettingKey): DomElement | null =>
    win.document.querySelector(
      `[data-slot="${FIXTURE.slots.row}"][data-setting="${key}"]`,
    ) as unknown as DomElement | null;
  const editor = (): DomElement | null =>
    win.document.querySelector('[data-slot="repo-config-editor"]') as unknown as DomElement | null;
  const rowButton = (key: SettingKey, label: string): DomElement | null =>
    ([...(row(key)?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.trim() === label,
    ) as unknown as DomElement | undefined) ?? null;
  const editorButton = (label: string): DomElement | null =>
    ([...(editor()?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent?.trim() === label,
    ) as unknown as DomElement | undefined) ?? null;
  const posts = (): WireCall[] => sent.filter((call) => call.method === "POST");

  return {
    win,
    sent,
    posts,
    row,
    editor,
    rowButton,
    editorButton,
    text: () => container.textContent ?? "",
    openEditor: async (key: SettingKey) => {
      await click(win, rowButton(key, t(locale, "common.edit" as DictionaryKey)));
    },
    request: (body: Record<string, unknown>) =>
      globalThis.fetch("/dashboard/acme/api/targets/t-1", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    unmount: async () => {
      await act(async () => root.unmount());
      globalThis.fetch = realFetch;
      cleanup();
    },
  };
}

describe("repository-review-config fixture contract", () => {
  test("declares the approved prototype, synchronized tabs and per-setting wire mapping", () => {
    expect(FIXTURE.version).toBe(1);
    expect(FIXTURE.prototype).toBe("src/design-system/prototypes/repository-review-config.html");
    expect(FIXTURE.tabs.order).toEqual(["pull-requests", "insights", "settings", "connection"]);
    expect(FIXTURE.tabs.default).toBe("pull-requests");
    expect(FIXTURE.tabs.sharedDefaultsTab).toBe("?tab=settings");
    expect(Object.keys(FIXTURE.scenarios)).toEqual([
      "all-inherited",
      "partial",
      "all-overridden",
      "readonly",
      "unreadable",
    ]);
    expect(FIXTURE.settingMapping.gate.wireKeys).toEqual(["check_min_score", "check_pass_verdicts"]);
    expect(FIXTURE.settingMapping.gate.restoreFields).toEqual(["check_min_score", "check_pass_verdicts"]);
    expect(FIXTURE.settingMapping.paused.wireKeys).toEqual(["review_enabled"]);
  });

  test("tab labels and order match the SPA dictionary and the prototype tab strip", async () => {
    for (const locale of ["en", "zh_CN"] as const) {
      const expected = TAB_LABEL_KEYS.map((key) => t(locale, key));
      expect(FIXTURE.tabs.labels[locale]).toEqual(expected);
      const markup = await withMarkup(PROTOTYPE_HTML, (container) => ({
        tabs: [...container.querySelectorAll('.tabs [role="tab"]')].map((node) => node.textContent),
        hasAdmissionPill: container.querySelector("#repo-status-pill") !== null,
      }));
      expect(markup.tabs).toEqual(FIXTURE.tabs.labels.zh_CN);
      expect(markup.hasAdmissionPill).toBe(false);
    }
  });

  test("prototype renders every fixture scenario's tabs, seeds and single-value row states", () => {
    const scenarioIds = Object.keys(FIXTURE.scenarios);
    const win = mountPrototype(scenarioIds[0]!);
    try {
      const doc = win.document;
      const scenarioButtons = [...doc.querySelectorAll("[data-scenario]")];
      expect(scenarioButtons.map((node) => node.getAttribute("data-scenario"))).toEqual(scenarioIds);
      expect([...doc.querySelectorAll('.tabs [role="tab"]')].map((node) => node.textContent)).toEqual(
        FIXTURE.tabs.labels.zh_CN,
      );
      expect(doc.getElementById("repo-status-pill")).toBeNull();

      for (const id of scenarioIds) {
        const scenario = scenarioById(id);
        const button = scenarioButtons.find((node) => node.getAttribute("data-scenario") === id);
        expect(button).toBeDefined();
        button?.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
        expect(button?.getAttribute("aria-pressed")).toBe("true");
        expect(doc.getElementById("override-count")?.textContent).toBe(
          `${scenario.expected.inheritedCount} 项继承 · ${scenario.expected.overriddenCount} 项已覆盖`,
        );
        expect((doc.getElementById("readonly-notice") as unknown as HTMLElement | null)?.hidden).toBe(
          !scenario.readOnly,
        );
        expect((doc.getElementById("gate-unreadable-banner") as unknown as HTMLElement | null)?.hidden).toBe(
          !scenario.gateUnreadable,
        );

        const rows = [...doc.querySelectorAll("[data-row]")];
        expect(rows.map((row) => row.getAttribute("data-row"))).toEqual([...SETTING_KEYS]);
        for (const row of rows) {
          const key = row.getAttribute("data-row") as SettingKey;
          const state = scenario.expected.states[key];
          expect(row.classList.contains("is-overridden"), `${id}/${key} overridden`).toBe(
            state !== "inherited",
          );
          expect(row.classList.contains("is-unreadable"), `${id}/${key} unreadable`).toBe(
            state === "unreadable",
          );
          const valueCells = row.querySelectorAll(".current-value");
          expect(valueCells).toHaveLength(1);
          const valueCell = valueCells[0]!;
          const valueNodes = valueCell.querySelectorAll(".value-text, .value-unreadable");
          expect(valueNodes, `${id}/${key} single current value`).toHaveLength(1);
          if (key === "depth") {
            // Prototype renders the depth hint in its own span, without the SPA's " — " joiner.
            const level = scenario.expected.values.depth === "standard" ? "default" : scenario.expected.values.depth;
            const option = reviewDepthOptions("zh_CN").find((entry) => entry.value === level);
            const [depthLabel, depthHint] = option?.label.split(" — ") ?? [];
            expect(valueCell.querySelector(".value-text")?.textContent).toBe(depthLabel);
            expect(valueCell.querySelector(".value-hint")?.textContent).toBe(depthHint);
          } else if (key === "drafts" || key === "paused") {
            expect(valueCell.querySelector(".value-text")?.textContent).toBe(
              t("zh_CN", scenario.expected.values[key] ? "targets.settings.switchOn" : "targets.settings.switchOff"),
            );
          } else {
            expect(visibleValueText(valueCell, "此仓库当前生效值")).toBe(
              expectedRowValueText(key, scenario, "zh_CN"),
            );
          }
          const buttons = [...row.querySelectorAll(".row-actions button")];
          const edit = buttons[0];
          const restore = buttons[1];
          expect(edit?.hasAttribute("disabled"), `${id}/${key} edit`).toBe(
            !scenario.expected.editable.includes(key),
          );
          if (scenario.expected.restorable.includes(key)) {
            expect(restore?.hasAttribute("disabled"), `${id}/${key} restore`).toBe(false);
          } else {
            expect(
              restore === undefined || restore.hasAttribute("disabled"),
              `${id}/${key} no restore`,
            ).toBe(true);
          }
        }
      }
    } finally {
      win.close();
    }
  });

  test("detail tab deep links resolve through the shared parser", () => {
    for (const tab of FIXTURE.tabs.order) {
      expect(parseTargetDetailTab(FIXTURE.tabs.deepLinks[tab] ?? "")).toBe(tab);
      expect(parseTargetDetailTab(targetDetailTabQuery(tab))).toBe(tab);
    }
  });
});

describe("review configuration card contracts against fixture scenarios", () => {
  test("shared card list renders five rows without inheritance presentation, saves edits, and locks an unreadable gate", async () => {
    const settings = wireSettingsFrom(FIXTURE.sharedDefaults, false);
    const saved: Array<Record<string, unknown>> = [];
    const reloads: Array<{ background?: boolean } | undefined> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      saved.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return wireJson({ defaults: settings });
    }) as unknown as typeof fetch;
    const view = await mountComponent(ReviewSettingsCards, {
      presentation: "shared",
      settings,
      path: "/dashboard/acme/api/targets/defaults",
      readOnly: false,
      onReload: async (options) => {
        reloads.push(options);
        return true;
      },
    });
    const editorButton = (label: string): DomElement | undefined =>
      [...(view.container.querySelector('[data-slot="repo-config-editor"]')?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent?.trim() === label,
      ) as unknown as DomElement | undefined;
    try {
      const rows = [...view.container.querySelectorAll('[data-slot="repo-config-row"]')];
      expect(rows.map((row) => row.getAttribute("data-setting"))).toEqual([...SETTING_KEYS]);
      expect(rows.every((row) => row.getAttribute("data-state") === "shared")).toBe(true);
      expect(rows.every((row) => row.className.includes("md:grid-cols-"))).toBe(true);
      expect(view.container.querySelector('[data-slot="settings-row-editor"]')).toBeNull();
      expect(rows.every((row) => !row.className.includes("tone-warn-solid"))).toBe(true);
      expect(view.container.textContent).not.toContain(t("en", "targets.settings.inheritedBadge"));
      expect(view.container.textContent).not.toContain(t("en", "targets.settings.overriddenBadge"));
      expect(view.container.textContent).not.toContain(t("en", "targets.settings.restore"));
      const pausedRow = rows.find((row) => row.getAttribute("data-setting") === "paused");
      expect(pausedRow?.textContent).toContain(t("en", "targets.settings.pausedDescShared"));
      expect(pausedRow?.textContent).not.toContain(t("en", "targets.settings.pausedDesc"));

      for (const key of SETTING_KEYS) {
        const edit = rows
          .find((row) => row.getAttribute("data-setting") === key)
          ?.querySelector('button[aria-label^="Edit:"]');
        await click(view.win, edit);
        expect(view.container.querySelector('[data-slot="repo-config-editor"]')).not.toBeNull();
        expect(view.container.textContent).not.toContain(t("en", "targets.settings.editHintInherited"));
        expect(view.container.textContent).not.toContain(t("en", "targets.settings.editHintOverridden"));
        await click(view.win, editorButton(t("en", "common.cancel")));
      }

      const draftsRow = rows.find((row) => row.getAttribute("data-setting") === "drafts");
      await click(view.win, draftsRow?.querySelector('button[aria-label^="Edit:"]'));
      const draftSwitch = view.container.querySelector(
        '[data-slot="repo-config-editor"] input[type="checkbox"]',
      );
      expect((draftSwitch as unknown as HTMLInputElement).checked).toBe(true);
      await click(view.win, draftSwitch);
      await click(view.win, editorButton(t("en", "common.save")));
      expect(saved).toEqual([{ review_drafts: false }]);
      expect(reloads).toEqual([{ background: true }]);

      await view.rerender({
        presentation: "shared",
        settings: { ...settings, check_pass_verdicts_readable: false, check_pass_verdicts: [] },
        path: "/dashboard/acme/api/targets/defaults",
        readOnly: false,
        onReload: async () => true,
      });
      const gateRow = view.container.querySelector('[data-slot="repo-config-row"][data-setting="gate"]');
      expect(gateRow?.getAttribute("data-state")).toBe("unreadable");
      expect((gateRow?.querySelector('button[aria-label^="Edit:"]') as unknown as HTMLButtonElement).disabled).toBe(true);
      expect(gateRow?.querySelector('button[aria-label^="Restore"]')).toBeNull();
      expect(view.container.querySelector('input[type="number"]')).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
      await view.unmount();
    }
  });

  test("a failed shared save reports once in the row editor and Cancel clears it", async () => {
    const settings = wireSettingsFrom(FIXTURE.sharedDefaults, false);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => wireJson({}, 500)) as unknown as typeof fetch;
    const view = await mountComponent(ReviewSettingsCards, {
      presentation: "shared",
      settings,
      path: "/dashboard/acme/api/targets/defaults",
      readOnly: false,
      onReload: async () => true,
    });
    const editorButton = (label: string): DomElement | undefined =>
      [...(view.container.querySelector('[data-slot="repo-config-editor"]')?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent?.trim() === label,
      ) as unknown as DomElement | undefined;
    try {
      const draftsRow = view.container.querySelector(
        '[data-slot="repo-config-row"][data-setting="drafts"]',
      );
      await click(view.win, draftsRow?.querySelector('button[aria-label^="Edit:"]'));
      await click(view.win, editorButton(t("en", "common.save")));
      const alerts = [...view.container.querySelectorAll('[role="alert"]')];
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.textContent?.trim()).toBe(t("en", "common.saveFailed"));

      await click(view.win, editorButton(t("en", "common.cancel")));
      expect(view.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    } finally {
      globalThis.fetch = realFetch;
      await view.unmount();
    }
  });

  test("TargetDetailPage activates explicit tab deep links from the fixture", async () => {
    const scenario = scenarioById("all-inherited");
    const view = await mountDetailScenario(scenario, {
      path: `/dashboard/acme/repos/t-1${FIXTURE.tabs.deepLinks.insights}`,
    });
    try {
      const active = view.win.document.querySelector('[role="tab"][data-state="active"]');
      expect(active?.textContent).toBe(t("en", "targets.tabInsights"));
    } finally {
      await view.unmount();
    }
  });
});

describe("single-value review configuration UX (shared contract)", () => {
  test("bare repository URL defaults to Pull requests and tabs follow the approved order", async () => {
    const view = await mountDetailScenario(scenarioById("all-inherited"), {
      path: "/dashboard/acme/repos/t-1",
    });
    try {
      const tabs = [...view.win.document.querySelectorAll('[role="tab"]')].map((node) => node.textContent);
      expect(tabs).toEqual([
        t("en", "targets.tabPullRequests"),
        t("en", "targets.tabInsights"),
        t("en", "targets.settings.heading"),
        t("en", "targets.connection.heading"),
      ]);
      expect(view.win.document.querySelector('[role="tab"][data-state="active"]')?.textContent).toBe(
        t("en", "targets.tabPullRequests"),
      );
      expect(parseTargetDetailTab("")).toBe("pull-requests");
      expect(targetDetailTabQuery("pull-requests")).toBe("");
      expect(targetDetailTabQuery("settings")).toBe("?tab=settings");
    } finally {
      await view.unmount();
    }
  });

  for (const id of ["all-inherited", "partial", "all-overridden", "readonly", "unreadable"]) {
    test(`scenario ${id}: one value per row with expected badges and action availability`, async () => {
      const scenario = scenarioById(id);
      const view = await mountDetailScenario(scenario, { locale: "zh_CN" });
      try {
        expect(view.text()).toContain(t("zh_CN", scenario.expected.stateKey));
        expect(view.text()).toContain(
          t("zh_CN", scenario.expected.summaryKey, {
            inherited: scenario.expected.inheritedCount,
            overridden: scenario.expected.overriddenCount,
          }),
        );
        expect(view.row("missing" as SettingKey)).toBeNull();
        for (const key of SETTING_KEYS) {
          const row = view.row(key);
          expect(row !== null, key).toBe(true);
          expect(row?.getAttribute("data-state")).toBe(scenario.expected.states[key]);
          expect(readSpaRowValue(row!, "zh_CN"), `${id}/${key} current value`).toBe(
            expectedRowValueText(key, scenario, "zh_CN"),
          );
          const edit = view.rowButton(key, t("zh_CN", "settingsRow.edit" as DictionaryKey));
          if (scenario.expected.editable.includes(key)) {
            expect(edit?.hasAttribute("disabled"), `edit ${key}`).toBe(false);
          } else {
            expect(edit === null || edit.hasAttribute("disabled"), `locked ${key}`).toBe(true);
          }
          const restore = view.rowButton(key, t("zh_CN", "targets.settings.restore" as DictionaryKey));
          if (scenario.expected.restorable.includes(key)) {
            expect(restore?.hasAttribute("disabled"), `restore ${key}`).toBe(false);
          } else {
            expect(restore === null || restore.hasAttribute("disabled"), `no restore ${key}`).toBe(true);
          }
        }
        expect(isDictionaryKey("targets.settings.follow")).toBe(false);
        expect(view.text()).not.toContain("继承工作区默认");
      } finally {
        await view.unmount();
      }
    });
  }

  test("saving an inherited row overrides only that setting and updates its badge", async () => {
    const spec = FIXTURE.interactions.find((entry) => entry.id === "override-inherited-trigger");
    expect(spec).toBeDefined();
    const view = await mountDetailScenario(scenarioById("all-inherited"));
    try {
      await view.openEditor("trigger");
      const option = [...(view.editor()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "settings.triggerModeEveryPush"),
      );
      await click(view.win, option);
      await click(view.win, view.editorButton(t("en", "common.save")));
      expect(view.posts()).toHaveLength(1);
      expect(view.posts()[0]?.body).toEqual(spec?.expectedBody);
      expect(view.row("trigger")?.getAttribute("data-state")).toBe("overridden");
      for (const key of ["depth", "gate", "drafts", "paused"] as const) {
        expect(view.row(key)?.getAttribute("data-state")).toBe("inherited");
      }
    } finally {
      await view.unmount();
    }
  });

  test("editing an already-overridden row keeps it overridden without touching siblings", async () => {
    const spec = FIXTURE.interactions.find((entry) => entry.id === "update-overridden-trigger");
    const view = await mountDetailScenario(scenarioById("partial"));
    try {
      await view.openEditor("trigger");
      const option = [...(view.editor()?.querySelectorAll("button") ?? [])].find(
        (button) => button.textContent === t("en", "settings.triggerModeManual"),
      );
      await click(view.win, option);
      await click(view.win, view.editorButton(t("en", "common.save")));
      expect(view.posts()).toHaveLength(1);
      expect(view.posts()[0]?.body).toEqual(spec?.expectedBody);
      expect(view.row("trigger")?.getAttribute("data-state")).toBe("overridden");
      expect(view.row("drafts")?.getAttribute("data-state")).toBe("overridden");
      expect(view.row("depth")?.getAttribute("data-state")).toBe("inherited");
    } finally {
      await view.unmount();
    }
  });

  test("restoring one setting clears only its override and returns to the workspace default", async () => {
    const view = await mountDetailScenario(scenarioById("partial"));
    try {
      await click(view.win, view.rowButton("trigger", t("en", "targets.settings.restore" as DictionaryKey)));
      expect(view.posts()).toHaveLength(1);
      expect(view.posts()[0]?.body).toEqual({ restore: ["trigger_mode"] });
      expect(view.row("trigger")?.getAttribute("data-state")).toBe("inherited");
      expect(view.row("trigger")?.textContent).toContain(t("en", "settings.triggerModeOpen"));
      expect(view.row("drafts")?.getAttribute("data-state")).toBe("overridden");
    } finally {
      await view.unmount();
    }

    const gateView = await mountDetailScenario(scenarioById("all-overridden"));
    try {
      await click(gateView.win, gateView.rowButton("gate", t("en", "targets.settings.restore" as DictionaryKey)));
      expect(gateView.posts()).toHaveLength(1);
      expect(gateView.posts()[0]?.body).toEqual({ restore: ["check_min_score", "check_pass_verdicts"] });
      expect(gateView.row("gate")?.getAttribute("data-state")).toBe("inherited");
      expect(gateView.row("trigger")?.getAttribute("data-state")).toBe("overridden");
      expect(gateView.row("paused")?.getAttribute("data-state")).toBe("overridden");
    } finally {
      await gateView.unmount();
    }
  });

  test("gate score boundaries: 0 and 100 save; empty, 101, negative, non-integer and NaN refuse inline", async () => {
    const spec = FIXTURE.interactions.find((entry) => entry.id === "gate-score-valid-boundaries");
    const cases = (spec?.cases ?? []) as Array<{ raw: string; valid: boolean; expectedBody?: Record<string, unknown> }>;
    for (const item of cases) {
      const view = await mountDetailScenario(scenarioById("partial"));
      try {
        await view.openEditor("gate");
        const score = view.editor()?.querySelector('input[type="number"]') ?? null;
        await setInputValue(view.win, score, item.raw);
        await click(view.win, view.editorButton(t("en", "common.save")));
        if (item.valid) {
          expect(view.posts(), item.raw).toHaveLength(1);
          expect(view.posts()[0]?.body).toEqual(item.expectedBody);
        } else {
          expect(view.posts(), item.raw).toHaveLength(0);
          expect(view.editor()?.isConnected).toBe(true);
          const current = view.editor()?.querySelector('input[type="number"]');
          expect(current?.getAttribute("aria-invalid")).toBe("true");
          expect(view.win.document.activeElement as unknown).toBe(current);
        }
      } finally {
        await view.unmount();
      }
    }
  });

  test("empty verdict selection warns fail-closed and saves []", async () => {
    const spec = FIXTURE.interactions.find((entry) => entry.id === "empty-verdicts-warn-and-save-fail-closed");
    const view = await mountDetailScenario(scenarioById("partial"));
    try {
      await view.openEditor("gate");
      const boxes = [...(view.editor()?.querySelectorAll('input[type="checkbox"]') ?? [])];
      for (const box of boxes) {
        if ((box as unknown as HTMLInputElement).checked) await click(view.win, box);
      }
      expect(view.editor()?.textContent).toContain(t("en", spec?.expectedWarningKey ?? "settings.reviewGateFailClosed"));
      await click(view.win, view.editorButton(t("en", "common.save")));
      expect(view.posts()).toHaveLength(1);
      expect(view.posts()[0]?.body).toEqual(spec?.expectedBody);
    } finally {
      await view.unmount();
    }
  });

  test("cancel and Escape discard drafts, write nothing and return focus to the row action", async () => {
    const spec = FIXTURE.interactions.find((entry) => entry.id === "cancel-and-escape-write-nothing");
    for (const mode of ["cancel", "Escape"] as const) {
      const view = await mountDetailScenario(scenarioById("partial"));
      try {
        await view.openEditor(spec?.setting ?? "trigger");
        const manual = [...(view.editor()?.querySelectorAll("button") ?? [])].find(
          (button) => button.textContent === t("en", "settings.triggerModeManual"),
        );
        await click(view.win, manual);
        if (mode === "cancel") {
          await click(view.win, view.editorButton(t("en", "common.cancel")));
        } else {
          await pressKey(view.win, view.editor(), "Escape");
        }
        expect(view.posts()).toHaveLength(spec?.expectedPosts ?? 0);
        expect(view.editor()).toBeNull();
        expect(view.row("trigger")?.getAttribute("data-state")).toBe("overridden");
        expect(view.win.document.activeElement as unknown).toBe(
          view.rowButton("trigger", t("en", "common.edit" as DictionaryKey)),
        );
      } finally {
        await view.unmount();
      }
    }
  });

  test("opening an inline editor moves focus into its first control", async () => {
    const spec = FIXTURE.interactions.find((entry) => entry.id === "keyboard-focus-contract");
    const cases = (spec?.cases ?? []) as Array<{ setting: SettingKey; firstControl: string }>;
    for (const item of cases) {
      const view = await mountDetailScenario(scenarioById("partial"));
      try {
        await view.openEditor(item.setting);
        const editor = view.editor();
        expect(editor).not.toBeNull();
        const first = editor?.querySelector(item.firstControl);
        expect(first).not.toBeNull();
        expect(view.win.document.activeElement as unknown).toBe(first);
      } finally {
        await view.unmount();
      }
    }
  });

  test("member read-only disables every edit and restore action and never posts", async () => {
    const view = await mountDetailScenario(scenarioById("readonly"));
    try {
      for (const key of SETTING_KEYS) {
        const edit = view.rowButton(key, t("en", "common.edit" as DictionaryKey));
        if (edit) await click(view.win, edit);
        const restore = view.rowButton(key, t("en", "targets.settings.restore" as DictionaryKey));
        if (restore) await click(view.win, restore);
      }
      expect(view.posts()).toHaveLength(0);
      expect(view.editor()).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("unreadable gate stays fail-closed on forged write while other settings remain editable", async () => {
    const spec = FIXTURE.interactions.find((entry) => entry.id === "unreadable-gate-fails-closed");
    const view = await mountDetailScenario(scenarioById("unreadable"));
    try {
      expect(view.row("gate")?.getAttribute("data-state")).toBe("unreadable");
      const forged = spec?.forgedBody ?? {};
      const response = await view.request(forged);
      expect(response.status).toBe(spec?.expectedStatus ?? 400);
      expect(await response.json()).toEqual({ error: spec?.expectedError });
      expect(view.posts()).toHaveLength(1);
      expect(view.posts()[0]?.body).toEqual(forged);
      expect(view.row("gate")?.getAttribute("data-state")).toBe("unreadable");
      expect(view.row("trigger")?.getAttribute("data-state")).toBe("overridden");
      await view.openEditor("depth");
      expect(view.editor()).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });
});
