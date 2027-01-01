import { enAdmin } from "./admin/en";
import { zhCNAdmin } from "./admin/zh-CN";
import { en } from "./en";
import { registerLocaleMessages } from "./t";
import { zhCN } from "./zh-CN";

registerLocaleMessages("en", { ...en, ...enAdmin });
registerLocaleMessages("zh_CN", { ...zhCN, ...zhCNAdmin });

/**
 * The Worker renders both locales synchronously (SSR pages, API refusals), so
 * it registers both dictionaries at module load — unlike the SPA entry, which
 * preloads only its active locale.
 */
export * from "./index";
