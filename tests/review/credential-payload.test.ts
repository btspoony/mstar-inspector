
import { describe, expect, test } from "bun:test";
import {
  CREDENTIAL_PAYLOAD_VERSION,
  decodeCredentialPayload,
  decodeCredentialPayloadWithMode,
  encodeCapabilityPayload,
  encodeCredentialPayload,
} from "../../packages/shared/src/credential-payload";
import { sk } from "../helpers/fake-secrets";

describe("credential payload — encode", () => {
  test("the payload is versioned JSON keyed by provider id, pools in insertion order", () => {
    expect(encodeCredentialPayload({ ark: [sk("one"), sk("two")], openai: [sk("three")] })).toBe(
      `{"version":${CREDENTIAL_PAYLOAD_VERSION},"pools":{"ark":["${sk("one")}","${sk("two")}"],"openai":["${sk("three")}"]}}`,
    );
  });

  test("round-trips through the decoder", () => {
    const pools = { ark: [sk("one")], "my-provider": [sk("two"), sk("three")] };
    expect(decodeCredentialPayload(encodeCredentialPayload(pools))).toEqual(pools);
  });
});

describe("credential payload — decode", () => {
  test("an absent payload (empty stdin) is the keyless run shape", () => {
    expect(decodeCredentialPayload("")).toEqual({});
    expect(decodeCredentialPayload("   \n")).toEqual({});
  });

  test("zero pools decode to zero pools", () => {
    expect(decodeCredentialPayload(encodeCredentialPayload({}))).toEqual({});
  });

  test("unparseable payload → reject with no input echoed", () => {
    for (const raw of ["not json", `{"version":1,"pools":{"ark":["${sk("leaky")}"}`, "[1,2]"]) {
      expect(() => decodeCredentialPayload(raw)).toThrow(/not valid JSON|must be a JSON object/);
    }
    try {
      decodeCredentialPayload(`{"version":1,"pools":{"ark":["${sk("leaky")}"}`);
    } catch (error) {
      expect((error as Error).message).not.toContain(sk("leaky"));
    }
  });

  test("a non-object payload → reject", () => {
    expect(() => decodeCredentialPayload("[]")).toThrow("must be a JSON object");
    expect(() => decodeCredentialPayload("null")).toThrow("must be a JSON object");
    expect(() => decodeCredentialPayload('"ark"')).toThrow("must be a JSON object");
  });

  test("an unsupported version → reject", () => {
    expect(() => decodeCredentialPayload('{"version":2,"pools":{}}')).toThrow(
      `version must be ${CREDENTIAL_PAYLOAD_VERSION}`,
    );
    expect(() => decodeCredentialPayload('{"pools":{}}')).toThrow(
      `version must be ${CREDENTIAL_PAYLOAD_VERSION}`,
    );
  });

  test("a missing pools object → reject", () => {
    expect(() => decodeCredentialPayload('{"version":1}')).toThrow('must carry a "pools" object');
    expect(() => decodeCredentialPayload('{"version":1,"pools":[]}')).toThrow('must carry a "pools" object');
    expect(() => decodeCredentialPayload('{"version":1,"pools":null}')).toThrow('must carry a "pools" object');
  });

  test("a pool that is not an array → reject (provider named, no values)", () => {
    expect(() => decodeCredentialPayload('{"version":1,"pools":{"ark":"k1"}}')).toThrow(
      "credential pool ark must be an array of keys",
    );
  });

  test("an empty pool array → reject", () => {
    expect(() => decodeCredentialPayload('{"version":1,"pools":{"ark":[]}}')).toThrow(
      "credential pool ark is empty",
    );
  });

  test("a non-string or empty entry → reject, never echoing the entry", () => {
    expect(() => decodeCredentialPayload(`{"version":1,"pools":{"ark":[${JSON.stringify(sk("ok"))}, 7]}}`)).toThrow(
      "credential pool ark entry 1 must be a non-empty string",
    );
    expect(() => decodeCredentialPayload('{"version":1,"pools":{"ark":[""]}}')).toThrow(
      "credential pool ark entry 0 must be a non-empty string",
    );
    try {
      decodeCredentialPayload(`{"version":1,"pools":{"ark":[${JSON.stringify(sk("leaky"))}, 7]}}`);
    } catch (error) {
      expect((error as Error).message).not.toContain(sk("leaky"));
    }
  });

  test("a pool that names no provider → reject", () => {
    expect(() => decodeCredentialPayload('{"version":1,"pools":{"":["k"]}}')).toThrow(
      "must name a provider",
    );
  });

  test("a `!`-prefixed entry → reject (the credential store would run it as a shell command)", () => {
    expect(() => decodeCredentialPayload('{"version":1,"pools":{"ark":["!touch /tmp/x"]}}')).toThrow(
      "credential pool ark entry 0 must not start with !",
    );
    expect(decodeCredentialPayload('{"version":1,"pools":{"ark":["sk-live-a!b"]}}')).toEqual({
      ark: ["sk-live-a!b"],
    });
    try {
      decodeCredentialPayload('{"version":1,"pools":{"ark":["!touch /tmp/pwned"]}}');
    } catch (error) {
      expect((error as Error).message).not.toContain("pwned");
      expect((error as Error).message).toContain("ark");
    }
  });

  test("no declared pool is ever silently dropped (a `__proto__` key stays an own pool)", () => {
    const pools = decodeCredentialPayload('{"version":1,"pools":{"__proto__":["k1"],"ark":["k2"]}}');
    expect(Object.keys(pools).sort()).toEqual(["__proto__", "ark"]);
    expect(pools.ark).toEqual(["k2"]);
    expect(Object.values(pools)).toHaveLength(2);
  });
});

