import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import {
  MANIFEST_HOLD_COOKIE,
  MANIFEST_STATE_COOKIE,
  MAX_COOKIE_BYTES,
  buildHoldCookie,
  buildHoldPayload,
  buildManifest,
  encryptHoldValue,
  exchangeManifestCode,
  readHoldValue,
  type ManifestHoldPayload,
} from "../../src/dashboard/manifest";
import { createHoldValue } from "../helpers/hold-value";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { createReviewBotsStore } from "../../src/dashboard/apps-store";
import type { Env } from "../../src/worker/env";
import { createMigratedTestD1, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import { fakePem } from "../helpers/fake-secrets";

const ORIGIN = "https://review.example.com";
const SESSION_SECRET = ["test", "manifest", "session", "secret", "32-bytes!"].join("-");
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const APP_ID = "7f0a4d2e-1c3b-4a5f-9e8d-6c2b1a0f9e7d";
const CLIENT_SECRET = "0123456789abcdef0123456789abcdef01234567";

/** RSA-2048-sized body: the cookie-size bound is only meaningful at real size. */
const REALISTIC_PEM = fakePem(Array.from({ length: 26 }, () => "A".repeat(64)).join("\n"), "RSA PRIVATE KEY");
const OVERSIZED_PEM = fakePem("A".repeat(8000), "RSA PRIVATE KEY");

const CONVERSION = {
  id: 123456,
  name: "mstar-inspector-octocat",
  slug: "mstar-inspector-octocat",
  pem: REALISTIC_PEM,
  webhook_secret: "manifest-webhook-secret",
  client_id: "Iv1.0a1b2c3d4e5f6789",
  client_secret: CLIENT_SECRET,
};

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

/** The conversion endpoint's 201 body; any other upstream call fails the test. */
function stubConversion(payload: unknown): void {
  globalThis.fetch = (async (url: unknown) => {
    if (String(url) !== "https://api.github.com/app-manifests/manifest-code/conversions") {
      throw new Error(`unexpected upstream: ${String(url)}`);
    }
    return new Response(JSON.stringify(payload), { status: 201 });
  }) as unknown as typeof fetch;
}

function envFor(db: TestD1, overrides: Partial<Env> = {}): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: ENCRYPTION_KEY,
    DB: db,
    ...overrides,
  } as unknown as Env;
}

/** The cookie value a response sets for `name`, without its attributes. */
function setCookieValue(res: Response, name: string): string {
  return cookieValue(
    res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? "",
    name,
  );
}

/** The value part of one `Set-Cookie` string, without name and attributes. */
function cookieValue(cookie: string, name: string): string {
  return (cookie.split(";")[0] ?? "").slice(name.length + 1);
}

/** One manifest start POST — the flow's first step, which mints the state. */
async function startManifest(env: Env): Promise<Response> {
  const session = await createSessionValue("octocat", null, SESSION_SECRET);
  return worker.fetch(
    new Request("https://worker.local/dashboard/manifest/start", {
      method: "POST",
      headers: { Cookie: `${SESSION_COOKIE}=${session}` },
    }),
    env,
  );
}

/** start → callback over the real routes, against the given conversion body. */
async function runCallback(
  db: TestD1,
  conversion: Record<string, unknown>,
  envOverrides: Partial<Env> = {},
): Promise<Response> {
  stubConversion(conversion);
  const env = envFor(db, envOverrides);
  const session = await createSessionValue("octocat", null, SESSION_SECRET);
  const start = await startManifest(env);
  expect(start.status).toBe(200);
  const state = setCookieValue(start, MANIFEST_STATE_COOKIE);
  return worker.fetch(
    new Request(`https://worker.local/dashboard/manifest/callback?code=manifest-code&state=${state}`, {
      headers: { Cookie: `${SESSION_COOKIE}=${session}; ${MANIFEST_STATE_COOKIE}=${state}` },
    }),
    env,
  );
}

