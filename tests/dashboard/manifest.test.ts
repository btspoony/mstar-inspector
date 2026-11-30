import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import {
  MANIFEST_HOLD_COOKIE,
  buildHoldPayload,
  buildManifest,
  createHoldValue,
  encryptHoldValue,
  exchangeManifestCode,
  readHoldValue,
  type ManifestHoldPayload,
} from "../../src/dashboard/manifest";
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

function stubConversion(payload: unknown): void {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(payload), { status: 201 })) as unknown as typeof fetch;
}

describe("the GitHub App manifest", () => {
  test("setup_url is exactly {origin}/setup/{appId} and names no workspace", () => {
    const manifest = buildManifest(ORIGIN, "octocat", "ws_abc", "app-uuid");
    expect(manifest.setup_url).toBe(`${ORIGIN}/setup/app-uuid`);
    // One GitHub App has one setup URL; a consumer of a shared App is sent to
    // the same URL, so the workspace cannot be part of it.
    expect(manifest.setup_url).not.toContain("ws_abc");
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

  test("stays under the 4096 B single-cookie budget at a realistic PEM", async () => {
    expect(REALISTIC_PEM.length).toBeGreaterThan(1500);
    const hold = await createHoldValue(CONVERSION, "octocat", SESSION_SECRET, APP_ID, "default");
    expect(hold.length).toBeLessThan(4096);
  });
});

describe("committing a manifest hold", () => {
  async function commit(db: TestD1, hold: string): Promise<{ res: Response; warns: string[] }> {
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (message: unknown) => {
      warns.push(String(message));
    };
    try {
      const session = await createSessionValue("octocat", null, SESSION_SECRET);
      const env = {
        REVIEW_QUEUE: { send: async () => {} },
        IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
        GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
        GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
        DEPLOYMENT_MODE: "self-hosted",
        DASHBOARD_SESSION_SECRET: SESSION_SECRET,
        DASHBOARD_ENCRYPTION_KEY: ENCRYPTION_KEY,
        DB: db,
      } as unknown as Env;
      const res = await worker.fetch(
        new Request("https://worker.local/dashboard/manifest/commit", {
          method: "POST",
          headers: {
            Cookie: `${SESSION_COOKIE}=${session}; ${MANIFEST_HOLD_COOKIE}=${hold}`,
          },
        }),
        env,
      );
      return { res, warns };
    } finally {
      console.warn = origWarn;
    }
  }

  test("stores both credentials encrypted and reads back as configured", async () => {
    const db = createMigratedTestD1();
    seedWorkspaceMember(db, "default", "octocat", "owner");

    const hold = await createHoldValue(CONVERSION, "octocat", SESSION_SECRET, APP_ID, "default");
    const { res, warns } = await commit(db, hold);
    expect(res.status).toBe(302);

    const store = createReviewBotsStore(db);
    const row = await store.getAppById(APP_ID);
    expect(row?.client_id).toBe(CONVERSION.client_id);
    const box = createSecretbox(ENCRYPTION_KEY);
    expect(
      await box.decryptSecret(row!.client_secret_enc!, `github_apps.client_secret_enc:${APP_ID}`),
    ).toBe(CONVERSION.client_secret);
    expect(row!.client_secret_enc).not.toContain(CONVERSION.client_secret);
    expect(await store.hasAppClientSecret(APP_ID)).toBe(true);
    // The secret reaches neither the operator log nor the response body.
    for (const line of warns) expect(line).not.toContain(CONVERSION.client_secret);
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

    const { res, warns } = await commit(db, legacyHold);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/dashboard");
    expect(warns.map((line) => JSON.parse(line).reason)).toEqual(["hold_missing_or_expired"]);
    expect(db.raw.query("SELECT COUNT(*) AS n FROM github_apps").get()).toEqual({ n: 0 });
  });
});
