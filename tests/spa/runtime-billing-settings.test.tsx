import { describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window } from "happy-dom";
import { RuntimePage } from "../../src/spa/admin/RuntimePage";
import { installDom } from "./dom";

type Sent = { url: string; method: string; body: unknown };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const DURATION_REPORT = {
  window: { days: 30, startMs: 0, endMs: 1 },
  sampleSize: 0,
  total: null,
  phases: { queueWait: null, execution: null, publication: null },
  excluded: {
    "check-open-at-settle": 0,
    "no-settlement-record": 0,
    "no-boundary": 0,
    unsettled: 0,
    "pre-prepare": 0,
  },
  cutoff: null,
};

const GRACE = { hours: 72, min: 1, max: 720, degraded: false };
const LOW_BALANCE = { percent: 20, min: 1, max: 100, degraded: false };

type Surface = {
  win: Window;
  container: DomElement;
  sent: Sent[];
  text: () => string;
  type: (selector: string, value: string) => Promise<void>;
  submit: (selector: string) => Promise<void>;
  click: (node: DomElement | null) => Promise<void>;
  openSelect: (trigger: DomElement | null) => Promise<void>;
  pickOption: (label: string) => Promise<DomElement | null>;
  close: () => Promise<void>;
};

async function mountPage(
  respond: (request: Sent) => Response | Promise<Response>,
  locale: "en" | "zh_CN" = "en",
): Promise<Surface> {
  const { win, cleanup } = installDom("http://localhost/_internal_admin");
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request: Sent = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    sent.push(request);
    return respond(request);
  }) as typeof fetch;

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  await act(async () => root.render(createElement(RuntimePage, { locale })));
  await act(async () => {});

  const type = async (selector: string, value: string) => {
    const input = container.querySelector(selector);
    const setValue = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setValue?.call(input, value);
      input?.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    await act(async () => {});
  };
  const submit = async (selector: string) => {
    const form = container.querySelector(selector)?.closest("form");
    await act(async () => {
      form?.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {});
  };
  const click = async (node: DomElement | null) => {
    await act(async () => {
      node?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await act(async () => {});
  };
  const openSelect = async (trigger: DomElement | null) => {
    await act(async () => {
      trigger?.dispatchEvent(
        new win.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
      );
      trigger?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
  };
  const pickOption = async (label: string): Promise<DomElement | null> => {
    const option = [...win.document.querySelectorAll('[role="option"]')].find(
      (node) => node.textContent === label,
    ) as unknown as DomElement | undefined;
    await act(async () => {
      option?.dispatchEvent(
        new win.PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }),
      );
      option?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await act(async () => {});
    return option ?? null;
  };

  return {
    win,
    container,
    sent,
    text: () => container.textContent ?? "",
    type,
    submit,
    click,
    openSelect,
    pickOption,
    close: async () => {
      await act(async () => root.unmount());
      cleanup();
    },
  };
}

function runtimeRespond(
  runtime: Record<string, unknown>,
  patch: (body: unknown) => Response,
) {
  return (request: Sent): Response => {
    if (request.url.startsWith("/_internal_admin/api/runtime/duration-report")) {
      return json(DURATION_REPORT);
    }
    if (request.method === "PATCH") return patch(request.body);
    return json(runtime);
  };
}

const RUNTIME = { concurrency: 24, min: 1, max: 256, degraded: false };
const WORKSPACE_CONCURRENCY = { value: 16, min: 1, max: 32, degraded: false };
const MULTI_PUSH = {
  strategy: "preempt",
  debounceMs: 8000,
  strategies: ["preempt", "coalesce_wait"],
  debounceMin: 0,
  debounceMax: 60000,
  degraded: false,
};

function cardButton(surface: Surface, selector: string, label: string): DomElement | null {
  const form = surface.container.querySelector(selector)?.closest("form");
  return [...(form?.querySelectorAll("button") ?? [])].find((node) => node.textContent === label) ?? null;
}

describe("runtime page past-due grace card", () => {
  test("the field shows the stored value and one save fires exactly one PATCH", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, billingPastDueGraceHours: GRACE }, () => json({ billingPastDueGraceHours: 24 })),
    );
    const input = surface.container.querySelector("#billing-grace-hours") as unknown as HTMLInputElement;
    expect(input.value).toBe("72");
    expect(surface.text()).toContain("Pinned on the next past-due event: 72 hours.");

    await surface.type("#billing-grace-hours", "24");
    await surface.submit("#billing-grace-hours");

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { billingPastDueGraceHours: 24 } },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(surface.text()).toContain("Pinned on the next past-due event: 24 hours.");
    await surface.close();
  });

  test("a refused value shows the server's detail and keeps the stored value", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, billingPastDueGraceHours: GRACE }, () =>
        json({ error: "past_due_grace_hours must be an integer in 1..720" }, 400),
      ),
    );
    await surface.type("#billing-grace-hours", "721");
    await surface.submit("#billing-grace-hours");

    expect(surface.text()).toContain("Could not change the past-due grace window.");
    expect(surface.text()).toContain("past_due_grace_hours must be an integer in 1..720");
    expect(surface.text()).toContain("Pinned on the next past-due event: 72 hours.");
    await surface.close();
  });

  test("a degraded read shows the default and offers a retry instead of claiming a value", async () => {
    const surface = await mountPage(
      runtimeRespond(
        { ...RUNTIME, billingPastDueGraceHours: { ...GRACE, degraded: true } },
        () => json({}),
      ),
    );
    const input = surface.container.querySelector("#billing-grace-hours") as unknown as HTMLInputElement;
    expect(input.value).toBe("");
    expect(surface.text()).toContain("The stored past-due grace window could not be read");
    expect(surface.container.querySelector('[data-billing-grace="current"]')).toBeNull();
    await surface.close();
  });

  test("an older server without the field renders the page without the card", async () => {
    const surface = await mountPage(runtimeRespond(RUNTIME, () => json({})));
    expect(surface.container.querySelector("#billing-grace-hours")).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });

  test("the zh_CN face draws the dictionary copy", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, billingPastDueGraceHours: GRACE }, () => json({})),
      "zh_CN",
    );
    expect(surface.text()).toContain("逾期宽限期");
    await surface.close();
  });
});

