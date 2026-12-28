import { afterEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import type { Window } from "happy-dom";
import { t } from "../../src/i18n";
import { SearchableCombobox } from "../../src/spa/components/SearchableCombobox";
import { mountView, press } from "./pull-request-fixtures";

const OPTIONS = [
  { value: "acme/api", label: "acme/API" },
  { value: "other/web", label: "other/web" },
  { value: "api-tools", label: "api-tools" },
] as const;

const views: Array<{ unmount: () => Promise<void> }> = [];

afterEach(async () => {
  while (views.length > 0) await views.pop()!.unmount();
});

async function mountCombobox(over: Partial<Parameters<typeof SearchableCombobox>[0]> = {}) {
  const changes: string[] = [];
  function Controlled() {
    const [value, setValue] = useState(over.value ?? "acme/api");
    return (
      <SearchableCombobox
        locale="zh_CN"
        options={OPTIONS}
        ariaLabel="筛选仓库"
        allLabel="全部"
        {...over}
        value={value}
        onChange={(next) => {
          changes.push(next);
          setValue(next);
          over.onChange?.(next);
        }}
      />
    );
  }
  const view = await mountView(<Controlled />);
  views.push(view);
  return { view, changes };
}

const inputOf = (container: Element): HTMLInputElement =>
  container.querySelector('input[role="combobox"]') as HTMLInputElement;
const listboxOf = (container: Element): Element | null => container.querySelector('[role="listbox"]');
const optionsOf = (container: Element): Element[] => [...container.querySelectorAll('[role="option"]')];

async function keydown(win: Window, target: Element, key: string): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event);
  });
  await act(async () => {});
}

async function typeText(win: Window, input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
  await act(async () => {});
}

async function focusInput(win: Window, input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.focus();
    input.dispatchEvent(new win.FocusEvent("focusin", { bubbles: true }) as unknown as Event);
  });
  await act(async () => {});
}

