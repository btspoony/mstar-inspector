import { afterEach, describe, expect, test } from "bun:test";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/env";
import {
  BIND_OAUTH_SCOPE,
  OAUTH_SCOPE,
  buildAppAuthorizeUrl,
  buildAuthorizeUrl,
  fetchGitHubUser,
} from "../../src/dashboard/oauth";
import { OAUTH_STATE_COOKIE, createStateValue } from "../../src/dashboard/session";
import { createUser, getUserByLogin, updateUserGithubCreatedAt } from "../../src/dashboard/users";
import { createMigratedTestD1, type TestD1 } from "../store/helpers";

const SESSION_SECRET = ["test", "github", "created", "at", "session", "32b"].join("-");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubUser(createdAt: unknown, seen: string[] = []): void {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    seen.push(url);
    const body: Record<string, unknown> = { login: "alice", name: null, id: 1 };
    if (createdAt !== undefined) body.created_at = createdAt;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

function envFor(db: TestD1): Env {
  return {
    REVIEW_QUEUE: { send: async () => {} },
    IDEMPOTENCY_KV: { get: async () => null, put: async () => {} },
    GITHUB_OAUTH_CLIENT_ID: "oauth-client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "oauth-client-secret",
    DEPLOYMENT_MODE: "self-hosted",
    DASHBOARD_SESSION_SECRET: SESSION_SECRET,
    DB: db,
  } as unknown as Env;
}

describe("fetchGitHubUser created_at parsing", () => {
  test("accepts strict RFC3339 with Z, numeric offset and fractional seconds", async () => {
    const seen: string[] = [];
    stubUser("2020-01-02T03:04:05Z", seen);
    expect(await fetchGitHubUser("token")).toEqual({
      login: "alice",
      name: null,
      githubCreatedAt: "2020-01-02T03:04:05.000Z",
    });
    expect(seen).toEqual(["https://api.github.com/user"]);

    stubUser("2020-01-02T03:04:05+02:00");
    expect((await fetchGitHubUser("token"))?.githubCreatedAt).toBe("2020-01-02T01:04:05.000Z");

    stubUser("2020-01-02T03:04:05.123Z");
    expect((await fetchGitHubUser("token"))?.githubCreatedAt).toBe("2020-01-02T03:04:05.123Z");
  });

  test("missing, non-string and malformed created_at all become null", async () => {
    const rejected: unknown[] = [
      undefined,
      null,
      123,
      "",
      "2020-01-02",
      "2020-01-02T03:04:05",
      "2020-01-02 03:04:05Z",
      "2020-01-02T03:04:05+0200",
      "2020-13-02T03:04:05Z",
      "2020-01-32T03:04:05Z",
      "not-a-date",
    ];
    for (const createdAt of rejected) {
      stubUser(createdAt);
      const user = await fetchGitHubUser("token");
      expect(user, String(createdAt)).toEqual({
        login: "alice",
        name: null,
        githubCreatedAt: null,
      });
    }
  });

  test("reads no new OAuth scope", () => {
    expect(OAUTH_SCOPE).toBe("read:user");
    expect(BIND_OAUTH_SCOPE).toBe("read:user read:org");
    expect(
      new URL(buildAuthorizeUrl("client", "https://cb", "state")).searchParams.get("scope"),
    ).toBe("read:user");
    expect(buildAppAuthorizeUrl("client", "https://cb", "state")).not.toContain("scope=");
  });
});

describe("users.github_created_at persistence", () => {
  test("migration 0176 adds a nullable TEXT column", () => {
    const db = createMigratedTestD1();
    const columns = db.raw.query("PRAGMA table_info(users)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
    }>;
    expect(columns.find((column) => column.name === "github_created_at")).toMatchObject({
      name: "github_created_at",
      type: "TEXT",
      notnull: 0,
    });
    db.raw.close();
  });

  test("COALESCE semantics: non-null overwrites, null preserves existing, login is case-insensitive", async () => {
    const db = createMigratedTestD1();
    await createUser(db, { login: "alice", role: "member" });
    expect((await getUserByLogin(db, "alice"))?.github_created_at).toBeNull();

    expect(await updateUserGithubCreatedAt(db, "alice", "2020-01-02T03:04:05.000Z")).toBe(true);
    expect((await getUserByLogin(db, "alice"))?.github_created_at).toBe("2020-01-02T03:04:05.000Z");

    expect(await updateUserGithubCreatedAt(db, "ALICE", null)).toBe(true);
    expect((await getUserByLogin(db, "alice"))?.github_created_at).toBe("2020-01-02T03:04:05.000Z");

    expect(await updateUserGithubCreatedAt(db, "alice", "2021-06-07T08:09:10.000Z")).toBe(true);
    expect((await getUserByLogin(db, "alice"))?.github_created_at).toBe("2021-06-07T08:09:10.000Z");

    expect(await updateUserGithubCreatedAt(db, "nobody", "2020-01-02T03:04:05.000Z")).toBe(false);
    db.raw.close();
  });

  test("the OAuth login callback persists created_at and a later missing value preserves it", async () => {
    const db = createMigratedTestD1();
    const runCallback = async (createdAt: unknown): Promise<Response> => {
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://github.com/login/oauth/access_token") {
          return new Response(JSON.stringify({ access_token: "user-token" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === "https://api.github.com/user") {
          const body: Record<string, unknown> = { login: "alice", name: null, id: 1 };
          if (createdAt !== undefined) body.created_at = createdAt;
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        void init;
        throw new Error(`unexpected fetch: ${url}`);
      }) as unknown as typeof fetch;
      const state = await createStateValue(SESSION_SECRET);
      return worker.fetch(
        new Request(
          `https://worker.local/dashboard/oauth/callback?code=abc123&state=${encodeURIComponent(state)}`,
          { headers: { Cookie: `${OAUTH_STATE_COOKIE}=${state}` } },
        ),
        envFor(db),
      );
    };

    expect((await runCallback("2020-01-02T03:04:05Z")).status).toBe(302);
    expect((await getUserByLogin(db, "alice"))?.github_created_at).toBe("2020-01-02T03:04:05.000Z");

    expect((await runCallback(undefined)).status).toBe(302);
    expect((await getUserByLogin(db, "alice"))?.github_created_at).toBe("2020-01-02T03:04:05.000Z");
    db.raw.close();
  });
});
