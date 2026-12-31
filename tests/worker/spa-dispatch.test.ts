import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { Fetcher } from "@cloudflare/workers-types";
import { stripJsonComments } from "../../scripts/check-image-inputs";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  LAST_WORKSPACE_COOKIE,
  SESSION_COOKIE,
  createSessionValue,
} from "../../src/dashboard/session";
import { LOCALE_COOKIE, t } from "../../src/i18n";
import { SPA_BOOT_MARKER, type SpaBoot } from "../../src/spa/boot";
import type { D1BatchResult, D1StatementLike } from "../../src/store/types";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { seedSupportGrant } from "../helpers/support-grants";
import { SPA_INDEX_HTML, htmlGetRequest } from "../helpers/spa";
import { CSP_STATIC, SECURITY_HEADERS } from "../../src/worker/security-headers";
import { setMaintenanceMode } from "../../src/dashboard/runtime-config-store";
import { DASHBOARD_THEME_SCRIPT, DASHBOARD_THEME_SCRIPT_SHA256 } from "../../src/dashboard/views";

function expectBaseSecurityHeaders(headers: Headers, context = ""): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(headers.get(name), `${context} ${name}`).toBe(value);
  }
}

function nonceOf(csp: string | null): string {
  const nonce = /script-src 'self' 'nonce-([^']+)'/.exec(csp ?? "")?.[1];
  if (nonce === undefined) throw new Error(`no CSP nonce in ${csp ?? "<missing>"}`);
  return nonce;
}

const SESSION_SECRET = ["test", "dashboard", "session", "secret", "32-bytes!"].join("-");
type AssetCall = { method: string; pathname: string };

function memberDbStub(): Env["DB"] {
  return {
    prepare: () => ({
      all: async () => ({ results: [] }),
      first: async () => null,
      bind: () => ({
        first: async () => ({
          id: "u-test",
          github_login: "octocat",
          role: "admin",
          created_at: new Date().toISOString(),
          invited_by: null,
        }),
        all: async () => ({ results: [] }),
      }),
    }),
  } as unknown as Env["DB"];
}

function removedMemberDbStub(): Env["DB"] {
  return {
    prepare: () => ({
      all: async () => ({ results: [] }),
      first: async () => null,
      bind: () => ({
        first: async () => null,
        all: async () => ({ results: [] }),
      }),
    }),
  } as unknown as Env["DB"];
}

function stubAssets(
  files: Record<string, string>,
  calls: AssetCall[],
): Fetcher {
  return {
    fetch: async (input: Request | URL | string) => {
      const request = input instanceof Request ? input : new Request(String(input));
      const pathname = new URL(request.url).pathname;
      calls.push({ method: request.method, pathname });
      const body = files[pathname];
      if (body === undefined) return new Response("missing", { status: 404 });
      return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  } as unknown as Fetcher;
}

function makeEnv(overrides: Partial<Env> = {}): { env: Env; calls: AssetCall[] } {
  const calls: AssetCall[] = [];
  const env: Env = {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: {
      get: async () => null,
      put: async () => {},
    } as unknown as Env["IDEMPOTENCY_KV"],
    ASSETS: stubAssets({ "/index.html": SPA_INDEX_HTML, "/app-assets/app.js": "js" }, calls),
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    ...overrides,
  };
  return { env, calls };
}

function seedWorkspace(db: TestD1, id: string, slug: string): void {
  db.raw
    .prepare(
      "INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES (?, ?, ?, NULL, ?, NULL)",
    )
    .run(id, slug, slug, new Date().toISOString());
}


function concurrentBootReads() {
  const arrived = new Set<string>();
  let release: (() => void) | null = null;
  const bothInFlight = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrive = async (kind: string): Promise<void> => {
    arrived.add(kind);
    if (arrived.size === 5) release?.();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bothInFlight,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`boot reads did not overlap: ${[...arrived]}`)), 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const respond = (query: string) => {
    if (query.includes("workspace_invites i JOIN workspaces w")) return { all: async () => { await arrive("invites"); return { results: [] }; } };
    if (query.includes("w.name AS name")) return { all: async () => { await arrive("memberships"); return { results: [] }; } };
    if (query.includes("wm.role AS role")) return { all: async () => { await arrive("workspace"); return { results: [] }; } };
    if (query.includes("FROM server_flags")) return { first: async () => { await arrive("flag"); return null; } };
    if (query.includes("SELECT * FROM users WHERE github_login")) {
      return { first: async () => ({ id: "u-test", github_login: "octocat", role: "admin", created_at: new Date().toISOString(), invited_by: null }) };
    }
    return { all: async () => ({ results: [] }), first: async () => null };
  };
  const db = {
    prepare: (query: string) => ({
      ...respond(query),
      bind: () => ({ ...respond(query), run: async () => ({ meta: { changes: 0 } }) }),
    }),
  } as unknown as Env["DB"];
  return { db, arrive };
}

