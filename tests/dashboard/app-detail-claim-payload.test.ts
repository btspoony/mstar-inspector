/**
 * F-002: `claim_setup_url` names the App alone, and only a manager gets it.
 *
 * The setup URL is one per GitHub App — every consumer installs the same shared
 * App and GitHub redirects to that one URL — so a workspace segment in the path
 * would be a contract break, not a cosmetic detail. The SPA renders whatever
 * string the payload serves, so an SPA fixture can only prove the renderer; the
 * shape has to be asserted here, on the served bytes.
 */
import { describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, seedBot, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "claim", "payload", "session", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 17).toString("base64");
const WORKSPACE = "default";
const APP_ROW = "app-claim-setup-url";
const GITHUB_APP_ID = 9411;

function makeEnv(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} } as unknown as Env["REVIEW_QUEUE"],
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} } as unknown as Env["IDEMPOTENCY_KV"],
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DASHBOARD_ENCRYPTION_KEY: TEST_KEY,
    DB: db,
  } as unknown as Env;
}

/** An App of `default` with one member-manager and one plain member. */
async function world(): Promise<TestD1> {
  const db = createMigratedTestD1();
  seedBot(db, APP_ROW, GITHUB_APP_ID, { workspaceId: WORKSPACE });
  seedWorkspaceMember(db, WORKSPACE, "alice", "owner");
  seedWorkspaceMember(db, WORKSPACE, "bob", "member");
  return db;
}

/** Read the manager App-detail payload at `origin` as `login`. */
async function readPayload(
  db: TestD1,
  login: string,
  origin = "https://worker.local",
): Promise<Record<string, unknown>> {
  const res = await worker.fetch(
    new Request(`${origin}/dashboard/${WORKSPACE}/api/apps/${GITHUB_APP_ID}`, {
      headers: {
        Accept: "application/json",
        Cookie: `${SESSION_COOKIE}=${await createSessionValue(login, null, SESSION_SECRET)}`,
      },
    }),
    makeEnv(db),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe("F-002 — the served setup URL is App-level", () => {
  test("a manager's payload carries origin + /setup/{App row id}, with no workspace segment", async () => {
    const body = await readPayload(await world(), "alice");
    const url = body.claim_setup_url;
    expect(typeof url).toBe("string");
    const parsed = new URL(url as string);
    // The path names the App ROW id (minted before GitHub created the App),
    // never GitHub's numeric id and never a workspace: one GitHub App has one
    // setup URL, and every workspace installs that same App.
    expect(parsed.pathname).toBe(`/setup/${APP_ROW}`);
    expect(parsed.pathname.split("/").filter((part) => part !== "")).toHaveLength(2);
    expect(parsed.pathname).not.toContain(WORKSPACE);
    expect(parsed.pathname).not.toContain(String(GITHUB_APP_ID));
    expect(parsed.search).toBe("");
  });

  test("the origin is the request's own, not a fixed deployment constant", async () => {
    const db = await world();
    const body = await readPayload(db, "alice", "https://inspector.example");
    expect(body.claim_setup_url).toBe(`https://inspector.example/setup/${APP_ROW}`);
  });

  test("a member payload omits the field — the URL is an operator action", async () => {
    const body = await readPayload(await world(), "bob");
    expect(body.can_manage).toBe(false);
    expect("claim_setup_url" in body).toBe(false);
  });
});