describe("the GitHub App manifest", () => {
  test("setup_url is exactly {origin}/setup/{appId} and names no workspace", () => {
    const manifest = buildManifest(ORIGIN, "octocat", "ws_abc", "app-uuid");
    expect(manifest.setup_url).toBe(`${ORIGIN}/setup/app-uuid`);
    // One GitHub App has one setup URL; a consumer of a shared App is sent to
    // the same URL, so the workspace cannot be part of it.
    expect(manifest.setup_url).not.toContain("ws_abc");
  });

  test("callback_urls is the user-authorization redirect; the other URLs are unchanged", () => {
    const manifest = buildManifest(ORIGIN, "octocat", "ws_abc", "app-uuid");
    expect(manifest.callback_urls).toEqual([`${ORIGIN}/dashboard/oauth/app-callback`]);
    expect(manifest.redirect_url).toBe(`${ORIGIN}/dashboard/manifest/callback`);
    expect(manifest.setup_url).toBe(`${ORIGIN}/setup/app-uuid`);
    expect(manifest.hook_attributes.url).toBe(`${ORIGIN}/webhook/ws_abc/app-uuid`);
    expect(manifest.url).toBe(ORIGIN);
  });

  test("the hook URL, redirect URL and permissions are unchanged", () => {
    const manifest = buildManifest(ORIGIN, "octocat", "ws_abc", "app-uuid");
    expect(manifest.hook_attributes.url).toBe(`${ORIGIN}/webhook/ws_abc/app-uuid`);
    expect(manifest.redirect_url).toBe(`${ORIGIN}/dashboard/manifest/callback`);
    expect(manifest.default_permissions).toEqual({
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
      checks: "write",
    });
    expect(manifest.public).toBe(false);
  });
});

describe("the manifest conversion", () => {
  test("keeps the App's client_id and client_secret", async () => {
    stubConversion(CONVERSION);
    expect(await exchangeManifestCode("manifest-code")).toEqual(CONVERSION);
  });

  test("a conversion without client_secret is refused", async () => {
    const { client_secret: _omitted, ...withoutSecret } = CONVERSION;
    stubConversion(withoutSecret);
    expect(await exchangeManifestCode("manifest-code")).toBeNull();
  });

  test("a non-string client_id is refused", async () => {
    stubConversion({ ...CONVERSION, client_id: 42 });
    expect(await exchangeManifestCode("manifest-code")).toBeNull();
  });
});

describe("the manifest hold cookie", () => {
  test("round-trips both credentials", async () => {
    const hold = await createHoldValue(CONVERSION, "octocat", SESSION_SECRET, APP_ID, "default");
    const payload = await readHoldValue(hold, SESSION_SECRET);
    expect(payload?.client_id).toBe(CONVERSION.client_id);
    expect(payload?.client_secret).toBe(CONVERSION.client_secret);
  });

  test("the COMPLETE Set-Cookie value of a realistic RSA-2048 PEM stays under 4096 B", async () => {
    expect(REALISTIC_PEM.length).toBeGreaterThan(1500);
    const payload = buildHoldPayload(CONVERSION, "octocat", APP_ID, "default");
    const hold = await buildHoldCookie(payload, SESSION_SECRET);
    expect(hold.kind).toBe("ok");
    if (hold.kind !== "ok") return;
    // Name + value + attributes, measured the way a browser measures it.
    expect(hold.cookie.startsWith(`${MANIFEST_HOLD_COOKIE}=`)).toBe(true);
    expect(hold.cookie).toContain("HttpOnly");
    expect(hold.bytes).toBe(new TextEncoder().encode(hold.cookie).length);
    expect(hold.bytes).toBeLessThanOrEqual(MAX_COOKIE_BYTES);
    // The reader accepts exactly this value, so the budget is not bought by
    // breaking decryption at the commit.
    const value = cookieValue(hold.cookie, MANIFEST_HOLD_COOKIE);
    expect(await readHoldValue(value, SESSION_SECRET)).not.toBeNull();
  });

  test("a payload whose cookie would exceed 4096 B is refused, never truncated", async () => {
    const oversized = buildHoldPayload(
      { ...CONVERSION, pem: OVERSIZED_PEM },
      "octocat",
      APP_ID,
      "default",
    );
    const hold = await buildHoldCookie(oversized, SESSION_SECRET);
    expect(hold.kind).toBe("too_large");
    if (hold.kind !== "too_large") return;
    expect(hold.bytes).toBeGreaterThan(MAX_COOKIE_BYTES);
  });
});

