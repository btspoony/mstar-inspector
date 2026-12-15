import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Element as DomElement, Window } from "happy-dom";
import { t } from "../../src/i18n";
import { WorkspaceMultiPushCards } from "../../src/spa/pages/SettingsPage";
import { installDom } from "./dom";

type Call = { url: string; method: string; body: string };

function stubFetch(handler: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
    };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  return calls;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function openSelect(win: Window, trigger: DomElement): Promise<void> {
  await act(async () => {
    trigger.dispatchEvent(
      new win.PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: "mouse",
      }),
    );
    trigger.dispatchEvent(
      new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
  });
  await act(async () => {});
}

async function pickOption(win: Window, label: string): Promise<void> {
  const option = [...win.document.querySelectorAll('[role="option"]')].find(
    (node) => node.textContent === label,
  );
  expect(option, `option ${label}`).toBeDefined();
  await act(async () => {
    option?.dispatchEvent(
      new win.PointerEvent("pointerup", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: "mouse",
      }),
    );
    option?.dispatchEvent(
      new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
  });
  await act(async () => {});
}

describe("workspace multi-push cards", () => {
  test("renders defaults, saves the chosen strategy with the debounce in one PUT, and shows saved values", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings");
    const realFetch = globalThis.fetch;
    let stored = {
      multiPushStrategy: "preempt",
      rapidPushDebounceMs: 8_000,
      min: 0,
      max: 60_000,
      degraded: false,
    };
    const calls = stubFetch((call) => {
      if (call.method === "PUT") {
        const body = JSON.parse(call.body) as {
          multiPushStrategy?: string;
          rapidPushDebounceMs?: number;
        };
        stored = {
          ...stored,
          multiPushStrategy: body.multiPushStrategy ?? stored.multiPushStrategy,
          rapidPushDebounceMs: body.rapidPushDebounceMs ?? stored.rapidPushDebounceMs,
        };
      }
      return json(200, stored);
    });
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(WorkspaceMultiPushCards, { locale: "en" })));

      const trigger = container.querySelector('[data-slot="select-trigger"]') as DomElement;
      expect(trigger.textContent).toBe("preempt");
      const input = container.querySelector(
        "#workspace-rapid-push-debounce",
      ) as unknown as HTMLInputElement;
      expect(input.value).toBe("8000");
      expect(input.min).toBe("0");
      expect(container.textContent).toContain(
        t("en", "workspace.rapidPushDebounceRange", { min: 0, max: 60_000 }),
      );

      await openSelect(win, trigger);
      await pickOption(win, "coalesce_wait");

      const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setValue?.call(input, "4000");
        input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {
        input
          .closest("form")
          ?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });
      await act(async () => {});

      const puts = calls.filter((call) => call.method === "PUT");
      expect(puts).toHaveLength(1);
      expect(puts[0]?.url).toBe("/dashboard/ws_acme/api/settings/multi-push");
      expect(JSON.parse(puts[0]!.body)).toEqual({
        multiPushStrategy: "coalesce_wait",
        rapidPushDebounceMs: 4000,
      });
      expect(
        (container.querySelector("#workspace-rapid-push-debounce") as unknown as HTMLInputElement)
          .value,
      ).toBe("4000");
      expect(container.querySelector('[data-slot="select-trigger"]')?.textContent).toBe(
        "coalesce_wait",
      );
      expect(container.textContent).toContain(t("en", "workspace.rapidPushDebounceSaved"));

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });

  test("the strategy card saves its own choice", async () => {
    const { win, cleanup } = installDom("http://localhost/dashboard/ws_acme/settings");
    const realFetch = globalThis.fetch;
    const calls = stubFetch((call) =>
      json(200, {
        multiPushStrategy:
          call.method === "PUT"
            ? (JSON.parse(call.body) as { multiPushStrategy: string }).multiPushStrategy
            : "preempt",
        rapidPushDebounceMs: 8_000,
        min: 0,
        max: 60_000,
        degraded: false,
      }),
    );
    try {
      const container = win.document.createElement("div");
      win.document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      await act(async () => root.render(createElement(WorkspaceMultiPushCards, { locale: "en" })));

      const trigger = container.querySelector('[data-slot="select-trigger"]') as DomElement;
      await openSelect(win, trigger);
      await pickOption(win, "coalesce_wait");
      const save = [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === t("en", "workspace.multiPushStrategySave"),
      );
      await act(async () => {
        save?.dispatchEvent(
          new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
        );
      });
      await act(async () => {});

      const puts = calls.filter((call) => call.method === "PUT");
      expect(puts).toHaveLength(1);
      expect(JSON.parse(puts[0]!.body)).toEqual({ multiPushStrategy: "coalesce_wait" });
      expect(container.textContent).toContain(t("en", "workspace.multiPushStrategySaved"));

      await act(async () => root.unmount());
    } finally {
      globalThis.fetch = realFetch;
      cleanup();
    }
  });
});