describe("runtime page low-balance warning card", () => {
  test("the field shows the stored threshold and one save fires exactly one PATCH", async () => {
    const surface = await mountPage(
      runtimeRespond(
        { ...RUNTIME, billingLowBalanceWarnPercent: LOW_BALANCE },
        () => json({ billingLowBalanceWarnPercent: 15 }),
      ),
    );
    const input = surface.container.querySelector(
      "#billing-low-balance-percent",
    ) as unknown as HTMLInputElement;
    expect(input.value).toBe("20");
    expect(surface.text()).toContain(
      "Workspaces whose used plus reserved Credits reach 20% of the total are warned.",
    );

    await surface.type("#billing-low-balance-percent", "15");
    await surface.submit("#billing-low-balance-percent");

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { billingLowBalanceWarnPercent: 15 },
      },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(surface.text()).toContain(
      "Workspaces whose used plus reserved Credits reach 15% of the total are warned.",
    );
    await surface.close();
  });

  test("a refused threshold shows the server's detail and keeps the stored threshold", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, billingLowBalanceWarnPercent: LOW_BALANCE }, () =>
        json({ error: "billingLowBalanceWarnPercent must be an integer in 1..100" }, 400),
      ),
    );
    await surface.type("#billing-low-balance-percent", "101");
    await surface.submit("#billing-low-balance-percent");

    expect(surface.text()).toContain("Could not change the low-balance warning threshold.");
    expect(surface.text()).toContain("billingLowBalanceWarnPercent must be an integer in 1..100");
    expect(surface.text()).toContain(
      "Workspaces whose used plus reserved Credits reach 20% of the total are warned.",
    );
    await surface.close();
  });

  test("a degraded read shows an empty input and a retry instead of claiming a threshold", async () => {
    const surface = await mountPage(
      runtimeRespond(
        { ...RUNTIME, billingLowBalanceWarnPercent: { ...LOW_BALANCE, degraded: true } },
        () => json({}),
      ),
    );
    const input = surface.container.querySelector(
      "#billing-low-balance-percent",
    ) as unknown as HTMLInputElement;
    expect(input.value).toBe("");
    expect(surface.text()).toContain("The stored low-balance warning threshold could not be read");
    expect(surface.container.querySelector('[data-billing-low-balance="current"]')).toBeNull();
    await surface.close();
  });

  test("an older server without the field renders the page without the card", async () => {
    const surface = await mountPage(runtimeRespond(RUNTIME, () => json({})));
    expect(surface.container.querySelector("#billing-low-balance-percent")).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });
});

