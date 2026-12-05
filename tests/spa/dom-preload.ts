import { enAdmin } from "../../src/i18n/admin/en";
import { zhCNAdmin } from "../../src/i18n/admin/zh-CN";
import { en } from "../../src/i18n/en";
import { registerLocaleMessages } from "../../src/i18n/t";
import { zhCN } from "../../src/i18n/zh-CN";
import { warmDom } from "./dom";

// Tests render components directly, without the SPA's async locale preload;
// seed both locales synchronously so the synchronous t() keeps working.
registerLocaleMessages("en", { ...en, ...enAdmin });
registerLocaleMessages("zh_CN", { ...zhCN, ...zhCNAdmin });

await warmDom();