describe("SPA dispatch", () => {
  test("SPA page GET with Accept: text/html fetches /index.html", async () => {
    const { env, calls } = makeEnv({ DB: memberDbStub() });
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/acme/members", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
    const body = await res.text();
    expect(body).toContain("window.__BOOT__=");
    expect(body).not.toContain(SPA_BOOT_MARKER);
  });

  test("each enumerated page GET hits ASSETS (with a session)", async () => {
    const pages: string[] = [
      "/dashboard",
      "/dashboard/acme/apps",
      "/dashboard/acme/apps/12345",
      "/dashboard/acme/repos",
      "/dashboard/acme/repos/12345",
      "/dashboard/acme/members",
      "/dashboard/login",
    ];
    for (const path of pages) {
      const { env, calls } = makeEnv({ DB: memberDbStub() });
      const session = await createSessionValue("octocat", null, SESSION_SECRET);
      const res = await worker.fetch(
        htmlGetRequest(path, { Cookie: `${SESSION_COOKIE}=${session}` }),
        env,
      );
      expect(res.status, path).toBe(200);
      expect(calls, path).toEqual([{ method: "GET", pathname: "/index.html" }]);
    }
  });

  test("workspace prs and insights GETs dispatch the SPA shell with localized titles for members", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-acme", "acme");
    seedWorkspaceMember(db, "ws-acme", "octocat", "owner");
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    for (const [segment, page] of [
      ["prs", "prs"],
      ["insights", "insights"],
    ] as const) {
      const { env, calls } = makeEnv({ DB: db as unknown as Env["DB"] });
      const path = `/dashboard/acme/${segment}`;
      const res = await worker.fetch(
        htmlGetRequest(path, { Cookie: `${SESSION_COOKIE}=${session}` }),
        env,
      );
      expect(res.status, path).toBe(200);
      expect(calls, path).toEqual([{ method: "GET", pathname: "/index.html" }]);
      const body = await res.text();
      expect(body, path).toContain("window.__BOOT__=");
      const title = t("en", "common.pageTitle", {
        page: t("en", page === "prs" ? "nav.prs" : "nav.insights"),
        brand: t("en", "nav.brand"),
      });
      expect(body, path).toContain(`<title>${title}</title>`);
    }
  });

  test("POST to an SPA path does not call ASSETS (legacy)", async () => {
    const { env, calls } = makeEnv();
    await worker.fetch(
      new Request("https://worker.local/dashboard/acme/members", {
        method: "POST",
        headers: { Accept: "text/html" },
      }),
      env,
    );
    expect(calls).toEqual([]);
  });

  test("non-page GET does not call ASSETS for index.html", async () => {
    const { env, calls } = makeEnv();
    await worker.fetch(htmlGetRequest("/dashboard/manifest/callback"), env);
    expect(calls.filter((c) => c.pathname === "/index.html")).toEqual([]);
  });

  test("GET /dashboard HTML navigation is served by SPA dispatch", async () => {
    const { env, calls } = makeEnv({ DB: memberDbStub() });
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
    expect(await res.text()).toContain("window.__BOOT__=");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  test("GET /dashboard is the SPA workbench for every Accept variant", async () => {
    for (const accept of [undefined, "*/*", "application/json", "text/html"]) {
      const { env, calls } = makeEnv({ DB: memberDbStub() });
      const session = await createSessionValue("octocat", null, SESSION_SECRET);
      const headers: Record<string, string> = { Cookie: `${SESSION_COOKIE}=${session}` };
      if (accept) headers.Accept = accept;
      const res = await worker.fetch(new Request("https://worker.local/dashboard", { headers }), env);
      expect(res.status, accept ?? "no Accept").toBe(200);
      expect(calls, accept ?? "no Accept").toEqual([{ method: "GET", pathname: "/index.html" }]);
      expect(await res.text(), accept ?? "no Accept").toContain("window.__BOOT__=");
    }
  });

  test("Accept: application/json stays on legacy", async () => {
    const { env, calls } = makeEnv();
    await worker.fetch(
      new Request("https://worker.local/dashboard/acme/members", {
        headers: { Accept: "application/json" },
      }),
      env,
    );
    expect(calls).toEqual([]);
  });

  test("default Accept */* stays on legacy (existing tests)", async () => {
    const { env, calls } = makeEnv();
    await worker.fetch(new Request("https://worker.local/dashboard/apps"), env);
    expect(calls).toEqual([]);
  });

  test("GET /app-assets/* is served from ASSETS as immutable", async () => {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(new Request("https://worker.local/app-assets/app.js"), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("js");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expectBaseSecurityHeaders(res.headers, "asset");
    expect(res.headers.get("content-security-policy")).toBe(CSP_STATIC);
    expect(res.headers.get("content-security-policy")).not.toContain("nonce-");
    expect(calls).toEqual([{ method: "GET", pathname: "/app-assets/app.js" }]);
  });

  test("wrangler runs the Worker first only on the SPA and legacy faces", () => {
    const config = JSON.parse(
      stripJsonComments(
        readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"),
      ),
    ) as { assets: Record<string, unknown>; env: { production: { assets: Record<string, unknown> } } };
    for (const assets of [config.assets, config.env.production.assets]) {
      expect(assets.run_worker_first).toEqual([
        "/dashboard*",
        "/_internal_admin*",
        "/webhook/*",
        "/healthz",
        "/setup/*",
        "/api/billing/*",
        "/api/ops/*",
        "/mcp*",
        "/.well-known/oauth-protected-resource*",
        "/.well-known/oauth-authorization-server",
        "/",
        "/index.html",
        "/admin.html",
      ]);
      expect(assets.not_found_handling).toBeUndefined();
    }
  });

  test("GET /index.html injects window.__BOOT__", async () => {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(new Request("https://worker.local/index.html"), env);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
    const body = await res.text();
    expect(body).toContain("window.__BOOT__=");
    expect(body).not.toContain(SPA_BOOT_MARKER);
  });

  test("GET / unauthed returns SPA shell with nonce CSP and security headers", async () => {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(htmlGetRequest("/"), env);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
    expectBaseSecurityHeaders(res.headers, "root unauthed");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const csp = res.headers.get("content-security-policy");
    const nonce = nonceOf(csp);
    const scriptSrc = (csp ?? "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("script-src "));
    expect(scriptSrc).toBe(`script-src 'self' 'nonce-${nonce}'`);
    expect(scriptSrc).not.toContain("unsafe-inline");
    const body = await res.text();
    expect(body).toContain(`<script nonce="${nonce}">window.__BOOT__=`);
    const themeAt = body.indexOf('localStorage.getItem("mstar.dashboard.theme")');
    const themeTagAt = body.lastIndexOf("<script", themeAt);
    expect(themeTagAt).toBeGreaterThan(-1);
    expect(body.slice(themeTagAt, themeTagAt + 60)).toContain(`<script nonce="${nonce}">`);
    expect(body).not.toContain("<script>");
    expect(body).not.toContain(SPA_BOOT_MARKER);
  });

  test("GET / authed returns SPA shell", async () => {
    const { env, calls } = makeEnv({ DB: memberDbStub() });
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
    expectBaseSecurityHeaders(res.headers, "root authed");
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const csp = res.headers.get("content-security-policy");
    const nonce = nonceOf(csp);
    const scriptSrc = (csp ?? "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("script-src "));
    expect(scriptSrc).toBe(`script-src 'self' 'nonce-${nonce}'`);
    expect(scriptSrc).not.toContain("unsafe-inline");
    const body = await res.text();
    expect(body).toContain(`<script nonce="${nonce}">window.__BOOT__=`);
    expect(body).toContain('"login":"octocat"');
    const themeAt = body.indexOf('localStorage.getItem("mstar.dashboard.theme")');
    const themeTagAt = body.lastIndexOf("<script", themeAt);
    expect(themeTagAt).toBeGreaterThan(-1);
    expect(body.slice(themeTagAt, themeTagAt + 60)).toContain(`<script nonce="${nonce}">`);
    expect(body).not.toContain("<script>");
    expect(body).not.toContain(SPA_BOOT_MARKER);
  });

  test("signed-in GET / with a workspace membership redirects to the signed-in landing", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-acme", "acme");
    seedWorkspaceMember(db, "ws-acme", "octocat", "owner");
    const { env, calls } = makeEnv({ DB: db as unknown as Env["DB"] });
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/ws-acme/prs");
    expectBaseSecurityHeaders(res.headers, "root authed landing");
    expect(calls).toEqual([]);
  });

  test("closed maintenance window answers 503 for unauthed GET /, authed GET /, and HEAD /", async () => {
    const db = createMigratedTestD1();
    seedWorkspace(db, "ws-acme", "acme");
    seedWorkspaceMember(db, "ws-acme", "octocat", "owner");
    await setMaintenanceMode(
      db,
      { enabled: true, reason: "backfill", actor: "Support-Bot" },
      "2026-11-17T09:00:00.000Z",
    );
    const { env, calls } = makeEnv({ DB: db as unknown as Env["DB"] });
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const cases: Array<[string, Request]> = [
      ["unauthed GET", htmlGetRequest("/")],
      ["authed GET", htmlGetRequest("/", { Cookie: `${SESSION_COOKIE}=${session}` })],
      ["HEAD", new Request("https://worker.local/", { method: "HEAD" })],
    ];
    for (const [label, request] of cases) {
      const res = await worker.fetch(request, env);
      expect(res.status, label).toBe(503);
      expect(res.headers.get("content-type"), label).toContain("text/html");
      expect(res.headers.get("cache-control"), label).toBe("private, no-store");
      expectBaseSecurityHeaders(res.headers, label);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp, label).toContain(`script-src 'self' 'sha256-${DASHBOARD_THEME_SCRIPT_SHA256}'`);
      expect(csp, label).not.toContain("nonce-");
      expect(csp, label).not.toContain("script-src 'self' 'unsafe-inline'");
      const html = await res.text();
      if (request.method === "GET") {
        expect(html, label).toContain(`<script>${DASHBOARD_THEME_SCRIPT}</script>`);
        expect(html, label).not.toContain("<script nonce=");
      }
    }
    expect(calls).toEqual([]);
  });

  test("removed member GET / → session and last-workspace cookies expired + 302 login", async () => {
    const { env, calls } = makeEnv({ DB: removedMemberDbStub() });
    const session = await createSessionValue("mallory", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/login");
    const setCookie = res.headers.getSetCookie();
    expect(setCookie).toHaveLength(2);
    for (const name of [SESSION_COOKIE, LAST_WORKSPACE_COOKIE]) {
      const cookie = setCookie.find((c) => c.startsWith(`${name}=;`));
      expect(cookie, name).toBeDefined();
      expect(cookie).toContain("Max-Age=0");
    }
    expect(calls).toEqual([]);
  });

  test("HEAD / returns 200 with security headers", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(new Request("https://worker.local/", { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expectBaseSecurityHeaders(res.headers, "root head");
  });

  test("theme bootstrap precedes the injected boot and the bundle in the served shell", async () => {
    const shell = await Bun.file(new URL("../../src/spa/index.html", import.meta.url)).text();
    const calls: AssetCall[] = [];
    const { env } = makeEnv({ ASSETS: stubAssets({ "/index.html": shell }, calls) });
    const res = await worker.fetch(htmlGetRequest("/dashboard/login"), env);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
    const body = await res.text();
    const bootstrapAt = body.indexOf('localStorage.getItem("mstar.dashboard.theme")');
    const bootAt = body.indexOf("window.__BOOT__=");
    expect(bootstrapAt).toBeGreaterThan(-1);
    expect(bootAt).toBeGreaterThan(-1);
    expect(bootstrapAt).toBeLessThan(bootAt);
    expect(bootstrapAt).toBeLessThan(body.indexOf("./main.tsx"));
    expect(body).toContain('if (theme === "light" || theme === "dark")');
    expect(body).not.toContain(SPA_BOOT_MARKER);
  });

  test("SPA HTML carries security headers and one nonce for the theme and boot scripts", async () => {
    const shell = await Bun.file(new URL("../../src/spa/index.html", import.meta.url)).text();
    const calls: AssetCall[] = [];
    const { env } = makeEnv({ ASSETS: stubAssets({ "/index.html": shell }, calls) });
    const res = await worker.fetch(htmlGetRequest("/dashboard/login"), env);
    expect(res.status).toBe(200);
    expectBaseSecurityHeaders(res.headers, "html");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-type")).toContain("text/html");
    const csp = res.headers.get("content-security-policy");
    const nonce = nonceOf(csp);
    const scriptSrc = (csp ?? "")
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("script-src "));
    expect(scriptSrc).toBe(`script-src 'self' 'nonce-${nonce}'`);
    expect(scriptSrc).not.toContain("unsafe-inline");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("form-action 'self' https://github.com");
    expect(csp).toContain("img-src 'self' https://avatars.githubusercontent.com");
    const body = await res.text();
    expect(body).toContain(`<script nonce="${nonce}">window.__BOOT__=`);
    const themeAt = body.indexOf('localStorage.getItem("mstar.dashboard.theme")');
    const themeTagAt = body.lastIndexOf("<script", themeAt);
    expect(body.slice(themeTagAt, themeTagAt + 60)).toContain(`<script nonce="${nonce}">`);
    expect(body).toContain('<script type="module" src="./main.tsx"></script>');
    expect(body).not.toContain("<script>");
  });

  test("SPA redirects and errors carry at least the base security headers", async () => {
    const { env } = makeEnv();
    const redirect = await worker.fetch(htmlGetRequest("/dashboard/acme/apps"), env);
    expect(redirect.status).toBe(302);
    expectBaseSecurityHeaders(redirect.headers, "redirect");

    const failed = await worker.fetch(
      htmlGetRequest("/dashboard", {
        Cookie: `${SESSION_COOKIE}=${await createSessionValue("octocat", null, SESSION_SECRET)}`,
      }),
      makeEnv({ DB: undefined }).env,
    );
    expect(failed.status).toBe(500);
    expectBaseSecurityHeaders(failed.headers, "error");
  });

  test("webhook POST is untouched", async () => {
    const { env, calls } = makeEnv();
    await worker.fetch(
      new Request("https://worker.local/webhook/acme", { method: "POST", body: "{}" }),
      env,
    );
    expect(calls).toEqual([]);
  });

  test("boot script carries locale from the mstar_locale cookie", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/login", { Cookie: `${LOCALE_COOKIE}=zh_CN` }),
      env,
    );
    const body = await res.text();
    expect(body).toContain('"locale":"zh_CN"');
  });

  test("boot marks localeExplicit only when a valid mstar_locale cookie is present", async () => {
    const { env } = makeEnv();
    const explicit = await worker.fetch(
      htmlGetRequest("/dashboard/login", { Cookie: `${LOCALE_COOKIE}=zh_CN` }),
      env,
    );
    expect(await explicit.text()).toContain('"localeExplicit":true');
    const implicit = await worker.fetch(htmlGetRequest("/dashboard/login"), env);
    expect(await implicit.text()).not.toContain("localeExplicit");
  });

  test("login HTML GET with Accept-Language zh injects locale zh_CN in boot", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/login", { "Accept-Language": "zh-CN,zh;q=0.9" }),
      env,
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('"locale":"zh_CN"');
    expect(body).toContain("window.__BOOT__=");
  });

  test("boot script carries login from the session cookie", async () => {
    const { env } = makeEnv({ DB: memberDbStub() });
    const session = await createSessionValue("octocat", "The Octocat", SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/login", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('"login":"octocat"');
    expect(body).toContain('"name":"The Octocat"');
    expect(body).not.toContain('"role":"admin"');
  });

  test("session on the shell path fails closed when D1 is unbound (500, W-001)", async () => {
    const { env } = makeEnv({ DB: undefined });
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("dashboard storage is not configured");
  });


  test("unauthenticated deep link HTML GET → 302 login with encoded return_to, no ASSETS call", async () => {
    const deepLinks = [
      "/dashboard/acme/apps",
      "/dashboard/acme/members",
      "/dashboard/acme/apps/12345",
      "/dashboard/acme/repos/12345",
      "/dashboard/acme/prs",
      "/dashboard/acme/insights",
    ];
    for (const path of deepLinks) {
      const { env, calls } = makeEnv();
      const res = await worker.fetch(htmlGetRequest(path), env);
      expect(res.status, path).toBe(302);
      const location = res.headers.get("Location") ?? "";
      expect(location.startsWith("/dashboard/login?return_to="), path).toBe(true);
      const target = new URL(location, "https://worker.local");
      expect(target.pathname, path).toBe("/dashboard/login");
      expect(target.searchParams.get("return_to"), path).toBe(path);
      expect(calls, path).toEqual([]);
    }
  });

  test("an unauthenticated deep link keeps its query string inside the encoded return_to", async () => {
    const { env, calls } = makeEnv();
    const deepLink = "/dashboard/acme/pull-requests?pr=o/r/1&rerun=1";
    const res = await worker.fetch(htmlGetRequest(deepLink), env);
    expect(res.status).toBe(302);
    const location = res.headers.get("Location") ?? "";
    expect(location.startsWith("/dashboard/login?return_to=")).toBe(true);
    const target = new URL(location, "https://worker.local");
    expect(target.pathname).toBe("/dashboard/login");
    expect(target.searchParams.get("return_to")).toBe(deepLink);
    expect(calls).toEqual([]);

    const root = await worker.fetch(htmlGetRequest("/dashboard"), env);
    expect(root.status).toBe(302);
    expect(root.headers.get("Location")).toBe("/dashboard/login");
  });

  test("unauthenticated /dashboard 302s to login for every Accept variant", async () => {
    for (const accept of [undefined, "*/*", "application/json", "text/html"]) {
      const { env, calls } = makeEnv();
      const headers: Record<string, string> = {};
      if (accept) headers.Accept = accept;
      const res = await worker.fetch(new Request("https://worker.local/dashboard", { headers }), env);
      expect(res.status, accept ?? "no Accept").toBe(302);
      expect(res.headers.get("Location"), accept ?? "no Accept").toBe("/dashboard/login");
      expect(calls, accept ?? "no Accept").toEqual([]);
    }
  });

  test("login page HTML GET without a session → 200 shell, no self-loop", async () => {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(htmlGetRequest("/dashboard/login"), env);
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
    const body = await res.text();
    expect(body).toContain("window.__BOOT__=");
    expect(body).toContain('"login":null');
  });

  test("removed member HTML navigation → session and last-workspace cookies expired + 302 login", async () => {
    const { env, calls } = makeEnv({ DB: removedMemberDbStub() });
    const session = await createSessionValue("mallory", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/login");
    const setCookie = res.headers.getSetCookie();
    expect(setCookie).toHaveLength(2);
    for (const name of [SESSION_COOKIE, LAST_WORKSPACE_COOKIE]) {
      const cookie = setCookie.find((c) => c.startsWith(`${name}=;`));
      expect(cookie, name).toBeDefined();
      expect(cookie).toContain("Max-Age=0");
    }
    expect(calls).toEqual([]);
  });

  test("removed member API/fetch → session and last-workspace cookies expired + 403 removedPage", async () => {
    const { env, calls } = makeEnv({ DB: removedMemberDbStub() });
    const session = await createSessionValue("mallory", null, SESSION_SECRET);
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard", {
        headers: { Cookie: `${SESSION_COOKIE}=${session}`, Accept: "application/json" },
      }),
      env,
    );
    expect(res.status).toBe(403);
    expectBaseSecurityHeaders(res.headers, "removed");
    const nonce = nonceOf(res.headers.get("content-security-policy"));
    const body = await res.text();
    expect(body).toContain("Your dashboard access was removed");
    expect(body).toContain(`<script nonce="${nonce}">`);
    expect(body).not.toContain("<script>");
    const setCookie = res.headers.getSetCookie();
    expect(setCookie).toHaveLength(2);
    for (const name of [SESSION_COOKIE, LAST_WORKSPACE_COOKIE]) {
      const cookie = setCookie.find((c) => c.startsWith(`${name}=;`));
      expect(cookie, name).toBeDefined();
      expect(cookie).toContain("Max-Age=0");
    }
    expect(calls).toEqual([]);
  });

  test("removed member on the login page → null-boot shell + expired session and last-workspace cookies, no self-loop", async () => {
    const { env, calls } = makeEnv({ DB: removedMemberDbStub() });
    const session = await createSessionValue("mallory", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/login", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("window.__BOOT__=");
    expect(body).toContain('"login":null');
    const setCookie = res.headers.getSetCookie();
    expect(setCookie).toHaveLength(2);
    for (const name of [SESSION_COOKIE, LAST_WORKSPACE_COOKIE]) {
      const cookie = setCookie.find((c) => c.startsWith(`${name}=;`));
      expect(cookie, name).toBeDefined();
      expect(cookie).toContain("Max-Age=0");
    }
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
  });
  test("a zh_CN shell declares its own language and title on the document", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/login", { Cookie: `${LOCALE_COOKIE}=zh_CN` }),
      env,
    );
    const body = await res.text();
    expect(body.match(/<html[^>]*>/)?.[0]).toBe('<html lang="zh-CN">');
    expect(body).toContain("<title>登录 — Morning Star Inspector</title>");
    expect(body).not.toContain('lang="en"');
  });

  test("an en shell keeps lang=en and names the page it serves", async () => {
    const { env } = makeEnv();
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/login", { Cookie: `${LOCALE_COOKIE}=en` }),
      env,
    );
    const body = await res.text();
    expect(body.match(/<html[^>]*>/)?.[0]).toBe('<html lang="en">');
    expect(body).toContain("<title>Sign in — Morning Star Inspector</title>");
  });

  test("access, discovery, eligibility, and the HTML asset load overlap after authentication", async () => {
    const { db, arrive } = concurrentBootReads();
    const { env, calls } = makeEnv({ DB: db });
    const assets = env.ASSETS!;
    env.ASSETS = {
      async fetch(url: URL) {
        await arrive("asset");
        return assets.fetch(url);
      },
    } as unknown as Fetcher;
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/acme/apps", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("window.__BOOT__=");
    expect(calls).toEqual([{ method: "GET", pathname: "/index.html" }]);
  });
});