describe("runtime page platform scheduling cards", () => {
  test("workspace concurrency saves only when dirty, cancels back, and reads back the saved value", async () => {
    let stored = { ...WORKSPACE_CONCURRENCY };
    const respond = runtimeRespond({ ...RUNTIME, workspaceConcurrency: stored }, (body) => {
      const group =
        typeof body === "object" && body !== null && "workspaceConcurrency" in body
          ? body.workspaceConcurrency
          : undefined;
      const next =
        typeof group === "object" &&
        group !== null &&
        "value" in group &&
        typeof group.value === "number"
          ? group.value
          : null;
      if (next === null) return json({ error: "workspaceConcurrency is missing" }, 400);
      stored = { ...stored, value: next, degraded: false };
      return json({ workspaceConcurrency: stored });
    });
    const surface = await mountPage((request) => {
      if (request.method === "GET") {
        return runtimeRespond({ ...RUNTIME, workspaceConcurrency: stored }, () => json({}))(request);
      }
      return respond(request);
    });
    const input = surface.container.querySelector("#workspace-concurrency") as unknown as HTMLInputElement;
    expect(input.value).toBe("16");
    expect(surface.text()).toContain("Effective for each workspace: 16.");
    expect(cardButton(surface, "#workspace-concurrency", "Save")?.hasAttribute("disabled")).toBe(true);

    await surface.type("#workspace-concurrency", "20");
    expect(cardButton(surface, "#workspace-concurrency", "Save")?.hasAttribute("disabled")).toBe(false);
    await surface.click(cardButton(surface, "#workspace-concurrency", "Cancel"));
    expect(input.value).toBe("16");
    expect(cardButton(surface, "#workspace-concurrency", "Save")?.hasAttribute("disabled")).toBe(true);

    await surface.type("#workspace-concurrency", "24");
    await surface.click(cardButton(surface, "#workspace-concurrency", "Save"));
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { workspaceConcurrency: { value: 24 } },
      },
    ]);
    expect(input.value).toBe("24");
    expect(surface.text()).toContain("Saved.");
    expect(surface.text()).toContain("Effective for each workspace: 24.");
    expect(cardButton(surface, "#workspace-concurrency", "Save")?.hasAttribute("disabled")).toBe(true);
    await surface.close();

    const refreshed = await mountPage(runtimeRespond({ ...RUNTIME, workspaceConcurrency: stored }, () => json({})));
    expect(
      (refreshed.container.querySelector("#workspace-concurrency") as unknown as HTMLInputElement).value,
    ).toBe("24");
    expect(refreshed.text()).toContain("Effective for each workspace: 24.");
    await refreshed.close();
  });

  test("workspace concurrency shows validation and server refusal feedback and keeps the stored value", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, workspaceConcurrency: WORKSPACE_CONCURRENCY }, () =>
        json({ error: "concurrency must be an integer in 1..32" }, 400),
      ),
    );
    await surface.type("#workspace-concurrency", "99");
    expect(surface.text()).toContain("Enter a whole number from 1 to 32.");
    expect(cardButton(surface, "#workspace-concurrency", "Save")?.hasAttribute("disabled")).toBe(true);
    await surface.submit("#workspace-concurrency");
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([]);

    await surface.type("#workspace-concurrency", "20");
    await surface.click(cardButton(surface, "#workspace-concurrency", "Save"));
    expect(surface.text()).toContain("Could not change the workspace default concurrency.");
    expect(surface.text()).toContain("concurrency must be an integer in 1..32");
    expect(surface.text()).toContain("Effective for each workspace: 16.");
    await surface.close();
  });

  test("workspace concurrency degraded read warns, blanks the field and allows a repair save", async () => {
    const surface = await mountPage(
      runtimeRespond(
        { ...RUNTIME, workspaceConcurrency: { ...WORKSPACE_CONCURRENCY, degraded: true } },
        () => json({ workspaceConcurrency: { value: 8, min: 1, max: 32, degraded: false } }),
      ),
    );
    const input = surface.container.querySelector("#workspace-concurrency") as unknown as HTMLInputElement;
    expect(input.value).toBe("");
    expect(surface.text()).toContain("The stored workspace default concurrency could not be read");
    expect(surface.container.querySelector('[data-workspace-concurrency="current"]')).toBeNull();
    await surface.type("#workspace-concurrency", "8");
    await surface.click(cardButton(surface, "#workspace-concurrency", "Save"));
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { workspaceConcurrency: { value: 8 } },
      },
    ]);
    expect(input.value).toBe("8");
    expect(surface.text()).toContain("Effective for each workspace: 8.");
    await surface.close();
  });

  test("multi-push renders localized strategy options, saves once when dirty and reads back", async () => {
    let stored = { ...MULTI_PUSH };
    const read = () => runtimeRespond({ ...RUNTIME, multiPush: stored }, () => json({}));
    const respond = (request: Sent): Response => {
      if (request.method === "PATCH") {
        const group =
          typeof request.body === "object" && request.body !== null && "multiPush" in request.body
            ? request.body.multiPush
            : undefined;
        const strategy =
          typeof group === "object" &&
          group !== null &&
          "strategy" in group &&
          (group.strategy === "preempt" || group.strategy === "coalesce_wait")
            ? group.strategy
            : null;
        const debounceMs =
          typeof group === "object" &&
          group !== null &&
          "debounceMs" in group &&
          typeof group.debounceMs === "number"
            ? group.debounceMs
            : null;
        if (strategy === null || debounceMs === null) {
          return json({ error: "multiPush is missing" }, 400);
        }
        stored = { ...stored, strategy, debounceMs, degraded: false };
        return json({ multiPush: stored });
      }
      return read()(request);
    };
    const surface = await mountPage(respond);
    const debounce = surface.container.querySelector("#multi-push-debounce-ms") as unknown as HTMLInputElement;
    const trigger = surface.container.querySelector("#multi-push-strategy");
    expect(debounce.value).toBe("8000");
    expect(trigger?.textContent).toContain("Take over running review");
    expect(surface.text()).toContain("Effective on the next push: Take over running review, debounce 8000 ms.");
    expect(surface.text()).not.toContain("preempt");
    expect(surface.text()).not.toContain("coalesce_wait");
    expect(cardButton(surface, "#multi-push-debounce-ms", "Save")?.hasAttribute("disabled")).toBe(true);

    await surface.type("#multi-push-debounce-ms", "5000");
    expect(cardButton(surface, "#multi-push-debounce-ms", "Save")?.hasAttribute("disabled")).toBe(false);
    await surface.click(cardButton(surface, "#multi-push-debounce-ms", "Cancel"));
    expect(debounce.value).toBe("8000");

    await surface.openSelect(trigger);
    const optionLabels = [...surface.win.document.querySelectorAll('[role="option"]')].map(
      (node) => node.textContent,
    );
    expect(optionLabels).toEqual(["Take over running review", "Wait for running review"]);
    await surface.pickOption("Wait for running review");
    expect(surface.text()).not.toContain("coalesce_wait");
    await surface.type("#multi-push-debounce-ms", "0");
    await surface.click(cardButton(surface, "#multi-push-debounce-ms", "Save"));
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      {
        url: "/_internal_admin/api/runtime",
        method: "PATCH",
        body: { multiPush: { strategy: "coalesce_wait", debounceMs: 0 } },
      },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(surface.text()).toContain("Effective on the next push: Wait for running review, debounce 0 ms.");
    expect(cardButton(surface, "#multi-push-debounce-ms", "Save")?.hasAttribute("disabled")).toBe(true);
    await surface.close();

    const refreshed = await mountPage(read());
    expect(
      (refreshed.container.querySelector("#multi-push-debounce-ms") as unknown as HTMLInputElement).value,
    ).toBe("0");
    expect(refreshed.container.querySelector("#multi-push-strategy")?.textContent).toContain(
      "Wait for running review",
    );
    expect(refreshed.text()).not.toContain("preempt");
    expect(refreshed.text()).not.toContain("coalesce_wait");
    await refreshed.close();
  });

  test("multi-push validates the debounce and reports a server refusal without losing the stored pair", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, multiPush: MULTI_PUSH }, () =>
        json({ error: "rapid push debounce must be an integer in 0..60000" }, 400),
      ),
    );
    await surface.type("#multi-push-debounce-ms", "60001");
    expect(surface.text()).toContain("Enter a whole number from 0 to 60000.");
    expect(cardButton(surface, "#multi-push-debounce-ms", "Save")?.hasAttribute("disabled")).toBe(true);
    await surface.submit("#multi-push-debounce-ms");
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([]);

    await surface.type("#multi-push-debounce-ms", "4000");
    await surface.click(cardButton(surface, "#multi-push-debounce-ms", "Save"));
    expect(surface.text()).toContain("Could not change the multi-push settings.");
    expect(surface.text()).toContain("rapid push debounce must be an integer in 0..60000");
    expect(surface.text()).toContain("Effective on the next push: Take over running review, debounce 8000 ms.");
    await surface.close();
  });

  test("the zh_CN scheduling cards use localized labels and never raw strategy values", async () => {
    const surface = await mountPage(
      runtimeRespond(
        { ...RUNTIME, workspaceConcurrency: WORKSPACE_CONCURRENCY, multiPush: MULTI_PUSH },
        () => json({}),
      ),
      "zh_CN",
    );
    expect(surface.text()).toContain("工作区默认并发");
    expect(surface.text()).toContain("多推送策略");
    expect(surface.container.querySelector("#multi-push-strategy")?.textContent).toContain(
      "抢占正在运行的审查",
    );
    expect(surface.text()).toContain("下一次推送生效值：抢占正在运行的审查，防抖 8000 毫秒。");
    expect(surface.text()).not.toContain("preempt");
    expect(surface.text()).not.toContain("coalesce_wait");
    await surface.openSelect(surface.container.querySelector("#multi-push-strategy"));
    const optionLabels = [...surface.win.document.querySelectorAll('[role="option"]')].map(
      (node) => node.textContent,
    );
    expect(optionLabels).toEqual(["抢占正在运行的审查", "等待正在运行的审查"]);
    await surface.close();
  });

  test("an older server without the scheduling groups hides only those cards", async () => {
    const surface = await mountPage(runtimeRespond(RUNTIME, () => json({})));
    expect(surface.container.querySelector("#workspace-concurrency")).toBeNull();
    expect(surface.container.querySelector("#multi-push-debounce-ms")).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });
});
