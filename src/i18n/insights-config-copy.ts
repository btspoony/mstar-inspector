import type { Locale } from "./resolve";

const enCopy = {
  insights: {
    hotspots: {
      openQueue: "Open filtered PR queue for {repo}",
      openQueueAll: "Open filtered PR queue",
    },
  },
} as const;

type CopyShape<T> = {
  readonly [K in keyof T]: T[K] extends string ? string : CopyShape<T[K]>;
};

const zhCopy: CopyShape<typeof enCopy> = {
  insights: {
    hotspots: {
      openQueue: "打开 {repo} 的筛选 PR 队列",
      openQueueAll: "打开筛选 PR 队列",
    },
  },
};

export const insightsConfigCopy = {
  en: enCopy,
  zh_CN: zhCopy,
} as const;

type CopyKey<T> = {
  [K in keyof T & string]: T[K] extends string ? K : `${K}.${CopyKey<T[K]>}`;
}[keyof T & string];

export type InsightsConfigCopyKey = CopyKey<typeof enCopy>;

export function tc(
  locale: Locale,
  key: InsightsConfigCopyKey,
  params?: Record<string, string | number>,
): string {
  let node: unknown = insightsConfigCopy[locale] ?? enCopy;
  for (const part of key.split(".")) {
    if (typeof node !== "object" || node === null) {
      node = undefined;
      break;
    }
    node = (node as Record<string, unknown>)[part];
  }
  const template = typeof node === "string" ? node : key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    params[name] !== undefined ? String(params[name]) : match,
  );
}
