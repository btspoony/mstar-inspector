import { afterEach, describe, expect, test } from "bun:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { type Element as DomElement, type Window } from "happy-dom";
import { RuntimePage } from "../../src/spa/admin/RuntimePage";
import { installDom } from "./dom";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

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

const RETENTION = { value: 168, min: 1, max: 720, degraded: false };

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
      globalThis.fetch = realFetch;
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

describe("runtime page gate secrets retention card", () => {
  test("the field shows the default value and the 1..720 range bounds", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, gateSecretsRetentionHours: RETENTION }, () => json({})),
    );
    const input = surface.container.querySelector("#gate-secrets-retention-hours") as unknown as HTMLInputElement;
    expect(input.value).toBe("168");
    expect(input.min).toBe("1");
    expect(input.max).toBe("720");
    expect(input.required).toBe(true);
    expect(surface.container.querySelector('[data-gate-secrets-retention="range"]')?.textContent).toContain(
      "1–720 hours",
    );
    expect(surface.container.querySelector('[data-gate-secrets-retention="current"]')?.textContent).toContain(
      "168",
    );
    await surface.close();
  });

  test("one save fires exactly one PATCH and shows the stored value", async () => {
    const surface = await mountPage(
      runtimeRespond(
        { ...RUNTIME, gateSecretsRetentionHours: RETENTION },
        () => json({ gateSecretsRetentionHours: 24 }),
      ),
    );
    await surface.type("#gate-secrets-retention-hours", "24");
    await surface.submit("#gate-secrets-retention-hours");

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([
      { url: "/_internal_admin/api/runtime", method: "PATCH", body: { gateSecretsRetentionHours: 24 } },
    ]);
    expect(surface.text()).toContain("Saved.");
    expect(surface.container.querySelector('[data-gate-secrets-retention="current"]')?.textContent).toContain(
      "24",
    );
    await surface.close();
  });

  test("a refused value shows the server's detail and keeps the stored value", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, gateSecretsRetentionHours: RETENTION }, () =>
        json({ error: "gate_secrets_retention_hours must be an integer in 1..720" }, 400),
      ),
    );
    await surface.type("#gate-secrets-retention-hours", "721");
    await surface.submit("#gate-secrets-retention-hours");

    expect(surface.text()).toContain("Could not change the gate secrets retention window.");
    expect(surface.text()).toContain("gate_secrets_retention_hours must be an integer in 1..720");
    expect(surface.container.querySelector('[data-gate-secrets-retention="current"]')?.textContent).toContain(
      "168",
    );
    await surface.close();
  });

  test("an empty draft cannot be submitted and sends no PATCH", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, gateSecretsRetentionHours: RETENTION }, () => json({})),
    );
    await surface.type("#gate-secrets-retention-hours", "");
    await surface.submit("#gate-secrets-retention-hours");

    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([]);
    expect(surface.container.querySelector('[data-gate-secrets-retention="current"]')?.textContent).toContain(
      "168",
    );
    await surface.close();
  });

  test("a degraded read leaves the input empty, warns and hides the current value", async () => {
    const surface = await mountPage(
      runtimeRespond(
        { ...RUNTIME, gateSecretsRetentionHours: { ...RETENTION, degraded: true } },
        () => json({}),
      ),
    );
    const input = surface.container.querySelector("#gate-secrets-retention-hours") as unknown as HTMLInputElement;
    expect(input.value).toBe("");
    expect(surface.text()).toContain("The stored gate secrets retention window could not be read");
    expect(surface.container.querySelector('[data-gate-secrets-retention="current"]')).toBeNull();
    expect(surface.container.querySelector('[data-gate-secrets-retention="range"]')).not.toBeNull();

    await surface.submit("#gate-secrets-retention-hours");
    expect(surface.sent.filter((request) => request.method === "PATCH")).toEqual([]);
    await surface.close();
  });

  test("an older server without the field renders the page without the card", async () => {
    const surface = await mountPage(runtimeRespond(RUNTIME, () => json({})));
    expect(surface.container.querySelector("#gate-secrets-retention-hours")).toBeNull();
    expect(surface.container.querySelector("#system-concurrency")).not.toBeNull();
    await surface.close();
  });

  test("the zh_CN face draws the dictionary copy", async () => {
    const surface = await mountPage(
      runtimeRespond({ ...RUNTIME, gateSecretsRetentionHours: RETENTION }, () => json({})),
      "zh_CN",
    );
    expect(surface.text()).toContain("门禁密钥保留时长");
    expect(surface.text()).toContain("允许范围：1–720 小时");
    await surface.close();
  });
});