describe("credential payload — capability mode", () => {
  const TOKEN = "mstcap_fixture_token_value_000000000000000000000";

  test("encodeCapabilityPayload emits version 1, one-token pools and capability: true", () => {
    const raw = encodeCapabilityPayload({ "opencode-zen": TOKEN, "my-provider": TOKEN });
    expect(JSON.parse(raw)).toEqual({
      version: CREDENTIAL_PAYLOAD_VERSION,
      pools: { "opencode-zen": [TOKEN], "my-provider": [TOKEN] },
      capability: true,
    });
  });

  test("decodeCredentialPayloadWithMode reports capability: true and still returns the pools", () => {
    const raw = encodeCapabilityPayload({ "opencode-zen": TOKEN });
    expect(decodeCredentialPayloadWithMode(raw)).toEqual({
      pools: { "opencode-zen": [TOKEN] },
      capability: true,
    });
    expect(decodeCredentialPayload(raw)).toEqual({ "opencode-zen": [TOKEN] });
  });

  test("capability absent or false decodes as direct-key pools", () => {
    expect(decodeCredentialPayloadWithMode(encodeCredentialPayload({ ark: [sk("one")] }))).toEqual({
      pools: { ark: [sk("one")] },
      capability: false,
    });
    expect(
      decodeCredentialPayloadWithMode(
        `{"version":${CREDENTIAL_PAYLOAD_VERSION},"pools":{"ark":["k1"]},"capability":false}`,
      ),
    ).toEqual({ pools: { ark: ["k1"] }, capability: false });
    expect(decodeCredentialPayloadWithMode("")).toEqual({ pools: {}, capability: false });
  });

  test("a non-boolean capability is rejected with a fixed message that never echoes input", () => {
    const leaky = sk("leaky-capability");
    for (const value of ["true", 1, null, {}]) {
      const raw = `{"version":${CREDENTIAL_PAYLOAD_VERSION},"pools":{"ark":[${JSON.stringify(leaky)}]},"capability":${JSON.stringify(value)}}`;
      expect(() => decodeCredentialPayloadWithMode(raw)).toThrow(
        'the credential payload "capability" field must be a boolean',
      );
      try {
        decodeCredentialPayloadWithMode(raw);
      } catch (error) {
        expect((error as Error).message).not.toContain(leaky);
      }
    }
  });

  test("encodeCapabilityPayload applies the non-empty and `!`-prefix validation", () => {
    expect(() => encodeCapabilityPayload({ ark: "" })).toThrow("must be a non-empty string");
    expect(() => encodeCapabilityPayload({ "": TOKEN })).toThrow("must name a provider");
    expect(() => encodeCapabilityPayload({ ark: "!touch /tmp/pwned" })).toThrow(
      "must not start with !",
    );
  });

  test("a capability payload still rejects a `!`-prefixed token on decode", () => {
    expect(() =>
      decodeCredentialPayloadWithMode(
        `{"version":${CREDENTIAL_PAYLOAD_VERSION},"pools":{"ark":["!touch /tmp/x"]},"capability":true}`,
      ),
    ).toThrow("credential pool ark entry 0 must not start with !");
  });
});
