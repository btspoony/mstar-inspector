import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  ApiError,
  fetchJson,
  patchJson,
  postForm,
  postJson,
  putJson,
  refreshAppMetadata,
} from "../../src/spa/api";
import { cachedApiJson } from "../../src/spa/query-cache";
import { installDom } from "./dom";

const originalFetch = globalThis.fetch;
let dom: ReturnType<typeof installDom>;

beforeEach(() => {
  dom = installDom("https://inspector.example/dashboard/acme/apps");
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  dom.cleanup();
});

const requests: Array<[string, () => Promise<unknown>]> = [
  ["GET", () => fetchJson("/dashboard/acme/api/apps")],
  ["form POST", () => postForm("/dashboard/acme/apps/1/settings", { op: "save" })],
  ["PUT", () => putJson("/dashboard/acme/api/settings", { enabled: true })],
  ["JSON POST", () => postJson("/dashboard/acme/api/apps", { name: "example" })],
];

test.each(requests)("%s rejects an opaque session redirect and navigates to login without reading its body", async (_name, request) => {
  const response = Response.error();
  Object.defineProperty(response, "type", { value: "opaqueredirect" });
  const read = spyOn(response, "text");
  const navigate = spyOn(dom.win.location, "replace").mockImplementation(() => {});
  globalThis.fetch = (async () => response) as unknown as typeof fetch;
  const failure = await request().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ApiError);
  expect((failure as ApiError).cause).toBe("unauthorized");
  expect(navigate).toHaveBeenCalledWith("/dashboard/login");
  expect(read).not.toHaveBeenCalled();
});

test("fetchJson classifies 401, 403, 5xx, other 4xx, network and contract failures", async () => {
  const cases: Array<[string, () => Response, number, string, string]> = [
    ["401", () => new Response('{"error":"expired"}', { status: 401 }), 401, '{"error":"expired"}', "unauthorized"],
    ["403", () => new Response('{"error":"denied"}', { status: 403 }), 403, '{"error":"denied"}', "forbidden"],
    ["500", () => new Response("boom", { status: 500 }), 500, "boom", "server"],
    ["429", () => new Response("slow down", { status: 429 }), 429, "slow down", "http"],
    ["bad json", () => new Response("not json", { status: 200 }), 200, "", "contract"],
  ];
  for (const [name, response, status, body, cause] of cases) {
    globalThis.fetch = (async () => response()) as unknown as typeof fetch;
    const failure = await fetchJson("/dashboard/acme/api/apps").catch((error: unknown) => error);
    expect(failure, name).toBeInstanceOf(ApiError);
    expect(failure, name).toMatchObject({ status, body, cause });
  }

  globalThis.fetch = (async () => {
    throw new TypeError("failed to fetch");
  }) as unknown as typeof fetch;
  const network = await fetchJson("/dashboard/acme/api/apps").catch((error: unknown) => error);
  expect(network).toBeInstanceOf(ApiError);
  expect(network).toMatchObject({ status: 0, body: "", cause: "network", message: "failed to fetch" });
});

test.each(requests)("%s preserves a successful JSON response", async (name, request) => {
  const body = JSON.stringify({ ok: true });
  globalThis.fetch = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
  expect(await request()).toEqual(name === "GET" ? { ok: true } : { status: 200, body });
});

test.each(requests)("%s keeps an ordinary 4xx as a refusal without navigation", async (name, request) => {
  const body = JSON.stringify({ message: "Not allowed" });
  const navigate = spyOn(dom.win.location, "replace").mockImplementation(() => {});
  globalThis.fetch = (async () => new Response(body, { status: 403 })) as unknown as typeof fetch;
  if (name === "GET") {
    await expect(request()).rejects.toMatchObject({ status: 403, body });
  } else {
    expect(await request()).toEqual({ status: 403, body });
  }
  expect(navigate).not.toHaveBeenCalled();
});

test("a readable redirect retains its server-provided destination", async () => {
  const navigate = spyOn(dom.win.location, "replace").mockImplementation(() => {});
  globalThis.fetch = (async () => new Response(null, {
    status: 302, headers: { Location: "/dashboard/login" },
  })) as unknown as typeof fetch;
  await expect(postForm("/dashboard/acme/settings", {})).rejects.toMatchObject({ status: 302 });
  expect(navigate).toHaveBeenCalledWith("/dashboard/login");
});

