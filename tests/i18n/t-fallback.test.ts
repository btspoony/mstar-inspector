/**
 * why: `t()` must stay usable before `initLocaleMessages` — unit tests and
 * scripts call it without a boot. The synchronous fallback, not the test
 * preload, has to provide that copy.
 */
import { describe, expect, test } from "bun:test";
import { enAdmin } from "../../src/i18n/admin/en";
import { en } from "../../src/i18n/en";
import { dictionaries, isDictionaryKey, t } from "../../src/i18n/t";
import { zhCN } from "../../src/i18n/zh-CN";

describe("synchronous fallback before initLocaleMessages", () => {
  test("an uninitialized registry still resolves both locales' copy", () => {
    expect(Object.keys(dictionaries).sort()).toEqual(["en", "zh_CN"]);
    expect(t("en", "common.saveFailed")).toBe(en.common.saveFailed);
    expect(t("zh_CN", "common.saveFailed")).toBe(zhCN.common.saveFailed);
    expect(t("en", "admin.header.title")).toBe(enAdmin.admin.header.title);
    expect(t("en", "nav.signedInAs", { name: "Octo" })).toBe(
      en.nav.signedInAs.replace("{name}", "Octo"),
    );
    expect(isDictionaryKey("settings.changesSaved")).toBe(true);
    expect(isDictionaryKey("not.a.dictionary.key")).toBe(false);
  });
});