describe("committing a manifest hold", () => {
  test("a realistic PEM parks a hold cookie within the browser budget, then commits", async () => {
    const db = createMigratedTestD1();
    seedWorkspaceMember(db, "default", "octocat", "owner");

    // The retryable path parks the hold, so the exact Set-Cookie value the
    // callback sends for this PEM is observable on the wire.
    const parked = await runCallback(db, CONVERSION, { DASHBOARD_ENCRYPTION_KEY: undefined });
    expect(parked.status).toBe(500);
    const parkedCookie =
      parked.headers.getSetCookie().find((c) => c.startsWith(`${MANIFEST_HOLD_COOKIE}=`)) ?? "";
    expect(parkedCookie).not.toBe("");
    expect(parkedCookie).not.toContain("Max-Age=0");
    expect(new TextEncoder().encode(parkedCookie).length).toBeLessThanOrEqual(MAX_COOKIE_BYTES);

    const committed = await runCallback(db, CONVERSION);
    expect(committed.status).toBe(302);
    expect(committed.headers.get("Location")).toBe(
      `/dashboard/default/apps/${CONVERSION.id}/onboarding`,
    );
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get()).toEqual({ n: 1 });
  });

  test("an oversized conversion refuses with no App and no hold cookie", async () => {
    const db = createMigratedTestD1();
    seedWorkspaceMember(db, "default", "octocat", "owner");

    const res = await runCallback(db, { ...CONVERSION, pem: OVERSIZED_PEM });
    expect(res.status).toBe(500);
    // Refused, not parked: no hold cookie is kept and nothing is stored.
    expect(
      res.headers
        .getSetCookie()
        .filter((c) => c.startsWith(`${MANIFEST_HOLD_COOKIE}=`) && !c.includes("Max-Age=0")),
    ).toEqual([]);
    const body = await res.text();
    expect(body).toContain("too large to hold in this browser session");
    expect(body).toContain('href="/dashboard"');
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get()).toEqual({ n: 0 });
  });

  test("stores both credentials encrypted and reads back as configured", async () => {
    const db = createMigratedTestD1();
    seedWorkspaceMember(db, "default", "octocat", "owner");

    const payload = buildHoldPayload(CONVERSION, "octocat", APP_ID, "default");
    const built = await buildHoldCookie(payload, SESSION_SECRET);
    if (built.kind !== "ok") throw new Error(`hold cookie refused: ${built.bytes} B`);
    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/manifest/commit", {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE}=${session}; ${MANIFEST_HOLD_COOKIE}=${cookieValue(
            built.cookie,
            MANIFEST_HOLD_COOKIE,
          )}`,
        },
      }),
      envFor(db),
    );
    expect(res.status).toBe(302);

    const store = createReviewBotsStore(db);
    const row = await store.getAppById(APP_ID);
    expect(row?.client_id).toBe(CONVERSION.client_id);
    const box = createSecretbox(ENCRYPTION_KEY);
    expect(
      await box.decryptSecret(row!.client_secret_enc!, `github_apps.client_secret_enc:${APP_ID}`),
    ).toBe(CONVERSION.client_secret);
    expect(row!.client_secret_enc).not.toContain(CONVERSION.client_secret);
    expect(row?.client_secret_enc).not.toBeNull();
    expect(await res.text()).not.toContain(CONVERSION.client_secret);
  });

  test("a hold minted before the credential fields existed is refused, not half-committed", async () => {
    const db = createMigratedTestD1();
    seedWorkspaceMember(db, "default", "octocat", "owner");

    // The pre-change hold shape: same payload, same key, no credentials.
    const { client_id: _clientId, client_secret: _clientSecret, ...legacy } = buildHoldPayload(
      CONVERSION,
      "octocat",
      APP_ID,
      "default",
    );
    const legacyHold = await encryptHoldValue(legacy as ManifestHoldPayload, SESSION_SECRET);

    const session = await createSessionValue("octocat", null, SESSION_SECRET);
    const res = await worker.fetch(
      new Request("https://worker.local/dashboard/manifest/commit", {
        method: "POST",
        headers: { Cookie: `${SESSION_COOKIE}=${session}; ${MANIFEST_HOLD_COOKIE}=${legacyHold}` },
      }),
      envFor(db),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard");
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get()).toEqual({ n: 0 });
  });
});