test("an empty successful form response remains successful", async () => {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
  expect(await postForm("/dashboard/acme/settings", {})).toEqual({ status: 204, body: "" });
});

async function warm(url: string): Promise<void> {
  await cachedApiJson(url).promise;
}

function ok(): void {
  globalThis.fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
}

test("a successful targets write drops exactly the reads it moved", async () => {
  ok();
  await warm("/dashboard/acme/api/targets");
  await warm("/dashboard/acme/api/insights?window=30");
  await warm("/dashboard/acme/api/pull-requests");
  await warm("/dashboard/acme/api/apps");
  await postJson("/dashboard/acme/api/targets", { repo_id: 1 });
  expect(cachedApiJson("/dashboard/acme/api/targets").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/insights?window=30").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/pull-requests").snapshot).toBeNull();
  // A target's repository facts show in the Apps read, so the write drops it too.
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).toBeNull();
});

test("the default-App write drops the App and bot reads", async () => {
  ok();
  await warm("/dashboard/acme/api/apps");
  await warm("/dashboard/acme/api/review-bots");
  await patchJson("/dashboard/acme/api/default-app", { bot_id: "bot_1" });
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/review-bots").snapshot).toBeNull();
});

test("a settings write drops the settings prefix only", async () => {
  ok();
  await warm("/dashboard/acme/api/settings/review-usage");
  await warm("/dashboard/acme/api/settings/name");
  await warm("/dashboard/acme/api/apps");
  await putJson("/dashboard/acme/api/settings/name", { name: "Acme" });
  expect(cachedApiJson("/dashboard/acme/api/settings/review-usage").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/settings/name").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).not.toBeNull();
});

test("a member write drops the member read and leaves Apps warm", async () => {
  ok();
  await warm("/dashboard/acme/api/members");
  await warm("/dashboard/acme/api/apps");
  await postForm("/dashboard/acme/members/remove", { userId: "u_1" });
  expect(cachedApiJson("/dashboard/acme/api/members").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).not.toBeNull();
});

test("deleting the workspace clears every cached read", async () => {
  ok();
  await warm("/dashboard/acme/api/apps");
  await warm("/dashboard/acme/api/targets");
  await postForm("/dashboard/acme/api/workspace/delete", {});
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/targets").snapshot).toBeNull();
});

test("a refused write leaves the cache warm", async () => {
  ok();
  await warm("/dashboard/acme/api/targets");
  globalThis.fetch = (async () => new Response('{"error":"no"}', { status: 403 })) as unknown as typeof fetch;
  expect(await postJson("/dashboard/acme/api/targets", {})).toEqual({ status: 403, body: '{"error":"no"}' });
  expect(cachedApiJson("/dashboard/acme/api/targets").snapshot).not.toBeNull();
});

test("an App write drops the App and workspace PR reads", async () => {
  ok();
  await warm("/dashboard/acme/api/apps");
  await warm("/dashboard/acme/api/pull-requests");
  await warm("/dashboard/acme/api/review-bots");
  await postJson("/dashboard/acme/api/apps", { name: "example" });
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/pull-requests").snapshot).toBeNull();
  expect(cachedApiJson("/dashboard/acme/api/review-bots").snapshot).toBeNull();
});

test("a successful metadata refresh drops the App list; a refusal keeps it warm", async () => {
  ok();
  await warm("/dashboard/acme/api/apps");
  expect(await refreshAppMetadata("/dashboard/acme", 7)).toEqual({ ok: true, body: "{}" });
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).toBeNull();

  await warm("/dashboard/acme/api/apps");
  globalThis.fetch = (async () => new Response('{"error":"no"}', { status: 403 })) as unknown as typeof fetch;
  expect(await refreshAppMetadata("/dashboard/acme", 7)).toEqual({ ok: false, body: '{"error":"no"}' });
  expect(cachedApiJson("/dashboard/acme/api/apps").snapshot).not.toBeNull();
});
