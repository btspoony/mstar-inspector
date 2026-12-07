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

type Surface = {
  win: Window;
  container: DomElement;
  sent: Sent[];
  text: () => string;
  type: (selector: string, value: string) => Promise<void>;
  submit: (selector: string) => Promise<void>;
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

  return {
    win,
    container,
    sent,
    text: () => container.textContent ?? "",
    type,
    submit,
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
