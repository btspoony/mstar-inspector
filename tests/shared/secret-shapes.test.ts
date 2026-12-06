import { describe, expect, test } from "bun:test";
import { REDACTED, redactSecretShapes } from "../../packages/shared/src/secret-shapes";

const SHA40 = "0123456789abcdef0123456789abcdef01234567";
const SHA64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("redactSecretShapes", () => {
  test("the default redacts every bare 40+ hex run", () => {
    expect(redactSecretShapes(SHA40)).toBe(REDACTED);
    expect(redactSecretShapes(`head ${SHA40}.`)).toBe(`head ${REDACTED}.`);
    expect(redactSecretShapes(SHA64)).toBe(REDACTED);
  });

  test("skipBareHex keeps the run and still redacts every other shape", () => {
    expect(redactSecretShapes(SHA40, { skipBareHex: true })).toBe(SHA40);
    expect(redactSecretShapes(`${SHA40} sk-abcdefgh12345678`, { skipBareHex: true })).toBe(
      `${SHA40} ${REDACTED}`,
    );
    expect(redactSecretShapes(`${SHA40} ghp_abcdefghijklmnop`, { skipBareHex: true })).toBe(
      `${SHA40} ${REDACTED}`,
    );
  });

  test("omitting the option is the old behaviour", () => {
    expect(redactSecretShapes(SHA40, {})).toBe(REDACTED);
    expect(redactSecretShapes(SHA40, { skipBareHex: false })).toBe(REDACTED);
  });
});