describe("the retired targets family redirects once", () => {
  const redirects: Array<[string, string]> = [
    ["/dashboard/acme/targets", "/dashboard/acme/repos"],
    ["/dashboard/acme/targets/12345", "/dashboard/acme/repos/12345"],
    ["/dashboard/acme/targets/all", "/dashboard/acme/repos/all"],
  ];

  for (const [from, to] of redirects) {
    test(`${from} → 302 ${to}`, async () => {
      const { env, calls } = makeEnv({ DB: memberDbStub() });
      const session = await createSessionValue("octocat", null, SESSION_SECRET);
      const res = await worker.fetch(
        htmlGetRequest(from, { Cookie: `${SESSION_COOKIE}=${session}` }),
        env,
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(to);
      expect(calls).toEqual([]);
    });
  }

  test("the redirect needs no session (the destination enforces access)", async () => {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(htmlGetRequest("/dashboard/acme/targets"), env);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/acme/repos");
    expect(calls).toEqual([]);
  });
});

describe("the retired settings-tab addresses redirect once", () => {
  const redirects: Array<[string, string]> = [
    ["/dashboard/acme/apps/12345/settings", "/dashboard/acme/apps/12345?tab=settings"],
    ["/dashboard/acme/apps/12345/bot", "/dashboard/acme/apps/12345?tab=settings"],
  ];

  for (const [from, to] of redirects) {
    test(`${from} → 302 ${to}`, async () => {
      const { env, calls } = makeEnv({ DB: memberDbStub() });
      const session = await createSessionValue("octocat", null, SESSION_SECRET);
      const res = await worker.fetch(
        htmlGetRequest(from, { Cookie: `${SESSION_COOKIE}=${session}` }),
        env,
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(to);
      expect(calls).toEqual([]);
    });
  }

  test("the redirect needs no session (the destination enforces access)", async () => {
    const { env, calls } = makeEnv();
    const res = await worker.fetch(htmlGetRequest("/dashboard/acme/apps/12345/settings"), env);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard/acme/apps/12345?tab=settings");
    expect(calls).toEqual([]);
  });

  test("every other app-scoped address keeps serving its own page", async () => {
    for (const path of [
      "/dashboard/acme/apps/12345",
      "/dashboard/acme/apps/12345?tab=settings",
      "/dashboard/acme/apps/12345?tab=insights",
      "/dashboard/acme/repos/12345",
    ]) {
      const { env, calls } = makeEnv({ DB: memberDbStub() });
      const session = await createSessionValue("octocat", null, SESSION_SECRET);
      const res = await worker.fetch(htmlGetRequest(path, { Cookie: `${SESSION_COOKIE}=${session}` }), env);
      expect(res.status, path).toBe(200);
      expect(calls, path).toEqual([{ method: "GET", pathname: "/index.html" }]);
    }
  });
});

describe("SPA boot D1 wave budget and inlined supportGrants", () => {
  type WaveEvent = { kind: "batch" | "standalone"; sqls: string[] };

  function observeD1(db: TestD1): { observed: TestD1; waves: WaveEvent[]; allSqls: string[] } {
    const waves: WaveEvent[] = [];
    const allSqls: string[] = [];
    const preparedSql = new WeakMap<object, string>();
    const wrapStmt = (inner: D1StatementLike, sql: string): D1StatementLike => {
      const wrapped: D1StatementLike = {
        bind(...values: unknown[]) {
          return wrapStmt(inner.bind(...values), sql);
        },
        async first<T = Record<string, unknown>>() {
          waves.push({ kind: "standalone", sqls: [sql] });
          return inner.first<T>();
        },
        async all<T = Record<string, unknown>>() {
          waves.push({ kind: "standalone", sqls: [sql] });
          return inner.all<T>();
        },
        async run<T = Record<string, unknown>>() {
          waves.push({ kind: "standalone", sqls: [sql] });
          return inner.run<T>();
        },
      };
      preparedSql.set(wrapped, sql);
      return wrapped;
    };
    const observed = {
      raw: db.raw,
      boundValueCounts: db.boundValueCounts,
      prepare(query: string) {
        allSqls.push(query);
        return wrapStmt(db.prepare(query), query);
      },
      async batch(statements: D1StatementLike[]): Promise<D1BatchResult[]> {
        waves.push({
          kind: "batch",
          sqls: statements.map((s) => preparedSql.get(s) ?? "<unknown>"),
        });
        return db.batch(
          statements.map((stmt) => ({
            bind: stmt.bind.bind(stmt),
            first: stmt.first.bind(stmt),
            all: stmt.all.bind(stmt),
            run: async <T = Record<string, unknown>>() => {
              const before = waves.length;
              const result = await stmt.run<T>();
              if (waves.length > before) waves.pop();
              return result;
            },
          })),
        );
      },
    } as TestD1;
    return { observed, waves, allSqls };
  }

  function bootOf(html: string): SpaBoot {
    const json = /window\.__BOOT__=(\{.*?\});<\/script>/s.exec(html)?.[1];
    if (json === undefined) throw new Error("no __BOOT__ in response");
    return JSON.parse(json) as SpaBoot;
  }

  function seedSaasProFixture() {
    const db = createMigratedTestD1();
    const now = new Date().toISOString();
    const userId = "user-dana";
    db.raw
      .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES (?, 'dana', 'member', ?, NULL)")
      .run(userId, now);
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at, deleted_at) VALUES ('ws-acme', 'acme', 'Acme', ?, ?, NULL)")
      .run(userId, now);
    db.raw
      .prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES ('ws-acme', ?, 'owner', ?)")
      .run(userId, now);
    db.raw
      .prepare("INSERT INTO workspace_subscriptions (workspace_id, plan_id, status, created_at, updated_at) VALUES ('ws-acme', 'pro', 'active', ?, ?)")
      .run(now, now);
    db.raw
      .prepare("INSERT INTO users (id, github_login, role, created_at, invited_by) VALUES ('user-op', 'support-bot', 'member', ?, NULL)")
      .run(now);
    return db;
  }

  test("member SPA shell completes in <= 2 D1 waves with zero getProAppLimit / countFreeMembershipsForLogin queries and inlined supportGrants", async () => {
    const db = seedSaasProFixture();
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    await seedSupportGrant(db, {
      workspaceId: "ws-acme",
      operatorLogin: "support-bot",
      reason: "incident 42",
      grantedBy: "deployer",
      now: new Date().toISOString(),
      expiresAt,
    });

    const { observed, waves, allSqls } = observeD1(db);
    const { env } = makeEnv({
      DB: observed as unknown as Env["DB"],
      DEPLOYMENT_MODE: "saas",
      PLATFORM_OPERATORS: "support-bot",
      GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
      GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    });
    const session = await createSessionValue("dana", "Dana", SESSION_SECRET);
    const res = await worker.fetch(
      htmlGetRequest("/dashboard/acme/apps", { Cookie: `${SESSION_COOKIE}=${session}` }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(waves.length).toBeLessThanOrEqual(2);

    // Zero redundant countFreeMembershipsForLogin or getProAppLimit reads:
    expect(allSqls.filter((sql) => sql.includes("COUNT(*)") && sql.includes("workspace_subscriptions"))).toHaveLength(0);
    expect(allSqls.filter((sql) => sql.includes("review_runtime_settings WHERE key = ?1"))).toHaveLength(0);

    const boot = bootOf(await res.text());
    expect(boot.login).toBe("dana");
    expect(boot.name).toBe("Dana");
    expect(boot.deploymentMode).toBe("saas");
    expect(boot.workspaceRef).toBe("acme");
    expect(boot.canCreateApp).toBe(true);
    expect(boot.canCreateWorkspace).toBe(true);
    expect(boot.createWorkspaceBlockedReason).toBeNull();
    expect(boot.memberships).toEqual([
      {
        id: "ws-acme",
        slug: "acme",
        name: "Acme",
        role: "owner",
        plan: "Pro",
        planId: "pro",
      },
    ]);
    expect(boot.supportGrants).toEqual([
      {
        operator_login: "support-bot",
        reason: "incident 42",
        expires_at: expiresAt,
      },
    ]);

    // /api/support/grants endpoint continues to function identically.
    const apiRes = await worker.fetch(
      new Request("https://worker.local/dashboard/acme/api/support/grants", {
        headers: { Cookie: `${SESSION_COOKIE}=${session}`, Accept: "application/json" },
      }),
      env,
    );
    expect(apiRes.status).toBe(200);
    expect(await apiRes.json()).toEqual({
      grants: [
        {
          operator_login: "support-bot",
          reason: "incident 42",
          expires_at: expiresAt,
        },
      ],
    });
  });

  test("member SPA shell inlines empty supportGrants array when no grant is active and omits for supportOnly operator", async () => {
    const db = seedSaasProFixture();
    const { observed: memberObserved, waves: memberWaves } = observeD1(db);
    const { env: memberEnv } = makeEnv({
      DB: memberObserved as unknown as Env["DB"],
      DEPLOYMENT_MODE: "saas",
      PLATFORM_OPERATORS: "support-bot",
    });
    const danaSession = await createSessionValue("dana", null, SESSION_SECRET);
    const memberRes = await worker.fetch(
      htmlGetRequest("/dashboard/acme/apps", { Cookie: `${SESSION_COOKIE}=${danaSession}` }),
      memberEnv,
    );
    expect(memberRes.status).toBe(200);
    expect(memberWaves.length).toBeLessThanOrEqual(2);
    const memberBoot = bootOf(await memberRes.text());
    expect(memberBoot.supportGrants).toEqual([]);

    // Now seed a support grant and boot as the non-member operator: supportGrants must NOT be inlined.
    await seedSupportGrant(db, {
      workspaceId: "ws-acme",
      operatorLogin: "support-bot",
      reason: "incident 42",
      grantedBy: "deployer",
      now: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const { observed: opObserved, waves: opWaves } = observeD1(db);
    const { env: opEnv } = makeEnv({
      DB: opObserved as unknown as Env["DB"],
      DEPLOYMENT_MODE: "saas",
      PLATFORM_OPERATORS: "support-bot",
    });
    const opSession = await createSessionValue("support-bot", null, SESSION_SECRET);
    const opRes = await worker.fetch(
      htmlGetRequest("/dashboard/acme/apps", { Cookie: `${SESSION_COOKIE}=${opSession}` }),
      opEnv,
    );
    expect(opRes.status).toBe(200);
    expect(opWaves.length).toBeLessThanOrEqual(2);
    const opBoot = bootOf(await opRes.text());
    expect(opBoot.supportOnly).toBe(true);
    expect(opBoot.supportGrants).toBeUndefined();
  });
});