describe("SearchableCombobox", () => {
  test("exposes combobox/listbox/option semantics, all option, aria-selected, and click selection", async () => {
    const { view, changes } = await mountCombobox();
    const input = inputOf(view.container);
    expect(input.getAttribute("aria-label")).toBe("筛选仓库");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.getAttribute("aria-controls")).toBeTruthy();
    expect(input.value).toBe("acme/API");

    await focusInput(view.win, input);
    const listbox = listboxOf(view.container);
    expect(listbox).not.toBeNull();
    expect(listbox?.id).toBe(input.getAttribute("aria-controls") ?? undefined);
    expect(input.getAttribute("aria-expanded")).toBe("true");

    const options = optionsOf(view.container);
    expect(options.map((o) => o.textContent)).toEqual(["全部", "acme/API", "other/web", "api-tools"]);
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false"]);

    await press(view.win, options[0]);
    expect(changes).toEqual([""]);
    expect(listboxOf(view.container)).toBeNull();
    expect(inputOf(view.container).value).toBe("全部");

    await focusInput(view.win, inputOf(view.container));
    await press(view.win, optionsOf(view.container)[2]);
    expect(changes).toEqual(["", "other/web"]);
    expect(inputOf(view.container).value).toBe("other/web");
    expect(listboxOf(view.container)).toBeNull();
  });

  test("filters case-insensitively, highlights matching substring, and renders localized empty state", async () => {
    const { view } = await mountCombobox({ locale: "en", allLabel: "All repos" });
    const input = inputOf(view.container);
    await focusInput(view.win, input);
    await typeText(view.win, input, "API");

    const options = optionsOf(view.container);
    expect(options.map((o) => o.textContent)).toEqual(["acme/API", "api-tools"]);
    const marks = [...view.container.querySelectorAll("mark")];
    expect(marks.map((m) => m.textContent)).toEqual(["API", "api"]);

    await typeText(view.win, input, "no-such-repo-xyz");
    expect(optionsOf(view.container)).toHaveLength(0);
    expect(listboxOf(view.container)).not.toBeNull();
    expect(listboxOf(view.container)?.textContent).toContain(t("en", "combobox.noResults"));

    const zh = await mountCombobox({ locale: "zh_CN" });
    await focusInput(zh.view.win, inputOf(zh.view.container));
    await typeText(zh.view.win, inputOf(zh.view.container), "无匹配关键字");
    expect(listboxOf(zh.view.container)?.textContent).toContain(t("zh_CN", "combobox.noResults"));
    expect(t("zh_CN", "combobox.noResults")).not.toBe(t("en", "combobox.noResults"));
  });

  test("selects the current label on focus so typing starts a fresh query", async () => {
    const { view } = await mountCombobox();
    const input = inputOf(view.container);
    expect(input.value).toBe("acme/API");

    await focusInput(view.win, input);
    expect(input.value).toBe("acme/API");
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("acme/API".length);

    // Replace the selected text with a new query, as a browser keypress does.
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? 0;
    await typeText(view.win, input, input.value.slice(0, start) + "other" + input.value.slice(end));
    expect(input.value).toBe("other");
    expect(optionsOf(view.container).map((o) => o.textContent)).toEqual(["other/web"]);
  });

  test("supports ArrowDown, ArrowUp, Enter selection and Escape close", async () => {
    const { view, changes } = await mountCombobox();
    const input = inputOf(view.container);
    await focusInput(view.win, input);

    await keydown(view.win, input, "ArrowDown");
    const firstId = input.getAttribute("aria-activedescendant") ?? "";
    expect(firstId).not.toBe("");
    expect(optionsOf(view.container)[0]?.id).toBe(firstId);
    expect(optionsOf(view.container)[0]?.textContent).toBe("全部");

    await keydown(view.win, input, "ArrowDown");
    const secondId = input.getAttribute("aria-activedescendant") ?? "";
    expect(secondId).not.toBe(firstId);
    expect(optionsOf(view.container)[1]?.id).toBe(secondId);
    expect(optionsOf(view.container)[1]?.textContent).toBe("acme/API");

    await keydown(view.win, input, "ArrowUp");
    expect(input.getAttribute("aria-activedescendant")).toBe(firstId);

    await keydown(view.win, input, "ArrowDown");
    await keydown(view.win, input, "Enter");
    expect(changes).toEqual(["acme/api"]);
    expect(listboxOf(view.container)).toBeNull();
    expect(inputOf(view.container).getAttribute("aria-expanded")).toBe("false");

    await keydown(view.win, inputOf(view.container), "ArrowDown");
    expect(listboxOf(view.container)).not.toBeNull();
    await keydown(view.win, inputOf(view.container), "Escape");
    expect(listboxOf(view.container)).toBeNull();
    expect(inputOf(view.container).getAttribute("aria-expanded")).toBe("false");
    expect(changes).toEqual(["acme/api"]);
  });

  test("ignores ArrowUp, ArrowDown and Enter while IME composition is active (isComposing or keyCode 229)", async () => {
    const { view, changes } = await mountCombobox();
    const input = inputOf(view.container);
    await focusInput(view.win, input);

    await act(async () => {
      input.dispatchEvent(new view.win.CompositionEvent("compositionstart", { bubbles: true }) as unknown as Event);
    });
    const keyComposing = async (key: string, init: Record<string, unknown> = {}) => {
      await act(async () => {
        const event = new view.win.KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          isComposing: true,
          ...init,
        });
        input.dispatchEvent(event as unknown as Event);
      });
      await act(async () => {});
    };

    await keyComposing("ArrowDown");
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    expect(changes).toEqual([]);
    expect(listboxOf(view.container)).not.toBeNull();

    // keyCode 229 fallback when isComposing is false (legacy IME browsers).
    await keyComposing("Enter", { isComposing: false, keyCode: 229 });
    expect(changes).toEqual([]);
    expect(listboxOf(view.container)).not.toBeNull();

    // Non-composing arrow navigation still works after composition ends, and
    // a composing Enter on an active option still cannot select it.
    await keydown(view.win, input, "ArrowDown");
    await keydown(view.win, input, "ArrowDown");
    const activeBefore = input.getAttribute("aria-activedescendant");
    expect(activeBefore).toBeTruthy();
    await keyComposing("ArrowDown");
    await keyComposing("ArrowUp");
    expect(input.getAttribute("aria-activedescendant")).toBe(activeBefore);
    await keyComposing("Enter");
    expect(changes).toEqual([]);
    expect(listboxOf(view.container)).not.toBeNull();

    await act(async () => {
      input.dispatchEvent(new view.win.CompositionEvent("compositionend", { bubbles: true }) as unknown as Event);
    });
    await keydown(view.win, input, "Enter");
    expect(changes).toEqual(["acme/api"]);
    expect(listboxOf(view.container)).toBeNull();
  });

  test("closes on outside interaction and never opens when disabled", async () => {
    const { view } = await mountCombobox();
    const outside = view.win.document.createElement("button");
    view.win.document.body.appendChild(outside);
    await focusInput(view.win, inputOf(view.container));
    expect(listboxOf(view.container)).not.toBeNull();
    await press(view.win, outside as unknown as Element);
    expect(listboxOf(view.container)).toBeNull();
    outside.remove();

    const locked = await mountCombobox({ disabled: true });
    const input = inputOf(locked.view.container);
    expect(input.disabled).toBe(true);
    await focusInput(locked.view.win, input);
    await press(locked.view.win, input);
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(listboxOf(locked.view.container)).toBeNull();
  });
});
