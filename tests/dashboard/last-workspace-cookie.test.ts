import { describe, expect, test } from "bun:test";
import {
  LAST_WORKSPACE_COOKIE,
  LAST_WORKSPACE_MAX_AGE_SEC,
  createFirstInstanceValue,
  createLastWorkspaceValue,
  createSessionValue,
  createStateValue,
  expireCookie,
  readFirstInstanceValue,
  readLastWorkspaceValue,
  readSessionValue,
  serializeCookie,
  signValue,
} from "../../src/dashboard/session";

const SECRET = ["test", "last", "workspace", "cookie", "secret-32b"].join("-");

describe("last-workspace preference cookie", () => {
  test("valid token returns workspaceId for matching login before expiry", async () => {
    const now = 1_700_000_000_000;
    const token = await createLastWorkspaceValue("octocat", "ws_alpha", SECRET, now);
    expect(await readLastWorkspaceValue(token, "octocat", SECRET, now + 60_000)).toBe("ws_alpha");
    expect(
      await readLastWorkspaceValue(
        token,
        "octocat",
        SECRET,
        now + (LAST_WORKSPACE_MAX_AGE_SEC - 1) * 1000,
      ),
    ).toBe("ws_alpha");
  });

  test("rejects another login (cross-user isolation)", async () => {
    const now = 1_700_000_000_000;
    const token = await createLastWorkspaceValue("alice", "ws_alpha", SECRET, now);
    expect(await readLastWorkspaceValue(token, "bob", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue(token, "ALICE", SECRET, now)).toBeNull();
  });

  test("rejects tampered signature, tampered payload, and wrong secret", async () => {
    const now = 1_700_000_000_000;
    const token = await createLastWorkspaceValue("octocat", "ws_alpha", SECRET, now);
    const [body, sig] = token.split(".");
    const tamperedSig = `${body}.${sig!.slice(0, -1)}${sig!.endsWith("a") ? "b" : "a"}`;
    const tamperedBody = `${body!.slice(0, -1)}${body!.endsWith("a") ? "b" : "a"}.${sig}`;

    expect(await readLastWorkspaceValue(tamperedSig, "octocat", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue(tamperedBody, "octocat", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue(token, "octocat", `${SECRET}-other`, now)).toBeNull();
    expect(await readLastWorkspaceValue(undefined, "octocat", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue("", "octocat", SECRET, now)).toBeNull();
  });

  test("rejects expired token at and past expiry boundary", async () => {
    const now = 1_700_000_000_000;
    const token = await createLastWorkspaceValue("octocat", "ws_alpha", SECRET, now);
    const atExpiry = now + LAST_WORKSPACE_MAX_AGE_SEC * 1000;
    expect(await readLastWorkspaceValue(token, "octocat", SECRET, atExpiry)).toBeNull();
    expect(await readLastWorkspaceValue(token, "octocat", SECRET, atExpiry + 10_000)).toBeNull();
  });

  test("cannot cross-use session, first-instance, or oauth-state tokens in either direction", async () => {
    const now = 1_700_000_000_000;
    const sessionToken = await createSessionValue("octocat", "Octo", SECRET, now);
    const firstInstanceToken = await createFirstInstanceValue("octocat", SECRET, now);
    const oauthStateToken = await createStateValue(SECRET, null, now);
    const lastWorkspaceToken = await createLastWorkspaceValue("octocat", "ws_alpha", SECRET, now);

    expect(await readLastWorkspaceValue(sessionToken, "octocat", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue(firstInstanceToken, "octocat", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue(oauthStateToken, "octocat", SECRET, now)).toBeNull();

    // Reverse direction: a last-workspace cookie can never authenticate a session or first-instance banner.
    expect(await readSessionValue(lastWorkspaceToken, SECRET, now)).toBeNull();
    expect(await readFirstInstanceValue(lastWorkspaceToken, "octocat", SECRET, now)).toBe(false);
  });

  test("rejects empty workspaceId, wrong kind, and non-object payloads", async () => {
    const now = 1_700_000_000_000;
    const nowSec = Math.floor(now / 1000);
    const emptyWs = await signValue(
      JSON.stringify({ kind: "last-workspace", login: "octocat", workspaceId: "", iat: nowSec, exp: nowSec + 60 }),
      SECRET,
    );
    const wrongKind = await signValue(
      JSON.stringify({ kind: "other", login: "octocat", workspaceId: "ws_alpha", iat: nowSec, exp: nowSec + 60 }),
      SECRET,
    );
    const arrayPayload = await signValue(JSON.stringify(["last-workspace", "octocat", "ws_alpha"]), SECRET);

    expect(await readLastWorkspaceValue(emptyWs, "octocat", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue(wrongKind, "octocat", SECRET, now)).toBeNull();
    expect(await readLastWorkspaceValue(arrayPayload, "octocat", SECRET, now)).toBeNull();
  });

  test("cookie serialization uses __Host- HttpOnly Secure SameSite=Lax Path=/ attributes", () => {
    const serialized = serializeCookie(LAST_WORKSPACE_COOKIE, "tok", LAST_WORKSPACE_MAX_AGE_SEC);
    expect(serialized).toContain("__Host-mstar-last-workspace=tok");
    expect(serialized).toContain("HttpOnly");
    expect(serialized).toContain("Secure");
    expect(serialized).toContain("SameSite=Lax");
    expect(serialized).toContain("Path=/");
    expect(serialized).toContain(`Max-Age=${LAST_WORKSPACE_MAX_AGE_SEC}`);

    const expired = expireCookie(LAST_WORKSPACE_COOKIE);
    expect(expired).toContain("__Host-mstar-last-workspace=;");
    expect(expired).toContain("Max-Age=0");
  });
});
