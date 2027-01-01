import type { Locale } from "./resolve";

const enCopy = {
  insights: {
    hotspots: {
      openQueue: "Open filtered PR queue for {repo}",
      openQueueAll: "Open filtered PR queue",
      viewQueue: "View queue",
    },
    kpi: {
      zeroDelta: "+0",
      vsPrev: "vs previous",
    },
    quality: {
      action: "Action",
      severitySummary: "Must-fix {pct}%; peak {label}",
    },
  },
  targets: {
    columnApp: "App",
    columnBot: "Bot",
    columnPolicy: "Policy",
    columnStatus: "Status",
    policyInherited: "Inherited from workspace",
    policyCustom: "Custom policy",
    topology: {
      connection: "GitHub connection",
      app: "Review app",
      bot: "Review bot",
      policy: "Review policy",
      botEnabled: "Reviews enabled",
      botPaused: "Reviews paused",
      ownershipRepository: "Repository",
      ownershipApp: "App",
      ownershipBot: "Bot",
      ownershipPolicy: "Policy",
    },
  },
  apps: {
    installStatus: "Installation status",
    runtimeHealth: "Runtime health",
    installState: {
      installed: "Installed",
      notInstalled: "Not installed",
      removed: "Removed on GitHub",
    },
    health: {
      rejectedRecent: "{count} rejected recently",
      readyBots: "{count} ready bots",
      readyBotsOne: "1 ready bot",
      mountedBots: "{count} mounted bots",
      mountedBotsOne: "1 mounted bot",
    },
  },
  workspace: {
    defaultsScope: "{count} repositories in this workspace",
    defaultsScopeOne: "1 repository in this workspace",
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
      viewQueue: "在队列查看",
    },
    kpi: {
      zeroDelta: "+0",
      vsPrev: "较上一周期",
    },
    quality: {
      action: "操作",
      severitySummary: "必须修复占 {pct}%，峰值在 {label}",
    },
  },
  targets: {
    columnApp: "应用",
    columnBot: "机器人",
    columnPolicy: "策略",
    columnStatus: "状态",
    policyInherited: "继承工作区",
    policyCustom: "自定义",
    topology: {
      connection: "GitHub 连接",
      app: "审查应用",
      bot: "审查机器人",
      policy: "审查策略",
      botEnabled: "评审已启用",
      botPaused: "评审已暂停",
      ownershipRepository: "仓库",
      ownershipApp: "应用",
      ownershipBot: "机器人",
      ownershipPolicy: "策略",
    },
  },
  apps: {
    installStatus: "安装状态",
    runtimeHealth: "运行健康",
    installState: {
      installed: "已安装",
      notInstalled: "未安装",
      removed: "已在 GitHub 移除",
    },
    health: {
      rejectedRecent: "最近拒绝 {count} 次",
      readyBots: "{count} 个就绪 Bot",
      readyBotsOne: "1 个就绪 Bot",
      mountedBots: "{count} 个已挂载 Bot",
      mountedBotsOne: "1 个已挂载 Bot",
    },
  },
  workspace: {
    defaultsScope: "此工作区共 {count} 个仓库",
    defaultsScopeOne: "此工作区共 1 个仓库",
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
