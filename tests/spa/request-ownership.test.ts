/**
 * The bind busy row's ownership predicate, pinned as an internal unit.
 *
 * Both bind call sites (the Apps list's pending rows and the App install
 * block) clear busy/error feedback only for the request that owns it. The
 * install block renders one action per pending row and is re-created on a
 * workspace switch, so two of its binds are never concurrent in the product;
 * the Apps list's A→B→A race is covered in `apps-pending-bind.test.tsx`. What
 * is left to pin here is the predicate itself — the rule both call sites
 * delegate to.
 */
import { describe, expect, test } from "bun:test";
import { requestOwnership } from "../../src/spa/request-ownership";

describe("request ownership — the internal predicate both bind call sites use", () => {
  test("only the newest token owns busy, even while an older request is still airborne", () => {
    const ownership = requestOwnership();
    const first = ownership.begin();
    const second = ownership.begin();
    expect(ownership.owns(first)).toBe(false);
    expect(ownership.owns(second)).toBe(true);
  });

  test("retiring leaves no in-flight token owning, so a switch silences old answers", () => {
    const ownership = requestOwnership();
    const inFlight = ownership.begin();
    expect(ownership.owns(inFlight)).toBe(true);
    ownership.retire();
    expect(ownership.owns(inFlight)).toBe(false);
  });

  test("a request started after a retire owns again, and only itself", () => {
    const ownership = requestOwnership();
    const stale = ownership.begin();
    ownership.retire();
    const fresh = ownership.begin();
    expect(ownership.owns(stale)).toBe(false);
    expect(ownership.owns(fresh)).toBe(true);
  });
});
