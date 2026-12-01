/**
 * F-002: `claim_setup_url` names the App alone, and only a manager gets it.
 *
 * The setup URL is one per GitHub App — every consumer installs the same shared
 * App and GitHub redirects to that one URL — so a workspace segment in the path
 * would be a contract break, not a cosmetic detail. The SPA renders whatever
 * string the payload serves, so an SPA fixture can only prove the renderer; the
 * shape has to be asserted here, on the served bytes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import { createSecretbox } from "../../src/dashboard/secretbox";
import { testAppPem } from "../helpers/rsa-key";
import { SESSION_COOKIE, createSessionValue } from "../../src/dashboard/session";
import { createMigratedTestD1, seedBot, seedWorkspaceMember, type TestD1 } from "../store/helpers";
import type { Env } from "../../src/worker/env";

const SESSION_SECRET = ["test", "claim", "payload", "session", "32b"].join("-");
const TEST_KEY = Buffer.alloc(32, 17).toString("base64");
const WORKSPACE = "default";
const APP_ROW = "app-claim-setup-url";
const GITHUB_APP_ID = 9411;

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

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

/** Read the App-detail payload at `origin` as `login`, in `workspace`. */
async function readPayload(
  db: TestD1,
  login: string,
  origin = "https://worker.local",
  workspace = WORKSPACE,
): Promise<Record<string, unknown>> {
  const res = await worker.fetch(
    new Request(`${origin}/dashboard/${workspace}/api/apps/${GITHUB_APP_ID}`, {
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

/**
 * F-001 — the roster is a DISPLAY read; the GitHub walk is an AUTHORIZATION
 * read. A shared App's owner must see that an installation is taken elsewhere
 * (that is the point of the roster) without minting a token for it: repositories
 * granted only by a foreign claim are not this workspace's to browse or claim.
 */
describe("F-001 — the roster names a foreign claim, the walker never touches it", () => {
  const FOREIGN = "ws-foreign-claim";
  const MINE = 7201;
  const THEIRS = 7202;

  test("a claim-only workspace reaches the App detail and its roster lists the installation", async () => {
    // A workspace holding ONLY a repo claim (no binding, no ownership, no
    // retained target) can open the App detail: the scoped read answers, and
    // `installations[]` names the installation its claim reaches — the
    // add-repository dialog's installation step rides this payload.
    const db = await world();
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES ('ws-claims-only', 'ws-claims-only', 'ws-claims-only', 'x', datetime('now'))")
      .run();
    seedWorkspaceMember(db, "ws-claims-only", "claimant", "owner");
    db.raw
      .prepare(
        `INSERT INTO github_app_installations (id, app_id, installation_id, account_login, seen_at, removed_at)
         VALUES ('inst-claims-only', ?, 7301, 'acme', '2026-01-01 00:00:00.000', NULL)`,
      )
      .run(APP_ROW);
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES (?, 7301, 61, 'ws-claims-only', 'acme', 'repo-61', ?, datetime('now'))`,
      )
      .run(APP_ROW, seedWorkspaceMember(db, "ws-claims-only", "claimant", "owner"));

    const res = await worker.fetch(
      new Request(`https://worker.local/dashboard/ws-claims-only/api/apps/${GITHUB_APP_ID}`, {
        headers: {
          Accept: "application/json",
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("claimant", null, SESSION_SECRET)}`,
        },
      }),
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { installations: Array<Record<string, unknown>> };
    expect(body.installations.map((row) => row.installation_id)).toEqual([7301]);
  });

  test("the roster names an OAuth-first claim before any webhook row exists", async () => {
    // The claim batch writes the claim before the App's webhook ever inserts
    // `github_app_installations` — the roster still lists the installation
    // (bare identity, no account/seen facts yet), so the add-repository
    // dialog enables while the walk mints through the App JWT.
    const db = await world();
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES ('ws-claims-early', 'ws-claims-early', 'ws-claims-early', 'x', datetime('now'))")
      .run();
    db.raw
      .prepare(
        `INSERT INTO installation_repo_claims
           (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
         VALUES (?, 7402, 71, 'ws-claims-early', 'acme', 'repo-71', ?, datetime('now'))`,
      )
      .run(APP_ROW, seedWorkspaceMember(db, "ws-claims-early", "early-claimant", "owner"));

    const res = await worker.fetch(
      new Request(`https://worker.local/dashboard/ws-claims-early/api/apps/${GITHUB_APP_ID}`, {
        headers: {
          Accept: "application/json",
          Cookie: `${SESSION_COOKIE}=${await createSessionValue("early-claimant", null, SESSION_SECRET)}`,
        },
      }),
      makeEnv(db),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { installations: Array<Record<string, unknown>> };
    expect(body.installations).toHaveLength(1);
    expect(body.installations[0]).toEqual({
      installation_id: 7402,
      account_login: null,
      seen_at: null,
      bound_workspace_name: null,
    });
  });

  /** A shared App of `default`: one installation claimed here, one claimed away. */
  async function sharedWorld(origin = "https://worker.local"): Promise<TestD1> {
    const db = createMigratedTestD1();
    seedBot(db, APP_ROW, GITHUB_APP_ID, { workspaceId: WORKSPACE });
    seedWorkspaceMember(db, WORKSPACE, "alice", "owner");
    db.raw
      .prepare("UPDATE github_apps SET scope = 'shared', shared_at = datetime('now') WHERE id = ?")
      .run(APP_ROW);
    db.raw
      .prepare(
        `UPDATE github_apps SET private_key_enc = ? WHERE id = ?`,
      )
      .run(
        await createSecretbox(TEST_KEY).encryptSecret(await testAppPem(), `github_apps.private_key_enc:${APP_ROW}`),
        APP_ROW,
      );
    db.raw
      .prepare("INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))")
      .run(FOREIGN, FOREIGN, "Foreign");
    for (const [installationId, boundTo] of [
      [MINE, WORKSPACE],
      [THEIRS, FOREIGN],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO github_app_installations
             (id, app_id, installation_id, account_login, seen_at, bound_workspace_id)
           VALUES (?, ?, ?, ?, '2026-01-01 00:00:00.000', ?)`,
        )
        .run(crypto.randomUUID(), APP_ROW, installationId, `org-${installationId}`, boundTo);
    }
    return db;
  }

  test("the owner's roster names the foreign claim its own row would not", async () => {
    const db = await sharedWorld();
    const body = await readPayload(db, "alice");
    const rows = body.installations as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    // The claimed-here row is the install block's state, never a conflict.
    expect(rows.find((row) => row.installation_id === MINE)).toMatchObject({ bound_workspace_name: null });
    // The foreign one is the fact this view exists for.
    expect(rows.find((row) => row.installation_id === THEIRS)).toMatchObject({ bound_workspace_name: "Foreign" });
  });

  test("the repository walk mints a token for this workspace's claim only", async () => {
    const db = await sharedWorld();
    const probed: number[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const json = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      const mint = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
      if (mint) {
        probed.push(Number(mint[1]));
        return json({ token: `tok-${mint[1]}` }, 201);
      }
      if (url.startsWith("https://api.github.com/installation/repositories?")) {
        return json({ total_count: 1, repositories: [{ id: MINE * 10, name: "api", owner: { login: "acme" } }] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;
    try {
      const res = await worker.fetch(
        new Request(`https://worker.local/dashboard/${WORKSPACE}/api/apps/${GITHUB_APP_ID}/installation-repositories`, {
          headers: {
            Accept: "application/json",
            Cookie: `${SESSION_COOKIE}=${await createSessionValue("alice", null, SESSION_SECRET)}`,
          },
        }),
        makeEnv(db),
      );
      expect(res.status).toBe(200);
      // Exactly the workspace's own claim — the foreign row is invisible to the walk.
      expect(probed).toEqual([MINE]);
      const body = (await res.json()) as { repositories: Array<{ repo_id: number }> };
      expect(body.repositories.map((row) => row.repo_id)).toEqual([MINE * 10]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

/**
 * `workspace_claims` — the receipt a repo-level claim leaves on the App
 * detail. A claim writes `installation_repo_claims` and never a binding, so
 * the roster's state column cannot show it; the payload carries the reader's
 * OWN workspace's rows, and a foreign workspace's claims never cross over.
 */
describe("workspace_claims — this workspace's claim receipt, never another's", () => {
  const OTHER = "ws-claim-other";

  /** `default` and `OTHER` each hold one repo claim on the App row. */
  async function claimsWorld(): Promise<TestD1> {
    const db = await world();
    db.raw
      .prepare(
        "INSERT INTO workspaces (id, slug, name, created_by, created_at) VALUES (?, ?, ?, 'x', datetime('now'))",
      )
      .run(OTHER, OTHER, "Other");
    const otherManager = seedWorkspaceMember(db, OTHER, "olivia", "owner");
    seedWorkspaceMember(db, WORKSPACE, "carol", "member");
    for (const [installationId, workspaceId, claimant, repoId, repoName] of [
      [8801, WORKSPACE, seedWorkspaceMember(db, WORKSPACE, "alice", "owner"), 91, "api"],
      [8802, OTHER, otherManager, 92, "web"],
    ] as const) {
      db.raw
        .prepare(
          `INSERT INTO installation_repo_claims
             (app_id, installation_id, repo_id, workspace_id, repo_owner, repo_name, claimed_by, claimed_at)
           VALUES (?, ?, ?, ?, 'acme', ?, ?, datetime('now'))`,
        )
        .run(APP_ROW, installationId, repoId, workspaceId, repoName, claimant);
    }
    return db;
  }

  test("the manager's payload lists this workspace's claims and never another workspace's", async () => {
    const body = await readPayload(await claimsWorld(), "alice");
    expect(body.workspace_claims).toEqual([{ installation_id: 8801, repo_owner: "acme", repo_name: "api" }]);
  });

  test("a member's read-only payload carries the same receipt", async () => {
    const body = await readPayload(await claimsWorld(), "carol");
    expect(body.can_manage).toBe(false);
    expect(body.workspace_claims).toEqual([{ installation_id: 8801, repo_owner: "acme", repo_name: "api" }]);
  });

  test("another workspace reads only its own rows — even on the blocked face", async () => {
    const body = await readPayload(await claimsWorld(), "olivia", "https://worker.local", OTHER);
    expect(body.blocked).toBe(true);
    expect(body.workspace_claims).toEqual([{ installation_id: 8802, repo_owner: "acme", repo_name: "web" }]);
  });
});
