---
category: Added
---

- **The Apps page now separates what a workspace can install from what it created.** Available Apps lists every App the read offers — the workspace's own, the shared catalog and the resolved platform App — as one card each, carrying its install state (not installed, setup incomplete, installed), the next step and a single Install, Continue or Open action. My created Apps below keeps the one creation entry.
- **An installation is confirmed once, by a manager, and the state is derived, never stored twice.** `app_installations.bot_selection_confirmed_at` records the Bot selection a manager confirmed; an installation reads as installed only when that confirmation exists, the mounted chain is nonempty and every mounted Bot is ready in the same read. A chain copied from the App's owner, a bind or a claim never counts as a choice, and no confirmation gates delivery, admission or entitlement.
- **Readiness is classified from stored nonsecret configuration.** The new setup read reports each Bot as ready or not with a reason (archived, runtime unavailable, model chain missing, provider configuration missing, configuration invalid). It decrypts no secret, calls no provider and promises no successful run.
- **Installing continues inside the dashboard.** A successful install or claim lands on `/dashboard/<workspace>/apps?install=<githubAppId>`, which opens a three-step GitHub → claim → Bots panel over the Apps page. When the workspace has no ready Bot the panel creates one in place and configures it with the App settings editor's own sections, then confirms through the existing chain route with `confirmInstallation: true`. Closing the panel writes nothing and leaves the card resumable.
- **`GET /dashboard/<workspace>/api/apps` now answers `available_apps`** (replacing `shared_apps`) with the per-App installation state, and a new member-readable `GET /dashboard/<workspace>/api/apps/:appId/installation-setup` serves the panel's Bots, readiness and pending installations.

<!-- CN -->
- **应用页现在把「可以安装什么」和「自己创建了什么」分成两个区块。** 可安装应用列出本次读取提供的全部应用（工作区自有、共享目录、已解析的平台应用），每个应用一张卡片，标出安装状态（未安装、安装未完成、已安装）、下一步动作，以及唯一的「安装／继续／打开」按钮。下方的「我创建的应用」保留唯一的创建入口。
- **安装由管理员确认一次，状态是推导出来的，不重复存储。** `app_installations.bot_selection_confirmed_at` 记录管理员确认的 Bot 选择；只有该确认存在、挂载链非空且本次读取中每个已挂载 Bot 都就绪时，安装才显示为已安装。从应用所有者复制来的链、绑定和仓库认领都不算选择，且该确认不参与投递、准入或权益判断。
- **就绪状态由已保存的非机密配置分类得出。** 新的安装引导读取接口会为每个 Bot 给出是否就绪及原因（已归档、运行时不可用、缺少模型链、缺少服务商配置、配置无效）。它不解密任何密钥、不调用任何服务商，也不承诺评审能够成功运行。
- **安装流程在控制台内继续。** 安装或认领成功后落在 `/dashboard/<workspace>/apps?install=<githubAppId>`，在应用页上方展开「GitHub → 认领 → Bot」三步面板。工作区没有就绪 Bot 时，面板就地创建一个，并使用应用设置编辑器自身的分区完成配置，然后通过既有链路由以 `confirmInstallation: true` 确认。关闭面板不写入任何内容，卡片仍可继续。
- **`GET /dashboard/<workspace>/api/apps` 改为返回 `available_apps`**（取代 `shared_apps`），其中包含每个应用的安装状态；新增成员可读的 `GET /dashboard/<workspace>/api/apps/:appId/installation-setup`，提供面板所需的 Bot、就绪状态与待认领安装。
