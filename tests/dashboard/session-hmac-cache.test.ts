import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createLastWorkspaceValue,
  createSessionValue,
  readLastWorkspaceValue,
  readSessionValue,
  signValue,
  verifyValue,
} from "../../src/dashboard/session";

function uniqueSecret(label: string): string {
  return ["session-hmac-cache-test", label, crypto.randomUUID()].join("-");
}

describe("session HMAC CryptoKey cache", () => {
  let importSpy: ReturnType<typeof spyOn> | undefined;

  afterEach(() => {
    importSpy?.mockRestore();
    importSpy = undefined;
  });

  test("reuses cached HMAC CryptoKey across sign and repeated verify calls for the same secret", async () => {
    const secret = uniqueSecret("reuse");
    const now = 1_700_000_000_000;
    importSpy = spyOn(crypto.subtle, "importKey");

    const sessionCookie = await createSessionValue("octocat", "Octo", secret, now);
    const lastWsCookie = await createLastWorkspaceValue("octocat", "ws_1", secret, now);

    expect(await readSessionValue(sessionCookie, secret, now + 1_000)).toMatchObject({ login: "octocat" });
    expect(await readSessionValue(sessionCookie, secret, now + 2_000)).toMatchObject({ login: "octocat" });
    expect(await readLastWorkspaceValue(lastWsCookie, "octocat", secret, now + 3_000)).toBe("ws_1");
    expect(await verifyValue(sessionCookie, secret)).not.toBeNull();

    expect(importSpy).toHaveBeenCalledTimes(1);
  });

  test("deduplicates concurrent calls before importKey settles (Promise<CryptoKey> cache)", async () => {
    const secret = uniqueSecret("concurrent");
    importSpy = spyOn(crypto.subtle, "importKey");

    const tokens = await Promise.all([
      signValue("payload-1", secret),
      signValue("payload-2", secret),
      signValue("payload-3", secret),
    ]);
    const verified = await Promise.all(tokens.map((token) => verifyValue(token, secret)));

    expect(verified).toEqual(["payload-1", "payload-2", "payload-3"]);
    expect(importSpy).toHaveBeenCalledTimes(1);
  });

  test("isolates cached keys per secret and rejects cross-secret tokens", async () => {
    const secretA = uniqueSecret("alpha");
    const secretB = uniqueSecret("beta");
    importSpy = spyOn(crypto.subtle, "importKey");

    const tokenA = await signValue("secret-a-payload", secretA);
    expect(await verifyValue(tokenA, secretA)).toBe("secret-a-payload");
    expect(await verifyValue(tokenA, secretB)).toBeNull();
    expect(await verifyValue(tokenA, secretB)).toBeNull();

    expect(importSpy).toHaveBeenCalledTimes(2);
  });

  test("evicts rejected importKey promises so subsequent calls recover", async () => {
    const secret = uniqueSecret("transient-failure");
    const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    let calls = 0;

    importSpy = spyOn(crypto.subtle, "importKey").mockImplementation(((...args: Parameters<typeof crypto.subtle.importKey>) => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error("transient webcrypto failure"));
      }
      return originalImportKey(...args);
    }) as typeof crypto.subtle.importKey);

    await expect(signValue("payload", secret)).rejects.toThrow(/transient webcrypto failure/);
    const token = await signValue("payload", secret);
    expect(await verifyValue(token, secret)).toBe("payload");
    expect(calls).toBe(2);
  });
});
