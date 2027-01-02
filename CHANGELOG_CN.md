# 更新日志

本文件是 [CHANGELOG.md](CHANGELOG.md) 的中文摘要，与英文版逐版本对应。

各版本小节在发版时由 [`.changes/`](.changes/README.md) 片段汇稿生成——片段格式与提交流程见该 README。

## [Unreleased]

## [1.15.0] - 2027-01-02

### Changed

- **Dawn Brass v1.0 Dashboard 设计系统**：控制台在登录、首页、工作区、PR 队列与 PR 详情以及 Insights 与配置界面全面采用 Dawn Brass v1.0 双主题体系（`#797`–`#801`）：午夜海军蓝与浅色雪花石膏表面阶梯、暮紫强调色并将黄铜保留给品牌星标、八级排版角色、两级圆角、orbit-notch 外壳，并对齐侧边栏悬停弧线、次级按钮与内嵌凹槽样式。
- **发布前加固**：按钮悬停与禁用边框保持各自变体样式；切换工作区会清空过期的推广候选，Bot/成员页面忽略乱序响应，Insights KPI 卡片不再显示虚构的环比；移除成员、删除用户或降级成员时会撤销其工作区 MCP 令牌，OAuth 授权页披露请求的作用域并默认 `mcp:read`，OAuth 注册/授权按 IP 限流并清理过期的未使用客户端；修正 PR 队列判定分组以及侧边栏、队列表格与 PR 详情复选框的无障碍细节；staging 部署将未推送镜像视为未变更，并在远程 D1 迁移前校验必需密钥；同步更新未发布变更日志、设计文档、token 生成器注释、测试守卫与 i18n 对齐/死键检查，并将根目录 `@mstar-harness/engine` 与 `happy-dom` 固定为精确版本。
- **Harness 升至 7.1.0，omp SDK 升至 19.9.1**：根目录 `@mstar-harness/engine` 范围从 ^7.0.0 升到 ^7.1.0，`packages/runner` 引擎 pin 为 7.1.0，`sandbox-image/cli-global` CLI pin 为 7.1.0。`HARNESS_VERSION` 与解引用 tag SHA 更新为 7.1.0 / `adeef3defeed277e72452242478fc55eb614d5e9`。根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.9.0 升到 19.9.1，lockfile 将 `@oh-my-pi/*` 重新解析到 19.9.1。vendored provider-catalog 快照记录 `@oh-my-pi/pi-catalog` 19.9.1。`# image-inputs:` 指纹刷新为 `e0c40da93187edfd049d5defd76d9e2a`。
- **Admin 运行时与运维恢复控件：** `RuntimePage` 现在可编辑 `review.level.default`（默认省略文案）、展示 Bot 倍率分布，并暴露 maintenance-deferred 重放与 lifecycle retry 操作；`UsersPage` 支持带显式确认的运维用户移除，并如实展示 self-removal / sole-owner 拒绝信息；`POST /_internal_admin/api/lifecycle/retry` 对不支持的 `associationId` 输入改为返回 HTTP 400，不再保留解析后恒返 409 的死分支。
- **独立 Review Bot scope：** `GET /_internal_admin/api/bots` 现纳入无匹配 App 的独立 `review_bots` 行，并区分 App scope 与 Review Bot scope；Admin 控制台保留 `botScope` / `botSharedAt`，经 `PATCH /_internal_admin/api/review-bots/:botId/scope` 编辑 `review_bots.scope`，同时保留 App-backed 行的 App scope 编辑。
- **平台运行时设置上提：** `ATTEMPT_LOG_RETENTION_DAYS`（缺省 `30`，`1..365`）、`GATE_SECRETS_RETENTION_CAP`（缺省 `500`，`1..500`）与 `DEFAULT_CI_STATUS_TIMEOUT_MS`（缺省 `2500`，`500..15000`）现存于 `review_runtime_settings`，键名为 `platform.sweep.attempt_log_retention_days`、`platform.sweep.gate_secrets_retention_cap` 与 `review.ci_status.timeout_ms`，具备缺省回退、范围校验、带审计的 Admin GET/PATCH、`RuntimePage` 控件，以及 attempt 日志清理、门禁密钥清理、CI 状态超时解析与审查尝试执行中的读取者。
- **安全清理：** 删除 4 个无用 admin i18n key（保持 EN/ZH 对称），移除失效的 `scripts/bench-app-settings.ts` 基准脚本，并移除 `/dashboard/members` SSR 死链接；未 DROP 任何 D1 表或列。

### Fixed

- **账单跳转 CSP**：Dashboard 的内容安全策略现在只允许向已配置的账单跳转地址的精确 HTTPS 源提交表单；无效、非 HTTPS 或相对地址不会改变该策略。
- **远程 MCP 令牌作用域**：OAuth 与手动创建的 MCP 令牌统一使用 `mcp:read` 与 `mcp:write` 作用域。旧的只读令牌保持只读权限，写操作在缺少 `mcp:write` 时默认拒绝，手动创建令牌支持显式选择作用域。
- **自动账单退款**：当生命周期协调将已计费的审查发布标记为永久失败时，会自动退款且只退一次；重放不会重复退款。
- **重跑与维护门禁**：Dashboard 手动重跑与远程 MCP 端点现在与 webhook 处理一致地遵守审查工作流路由门禁和维护模式。
- **目录刷新检查**：目录刷新工作流现在会同时运行与源码同目录的测试以及测试目录下的测试。
- **清理与深链**：移除了未使用的 Dashboard 文案，未登录的 Dashboard 深链在登录后保留安全的 `/dashboard/...` 路径及查询参数。
- **自托管快速上手与 webhook 路由：** README / README_CN 的快速上手现会创建 `review-signal-queue` 生产者队列、执行必需的 `review.route.workflow` 门禁激活（`scripts/review-route-gate.sql`）、记录线上 `POST /webhook/:workspaceId/:appId` 路由、区分 Bot 页面（`/dashboard/<workspaceRef>/bots/<botId>`）与 App 设置标签页（`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`），并修正 Check `details_url` 行为、内置 provider 允许名单与 manifest 创建流程。
- **安全模型与已上线控制一致：** `SECURITY_MODEL.md` 现记录 `platform.llm_proxy_enabled` 出网锁死（`enableInternet: false`、`LlmProxyGateway` 与 `EgressPassThroughGateway`）及开关关闭时的策略、R2 review-input 桶与预签名密钥、Remote MCP 与 OAuth 2.1 PKCE 作用域校验、签名 Ops 控制面、计费网关 webhook 与 CSP `form-action` 精确来源、零密钥 LLM 代理 Durable Object，以及 `/setup/:appId` 与运维用户移除。
- **运行时配置清单补全：** `docs/runtime-configuration.md` 覆盖全部 `review_runtime_settings` key（含 `platform.sweep.attempt_log_retention_days`、`platform.sweep.gate_secrets_retention_cap` 与 `review.ci_status.timeout_ms`）、`billing_checkout_open` 服务端开关、全部 Worker secret 与部署期绑定/变量、6 位 `review_config_override_mask`，以及工作区 bot-PR 策略、审查规则与重跑徽章设置。
- **运维手册修正并去重：** `docs/deploy.md` 现记录 12 条生产 Workers Route（非 Custom Domain）、5 个必需 Worker secret、4 个 plain var 加 `PLATFORM_OPERATORS`、按工作区配置的 bot-PR 策略、两个 cron 触发（`*/15 * * * *` 负责扫描与协调器，`* * * * *` 负责 Check 恢复）、16 字段 `reconcile` 与 11 字段 `sweep` 运行时 PATCH 结构、manifest 订阅 `pull_request_review_comment`、平台故障 Credits 自动退款、运维控制台用户移除、现行 `bot_*` 表与 dashboard 路由，以及当前工具与 Durable Object 迁移版本；重复的迁移表与清单改为指向 `migrations/` 与 `docs/runtime-configuration.md`。`docs/release.md`、`.env.example`、`AGENTS.md`（Decision OS v2、Bot 表、部署期密钥例外）与 `corpus-discovery` 技能（可选 `CONCEPTS.md`）也已对齐。

### Added

- **LLM Proxy 与出口隔离契约**：新增权威规范 `docs/specs/architecture/llm-proxy-and-egress-isolation.md` 及配套 ADR `2027-01-01-llm-proxy-egress-and-segment-billing`，完整描述零密钥代理路径：`platform.llm_proxy_enabled` / `platform.llm_proxy_policy` 开关与策略、不透明 `mstcap_` 能力令牌与冻结声明、`LlmProxyGateway` 的密钥轮换与响应抹除、`KeyCooldownV1` Durable Object（`v4` 迁移）、`EgressPassThroughGateway` 锁定沙箱出口，以及按段计费（`proxy_call_ledger`、`billing_credit_holds.segment_id`、`migrations/0177_proxy_segment_billing.sql`、`"proxy"` / `"proxy_key_attempt"` 遥测）。
- **规范、ADR、决策与知识库对齐**：修正 `docs/specs/**`、`.agents/adr/**`、`.agents/decisions/**` 与 `.agents/knowledge/**` 中已漂移的现状描述——`PrReviewCoordinator` 嵌套与重跑入口、共享 Bot 资格、六标签页 Workspace Settings、AI 密排日志来源与事件计数、Review Budget 守卫步骤、运营管理面的路由与页面数量、双向 `Supersedes:` / `Superseded-by:` 头、`Spec:` 头、相对锚点、已删除的表名、先例中精确的 `§ Heading` 指针以及过时的知识库引用。`docs/specs/README.md` 现已成为所有架构与功能规范的完整索引。
- **CI 一致性门禁**：新增 `scripts/check-runtime-surfaces.ts`（实时运行配置键与 Admin 路由必须同时出现在文档、API 与 SPA 界面，并附显式仅 API 白名单）、`scripts/check-doc-links.ts`（相对链接、`#anchors`、`§ Heading` 指针、反引号仓库路径、`bun scripts/*` 调用与缺少 `--config` 的 `wrangler` 命令），并扩展 `scripts/check-adr-anchors.ts`（双向 `Supersedes:` / `Superseded-by:`、`Spec:` 与禁止的 `Date:` 头、活跃 ADR 中引用已删除 D1 表名，以及拒绝活跃 ADR 中的 `.ts`/`.tsx` 行号锚点）。每个脚本都附带基于夹具目录树的负向自测，并接入 `.github/workflows/ci.yml` 的 `checks` 任务。

## [1.14.0] - 2026-12-31

### Changed

- **平台故障审查的自动退回 Credits：** 已扣费的审查尝试若终态落入 8 个平台故障无交付闭集且没有 durable publication，现在会按 `executionToken` 幂等地向工作区恰好退回一次对应 Credits，重试、恢复与对账不会重复退款；抢先取消、已降级发布、清理受限以及已发布的尝试均不退款，8 条失败摘要如实说明自动退回，并新增已实现的 ADR 固化该契约。
- **计费 Catalog 与 Free 共享 Bot 拒绝安全：** 仪表盘 Catalog 在 Free 共享 Bot 开关处于退化读时不再追加不可变 catalog 快照；Webhook Free 共享 Bot 资格拒绝（GitHub 账号年龄门禁或平台禁用）现使用各自真实的失败码与文案，不再复用平台关闭的交付延后文案；billing-wire 单一来源 ADR 中 Unlimited 工作区 banner 的表述也已与 Free/metered 的实际行为一致。
- **MCP OAuth 并发标签页与手动重跑扫表：** MCP OAuth 的 CSRF state 按授权请求隔离，两个 picker 标签页不再互相失效；手动重跑孤儿认领的协调器在 ordinary 与 owed lane 之前限制每轮 D1 查询工作量，同时保持确定性状态迁移规则不变。
- **未接线导出裁决与 Top-Up 配对证明：** 4 个未接线导出逐一给出接线或移除的显式裁决，并同步引用它们的 spec 与 knowledge；peer-server 接口与往返测试套件现以合成 fixture 覆盖 Top-Up checkout handoff、带 pack 的 catalog sync、`credit.top_up_purchased` 与 `credit.top_up_refunded`。
- **公开 `wrangler.jsonc` 模板与 fail-closed 配置渲染器**：受版本控制的 `wrangler.jsonc` 不再包含真实的 Cloudflare D1/KV 标识符或生产路由 host/zone，这些位置改为显式合成占位符（`__STAGING_KV_ID__`、`__STAGING_D1_ID__`、`__PROD_KV_ID__`、`__PROD_D1_ID__`、`__PROD_ROUTE_HOST__`、`__PROD_ZONE_NAME__`），其余绑定、队列、迁移、可观测性、静态资源、变量、注释与 `containers` 配置均保持不变。新增的 `scripts/render-wrangler-config.ts` 在解析 JSONC 模板时不会破坏字符串中的 URL，按 fail-closed 校验必填值（格式、空值/空白、占位符），写出权限为 `0600`、零残留占位符的 JSON 配置，且绝不打印注入值。两个部署 workflow 现在从六个 GitHub Actions Variables（`STAGING_KV_ID`、`STAGING_D1_ID`、`PROD_KV_ID`、`PROD_D1_ID`、`PROD_ROUTE_HOST`、`PROD_ZONE_NAME`）渲染 `./wrangler.deploy.jsonc`，为每个依赖配置的 `wrangler` 命令传入 `--config ./wrangler.deploy.jsonc`，并在每次运行结束时清理渲染文件；`wrangler.local.jsonc`、`wrangler.deploy.jsonc` 与 `.wrangler.env` 均已 gitignored。本地运维使用 `bun scripts/render-wrangler-config.ts --out wrangler.local.jsonc` 渲染 `wrangler.local.jsonc`，并通过 `wrangler --config wrangler.local.jsonc ...` 执行命令（详见 `docs/deploy.md`、`README.md` 与 `README_CN.md`）。

## [1.13.0] - 2026-12-30

### Changed

- **omp SDK 升至 19.9.0**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.15 升到 19.9.0，lockfile 将 `@oh-my-pi/*` 重新解析到 19.9.0。vendored provider-catalog 快照按已安装的 `@oh-my-pi/pi-catalog` 19.9.0 重新提取，并同步生成的 model-limits 表。`# image-inputs:` 指纹刷新为 `4fa529b3076eddd02017a6fa6b3e3d0d`。harness pin 仍为 7.0.0-rc.7。
- **Gate Card V1.1 评论布局：** GitHub 评审评论的顶部元数据行改为 ``Round N · `<sha7>` · since `<base7>` · Gate <floor>[ passed]``（不再带 confidence 后缀），移除正文底部可见的 `Review N · commit` 尾行，在 Score breakdown 下方渲染 Linked-issue AC 的 GitHub Alert（未通过/部分通过为 `> [!WARNING]`，全部通过为 `> [!TIP]`）及其折叠的 AC 清单 / `Verified checks`，将折叠的 `📋 Fix prompt for AI coding agents (N items)` 与单行操作栏提升到 `**What this PR does**` 下方，finding 仅渲染 `Why` + `Fix`，移除 `## 🛠️ Plan to fix`，并把历史 finding 与被否决线索合并为单个折叠的 `Revalidated findings & rejected leads` 区块且不暴露内部术语。报告文本的中和规则现在保留合法的单层 `- ` 列表项，同时继续中和内嵌的标题、代码围栏、表格、引用、有序列表与嵌套列表。
- **报告 seat 提示词与沙箱镜像输入：** runner 的报告提示词改为要求 1–2 句 `overview` 与 `planToFix: "none"`；沙箱镜像的 `# image-inputs:` 指纹刷新为 `8d2b8324404fbc6eec9202e7dac58e74`。
- **Harness 7.0.0 GA 对齐：** 将全部五处 harness 版本固定点对齐到 `mstar-harness` `7.0.0`（`7a8108521ac926587fc54aed286f2ae2117974fb`）—— 根目录 `@mstar-harness/engine` 版本范围、`packages/runner` 引擎 pin（`@oh-my-pi/pi-coding-agent` 保持 `19.9.0`）、`sandbox-image/cli-global` CLI pin、`src/contracts/sandbox-images.ts`（`HARNESS_VERSION` 与 `harnessRef`），以及 `sandbox-image/Dockerfile`（固定 ref 与刷新后的 `# image-inputs:` 指纹）。
- **Harness 7.0.0-rc.10 接入（Decision OS v2）：** 接入 `mstar-harness` `7.0.0-rc.10`（`a435d1b997709fb9a7df33f7e7b60e4733bb8d38`）的四语料库（four-corpus）仓库布局 —— 仓库决策目录配置、`.agents/decisions/**` 下的核心决策文件与先例、静态 `project-decision` 路由技能，以及更新后的 `corpus-discovery` 技能。将全部五处 harness 版本固定点对齐到 `7.0.0-rc.10`：根目录 `@mstar-harness/engine` 版本范围、`packages/runner` 引擎 pin（`@oh-my-pi/pi-coding-agent` 保持 `19.9.0`）、`sandbox-image/cli-global` CLI pin、`src/contracts/sandbox-images.ts`（`HARNESS_VERSION` 与 `harnessRef`），以及 `sandbox-image/Dockerfile`（固定 ref 与刷新后的 `# image-inputs:` 指纹 `4c5e9e93b424477db4672149ddb1f1db`），并重新解析根目录、runner 与 CLI 的 lockfile。
- **引擎版本升级与 `gatePassed` 一致性：** 将 `@mstar-harness/engine` 与 `@mstar-harness/cli` 的锁定版本升级到 `7.0.0-rc.9`，覆盖 Package、runner、沙箱 CLI、运行时契约与沙箱镜像等固定版本的位置，`# image-inputs:` 指纹由 `bun scripts/check-image-inputs.ts --base origin/main --write` 刷新。准备阶段现在直接从 `getForExecution` 已读取的工作区默认值推导生效的 Check 门禁（`reviewGate`），不新增任何 D1 查询；发布时把调用方计算的 `gatePassed`（`evaluateReviewGate(...).pass`）传入 `renderReviewMarkdown` / `renderVerdictHead`，使 Gate Card 头部与 Check Run 结论一致。rc.9 的 Override Invariant 保证 `needs fixes`、`blocked`、`incomplete` 永不会渲染 `Gate <floor> passed`，`gatePassed: false` 会抑制分数达标 `ship it` 上的 `passed`，而缺少 `reviewGate` 的旧版在途快照会省略 `gatePassed`，由引擎回退到内置 Override Invariant 与分数门槛。
- **Scoring V2 信号与引擎版本：** 将 `mstar-harness` 引擎锁定升级到 `7.0.0-rc.7`；Worker 现在为被评审的 head 采集非自身的 `ciStatus`（仅排除 Inspector 自己的 Check Run，`cancelled` 永不算失败，获取失败时 fail-open 为 `none`，不新增沙箱步骤），并采集全 PR 的 `prChangedPaths`（在 2 MiB 有界读取内的 diff 做内存解析，超过时回退到 numstat/前缀，并通过 `PreparedAttempt`、R2 快照、`RunnerInputJson` 与 `AgentRuntimeRunInput` 透传）。`buildScoringSignals` 基于这些路径驱动 `changedPaths`/`hasExecutableChanges`；`hasSpec` 仅在关联 issue 带有显式验收标准清单时为真；报告 seat 可选返回的内部 `unmetAc` 会在报告完成后重新合成 `spec_alignment`；被过滤的 `truncated_scopes` 会剔除否定性/无意义的免责声明；`sinceSha` 原生传给引擎 `renderReviewMarkdown`（移除 Inspector 后处理拼接，布局、marker、预算截断与防注入保持不变）。沙箱镜像的 `# image-inputs:` 指纹通过 `bun scripts/check-image-inputs.ts --base origin/main --write` 刷新。

## [1.12.0] - 2026-12-29

### Changed

- **v0.9 紧凑密度标尺：** 将设计系统 token 源锁定为已批准原型的标尺——控件高度 `24/26/30/38px`（`control-h-xs/sm/md/lg`）、Tab 条 `36px`（`tab-h`）、表格行 `34/40px`、圆角 `6/10px`——并增量添加 `13px`/`11px` 语义字号角色（`copy-13`、`label-13`、`button-13`、`label-11`），`body` 默认使用 `copy-13`。
- **原语单一源与 SPA 清理：** 将 Button、Input、Select、Tabs、Table、Card、DropdownMenu、Sidebar、Sheet、StatusBadge、DataTable 与 SettingsRow 全部接回语义 token，清除全站 16 处 `h-7.5` 页面覆写与 `LoginPage` 的 `h-10`（主 CTA 直接使用 `Button size="lg"`），并将 Tab 条覆写统一到 `--tab-h`。
- **回归门禁与文档：** 新增 `single-source-sizing` 静态规则（拦截 `h-7.5` 覆写与核心原语中的 `h-9`/`h-10`/`text-sm`），重新生成 `tokens.css`、SSR token、fixture 与预览页，将 `DESIGN.md` 同步到 v0.9，并补充无头 Chromium 计算样式断言覆盖锁定标尺。
- **控制台结构对齐 Dawn Brass p1 原型：** 按 p1 卡片语法重构控制台——PR 队列分组卡片配单一分值徽章与作者元信息、PR 详情单行头部配精确对齐的 `ScoreGateBar` 门禁刻度与可折叠四维评分卡、圆角发现卡片与安全行内代码渲染、紧凑修复提示抽屉配分段格式与范围切换，以及统一的 `MetricBand`、`DataTable`、`SettingsRow` 与危险按钮样式。顶栏面包屑仅在二级实体详情页显示，且不再泄露内部标识符。
- **Scoring V2 单分制界面：** PR 队列行、PR 详情与审查记录仅展示唯一 0–100 交付分，移除并排置信度徽章；置信度、校准状态与充分度封顶说明收进可折叠评分卡明细。质量洞察的校准条移至「质量与热点」页签底部下沉条，明细默认折叠。
- **质量洞察三页签对齐：** 审查趋势、质量与热点、用量与费用页签统一为等高 KPI 卡片、对称图表卡片（底部对齐图表与可换行图例）、问题类别与未通过验证原因卡片、含「必须修复」列的热点文件表，以及千分位格式且 tooltip 保留精确值的提供方/模型用量表。所有新增后端指标（首轮通过率、平均修复周期、热点必须修复数、封顶审查数）均做防御式解析与优雅回退。
- **机器人、工作区设置、仓库、应用、登录与欢迎页：** 其余页面统一到 p1 卡片与细线语法——机器人概览/配置卡片、工作区设置六页签（套餐用量、账单、审查策略、自动加载的 MCP 令牌与 TOML 片段、含内嵌席位徽章与邀请弹窗的成员页、右对齐危险删除的常规页）、合并后的仓库空态引导卡、卡片化的应用与应用详情分区及 Lucide 排序/移除图标、无框 Dawn Brass 登录 Hero 与三列欢迎页特性格。全部现有权限、套餐门控、弹窗与运行时隐藏契约保持不变。
- **受控设计系统 Fixture：** 新增脱敏且同步单分制的原型（`src/design-system/prototypes/dashboard-launch-polish.html`）、机器可读契约 fixture（`dashboard-launch-polish.fixture.json`）、CI 契约测试，并刷新设计系统预览矩阵。
- **默认评审门禁下限提升至 80：** 平台默认的 Check Run 最低分（`DEFAULT_CHECK_MIN_SCORE`）从 `60` 调整为 `80`，与目标列默认值和控制台评分门禁保持一致。显式保存了 `check_min_score` 的工作区或目标继续沿用各自配置的下限。
- **升级至 mstar-harness 7.0.0-rc.3：** `@mstar-harness/engine` 与 `@mstar-harness/cli` 在根目录、runner 与沙箱 CLI-global 的 manifest、lockfile、`src/contracts/sandbox-images.ts`（`HARNESS_VERSION`、`harnessRef`）以及 `sandbox-image/Dockerfile` 的固定引用与 `# image-inputs:` 哈希中统一升级到 `7.0.0-rc.3`（Scoring V2 `scoring-v2.0-beta.3`），同时 `@oh-my-pi/pi-coding-agent` 仍固定为 `19.8.15`。
- **Gate Card V1.1 单分数：** 评审评论改为渲染单个 0–100 交付分数（`## <emoji> Verdict: \`<token>\` · <score> / 100`），标题与元数据行不再出现并列的 `Confidence XX% (Tier)`；交付充分性上限（80/85 上限）作用于 `tally.caps` 与封顶分数，且折叠的 `Score breakdown` 仅对 `scoring-v2.0-beta.3` 记录渲染交付上限说明，旧版 `scoring-v2.0-beta.2` 或无版本记录不渲染，同时保持 `evaluateReviewGate` 的 Override Invariant 与 `mstar.review/v1` 兼容性不变。
- **Dashboard PR 接口字段投影：** PR 队列、head 与详情响应新增 `author_login: string | null`；详情新增生效后的 `pull_request.check_min_score: number | null`（目标覆盖、工作区继承、默认回退，无目标行时为 `null`）；`latest_review` 新增 `round`、`caps` 与 `score_version`；`reviews[]` 新增 `caps` 与 `score_version`；findings 支持 `?include_resolved=1`（默认仅 `state = 'open'`；`=1` 同时包含 `addressed` 与 `dismissed`，非法过滤值返回 `400 { "error": "invalid filter" }`），并为每条记录返回 `state`、`last_seen_round` 与 `resolution_summary`。
- **Insights 质量与校准指标：** 工作区与目标的 insights 摘要新增 `quality_metrics.{first_pass_rate, first_pass_reviews, first_pass_passed, median_fix_cycle_ms}`、`hotspot_files[].must_fix` 以及 `calibration.capped_reviews`，具备明确的 null 与零值语义，且全部在现有单次 `db.batch` 内完成，语句数与批次数预算保持不变。
- **零迁移、零额外 D1 波次：** 本次升级不新增 D1 迁移、不新增额外的 D1 batch 或语句波次，Dashboard 性能预算保持不变。
- **工作区设置统一卡片语法：** 将可复用的 `SettingsCard` 模式（默认与危险色调、标准化标题栏、flush 主体）沉淀到设计系统，并把工作区设置全 6 个 Tab 与单仓设置统一迁入该卡片。审查策略渲染 3 张卡片（`审查触发与门禁`、`准入与自动化行为`、`审查规则与范围`），MCP 将 3 个分区收进卡片且刷新按钮归位到 API Key 标题栏，成员页渲染 2 张 flush `DataTable` 卡片且席位芯片与邀请按钮位于标题栏，常规页将工作区信息与危险色调删除卡片并列。
- **PR 详情、质量洞察与机器人：** 审查记录行使用 `px-4 py-3.5` 内边距与双行层级、带间距的严重度统计、去重后的模型归属与右对齐相对时间；评分卡标题移除 `Scoring V2` 前缀；质量洞察用柔和 `共享` 内联徽标替代原始 `bot_scope`；机器人列表移除「共享状态」列并以名称旁内联徽标标识共享机器人；机器人详情移除多余的配置切换按钮。
- **设计系统落盘：** 提升 `SettingsCard`，落盘设置 p1 原型及其机器 Fixture 与契约测试，同步 dashboard-launch-polish 原型，并在 `.agents/knowledge/best-practices/unified-settings-card-and-row-grammar.md` 沉淀设置卡片与行语法。

## [1.11.0] - 2026-12-28

### Added

- **PR 评审评论中的 Agent 修复提示词：** 可执行的 finding 现在会在整体评审评论中渲染一个确定、已脱敏、围栏安全且受长度预算约束的可折叠“Fix prompt for AI coding agents”区块，按 `must-fix` -> `should-fix` -> `may-fix` 排序（同类内保持稳定顺序，默认排除 `nit`，无可执行 finding 时省略），包含文件/行号位置、标题、正文摘要与验证说明；动态反引号围栏可防止围栏逃逸，严格的剩余字符预算确保评论不超过 GitHub 65,536 字符上限，同时不破坏 Inspector 机器标记。
- **App 洞察页签中的质量洞察：** 洞察页签现在在原有记录视图同一平面上展示摘要中的评审质量指标——已解决率、驳回率、复核真实性及主要不可验证原因、每个已解决发现项的成本、高频问题分类、热点文件以及按 Bot 统计的效率，各表格均提供明确的空状态，金额统一以 Credits 格式呈现。缺失或解析失败的质量数据会被省略，不会显示虚构数字。
- **Pull request 详情页的“Copy Fix Prompt”：** 当 pull request 存在可执行发现项（`nit` 以上级别）时，PR 详情页提供“Copy Fix Prompt”操作，可复制一段确定、面向 AI 编程代理的提示词，按 `must-fix` -> `should-fix` -> `may-fix` 排序，包含文件/行号位置、标题、正文摘要与验证说明，并在页面内提示复制成功或失败。
- **Bot 乘数写入范围 `0.01–10`：** 共享 Bot 定价表单现在将乘数输入限制在 `0.01–10`，在输入框旁显示“Allowed range: 0.01–10.”范围提示，并在超出范围时给出更新后的校验提示。
- **受保护基分支仓库内审查指令：** 每次审查仅从 PR 基提交 SHA（绝不从 PR head 分支或工作树）读取 `.mstar-inspector.md` 或 `.github/mstar-inspector.md`，限制为白名单路径、有界大小与不拆分代理对的截断、密钥脱敏，并以 `<repo_base_review_rules>` 围栏块注入提示词（从属于工作区规则与 JSON 输出结构、密钥脱敏和证据依据），文件缺失或不可读时 fail-open。
- **Check Run `details_url` 指向 Dashboard PR 详情页：** 仅当已配置 `dashboard.public_origin`、该 App 与仓库存在活跃的 `review_targets` 行，并且工作区未开启 `suppress_public_repo_badge` 或 PR 台账行已证明 `repo_private = 1`（失败关闭：缺失、`NULL` 或 `0` 均省略链接）时，审查 Check Run 才携带指向该 PR Dashboard 详情页的 `details_url`（`${public_origin}/dashboard/${workspaceRef}/repos/${targetId}?tab=pull-requests&pr=${owner}/${repo}/${prNumber}`，不含 `&rerun=1`，也不含任何 token、密钥或执行状态）；其余情况完全省略 `details_url` 属性。解析器仅读取 D1、零 GitHub API 调用，查询异常时失败开放，绝不阻断 Check 创建。
- **预付费阶段容器丢失后的有界单次自动重派：** 当审查尝试以 `review.container.lost_before_paid` 失败、终态失败已结算且无待付项时，worker 会在容器清理完成后通过持久 successor outbox 记录并入队恰好一个替换 delivery，携带新的 delivery key、attach 身份与 attempt/Workflow 身份，并标记 `container_loss_retry_of`。已属于替换 delivery 的载荷再次丢失绝不重试；`review.container.lost_after_claim`、未知的已付费结果以及已结算但仍欠付的失败同样永不重试；入队瞬时失败会保留待付记录供路由对账恢复。
- **PR 列表审查元数据：** `listPullRequests` 的 `latest_review` 在原有 `verdict` 与 `reviewed_at` 基础上新增 `round` 与 `severity_counts`（`must_fix`、`should_fix`、`may_fix`、`nit`），在既有最新审查子查询内计算，零额外 D1 查询或波次。既有消费方保持兼容；无发现项的审查返回全 0 计数，`round` 为 `NULL` 时返回 `null`。
- **跨轮次审查记忆：** 每轮新的审查现在会在席位与深度提示词中同时注入一段有界、按不可信数据围栏包裹的摘要，覆盖本 pull request 先前的 `open` / `dismissed` 发现项以及负向开发者反馈（`false_positive`、`intentional`、`noisy_style`），避免同一问题换种说法被重复报告，并让已驳回项不再复现。线协议上限为 30 条、6000 字符，标题与反馈备注各 200 字符，不包含原始发现项正文，会剥离控制字符并中和围栏突破，同时声明该区块从属于 JSON 输出 schema、密钥脱敏与证据依据。
- **租户隔离的先前发现项读取：** 存储查询严格匹配工作区、存活目标、存活工作区、pull request，以及大小写不敏感的 owner/repo 范围，即使状态为已解决也包含带负向反馈的记录，排序为负向反馈优先于已驳回、已驳回优先于未解决，同级按最新优先；读取失败时记录警告并失败开放。自由文本在序列化前会先经密钥形态与精确密钥脱敏。
- **兼容的快照与产物透传：** 先前发现项列表为空或缺失时完全省略该字段，首轮快照保持字节一致、旧快照仍可正常解码；runner 会在输入 JSON 与已存快照中严格校验该字段。无需数据库迁移、不设 Pro 套餐门槛、不新增配置项——跨轮次审查记忆对所有套餐开放。
- **工作区 PR 队列与质量洞察：** 工作区管理员现在登录后直接进入 `/dashboard/<workspace>/prs` 分组 PR 队列，普通成员落在 `/dashboard/<workspace>/repos`。队列基于真实审查字段将 PR 分为 Reviewing、Needs attention 与 Ready / Completed 三组，提供带实时数量的状态筛选胶囊、仓库筛选、关键词搜索、刷新以及 `j` / `k` / `Enter` 键盘分诊。新增 `/dashboard/<workspace>/insights` 页面，将工作区级质量洞察纳入主导航。
- **分组可折叠侧栏与简洁顶栏：** 桌面侧栏按 Review 与 Configure 分组，可通过顶栏按钮或 `[` 快捷键折叠为图标，并保留移动端抽屉。44px 顶栏新增可点击面包屑，以及仅在审查进行中出现的实时 reviewing 指示器，同时保留 L3b 品牌标识与工作区切换器。
- **成员管理并入设置与书签兼容：** 工作区成员管理现位于设置的成员页签（`/dashboard/<workspace>/settings?tab=members`）。既有 `/repos`、仓库详情与 `/members` 书签 URL 继续正常使用。
- **质量洞察中的误报沉淀候选卡片：** 质量洞察在质量指标下方新增“误报沉淀候选”卡片，按当前工作区或仓库作用域展示可转化为自定义规则或路径忽略的反复误报反馈分组，并显示反馈数量与示例说明。所有者和管理员可编辑草稿内容、选择沉淀到整个工作区或当前仓库，并一键提升整组反馈；普通成员看到只读视图。候选加载失败时卡片在本地降级提示，不影响质量指标展示，且沉淀功能不设套餐门槛。
- **Remote MCP「连接你的编码助手」引导：** 在 Pro SaaS 与自托管工作区中，MCP 访问令牌设置行新增 30 秒连接引导，说明 OAuth 2.1 浏览器一键授权流程（在支持 OAuth 的客户端中填入 MCP 端点 URL 并在浏览器确认授权，签发的 `OAuth: <client>` 令牌可随时在下方列表撤销）。引导提供 Claude Code CLI、Cursor / Windsurf（`mcp.json`）和 Codex / 通用 HTTP 的一键复制配置片段（均使用实时端点 URL），以及中英文的快速试用提示词。原有 Pro 锁定提示与手动令牌创建/撤销流程保持不变。
- **Pull Request 详情页修复提示词范围与格式选择：** 「复制 AI 修复提示词」新增范围选择（全部非 nit 问题、仅必须修复、必须修复与建议修复）和输出格式选择（Markdown、精简任务清单，或仅包含安全发现字段的结构化 JSON）。默认复制行为保持不变；所选范围无匹配问题时会显示明确提示而不是复制空内容。
- **PR 最新评审分数：** PR 台账行现在提供 `latest_review.score`，即最新评审 envelope 中的整数 `tally.scorePct`（0–100）；缺失、格式异常或超出范围时为 `null`。
- **Insights 热点文件仓库维度：** `quality_metrics.hotspot_files` 行新增 `repo`（`owner/repo`）并按 `(repo, file_path)` 分组，不同仓库中的同名文件分别统计，并列时按 `total DESC, repo ASC, file_path ASC` 排序。
- **Insights 机器人元数据：** `quality_metrics.by_bot` 行新增 `bot_name`、`bot_workspace_name` 与 `bot_scope`，仅在机器人及其所属工作区均未删除，且机器人为当前工作区拥有或已共享时返回，否则为 `null`。
- 新增**发现项反馈与驳回转规则学习核心**：按发现项存储反馈并保存级联外键与原始发现项字段快照，在现有规则上限内生成按确定性排序的路径忽略与自定义审查规则候选，并在质量洞察指标中增量返回 `feedback_summary`，包含各信号计数、准确率与高频误报分类。
- **发现项反馈 HTTP API：** 新增按工作区与目标作用域读取 pull request 反馈、记录或清除单个发现项信号（`helpful`、`false_positive`、`intentional`、`noisy_style`）、列出提升候选，以及将反馈提升为工作区或目标级自定义规则或路径忽略的接口；所有响应均为 `Cache-Control: private, no-store`，写入需要管理员成员，且不设套餐门槛。发现项列表响应现在包含 `review_finding_id`。
- **Atelier Stream 中的发现项反馈：** pull request 详情页为每个发现项提供一键信号控件（再次点击当前信号即可清除，非管理员仅见只读标识），并针对驳回类信号提供内联的“提升为规则”面板，支持编辑自定义规则或路径忽略草稿、选择工作区/目标作用范围，并展示已提升状态及成功/失败提示。
- **质量洞察中的准确率指标与主要误报类别：** 当存在反馈摘要数据时，质量洞察新增“准确率”指标（附各信号计数上下文，无分母时显示 `—`）与“主要误报类别”表格（提供明确的空状态）；不含反馈摘要的旧数据渲染保持不变。中文质量洞察 KPI 标签统一为 `已解决率` / `驳回率`。发现项反馈与规则提升为核心质量能力，对所有套餐开放。
- **发现项修复建议：** pull request 发现项响应现在包含 `fix`（`string | null`），投影随每个发现项保存的可选模型修复建议；缺失、空白、非文本或格式非法的值返回 `null`，复查流水线不会收到该字段。
- 新增**GitHub 行内审查评论反馈**：直接回复本 App 的行内审查评论，以 `@<appSlug>` 加反馈指令（`误报` / `有意为之` / `噪音` / `有帮助`，或 `false-positive`、`intentional`、`noisy`、`helpful` 等英文同义词）及可选说明即可记录发现项反馈（不设 Pro 门槛），并在回复评论上尽最大努力添加 `+1` 回应，无需新增 GitHub App 权限。
- **Remote MCP 新增 OAuth 2.1 授权码 + PKCE（S256）浏览器一键连接：** MCP 客户端可通过 `/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-protected-resource/mcp` 上的 RFC 9728 受保护资源元数据，以及 `/.well-known/oauth-authorization-server` 上的 RFC 8414 授权服务器元数据完成发现；`POST /mcp/oauth/register` 提供 RFC 7591 动态客户端注册，并对 `redirect_uri` 做严格校验（仅允许回环地址的 `http` 或其他 `https`，禁止片段、用户信息与通配符，要求精确匹配且为 1–10 个不重复 URI）。`GET`/`POST /mcp/oauth/authorize` 会在任何重定向之前校验客户端、`redirect_uri`、响应类型与 S256 PKCE 挑战，未登录用户经 `/dashboard/login` 携带 `return_to=/mcp/oauth/authorize?req=...` 返回，已登录用户看到 CSP 安全的 SSR 工作区选择页，CSRF 令牌同时以哈希形式落库并写入 `HttpOnly` Cookie。有权限的工作区可选，SaaS Free 工作区则被禁用并显示 Pro 提示与前往 `?tab=plan-usage` 的升级链接；对 Free 工作区批准会返回 `403`，拒绝与批准分别通过 `error=access_denied` 或一次性 `code`（保留 `state`）重定向回客户端。
- **OAuth 令牌交换铸造真实工作区 MCP 令牌：** `POST /mcp/oauth/token` 响应带 `Cache-Control: no-store` 与 `Pragma: no-cache`，仅接受 `grant_type=authorization_code`（支持表单与 JSON 请求体），并原子消费 5 分钟有效的一次性 S256 PKCE 授权码（重放、过期、校验器错误、`client_id` 错误或 `redirect_uri` 错误均返回 `400 invalid_grant`）。交换时会重新检查存活工作区与套餐，因此 Pro 降级为 Free 时返回 `403 access_denied` 且不会铸造任何令牌；否则通过 `mintWorkspaceMcpToken` 铸造标准 `workspace_mcp_tokens` 令牌，标签为 `OAuth: <clientName>`、创建者为批准用户，达到 10 个有效令牌上限时返回清晰的 `invalid_request` 错误，成功响应为 `{ access_token, token_type: "Bearer", scope, workspace_id }`。铸造出的令牌可直接访问 `/mcp`，与手动铸造的令牌一同显示在工作区设置页并通过同一撤销操作立即失效；`/mcp` 的 `401` 响应现在携带 `WWW-Authenticate: Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`，`wrangler.jsonc` 也在 `run_worker_first` 与生产 `routes` 中将上述 well-known 路径路由到 Worker。
- **Remote MCP 新增四个工作区级工具与工具注解：** `get_review_rules`（读取工作区默认评审规则，或某个唯一存活仓库目标的有效规则与覆盖项）、`record_finding_feedback`（记录评审发现反馈，归属者为 MCP 令牌 `mcp:<tokenId>`）、`list_feedback_candidates`（按工作区或唯一存活目标筛选路径忽略与自定义规则晋升候选），以及 `trigger_rerun`（在通过存活 PR 账本行、App、安装、暂停状态、全局开关、评审 Bot 权益与绑定配置等校验后，为工作区内某个 PR 的当前 head 触发手动评审重跑；新的模型执行按正常计费、不存在计费绕过，而 `already_running`、校验拒绝和恢复交接不产生新的模型费用）。`tools/list` 中全部十个工具现在都带有 MCP `2025-03-26` 注解（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）。Pro 权益门禁保持不变：SaaS Free 工作区在 JSON-RPC 分发前仍收到 HTTP `403` `{"error":"mcp_requires_pro"}` 且无任何副作用，自托管部署继续可用全部十个工具。
- 新增**质量洞察后端指标**（`quality_metrics`），在工作区与目标洞察摘要接口中返回：生命周期处置计数与比率、按合并级别细分、复核真实性计数、高频问题分类、热点文件、积分消耗、每个已解决发现项的成本以及按 Bot 统计的消耗，具备确定性排序与空数据零值默认结构。
- **位于 `/mcp` 的无状态远程 MCP 服务：** MCP 客户端（Claude Code、Cursor、Antigravity、OMP 及其他支持 Streamable HTTP 的客户端）现在可以通过工作区 bearer token（`Authorization: Bearer`）按 `2025-03-26` 协议连接，并使用 6 个只读工具——`list_repositories`、`list_pull_requests`、`get_pr_review`、`list_open_findings`、`get_fix_prompt` 和 `get_quality_insights`。Token 严格限定在单个工作区内，不会泄露跨工作区数据，响应中也不包含内部 RP 字段；缺失、无效或已撤销的 token 一律返回带 `WWW-Authenticate: Bearer` 的 HTTP `401`（绝不重定向到登录页），对 `/mcp` 的非 `POST` 请求返回带 `Allow: POST` 的 `405`，同时 `/mcp*` 已通过 `run_worker_first` 和生产路由配置直接交由 Worker 处理。
- **设置页中的工作区 MCP Token 管理：** 工作区 owner/admin 现在可以在「工作区设置 → 配置」中铸造、查看元数据（指纹、权限范围、创建/最近使用时间、激活/已撤销状态）并立即撤销 MCP 访问 token；每个工作区最多同时拥有 10 个有效 token，明文密钥（`msm_...`）仅在创建时展示一次。密钥以行绑定 AAD 的 AES-256-GCM 加密存储并配套 SHA-256 查找哈希，撤销后下一次请求立即失效；端点 URL 与一次性密钥提供复制按钮并给出诚实的失败反馈（剪贴板写入被拒绝时绝不误报“已复制”），所有界面文案均提供中英文双语版本。
- **一键重新审查 PR 入口与 GitHub 静态重跑徽标：** 工作区 App 管理员（服务端强制校验 `canManageApp`）可在内部 PR 详情页点击「重新审查」，或通过 `?rerun=1` 确认横幅（页面加载时绝不自动提交）触发当前 head 的重新审查，对应接口为 `POST /:workspaceRef/api/targets/:targetId/pull-requests/:owner/:repo/:number/rerun` 与 `POST /:workspaceRef/api/pull-requests/:owner/:repo/:number/rerun`。审查评论会附加一个静态的 `[Rerun review](...)` 链接（绝不写入 PR 描述，不含任何 token 或执行状态，未配置 `dashboard.public_origin` 时不显示），点击后进入同一确认横幅。无 App 管理权限的用户会收到 `403 { error: "forbidden", can_use_comment_trigger }`：仅当其是 PR 作者或仓库所有者时，才提示可改用既有的 Bot 提及评论入口。手动重跑携带 `rerun_request_id` 并在入队前原子抢占 `review_rerun_claims`：同一 head 已被占用时返回 `409 { status: "already_running" }` 且不入队，入队发送失败会删除认领，同一请求的重复投递会被去重，而新请求会在同一 head 上持久化为新一轮（`reviews.rerun_request_id` 配合部分唯一索引以及独立的 `reviews.id` / `findings.review_id`）。计费遵循 OD-W6 策略，并在操作按钮与确认横幅上提供中英文明示：启动全新模型执行时按当前策略正常消耗工作区审查配额与 Credits；处于 `already_running`、被拒绝，或将未完成的发布移交既有恢复流程（`journalHandoffRow`）时不产生新的模型费用。工作区所有者与管理员可在**设置 → 配置**中开启公开仓库徽标隐藏（`GET`/`PUT /:workspaceRef/api/settings/rerun-badge`，无记录时默认不隐藏；开启后仅在 `pull_requests.repo_private = 1` 确证为私有仓库时才显示，其余一律隐藏）；运营人员还可在运行时设置页面管理 `dashboard.public_origin`（saas 默认 `https://inspector.mstar.page`，自托管默认 `null`，严格校验不带末尾斜杠的 `https://` 源地址）。
- 新增**工作区级 Bot PR 审查策略**（默认 `ignore`，支持 `allow_list` 与 `all`），工作区所有者与管理员可在**设置 → 配置**页面管理（`GET`/`PUT /:workspaceRef/api/settings/bot-pr-policy`）。选择 `allow_list` 时可配置外部 `[bot]` 白名单（最多 50 项、每项不超过 100 个字符），同时始终排除本 App 自身的 Bot 账号与 Bot 评论以防止自循环。
- 新增**工作区与仓库审查规则与范围控制**：工作区所有者与管理员可配置自定义审查规则、忽略路径 glob、目标分支过滤与审查输出语言，通过 `GET`/`PUT /:workspaceRef/api/settings/review-rules` 管理默认值，并通过 `GET`/`PUT /:workspaceRef/api/targets/:targetId/review-rules` 按仓库覆盖或恢复继承；审查时按 glob 过滤 diff 与发现项，全部变更文件被忽略时跳过模型调用，并在工作区默认设置与仓库设置标签页提供 Atelier Stream 配置卡片。

### Fixed

- **大型工作区的数据库升级更可靠：** 在已有数据的部署上应用待执行的数据库迁移（发布历史、Pro 无限成员与审查重新运行入口）时，不再因 D1 CPU 时间超限而失败。重建大表时现在会保持子表外键查找走索引、使用轻量级复制表，并把二级索引的重建推迟到数据复制完成之后，使预发布与生产环境的升级顺利完成。最终表约束、触发器与索引保持不变。
- **仓库列表中的受阻状态：** 当仓库的 Bot 共享不再可用时，仓库列表现在显示危险色调的「已受阻」状态徽章而不是「可审查」，与仓库详情页和审查流水线保持一致，并提供中英文双语界面。
- **快速设置表单状态保留：** 在快速设置中输入 API Key 或 Base URL 并验证模型后，切换 Bot 卡片、在已有 BYOK Bot 与新建 Bot 之间切换，或在创建 Bot 后重新打开新建表单时，已填写的草稿内容都会保留；对当前已选中的 BYOK Bot 点击「使用现有」也不再丢弃已添加为草稿行的其他 Bot。
- **待完成 App 卡片的继续入口：** 当待完成安装的 App 下一步是选择 Bot 时，即使 App 的 GitHub slug 尚未同步，也会显示「继续」入口；只有发起新的 GitHub 安装仍然要求 slug 已同步。
- **手动刷新安装状态的失败反馈：** 在 App/Bot 安装面板点击刷新或重试时，如果重新读取没有返回安装数据，现在会明确提示失败；后台静默刷新仍保持原有的不打扰行为。同时 Apps 列表加载失败也会区分安装信息读取错误与一般加载错误。
- **更清晰的模型链保存拒绝原因：** 在非确认模式下保存模型链时，提示会说明实际的拒绝规则（Bot 未就绪，或 Bot 共享已被撤销），而确认模式继续沿用安装面板原有的文案。
- **未配置完成的共享 Bot 就绪提示：** 对于已共享给当前工作区、但所有者尚未完成配置的 Bot，现在会显示专门且不泄露隐私的说明，不再误报为「已不再共享给此工作区」。
- **准确的模型选项失败提示：** 获取模型选项失败时，提示只说明模型选项暂不可用、现有模型链行仍可编辑和保存，不再声称模型链编辑器不可用。
- **待结算期间不显示审查中徽章：** 当存在挂起的未知结算并占用容量时，PR 头部不再显示正在实时审查的徽章。
- **额度批次筛选不再闪空：** 在「全部 / 生效中 / 未生效」之间切换额度批次筛选时，界面直接进入加载状态，不再闪现假空列表或过期错误，并保留当前选中的筛选项和已加载数据。
- **新手引导估算明细的键盘展开：** 在引导 Bot 卡片内的估算明细摘要上按 Enter 或 Space 键，现在会正常展开或收起明细，而不会误触发外层卡片的单选切换。
- **窄屏标签栏横向滚动提示：** 在 375px 宽度下，PR 队列、仓库详情和 App 详情的标签栏支持横向滚动，并使用语义主题色令牌提供右侧渐隐提示；PR 记录标签页支持横向滚动，桌面端布局保持不变。
- **Recheck 改为 yield-only 执行，并使用短行键与可选冲突索引：** 专用 `mstar-recheck-seat` 代理仅保留 `yield` 工具，仅基于输入的证据目录与讨论上下文完成复核；prompt 边界使用短键（`r1..rN`）并在校验前映射回真实行 ID，同时将 `relatedCurrentFindingIndexes` 视为可选字段（缺省为 `[]`）。
- **diff 中缺失切片的目标改为补充有界 HEAD 上下文而非提前丢弃：** 只要 `filePath` 非空，Worker 即使在 diff 中没有匹配切片也会继续转发该目标（`filePath === null` 仍保持排除），runner 会在 `head-ev-` 前缀下补充有界的 `current-head-window` 或 `file-absent-at-head` 切片。旧版 full-load 读取中，`readRecheckDoc` 对 `head-ev-` 行执行结构校验，对 Worker diff 切片行保留完整的 body-aware 校验。
- **diff 捕获失败现在会在 runner 运行前阻止组装 recheckInput：** `diffCaptureFailure`（`overflow`、`unreadable` 或 `numstat` 非空时的 `empty`）现已在组装 `recheckInput` 前完成判定，确保受影响行保持 `context-incomplete`，避免在缺少 diff 时继续转发目标。
- **review 任务提示词现在对不可信 PR 与关联 issue 上下文加栅栏：** 当存在 PR 上下文时，`seatAssignment` 与 `deepAssignment` 通过 `formatPrContextFence` 附加经中和处理的 `<untrusted_pr_context>` 块，缺失或为空时省略；report 席位路径保持不变。
- **手动重新审查恢复、认领释放容错与按 Bot 可加的已解决发现项归因：** owed-Check 恢复现在保留手动重新审查的 `rerun_request_id`，恢复后的 Check 继续使用 `#manual:<rerun_request_id>` 尝试键，同一 head 上的多次不同重新审查不再冲突；手动重新审查认领的终态释放在瞬时 D1 故障时会立即重试一次，持久故障则记录结构化 `manual_rerun_claim_release_failed` 警告，不再掩盖结算结果；Check 协调器每轮都会根据 D1 终态证据回收遗留的活跃认领（已过期、存在匹配 review 行、手动重新审查 Check 已终态，或认领后出现失败记录且无活跃 inflight 行）；Quality Insights 中的 `by_bot[].addressed_findings` 现将每个已解决发现项至多归因给一个来源 Bot，使各 Bot 计数与 `addressed_count` 保持可加。
- **终态发布失败后支持同 head 重新发布：** 当 PR head 的发布日志行处于终态 `failed`（租约空闲或已过期，且所属 attempt 没有未结的 settlement handoff）时，该行会被原子地转为 `superseded`，并为同一 head 暂存一条新的 `prepared` 发布代次；已有的 `superseded` 历史也不再阻塞暂存。非终态行仍保留不可变 payload 栅栏；持有有效租约或存在未结 settlement handoff 的 `failed` 行继续受保护（原样返回，并由部分唯一索引 `idx_publication_active_key` 在数据库层保证互斥）。活跃行选择优先非终态行，并按 `id DESC` 对 `created_ms` 平局进行确定性决胜。

### Changed

- **Deep Navy + Gold 主题 token 体系**：将 Dashboard 配色迁移至 Deep Navy + Gold（`DESIGN.md` v0.6），Dark 为默认主题，Light 主题同等支持。重新生成 `tokens.css`、SSR token 与设计系统 fixture，新增两主题恒定的 `brand-mark-navy`、`brand-mark-gold` 品牌色 token，并为实心危险按钮新增随主题适配的 `on-danger-solid` 文字色；`--text-faint` 在两种主题下均达到 WCAG AA（不低于 4.5:1），所有 `chart-1`–`chart-6` 填充色在 page、card、inset 背景上均不低于 3.0:1，同时保留蓝色焦点环职责。
- **Outfit 与 JetBrains Mono 字体排版**：`--font-sans` 切换为自托管可变字体 `Outfit`（字重 100–900，SIL Open Font License 1.1，记录来源 sha256 校验值），`--font-mono` 切换为以 `JetBrains Mono` 为首选的系统字体栈，移除原打包的 Geist Sans 字体文件与 preload。保留中文回退字体栈与等宽代码渲染。
- **shadcn 主题桥与扁平化基础组件**：将 shadcn 主题桥重新映射到新语义 token（主按钮、悬停态、焦点环与侧栏表面），并清理共享 UI 基础组件的重阴影与过大圆角，统一采用平面层级与发丝线边框，导出的组件 API 与 `data-slot` 属性保持不变。
- **Atelier 外壳框架与品牌标识**：Dashboard 外壳采用 44px 简洁顶栏、220px 桌面侧栏（当前导航项带 2px 金色左条标识）与移动端 Sheet 抽屉，侧栏标识更新为标准 Navy 圆角方底配 Gold 四芒星。共享页面组件（`PageHeader`、`MetricBand`、`GroupCard`、`SectionCard`、`DataTable`、`ListRow`）统一为发丝线分隔、等宽数字与平面悬停行，props 与 `data-slot` 属性保持不变。
- **工作区切换器可访问名修复**：移除 `WorkspaceSwitcher` 触发按钮上的泛型 `aria-label` 覆盖，使其可访问名取自可见内容，包含当前工作区名称与本地化套餐标签（未选择工作区时则为切换器标签文本）。
- **Atelier 根路径 Hero：** SPA 裸根路径（`/` 与 `/index.html`）现在在 Dashboard 外壳之外渲染极简 Atelier 深蓝金 Hero，包含内置主视觉插画与进入 Dashboard 主按钮。已记录根路径路由边界：生产环境 `inspector.mstar.page/*` 仍由营销站点 Worker 承接，预发布与自托管环境的裸 `/` 由 Inspector SPA 承接；未登录访问裸 `/` 不再自动跳转登录页。
- **Bot 详情默认链去重：** 默认链统一在页头信息条展示一次，并提供“编辑默认链”入口直接打开并聚焦链编辑器，移除了能力摘要中重复的默认链文案。
- **Provider 状态聚合与密钥披露：** Provider 卡片改为展示单一聚合密钥状态（失败、已验证、端点可达或未验证），单个密钥明细收进“管理密钥 / 收起密钥”折叠区，并移除了含义不明的模板角标。
- **Outline 按钮阴影清理：** 移除 `outline` 与 `destructive-outline` 按钮变体的默认投影。
- **Atelier Stream 页面改造：** 将仓库、PR（Pull request 详情）、Insights、Apps 与 App 详情、Settings 与 Provider 设置、成员、Onboarding 及登录/Auth 页面的布局与表面统一迁移到共享 Atelier 原语与语义 token。
- **轻量化 PR 详情抬头与顶部操作条：** PR 详情页顶部改为紧凑的 meta 抬头（GitHub PR 链接、状态与 reviewing 徽章、head SHA 以及最近一次审查来源），下方是单行标题与独立的顶部操作条（`data-slot="pr-detail-actionbar"`），集中放置既有 `Rerun Review` 操作控件；当存在 findings 时展示主按钮 `Copy Fix Prompt`。`Findings` 默认直接展开，保留按严重度分组、折叠、反馈与晋升控制；`Reviews` 与 `Failures` 收纳进简洁的下划线次级页签，窄屏可横向滚动。
- **Fix Prompt 预览抽屉：** 点击 `Copy Fix Prompt` 现在打开右侧 `Sheet` 抽屉（`data-slot="fix-prompt-drawer"`），不再直接写入剪贴板。抽屉按每页 50 条、无 severity 过滤分页拉取全部 findings（上限 40 页 / 2,000 条），复用范围（`all` / `must-fix` / `should-fix`）与格式（`markdown` / `checklist` / `json`）选择器及 `buildPrFixPrompt` 构建器，将结果呈现在只读预览 textarea 中，并提供 `全选文本` 按钮与 `Copy Prompt` 主按钮。复制成功显示 `copied` 反馈；剪贴板不可用或被拒绝时自动聚焦并全选 textarea，显示 `failed` 与手动复制提示，绝不谎称已复制。空范围显示专门提示；加载失败显示错误与重试入口且不执行复制。
- **首页交付摘要卡：** 落地页 Hero 移除灰色占位圆点、占位条、进度条与虚构的 `94 / 100` 分数，改为干净的 Dawn Brass + L3b 摘要卡（`data-slot="home-summary-card"`），全部文案来自本地化 i18n：L3b `Logo`、摘要标题与说明，以及围绕审查、Fix Prompt 与质量洞察的三项真实能力说明，不展示任何虚构实时数据。品牌抬头、`home.subtitle`、`进入 Dashboard →` CTA、深浅色切换、语言切换、standalone chrome 与零 billing 读取行为保持不变。
- **Ops Admin 深浅色切换：** `/_internal_admin` 顶栏在语言切换旁新增深浅色切换按钮，点击翻转 `document.documentElement.dataset.theme` 并通过 `mstar-theme`（同步镜像到 `mstar.dashboard.theme`）持久化，按钮 `aria-label` 随当前主题更新。运维控制台继续保持 `data-surface="ops"` 与禁用强调色的 token 护栏。
- **语言同步超时、self-hosted 机器人过滤与维护窗口覆盖：** 启动时的 locale 同步 `POST /dashboard/locale` 增加 2,000ms 超时中断，超时或失败后仍最多刷新一次且不抛错。self-hosted 部署下，Bots 页 owned 分组以及 App 详情的已安装 chain 与 `TargetHeader` 机器人数均排除 `scope === "shared"` 的行，避免 `owned` 的 shared 机器人混入列表或计数。精确 `/index.html` 现与 `/`、`/dashboard/*` 一样受维护窗口栅栏保护，维护关闭窗口期间返回 503 维护页。
- **Dawn Brass 遮罩清理**：将明暗双主题的 `surface-scrim` 遮罩 token 更新为 Dawn Brass 午夜蓝取值，并重新生成 SPA token 样式表、SSR token、设计系统 fixture 与 `DESIGN.md` frontmatter，弹层遮罩不再使用旧的 Deep Navy 色值。
- **品牌 favicon 审查**：将 Dashboard SPA 的 favicon 替换为按 Dawn Brass 品牌藏青与黄铜色值绘制的图标，与双主题侧边栏品牌星标保持一致。
- **根路径 Hero 预览**：将 SPA 裸根路径（`/` 与 `/index.html`）已退役的深蓝金位图主视觉替换为清晰、纯语义 token 的 Dawn Brass Hero 预览与单色主按钮（兼容 Dark 与 Light 主题），并完整保留路由、语言切换、手动主题开关、`html lang` 与本地化标题契约。
- **Dashboard SPA Dawn Brass 对齐**：将共享组件与页面在 Dark（`#0B1524`）与暖雪白 Light（`#F6F3EC`）下对齐 Dawn Brass 规范：主按钮保持无黄铜边的单色实心面；侧边栏激活指示条、选中卡片与复选框、用量进度条统一使用暮光淡紫 accent；键盘焦点面与链接统一回到蓝色 `focus-ring` 职责；配置面板左边线对齐 accent；额度数字启用等宽数字；Ops Admin 保持无 accent 中性表面约束。
- **Dawn Brass v0.8 设计 token 与表面层级：** 将控制台色板升级至 Dawn Brass v0.8，深色采用更深的表面阶梯（`surface-recessed` 用于代码井与门禁轨道，`surface-card` 承载数据卡片），浅色采用暖雪花石膏与暖石细边；以实色细分割线替代发灰的半透明边线，并引入双主题均通过对比度校验、且与 mark 色严格区分的 6 槽位和谐图表色板。同步重新生成 `tokens.css`、SSR token、设计系统 fixture 与预览页，并将 `DESIGN.md` 更新至 v0.8。
- **工作区外壳、账号菜单与快捷跳转面板：** 侧边栏分组标签完成本地化，顶部面包屑显示可读的仓库名（`owner/repo`）、机器人名称与 PR 编号，不再暴露内部原始 ID；移动端 375px 宽度下工作区名称依然清晰可读。顶栏改为紧凑头像 `AccountMenu` 弹层（展示名称、账号 handle 及清理查询缓存后跳转登出的链接），新增轻量 `⌘K` / `Ctrl+K` 快捷跳转面板（支持键盘上下选择与回车跳转、切换深浅色主题与界面语言），并优化侧边栏 Credits 余额胶囊。
- **统一页签与控件状态：** 页面分区统一收敛为紧凑下划线页签，周期与仓库筛选保留细边分段控件，消除 oversized 页签与双层/多层叠加分割线；破坏性按钮采用克制的 danger 样式，禁用态按钮在深浅主题下均清晰可读。
- **PR 队列英雄页打磨：** 将真实的 `latest_review.score`（包含 `0` 分）升级为语义评分胶囊（`>=80` 翠绿、`60-79` 琥珀、`<60` 玫瑰），结论标签中文化（`可合并` / `需修复` / `阻断` / `未完成`），行内信息整理为清晰的四区结构，在 375px 窄屏下零截断、零横向溢出；仅当接口返回时展示 Scoring V2 置信度微标签。
- **PR 详情英雄页与评分门禁条：** 正常态下的重新审查收拢为顶部紧凑操作按钮，与 `复制修复提示` 并列，完整保留 `?rerun=1` 确认/拒绝横幅、计费披露、通知提示、修复提示抽屉、`发现 / 审查 / 失败` 页签以及右侧 PR 元信息与活动流。有评分时展示呼应 K1 舞台的 `ScoreGateBar`（含 `80` 分门禁线、进度轨道、结论与置信度徽章、可折叠的四维评分卡）；旧响应无评分时展示风格统一的结论摘要条。发现卡片以等宽 `file:line` 徽章搭配可展开的修复建议代码井。
- **质量洞察英雄页与图表：** 预估费用序列由刺眼的红色改为熏衣草色，图表增加柔和水平虚线网格与 `4px` 顶部圆角柱；KPI 大数格式化展示（`740K`、`17.6K`、`$5.76`），悬停 tooltip 与明细表格仍保留精确数值。删除 Token 图下方重复的摘要段落，图例、问题分类与复查失败原因全部中文化，并仅在接口返回校准数据时展示校准摘要。
- **登录与欢迎页首屏印象：** 登录页与欢迎页采用与产品官网一致的克制话术（中文 `量化并守护每次交付` / 英文 `Score and Secure your delivery`），在午夜深蓝与暖雪花石膏表面上加入克制的顶部暖色微光，完整保留真实的 GitHub 登录表单、已登录跳转与深浅色/语言切换。登录主按钮为 `使用 GitHub 登录` / `Sign in with GitHub`，欢迎页主按钮为 `进入控制台` / `Enter Dashboard`。
- **聚焦的零仓库引导：** 当工作区尚未接入仓库时，PR 队列页只展示一张三步引导卡，使用产品正式名称 **Morning Star Inspector**，为管理员提供安装/添加仓库入口、为成员提供清晰的只读说明，并隐藏冗余的全零筛选栏与重复的空状态卡片。
- **统一的工作区设置视觉语法：** 工作区设置六个页签（`套餐与用量`、`账单`、`审查策略`、`MCP`、`成员`、`常规`）在深浅双主题下统一为一致的卡片与细分割线语言。删除工作区触发按钮改为克制的描边样式，同时完整保留输入名称确认与全部错误处理；MCP 页签采用深潜 `--surface-recessed` 指令井与清晰的横向客户端页签，禁用态按钮在深浅主题下均清晰可读，并严格保留套餐门控与令牌管理逻辑。
- **机器人详情与设置打磨：** 机器人概览改用下划线页签，配置入口右对齐在页签行内，概览内容在桌面端采用均衡双栏、窄屏下自动纵向堆叠。模型提供方与模型链的新增按钮与分区标题对齐，长模型标识符可安全换行，`Remove` / `移除` 按钮在 375px 宽度下与卡片边框保持间距；内部沙箱运行时继续对用户完全隐藏。
- **应用页文案与对齐：** 应用卡片展示 `App ID <id>` 与自然的提供方文案（`由 … 提供` / `Provided by …`），`创建 GitHub App` 按钮右对齐在 `我创建的应用` 分区标题行内；可安装应用与我的应用双分区结构及默认应用选择器保持不变。
- **实时 Scoring V2 质量信号：** 当审查接口返回评分与置信度时，PR 详情的审查记录行展示紧凑评分徽章与置信度胶囊（保留 `0` 分）。当接口返回校准数据时，工作区质量洞察展示校准摘要——平均交付评分、平均置信度、高置信度占比、校准状态标识与四个维度均分（无适用审查的维度显示 `N/A`）——质量指标副标题按语义短语换行，不再出现单字孤行。全部场景均已在桌面 `1440x900` 与移动端 `375x812`、深浅色主题与中英文下验证无横向溢出。
- **顶栏去重与详情面包屑：** 一级页面不再在顶栏重复显示页面标题；详情页顶栏展示可点击面包屑（如 `Pull requests` 返回队列，旁边显示当前 PR 编号）。工作区切换器在所有页面保留在顶栏中。
- **可搜索仓库筛选：** PR 队列与质量洞察的仓库筛选改用可搜索下拉框（`SearchableCombobox`），支持键盘导航和「全部仓库」选项，采用带 ARIA listbox 的无障碍文本输入框（`role="combobox"`）。
- **分组 PR 队列与筛选：** PR 队列按「审查中 / 需要关注 / 可合并 / 已完成」分组，默认筛选为「全部」，`merged` / `closed` PR 不再进入活跃分组。状态改为图标加屏幕阅读器标签；严重程度只渲染非零项（色点 + 纯数字），并展示审查分数、轮次以及仅在非零时出现的 `失败 ×N` 徽章。支持快捷键：`/` 聚焦搜索、`j`/`k` 切换选中行、`Enter` 打开、`[` 折叠侧栏、`Esc` 从详情返回（抽屉打开时优先关闭抽屉）。
- **零仓库接入引导：** 工作区尚无接入仓库时打开 PR 队列，管理员/所有者看到三步引导卡并可一键直达仓库接入；普通成员看到只读提示。
- **按条勾选生成修复提示词：** PR 详情的 finding 支持逐条勾选（默认选中未解决项），操作条主按钮实时显示选中数量（`Copy Fix Prompt (N)`），点击后打开只包含所选 finding 的预览抽屉，保留既有范围、格式选择与复制降级逻辑。
- **洞察双栏图表、CSV 导出与归属展示：** 质量洞察移除展开的图表数据表，改为桌面双栏、移动端单栏的图表网格；每张图表右上角提供 CSV 导出按钮（复用共享 CSV 构建器）；Token 四格 KPI 条移至图表上方。多仓库工作区视图的热点文件表显示所属仓库列（单仓或仓库级视图隐藏）；机器人效率优先展示名称与工作区名称（缺失时回退 `bot_id`）；新增可选字段在旧响应缺失时安全回退。完整 ISO 时间戳桶以短格式 `M/D` 展示日期标签，并按图表实测宽度抽稀横轴刻度，避免标签重叠或溢出。
- 统一了**工作区、仓库与机器人设置**的行内设置布局：采用一致的 `SettingsRow` 行、Edit/Save/Cancel 文案与摘要优先的规则行；工作区设置页签顺序调整为套餐与用量、账单、审查策略、MCP、成员与通用配置（MCP 页签按套餐显隐，面板包含端点说明、三客户端接入片段小页签与 API Key 列表），审查策略汇总 11 项行内设置并内嵌规则摘要；仓库页两个配置页签命名为**评审配置**与**仓库设置**，并移除「所有仓库」列表行；机器人默认模型链改为单行展示，Providers 默认折叠为各供应商汇总行，点击「管理」仅展开该供应商的单 Key 列表。
- 将默认 App、模型链、输出语言、审查深度与运行时镜像选择器升级为可搜索下拉框，同时保留 Bots 的自有/共享与 Apps 的可用/已创建分 Section 结构。
- **居中指标栏**：将 `MetricBand`（Bot 详情与应用页头）、PR 详情四格指标带，以及工作区洞察三条 KPI 栏（审查趋势、质量与热点、用量与费用）的指标单元格统一居中（`items-center text-center`），水平内边距改为对称。
- **洞察顶栏三分页分类**：将洞察整理为工具栏左侧的三个分页——审查趋势（`trends`，默认）、质量与热点（`quality`）、用量与费用（`usage`），右侧对应 7/30/90 天窗口选择器与仓库筛选器；当前分页同步至 URL `?section=` 查询参数（保留 `window` 与 `repo`），窄屏下自然换行。趋势视图包含 3 格 KPI、判定摘要与两张支持 CSV 下载的图表；质量视图展示质量 KPI、热点文件、机器人效率、发现/误报分类与规则晋升候选；用量视图包含 4 格 Token/费用 KPI 与 Token 消耗、费用趋势图。
- **无框化 MCP 设置**：移除工作区设置 → MCP 的外框卡片面板，改为与其他设置页签一致的无边框 `FlowSection` 细分隔线布局：三栏对齐的端点行、紧凑客户端小页签（Claude Code、Cursor、Codex）每次展示一个接入片段，以及行内 API Key 铸造表单、一次性密钥展示条与令牌列表。套餐级 MCP 权限门控保持不变。
- **Bot 只读页头与统一模型链**：移除 Bot 详情共享页头中的行内模型链编辑，改为展示身份信息、居中的三格 `MetricBand` 与只读默认链摘要，并提供「前往配置 →」快捷入口。`配置` 页签的模型链分区成为唯一数据源：Default 链与所有命名链统一渲染在一个 `SettingsRow` 列表中（Default 带徽标且不可移除，命名链支持编辑与移除），下方 `席位链` 直接将各审查席位映射到默认链或任一命名链。点击 `+ 新建链` 展开 `--surface-inset` 行内创建面板：链名称输入时自动转为小写并实时校验（为空、含非法字符、保留名 `default` 或重名时禁用「保存」），保存成功后同步进入链列表与席位链下拉选项；席位配额覆盖中的月度上限输入框加宽至 `w-48`。
- **Dawn Brass 双主题设计 token**：将 Dashboard 设计系统从 Deep Navy + Gold 迁移至 Dawn Brass 色板，保留全部既有 token 名称。主按钮为单色实心（Dark 象牙 `#EDE5D3` 配 `#0B1524`，Light 藏青 `#13233A` 配 `#FAF7F0`，无黄铜边框），强调色为暮光淡紫，黄铜仅用于品牌星标；手动 dark 默认主题契约、ops 表面变体与 `blue-700` 焦点环通道保持不变。重新生成 `tokens.css`、SSR token 与设计系统 fixture，所有文本、状态色与图表对比度门槛在双主题下均通过。
- **`DESIGN.md` v0.7 与色彩系统 ADR**：将 `DESIGN.md` 更新至 v0.7，frontmatter 与生成的 fixture 双向同步，补充 Dawn Brass 色板与语义词汇说明，重算 Appendix A 对比度表，并新增 Dawn Brass 色彩系统架构决策记录。
- **harness 升至 6.6.0，omp SDK 升至 19.8.15**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 6.4.0 升到 6.6.0（根目录为 `^6.6.0`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 从 6.4.0 升到 6.6.0，`HARNESS_VERSION` 与 `harnessRef` 改为 6.6.0 及该 tag 解引用后的提交 `eef9ec4332c630a25315c610cffa3d07d08bb002`。Dockerfile 的 clone ref 与锚点注释同步到同一 tag。根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.14 升到 19.8.15，lockfile 将 `@oh-my-pi/*` 重新解析到 19.8.15。vendored provider-catalog 快照按已安装的 `@oh-my-pi/pi-catalog` 19.8.15 重新提取。`# image-inputs:` 指纹刷新为 `b7631eee10d9a7c8a983ea22d2c868cc`。
- 刷新双语 `README.md` 与 `README_CN.md`，覆盖 `main` 已交付的能力：多席位隔离沙箱审查、多模型主备切换链、工作区与仓库审查规则及范围控制、基线分支指令、Bot PR 审查策略、修复提示词、重跑入口与静态状态徽章、发现项反馈与规则晋升、质量洞察、带 OAuth 的远程 MCP，以及 Pro 套餐说明。
- 补全 `.env.example`，列出 Worker 环境变量与密钥清单，并使用安全的占位值。
- 清理 `docs/deploy.md`，将真实的 Cloudflare D1 与 KV 资源 ID 及个人审查者账号替换为占位符，并引导读者查看 `wrangler.jsonc`。
- 清理受版本控制的设计基线与原型夹具，统一使用合成的操作者、仓库与 GitHub App 标识。
- 公开仓库卫生治理第一阶段已完成文档与设计夹具部分；将真实资源 ID 从 `wrangler.jsonc` 与 CI 模板中解耦留待后续步骤。
- **harness 升至 7.0.0-rc.1，评论采用 Gate Card V1**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 升至 `7.0.0-rc.1`（根目录为 `^7.0.0-rc.1`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 升至 `7.0.0-rc.1`，`HARNESS_VERSION` 与 `harnessRef` 改为 `7.0.0-rc.1` 及该 tag 解引用后的提交 `36299416cf3586c8be1ee271b730e764b75961bf`；`@oh-my-pi/pi-coding-agent` 保持 `19.8.15`。审查评论正文改用引擎的 Gate Card V1 布局（带 round/SHA/gate 元数据行的 verdict 头、incomplete 事实、`nit` 使用 `⚪` 的居中 tally 表、内联摘要、始终存在的 `### Findings`，以及会去掉 suggestion 围栏的可选 `findings[].fix`）；报告概览（`**What this PR does**`）改为插入 verdict/tally 区块之后，不再依赖已移除的 `## 📋 Review` 标题，同时保持 round marker、publication marker、仅 `COMMENT` 事件与 65000 字符正文上限不变。
- **严格的 v7 评审 schema 与脱敏**：评审 envelope 接受并保留可选的 `findings[].fix`、`coverage_notes` 与 `truncated_scopes`，对 `finding.fix` 做围栏与长度裁剪，并在 shape 与精确密钥两条脱敏路径上覆盖这三个字段；`category` 与 `file_path` 遵循严格 v7 校验。Runner 的 seat/parent schema 对齐 v7 finding schema、tally `mayFix` 以及 `coverage_notes` / `truncated_scopes` 透传，并对模型输出的非法 category 做归一化而不抛错。
- **预发布 CLI shim 校验修复**：`sandbox-image/verify-cli-shim.sh` 改为使用同时兼容 BSD 与 GNU `sed` 的 POSIX BRE，从 manifest 中解析带预发布标签的版本号（如 `7.0.0-rc.1`），并补充回归测试。`# image-inputs:` 指纹刷新为 `a72ca25b20bd0fda5c3286084a47f39b`。
- **harness 升至 7.0.0-rc.2，支持 Scoring V2 与 Gate Card V1.1**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 升至 `7.0.0-rc.2`（根目录为 `^7.0.0-rc.2`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 升至 `7.0.0-rc.2`，`HARNESS_VERSION` 与 `harnessRef` 改为 `7.0.0-rc.2` 及该 tag 解引用后的提交 `19e6e7ecbd5ededf221fd5f840acc181b61c6455`；`@oh-my-pi/pi-coding-agent` 保持 `19.8.15`。评审 envelope schema 与脱敏保留可选的 Scoring V2 finding/tally 字段（`findings[].confidence`、`findings[].evidence_tier`、`tally.band`、`tally.confidence`、`tally.dimensions`、`tally.calibration_status`、`tally.score_version`、`tally.caps`），同时兼容旧 V1 envelope。Runner 与 finding grounding 将确定性评分信号映射到所有合成路径并保持一致的 V2 tally；path-ignore 合成 envelope 维持 V1。审查评论正文采用引擎的 Gate Card V1.1 布局（置信度头/元数据与默认折叠的 `Score breakdown`），`**What this PR does**` 概览位于 breakdown 之后，旧 V1 正文保持字节一致。
- **评审门禁置信度下限与受限摘要**：评审门禁评估器新增可选 `minConfidence` 下限作为 API/测试输入（缺省/null 关闭，`0` 开启，缺失/非法/与 tier 不一致的置信度按失败关闭）；Stage 3a 不持久化 `minConfidence` 配置（`checkGateOf` 仅返回 `minScore` 与 `passVerdicts`，App/workspace 配置入口留待 Stage 3b），并强制执行引擎 Override Invariant（`needs fixes`、`blocked`、`incomplete` 无论 `passVerdicts` 如何均不通过）；Check 摘要不超过 2,000 字符，优先级为事实 + 执行者句 > seat 覆盖率 > 置信度说明，旧摘要文本保持不变。
- **Dashboard Scoring V2 投影与校准统计**：PR 队列/详情/记录投影在现有 D1 语句与波次内暴露 `confidence_pct`、`confidence_tier`、`calibration_status`、`score` 与四维评分明细；Insights 将校准聚合（总量、均值、`high_confidence_share`、状态分桶、各维度适用性、补零趋势）并入现有语句，不增加查询或迁移。
- **镜像输入**：`sandbox-image/Dockerfile` 的 `# image-inputs:` 指纹刷新为 `824dbe0173f41e4f327ae6b54d5b5c6a`。
- **同域统一主题存储：** SPA、两份文档的预绘制脚本与 SSR 页现在优先读取主键 `localStorage["mstar-theme"]`（`"light"` | `"dark"`），无效时回退读取旧键 `localStorage["mstar.dashboard.theme"]`，主题切换同时写入双键；未存储仍保持确定性深色默认且不读取 `prefers-color-scheme`，既有浅色或深色选择可无闪烁平滑迁移。
- **同域语言偏好同步与 MCP OAuth 页面本地化：** SPA 让 `localStorage["mstar-locale"]`（`"zh"` | `"en"`）与 `mstar_locale` cookie 保持一致——显式 cookie 优先并镜像写回，仅 localStorage 存在偏好时触发一次受 `sessionStorage` 保护的 `POST /dashboard/locale` 并仅刷新一次，Dashboard、Home 与 Admin 的语言表单提交时同步写入 `mstar-locale`；`/mcp/oauth/authorize` 工作区选择页与错误页也改为按 `resolveLocale`（cookie 或 `Accept-Language`，回退英文）渲染完整的中英文文案。
- **L3b 品牌标识、SSR favicon 与 Outfit 字体：** favicon、SPA `Logo` 与 SSR `AUTH_MARK` 统一为锐利切角棱刃 L3b 标识（黄铜四角星、随主题变化的淡紫切面语义 token，`src/spa/**` 零十六进制字面量）；SSR 页面链接 `/app-assets/favicon-l3b.svg` 并从 `/app-assets/outfit-latin-variable.woff2` 加载 Outfit 字体（仅 Latin `unicode-range`），Vite 构建将两项资源拷贝至 `dist/spa/app-assets/`，不放宽任何 CSP。
- **SaaS 上的 Remote MCP 现为 Pro 专属功能：** 铸造新的 MCP 令牌以及每次访问 `/mcp` 现在都要求付费套餐（`pro` 或 `unlimited`）；Free 工作区在铸造令牌和访问 `/mcp` 时会收到 HTTP `403` 与 `{ "error": "mcp_requires_pro" }`，降级对现有有效令牌立即生效，被拒绝的请求不会更新 `last_used_at`。Free 工作区仍可查看和撤销旧令牌，自托管部署不受影响，工作区设置页会显示 Pro 锁定提示和前往套餐与用量标签页的升级链接，而不是铸造表单。
- **Pro 工作区成员数不再受 5 人上限限制**。`plans` 新增显式 `sellable` 标记（`free` 与 `pro` 可售，运营专用的 `unlimited` 不可售），`pro.included_members` 改为 `NULL`（无限成员），`free` 仍保持 5 人上限，`billing_catalog_versions.included_members` 支持可空。计费目录接口接受可空的 `includedMembers`，`pro` 以 `includedMembers: null` 保持可售与可报价。

## [1.10.3] - 2026-12-26

### Fixed

- **确定性 line-comment 422 拒绝现在会立即退役批次：** 当 GitHub 以 HTTP 422 拒绝 line-comment review 时，live 发布阶段与 M8 reconcile 都会把发送归类为 refused，释放 dispatch intent，并将批次终态标记为 `refused`，使其离开 recovery 选择集，不再产生后续 discovery 轮询或重发。整体 review 发布与 Check 不受影响。
- **模糊的 line-comment 失败保持只读 discovery：** HTTP 5xx、429、网络错误、超时以及无状态码错误保持发送为 `unknown` 并保留 dispatch intent，recovery 只执行只读 discovery，绝不会再次发送 review。typed pre-send 拒绝仍为 refused，但不会退役批次。
- **截断的 overflow diff 前缀不再锚定不完整 hunk：** 只有在 hunk body 完整消费后才记录其右侧范围，因此被前缀边界截断的尾部 hunk 会被排除，完整 hunk 仍正常锚定；全部无效的批次不会发起任何 line-comment API 调用。
- **陈旧的失败发布日志现在可以正常结算：** 新评审尝试为同一 head 暂存发布日志时，若撞到历史 `failed` 发布日志，且旧尝试的结算 handoff 已结算，旧日志会以保留审计信息的方式迁移为 `superseded`，该尝试按终态失败结算，不再永久停留在 recovery-held；若旧 handoff 仍未结算，旧日志保持 `failed`，该尝试同样按终态失败结算。非终态日志仍保持不可变 payload，且绝不会发送第二条发布。
- **失败尝试会清理已付费启动：** 付费启动后的终态失败现在会记录 `sandbox_teardown`；只有在容器停止被证明、且没有消费者仍需读取封存凭据（handoff 已结算、无欠付 Check、无待处理拒绝或复查义务）时，才会撤销 launch 并清除封存的 gate 凭据。尝试 handoff 以 failure 行结算，并发出失败信号（刻意停机码仍被抑制）。
- **deadline 边界的 Check 结算不再抛错：** 在冻结 deadline 处的结算 begin 会回收自身已过期的 Check 尝试且不产生重复 generation，越过 deadline 的 claim 探测则以确定性方式拒绝。
- **失败日志之后同一 head 的重新发布仍被阻止：** 在该 head 上产生新 commit 之前无法重新评审；同一 head 的新尝试会按终态失败结算，而不会发布。

## [1.10.2] - 2026-12-26

### Changed

- **内部导出收口：** 收窄 pipeline、dashboard、shared contracts、store、design system、SPA 与维护脚本中的未使用/模块内部导出（#696、#699、#701、#702、#703、#705、#706、#707、#708、#709、#710、#711）；无运行时行为变化。

### Fixed

- **根路径 SPA 路由与 CSP：** 将 `/` 纳入 Worker 路由，补齐按请求生成的 nonce CSP、安全响应头、已登录重定向及维护期拦截，并保持 `_headers` 静态资源规则互不重叠（#698）。
- **代理别名兼容性：** 向 runner 模型合成传递非敏感的别名 `compat` 元数据，并在代理请求上注入 `x-opencode-session`，消除冗余 thinking 能力探测 400 并提升 prompt cache 命中率（#704）。
- **评审发现路径核验：** 在汇总前校验评审发现引用的文件路径是否存在于仓库 HEAD 或 PR diff，丢弃可证实无依据的发现；若阻断性发现或全部发现被丢弃则标记评审为 incomplete（#713）。
- **Check 结算租约连续性：** 将在线 Check 结算租约切换为确定性的按 attempt 持有者（`consumer:attempt:<reviewAttemptId>`），支持同 attempt 恢复接管（递增 `lease_epoch`）并在欠结 Check 路径上原子释放自有租约，消除 isolate 回收导致的 Check 僵死等待（#712）。

## [1.10.1] - 2026-12-25

### Fixed

- **启用 LLM 代理时的沙箱 R2 出站：** 开启 `platform.llm_proxy_enabled` 时，`SandboxV1.provision` 会注册受限的仅限 `GET` 的 `<REVIEW_INPUT_ACCOUNT_ID>.r2.cloudflarestorage.com` 透传拦截，作用域严格限定在所配置存储桶的 `review-input/`、`review-input-manifests/` 与 `review-input-chunks/` 前缀内（拒绝路径穿越与编码绕过，并对环境变量做二次校验），若 `REVIEW_INPUT_ACCOUNT_ID` 或 `REVIEW_INPUT_BUCKET_NAME` 非法则快速失败。
- **Octokit 请求日志：** 在 `createReviewCommenter` 中静默 `@octokit/rest` 默认的 `console.error`/`console.warn` 日志器，避免预期内或已恢复的 HTTP 4xx/5xx（如行评论回退时的 422）输出原始请求失败日志（`<METHOD> <path> - <status> with id <requestId> in <ms>ms`）绕过结构化脱敏日志并触发误报；所有异常仍照常抛给调用方。

### Changed

- **内部 Store 导出收窄：** 移除 `src/store/` 下 19 处无外部调用方的内部类型与常量导出，无运行时行为变更。

## [1.10.0] - 2026-12-25

### Changed

- **harness 升至 6.1.2，omp SDK 升至 19.8.10**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 6.1.1 升到 6.1.2（根目录为 `^6.1.2`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 从 6.1.1 升到 6.1.2，`HARNESS_VERSION` 与 `harnessRef` 改为 6.1.2 及该 tag 解引用后的提交 `aeca6b6b257826f0107bce7c030dc043d0962546`。Dockerfile 的 clone ref 与锚点注释同步到同一 tag。根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.9 升到 19.8.10，lockfile 将 `@oh-my-pi/*` 重新解析到 19.8.10。vendored provider-catalog 快照按已安装的 `@oh-my-pi/pi-catalog` 19.8.10 重新提取。`# image-inputs:` 指纹刷新为 `2ca4474ed7f568f7e83a5f6babe9a14a`。
- **harness 升至 6.4.0，omp SDK 升至 19.8.14**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 6.1.2 升到 6.4.0（根目录为 `^6.4.0`），`sandbox-image/cli-global` 的 `@mstar-harness/cli` 从 6.1.2 升到 6.4.0，`HARNESS_VERSION` 与 `harnessRef` 改为 6.4.0 及该 tag 解引用后的提交 `fb6a2050684cf4290663ac0d8ff48644e50385e7`。Dockerfile 的 clone ref 与锚点注释同步到同一 tag。根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.8.10 升到 19.8.14，lockfile 将 `@oh-my-pi/*` 重新解析到 19.8.14。vendored provider-catalog 快照（含 `provider-model-limits.generated.ts`）按已安装的 `@oh-my-pi/pi-catalog` 19.8.14 重新提取。`# image-inputs:` 指纹刷新为 `aaf2520be47a27811e98c3d804e991c4`。

### Fixed

- **大型 PR 的行内评论**：保留 diff 读取溢出时已捕获的 bounded prefix 作为行号锚点证据（完整 diff 仍优先）。只有被该证据中右侧 hunk 证实的发现才会进入 `lineIntents`：混合溢出的输入只发送有效的行内评论，而 diff 证据不可用或输入全部无效时不会调用行内评论 API，整体评审评论仍会正常发布。已通过校验的批次若仍遇到 422 或网络失败，仍回退为仅发布整体评论；位于已保留 prefix 之后的有效发现可能在本轮被省略。

### Added

- **Free 共享 Bot 运行时控制**：Operator 无需重新部署即可开关 Free 共享 Bot 运行时开关并配置 GitHub 账号年龄阈值（默认 30 天，`0` 表示关闭年龄校验），变更记录审计日志并在 Operator Admin UI 中提供控制项。**上线提示**：存量 Free 工作区所有者需重新使用 GitHub 登录一次以记录 `github_created_at`，否则无法通过共享 Bot 的年龄校验；在此之前，共享 Bot 对他们保持 fail-closed（默认拒绝）状态。
- **确定性 Credit 评审次数预估**：onboarding/setup、Bot 列表、billing 与 review-usage 响应新增确定性的 `review_estimates` 字段，面向 SaaS Free 和 Pro 套餐（Unlimited 及自托管部署不返回）。
- **1-Paste BYOK 快速配置**：为可实体化（materializable）的 provider 新增校验与创建端点（`POST /api/review-bots/quick-setup/verify` 和 `POST /api/review-bots/quick-setup`）。
- **单屏 onboarding setup admit**：新增单次 OAuth setup admit 票据（`__Host-mstar-setup-admit` Cookie）以及 `GET /api/setup/admit-state` 和 `POST /api/setup/complete` 端点。

## [1.9.1] - 2026-12-22

### Fixed

- **公开边界检查的更新日志白名单**：更新 `scripts/check-public-boundary.ts`，将已归档的 `1.9.0` 商业控制面变更片段以及合并后的 `CHANGELOG.md` / `CHANGELOG_CN.md` 纳入精确审计 actor 契约白名单，确保发版归档后公开边界检查通过。

## [1.9.0] - 2026-12-22

### Added

- **签名 Ops 商业控制面**：新增仅 SaaS 可用的 `GET /api/ops/commercial/state`、`POST /api/ops/commercial/preview` 和 `POST /api/ops/commercial/publish`。operations console 通过覆盖精确请求字节的 HMAC 签名读取配额与目录状态、发布配额版本，签名会对照所有处于活跃状态的 D1 Ops 凭据逐一验证。原先单一的 Worker secret 绑定已彻底移除，也不再新增替代绑定：`DASHBOARD_ENCRYPTION_KEY` 是唯一的根密钥，Ops 的请求头与规范签名字符串保持不变。自托管部署在读取任何数据库或密钥之前返回 404；没有活跃密钥或根密钥缺失/格式错误时返回 503 `ops_control_plane_unconfigured`；密文损坏或数据库读取失败返回 503 `ops_control_plane_unavailable`；所有响应都带 `cache-control: no-store`；查询字符串一律拒绝。发布与 admin 控制台走同一套预览影响、月初和重复校验，审计 actor 记为 `ops-console:<actor>`。
- **Operator 管理的 Ops 凭据**：operator 无需部署即可在 `/_internal_admin/ops-keys`（或 `GET`/`POST`/`DELETE /_internal_admin/api/ops-keys`）铸造、查看和吊销 Ops 凭据，全程受现有 operator 门禁与同源性校验保护。密钥在 D1 中以绑定行 ID 的 AAD 加密存储；明文（43 字符 base64url）仅在创建时返回一次，并提供复制与关闭控件；列表响应和审计行只记录元数据（`label`、`sha256:` 指纹、创建者与时间戳），绝不包含明文或密文。最多同时存在 5 个活跃凭据——第 6 次铸造返回 409 `ops_key_limit_reached`。轮换采用先铸造再吊销：新密钥铸造后立即生效并与旧密钥并存，吊销旧密钥后下一次请求即不再通过验证。系统不提供自动轮换、过期策略或对已关闭明文的自助找回；明文一旦关闭或遗失，只能铸造新密钥替换。
- **目录自动物化**：立即生效的配额版本在发布时于同一批次追加对应的不可变 `billing_catalog_versions` 行，报价无需手动推送 Gateway 即可看到新条款。每次 SaaS 定时触发都会幂等地物化到期的配额切换，且不阻塞其他 cron 通道。之后未变化的 Gateway 推送会报告 `unchanged`；物化过程从不读写 Gateway 的 `billing_catalog_sync` 水位。
- **配额发布响应**：admin 控制台的 `POST /_internal_admin/api/quota-versions` 与 Ops 发布路由现在返回 `materializedPlans`（插入实际改变了状态的 `{ planId, catalogVersionId, effectiveFrom }` 行），接受等于当月第一个 UTC 日的 `effectiveFrom`，并在暂存条款无法表示为 Credits 时返回 400。
- **Credits 优先的配额版本**：admin 的 Quota Versions 页面以整数 Credits 输入月度额度，内部 RP 上限只作为次要的辅助文本显示。无法换算为整数 Credits 的历史 RP 上限会 fail closed，直到被替换。生效日期文案现在说明：当天生效的版本立即作用于新的 Free 工作区以及新购或续费的付费报价，已经绑定版本的工作区则在下一个 UTC 月界切换。

## [1.8.2] - 2026-12-21

### Changed

- **额度版本权重上限**：将 `QUOTA_BASE_MAX` 从 `300` 提高至 `1,000` RP，支持运营在 `1 Credit = 100 RP` 体系下发布更高档位权重（例如 Deep 档 `400` RP），同时保持链路倍率乘积在 `RP_CEILING_MAX` 可表示范围内。

## [1.8.1] - 2026-12-20

### Fixed

- **计费目录可用性**：Plan & Usage 现在等待计费读取确认网关配置后再请求目录，避免未配置部署出现预期的 `503`，同时保持目录与订阅命令的 fail-closed 行为。

## [1.8.0] - 2026-12-20

### Added

- **计费部署模式校验**：`BILLING_LIVEMODE` 现在是部署形态值（本地与 staging 为 `false`，生产为 `true`）。公开目录请求、事件信封以及签名的 checkout/portal/cancel 交接载荷新增可选 `livemode` 字段；目录与事件入口在验签后核对，与部署模式不一致时 fail-closed 返回 `403 livemode_mismatch`。
- **结算入口开关**：新增服务端 flag `billing_checkout_open`（缺省视为开启），并在管理端 flag 与目录响应中暴露；关闭时 checkout 返回 `403 billing_checkout_closed`，portal 与 cancel 仍可用，Plan & Usage 页面隐藏 checkout 操作。
- **权益与目录边界修复**：过期的 `past_due` 与周期结束订阅在两条套餐解析路径中统一回落到 Free，无周期的运维覆盖保持有效；review-credit 授权对过期付费行返回 `not-entitled`，不再放出免费额度。签名目录快照的 `generatedAt` 超前写入时钟超过五分钟时以 `409 catalog_clock_skew` 拒绝。

### Fixed

- **Review 告警通道**：前向迁移 `0171_review_signal_outbox_halt_codes.sql` 将全部主动停机码从 outbox 触发器中排除，并清理待处理的停机行；`review_failures` 保持完整。
- **故障边界与 webhook 路由**：队列批次在重试上限以内显式重试、到达上限时抛出；工作流时钟读取留在受保护流程内并对 wait-runner 平台故障做归因；付费步骤保持零重试；webhook 机器人选择改用工作区生效的 review 深度配置。
- **Review 引擎与结算**：被拒绝的过期 runner 会为每次尝试入队抢占任务；adoption 过期时的 token 用量写入在同一原子批次中，并由每次调用的结算回执（`0172_review_settlement_receipt.sql`）保护，过期或冲突的重放无法覆盖。管理端 data-upgrades 列表对 pending/completed 项跳过预检，除非显式请求 recheck。
- **HTTP 与刷新校验**：SPA 的 `fetchJson`/`ErrorState` 对 401/403/5xx/网络/契约错误给出可操作的分类文案；生产路由补上 `/index.html`；基于 cookie 认证的 dashboard 与 admin 应用挂载同源 `Origin`/`Sec-Fetch-Site` 写请求校验；`refresh-catalog.yml` 在 gate 通过后为推送的提交发布 `catalog-refresh-gate` 状态。

## [1.7.0] - 2026-12-19

### Changed

- **omp SDK 升至 19.8.0**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.7.1 升到 19.8.0，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.8.0 副本。Harness 仍为 5.6.0。从已安装的 `@oh-my-pi/pi-catalog` 19.8.0 按既有 models.dev 2026-12-17 输入重新提取了 vendored provider-catalog 快照；源版本、提取日期和部分模型词汇有更新。因 runner 清单与 lock 是镜像输入，`# image-inputs:` 指纹刷新为 `f4b5c24271802695502049b3d6d5bcce`。

## [1.6.3] - 2026-12-17

### Added

- **有效可用额度一致口径与待激活 Free 月度额度。** `GET /api/billing` 现对当月尚未铸造批次的 Free 工作区以纯只读方式（零写库）补齐应得月度额度，使页面展示可用额度在首次审查前即与执行预检一致；同时返回 `pendingFreeGrant` 元数据，并在 `WorkspacePlanUsage` 中清晰展示待激活说明与额度构成。
- **可配置的低余额预警阈值。** 在 `/_internal_admin/runtime` 新增平台级低余额预警阈值配置（`1..99%`，按已用加预留占比计算），达到阈值时在租户「套餐与用量」页面展示提醒。

### Fixed

- **页面级 Tab 间距对齐。** 将 `WorkspaceSettingsPage`（含工作区配置区块栈）、`AppDetailPage` 与 `TargetsPage` 中页面级 `variant="line"` `<Tabs>` 与下方内容区的间距统一对齐为 `--spacing-4`（16px），与各区块间垂直节奏保持一致。
- **CI 测试稳定性修复。** 将 `tests/pipeline/reply-lost-cleanup.test.ts` 中可能与随机发布 UUID 碰撞的十六进制哨兵 `"bbb"` 替换为非十六进制哨兵，并加固 `tests/integration/billing-gateway-roundtrip.test.ts` 的 Miniflare 集成测试超时与清理逻辑。

## [1.6.2] - 2026-12-17

### Changed

- **统一成员、套餐与用量及工作区配置页面 UX。** 移除成员页冗余的统计卡片和审查次数，将成员数/席位收口至页头标签（套餐状态统一保留在顶栏工作区切换器）；将用量与计费卡片整合为按套餐自适应的 `WorkspacePlanUsage` 视图（支持 `Free`、`Pro`、`Unlimited`、`Self-hosted`），并将账单与额度记录改为默认常显的分页列表；在设置页面统一采用 `SettingsRow` 行内编辑、脏状态保存守卫、纯动词保存按钮与枚举文案本地化。
- **平台调度参数迁移至运营运行时配置。** 将审查并发数、多推策略与连推防抖从租户工作区设置迁移至运营管理后台 `/_internal_admin/runtime`（`review_runtime_settings`），并移除旧版工作区 `check-min-score` 配置卡片。

### Added

- **统一长列表分页与账单流水游标分页。** 新增全站复用的 `LongListPagination` 组件与基于游标分页的 `GET /api/billing/ledger` 接口，并将现有的投递记录、PR 详情及运营管理后台分页器迁移至统一交互体验。
- **控制台 UX 语法门禁与 32 格设计预览矩阵。** 在 `DESIGN.md` 中固化 4 类控制台页面原型及基线原型文件，在 `scripts/design-system-check.ts` 中新增静态 UX 语法检查，并在 `scripts/build-design-preview.tsx` 中新增 32 格全覆盖预览矩阵校验。

## [1.6.1] - 2026-12-16

### Fixed

- 修复正常评审被新提交取代（preemption）被按 error 级日志输出、导致 Cloudflare error-log 采集器对每次取代都生成 Ops Alert 的问题；halt 码结算现在记录为 warn 级，真实失败仍为 error 级。
- 修复监控控制台把 `review.superseded.preempted` 与 `review.runner.unresponsive` 信号标为 "unknown review failure" 的问题；两者现在映射到各自的 cause、展示标题与面向运维的说明。

## [1.6.0] - 2026-12-16

### Removed

- 删除 `tests/spa/apps-page-faces.test.tsx` 中因 installation-only App 改造（`ae2326ed`）遗留的 claim 候选测试脚手架：已清空的 `pending account candidates ride on their card` describe 块、文件头注释中过时的 pending 候选描述、从未传入的 `claimWorkspaceId` 视图覆盖项，以及本地 `mountCards` 辅助函数中未使用的 `sent` / `text()` / `click()` 成员（连同其记录写请求的 fetch 桩）。测试断言、运行时行为与公开导出均不变，文件内其余 24 个测试全部通过。
- 删除 inspector 的失效绑定（由包内 `tsc --noEmit --noUnusedLocals --noUnusedParameters` 发现）：`packages/runner/src/recheck.ts` 未使用的 `EvidenceSlice` 类型导入，以及 `tests/review/runtime-omp.test.ts` 中未使用的 `remainingOuterMs` / `remainingSoftMinutes` 导入。同时删除 `parseApps — a pending row without can_bind is shown, not dropped` describe 块：其三个测试与所测的 `pending_installations` 字段已在 `ae2326ed` 的 installation-only App 改造中移除，只剩两个未使用 fixture 和过时注释。因改动 runner 源码，`sandbox-image/Dockerfile` 中生成的 `# image-inputs:` 指纹已同步更新，镜像输入本身无其他变化。运行时行为、测试期望与公开导出均不变。
- 删除 inspector 测试与 pipeline 中的失效声明（由包内 `tsc --noEmit --noUnusedLocals --noUnusedParameters` 发现）：`settleAttemptFailureCore` 从未读取的 `prepared` 参数（两处调用点已同步），以及 SPA token 测试中零断言循环里的 `source`。该测试唯一断言是 `52773e0b` 已刻意移除的散文锚点，故整个空测试删除；未使用的 `cause` 回调参数改名为 `_cause` 以符合未用参数惯例。运行时行为、测试期望与公开导出均不变。
- 移除 dashboard、review、store 测试套件中未使用的局部变量：仅为副作用保留的绑定改为裸 await、一个未被调用的 claim 造数 helper、未使用的 store 构造与预算常量、一个失效的迁移 helper 导入，以及四处未使用的 run-input 捕获。
- 移除 pipeline、workflow、worker、store、design-system 与 spa 测试套件中未使用的测试局部量：失效的导入与本地夹具、一个未使用的 payload 辅助函数，以及以 `_` 前缀标记的未用回调/辅助参数。不改生产代码与行为。

## [1.5.2] - 2026-12-13

### Removed

- 移除非 worker 测试套件中未使用的导入、一个无用的类型别名和一个无用的 fixture 常量。
- 移除 pipeline 测试套件中未使用的局部变量：无用的解构绑定、一个未被调用的 stage helper、过期的 store 构造，以及两个从未读取的元组元素。
- 移除 pipeline 测试套件中的无用绑定：一个只写不读的 fake 容器标志、未使用的 store/路径局部变量，以及两个未使用的 helper 参数。
- 删除七个 worker 测试文件中十六处未使用导入（由 `tsc --noEmit -p tsconfig.json --noUnusedLocals --noUnusedParameters` 发现）：`tests/worker/app-config.test.ts` 的 `syncReviewBotColumn` 与 `DashboardD1`、`apps-store.test.ts` 的 `execMigrationScript`、`dashboard.test.ts` 的 `syncReviewBotColumn`、`lifecycle-reconcile.test.ts` 的 `applyPublishedLifecycle`、`operator-access.test.ts` 的 `readFileSync`/`join`、`post-mutation-accept.test.ts` 的 `readFileSync`/`DashboardD1`，以及 `check-reconcile.test.ts` 的 `ChecksAdapter`、`createMigratedTestD1`、`reviewEnvelope` 和 `AdoptOutcome`/`BeginOutcome`/`CompleteOutcome`/`FetchOutcome` 类型。纯测试侧导入删除，行为、期望与 fixture 均不变。
- 移除 worker 测试套件中未使用的绑定：无用的解构局部变量、未使用的常量与导入、一个未被调用的查询 helper 与 env 工厂，以及无人读取的尾部回调形参。有副作用的初始化调用（claim、seed）保留为不带绑定的 await。

## [1.5.1] - 2026-12-13

### Removed

- 删除 **六个零引用声明**：`src/store/types.ts` 的 `FindingRow` 行类型、`src/store/d1-session.ts` 的 `D1SessionConstraint`、`src/contracts/log-event.ts` 的 `WebhookPrepareStep`，以及测试助手 `resetFakeSandboxState`、`markerGate`（`tests/helpers/consumer-fixtures.ts`）与 `isShimRename`（`tests/helpers/sandbox-shim.ts`）；`WEBHOOK_PREPARE_STEPS` 常量保留。类型在编译期擦除，助手无任何导入方，行为不变。
- 验证：全仓 grep 六个符号 0 处、`bun run typecheck`、`check-adr-anchors`、`check-investigate-live-review-skill` 及全量 `bun test --isolate`（唯一失败为基线同样复现的 `/bin/sh: source: not found` 环境问题）。
- 删除 `tests/store/migration.test.ts` 中三处无调用的历史时期播种声明：按表结构查找的 `familyTable`，以及 `seedOwnershipRow` / `seedInstallationRow` 两个播种辅助函数。没有测试调用它们，其重复的表结构判断仍由 `appTable` 与迁移文件列表承担。
- 删除测试面遗留的**三处零读取声明**：`tests/spa/tokens.test.ts` 的 `VIEWS`、`tests/worker/post-mutation-accept.test.ts` 的 `postMutation`，以及 `tests/worker/settings-github-metadata.test.ts` 的 `APP_AVATAR_URL`（连同仅它使用的 `appAvatarUrl` 导入）。全仓符号扫描仅剩各自定义；三者均为普通值/helper，不承担编译期断言，属纯测试侧删除，行为不变。

### Changed

- **账户默认评审深度**：工作区现在将标准（Standard）存为具体评审深度默认值——既有 NULL 工作区默认值已回填，新建工作区及旧的 NULL 写入均存为标准档，深度选择器仅提供快速、标准、深入三项。仓库继承与恢复行为保持不变。

## [1.5.0] - 2026-12-10

### Added

- **业务侧账单与 Credits。** SaaS 工作区现在拥有唯一的商业事实来源：不可变目录快照、规范订阅事件收件箱、包含的 Credit 授予、只追加且按先到期先消耗的 Credit 账本、审查启动前授权，以及退款、宽限与到期处理。Credits 是租户唯一可见的计价单位，RP 仅作内部使用；支付集成仍部署在私有侧，自托管运行不依赖网关或 Credit。
- **租户与运营方账单界面。** SaaS 的工作区设置配额页展示 Credits、授信批次、账本条目和订阅操作，自托管下不渲染。运营方可发布带版本的 BYOK 基点费率、设置逾期宽限时长并发放有审计记录的 Credits 授予；费率校验限定 `0..0.15`，宽限时长限定 `1..720` 小时。
- **Cloudflare 原生审查日志访问。** Worker 诊断改为输出结构化对象，每个通过校验的尝试事件都会以精简且已脱敏的元数据镜像到 Workers Logs，结构化 runner stderr 通过现有脱敏转发路径携带 `attempt_id`。运维 runbook 覆盖 Workflows、D1 Console、Queues、Containers、Issues 和 Monitors。D1 仍是规范性的 30 天可清理事件账本；Workers 与 Containers 日志仍是补充性的 7 天投影。

### Fixed

- **新周期在同一批次内保留未恢复的欠费状态。** 当现有订阅处于 `active`、`subscriptionRef` 相同、且为带已固定宽限期的 `past_due` 时，`subscription.started`/`subscription.renewed` 会把相同的状态与精确期限带入新周期行——到货即时处理与延迟激活一致——因此已付款周期不会在付款问题未解决时重新开放准入。包含额度仍然发放；保留的期限一过，预留继续被拒绝；只有同引用的 `subscription.recovered` 会清除欠费。不同引用、非活动行、`current` 行或缺少宽限期的 `past_due` 仍从 `current` 开始。原先从 inbox 反推该状态的查询已移除，现有行即为唯一依据。
- **尚未开始的周期被全额退款时会记录，而不再丢失。** 当 `subscription.refunded` 全额退款与同一 workspace、同一订阅引用、同一周期开始的未决延迟记录匹配时，Inspector 在新的 append-only `billing_period_refunds` 表中记录该事实，并在同一 inbox 批次内把所有匹配的未决延迟记录标记为 `superseded`，返回 `applied`。当前周期、其累计退款金额与现有额度批次均不受影响，因为它们属于另一笔销售。该批次同时证明延迟记录仍处于未决状态：若激活先赢得竞态，批次整体回滚，重试走既有的活动周期退款路径。延迟激活与同周期的 `started`/`renewed` 重新通告都不再为已全额退款的周期创建额度。完全相同的事件重放返回 `duplicate`；更低累计金额的重放返回 `ignored_stale` 且不产生第二条记录。没有匹配未决延迟记录的全额退款保持现有活动周期行为；未来周期的部分退款不在本次范围内（由 gateway 隔离）。

### Changed

- **规范账单事件升级为 version 2，每个来源各自维护有序序列。** 网关、运营方与系统不再争用同一个序号：`sequence` 在 `(workspaceId, source)` 内唯一且按分配顺序单调递增，Inspector 在应用批次内从按来源计数的计数器分配 operator 与 system 流，网关目录 feed 声明 `version: 2` 与 `sequenceVersion: 2`，适配方可在接受快照前拒绝不兼容的部署。已存储的 version-1 行永不重新编号：完全相同的重放以其原有 `sequence` 返回 `duplicate`，而新出现的 version-1 投递以 `version` 码被拒绝且不写入任何行。重复回执现在携带已存储的 `sequence`。
- **Harness 升至 5.5.0**：根目录 engine、runner 精确 pin、sandbox CLI、`HARNESS_VERSION` 与镜像 clone 均从 5.4.1 升到 5.5.0，`harnessRef` 使用已解引用的 `v5.5.0` 提交 `c8653c125fed7f3fe01f29d0eb82b416ef095fb5`。5.5.0 将 `@mstar-harness/engine` 改为仅子路径导出并移除根 barrel，因此 inspector 的导入改到对应子路径：评审词汇到 `@mstar-harness/engine/review-qc`，artifact-store 辅助到 `@mstar-harness/engine/workflow`，`resolveHarnessDir` 到 `@mstar-harness/engine/kernel`。omp SDK pin 保持 19.4.8 不变。相关 lock 重新解析；因 runner / CLI 清单与 lock 是镜像输入，同步刷新了 `# image-inputs:` 指纹。
- **omp SDK 升至 19.4.10**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.4.9 升到 19.4.10，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.4.10 副本。Harness 仍为 5.5.0。19.4.10 的 coding-agent 破坏性变更涉及 Bash `async`、`bash.reapBackground` 以及按会话作用域的 extension widget，本仓库未使用这些设置。从已安装的 `@oh-my-pi/pi-catalog` 19.4.10 按既有 models.dev 2026-12-09 输入重新提取了 vendored provider-catalog 快照；源版本、提取日期和部分模型词汇有更新，包括新增的 `google-ai-ultra` 与 Nano Banana 3。因 runner 清单与 lock 是镜像输入，`# image-inputs:` 指纹刷新为 `0241ab9638400ff65d906d1323197601`。
- **omp SDK 升至 19.4.7**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.4.6 升到 19.4.7，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.4.7 副本。Harness 仍为 5.4.1。19.4.7 相对 19.4.6 没有新的破坏性变更（可选 extension/API 增量、Exa 搜索默认值调整，以及若干 TUI / session / worktree / 内存修复），因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.4.7 按既有 models.dev 2026-12-06 输入重新提取了 vendored provider-catalog 快照；仅记录的源版本与提取日期更新，包内词汇没有变化。因 runner 清单、lock 与 catalog 快照头都是镜像输入，同步刷新了 `# image-inputs:` 指纹。

## [1.4.0] - 2026-12-06

### Added

- **应用页现在把「可以安装什么」和「自己创建了什么」分成两个区块。** 可安装应用列出本次读取提供的全部应用（工作区自有、共享目录、已解析的平台应用），每个应用一张卡片，标出安装状态（未安装、安装未完成、已安装）、下一步动作，以及唯一的「安装／继续／打开」按钮。下方的「我创建的应用」保留唯一的创建入口。
- **安装由管理员确认一次，状态是推导出来的，不重复存储。** `app_installations.bot_selection_confirmed_at` 记录管理员确认的 Bot 选择；只有该确认存在、挂载链非空且本次读取中每个已挂载 Bot 都就绪时，安装才显示为已安装。从应用所有者复制来的链、绑定和仓库认领都不算选择，且该确认不参与投递、准入或权益判断。
- **就绪状态由已保存的非机密配置分类得出。** 新的安装引导读取接口会为每个 Bot 给出是否就绪及原因（已归档、运行时不可用、缺少模型链、缺少服务商配置、配置无效）。它不解密任何密钥、不调用任何服务商，也不承诺评审能够成功运行。
- **安装流程在控制台内继续。** 安装或认领成功后落在 `/dashboard/<workspace>/apps?install=<githubAppId>`，在应用页上方展开「GitHub → 认领 → Bot」三步面板。工作区没有就绪 Bot 时，面板就地创建一个，并使用应用设置编辑器自身的分区完成配置，然后通过既有链路由以 `confirmInstallation: true` 确认。关闭面板不写入任何内容，卡片仍可继续。
- **`GET /dashboard/<workspace>/api/apps` 改为返回 `available_apps`**（取代 `shared_apps`），其中包含每个应用的安装状态；新增成员可读的 `GET /dashboard/<workspace>/api/apps/:appId/installation-setup`，提供面板所需的 Bot、就绪状态与待认领安装。
- **洞察页新增按时间分桶的 Token 用量与预估费用图表，覆盖单个仓库与整个工作区两种范围。** 洞察标签页的 Token 用量卡片新增堆叠 Token 图（输入 / 缓存读取 / 缓存写入 / 输出）、按 USD 小数格式化的堆叠预估费用图，以及包含窗口合计、尝试次数与平均每次尝试的汇总行，并保留原有的按供应商/模型表格。尝试次数与平均值均标注为"有用量记录的尝试"，因为失败或中断的尝试可能没有用量记录。每张图表附带可折叠的"查看图表数据"表格，无需图形即可读取每个分桶的数值。工作区范围读取新的工作区级 Token 用量接口并支持仓库筛选；预估费用已明确标注为目录定价估算，并非账单。

### Changed

- **记住上次访问的工作区**：用户通过切换器切换工作区后，使用签名 `HttpOnly` Cookie 记住当前选择；再次访问 `/dashboard` 时自动回到该工作区，若工作区已不可访问则安全回退到首个可用工作区。
- **官方平台默认应用自动持久化**：在官方工作区共享活跃应用时，若 `workspaces.default_app_id` 为空或失效，会在同一批事务中自动写入且不覆盖已有的有效平台应用；当官方工作区当前选中的共享活跃应用尚未持久化为默认应用时，默认应用选择器提供一键「设为默认应用」按钮。
- **Free 方案应用页精简**：仅在可安装应用列表为空且无平台应用时展示「平台应用未配置」提示（不再重复叠加空列表文案）；将 Free 工作区「我创建的应用」下的多行升级卡片精简为居中单行提示，并移除下方多余空状态文案。
- **应用详情页共享按钮状态**：应用处于已共享状态时，详情页共享按钮切换为 `destructive-outline` 样式与「停止共享」文案，与机器人设置页保持一致，同时保留 `role="switch"` 与 `aria-checked` 语义。
- **控制台文案与间距精简**：精简应用、机器人、仓库与设置页面的冗余说明文案并收紧区块间距，突出核心操作与当前状态。
- **Harness 升至 5.2.1，omp SDK 升至 19.4.4**：根目录 engine、runner 精确 pin、sandbox CLI、`HARNESS_VERSION` 与镜像 clone 均从 5.1.0 升到 5.2.1，`harnessRef` 使用已解引用的 `v5.2.1` 提交 `d6062aa4f3729f9e83dc15f0963ae34b6ac7f401`。同一变更中，根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.4.3 升到 19.4.4，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.4.4 副本。19.4.4 相对 19.4.3 没有新的破坏性变更（OpenAI 兼容推理字段探测、TLS/EPROTO 重试、OpenAI 登录回退端口、以及 Claude Code 模式省略 `diagnostics`），因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.4.4 按既有 models.dev 2026-12-04 输入重新提取了 vendored provider-catalog 快照；记录的源版本与提取日期更新，并纳入该包带来的词汇更新（含部分供应商上移除的模型 id）。因 runner / CLI 清单、lock 与 catalog 快照都是镜像输入，同步刷新了 `# image-inputs:` 指纹。
- **Harness 升至 5.3.1，omp SDK 升至 19.4.5**：根目录 engine、runner 精确 pin、sandbox CLI、`HARNESS_VERSION` 与镜像 clone 均从 5.2.1 升到 5.3.1，`harnessRef` 使用已解引用的 `v5.3.1` 提交 `7975a5b438f221d40bf6a10dcaecfda49b9f5837`。同一变更中，根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 从 19.4.4 升到 19.4.5，相关 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.4.5 副本。19.4.5 相对 19.4.4 没有新的破坏性变更（usage reset 日志、auth-broker 版本状态、`usage.refreshInterval`、`fallbackImageCountBudget`、resume/tree 分支 UI，以及若干终端/浏览器/Windows 修复），因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.4.5 按既有 models.dev 2026-12-04 输入重新提取了 vendored provider-catalog 快照；仅记录的源版本与提取日期更新，包内词汇没有变化。因 runner / CLI 清单、lock 与 catalog 快照头都是镜像输入，同步刷新了 `# image-inputs:` 指纹。
- **omp SDK 升至 19.4.2（根与 runner）**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 均从 `19.4.1` 升到 `19.4.2`，两个 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.4.2 副本。harness engine、CLI 与镜像 ref 仍停留在 5.1.0。19.4.2 声明的破坏性变更（`CursorExecHandlers.mcpEffect`、`withThinkingLoopGuard` 改为接收 request context、`complete`/`completeSimple` 不再对 thinking-loop 错误重采样，以及 OpenAI 兼容请求仅在路由声明时携带 `top_k`）未被本仓库的 session 选项或 review runner 使用，因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.4.2 按既有 models.dev 2026-12-03 输入重新提取了 vendored provider-catalog 快照；记录的源版本与提取日期更新，并纳入该包带来的词汇更新（含新列出的模型）。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。
- **OpenCode 现在是唯一的内置 provider，并按其上游运行时身份运行。** OpenCode 的 key、模型链与模型记录继续使用原存储 id，审查运行时则以 `opencode-zen` 访问；其余原内置 provider 以上游 id 保留在目录模板层，元数据取自当前安装的 omp 记录，仍可发现其 provider 与模型元数据，并可作为自定义声明物化使用。原生协议没有声明等价物的厂商（Google、Azure、OpenRouter、Cloudflare AI Gateway）以 catalog-only 条目保留可发现性，走自定义端点表单而不是物化，其 key 也通过该声明验证而非内置规格。已按旧 provider id 存储的 key 与模型链无需迁移即可继续工作：生成的 `LEGACY_BUILTIN_RUNTIME_IDS` 以 App 实际存储的 id 为键（`gemini`、`copilot`、`ai-gateway`、`umans`、`wafer-serverless` 等），在审查边界改写到上游运行时 id，存储 id、加密行与已记录的模型保持不变。不同上游 id 的模板始终可以物化；退役产品 id（例如 `openai`、`zai`）在该 App 尚无对应存量数据时同样可以物化。当存在同一 provider 的历史 key 行（包括 `google` ↔ `gemini` 这类 canonical 运行时匹配），或在创建时存在引用它的已存模型链，声明会在任何出站验证之前被拒绝，因此声明不会与历史 key pool 合并。声明创建后可保存自己的模型链，并继续更新声明或轮换 key。模型下拉继续提供存储的产品前缀（`opencode/...`），而不是内部运行时 id。`ark`/`ark-plan` 与 `cursor` 没有运行时目标：前者返回指向 `volcengine` 模板的可操作退役提示，后者返回从模型链移除的提示，且都发生在任何审查容器启动之前。Cursor 已从目录移除：其运行时协议（`cursor-agent`）没有对应的自定义声明等价物，且没有存量数据需要迁移。

### Removed

- 清理四个无人引用的 App 存储便捷读取：`getMountedAppIdForBot`、`listAppIdentities`、`listRepoClaimsByApp`、`readDefaultChainSummary`。线上路径使用批量中的 `repoClaimsByAppStatement`、`readDefaultChainSummaryStatement` 或现有安装批量读取，已无调用方；经全仓符号扫描（worker、SPA、scripts、tests）与 `tsc --noUnusedLocals --noUnusedParameters` 确认方法体及其 SQL 无其他消费者。列出被删 claim 读取的 feature spec 已改为 statement 形式。行为不变。
- 清理 #507 批量读取改造后遗留的无引用 dashboard 辅助代码：路由文件里的 `installationsRosterVisibleTo`、`viewerRelationRead`，应用配置存储里的 `readBotSetupConfigs`，以及仅被 roster 辅助函数调用的 `listInstallationsWithClaim` 方法（线上路径使用 `installationsWithClaimStatement`）；同时移除仅被 dashboard 路由导入的 `countUsageEventsSince` 及仅被这些代码引用的导入。经全仓符号扫描与 `tsc --noUnusedLocals --noUnusedParameters` 确认零引用；线上路径均使用现有 statement 形式，行为不变。两个列出被删符号的 feature spec 已同步更新。
- **清理评审流水线、worker 扫描与 dashboard 中的无用局部变量。** 六个声明没有读取方——类型检查器均报告为「声明但从未读取」：`src/pipeline/comment.ts` 两个空数组局部量（位于提前返回之前，已无效）、`src/worker/sweep.ts` 的 `delivered` 标志（被赋值但从未读取）、`src/admin/quota-versions.ts` 的 `month`、`src/pipeline/review-attempt-execution.ts` 的 `observedChangedLines`，以及 `scripts/check-adr-anchors.ts` 对 `entries` 的捕获（`readdirSync` 调用与其拒绝路径保留）。行为不变。
- 清理 review-targets 存储里的 `countLive` 便捷读取。列表计数在 dashboard 批量读取中通过 `countLiveStatement` 取得（`src/dashboard/index.ts`），异步包装已无调用方：全仓符号扫描（worker、SPA、scripts、tests）只剩定义，且对象方法不会被 `tsc --noUnusedLocals` 发现。两份列出该符号的 feature spec 已改为 statement 形式。行为不变。
- 清理 **五个无人引用的类型声明**：dashboard 应用存储里的 `ReviewBotRow`、评审尝试流水线里的 `ReviewLaunchOutcome`、store 行类型里的 `ReviewFindingRoundRow` 与 `ReviewThreadRow`，以及发布面脚本里的 `VersionSurfaceKind`。经全仓符号扫描与 `tsc --noUnusedLocals` 确认均无引用；类型在编译期擦除，行为不变。
- **删除 usage-bot attribution 升级中已废弃的分桶计数查询。** 四个单桶 `COUNT(*)`
  语句在 preflight/verify 计数改为统一的 `PERMANENTLY_UNATTRIBUTABLE_SQL` 聚合后
  已无读取方。行为不变：升级仍报告相同的分桶并扫描相同的行。
- **清理 SPA 在 claim-flow 改造后遗留的未使用导入。** `src/spa/Layout.tsx`、`src/spa/pages/SettingsPage.tsx`、`src/spa/pages/TargetsPage.tsx` 中共九个导入绑定没有读取方——类型检查器均报告为「声明但从未读取」。`SettingsPage` 还整体不再导入两个模块（`../delivery-outcome`、`./settings-providers`）；它们仍被其他页面加载，导入期行为不变。
- **清理 inspector 中 18 个未被使用的导入绑定，涉及 11 个源文件。** 这些绑定在类型
  检查器中都是「声明但从未读取」。其中两个文件因此不再导入某个模块（`review-budget.ts`
  的 engine 汇总导出、`check-reconcile.ts` 的 apps store）；这两个模块只声明导出，
  没有导入期副作用。行为不变。`packages/runner` 刻意未动：它是沙箱镜像的输入，
  同样的改动会强制重建容器。
- 清理 **未使用的形参**：`settleGateRefusal` 与 `publishPhase` 未使用的 `progress` 形参，sandbox `writeMarker` 未使用的 `marker` 形参，以及 `reviewerForPair` 未使用的 `budget` 形参。调用点已同步，行为不变。

## [1.3.3] - 2026-12-03

### Fixed

- **被放弃的审查投递现在会在重投时恰好恢复一次，而不再永远跳过。** 准入会为每个非 `done` 的 claim 创建一个 replacement 代次，后续重投复用该 id；评论触发的 claim 会重新入队，且 replacement 发送失败时保留 claim。读取放弃记录失败时返回可重试的 503，且不发送任何内容。
- **可证明未发出请求的 Check 更新不再消耗重试次数。** 缺少客户端、发送前栅栏或终端派发 claim 拒绝时，会释放精确租约而不消耗 attempt；即使 `review.check.max_attempts` 为 `1`，下一个 reconciler tick 也能完成唯一一次更新，而不是把 Check 永久留在 `local-error`。
- **队列等待不再计入审查时间上限。** 绝对截止时间从首次准入的进入时刻（`created_ms + capMs`）冻结，而不是原始入队时间，因此延迟投递仍能获得完整配置上限。管理端耗时报表也使用同一准入时刻计算排队等待阶段。
- **因预算停止的 Check 现在会标明实际生效的限制。** runner 的 `limitedBy` 值决定 `cap-stop` 或 `budget-stop`，不再根据阶段窗口推断；迟到的结算也不会再对已终态的尝试创建第二个 Check generation。
- **staging 部署凭据现在只限定在消费它们的步骤内。** 密钥不再通过作业级环境暴露，所有第三方 action 都固定到完整 commit SHA；可选的告警 webhook 会在其自身步骤内绑定，或在未配置时显式删除。
- **无法观测的付费结果现在会保持待定，而不再被误报为终态失败。** 启动后的未分类异常会记录观测并停止，不写失败行、不落 Check 结论、不释放容量；同样的异常若发生在付费步骤之前，仍按 terminal-known 处理并释放拉取请求容量。
- **永远无法完成的结算现在会以具名死信终止，而不再阻塞恢复。** 仅缺少已本地放弃的 Check 或无主 claim 标记的结算会记为 `check-local-abandoned` 或 `claim-stamp-unowned`，退出恢复选择器，且不再占用有界恢复批次。耗时报表会排除本地放弃的 Check，并把死信结算计入 unsettled。

### Added

- **待定未知结算现在会显示在拉取请求的「失败」标签页。** 当付费审查步骤的结果无法观测时，页面会显示观测代码、消息与原因、attempt id、启动与截止时刻、最早可进入 15 分钟失联回复清扫的时间（结算窗口无法读取时标注为估算），以及该尝试是否仍占用拉取请求的容量槽位。这些行始终限定在最初准入该审查的仓库目标内。

### Changed

- **审查运行时与 provider 目录已刷新。** 审查在根依赖树、runner 与沙盒镜像中统一使用 harness engine 5.1.0 和 omp SDK 19.4.1；内置 provider/模型目录按 models.dev 2026-12-03 快照与当前安装的 omp 目录重新抽取。Command Code 的默认传输改用 `openai-completions`，provider 分桶、模型 id 与模型限制表随源数据更新。

## [1.3.2] - 2026-12-01

### Fixed

- **Setup 预览不再提供已认领的仓库。** 安装确认页只列出你在此安装中具有 admin 权限、且尚未被任何工作区为此 App 安装认领的仓库——仓库认领按仓库独占，因此其他工作区的认领与本工作区的认领一样会隐藏该仓库；当没有剩余仓库时，页面显示「没有可认领的仓库」提示，不再给出只会被认领流程重复报告为既有的表单。被 GitHub 迁到同一 App 其他安装的仓库仍由回调重新校验处理。

## [1.3.1] - 2026-12-01

### Changed

- **统一的独立任务页外壳。** 安装确认、认领结果与认领提示页统一经 `taskPage` 渲染：居中的无控制台外壳，布局以静态原型 `claim-flow.html` 为准。
- **已认领的安装不再重复提供，认领文案跟随认领模式。** 本工作区已从其认领过仓库的安装会离开本工作区的待认领列表，其他工作区仍可见；确认页对按仓库认领展示仓库范围的资格说明，整安装的旧式认领保留独占与冲突文案。
- **应用详情展示本工作区已认领的仓库。** 仓库认领在应用详情留下持久回执，而不再只存在于一次性的结果页。

## [1.3.0] - 2026-12-01

### Fixed

- **OAuth client secret 仅限 App 创建者。** 凭据区只出现在工作区拥有的 App 的 GitHub App 配置区；已安装、blocked-manager 与成员视图都不显示，无论 payload 内容如何。只有 App 创建者能拿到保存/轮换输入框。
- **已保存凭据统一展示。** 私钥、webhook secret 与 client secret 以一张表并列展示状态。
- **月度窗口 fixture 不再假设运行日已过 15 日。** quota 版本 fixture 改用已生效的时刻；归档因子 fixture 的 `occurred_at` 改为生产写入使用的 ISO-8601 形式，因此两者在每月 1 日都能通过。

### Changed

- **harness engine、CLI 与镜像 ref 升至 5.0.1**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 `^5.0.0`/`5.0.0` 升到 `^5.0.1`/`5.0.1`，两个 lock 重新解析。镜像 pin 一并移动——`HARNESS_VERSION`/`harnessRef`（tag v5.0.1，deref `2d6dbe36f65db88dc2a887feb224c151a384703b`）、全局安装的 `@mstar-harness/cli` 5.0.1 及其 lock、以及 Dockerfile 克隆 ref。omp SDK 仍停留在 19.4.0。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。

## [1.2.2] - 2026-11-30

### Fixed

- **组织成员关系读不到时，组织安装重新可以认领**：绑定回调仍会证明登录的管理员能够管理该安装所属的 GitHub 账号。GitHub 的明确答复一律照办——活跃管理员通过；已确认为非管理员（`member`、待处理，或其他任何角色/状态）仍然拒绝。只有当 GitHub 完全无法作答时（此前授权未包含 `read:org`、组织限制了 OAuth 应用，或请求超时），才回退到 GitHub 官方的 `GET /user/installations` 关联检查。该检查证明的是调用者能看到该安装，并非组织管理员身份，因此仅在成员关系读取失败时作为回退。被拒绝的认领显示专门的账号管理员提示并写明安装所属 GitHub 账号，不再使用登录失败页面。

## [1.2.1] - 2026-11-30

### Changed

- **CI 与 executor 镜像统一到 Bun 1.4.5**：所有 GitHub Actions job 的 `bun-version` 从 `1.4.0` 升到 `1.4.5`，沙箱镜像改为复制 `docker.io/oven/bun:1.4.5-debian`（digest 已重新解析），镜像内 `bun --version` 构建断言同步更新。CI 现在验证的是部署 runner 实际执行的运行时，而不再只是旧版本。

### Added

- **通过 GitHub setup URL 完成安装认领**：App manifest 现在注册 App 级 `setup_url`（`{origin}/setup/{appId}`）——一个 GitHub App 只有一个 setup URL，共享 App 的每个安装者都会被送到同一地址。安装完成后 GitHub 把安装者带回零 JS 确认页，页面展示安装所属 GitHub 账号，并为每个可认领工作区渲染一个表单；提交表单（签名的一次性 intent token）才启动既有 OAuth step-up，仍由安装账号管理员证明后才写入绑定。只有一个候选工作区时同样需要显式确认，单纯打开链接无法发起认领。已有共享 App 的手动绑定不变；已有自有 App 无需认领即可评审。
- **App 详情展示认领状态与文案**：App 详情显示当前工作区已认领的安装，仅在认领方是其他工作区时标出其名称，并向管理员提供可复制的 setup URL。安装提示与运维说明区分自动返回与手动认领，并写明早于该 manifest 字段创建的 App 需要在 GitHub App 设置里更新 **Setup URL**。

## [1.2.0] - 2026-11-29

### Added

- **Checks 页的 Re-run 现在会真正触发审查。** `check_run.rerequested` 按该 run 自己的 head
  走一次审查，而不是被静默忽略；投递的 PR 身份来自该 run id 对应的 `review_checks` 行（fork
  PR 的 payload 不带 `pull_requests`），并新建一个 check run（GitHub 不会重新排队已结束的
  run），同时受与其他触发相同的暂停 / 审查开关 / 权益门禁约束。持有 `checks: write` 的 App
  本已自动订阅，无需改设置。
- **rerun 审查 PR 的当前 head。** 重跑已被超越的提交没有意义，因此入队 head 取
  pull_requests 水印记录，检出跟随 PR ref，与自动触发完全一致；PR 再次前进时审查
  落在当前 head 上。当前 head 已存在审查时，新 check 以既有结论收敛为跳过。
- **按 run id 去重。** KV 声明新增 `:rerun:{check_run_id}` 维度，rerun 的声明不会与同一
  head 上普通触发的声明相撞；同一 Re-run 事件的 GitHub 重投另有 delivery id 去重，
  只入队一次；普通触发的键保持逐字节不变，`reviews.id` 仍是严格五段式。

### Changed

- **harness 升至 5.0.0，omp SDK 升至 19.3.0**：根目录与 `packages/runner` 的 `@mstar-harness/engine` 从 4.9.0 升到 5.0.0（根目录保留 caret，runner 仍精确 pin），`@oh-my-pi/pi-coding-agent` 从 19.2.1 升到 19.3.0，两个 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.3.0 副本。沙箱镜像 CLI pin、`HARNESS_VERSION` 与镜像 clone ref 同步到 5.0.0 / `69aa8ab2783789442e5b5dc1d2b83e044c4a7cfa`（tag v5.0.0 解引用）。harness 5.0.0 声明的破坏性变更（协作状态迁出 execution store）未被本仓库的 engine 审查类型、校验器或 runner 使用；19.3.0 声明的破坏性变更（bash/eval 的 `cwd`、斜杠命令开关、snapcompact 布局、`providers.fetch`、logout 的 `disconnect`、自动导入其他 agent 配置、Moonshot/Kimi 环境变量名，以及 `display.toolActivity`）也未被 session 选项或 review runner 使用，因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.3.0 按既有 models.dev 输入重新提取了 vendored provider-catalog 快照，并纳入该包带来的词汇更新（含 `kimi-code-global`）。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。
- **omp SDK 升至 19.2.1（根与 runner）**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 均从 `19.2.0` 升到 `19.2.1`，两个 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.2.1 副本。harness engine、CLI 与镜像 ref 仍停留在 4.9.0。19.2.1 声明的破坏性变更（coding-agent 包移除了若干内部 utility 导出）未被本仓库的 session 选项或 review runner 使用，因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.2.1 重新提取了 vendored provider-catalog 快照；提供方与模型词汇未变，仅记录的源版本与提取日期更新。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。
- **额度版本行现在可以展开查看已发布的数值。** 运营端额度版本页面上每个版本行现在是一个切换
  按钮：激活后在该行下方渲染一个详情行，列出级别权重（快速 / 标准 / 深度）、每额度 RP，以及
  每个套餐的月度上限，空值上限以"无上限"呈现而不是打印 `null`，版本未覆盖的套餐则以
  "此版本不覆盖"呈现——两者不再混为一读。再次激活即收起，激活另一个版本的切换则移动
  详情行。此前表格只显示序号、区间与状态——版本实际发布的数值只能在创建表单的预填值中
  看到。

## [1.1.1] - 2026-11-24

### Changed

- **仓库列表默认只显示已安装的仓库**：尚未上报 `repo_id` 的行不再出现在默认列表中，而是移入带计数的「待安装（<n>）」标签页——仅当存在此类行时才会出现。固定的「所有仓库」聚合行与头部指标带保持全工作区口径；当最后一个待安装目标完成安装后，选择自动回落到「可用仓库」。
- **绿色状态标签改为「可审查」（Reviewable）**：不再使用「审查中」（Reviewing），避免暗示评审正在进行。
- **草稿审查与暂停审查改为工作区默认项**：原本只属于单个仓库的两个准入开关提升为 `workspaces.default_review_drafts` 与 `workspaces.default_review_enabled`（migration 0108），在「所有仓库」页面设置。跟随工作区默认的目标由此继承；关闭继承时把它当时生效的值快照进自己那一行——与继承标志同一条语句——因此切换本身仍不改变线上行为。升级只把准入设置不同于新默认值的跟随仓库脱钩，行为不变。仓库列表、应用列表与应用详情展示的暂停状态都是生效值。

## [1.1.0] - 2026-11-24

### Changed

- 测试辅助、测试套件与基准脚本中的 `bun:sqlite` 调用从已弃用的 `Database.exec` 别名改为 `Database.run`。仅涉及测试与工具，不影响发布代码。
- **harness engine、CLI 与镜像 ref 升至 4.8.2**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 `^4.8.1`/`4.8.1` 升到 `^4.8.2`/`4.8.2`，两个 lock 重新解析。镜像 pin 一并移动——`HARNESS_VERSION`/`harnessRef`（tag v4.8.2，deref `a3b2763a7f33a14c1193aee5ac8880dda970d218`）、全局安装的 `@mstar-harness/cli` 4.8.2 及其 lock、以及 Dockerfile 克隆 ref。omp SDK 仍停留在 19.0.1。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。
- **harness engine、CLI 与镜像 ref 升至 4.8.4**：根目录与 `packages/runner` 的 `@mstar-harness/engine` pin 从 `^4.8.2`/`4.8.2` 升到 `^4.8.4`/`4.8.4`，两个 lock 重新解析。镜像 pin 一并移动——`HARNESS_VERSION`/`harnessRef`（tag v4.8.4，deref `27bf4e42338386e417008f4cdee1b80677c71216`）、全局安装的 `@mstar-harness/cli` 4.8.4 及其 lock、以及 Dockerfile 克隆 ref。中间已发布的 v4.8.3 随这次跳跃一并覆盖。omp SDK 仍停留在 19.0.1。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。
- **omp SDK 升至 19.0.1（根与 runner）**：根目录与 `packages/runner` 的 `@oh-my-pi/pi-coding-agent` pin 均从 `18.22.2` 升到 `19.0.1`，两个 lock 重新解析，整组 `@oh-my-pi/*` 保持单一的 19.0.1 副本。harness engine、CLI 与镜像 ref 仍停留在 4.8.0。19.0.0 的 SDK 破坏性变更（`createAgentSession.cacheWarming` 由布尔值改为 `"off" | "streaming" | "idle"`、`session.handoff` 改为 `session.compact(..., { mode: "handoff" })`、`artifact://` 改为 `local://`，以及 `deferSkillDescriptionCompression` / `startSkillDescriptionCompression()` 更名）未被本仓库的 session 选项或 review runner 使用，因此没有运行时契约改动。从已安装的 `@oh-my-pi/pi-catalog` 19.0.1 重新提取了 vendored provider-catalog 快照；提供方与模型词汇未变，仅记录的源版本与提取日期更新。同一提交中刷新了 `# image-inputs:` 指纹，因为 `packages/runner/package.json` 及其 lock 是镜像输入。
- **harness 升至 4.8.0（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.8.0`，`packages/runner` 的精确 pin 改为 `4.8.0`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `74fc9ae4457f78bd8f170705edb48a58fceacdd8`，tag `v4.8.0`）与 Dockerfile 克隆 ref 一并向 4.8.0 移动；所有 lock 重新生成，并在同一提交中刷新 image-inputs 指纹——这些 manifest、lock 与所 pin 的 ref 都是镜像输入。4.8.0 将 harness 根固定为 `<git 主 worktree 根>/.mstar`（`.mstarc` 的 `harness_dir`、`MSTAR_HARNESS_DIR` 以及旧的 `.agents/` / `.plans/` / `plans/` 候选不再作为选择器），MCP 不再钉死连接根，linked worktree 的 scaffold 与 PM/persist/dashboard 选择器都指向主 worktree，并新增 Devin 原生插件支持、按需 `mstar-issue-mirror` skill、owner-feedback disposition、将 PR CI/审查结果路由回所属 implementer、`code-reviewer` / `ops-engineer` 的直接调用，以及 Codex `code-reviewer` agent，同时完成 monorepo 版本对齐。这些都落在 harness 自身表面上；本仓库已声明的语料布局，以及所消费的 review/seat 契约，不因这次 pin 升级而改变。
- **harness 升至 4.8.1（根、runner 与审查镜像）；总体评论不再重复 suggestion 围栏**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.8.1`，`packages/runner` 的精确 pin 改为 `4.8.1`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `021b28e9b92e1b1981043a393e107bd121a84b7b`，tag `v4.8.1`）与 Dockerfile 克隆 ref 一并移动；所有 lock 重新生成，并在同一提交中刷新 image-inputs 指纹。审查总体 summary 不再重复 finding 的 ````suggestion` 块——围栏属于该 finding 的行内评论；保留周围散文，不改动调用方的 findings，无围栏的正文逐字节不变。
- runner 测试不再使用 omp 已弃用的扁平 `AuthStorage.getApiKey` / `AuthStorage.reload` 转发方法，改用 `AuthStorage.keys.get` / `AuthStorage.credentials.reload`。仅涉及测试，runner 与镜像不变。
- **PR ledger 保留期改为运维运行时设置。** 新增两项巡检设置 `platform.sweep.pull_request_retention_days`（默认 90，范围 1–365）和 `platform.sweep.pull_request_retention_cap`（默认 500，范围 1–500），取代原先写死的保留窗口和每次巡检删除上限，只清理 `closed` / `merged` 的 ledger 行，open PR 永不删除；可在 admin → Runtime 与其他巡检设置一起修改。
- **巡检设置无法读取或任一存储值无效时，PR ledger 清理也会暂停。** 此时巡检与 Webhook 保留期清理一起跳过 PR ledger 删除，警告同时列出两者，直到设置修复。
- 控制台表单提交处理函数改用 React 的 `SubmitEvent` 类型（由 `@types/react` 19.3 导出），替换已弃用的 `FormEvent` 别名。仅类型变更，运行时行为不变。
- **恢复协调器：** 平台操作员可在 Admin → Runtime 配置生命周期与 Check 恢复的请求预算、超时、批量大小和尝试次数上限。每轮使用一次快照；设置无效或无法读取时，保留原有默认行为并记录脱敏诊断。
- **长审查改由 Cloudflare Workflow 执行，不再挤在单次队列调用里。** 队列消费者仍负责准入、去重和被跳过投递的收尾，但不再亲自执行审查：一次被准入的尝试恰好对应一个 Workflow 实例（实例 id 即 attempt id），投递只有在实例创建成功后（或创建结果不确定时）才 ack——重投会生成新的 attempt id，可能重复付费。旧的 inline 执行路径已删除，因此只剩一条执行路径，而不是开关或回退。审查轮次被拆成可恢复的持久步骤（`prepare → review → collect → publish → cleanup`），每步都从持久记录恢复；付费的模型步骤声明为不可重试，重启或含糊的回复都不会二次启动。head 已前进的投递也不再只 ack 后消失：该尝试按跳过收尾，实际观察到的 head 会写入持久化的后继 outbox，由新的尝试接管它。
- **A review attempt now has one absolute end-to-end deadline instead of the queue's 15-minute wall clock.** The deadline is the original queue send timestamp plus an operator-set cap (20 minutes until `review.attempt.duration_cap_ms` is saved), frozen when the attempt is first admitted and stored on its delivery record and its Check run — a redelivery or a recovery replay reuses the same instant and never extends it. The paid model call is bounded by the time left to that instant, so a hung call is killed there and recorded as a confirmed stop; a lost reply is reported as unknown, and neither destroys the container nor concludes the Check.
- **一次审查尝试现在只有一个绝对的端到端截止时间，不再受队列 15 分钟墙钟限制。** 该时间点等于原始队列发送时间加上运营方设置的时长上限（在保存 `review.attempt.duration_cap_ms` 之前默认为 20 分钟），在尝试首次被准入时冻结，并写入其投递记录与 Check 运行记录——重投或恢复重放复用同一时间点，绝不延长。付费模型调用以到该时间点剩余的时间为界，挂起的调用会在此被杀掉并记为已确认的停止；丢失的回复记为未知，既不会销毁容器，也不会给出 Check 结论。

### Fixed

- **每日 Catalog refresh 不再因自身的 snapshot 轮换而失败。** provider-catalog 布局测试把 README 的固定日期反例写死为某个真实 snapshot 日期，refresh 替换该 snapshot 后 Test step 即变红。现在该用例从 tracked snapshot 派生日期，并仍证明固定日期的 README 行会拒绝其他日期。
- **能安装但无法加载的 SDK 版本会被保留旧 pin，而不是进入 Test。** `bump-pins.ts` 现在会在 bump 后的根依赖树和镜像安装的 runner 精确 pin 依赖树中，导入 runner manifest 所声明依赖中、且 runner 源码运行时加载的每个 specifier；若某版本的 tarball 缺少其导入的文件（`@oh-my-pi/pi-coding-agent@19.1.0` 即如此），bump 中止，workflow 恢复原 pin 并继续 catalog refresh。
- **被预算推迟的 Check 更正不再丢失。** 当请求预算在 §7.9a 更正的 `checks.update` 发出前拦住它时，被重开的行已经消费了终态标记，于是下一轮 reconcile 没有可执行的更正，只会拒绝 GitHub 上仍存在的 failure——该 Check 永久变红。现在重开行的那次写入会同时记录该更正应交付的结论及其目标 generation，后续轮次据此补发，且只有真正交付该结论的已验证响应才结清记录、否则该行保持可重试；gate/review 读取失败不算证据变化，本轮保留欠账、下轮重试；若更正尚未发出而其结论发生变化（例如评分下限调整），则就地改判该次更正——"纠正原 failure"的授权独立于当前欠下的结论，只有可能已经发出的版本才被丢弃并改为回读；不再适用的欠账连同它冻结的意图一并丢弃，目标 generation 已移动时把该行置为本地终态，后续轮次不会复活过期结论。
- 为 `review_launches` 上的 Check 待结算标记添加部分索引，每分钟的 Check reconcile 在选择到期批次和清理已结束标记时，不再为每个等待中的 Check 扫描整张 attempt 历史表。
- **留存评审结果中的凭据变形回显已清除**：写入付费 attempt 结果的语句现在会在载荷的字符串叶子内清除会话所持凭据的有限变形集合——原文、JSON 转义、URL 编码、base64、base64url 与 hex。结构、键、`head_sha` 以及数值/布尔叶子保持逐字节不变；不含凭据的载荷仍与改动前逐字节相同。
- **在未变化的 head 上重复触发不再把通过的检查变红。** 消费者原本在准入时就占用 Check，随后才发现该 head 已被审查，于是留下一个没有 handle 的第二次尝试，reconciler 只能以 `failure` 收尾，覆盖该 head 自己的 `success`。现在在占用之前，先用投递自身的 head（负载里的 sha，或评论所带的 PR head 水位）查询 KV 完成标记、已落库的审查与发布日志：已被审查或已发布的 head 在此 ack，不创建 Check 尝试、不启动沙箱。未命中或读到无法解析的答案时行为与之前一致；clone 之后按 checkout 键的两道闸（去重、发布日志）仍会拦住 force-push，且 checkout 自身的 head 只在两者都未命中后才占用。命中只有在 keyed head 仍是 PR 实时 head 时才 ack（见下一条）；keyed head 已前进的投递会继续落入正常流程并审查实时 head。
- **过期的重复投递不再吞掉最新提交，被跳过的投递也不再在审查未过闸时报 `neutral`。** 占用前的 ack 现在会把命中所用的 head 与 PR 的实时 head（App 账本水位）比对：head 已前进则不再 ack，本轮直接审查最新提交——`manual` 模式下 push 不会入队审查，这次投递就是该提交唯一的机会。该读取只在命中时发生，并与命中键所用的 head 比对（绝不与自身比对）；水位不可读时保持原有 ack 并记一条 warning，绝不产生第二次付费审查。head 已前进时，本次投递为旧 head 附着的 Check 也会被收尾，不会一直停在 in-progress。被跳过的投递（幂等命中、发布日志交接、guard 拒绝、App 暂停）现在按该 head 自身已发布的结果对照 App 当前闸门收尾：先读已确认发布的证明，投影滞后或证明无法解析时再读 `reviews` 行——过闸 `success`、未过闸 `failure`；分数不可读时与同 head 自身轮次一样 fail closed；degraded 发布按其自身提示收为 `failure`；已确认发布但负载读不出审查时同样 fail closed。闸门**读不出来**（闸门行损坏或读取失败）时不做任何收尾，交给 reconciler；webhook 拒绝车道会读取 App 的真实闸门（仍为零凭据、零 GitHub 调用），因此已确认通过的 head 不会被延迟成 `failure`。只有毫无可继承证据（既无可读证明也无可读审查）时才回落 `neutral`。证明**读不出来**时不做任何收尾——留给 recovery 车道；读不到的证据绝不猜测成判定。`prepared` 日志行仍只是把投递交给 recovery，不代表审查已可见。已知缺口（接受的残留）：webhook 为不带 SHA 的 mention 注入 attach 身份的这条路径未被端到端覆盖。
- 为已开始但未完成结算的 review handoff 添加部分索引，每 15 分钟的 route reconcile 查找未完成结算时不再扫描整张投递历史表。
- **补记 harness 4.8.2 合入后的 sandbox image-inputs 指纹**：`#346` 合入时 main 已包含 `#347` comment-cleanup 的镜像输入变更，但合并结果保留了合入前的 `# image-inputs:` 哈希。当前树的指纹是 `79603ea40080b0644d37e71929b630d6`。刷新该标记后，镜像重建门禁可通过，`wrangler deploy` 也会看到 harness 4.8.2 的 runner 输入。
- **补记 omp 19.0.1 合入后的 sandbox image-inputs 指纹**：`#333` 合入时 main 已包含 review-budget 的镜像输入变更，但合并结果保留了合入前的 `# image-inputs:` 哈希。当前树的指纹是 `4a561c8ff56113083dd6f9b3636b41e1`。刷新该标记后，镜像重建门禁可通过，`wrangler deploy` 也会看到 omp 19.0.1 的 runner 输入。
- **行内评论恢复不再停在永远读不回来的批次上。** 已 apply 的发布若其远端行内评论批次始终无法发现，就会永久留在候选集里，占据每次扫描的最旧位置；一旦这类行填满有界选择，更新的批次就永远选不到。现在每次失败的回读都会持久计数在该发布行上（`review_publications` 新增发现计数与不可解析列），达到既有的五次恢复上限时该批次带着最后一次回读观察到的原因（缺少标记、评论已消失、回读范围不可用、id 无法落库，或预算拒绝导致请求未发出）离开候选集，而行、计数与原因都保留供运维查看。恢复通道只报告一次这次停止，选择顺序仍在可解析的批次内保持最旧优先。
- 发现回读现在会给出各自的失败原因（`marker-missing` / `ambiguous` / `comment-gone` / `readback-scope` / `capture-failed`），不再把所有未命中都归为“什么都没抓到”，因此记录的原因是观察结果而非猜测。
- **付费回执丢失不再永久占用容量。** 付费审查步骤已发出但回执一直未到的时候，该次审查会正确地保持 `launched` 且不记录结果——付费子进程可能仍在运行——但此后没有任何机制推进该行：容量槽一直占用，Check 也始终不结束。现在由一个有界的 deadline 后宽限窗口在到期后把该行判定为终止的回执丢失（`review.paid.reply_lost`），释放容量槽并让 Check 报告失败。宽限是运维配置 `review.lostReply.settle_ms`（缺行默认 15 分钟，范围 3–60 分钟），每轮定时巡检读取一次；窗口锚定在该次审查自身的 deadline——付费子进程被终止的时刻——加上宽限，因此不会把仍在运行的付费子进程判定为丢失。只有 launch 行仍是选取时的 `launched` 形态才会写入失败记录：期间已终态化的行其可发布结果不受影响。该巡检为至少一次语义，失败行以 attempt 为键，第二次巡检不会重复写入。
- 为 `pull_requests` ledger 的终态行按最后活动时间添加部分索引，每 15 分钟的保留期清理直接定位过期的 `closed` / `merged` 行，不再每次扫描整张 ledger。
- **线程冷启动恢复：** 生命周期请求下限计入线程所属 App 配对的凭据探测与令牌签发，确保发布和线程使用不同 App 配对时仍有恢复余量。现有默认预算保持不变。
- **恢复通道余量：** 拒绝发布请求配额与线程操作配额之和超过整轮请求数的生命周期预算，为线程通道保留准入余量。已存储的无效组合回退默认值，诊断仅包含键名。
- **恢复请求预算：** 拒绝不足以处理冷启动恢复行的预算。Admin → Runtime 与 API 共用从 reconciler 预检估算推导的请求下限；现有默认值不变。
- **恢复超时预算：** reconciler 单请求超时复用现有 Check 终态更新的 500 毫秒下限，整轮预算下限按最少请求数推导。Admin → Runtime 拒绝更小值，已存无效值安全回退至不变的默认值。
- **从应用设置中移除「认领安装」流程。** 该操作原本用于预先记录 GitHub App 安装所属的 target，因为 GitHub 的 Setup 重定向不携带 `state`。但创建 App 的 manifest 从未设置 `setup_url`，这条重定向根本不会发生，认领也从未被消费。按钮、其路由、`/bot/setup` 回调、`install_claims` 表（迁移 `0081_drop_install_claims`）以及应用设置中的认领文案均已删除；未绑定的共享 bot 现在与自有 bot 一样显示普通安装链接，在 GitHub 上安装后由 `installation.created` webhook 记录安装。
- **「绑定到本目标」改为直接绑定。** 待绑定安装的操作直接 upsert `bot_installations`——即 webhook 自己那套冲突容忍的 upsert——而不再先创建再消费一条认领，因此绑定不再依赖一张其余无人读取的表。
- **`default` 档 review 获得更多 runner 墙钟时间。** 单个 review 席位的计价从 150 s 提高到 220 s，因此按 diff 大小推导的请求下限在 `default` 档由 360 000 ms 升至 500 000 ms（`quick` 由 210 000 升至 280 000；`deep` 仍被 646 000 ms 上限钳制）。旧价格把两席 `default` 下限压在 360 s——高于实测 p50 的 305 s、但低于 p90 的 509 s，因此会切进普通轮次中最慢的十分之一；实际观测到的失败更极端：同一个 head 曾在 362 s 被停止、又在同一预算内通过。各档上限、整轮预算与预留账本均未改动。
- **共享 App 的读取按调用方工作区限定。** 使用但不拥有共享 App 的工作区，在 bot 页面不再看到该 App 的安装、提供方密钥、模型链或自定义提供方；其 webhook 投递记录（列表、仓库与事件筛选项、投递摘要）只包含该工作区存在有效 target 的仓库；App 列表的健康状态列使用同样限定后的摘要。
- **共享 bot 的安装只归属一个工作区。** 共享 bot 的安装现在只绑定到其管理员用自己的 GitHub 令牌证明管理该安装账号的工作区；仓库遍历和创建 target 只读取绑定到调用方工作区的安装，绑定会拒绝已绑定到其他活跃工作区的安装，一个租户不再能列出、认领或绑定其他租户的仓库。升级时已有的共享 bot 安装一律处于未绑定状态：管理员需用管理该安装账号的 GitHub 账号逐个重新绑定（应用 → 该 App → 已安装 → 等待绑定），其仓库才会出现在“添加仓库”中。每个安装只绑定一个工作区；绑定后它不再出现在其他工作区的“等待绑定”列表中，其他工作区需要在其管理的账号上另行安装。
- **删除工作区会释放其仓库。** 删除工作区现在会同时停用该工作区的 review target，并由迁移停用此前删除遗留的 target，重新绑定该安装的工作区可以添加这些仓库。
- Runtime 页的「定时失败巡检」卡片在某一项已存巡检设置无效时不再清空全部输入：有效的已存值保持显示，只清空并标出无效字段，提示文案点名该字段并要求填写有效值后保存，而不是提供无法修复坏数据行的「重试」。设置读取整体失败时仍清空全部字段并保留「重试」。
- 为 `review_threads` 添加按存活 finding 与按 publication 的索引，每轮评审的线程关联、绑定、讨论采集、supersede 写入和行批次读取不再扫描整张评论线程历史表。
- 为尚未捕获行评论的 review thread 添加部分索引，并让 line-batch recovery 从这些 thread 出发选择 publication，每 15 分钟的 lifecycle reconcile 不再遍历所有已 applied 的 publication。

### Added

- **运营控制台现在可以设置平台唯一的端到端审查时长上限。** 运行时页面新增卡片，通过既有的 `PATCH /api/runtime` 保存 `review.attempt.duration_cap_ms`（每次接受的保存写入一行系统设置与一条审计记录），说明接受范围 900000–3600000 毫秒（15–60 分钟），超出范围的值会被拒绝并在拒绝信息中点明该范围。卡片始终显示生效值及其来源：已存值显示为已保存值，行缺失则显示 20 分钟的平台默认值——绝不把默认值显示成存储中的值。之后准入的每次尝试都会把该数值冻结进自己的截止时间；已存值无法读取时不准入任何审查，而不是凭空发明一个上限。
- **运营控制台新增审查时长分布报告，为时长上限的选择提供依据。** 运行时页面的只读报告会说明其 30 天窗口与样本量，给出端到端时长以及三个互不重叠阶段（队列等待、执行、发布或恢复）的 p50 / p90 / 最大值，并以五个独立计数说明哪些尝试未计入百分位——只有结算时点已写入、且该次结算把发布义务记为已解除的尝试才进入百分位——尝试若有冻结的 Check，还须该 Check 不晚于该时点得出结论——因此被排除的一律注明原因：结算时 Check 未被证明关闭、没有结算记录、没有可测量的边界（缺 launch 行、没有持久结果、缺队列时间戳或边界乱序）、从未结算，或在 prepare 之前就终止的创建拒绝。空窗口显示为空样本，绝不显示为 0。输入候选上限后，报告会给出会被排除的已观测尝试数量、占比，以及首个越过上限的阶段；报告同时说明被上限终止的尝试即为最终状态，且被终止的付费审查是否计费仍无定论。卡片还会在计数旁说明被排除的失败形状（付费步骤失败且没有产出持久结果的 launch 行），以及「样本可测是因为结算把发布义务记为已解除」，投递幂等性不属于该区间。队列发送时间戳现在会在准入时复制到尝试的交接行，成功尝试也会记录其发布结算，因此第三个阶段的起点与终点都来自尝试自身的持久事实。
- **运维控制台可写审查路由开关**：`review.route.workflow` 现在可从运行时设置页写入。存储层只接受精确字符串 `on` 与 `off`（其他输入一律拒绝且不改动已存储行），在审计行记录操作者与先前值，并以闸门自身的回读结果作为 `effective` 返回。卡片同时展示存储行与闸门回答，因此读取路径拒绝的手工值显示为 `off — untrusted` 并附原始值，保存即可修复。
- 新增 `SECURITY_MODEL.md`：平台威胁模型（组件、信任边界、入口、关键资产、攻击者画像、现有控制与范围外风险），供安全审查与代码扫描使用。

## [1.0.2] - 2026-11-19

### Changed

- 应用设置不再等待模型编辑器词表；独立加载需登录的版本化提供方目录，并在保留错误优先级的前提下并发读取设置。
- **定时故障巡检：** 平台操作员无需重新部署，即可调整告警阈值、窗口和超时、Webhook 保留期及邀请过期批量；原有默认值不变。
- 减少工作区 API 鉴权的数据库往返，并并行读取仪表盘首屏所需的独立数据。

### Fixed

- **Check 恢复**不再饿死已修复的 App：挂起 Check 的重新启用扫描改为从持久化轮转游标（migration `0077_check_reenable_cursor`）续扫，凭证未变或仍暂停的 pair 不再占住有界批次，任意规模积压之后的已修复 pair 都会在一轮轮转内被扫到。
- 在准入延迟重试前还原评论触发的 claim，避免容量或并发门禁导致 review 被静默丢弃；outbox 重发或过期处理等待预计重投时刻及恢复窗口结束后再介入。
- 使用索引查询选择仪表盘 App 投递健康状态，避免扫描历史投递记录，并保留结果优先级和同秒排序语义。
- 维护窗口内最后一次投递的失败记录无法保存时，不再确认消息，让队列执行失败处理及死信路由，避免审查任务静默丢失。
- 为仓库路由测试夹具设置固定的安装时间戳，避免排序因跨越毫秒边界而不稳定。
- 为挂起的生命周期恢复扫描增加持久化精确 App pair 游标，避免不可用 App 阻塞已修复 App 的恢复；跨两条恢复通道按 pair 限制批次，保留身份验证所需的全部挂起原因。
- 修复供应商模型同步对话框关闭后保留旧预览和提示的问题；重新打开后须成功获取新预览才能确认，已关闭对话框的延迟响应不会启用确认。
- 同步写入期间保持对话框打开，确保失败提示不会丢失；获取预览期间仍可关闭对话框。
- 修复供应商验证和模型发现请求在重定向时向其他源转发凭据的问题；保留同源重定向，并沿用原始超时预算和有限跳转次数。
- 修复 SPA 会话过期后浏览器请求返回不透明重定向时未跳转登录的问题，并仅在 HTTP 状态成功时提示设置已保存。
- 为 Webhook 保留期筛选和按操作类型的告警去重查询添加索引，减少定时清理时的扫描开销。

## [1.0.1] - 2026-11-19

### Changed

- **仓库页改为按最近审查倒序的表格，并带「待安装」筛选**：工作区仓库以行呈现——名称、App、状态、最近审查——最近审查在前；分段控件统计仍待安装的行，便于运营者只看这些。添加仓库改为三步流程；已安装名册重新列出每个 installation 的账号、ID、最近同步与状态；模型链编辑器的行操作靠右对齐，席位行更紧凑。
- **投递页先显示加载态，而不是先报空**：首次读取进行中时显示自己的加载面，不再先渲染「没有投递」再替换。

### Added

- **provider 目录自动刷新，门禁红了就不发布**：每日 workflow 从声明的输入重建 `scripts/provider-catalog/generated/`，在 `scripts/provider-catalog/README.md` 里声明目录契约（表格首列即受版本控制的文件清单），推送前先跑 typecheck 与全量测试——非零退出即中止，不提交、不推送、不开 PR。覆盖项放在 `inputs/overrides.json`，让上游数据比 live API 更旧或更差的桶保留精选条目。
- **harness 4.7.3 与 omp 18.22.2**：engine/CLI 的 pin、镜像的 `HARNESS_VERSION`/`harnessRef` 锚点与所有 lockfile 作为一次发布整体移动；新增指纹门禁（`scripts/check-image-inputs.ts`），镜像输入变了却没有移动标记行时失败——正是这个缺口让部署的 Worker 继续使用过期 runner。

### Fixed

- **仓库显示真实安装状态，控制台会说明某项升级无事可做**：`repo-backfill` 为每个仓库重建了一个 target，但把 `repo_id` 写成 `NULL`，而 dashboard 把这种状态读作「待安装」——于是有完整审查历史的仓库被列成未安装。新增第四项运营升级 `repo-id-claim`：从 bot 的 live installation 认领数字 id，不创建、不退休、不重指任何 target；当同一仓库被两个 live target 同时命名时拒绝认领，并遍历所有 live installation 而不是只看最旧的一个。预检全零的升级卡片改为折叠，头部直接写「无需升级」，不再显示一个禁用的按钮。

## [1.0.0] - 2026-11-18

### Changed

- **应用详情的凭据面板改为「投递状态」标签页**：投递日志从应用设置移出，独立成页，以表格呈现仓库、投递类型、时间、结果，以及被拒绝时的原因。原因取自分类器自身的说明并入库（新增可空列 `webhook_deliveries.reason`），因此 `rejected` 行不再只有「401」。该标签页支持按仓库、时间范围、投递类型筛选，并在服务端分页：`GET …/api/apps/:appId/deliveries` 接收 `repo` / `since` / `type` / `offset`，返回当前页、匹配总数，以及该 App 未经收窄的筛选项集合。参数格式错误返回 400；格式正确但没有匹配则为空页。
- **应用详情不再反向链接到仓库页**：无论是没有仓库还是拥有多个仓库，页面只陈述事实，不再给出「仓库」链接。
- **omp SDK 升至 18.22.2、harness engine 升至 4.7.3（根、runner 与审查镜像）**：根 manifest 的 `@oh-my-pi/pi-coding-agent` pin 从 `18.18.6` 升到 `18.22.2`，`packages/runner` 从 `18.18.1` 升到 `18.22.2`，engine pin 从 `^4.7.0`/`4.7.0` 升到 `^4.7.3`/`4.7.3`；两个 lock 均重新生成。镜像的 harness pin 一并向 4.7.3 移动——`HARNESS_VERSION`/`harnessRef`（tag v4.7.3）、全局安装的 `@mstar-harness/cli` 4.7.0 → 4.7.3 及其 lock、以及 Dockerfile 克隆 ref——使容器与 Worker 的 engine 运行同一 harness 版本。runner 适配 SDK 新的 run 生命周期：`agent_end` 现在只在整轮再无可恢复工作时发一次，而 run 仍在继续时停下的模型循环改发 `agent_pause`。deep parent turn 从 `agent_pause` 读取暂停（仅当该暂停指向外部工作时才等待恢复），不再读非终态 `agent_end`，因此被挂起的 deep review 仍会被等待，而不会被当作已停止的轮次发布。重新生成的提供方目录跟随 omp 自身注册表，即对 omp 现状的实测。
- **镜像重建门禁改为记录指纹，而非要求写注释**：`sandbox-image/Dockerfile` 原本有 51 行 `# rebuild:` 散文，每行的唯一作用是改变文件字节，好让 `wrangler` 重新哈希。现在一行 `# image-inputs:` 对全部被复制源与 container block 取哈希，修复方式就是 `bun scripts/check-image-inputs.ts --base origin/main --write`。指纹过期即检查失败；那些散文已删除。
- **Command Code 的模型列表改为直接实测厂商端点**：omp 18.22.2 自带注册表在主 bucket 上比 18.18.6 离实际更远，因此 `scripts/provider-catalog/inputs/overrides.json` 记录端点自己的清单，由提取脚本最后应用、整体替换每个协议 bucket。目录现为 92 个 chat-completions id、12 个 anthropic-messages id、78 个 responses id——即线上 API 的确切词汇，两种书写形式均逐字保留。该覆盖是数据而非手工改动：`bun run provider:catalog` 每次都会重新应用，`fetched` 日期标明上次重新测量的时间。
- **harness 升至 4.6.2（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.6.2`，`packages/runner` 的精确 pin 改为 `4.6.2`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `e276cdac15a9bc5f91c8d6bea3c1f26895960a0c`，tag `v4.6.2`）与 Dockerfile 克隆 ref 一并向 4.6.2 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。4.6.2 将 DSH corridor 提升到 0.2.2-rc.3，把 `milestone.assign` 的授权改为按 seat 与 revision CAS 而非 session，收口 2026-11-14 iteration 残留的 engine/CLI/coordination 问题，并升级若干 DSH/OpenCode/开发依赖，同时完成 monorepo 版本对齐。本仓库已声明的语料布局，以及所消费的 review/seat 契约，不因这次 pin 升级而改变。
- **harness 升至 4.7.0（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.7.0`，`packages/runner` 的精确 pin 改为 `4.7.0`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `cb14eb364c339c07318b4d2ae7ce25f004adb45c`，tag `v4.7.0`）与 Dockerfile 克隆 ref 一并向 4.7.0 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。4.7.0 在 dsh 插件与 host skills 中对 rc.3 Agent Teams 表面做门控与描述，无兼容垫片地移除 `spawn_teammate` 与 roster 时代的 Team carrier，并将 host-detect 词汇收窄到 rc.3 的 dsh 通道（`subagent`、`team_task_create`），同时完成 monorepo 版本对齐。本仓库已声明的语料布局，以及所消费的 review/seat 契约，不因这次 pin 升级而改变。
- **provider-catalog 脚本现在自述其布局**：`scripts/provider-catalog/` 分为 `inputs/`（唯一由人或外部服务写入的目录——带日期的 models.dev 快照与手工实测的 `overrides.json`）、`generated/`（由 `extract-omp-snapshot.ts` 从已安装 SDK 重建）、`lib/`（无文件系统访问的纯函数）；根目录只保留可执行步骤，一动词一文件。`scripts/provider-catalog/README.md` 即契约：每个文件一行，说明由谁产出、何时变化、被谁读取，并附流水线顺序与覆盖/快照规则。该目录没有任何文件被 gitignore——`generated/omp-provider-verify.json` 被 Worker 导入，因此"可重建"不等于"可丢弃"；并有测试将 README 表格与 `git ls-files` 对比，使二者不会漂移（带日期的快照按名称族比较，因此一次刷新的改名不会让契约变红）。
- **provider catalog 现在每日自动刷新，并收敛为单个待审 PR**：新的定时工作流（`refresh-catalog.yml`，UTC 04:17）经 `scripts/provider-catalog/fetch-models-dev.ts` 重新抓取 models.dev 目录——该脚本把上游按 id 索引的 `models` 映射转换成生成器读取的裁剪快照，与已提交快照字节一致时不写任何文件，并清理更旧的日期快照——然后重新生成两个契约模块。生成器不再硬编码快照日期，改为读取最新的日期快照，因此刷新是一次纯数据提交而非代码修改。当 omp SDK 或 harness engine 有新版本时，同一次运行会同步全部 pin 面（两个 manifest、`HARNESS_VERSION`/`harnessRef`、CLI pin 与 Dockerfile），并在 PR 中说明。PR 固定落在 `chore/catalog-refresh` 分支，首次创建、后续就地更新；正文列出本次重新生成删除的全部 provider 与模型 id——引用已消失 id 的 chain 会在请求时失败，因此这份清单正是评审需要它的原因。只有通过才会发布 PR：类型检查与整套测试都在发布之前运行，失败的一轮不提交、不推送，也不改动已存在的 PR——失败的 Actions 运行本身就是信号。不会自动合并，也不会推送到 `main`。
- **一个 provider 一行，协议在添加时选择**：同时提供多种 API 协议的 provider 不再拆成多个 provider（「Command Code」「Command Code — anthropic-messages」……），而是以自己的名称显示一行，并在添加表单里把协议作为可选项；选中某个协议会把 base URL 指向该协议的端点，保存的声明携带该协议的模型列表。只提供一种协议的 provider 外观与行为完全不变。一个 App 对某个 provider 仍然只使用一种协议；已存在的声明保持它保存时的协议——要换协议需先移除再重新添加，密钥也会随声明一起移除。
- **此前没有尺寸的 provider 现在会预填模型尺寸**：Command Code、OpenCode Go、ZenMux、DeepInfra 现在带有目录中其每个模型的上下文窗口与最大输出数字，模型对话框会预填这些字段，无需手输即可保存。目录未收录尺寸的模型仍会要求填写；指向自有端点的声明继续使用你填写的值，不会借用厂商数字。
- **已经配置好的 provider 照常工作**：保存在旧的分协议名称下的声明仍会以 provider 的真实名称列出，显示匹配协议的模型列表，并获得同样的预填尺寸；其存储的端点、协议与密钥均不受影响。
- **仪表盘默认打开仓库页。** `/dashboard` 与已退役的 `/dashboard/apps` 拼写都会重定向到 `/dashboard/<workspaceRef>/repos`（登录落地页、运营者落地页与创建后的落地页同步跟随），单个仓库位于 `/dashboard/<workspaceRef>/repos/<targetId>`，侧栏品牌链接也指向同一页。总览页不再只有标题：页头新增一行说明——评审配置在各仓库页里，洞察与拉取请求由整个工作区共享——并展示三个由现有列表直接算出的数字：仓库数、待安装数、最近一次评审时间。
- **失去安装的仓库仍显示名字。** `repo_id` 为 NULL 但仍带 `repo_owner`/`repo_name` 的目标现在渲染 `owner/name`（详情页标题同样），只有完全没有仓库标识的目标才回落到破折号与待安装文案；待安装徽章仍以 `repo_id` 判定。
- **仓库页改用表格呈现，添加仓库变为三步流程。** 侧边栏的「仓库」条目恢复了图标。仓库列表采用与应用列表一致的表格用词——名称单元格下附绑定的应用、状态徽章、评审总数、近 7 天评审数与最近评审——按评审时间倒序排列、从未评审的排最后，因此刷新后顺序不变。指标带改为展示评审量，不再重复行内徽章。「待安装」变成带计数的筛选而不是指标。应用表格去掉末尾的「详情」列：整行即入口。添加仓库对话框先问仓库属于哪个应用（即使只有一个也必选），展示该应用的在线安装（没有安装时给出 GitHub 安装链接与重新检查），并且只有输入后才搜索仓库——不会提供只可能被拒绝的选项，因此同一应用下已被其他工作区评审的仓库显示为「已被占用」而不是等提交后才失败。仓库列表也不再被次要的应用列表读取失败拖垮：面板降级提示，页面继续渲染。评审配置标签注明该仓库绑定的应用，并说明改绑应用已在计划中。
- **App 归属的 schema 改用评审机器人（bot）词汇**：`github_apps` 改名为 `review_bots`，它拥有的表加上 `bot_` 前缀（`bot_installations`、`bot_workspaces`、`bot_provider_keys`、`bot_model_config`、`bot_model_roles`、`bot_model_chains`、`bot_model_chain_seats`、`bot_custom_providers`、`bot_custom_provider_keys`、`bot_provider_models`），所有记录“由哪个机器人执行”的表上的 `app_id` 列改名为 `bot_id`；三个仍带 App 字样的索引重建为 `idx_reviews_bot_id`、`idx_webhook_deliveries_bot_created`、`idx_pull_requests_bot_pr`。行为没有任何变化：没有重写任何行，也没有重建任何表；加密 AAD 字符串与公开路径保持原拼写，因此已存储的凭据与 webhook URL 仍然有效；`app_owner_allowlist` 保留原有表名与列名。
- **部署重放跟随改名**：每次部署都会重放的 App 归属修复从历史迁移 `migrations/0027_workspace_backfill.sql` 移到 `scripts/workspace-backfill.sql`，改用 `review_bots` / `bot_workspaces` 表达；`0027` 仍在迁移链中按原位置为全新数据库执行，零孤儿门禁的修复提示指向新文件。
- **评审配置改由工作区拥有的评审 target 承载**：bot 只是执行身份——GitHub App 凭据、模型链、沙箱镜像与安装；新增的 `review_targets` 行拥有触发模式、评审深度、Check 门禁、owner 白名单与业务暂停。迁移为每个已有的 bot 建立且只建立一个 target，复制其配置、工作区与软删除标记，因此产品行为不变：同样的列表、同样的详情页、同样的取值、同样的评审结果，webhook 路径仍以 bot id 为准。bot 行保留一个“运维暂停”，并在迁移中重置为解除，因此实际暂停仍等于原来的标志，设置页的恢复不会被旧标志的副本挡住。owner 白名单迁到 target（`target_owner_allowlist`），旧的 per-App 表删除；`reviews` 与 `pull_requests` 新增可空的 `target_id`，PR 账本的唯一键从 bot 的 `(owner, repo, pr_number)` 改为 target 的。排队中的评论触发 claim 被改写为新的作业形状——`botRef` 加 `targetId`，不再有 `appRef`——因为 sweep 是原样重发存储的 JSON。每一步都有守卫：bot 没有工作区行、target 数不等于 1、评审或账本行未被归属、改写后的 claim 没有 target，都会让迁移失败，而不是跳过该行。

### Fixed

- **`mstar-inspector review` 检查不再在评审真正开始前声称正在运行**：webhook 被接受时即创建 `queued` 状态的运行，评审自身开始时才将其提升为 `in_progress`，并写入一行点名该提交的摘要——因此只读取运行名称与状态的 PR 检查列表与合并框，在等待前一轮评审期间显示的是排队状态，而不是看起来卡住的 `in_progress`。提升受配置的检查更新预算约束（不是 begin 钩子的 2 秒），提升失败只记一条告警，评审照常运行。被占位拒绝时的重标注仍只改写摘要——此时运行本就已是 `queued`，因此保持真实。
- **既无目录尺寸也无需手填尺寸的模型现在可以保存**：当模型目录和表单都没有给出上下文窗口或最大 token 数时，模型对话框此前会拒绝保存；指向自有端点的声明本就不会借用厂商数字，因此目录未收录尺寸的模型无从保存。现在保存会成功：该模型按未声明存储，运行时使用自身默认值。目录有值仍然预填并标注来源快照，已填写的尺寸仍必须是正整数，因此输错依然会被指出而不是被存下。
- **模型提供方卡片上的模型数量现在反映 App 实际能运行的模型**：数量与模型 id 列表都以已存储的声明为准，这也正是「编辑模型」对话框的初始数据来源。目录快照中按协议划分的词表仅在该 App 尚未声明该 provider 时作为预填，且这种情况下会标注为「目录词表」，不再冒充 App 自己的列表。在此之前，一份既过时、id 拼写又属旧方言的快照，会让实际提供 104 个模型的 provider 显示为 50 个（`I-000644`）。
- **已声明的 provider 可以从其自身端点同步模型列表**：卡片上的「同步模型」会向该声明的 `/models` 地址询问它当前提供的词表，先展示替换结果（保留多少个已存 id、新增多少、移除多少），然后才替换已存储的列表。密钥是可选的：多个模板 provider 会无鉴权地公开其目录，因此密钥池中有密钥就带上，没有则以无鉴权方式请求。id 按原样存储（不添加也不剥离前缀：同一厂商在 chat 端点用 `org/Model`、在 messages 端点用裸 id），只有 provider 自身声明的 `supported_endpoints` 表明该声明协议无法访问时才会丢弃该 id；provider 报错、返回空列表、端点必须携带密钥、或列表超过 128 条上限，这四种情况都不会改动已存储的列表。
- **模型链的行可以重新排序**：每行都有上移 / 下移按钮，位于链首尾时相应按钮禁用。移动只在未保存的本地数组中交换相邻条目，因此沿用既有的保存流程即可持久化新顺序 — 无需改动路由或表结构 — 且交换后键盘焦点仍停留在该行的控件上（`I-000645`）。
- **没有目录行的提供方不再显得尺寸不可保存**：对厂商目录未收录的每个提供方，模型对话框此前会在「这些数值来自模型目录快照」一行下面显示两个空白尺寸字段，读起来像「目录还没加载」，而不是「本来就没有可加载的」。现在它明确说明该提供方没有目录尺寸、留空即按未声明保存、运行时使用自身默认值。部分填写本来就能原样保存——服务端在任何形状校验之前就跳过未填写的尺寸——两个字段从来都不是保存前置条件；现在用测试按字段逐个固定这一行为。
- **添加密钥对话框会说明实际失败原因**：此前所有非 2xx 响应和所有无法解析的响应体都收敛成同一句「意外的响应」，于是权限问题、已退役的 App、共享机器人与提供方拒绝读起来完全一样。现在先看状态、再看响应体：400 保留提供方自身按原因给出的文案，403 区分共享机器人与非管理员，404/409/429 各自说明原因，500 区分缺少 `DASHBOARD_ENCRYPTION_KEY` 与写库被拒。新增文案都不回显密钥、响应体或状态码。
- **声明取用的目录尺寸现在只看 provider id，不再看 base URL**：同一个提供方可能被三条来源记成三个不同端点（保存的声明、目录行、models.dev），旧的相等性门禁于是让厂商表明明收录了尺寸的模型完全没有上下文窗口和输出上限。模型尺寸属于模型本身，因此改为仅按 id 取用——无论声明指向厂商端点还是自有端点，都拿到该行的数字；目录没有的 id 依旧什么都拿不到。模型对话框按同一规则预填。
- **有一项行为随之放弃**：在自有端点上复用目录 id 的声明，现在会继承该行的尺寸（此前不继承）——需要独立数字的自建部署应改用独立的 provider id。
- **recheck 轮次改为按座位上下文预算拟合，不再整轮跳过**：座位收到的材料现在按 `review.recheck.assignment_max_bytes`（无配置行时默认 65,536 B，范围 8,192–262,144，仍是唯一可调上限）裁剪。此前长寿命 PR 的未决 finding 加讨论一旦超过该预算，每一轮都是 `skipped: budget (config)`，没有任何 finding 被重新评估，已被标记为已修复的 finding 的对话也就永远无法收敛。现在 finding 按轮转顺序装入预算：能装下的行被发送，其余行记为 `budget`（未发送、未尝试）；其中因预算装不下的行保留轮转位置，下一轮优先轮到它们，不会有行被饿死——其他入选行（catalog 无法证明的，或本轮没有捕获到上下文的）照常推进，因此也没有行会长期占住轮转队首。装不下的 finding 位于轮转队首时仍会发送：原始正文按剩余空间限长并标记 `[... body truncated ...]`，自身证据切片尽量保留，行 id、标题、文件路径与行号锚点保持不变——因此超大的队首行是被限长发送而不是被跳过；其后的行本轮装不下则等待下一轮，轮到它成为队首时同样会被救援。唯一服务不了的情况是预算连最小文档都装不下（队首的固定字段加讨论，不含正文与证据切片）：此时本轮不发送、不启动座位、不记录失败，该队首行保持 `budget`，直到调高 `review.recheck.assignment_max_bytes` 或请求本身变小。未发送行的对话线程不会再被提议解决。任何预算都装不下一个目标时仍然不发送、不启动座位、不记录失败，与之前一致。
- **App 详情与用量读取恢复正常。** 两个解析器仍在要求 Worker 已不再发送的字段——设置面上已退役的所有者白名单及其 `owner_overlap` 标记，以及额度区块从未携带的 `quota.month`——导致合法的 staging 负载解析失败，页面落入加载失败态。这两项要求及其供能的无效「停放」渲染已移除；其余校验（包括 blocked 与原因的配对、target_id 规则）在真实漂移时仍然失败。
- **模型链编辑器的操作行锚定在面板右边缘**（`I-000647`）。选择器、「加入模型链」、「保存模型链」与草稿的「放弃」共用一行、靠右并允许换行，因此控件在任何宽度下都不会越过容器边缘，「保存模型链」仍是该行的主操作。
- **席位与其运行的链合并为一行**（`I-000648`）。「席位链」为每个席位渲染一行「身份 + 选择器」，以细分隔线分隔，角色说明文字留在身份一侧；「保存席位链」成为该区块自己的尾部操作，而不再跟在最后一个席位之后。控件行为不变。
- **「投递状态」不再在首页读取尚未返回时声称「没有投递」**（`I-000649`）。表格、空状态与分页区间只在页面数据返回后出现；请求进行中只显示加载中提示。

### Added

- **应用详情的「已安装」标签页会列出该应用的安装。** 每个在线安装占一行——账号、安装 ID、最近同步、状态——使用与仪表盘其余部分相同的表格。表头指标带中的数量统计的是同一份列表，因此两者不会出现分歧；没有任何安装时页面会明确说明，而不是显示空表。安装链接与待绑定入口仍在列表上方。
- **已卸载的安装仍有自己的位置。** 该列表涵盖应用的在线安装；当 GitHub 不再拥有某个安装时，上方的安装区块会说明该安装的审查已停止，而不是让读者从某一行消失去推断。
- **工作区设置卡片以额度显示当月用量，并给出 RP 明细与当月生效的版本。** 额度区块位于已发布审查计数之上：额度为主（保留两位小数，按该 profile 自己的 `rp_per_credit` 换算），下方是整数 RP 对照，再下方是共享机器人 / BYOK 的拆分，以及判定当月的额度版本。达到或超出上限时 used/limit 仍然保留，并由一条横幅说明后果——新审查会被拒绝直到下个 UTC 月，若运营者把工作区调到更大的套餐则会更早恢复——以及已经开始运行的审查仍会完成。`self-hosted` 不显示额度区块：该模式没有上限可报告。
- **现在用一句话说明每个数字读的是哪个计数。** 额度计的是与成员页「尝试次数」同一口径的已开始审查；卡片上的审查计数是已发布的审查。三个计数本质不同，卡片直接说明，而不是把两个外观相近的数字并排放着。
- **运营者获得额度版本页面。** 展示每个版本及其区间（区间终点由下一个版本的起点推导）、判定当月的版本，以及已排定的版本。新版本复制当前数值，发布即追加——既有版本永不被修改。
- **发布前必须先看影响预览。** 创建版本之前，界面必须显示按今日用量、新上限会让多少个在线工作区超出，以及该版本第一个判定的 1 日。任何数值改动都会使预览失效，因此过期的数字无法被发布。这个数字是紧度检查，不是预测：月中发布的版本从次月 1 日起判定。
- **用量账本记录付费来源。** `usage_events.source`（`byok` 或 `shared`）与 RP 价格在同一条语句中写入，卡片上的拆分因此是记录下来的事实，而不是推断。该列出现之前的行保持 NULL 来源：它们计入当月总量，但不计入任何一侧拆分。
- **添加仓库对话框支持搜索筛选。** 安装到「所有仓库」的应用会授予数百个仓库，因此列表现在按 `owner/name` 标签边输入边筛选。未输入时列表最多渲染 40 行并说明仓库总数；输入后展示全部匹配项并给出匹配数，无匹配时在原位说明。

## [1.0.0-rc.4] - 2026-11-14

### Changed

- **harness 升至 4.6.0（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.6.0`，`packages/runner` 的精确 pin 改为 `4.6.0`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `109922bb7d4cae3b87956e7c14576500cdca25cf`，tag `v4.6.0`）与 Dockerfile 克隆 ref 一并向 4.6.0 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。4.6.0 新增 Guard 13/14、`skill-corpus-audit` 审计变体、挂在 QC1 上的 Depth / Spec-Fidelity lens、一轮问完无前置条件的 frontier `clarify`、技能完成标准指引、PR 正文的 Evidence / Merge-danger，以及 audit finding 的 mechanical/judgement 分类。本仓库已声明的语料布局，以及所消费的 review/seat 契约，不因这次 pin 升级而改变。
- **harness 升至 4.6.1（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.6.1`，`packages/runner` 的精确 pin 改为 `4.6.1`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `8ff83b33141b67a353886d5ac18457ba08cc4dd5`，tag `v4.6.1`）与 Dockerfile 克隆 ref 一并向 4.6.1 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。4.6.1 是 harness 内部补丁：dashboard 生成资源重新作为 gitignore 的构建产物、`--adopt` 会脱敏粘贴的凭据、Linear 标签发现失败的恢复指向真正的修复、`plan.bind` 的调用方身份拒绝改为 host-neutral，以及 harness 将 bun 钉到 1.4.4。本仓库已声明的语料布局，以及所消费的 review/seat 契约，不因这次 pin 升级而改变。

### Fixed

- **进行中的保存在读屏下会播报，而不只是一个转圈图标**：设置页与运营卡片保存时，live region 会告知读屏用户「保存中」。成功与失败的播报保持不变。
- **consumer 测试套件不再共用一个可变 harness**：每个测试文件持有自己的记录器，一个套件的清理不会再抹掉另一个套件的证据，模块加载变慢也不会再把断言变成 `undefined is not a function`。仅测试改动，运行时行为不变。
- **排队中的 Check 会说明自己在排队，被拒的投递几分钟内重试。** 同一 PR 已有 review 在跑时，新 commit 的投递会被 per-PR 闸门拒绝并重试；它的 Check 在 webhook 阶段就已 attach，此前整个退避期都只显示一个 `in_progress`（staging 实测：某次 run 的 49 分钟里有 41 分钟在排队）。现在它会写明「Queued —— 该 PR 正在执行的 review（head <sha7>）占着名额；本 commit 等它结束后开始」，status 保持不变；退避链改为以短档收尾 —— quick/default 60 s → 300 s → 300 s → 900 s → 900 s，`deep` 90 s → 480 s → 300 s → 900 s → 900 s —— 累计和仍覆盖 in-flight 锁。最坏排队等待从单档长延迟造成的 35 分钟降到最多 15 分钟，典型 ≤5 分钟（旧 review 一释放锁，下一次 retry 就能接上）；队列重试预算随档数一起提高，最后一档仍以干净 ack 结束而非进入 DLQ。
- **仪表盘文档如实声明自己的语言**：`zh_CN` 工作区外壳现在声明 `<html lang="zh-CN">` 并输出本地化的页面 `<title>`，不再把中文界面标记为英文，读屏软件因此用对发音引擎，浏览器标签也能区分页面（WCAG 3.1.1、2.4.2）。
- **侧栏成为导航地标，外壳提供跳转链接**：左侧导航现在是一个带名称的 `navigation` 区域，第一个可聚焦控件直接把焦点送到页面内容。
- **客户端导航会播报自己**：在应用、成员、设置之间切换会更新文档标题并把焦点移入内容区域，键盘与读屏用户因此知道页面已经变化。

## [1.0.0-rc.3] - 2026-11-13

### Changed

- **harness 升至 4.5.3（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.5.3`，`packages/runner` 的精确 pin 改为 `4.5.3`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `bc33a78c6d4fbc079c3e954833ae0bdc93a1ac3c`，tag `v4.5.3`）与 Dockerfile 克隆 ref 一并向 4.5.3 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。4.5.3 是文档、打包与 harness 内部修复（accepted-limits ADR 落地且行为不变；release prep 改为打包已构建的 CLI/OpenCode dist；删除 consumer-manifest digest 门禁与 advisory artifact-byte 比对；`calibrate` 缺失产物错误改走 artifact helper）。本仓库已声明的语料布局，以及所消费的 review/seat 契约，不因这次 pin 升级而改变。
- **模型尺寸来自目录，不再靠手工填写**：模型选择器会用提供方目录快照预填每个模型的上下文窗口与最大 token 数。操作者未改动的值会标注其快照来源，且不会作为覆盖写回；只有目录未收录的模型仍需填写这两项。若某项尺寸全部来自目录，保存时不会存储该覆盖字段。
- **尺寸文案改为说明影响，而不是免责声明**：必填说明现在讲清这两个数值的作用（上下文何时被压缩、单次回复最长能跑多久），未完整声明的提示则点名缺失项与下一步。两个语言里都不再出现「我们不会猜测」。
- **沙箱镜像不再声明 provider 或模型**：镜像 registry 只剩构建输入。每次审查的 `models.yml` 由 App 自己的 provider 声明合成，内置 provider 由运行时自身的目录解析。此前被当作产品能力塞进去的测试夹具已删除；App 的模型链必须写明它实际配置过的 provider。
- **仍写着 `ark-plan` 的模型链会直接给出下一步**：失败信息变为「the ark-plan provider was removed — point the chain at a provider the runtime serves」，不再是笼统的「没有配置 key」。上一版本写在别名下的模型校验证据仍按 `ark` 池读出，设置页的模型列表不会静默清空。不做数据改写：运行时不再为该前缀声明 provider，选择器必须改为运行时目录里存在、且已配置 key 的内置 provider，或你自己的声明（步骤见 `docs/deploy.md`）。

### Fixed

- **增量审查不再吸收基线分支合入的提交**：仅当 compare 闸门回答 `ahead`、区间内没有 merge commit 且提交列表完整时，本轮才以先前已审查的 head 作为增量基线。此前，把基线分支合入自身的 PR 分支（"update branch"）会把基线分支的整批改动当作本 PR 的"上次审查以来的工作"交给审查席位，从而报告本 PR 从未改动的代码（PR #268 的实际观测：`fb75d4d...1352814` 回答 `ahead`、含 1 个 merge、62 个文件，全部来自另一个已单独合并的 PR，而 #268 只改了 9 个文件）。现在这类轮次改为审查完整 PR diff，并记录一条 `increment_status: "ahead-merge"`；exit 0 但回答不是闸门 JSON 时记录 `increment_status: "unusable"`。

## [1.0.0-rc.2] - 2026-11-13

### Fixed

- **安装列表重新与 GitHub 一致。** `installation.deleted` 投递不再被丢弃，而是把该安装标记为已移除，App 设置的已安装列表随即不再展示它；之后重新安装会再次出现。投递丢失的情况由既有的 GitHub 元数据刷新修复——它现在会同时按 GitHub 的安装列表校正本地记录。
- **已配置的提供方都可以再添加密钥**：应用设置里的「添加密钥」不再拒绝 `template` 层或自定义提供方——密钥会按该提供方自己的声明（声明的 base URL、协议与模型 id）验证并追加到同一个密钥池，因此只有一个密钥的提供方不必重新声明就能存第二把。App 从未声明的提供方仍会被拒绝，并在提示中指名该提供方。
- **模型详情在模型选择器中折叠起来**：对话框默认只显示搜索框、模型列表与保存控件；「编辑模型详情」控件展开后显示一个模型选择器与该模型的字段，因此勾选多个模型不再让对话框被空表单行填满。为某个模型填写的内容在切换到另一个模型后仍然保留。
- **混合协议的提供方在选择器中可以区分**：按协议拆成多行的提供方（例如 OpenCode Go、Command Code、ZenMux）现在会在每一行的标签中带上协议，不再出现完全相同的条目。
- **已处理的问题重新能够关闭对应的 GitHub 讨论**：本应用自己发布的发现报告不再占用复核模型的讨论预算，因此根评论就是该报告的讨论不会仅因包含它就标记为截断——只有一条人类回复的讨论仍然可以解析。人类评论照常计入，伪装成机器人标记的回复也照旧可见。
- **评论在 GitHub 重新定位后仍可识别**：当评论上方的代码移动、GitHub 在偏移后的行上保持该讨论有效时，仍可通过最初发布所在的行把它识别为我们自己的讨论。已过期的讨论、指向其他文件的讨论，以及原始行不一致的讨论仍然无法识别。

### Changed

- **保存反馈移到按钮上**：设置保存现在在用户正在看的位置给出反馈——保存按钮在写入进行中显示旋转指示、成功后显示对勾（约两秒后恢复为普通标签）、失败时显示警告图标——不再让整宽的「更改已保存。」提示框一直留在卡片上直到下次导航。成功文案保留为实时区域播报的辅助文本；保存失败时，可读的持久错误提示与按钮的错误面同时保留。仍走操作结果通道的成功提示现在会在约三秒后自动消失；警告与错误会保留到被下一条操作结果替换。
- **生产改为通过 Workers Routes 提供服务。** 生产 Worker 不再持有 `inspector.mstar.page` 的 Custom Domain，改为在 `mstar.page` zone 上回答五条 pattern（`inspector.mstar.page/dashboard*`、`inspector.mstar.page/_internal_admin*`、`inspector.mstar.page/webhook/*`、`inspector.mstar.page/healthz`、`inspector.mstar.page/app-assets/*`），把 hostname 根路径让给营销站。该 hostname 现在需要一条自己的 proxied DNS 记录——routes 不会创建它。
- **SPA 打包产物移到 `/app-assets/`。** 构建输出到 `dist/spa/app-assets/`，`/assets/*` 与 `/index.html` 在本 hostname 上归营销站。

## [1.0.0-rc.1] - 2026-11-13

### Added

- **应用设置中的单 key 用量操作**：每一行已存储的模型提供方密钥新增「用量」操作，用该密钥请求提供方自己的配额端点，并在一个对话框中同时回答两件事——该密钥是否仍被接受，以及额度还剩多少：窗口型的剩余占比与重置时间，或账户级余额（标记为共享，避免多把 key 共用同一额度池时被误读为各自独立的额度）。覆盖范围限定在配额端点接受纯 API Key 的提供方：Command Code、OpenCode Go、Z.AI/智谱、MiniMax token plan、ClinePass、Synthetic、Umans、Charm Hyper、Kimi for coding，以及 Cursor（仅其 API Key 用量路由）。仅支持 OAuth 的用量面不在覆盖范围内，不显示用量操作——Cursor 的 OAuth 用量面同样如此；没有配额端点的提供方也不显示。对话框在打开时探测，其「刷新」控件会再次请求提供方——不做缓存，每次查看反映的都是该时刻密钥的状态。
- **应用详情页（应用设置/洞察双 Tab）**：`/dashboard/apps/:slug` 由身份头部（slug、状态、创建者）与双 Tab 外壳构成——原设置内容成为「应用设置」Tab，新增「洞察」Tab 呈现按 App 的洞察视图；旧 `.../settings` URL 保留为设置 Tab 的深链接，应用列表行点击改为进入详情路由。
- **按 App 洞察 API**：`GET /dashboard/api/apps/:slug/insights/summary` 提供限定单个 App 的完整洞察聚合（成员可见，数据面限创建者/管理员）；跨 App 的全局端点退役，无兼容垫片，直接返回 404，SPA 独立的全局洞察页也随之退役——洞察现位于应用详情页。
- **非管理者身份面收窄**：非创建者/管理员的一般成员仅收到身份面载荷（公开档案 + 创建时间、`can_manage: false`）——运维数据与设置载荷仍仅管理者可见，「洞察」Tab 也仅对管理者渲染。
- **增量审查轮次**：当本 PR 上一个已审查的 head 是新 head 的祖先（GitHub `compare` 返回 `ahead`）时，各席位
  只审查 `since <base>` 的增量而非整个 PR，评论头部以 `· since <sha7>` 标注。既有 finding 的证据目录仍基于完整
  PR diff 构建；其它 compare 结论（或 force-push 造成的 404）继续走全量 diff 轮次。
- **完整审查报告**：当本轮能抓取到 PR 上下文时，发布的评论现在携带 envelope 无法承载的内容——
  `**What this PR does**` 概述、机器生成的 `### Revalidated findings` 表、`### Linked-issue AC`、
  `### ✅ Verified`、`### 🗑️ Considered & rejected` 与可折叠的 `## 🛠️ Plan to fix`。这些内容走独立文档
  （`mstar.report/v1`），由有界报告席位写出，Worker 失败即拒绝校验，缺失时统一渲染为 `none`。
  `deep` 档位永远不发布该文档：队列窗口在预留本档位 runner 自身预算后已没有余量留给 PR 上下文抓取，因此
  `What this PR does` 直接省略，`Linked-issue AC`、`Verified`、`Considered & rejected` 与 `Plan to fix`
  一律发布 `none`。报告文本无法折叠、围栏或改写评论结构：标题、分隔线、代码围栏行与原始 HTML
  在插入前均已中和，修复计划始终以代码块围栏呈现。
- **报告绑定到本次审查的 head**：独立文档携带被审查的 `headSha`，由 runner 从 envelope 写入（而非席位自己），
  Worker 拒绝任何绑定到其它 head 的文档——席位被跳过时遗留在容器里的报告不会再冒充后续一次审查。席位定义缺失
  或 envelope 无 head 时降级为 `none`，绝不会让审查失败。
- **既有 finding 只渲染一次**：正文 `### Revalidated findings` 段承载完整的 §7.10 呈现（覆盖行、逐行处置、
  证据、thread 与展示上限），因此带报告正文只发布一张既有 finding 表，而不再在下方折叠出第二份。
- **增量基线与报告上下文均有界**：同一 installation 下的两个 App 不会共用增量基线——只有本 App 自己上一个已
  审查的 head 才能界定增量；当本轮剩余的墙钟时间不足以支付 PR 上下文抓取成本时，该步骤直接跳过并打一条具名
  日志，慢沙箱因此无法把审查窗口耗在叙述上。抓取门禁同时预留本档位 runner 自己的预算，因此“装得下抓取却会
  挤掉付费运行”的情况同样跳过。若合法增量基线的 `base...head` 确实为空，则视为无可审查内容：本次投递打一条
  结构化日志后直接 ack，不发布新评论、不写 `context_incomplete` 行，其 Check 继承被审查 head 的 gate 结果
  （按当前 gate 得出 `success`/`failure`，并写明该 head 及其 verdict/score），而不是以独立的 `neutral` 结束——
  空提交无法替换被审查 head 那个失败的必需检查；基线结果不可读（行缺失、envelope 无法解析、缺少评分）时
  检查直接失败关闭，而不是保持 `neutral`。报告文档
  的字节上限由各字段的字符预算推导而来，任何满足预算的文档都不可能被字节门拒绝。
- **`may-fix` 合并级别**：engine 4.2.2 在 `should-fix` 与 `nit` 之间新增的 finding 级别现在覆盖所有按级别呈现的层——审查 tally 与 finding 截断排序按它排序、PR 详情的 findings 筛选提供它、insights 分布为它补零、严重度图表把它作为独立系列绘制——因此产出 `may-fix` 的审查不再丢失 finding，也不会让分布失真。
- **Pull requests 账本工具栏**：App 的 Pull requests 标签新增仓库筛选与刷新控件。筛选在服务端于账本的有界窗口内执行，因此其 PR 全部落在最新 200 行之后的仓库在选中后依然可达；选项集合是该 App 全部去重仓库，且永不随当前选择收窄。
- **真实 App 头像与可用性徽章**：App 安装面板改为显示真实的 GitHub 头像（缓存列，或按 App id 派生的地址；仅 CDN 命中失败时才回退到 octocat 占位图），不再使用通用 GitHub 标记；Installed 标签的表格新增可用性列，按存储的 owner 允许名单判定每个安装——名单关闭时一律有效，开启时仅名单内账户有效。
- **发布门控的生产环境**：**非预发布**的 release 现在会部署第二个 Worker——`mstar-inspector-production`，服务地址 `https://inspector.mstar.page`——拥有独立的 D1、KV namespace、队列对（`review-queue-prod` / `review-dlq-prod`）与容器应用，与暂存 Worker `mstar-inspector`（`<staging-hostname>`）不共享任何资源；暂存环境仍随每次 `main` 推送部署。该部署由发布工作流在 tag 上**显式派发**生产工作流启动——用工作流自身 `GITHUB_TOKEN` 发布的 Release 不会触发 `release: published`，因此该 Release 的部署由这次显式派发启动，且发布 job 需要 `actions: write` 权限（由人工手动发布的 Release 则通过保留下来的 `release: published` 触发器部署，其 job 级 tag guard 会跳过预发布 tag）。自动化链路永不把预发布（tag 含 `-`）派发到生产；人工按 tag ref 执行 `workflow_dispatch` 则**可以**部署预发布——首次上线正是如此（上线所用 tag 必须在本改动合入之后创建：更早的 `v1.0.0-alpha.2` 早于本工作流），回滚也按同样方式派发（`gh workflow run deploy-prod.yml --ref <tag>`）。生产工作流不接受 `ref` input，因此运行所跑的 tag 就是它部署的 tag，运行 ref 即实际部署的检出（非 tag ref 会在任何变更前被拒绝）。
- **发布证据指向生产运行**：每个 GitHub Release 的 *Deploy evidence* 区块改为解析该 tag 对应的生产部署运行，而不再是暂存运行。
- **生产环境上线文档**：`docs/deploy.md` 新增「Production environment」章节（两条部署路径、一次性 Cloudflare + GitHub `production` environment 手册——采用仅允许 `v*` tag 的部署策略，因为仅分支策略会拒绝 tag ref 部署——额外 OAuth 回调地址、部署级运维者白名单如何提供给生产 Worker、`env.production` 重复维护规则，以及回滚方式），`docs/release.md` 描述生产部署，`.env.example` 说明环境作用域（仓库变量共享、secret 按环境设置）。
- **同一 provider 可保存多把 API Key**：应用现在可以在设置页为同一 provider 保存多把 key——每行显示自己的 last4、验证状态与更新时间，并可单独删除（每个 provider 最多 8 把）。重新提交已保存的 key 会就地重新验证该行；只有一把 key 的应用行为与之前完全一致。
- **沙箱用 omp 自带的凭据池在应用的多把 key 之间轮换**：审查容器通过 runner 的 stdin 管道接收该应用的 key 并交给审查 agent 自身的凭据存储，被拒绝或被限流的一把会退避并切到下一把（含逐凭据退避与会话亲和），而不是整次运行钉死在单把 key 上。
- **按 key 模型证据的升级说明**：迁移 `0025` 有意不搬运旧的聚合模型缓存（旧数据无法说明是哪个 key 贡献了哪个模型）。升级前验证过 provider 的应用会看到探测面——模型下拉为空——直到该 provider **每一把**当前 key 都重新验证过，且各 key 的报告至少共享一个模型（可选集合是当前 key 池的交集）。该丢失会自愈，且只涉及可重建的派生缓存：凭据、provider 声明、模型链与席位均不受影响。
- **按 App 的审查门禁——Check 报的是门禁结果，不再是“执行完成”。**
  `mstar-inspector review` 这个 Check 只有在已发布审查的 verdict 属于该 App 的
  通过集合**且**其 tally 分数不低于该 App 的分数下限时才结论为 `success`；
  默认值是通过 verdict `ship it` 与下限 60；从此以后接入的 App 以所属工作区的
  默认值为起始下限（平台默认 60），而在此变更之前就已存在的 App 保留自己已存储的下限
  ——门禁列加入时已存在的每个 App 带的是迁移 `0045` 物化的 80，没有任何步骤把它改成 60。已确认的降级发布、未确认或已过期的尝试、
  执行失败、未达标的已发布审查、无法读取的 App 门禁配置，以及没有可读 tally 的
  已发布审查，一律结论为 `failure`；`neutral` 不再产生（只留在历史行里）。审查按
  该次尝试自己的 publication id 读取，因此同一 commit 上另一次尝试的行无法决定它，
  载荷缺失即判定门禁不通过，而不是回退到那一行。当门禁成为决定因素时，
  summary 会写明 verdict、分数、下限与允许的 verdict；该 run 仍不带 `details_url`，
  仍不是审批、也不是合并门禁。
- **门禁是设置页上的 App 配置。** 设置页的「审查门禁」区块保存分数下限
  （0–100 的整数）与通过 verdict 集合（引擎词汇：`ship it`、`needs fixes`、
  `blocked`、`incomplete`）。越界的分数或词汇表之外的 verdict 会得到带键的 400，
  零写入。空的 verdict 集合合法且按失败关闭——任何审查都不可能通过，页面会在保存前
  给出警告。改动在下一次 Check 生效，无需部署。迁移 `0045` 是追加式的：已有行会
  自动获得默认值，无需回填或访问设置页。
- **新 App 的分数下限是工作区设置。** 工作区设置页新增「审查门禁默认值」卡片
  （`workspaces.check_min_score`，迁移 `0049_workspace_check_min_score.sql`）；接入 App 时用该值作为其分数下限，
  平台默认值为 60。已有 App 保留各自已存储的下限——工作区值只是默认值，不做回填——
  逐 App 的「审查门禁」区块仍是它们的写入入口。
- **Installed Tab 上的所有者允许列表——默认关闭。** 开关关闭时不作任何过滤：
  每个所有者都照旧被审查。开启后，App 只审查 `repository.owner.login` 在列表中的
  投递，`pull_request` 触发与 `issue_comment` 提及同样适用；登录名比较不区分大小写，
  大小写变体会折叠到首次提交的写法。列表在每次保存时整体替换，最多接受 100 个所有者，
  每个条目必须是合法 GitHub 登录名——否则返回带键的 400 并指明该条目，零写入。
  开启且列表为空是合法状态，会拒绝所有所有者（失败关闭），页面会在保存前警告。
- **被拒绝的投递不留任何痕迹。** 不在列表中的所有者得到 `200` 响应——这是策略结果，
  不是可重试的错误——且不写 `webhook_deliveries` 行、不写 PR ledger 行、不触碰
  `last_webhook_at`、不入队任何任务；唯一记录是一条结构化 warn，事件名为
  `owner_not_allowlisted`。拒绝不会进入投递账本，因此这条日志是“被拒绝”而非“丢失”
  的唯一证据。
- **允许列表的读取按失败关闭。** 无法读取的允许列表——读取抛错，或 App 查找之后行
  消失——会以 `500` 拒绝该投递并同样零写入，让 GitHub 重试，而不是让投递绕过一个
  未生效的门禁（`owner_allowlist_read_failed` /
  `owner_allowlist_row_vanished`）。该读取对每一条带仓库所有者的已分类投递都会执行，
  开关开着或关着都一样，因此一次故障现在会表现为投递延迟，而过去这里根本没有任何读取。
  载荷中没有可读所有者（安装事件、畸形 body）无法判定，直接放行。
- **GitHub App 可见性只做探测与缓存，从不用于强制。** App 是公开还是私有并没有可用的
  认证 API 字段，因此 dashboard 以匿名请求探测——不带凭据的 `GET /apps/{slug}`，
  3 秒预算、零重试：`200` 记为 `public`，`404` 记为 `private`，其他答案一律保留
  已存值——无论探测来自元数据刷新路径，还是由开启允许列表强制触发。缓存的
  `github_visibility` 只在允许列表控件下追加一条说明；`404` 对不存在或已改名的 slug
  也同样返回，因此 `private` 只是 UI 提示，绝不参与准入。该控件对每一种缓存值都会渲染
  ——包括私有 App——因为隐藏它会留下一个无法管理的生效过滤器。从未探测过的 App 读取为
  `unknown`，含义是“无法证明是私有”。
- **发布版本号移到平台控制台。** 租户 dashboard 不再渲染版本页脚；平台控制台的
  Runtime 页面显示 `Version vX.Y.Z`，来源与 `/healthz` 和发布 tag 相同的构建期常量，
  在该页面的每种读取状态下都会呈现。
- **按 App 审查触发模式**：每个 App 现在可选择 PR 审查的自动触发时机——`open`（仅首次打开事件）、`every_push`（默认，行为与现状一致）或 `manual`（从不自动触发）——通过应用设置中的分段控件与新增的固定设置操作路由配置；既有 App 行为保持不变。
- **@bot 提及评论触发（破坏性变更——`/review` 已退役）**：在 PR 中评论该 App 的 `@<slug>` 提及即可发起审查；`/review` 命令不再有任何作用，不提供别名，也没有弃用期。提及只对 PR 作者或仓库所有者生效，且必须评在 PR 线程上、发送方不能是 bot 账号，由 `[bot]` 登录名创建的 PR 也永不触发；其他评论不会启动审查。确切的提及字符串会在设置控件旁渲染为可复制的代码片段。
- **工作区设置页。** 侧栏新增 **设置** 入口（`/dashboard/<ref>/settings`），承载工作区 URL（slug）改名，并从应用设置页迁出，避免两个编辑入口。改名仍然只允许所有者：非所有者看到的是拒绝说明，而不是提交后才 403 的表单。侧栏同时改为撑满视口高度。

### Changed

- **安装信息独立成 Tab**：安装表与最近投递从设置 Tab 移入仅管理者可见的「已安装」Tab。投递列表改为最多 10 条（原 5 条），每条标注来源仓库——取自新增的可为空列 `webhook_deliveries.repository_full_name` 的 `owner/name`，迁移 `0043_webhook_delivery_repository.sql` 之前写入的行显示「未知仓库」。
- **PR 详情跳转 GitHub**：头部的 PR 编号与侧栏的仓库名现为 `github.com` 链接，新标签页打开并带 `rel="noopener noreferrer"`。
- **PR 详情记录分页加载**：发现、审查、失败三类记录不再随头部一次性返回，而是按分区按需加载一页（默认 10 行，服务端上限 50）；详情载荷返回 `{ pull_request, counts, latest_review }`、各分区返回 `{ items, total }`，类别 Tab 的计数取自头部计数，上一页/下一页翻页。发现新增严重程度筛选，分页按其筛选后的总数计算。计数中新增该 PR 自身的必须修复项统计：发现类别页签的危险点与发现指标旁的「N 项必须修复」备注都描述这个 PR，因此切换严重程度筛选或翻到后续页都不会让危险点消失、也不会改变备注；没有任何记录的 PR 落在审查页签（记录优先，历史最后）。
- **应用详情页打磨**：返回应用列表的入口移入页面外壳、置于身份头部之上（两个 Tab 共用）；Tab 栏改为 line-tab 面貌——触发器通栏置于 40px 页签栏、底部压发丝线，激活下划线落在发丝线上；管理者的 `?tab=insights` 深链接首帧即落在洞察 Tab（不再闪现设置页），洞察初始加载显示礼貌的加载提示行而非裸筛选工具栏；设置的 identity 分组 eyebrow 更名为「App info」（应用信息）。
- **运行时与工具链 pin 刷新**（Dependabot 驱动）：`wrangler` 4.125.0 → 4.147.0、`vite` 8.2.2 → 8.3.2、`@cloudflare/workers-types` 5.20260825.1 → 5.20261005.1、`@types/bun` 1.4.0 → 1.4.2、`@vitejs/plugin-react` 6.1.1 → 6.1.2、`lucide-react` 1.40.0 → 1.52.0、`tailwind-merge` 3.6.0 → 3.7.0，另含 `react` / `react-dom` 19.2.7 → 19.3.0（配套 `@types/react` 19.3.0）与 `zod` 4.4.3 → 4.6.5。所有 pin 保持精确版本（无 `^`）。
- **TypeScript 5.9.3 → 7.0.2** 及其必需的配置迁移：`tsconfig.json` 与 `tsconfig.spa.json` 均删除已移除的 `baseUrl`，并将 `paths` 目标改写为相对自身文件的形式（`"@/*": ["./src/spa/*"]`）——TypeScript 7 对裸目标报 `TS5090`。
- **Dependabot 第二批刷新**（2026-10-16）：`hono` 4.13.4 → 4.13.13、`@octokit/auth-app` 8.3.0 → 8.3.1、`@cloudflare/workers-types` 5.20261005.1 → 5.20261016.1、`wrangler` 4.147.0 → 4.151.0、`vite` 8.3.2 → 8.3.4、`@types/bun` 1.4.2 → 1.4.3、`@types/react-dom` 19.2.5 → 19.3.0、`lucide-react` 1.52.0 → 1.57.0，外带 9 个 `@radix-ui/*` 组件包（`react-dialog` 1.1.23 → 1.3.1、`react-dropdown-menu` 2.1.24 → 2.2.1、`react-select` 2.3.7 → 2.4.1、`react-separator` 1.1.15 → 1.2.0、`react-slot` 1.3.3 → 1.5.0、`react-tabs` 1.1.21 → 1.2.1、`react-toggle` 1.1.18 → 1.2.1、`react-toggle-group` 1.1.19 → 1.2.1、`react-tooltip` 1.2.16 → 1.4.1）。所有 pin 保持精确版本（无 `^`）。
- **破坏性变更——一个部署形态变量，一条租户读取路径。** v1.2 的租户模式已被彻底删除：
  没有读取方、没有校验器、没有 workflow dispatch 输入、没有 `--var`、没有
  `env.production.vars` 条目、没有 replay 守卫。租户读取不再有条件——所有面向执行的
  App 读取都 INNER JOIN `app_workspaces`，且 `/dashboard/<workspace-slug>/apps…`
  是唯一的 App 路由族，因此工作区之前的前缀路径（`/dashboard/apps…`、
  `/dashboard/api/apps…`）返回 404。**升级提示：** 请删除已无用的
  `WORKSPACE_TENANT_MODE` GitHub Actions 变量以及任何 `tenant_mode=…` 的 dispatch
  习惯；两者都无人读取，不要保留残留值。
- **新增 `DEPLOYMENT_MODE` Worker 变量（`self-hosted` | `saas`）**——它替代的是
  *产品形态*这条轴，而不是读取路径。它只决定一个问题：`users` 表为空的实例，是否向
  其第一个登录者讲述「空实例」故事（本次登录已成为该实例上的账号，下一步是创建工作区）。
  `saas` 永不显示该页面。两个部署 workflow 都用 `--var` 传 `saas`，
  `env.production.vars` 声明 `saas`，本地开发声明 `self-hosted`。**没有默认值**：
  未设置、空值或任何其他值都会在启动时明确失败
  （`DEPLOYMENT_MODE must be "self-hosted" or "saas", received <value>`），SPA 启动
  面与 OAuth 回调面会以该文本返回 500，而不是按猜测的形态提供服务。webhook 与队列
  消费面从不读取它，因此错误值既不会让 webhook 404，也不会中断 review。
- **一次部署，而非两阶段上线。** 同一个构建不再需要在同一 SHA/tag 上先 `off` 再
  `strict` 重放，因此 `tenant_mode` 与 `expected_deploy_sha` dispatch 输入、replay
  绑定以及 `scripts/resolve-tenant-mode.sh` 均已删除。保留下来的是保护普通部署的部分：
  在每个可部署步骤之前断言运行 ref 身份（staging 校验 checkout 的 `HEAD`，production
  校验 `refs/tags/<tag>^{commit}`，因此被移动的 tag/分支永远无法部署）、迁移与幂等的
  `0027` App 归属修复先于第一个创建版本的步骤、零孤儿门禁在任何部署之前中止并在对外服务
  版本上再次断言。回滚方式是对 merge commit 执行 `git revert`——配置层的模式开关已不存在。
- **新增工作区归属数据面**（迁移 `0026`/`0027`/`0030`）：每个 App 与 dashboard 用户
  都归属某个工作区。`0027` 把既有 App 归属到 `default` 工作区，且是唯一可重放的一半
  （两个 deploy workflow 都会在任何可部署步骤前重跑它）；`0030` 按切点范围、只执行一次地
  回填开放登录之前用户的成员关系——若把「按人写入」的那一半做成可重放，每次常规部署都会把
  所有登录（包括已被移除的成员）重新加回 `default`。两个 workflow 都会在存在未映射 App
  时于任何可部署步骤之前中止。
- **深色主题成为确定性默认**：SPA 不再跟随操作系统的 `prefers-color-scheme` 浅色回退——有效主题取导航栏切换的已存选择，未设置时即为深色；文档 body 现在会绘制主题画布，应用四周不再出现无样式留白。已存的切换选择仍然优先。
- **Dashboard 的 App 链接改用 GitHub App id（破坏性变更）**：App 详情页与所有 App 级 API 路径都以数字 `github_app_id` 为键（`/dashboard/apps/{githubAppId}`、`/dashboard/{workspaceRef}/apps/{githubAppId}`）。用本地 slug 拼出的旧链接与书签不再匹配，且不提供重定向。该本地 slug 已不复存在——列已重命名为 `webhook_path`，仅作为不透明的 webhook 路由键，因此现有 webhook URL 保持不变。
- **App 显示自己的 logo，而不是所有者的头像**：设置页身份卡与 Apps 列表改为渲染 App 机器人账号的头像（`GET /users/{slug}[bot]`）——REST `GET /app` 没有 logo 字段，此前的图片是 App 所有者的头像。
- **管理者可按需刷新 App 的 GitHub 元数据**：设置页的「从 GitHub 刷新」会重新拉取缓存的名字、描述、设置页 URL、slug 与 logo，并绕过 24 小时懒刷新，因此重命名或更换 logo 会立即生效。上游失败时显示带键错误并保留缓存值。
- **Bot 提及使用 GitHub 的真实 App slug**：设置页展示由 `github_slug`（注册时与每次元数据刷新时写入）拼出的 `@<slug>` 提及；首次同步前不显示任何提及，而不是本地臆造的名字。提及语法与授权规则保持不变。
- **App 名称按 GitHub 事实逐级回退**：Apps 列表与设置卡依次渲染 `github_name`、`github_slug`、数字 App id，并在旁显示缓存的 App logo。
- **升级步骤：部署后为每个已有 App 同步一次元数据**：`github_slug` 没有回填，因此部署后所有已存在的 App 在元数据拉取一次之前都不响应 bot 提及——打开它的设置页**或**点击「从 GitHub 刷新」——两者都会同步，因为 `github_slug` 仍为 NULL 的行不计入 24 小时元数据缓存有效期内，会被视为未同步。处于 `manual` 触发模式的 App 只靠提及触发，在此之前不会进行审查。当 App 的 slug 仍未知而有评论提及了某个登录名时，webhook 面会记录结构化 `mention_unresolved` 警告（带 `webhook_path` 与 App id），因此未同步的 App 可见，而不是静默忽略投递。
- **harness 升至 4.4.0（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.4.0`，`packages/runner` 的精确 pin 改为 `4.4.0`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `a6721f5231e74ade74e80af5b1596edc6898f4be`，tag `v4.4.0`）与 Dockerfile 克隆 ref 一并向 4.4.0 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。
- **审查正文不再携带 unverified 计数**：引擎移除了该统计分桶，因此席位线契约、席位合并、父级输出契约与 inspector 的信封 schema 一并去掉该字段，已发布的审查正文只渲染 must-fix / should-fix / may-fix / nit 四行。已存储的信封保留写入时的全部字段——读取路径不会按新形状重新校验。
- **harness 升至 4.4.1（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.4.1`，`packages/runner` 的精确 pin 改为 `4.4.1`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `e834dce3ff66403463207e267fd4bcf62c8d4d55`，tag `v4.4.1`）与 Dockerfile 克隆 ref 一并向 4.4.1 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。本仓库没有需要适配的 API 变化：4.4.1 只在 harness 自身的表面上新增 specs/ADR 文档层 lint 与 skill 语料的勘误。
- **harness 升至 4.5.2（根、runner 与审查镜像）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.5.2`，`packages/runner` 的精确 pin 改为 `4.5.2`，镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `1a6a90c3fe097e618ec6ebd154b630857ad1f3be`，tag `v4.5.2`）与 Dockerfile 克隆 ref 一并向 4.5.2 移动；所有 lock 重新生成，并在同一提交中更新镜像重建标记——这些 manifest 与所 pin 的 ref 都是镜像输入。4.5.0 将完成载荷中的 `qa` 载体更名为 `acceptance`，并在 harness 自身表面上为 issue 增加 `obsolete` 终结态；4.5.1 将受控语料的默认路径改到 `.agents/<kind>/`（`.mstarc` 仍是权威配置）。本仓库已声明的语料布局，以及所消费的 review/seat 契约，不因这次 pin 升级而改变。
- **采用 engine 4.0.2**：`@mstar-harness/engine` 4.0.1 → 4.0.2，新增 PR 审查的第四种中性结论 `incomplete`；两处审查输出 schema 均已声明 `incomplete` 事实，深度父会话 yield schema 还接受 engine 输出的 tally `band`，合法深度审查 yield 不再因此被拒。
- **`incomplete` 结论及其必需事实**：PR 审查现在可报告 `incomplete` 并附带 `{ reason, unscanned }`——声明的原因与本次未覆盖的范围（范围列表可为空）。该事实仅由 `incomplete` 结论携带、在其他结论下被拒绝，若提供 tally 则必须原样回显；深度父会话 yield schema 与 envelope 解析器都会保留它，不再丢弃。发布的审查正文会在结论（及存在时的 tally）下方渲染 `cause:` / `unscanned:`，其他结论的正文与之前逐字节一致。
- **沙箱镜像的 harness 输入升至 4.0.2**：omp 镜像的插件 clone ref 与预装的 `@mstar-harness/cli` pin 均跟随标签 `v4.0.2`。
- **Harness 语料迁入 mstar 4.4.1 布局**：受跟踪的工程语料拆成三层——`.agents/knowledge/`（工程经验与可复用范式，自 `.mstar/knowledge/` 原样迁移并保留历史）、`.agents/adr/`（一条记录一个决策，含真实备选与代价，按 `{bucket}/{class}/` 归档）、`docs/specs/`（当前状态契约，固定 `Scope` / `Current state` / `Invariants` / `Where it lives` / `Change obligations` 骨架）。旧 `.mstar/specs/` 树已删除；其规范内容在新 spec 中存续，已退役写入的 M1 review-output 契约保留为 archived ADR。
- **`.mstarc` 改为 git tracked**，声明目录布局（`knowledge_dir`、`adr_dir`、`specs_dir`），克隆后无需逐宿主配置即可解析到同一批目录。
- **spec 按代码校正**：`webhook_path` 已删除（迁移 `0038`；webhook 路由为 `/webhook/:workspaceId/:appId`）、平台级 `review_global` 总闸与 per-App 开关并存、flag 读取为点读且 worker 侧异常 fail-closed、邀请席位守卫绑定具名 `:limit`、拒绝文案携带实际限额、`@octokit/auth-app` pin 为 8.3.1。
- **harness engine 升至 4.2.0（根与 runner）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.2.0`，`packages/runner` 的精确 pin 改为 `4.2.0`；两份 lock 仅重新解析 engine 依赖图，无传递依赖变动。
- **审查沙箱镜像跟进到 4.2.0**：镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin 与 Dockerfile 克隆 ref 一并移动，并在同一提交中更新镜像重建标记——runner manifest、CLI manifest 与所 pin 的 ref 都是镜像输入。
- **本条目不涉及运维动作**：变更内容为版本 pin、lock、pin 契约与重建标记——未执行镜像构建、部署或 smoke。
- **harness engine 升至 4.2.2（根与 runner）**：根 manifest 的 `@mstar-harness/engine` 区间改为 `^4.2.2`，`packages/runner` 的精确 pin 改为 `4.2.2`；两份 lock 重新生成，`@oh-my-pi/pi-coding-agent` 仍为 18.13.3。
- **审查沙箱镜像跟进到 4.2.2**：镜像全局安装的 `@mstar-harness/cli`、`HARNESS_VERSION` / `harnessRef` pin（ref `98504a71dcf09cfb551847b85e81d33e682e0bd9`，tag `v4.2.2`）与 Dockerfile 克隆 ref 一并移动，并在同一提交中更新镜像重建标记——runner manifest、CLI manifest 与所 pin 的 ref 都是镜像输入。
- **本条目不涉及运维动作**：变更内容为版本 pin、lock、pin 契约与重建标记——未执行镜像构建、部署或 smoke。
- **文档整理**：审查 runner 的 recheck 注释改为指向沙箱镜像实际复制的共享源码树（`packages/shared/src`），而不是已退役的 contracts 路径；生产环境回滚手册记录了 D1 恢复的限制，以及运维在风险部署前必须保存的 bookmark。
- 从 App 详情 → 洞察移除「按类别统计的发现」图表与「重复出现的发现」表格。类别轴是模型输出的开放集 slug，其桶并集不构成可比较的指标。
- `/api/apps/:appId/insights/summary` 不再返回 `findings_by_category`、`recurring_top`，`findings_distribution` 行内也不再含 `by_category`；其余字段不变。读取这些键的外部调用方按设计失效。
- **平台运维台支持中英双语。** 运维台（`/_internal_admin/*`）的页头、导航、页面文案以及
  空态 / 加载 / 错误态都按运维者所用语言呈现，与工作区外壳共用同一个 `boot.locale`。语言
  切换沿用了仪表盘的无 JS 表单：向 `/dashboard/locale` POST 一次后以新 Cookie 重新加载
  文档，偏好 Cookie 现在同时覆盖仪表盘与运维台路径。
- **开关旗标前先确认。** 点击服务器旗标的开关会先弹出对话框，写明旗标名称、
  开 → 关（或反向）的变更及其影响，然后才允许写入；只有确认按钮会发出唯一的
  `PATCH /api/flags`，随后显示一条短暂的“已保存”提示。
- **运维台表格支持搜索。** 用户与工作区表格新增客户端搜索输入框和“已显示 / 总数”计数——
  过滤在已加载的行内进行，不产生 URL 状态，也不发起额外请求。
- **支持授权表单放进真正的卡片里。** 授权创建表单移入 `SectionCard` 的
  `CardHeader` + `CardContent` 之内，与支持 / 设置页结构一致，不再使用临时的散装包裹。
- **部署运维者不再自动获得租户权限。** 已没有任何部署级白名单会授予租户权限；
  新的 `PLATFORM_OPERATORS` 变量只是运维控制台与 support 授权视图的白名单，默认不授予任何权限。
  拥有有效授权的运维者能读取工作区身份字段、成员名单，以及 `GET
  /dashboard/<ref>/api/support/grants`——在该路径上运维者只能看到自己的授予行，而租户通知包含全部有效授权。工作区网关按
  `member → invitee → operator-granted → operator-denied → outsider` 分类：本身是成员的
  运维者仍享有普通成员权限；没有有效 `support_grants` 行的运维者得到与外部人完全相同的
  404；**拥有**有效授权的运维者只能读取上述三项。App
  列表、App 设置、凭据、模型链、设置写入、角色变更、移除成员、邀请与审计列表对已授权
  运维者一律返回 403。
- **每一次授权判定都在网关内留痕。** 当请求被分类为 operator-granted 或 operator-denied 时，
  工作区中间件在派发之前恰好追加一条 `audit_events` 记录——`support.read`、
  `support.forbidden` 或 `support.denied`——因此路由处理器无法跳过该记录。本身是普通成员的
  运维者走 member 分支，不写审计行。HTML 外壳加载（`/dashboard`、`/dashboard/<ref>/apps`）由
  `spa-dispatch` 派发、不经过工作区网关，故不写审计行。授权是限时的，每次请求按
  `expires_at` 判定；过期授权与无授权表现完全一致。
- **租户看得见这段窗口。** 工作区的所有成员都会看到一条不可关闭的通知，写明运维者、
  授权原因与到期时间——且不提供任何结束或编辑授权的控件。`owner`/`admin` 可以通过
  `GET /dashboard/<ref>/api/audit` 读取审计记录，普通 `member` 返回 403。通知在每个工作区
  会话中只读取一次——外壳在客户端导航间存活——因此中途过期（或新增）的授权要等到刷新
  页面才会变化。
- **拉取请求详情：记录胶囊行现在承载筛选器，右侧栏与它顶端对齐。** 发现严重程度筛选从发现列表内部移到三类别胶囊旁的工具栏位；内容区改为两列外壳，右侧「拉取请求／活动」栏与同一行顶端对齐，而不是落在记录列表下方——右侧栏再高也不会把左侧列表往下推。
- **审查行改为两行事实**：第一行是轮次、短提交（链接到 GitHub commit）、模型署名与本轮耗时；第二行是结论加上按类别拆分的发现数（`必须修复 2 · 建议修复 1`）。不属于当前合并类别词表的类别——即旧记录里的 `critical/warning/suggestion/info`——不再被丢弃，而是汇总为末尾一个 **其他** 计数；每行右侧窄列居中显示审查时间。
- **发现卡片**：「第 N 轮」标签移至卡片右下角，改为小号内嵌药丸，不再挤占标题行，且与审查行的轮次标签同形同号。
- **拉取请求详情面围绕固定高度的首屏重建**：PR 事实与聚合指标进头部带状区；发现 / 审查 / 失败改为分段胶囊切换的记录类别并各自带计数；发现按严重度分组（must-fix 展开、其余分组收起）；最新审查展开、历史审查收起；失败块显示首行错误、完整输出收在折叠区内；侧栏（`xl` 以下满宽、`xl` 及以上 256px 宽）承载 PR 自身事实与合并后的活动时间线。已批准原型归档为 design-system 参考页（`src/design-system/prototypes/record-detail.html`，与 `DESIGN.md` 配合阅读的 proposal 参考，不是已发布组件）。
- **提供方目录刷新到最新快照**：审查 runner 升级到 omp `18.18.1` 与 mstar-harness `4.2.3`（engine + CLI + 镜像 pin），生成的提供方目录改用 `2026-11-06` 的 models.dev 快照与 omp `18.18.1` 自带的模型注册表重建。omp 快照现在由 `scripts/provider-catalog/extract-omp-snapshot.ts` 生成（`bun run provider:catalog`），升级依赖后一条命令即可刷新目录。
- **提供方的模型列表完整呈现**：移除抽取阶段与内置提供方的代表模型上限；混合协议的提供方（如 Command Code、OpenCode Go）按协议拆成独立条目并携带完整模型表，设置页卡片的模型展开显示目录全量，而不是截断样本；单个声明可保存的模型 id 上限从 32 提高到 128，完整词表可以一次选中。
- **Provider 密钥验证不再产生推理调用**：dashboard 的每次密钥检查都是对 provider 的 models/usage/identity 端点发起 `GET`，剩余的 1-token chat 探测已移除；验证失败不写入任何内容。`kilo`、`umans` 仍然可验证（走其公开模型列表），但只记录较弱的 `reachable` 状态（公开列表对任意 bearer 都返回 2xx）；`zai` 是唯一 `unsupported` 的 provider（没有文档化的 models/usage 端点）。
- **`ok` 现在意味着探测能够拒绝该密钥**：由同一份「会拒绝错误密钥的探测 URL」白名单决定内置与自定义保存的 `ok` / `reachable`，因此验证通过的密钥不会再被存成未验证状态。OpenRouter 仍使用公开的 `GET /api/v1/models`——模型选择器的候选正来自该目录——而它对任意 bearer 都返回 2xx，因此其保存记录 `reachable` 而非 `ok`（omp 更严格的 `/api/v1/auth/key` 返回的是账号数据而非模型列表，把规格移过去会让 OpenRouter 没有任何可选模型）。
- **内置验证表与 omp 18.13.3 对齐**：新增 vendored 快照 `scripts/provider-catalog/omp-provider-verify.json`，记录全部 `validate "models-endpoint"` 条目（28 个端点，源版本与提取日期写在其头部），内置规格通过既有的 provider id 别名映射从该数据派生。
- **自定义 provider 探测 URL 归一化并显式声明身份**：声明的 base URL 用 `new URL()` 解析（以 `/`、`/v1`、`/v1/` 或 `/models` 结尾都得到唯一的 `…/models` 探测地址；携带的 query/fragment 被丢弃），无法解析的 URL 现在报告 `unreachable`，而不是把异常当作验证失败上报；所有验证请求都会发送 `Accept: application/json` 与显式 `User-Agent`。以上改变的是探测请求的构造与发送方式；偶发的「无法连接」误报其根因未在已部署的 Worker 上得到确认，因此不声称该症状已消除。
- **自定义 provider 获得其他入口已有的多密钥池**：新增需要身份验证的设置操作，向已存在的自定义声明追加密钥（先按已存储端点验证、不改写声明，端点锁与 8 把密钥上限保持有效），自定义 provider 行上新增「添加密钥」操作，并渲染与其他入口一致的掩码逐密钥行。
- **拉取请求详情：**每条审查行现在显示轮次（`第 N 轮`）、该轮报告的发现数与运行耗时；审查页不再依赖空白的摘要折叠区（该折叠已移除）。发现行会标出首次报告它的轮次。
- **存储：**新增可空的 `reviews.duration_ms` 列；此前写入的行保持 NULL，界面不显示其耗时。
- **README refocused on self-deployment (English + 中文).** The Quick start is
  now the single self-host path; the repo's own staging path and the
  production / release-train detail moved out of both READMEs — both were
  already covered in `docs/deploy.md` / `docs/release.md`. The Architecture
  section reflects the Multi-App shape (dashboard registration, per-slug
  webhook routing, per-App encrypted credentials in D1) and the
  `DEPLOYMENT_MODE` deployment-shape switch (details linked, not inlined).
  The Chinese README additionally gains the review-behavior sections that had
  drifted out (credentials scoping, permissions, advisory Check runs, recovery
  semantics). Stale facts fixed in both: Bun `>= 1.4.0` (matches
  `package.json` engines) and review runner levels `quick|default|deep`
  (`deep` is alive per `packages/runner/src/runner.ts`).
- **审查评论正文改由 engine 渲染**：`@mstar-harness/engine` 的 `renderReviewMarkdown` 负责版式——结论行（含分数）、`cause:`/`unscanned:` 事实对、计数表、`## 📋 Review`，以及按席位排序的每条 finding 区块——因此结论、分数、计数与 finding 标题不再出现两次。本仓库只保留 engine 无法表达的部分：省略条目的脚注，以及折叠的往轮复审。
- **席位叙述改为可选**：runner 输出契约不再要求 `summary_md`，engine 4.1.6 也不再伪造它；没有席位自述摘要时，正文只渲染空的 Review 标题，而不会把机器事实回灌进摘要。
- **轮次标题移到底部**：`Review N · commit <sha>` 现在是紧贴发布标记上方的尾行；隐藏的轮次标记仍保持第一行。
- **审查沙箱版本组合升至 mstar-harness 4.1.6**：engine manifest 区间、runner 精确 pin、预装 CLI pin、镜像 tag/ref 与重新生成的 lock 一并移动——任何一处漂移都会让 pin 测试套件失败。
- **跨轮重复项提示已移除**：engine 的计数表不再由本仓库重算，因此重复项既无法在原位标注，也无法从计数中排除。它列出的标题 finding 区段本来就有，往轮复审表才是回答「之前的关注点怎么样了」的地方；其存储查询与测试一并删除。
- **审查镜像会重建**：runner 不再要求席位摘要，这半改动必须与上方的 engine pin 一同发布。
- **审查并发上限调整**：平台配额默认值及可设置上限为 **256**，每个工作区受自身上限 **32** 约束，因此默认准入由**每个工作区 16 提升至 32**（Cloudflare Queues 同时最多投递 250 个，该总量只能由至少 8 个工作区各自跑满 32 聚合达到）。工作区设置不再显示或返回平台上限，写入只按自身范围（1..32）校验——平台配额在准入时生效，因此任何租户请求都不会因被拒绝而暴露它。升级时，此前在 1..64 范围内存储了大于 **32** 的工作区会被迁移 `0043_workspace_concurrency_bound.sql` 下调为 **32**，每个旧值都记录在 `workspace_concurrency_clamp_0043` 中。
- **停止的审查席位不再导致整轮失败**：quick/default 审查只要有席位被墙钟上限停止，就会发布 `incomplete` 结论，声明原因与未完整覆盖的范围——每个被停止的席位一条，各自标明该席位被分配的范围——而不再丢弃整轮审查；已返回席位收集到的发现会被保留，因此该轮被如实报告为「未定论」而不是丢失。
- **发布正文中的原因/范围对只出现一次且有界**：渲染器输出的 cause 与 unscanned 行按行截断并加省略号，摘要中由模型写入的重复行仅在渲染时剔除（存储的 envelope 仍保留已验证的取值）；没有席位被停止的轮次与之前逐字节一致。
- **未产出 yield 的 deep 审查同样以 `incomplete` 发布**：当 deep 父回合结束时没有产出结构化 yield，该轮不再失败——而是发布 `incomplete` 结论，携带该回合已收集的摘要、它声明的原因以及未完成的 deep 范围（整个 diff，一条）；没有终态结束的 prompt 报错、以及被契约拒绝的 yield 仍然致命。渲染的范围行在拼装之前先做上界判定——放得下的列表原样输出，只有溢出的列表才停在预算处并以省略条数标记结尾——而存储的 fact 仍保留已验证的取值。
- **原先叫「运行时镜像」的 App 设置现在称为运行时 harness。** 沙盒镜像只有一个构建；选择器真正选的是挂载进去的 harness（`omp`）。卡片、保存提示、provider 可用性文案与保存拒绝提示在中英两种语言里都改称 harness。存储标识（`sandbox_image_id`、注册表与保存操作）保持不变。
- **沙箱 harness 镜像 pin 升级到 mstar-harness 3.10.2**（自上一版本发布时的 3.8.1 起累计）：沙箱镜像的插件 clone ref、`@mstar-harness/cli` 预装 pin、仓库 manifest 区间与锁文件、部署文档 pin 表同步更新，pin 链测试同步重指。
- **沙箱镜像 pin 升级**：mstar-harness 3.10.2 → 3.11.2（插件 clone ref、CLI 预装、manifest 区间、部署文档 pin 表），omp SDK（`@oh-my-pi/pi-coding-agent`）18.0.4 → 18.2.6。
- **沙箱镜像 pin 升级**：mstar-harness 3.11.2 → 4.0.0（插件 clone ref、CLI 预装、manifest 区间、`engines.bun` 下限、部署文档 bump 叙述）。
- **审查沙箱的版本组合升至 omp 18.12.3 / mstar-harness 4.0.4**：镜像 pin 块（harness tag/ref 与预装的 `@mstar-harness/cli`）、`@mstar-harness/engine` `^4.0.4` 的 manifest 区间、`@oh-my-pi/pi-coding-agent` pin 与重新生成的 lock 一并移动——engine 区间、其 lock 解析、镜像 CLI pin 或派生的 skill 版本一旦不一致，pin 测试套件即失败。
- **审查 envelope 现在可通过 harness 的 persist 面离开 Worker**：`scripts/mstar-export-review.ts` 用 engine 校验单个 `mstar.review/v1` envelope，并以 `review` artifact 写入——默认使用解析出的 harness 根目录下的 `FsStore`，可用 `--store <module>` 注入自定义 store 模块。这不是 D1 审查存储的迁移：发布 journal、租约、复现查询与 dashboard 读取仍留在 D1。
- **本条目不涉及运维动作**：变更内容为 pin、一个 CLI 侧脚本及其测试、以及文档——未执行镜像构建、镜像内回放、部署或 smoke。
- **审查沙箱的版本组合升至 omp 18.13.3 / mstar-harness 4.1.2**：镜像 pin 块（harness tag/ref 与预装的 `@mstar-harness/cli`）、`@mstar-harness/engine` `^4.1.2` 的 manifest 区间、`@oh-my-pi/pi-coding-agent` pin 与三个重新生成的 lock 一并移动——engine 区间、其 lock 解析、镜像 CLI pin 或派生的 skill 版本一旦不一致，pin 测试套件即失败。
- **提供方选择器现在覆盖 omp 支持的每一个 API-key LLM 提供方**：把 omp 目录的固化快照并入生成的提供方目录，作为 `template` 行，因此 models.dev 快照缺失的提供方（Command Code、TypeSafe、Qianfan、SambaNova、LiteLLM、Ollama、vLLM、AIML API、CoreWeave、Fire Pass、Helmcode、Yolo-Auto、Qwen Portal 以及两个 SingularityAPI 网关）无需手写自定义提供方即可选择。新增行全部为 `template` 层，19 个内置 BYOK 提供方、其 env-name 白名单与 models.yml 合成逻辑均未改变。
- **`typesafe` 加入自定义提供方协议集合**：声明现在可指定 omp 的 TypeSafe 协议，并通过 OpenAI 形态的 Bearer models 探测验证。Command Code 按模型混合协议，因此物化为两行——`commandcode`（Responses）与 `commandcode-anthropic`（Messages）。
- **端点可达不再等同于密钥已验证**：声明式自定义/模板提供方只有在 models 端点确认会拒绝伪造密钥时才记录 `verified_status = "ok"`，其余一律记录 `reachable`——因此 Command Code 的公开 `/provider/v1/models` 与所有其他声明（包括运维自填的 `base_url`）都落到 `reachable`，设置行显示「端点可达 … — 密钥未验证」而非「已验证 …」。目前仅 `api.typesafe.ai` 在白名单内（omp 用其 `/v1/models` 校验密钥），内置提供方仍记录 `ok`——它们的探测都会拒绝伪造密钥。
- **本条目不涉及运维动作**：变更内容为 pin、带固化输入的生成目录、协议管线与测试——未执行镜像构建、镜像内回放、部署或 smoke。
- **OMP 升级至 18.18.1**：根项目与 runner 的固定版本从 18.17.0 升至 18.18.1，两个锁文件均已重新生成，沙箱镜像也会重建。重新生成的固化提供方目录仅更新版本与提取日期；提供方列表、模型 ID 和请求头钩子均未改变。
- **镜像的 harness ref 与其 tag 对齐**：`harnessRef` 在 `4.2.3` 版本下仍指向 `v4.2.2` 的提交，导致 `REVIEW_SKILL_VERSION` 读作 `4.2.3+98504a71` —— 该后缀不对应任何 `v4.2.3` 检出。现已改为 `v4.2.3` 的提交 `abf3167d`，并新增契约测试把 Dockerfile 的克隆 ref 锁定到它。此改动之前记录的审查保留其历史后缀。
- **omp SDK 升级**：`@oh-my-pi/*` 依赖线（`@oh-my-pi/pi-coding-agent` 及其依赖图）18.2.6 → 18.11.1；review runner 的凭据写入改用 SDK 命名空间化的 `AuthStorage.credentials.set` / `credentials.list` API，内存凭据库、models.yml 合成与会话形状均不变。
- **Sandbox SDK 0.12.8 → 1.0.0**：1.0 不再提供 `Sandbox` 类与 `getSandbox()`，因此 `src/pipeline/sandbox.ts` 改为在仓库内自写 Durable Object，由其自行启动并驱动容器（`this.ctx.container`），对 Worker 暴露同样的 `runCommand` / `destroy` RPC。
- **容器配置改走 Durable Object 调度策略**：`wrangler.jsonc` / `wrangler.smoke.jsonc` 使用 `scheduling_policy: "durable_object"` 与具名镜像映射（实例规格移入 `container.start()`），容器应用启用一个**新的名称**——不能再复用 0.12 时代的应用名。
- **评审沙箱镜像改为自有基础镜像**：SDK 不再提供运行时基础镜像，Dockerfile 改从按 digest 固定的 Debian 基础镜像起步（linux/amd64）——基础层及其 libc 被冻结、不会静默漂移；apt 安装的工具（`ca-certificates`、`curl`、`git`）在构建时仍取自滚动套件。随后从对应的 1.0.0 镜像复制 `sandbox-shim`；长驻默认命令保证容器存活。
- **消费方契约不变**：`ReviewSandbox`、`getSandbox(binding, id)`、`ShellCommand` 品牌化的单一汇点边界与每命令 600 秒上限语义均保持不变——上限触发时改为返回退出码 124，而不再抛错。
- **PR 只审查最新提交**：如果某次投递的 PR head 之后已经前进，该投递会在创建任何沙箱之前被确认为 `superseded`——不起容器、不重试、不写失败记录——由携带当前提交的那次投递来执行审查。该跳过还要求那个更新的提交确实拥有一个已入队的任务（其幂等键只在入队成功后才写入，守卫彻底丢弃该任务时改写为 `dropped`）。因此，当 head 是由「什么都没入队」的投递（`open` 模式下的 `synchronize`、已暂停的 App、失败的入队）推进时，本次投递绝不会被跳过。该证明只在写确认的那一刻读取一次，并不是预留：如果那个更新的任务之后被彻底丢弃，PR 的 head 仍会没有审查，只有丢弃留下的 `review_failures` 记录，且不会自动重新入队。这次确认还会在被超越提交自己的幂等键上写入 `superseded`（同一 TTL），因此 worker 不会重新入队一个已被更新提交取代的提交——该值绝不构成「更新提交已在排队」的证明——但如果强推回到一个曾被 `superseded` 的提交，它会被重新入队，因为它可能再次成为 head。一条带 `event=review_superseded` 的结构化 info 日志会写明超越它的、更新的 `head_at`，因此缺少审查时不必再查一次就能解释。
- **新提交不再被延迟重试窗口丢弃**：被 `pr-held` 挂起的消息现在按 `60/300/1200` 秒（quick/default）或 `90/480/1200` 秒（deep）重试。累计等待超过该级别的 guard TTL，因此锁在最后一次延迟尝试之前被释放或过期时，重试会被接纳，新提交也就得到审查。若审查的存活时间超过整个计划，消息仍会被丢弃，而这次丢弃会被记录下来——绝不无声。
- **水位只前进不后退**：账本保留该 PR 最近一次带时间戳投递的 `pull_request.updated_at`——同一个提交的投递也会推进它，这是无害的，因为跳过还需要「不同的提交」——而 `head_sha` 绝不回退：乱序到达的投递（无论带不带时间戳）都会保留更新的那个提交。在同一时刻到达、或属于最新提交的投递始终会被审查。`issue_comment` 任务以及任何没有该时间戳的消息——包括本次部署之前的全部流量——完全走原有路径，账本读取失败或行不存在时一律按正常审查处理，绝不跳过。
- **Webhook 体积上限按流式字节生效**：413 请求体积上限不再信任客户端提供的 `content-length` 头——即使该头缺失或造假，请求体也会在流式读取超过上限的瞬间被拒绝。
- **由 bot 创建的 PR 不再审查**：`pull_request` 事件的作者登录名以 `[bot]` 结尾时（`dependabot[bot]`、`github-actions[bot]`、其他 App 自己的 `<slug>[bot]`），直接忽略、不进入队列，与 App 的触发模式和 action 无关。`issue_comment` 面同样适用，因此在这类 PR 上 @提及也不会启动审查。后缀匹配不区分大小写，且只看后缀：不含 `[bot]` 的登录名仍会触发，与账号类型无关。
- **作者缺失时 fail-closed**：delivery 若缺少 PR 作者登录名（`pull_request.user.login` / `issue.user.login`），无法证明由真人创建，两个触发面都会忽略而不审查。GitHub 总是发送该字段，此项只覆盖被截断的 payload。
- **跳过会记录日志**：因作者原因跳过 delivery 时，两个触发面各输出一条 info 级结构化日志（`reason` 为 `bot_author` 或 `missing_author`，并带作者登录名与 PR 编号），运维可直接看出某个 PR 为何没有审查。HTTP 响应与 delivery 行的 `ignored` 词汇保持不变。
- **评论面守卫顺序**：PR 线程判定与 bot 作者判定都先于提及语法执行，因此 bot 创建的 PR 以及普通 issue 上的评论都不会报告「未匹配到提及」。未同步 App 的 `mention_unresolved` 运维告警相应只保留给非 bot 作者 PR 上的评论。状态码也随之变化：action 在白名单内但缺少必需字段（installation id、repository、issue number）的 `issue_comment` 现在会在作者/提及/参与者判断之前返回 400，这类被截断的 delivery 记录为 `rejected` 而非 `ignored`；action 白名单仍然最先判断。
# Breaking: per-App webhook URL is now `<workspace_id>/<app_id>`
The webhook delivery URL for every GitHub App is now
`<origin>/webhook/<workspace_id>/<app_id>` — the workspace's stable id and the
App's local row id, both immutable internal identifiers. The old single-segment
`/webhook/<uuid>` route is **retired with no compatibility path**: GitHub keeps
delivering to the old address and receives a **404** until the App's Webhook URL
is updated.
**Upgrade step (required).** After deploying, open each App's settings card
(`/dashboard/<workspace_id>/apps/<github_app_id>/settings`), copy the
**Webhook URL** it prints (both segments are shown on the card, including the
Local App ID), and paste it into the GitHub App's settings → Webhook → Webhook
URL. Until then the App receives no events.
Migration `0038` rebuilds `github_apps` to drop the now-duplicate
`webhook_path` column (SQLite cannot drop a `UNIQUE` column, so this is a
table rebuild inside the migration transaction — a brief write lock on a small
table; every row survives). No data is migrated: the two URL segments already
exist in the database.
- **登录开放；工作区是创建出来的，不是被分配的。** 部署级的登录名名单已删除：任何完成
  OAuth 回调、且未被记录为移除的 GitHub 账号都会获得一条 `role = 'member'` 的 `users` 行，且不加入任何
  工作区——除非运维者关闭了 `signup_open`（关闭意味着不再新建行，已有行的登录照常登录）。
  已登录但没有任何工作区的用户会落在 **创建工作区** 表单
  （`POST /dashboard/api/workspaces`）：它生成小写的 `ws_…` 工作区，并在同一事务内把
  创建者设为该工作区的 `owner`。该表单始终渲染；当运维者关闭了工作区创建
  （`workspace_creation_open`）时，提交会被 409 `WORKSPACE_CREATION_CLOSED_REFUSAL` 拒绝，
  设置页只显示通用的创建失败提示。
  创建工作区是没有待接受邀请的登录进入工作区的唯一途径——同一个设置页也会列出待接受邀请
  并接受它——之后还可以通过角色变更转移所有权。创建成功后直接落在新工作区内（`201` 会给出
  `/dashboard/<ref>/apps`），因此不依赖「唯一工作区」解析能否在存在第二个工作区时命中。
  没有自动加入，也没有「首位用户成为唯一工作区管理员」的回退；此后权限一律按工作区判定。
- **部署接线去掉名单**：两个 workflow 只删除该白名单的必填变量门禁、部署后设置断言与
  它的 `--var` 传参；部署形态与运维者传参保留。自托管副本的手工部署直接用
  `wrangler deploy`。
- **工作区角色变更仅限 `owner`，所有权通过「提升」移交。** 角色变更现在也可以指向
  `owner`：现有 `owner` 把已在工作区内的 `admin` 或 `member` 提升为 `owner`，然后自行
  降级即可——没有单独的移交操作。`admin` 仍可邀请、撤销邀请、移除普通 `member`，但不能
  变更任何角色，也不能移除 `owner` 或另一名 `admin`（403——即使该 owner 是最后一名，
  也返回 403 而不是 409）。
- **最后一名 `owner` 不能被移除或降级**；唯一 `owner` 自我降级返回 409，已有第二名
  `owner` 后同样的自我降级被允许。移除最后一名 `owner` 同样返回该 409，即使操作者就是
  该 owner（它优先于通用的「不能移除自己」400）。`users.role` 不再参与任何工作区授权判定，
  也不会被写入。
- **移除成员只移除成员关系。** 退出工作区只删除对应的 `workspace_members` 行：账号
  （`users` 行）保留，因此该用户仍可登录、其创建的邀请仍在、可以被邀请进另一个工作区，
  也可以自行创建工作区。部署级的登录封禁（`removed_logins`）仍只由运维者动作写入，绝不
  作为工作区成员变更的副作用。
- **工作区 URL 使用不可变的 id。** Worker 发出的每个链接——外壳 boot 的 ref、运维支持
  落地页、创建目标、`/dashboard` 落地、onboarding 重定向、邀请发现、侧边栏兜底以及
  切换器的选项——现在都使用 `ws_…` 而不是可读 slug，因此重命名工作区不会让任何链接失效。
  `(slug = ? OR id = ?)` 解析与路径匹配判定保持不变：旧的 `/dashboard/<slug>/…` 链接
  仍然指向同一工作区，浏览器 URL 也不会被改写。
- **面向所有者的 slug 编辑入口已删除。**
  `PUT /dashboard/<ref>/api/settings/slug` 及其设置页卡片被直接删除（不是重定向）——
  路径片段不再是租户可改的值，该请求对所有角色都返回兜底 404。slug 的撰写移至平台运维台。
- **所有者改为重命名工作区名称。** 新增仅所有者可用的
  `PUT /dashboard/<ref>/api/settings/name`，接收 `{ name }`，去除首尾空白并受创建时的
  长度上限约束；工作区设置页以名称卡片取代原 slug 卡片。保存后顶栏切换器的标签即时更新，
  无需重新加载，也不会改写路径。
- **平台运维台撰写 slug。** 运维者可通过
  `PATCH /_internal_admin/api/workspaces/:id/slug` 设置工作区的可读 slug，校验规则与原先
  面向所有者的路由一致（字符形状、保留字、冲突，包括「slug 不得等于其他工作区的 id」），
  并在同一事务内写入一条 `workspace.slug.set` 审计行。工作区表格在名称旁显示 slug，
  并提供行内编辑操作。

### Fixed

- **审查 Check 在投递被接受时挂载，并在给出结论后立即收口。** Check 尝试现在在投递路径上认领并创建 `in_progress` 运行——在 `REVIEW_QUEUE.send` 之前，而不是位于消费方的准入块内——因此挂载不再等待队列与冷启动沙箱，被准入的消息也会找到一条已释放的行，而不是与创建者抢跑。webhook 最多等待挂载 2.5 秒；超过后照常入队，挂载在调用上下文上继续完成。若消息在挂载释放该行之前就被准入，消费方会在 250 毫秒后重试一次接管（仅当该行仍由投递持有者持有；正在运行的审查持有者与已冻结意图绝不重试），并可接管已静默 5 秒的投递持有者。已释放的挂载行带有两分钟的宽限到期时间，因此若无人接管，每分钟的协调器会在那时接手——而不是等到一小时窗口到期。在执行前就被跳过的投递——幂等命中、发布日志交接、App 暂停——会把已挂载的运行以 `neutral` 结清并写明跳过原因，而不是让它在一小时窗口到期时变红。结清按载荷的 head SHA（即挂载所用的提交，而非检出的提交）与挂载记录在行上、并随消息携带的投递标识定位——因此只会关闭自己那次运行的 Check，绝不会误关重复投递的那条（即使挂载超出内联预算、稍后才释放该行）——并且不会让该 head 退役：被重试或恢复的投递仍会认领新的 generation 并运行自己的审查。并发守卫拒绝只在最后一次（终态）拒绝时结清（并写明拒绝原因；前三次重试不结清，因此重复投递绝不会关掉正在运行的那次审查的运行），而之后被准入的重试仍会认领新的 generation 并获得自己的运行——neutral 结清不会让 head 退役。若该 App 的 Checks 客户端已经就绪，跳过路径会自己发送这一次更新；对已暂停的 App（其门禁要求零凭据/零 GitHub 调用），跳过路径只冻结意图，由每分钟的协调器在下一轮发送。被准入的消息通过同一套带围栏的认领接管该行（epoch 递增，执行截止收窄为 900 秒执行窗口），并用自己的 handle 就地收口该运行；若接管发生在 begin 预算耗尽之后，则把行重新释放，而不是把一个无人等待的 handle 返回出去。改动前的预发环境实测：挂载延迟等于排队延迟——四个 PR 分别为 10 秒、3 分 20 秒、16 分 45 秒与 15 分 31 秒；给出结论后的收口耗时 122 秒与 113 秒，因为七天里 85 次尝试中有 69 次记录为 `terminalize_outcome = 'no-handle'`：消费方从未持有 handle，其第 12 步的收口因此根本无法执行。被拒绝的挂载（没有 Checks 面、token/GitHub 拒绝、run id 写入失败）只产生一条经脱敏的 `check_attach_failed` warn，既不改变 `accepted` 应答也不影响入队；被接管方抢先完成的释放不算失败。同一 head 的重复投递、队列重投或 synchronize 事件仍不会创建第二次运行。
- **begin 预算在 attach 期间耗尽时，Check 不再等到执行期限。** consumer 的 2 秒预算可能在 create 与 attach 写之间耗尽，于是已创建的 run 被 attach、handle 却被交回一个无人等待的 promise，attempt 便挂在一份 900 秒的活租约上，无人能收口。改动前的生产数据：269 次 attempt 中有 108 次落在 `terminal - created = 904–965 秒`（即执行期限），615–900 秒区间为空。现在与 attach 之前的情形一样交回 recovery——run id 已持久化，reconciler 会直接接管该 run，约一分钟内收口，而不是等到期限。
- **已决定的 Check 不再空等 15 分钟执行窗口**：审查发布后，若某个 Check 的结论已冻结，而冻结它的写入方已静默两分钟，恢复流程即可接管该行，无需等 900 秒的声明到期。结论尚未决定的 Check 仍保留其声明直到执行截止时间，因此仍在运行的审查不会被抢先接管；接管的租赁 epoch 递增，会让先前写入方的迟到写入被拒绝。
- **Check 现在会带上门禁结论。** `checks.update` 把冻结的 title 与 summary 当顶层字段发送，而 GitHub 只从 `output` 读取，因此每次收口都只剩名字加结论，冻结文案（`Review gate met for <sha7> (round N): verdict "ship it", score 100 (floor 80; allowed: ship it).`）从未到达 PR。现已嵌套进 `output`，适配器自己的参数类型也改为该形状，不再自造 API 会丢弃的字段。
- **Check attempt 会记录收口原因。** `review_checks` 新增 `terminalize_outcome` 与 `terminalize_elapsed_ms`（迁移 `0052`，已在 review-lifecycle 规范中登记）：`completed` 仅当行内证明终态发送已落地（`observed = desired` 且意图已冻结、非 `in_progress`）；`handed-off` 表示 hook 返回但无此证明，涵盖 fence 拒绝的冻结与 `completeCheck` 无法确认两种情形——两者都会把 attempt 交回 recovery；另有 `budget-exceeded`、`hook-failed`、`no-handle`（begin 预算耗尽，consumer 从未拿到 handle）。此前这些出口只写 `log.warn`，导致撞到 900 秒执行期限才收口的行不留任何分支证据。
- **检查在审查开始时出现、并在发布后约一分钟内结束**：Check 尝试改为在准入时认领——在并发守卫接受消息之后、创建容器与克隆 PR 之前——使用投递携带的 head SHA 或 PR 头水位，因此冷启动沙箱不再掩盖一次运行最初五分钟的状态。若权威检出的提交与该认领不一致（处理期间发生 force-push），早期运行会以 `superseded` 关闭，并在实际检出的提交上重新认领；命中幂等的重复投递会先关闭其运行再 ack。认领现在位于既有 15 分钟执行窗口的开端（Cloudflare Queues 单次调用上限，既不放宽也不是可调项），因此该窗口覆盖容器阶段而不被拉长。
- **放弃终端 `checks.update` 时立即释放尝试，而不是等执行截止**：当消费方的 terminalize 预算耗尽、hook 抛出异常、检出的提交与已认领的 head 不一致，或发布日志的交接取代了本次审查时，生命周期只在尚未冻结任何结论时才写入兜底意图（`superseded` 失败或通用的未确认失败），且该条件写在 UPDATE 谓词里——已冻结的结论（例如来自发布证明的成功）及其精确摘要绝不会被覆盖。随后以 `remote-unconfirmed` 与第一档 60 秒退避把尝试交还恢复通道：不发送任何远端请求，若恢复通道已接管则为空操作。Check 恢复协调器新增独立的每分钟 cron（顶层 Worker 与每个具名环境都要声明），失败巡检与发布协调器仍保持十五分钟，因此被释放的尝试通常约一到两分钟后收敛（第一档退避 + 下一次每分钟触发），而不是在执行截止后的下一个整刻钟。放弃路径可通过结构化日志 `check_terminalize_budget_exceeded`、`check_terminalize_failed`、`check_abandon_released` 诊断。
- **审查发布后检查即完成**：terminalize hook 现在拥有独立的 10 秒预算（spec §7.10），不再与 begin hook 共用 2 秒上限，其 Promise 交给队列调用的 `ctx.waitUntil`，因此缓慢的 `checks.update` 会在调用返回后继续完成，而不会随 isolate 一起被回收。PR 不再需要等 15 分钟的恢复 cron 才看到检查结束；超时会记录一条 warn，且不会阻塞审查。
- **Both Check budgets are operator settings**: the terminalize wait and the bounded `checks.update` now come from `review_runtime_settings` (`review.check.terminalize_timeout_ms`, `review.check.update_timeout_ms`), read once per message and editable on the Runtime console page with one audited save. The former source constants survive only as the documented absent-row defaults (10 s for the inline wait, 5 s for the single `checks.update` send), and a save is refused unless the inline wait exceeds the configured send budget — the rule is relational, so raising the send bound raises the wait it requires. The pipeline no longer depends on a redeploy to bound a slow Check.
<!-- CN -->
- **两个检查预算改为运维配置**：terminalize 等待与受限的 `checks.update` 现在读取 `review_runtime_settings`（`review.check.terminalize_timeout_ms`、`review.check.update_timeout_ms`），每条消息读取一次，并可在 Runtime 控制台页面通过一次带审计的保存修改。原源码常量只保留为文档化的缺行默认值（内联等待 10 秒、单次 `checks.update` 发送 5 秒），且保存时内联等待必须大于所配置的发送预算——规则是关系性的，调高发送上限也会相应抬高所需的等待值。流水线不再需要重新部署才能约束缓慢的 Check。
- **未真正到达 GitHub 的 Check 拒绝不再消耗一次 recovery attempt，因此一次瞬时 token mint 失败不会再把运行中的 Check 判死。** reconciler 过去把每一次 `unavailable` 的读取或更新都记成一次失败尝试；连续五次凭证 mint 失败就会把活着的 attempt 推到 `local-error`/`terminal_ms`——选择器此后永不回看——而 GitHub 上该 run 仍是 `in_progress`。生产实测：一条 Check 挂了四个多小时，`last_error` 为 "gave up after 5 attempts … no review-write Checks client for this App"。读取与终态更新的「可证明零派发」拒绝现在与 create 通道一致，在身份栅栏下交还 claim：不计 attempt、不设退避、立即重新到期。凭证解析自身的脱敏文本也进入 reason，`last_error` 因此能指出原因，而不是把所有失败压成 "no client"。
- **真正跑满执行窗口的 Check 行为不变**：确实派发过并耗尽窗口的 attempt 仍在期限处收尾。
- **持久化 scope 之后被改名的仓库，不再永久冻结 Check。** GitHub 对 token 的 `repositoryNames` 做精确匹配，而 REST 路径本身会跟随改名，于是旧名让每一次 scoped mint 都 404，而持久化身份又是不可变的。生产实测：某个仓库在几分钟前改名，其 PR 上的 Check 挂了四个多小时仍是 `in_progress`。`review-write` 的 mint 现在在 404 时重试一次，仍用同一 installation、同一权限集，只是不再按仓库收窄；`sandbox-read` 保持 fail-closed。
- **等待发布证明的检查不再越过该次尝试自身的截止时间**：检查尝试在等待发布证明期间会把认领（claim）交还，并把到期时间设为首个退避档位——现在这一到期时间被钳制在该次尝试的执行截止时间上。此前若截止时间落在该档位之内，该行在档位走完前都不会被选中，PR 的检查会停在 `in_progress` 超过本应结束的最后期限。现在该行在截止时刻即到期，并在之后的第一趟对账中得出结论。
- **一条机器人提及评论最多触发一次审查**：`issue_comment` 作业现在携带该评论自身的 id（`comment_id`，来自 `comment.id`），并在入队**之前**写入一行 `comment_trigger_claims`（迁移 0048_comment_trigger_claims.sql）——拒绝第二次投递的是该行的主键，而不是 KV 的 get-then-put：无论是并发投递，还是在 KV 快路径 24 小时 TTL 过期之后到达。流水线会在任何昂贵步骤之前原子地消费该行，因此队列重投、outbox 重发或重复投递都只确认而不启动第二轮审查。发送失败会删除该行，让 GitHub 的重试可以重新声明；若在写入与发送之间崩溃，cron 扫描会重发超过重试窗口的 `queued` 行，并把达到尝试上限的声明置为 `expired`。已消费的声明永不再执行：失败的评论触发审查通过发布新评论（新 id）重跑，而不是重放。缺少可读评论 id 的作业行为完全不变。重试窗口、尝试上限与单轮重发上限是 `review.comment_claim.*` 下的运维设置（admin runtime 页面），默认 300000 ms / 3 / 20。
- **应用详情页「最近投递」面板以审查结论优先**：该面板原为原始「最近 5 条」时间线，而旁路事件（`check_run`、`ping`）比审查流量高几个数量级且恒为「已忽略」，五行全被它占满，健康的 App 也看起来卡在「已忽略」。现在按与应用列表健康列相同的结论分层排序（`ok` / `paused` / `rejected` 优先于 `ignored`），层内仍按时间从新到旧；存储行不变，仅有旁路流量的 App 也照常列出最新几条。面板说明文案不再声称「最近 5 次投递」。
- **部署工作流现在会传递平台运营 allowlist。** staging 与 production 部署都会读取 `PLATFORM_OPERATORS` 仓库变量并写入 Worker var；此前工作流从不读取它，导致 `/_internal_admin` 对任何调用者都返回 404。
- **PR diff 现在真正到达 Worker。** diff 步骤把 `gh pr diff` 重定向到
  `/workspace/pr.diff`，读取的却是 *exec 的 stdout*——重定向后它必然为空，于是
  可信证据目录是用空字符串构建的，每个被选中的历史问题都被判为不可证明，整轮只能
  对从未展示给 seat 的行发布 `unverifiable (no-evidence)`。该命令现在既写文件
  （仍是 numstat 的来源），又通过与 recheck 文档相同的受限通道读回：前 2 MiB，
  随后是 `wc -c` 溢出标记。超限仍不产生切片、行内评论退回 base 过滤，整轮从不丢弃。
- **无法证明任何行的 diff 捕获如实上报，而非伪造结论。** 空捕获要与同一轮的 numstat
  对照判断：读不到任何内容而 numstat 显示有 diff，是捕获失败；两者都为空则是真正
  无改动的 PR，属于正常一轮而非丢失捕获。超限的 diff 存在却无法证明任何行；读回
  缺少标记行则说明通道损坏。以上情况都让整轮标记为 `context-incomplete`，并打出
  `diff_capture: "empty" | "overflow" | "unreadable"` 警告，而不是为每一行发布
  看似确定的 `no-evidence`。
- **空 diff 现在直接确认，而不是让评审失败。** 对空的 diff 文件，`git apply
  --numstat` 会把它当作无法解析的输入而拒绝，于是 `base..head`（或整个 PR）没有
  任何改动的轮次在 sandbox 阶段失败并被重试。现在由同一轮对该文件的读取来判定这个
  退出码：空文件按既有“无改动”结论确认——不发布、不写评审行、不写失败行，首轮
  （`review_no_diff`）与空增量（`review_no_increment`，并让 Check 继续继承上次已
  评审的 head）都是如此；其它非零退出仍然失败，并同时给出 git 的 stderr 与 diff
  文件状态。
- **Git 阶段失败不再回显凭据**：diff、增量 diff 或 numstat 步骤失败时，上报的 stderr 尾部除了按形态抹除凭据样式的文本，还会精确抹除本次会话实际使用的密钥值——不匹配任何形态规则的凭据也不会随失败消息进入日志或持久化的失败记录。
- **洞察图表按实测宽度渲染**：不再把固定 560px 的 SVG 拉伸到宽卡片上（导致设计好的刻度文字被放大）——宽度由 ResizeObserver 实测容器获得，静态/SSR 与不支持 ResizeObserver 的 WebView 仍使用固定尺寸。
- **图表日期标签固定为数字 M/D 格式**：所有语言共用同一格式，不再随应用语言变化。
- **洞察趋势卡现在与所选窗口的桶粒度一致**：7/30 天窗口读取新增的按天趋势序列（零填充日桶）；90 天窗口保持周桶，并按堆叠图所用的同一网格零填充——趋势图与分布图的桶计数始终一致。
- **过大的增量抓取现在降级为整份 diff 的轮次，而不是让评审失败。** 复审轮次通过
  compare API 抓取增量，而它执行与 `gh pr diff` 相同的 20,000 行上限，因此较大的
  `base...head` diff 会被拒绝，并让 sandbox 阶段每次尝试都失败。现在增量的返回先落到
  临时文件，只有真正拿到结果才替换本轮已有的整份 diff；被拒绝的情况会被分类：本轮
  记录一条结构化警告，写明原因与停在哪一步，并丢弃 `since` 事实（不再保留该 diff
  已不支持的说法），改为评审本轮早就抓到的整份 diff。其它任何增量失败仍然失败，并
  保留各自独立的原因（退出码、脱敏后的 stderr 与 diff 文件状态）。
- **此前轮次已判定的会话会在后续轮次重新验证后自动解决**：Inspector 自己的发布评论（bot 作者、正文以 review/degraded 标记开头）不再计入抓取的 issue 讨论，模型上下文、抓取时摘要与解决侧摘要因此共享同一域，发布评审不会再让它自己验证过的快照失效。recheck 轮换现在还会选中仍然持有未取代且未终结关联（`pending`、`retry`、`needs-recheck`、`local-error`）的 `addressed` finding——seat 会在真实轮次中按**当前** HEAD 与讨论重新核验这些关切，再由常规解决通道用本轮自己的已验证快照解决。关联变为 resolved/abandoned 后该 finding 退出轮换；每条被选中的行仍会推进 `last_scheduled_ms`（不会饿死后面的行）；覆盖统计把扩展后的集合计入（`totalOpen` = 可复查行数），已发布的 `assessed + invalid-output + omitted = selected` 恒等式保持成立。解决栅栏改为要求 finding 仍为 `addressed` 且本行自带 addressed 判定，而不再要求 `last_publication_id`——因为已判定行再次被评估时 seen upsert 不会更新其 publication。取代、所有权、覆盖、HEAD/对话/issue 摘要栅栏与变更确认全部保持不变，因此复发、被取代的关联或人类回复依旧失败关闭。
- **被限流的 provider 校验现在如实说明，而不再猜测账户已欠费。** 密钥校验对 429 返回独立原因 `rate_limited`：provider 限流了本次请求，未对密钥作出判断，未存储任何内容。429 的响应体完全不再读取 — Gemini 对单纯的限流和真正耗尽的额度都返回 `RESOURCE_EXHAUSTED` 与 “Quota exceeded. Please check your plan and billing details”，从外部无法用任何词面区分两者。现在的判定阶梯是：401/403 → `invalid_key`（403 的账单限制仍表示“该密钥不能做这件事”），402 → `quota_exhausted`，429 → `rate_limited`，其余非 2xx 仍走既有的 credits/quota/billing 响应体判定 → `quota_exhausted`，否则 `unexpected_response`。本条同时引入两个此前不存在的判定：`quota_exhausted` 本身，以及 402 与“错误体指明 credits/quota/billing 的非 2xx”这两种情况 —— 在本改动之前分类器只有 `invalid_key`、`unreachable`、`unexpected_response`、`unsupported_provider` 四种结果，这两类都会被报成 `unexpected_response` 或 `invalid_key`。内置 models 端点、内置探活与自定义 provider 探活这三条验证路径仍共用一个分类器。中英双语都补上了新文案：说明本次请求被限流、未对密钥作出判断，并在账户确实耗尽时保留额度耗尽这一可能原因。
- **发布响应丢失时改为正常恢复，不再一路退避**：当审查评论的发送结果未知时，恢复流程会重读 PR 会话，寻找可能已经发出的那条评论。该读取此前会过滤掉 Inspector 自己发布的评论——恰恰就是它要找的那条——于是每次尝试都报告「未找到完全匹配的发布」并持续退避直至尝试上限，已发布的评论因此停留在未记录状态，只能由运维人工排查。现在该读取可按调用选择包含自身发布，且只有这条恢复通道这样做；讨论摘要与模型上下文的域保持不变，未变更的 PR 在改动前后摘要逐字节相同。
- **每一次失败的复核轮次都会说明原因**：单行的 `error` 不再越过席位归因链，被拒绝的席位调用也会保留已结束子进程的中止原因、stderr 尾部与退出码；两条失败出口共用同一条归因链（`structuredOutput.error` → `abortReason` → `error` → stderr 尾部 → 退出码），不再只给出一句 seat-failed 文本。
- **单行不合格不再丢弃整轮重审。** 重审文档校验现在区分两级不信任。文档级故障
  （schema 错误、HEAD 过期、`results` 非数组或超出上限、重复行 ID、行 ID 不在
  targets 内）仍然整份文档失败。行级内容故障现在只丢弃该行：它进入 `rejected`，
  worker 将其呈现为 `unverifiable/invalid-output`，其余行正常被接受并发布。
  此前一处不精确的引用会连带丢弃该轮所有其他评估。
- **引用比对宽容格式噪声。** `addressed` 引用现在按规范化后比对——CRLF/CR→LF、
  逐行去尾随空白、去掉一个尾随换行——而不再要求逐字节相等，因此不可见的尾随
  空白不会再让正确引用失效。其他资格规则不变：行号范围、slice 归属与完整性、
  原始范围相交、结构变更要求仍然生效——并且 `removed-code` 的「旧行已从新侧
  消失」判断同样规范化，因此对仍然存在的代码多加一个尾随空格，再也无法伪造
  一个从未真正修复的结案。规范化永不挽救空白引用：纯空白的 `quote` 会规范化为
  `""`，与空白的被引用行逐字节相等，因此现在直接拒绝，1–4096 的上限也只统计可见
  字符。
- **丢失的重审轮现在可归因。** 席位在每条退出路径上都会写出有界的
  `mstar.recheck-status/v1` 文档——`ok` 携带被拒行 ID 与行数、预算不足时
  `skipped`、失败时带上有界的 reason/error——worker 会在读取文档的同时读取它。
  因此即使容器 stderr 已丢失，未产出可用文档的轮次也会写入一条
  `stage: recheck` 的 `review_failures` 行和一条 D1 日志。席位写出的是已过滤
  的文档，所以正是状态里的 `rejected_row_ids` 让这些行保持
  `invalid-output`，而不是被静默算作 `omitted`；状态 `error` 先脱敏再截断，
  跨过截断点的密钥不会再以碎片形式留存。
- **重审席位现在明确了引用方式与上下文缺口的影响范围。** 其 assignment 现在要求
  从输入文档 `evidence` 目录中**逐字复制**被引用行，而不是凭记忆重打；截断
  只降级依赖缺失上下文的那部分结论，而不是整轮所有行。
- **预算跳过的轮次不再被记成无效输出。** 席位自己写的 `skipped` 状态现在把每个
  选中行记为 `unverifiable/budget`（根本没发送），而不是 `invalid-output`
  （发送后被答坏）；worker 在解析时就把状态的 `reason`/`error` 截断，因此 D1 的
  失败文本与日志字段是同一个上限值。worker 自己的 §7.3 尺寸预算同理：被预算排除在
  输入之外的行同样从未发送，因此即使没有文档也应记为 `budget`——并且该轮仍会输出
  自己的账目行，点名这次排除，而不是把每一行都静默记成无人应答的
  `invalid-output`。别的 HEAD 写下的状态、或点名了本轮从未发送的行的状态，都不产生
  任何归因。
- **runner 主动取销的一轮不再被记成失败。** 主评审一结束，runner 就会中止尚未完成的
  重审席位，因此该轮之所以什么都没回答，是因为它被停止，而不是因为它运行后失败了。
  这次中止现在报 `skipped`、reason 为 `aborted`，而不再是 `failed`/`seat-failed`：
  worker 不写 `review_failures` 行，所有行保持 `unverifiable/omitted`，轮转时钟不动；
  而真正的席位错误或非 `Error` 拒绝仍然报 `failed`/`seat-failed`。
- **重审文档写失败会被记录，而不是被掩盖。** runner 只有在文档写成功之后才写轮次
  状态；文档写失败时以退出码 1 结束且不输出 stdout（走 worker 的 runner 失败路径），
  因此不会有任何状态把从未送达 worker 的文档报成 `ok`，D1 也不会再把「什么都没发布」
  的轮次留成干净记录。状态错误的脱敏使用 worker 同一份凭据模式表
  （`packages/shared/src/secret-shapes.ts`——两侧共用唯一一份列表）。
- **整轮什么都没交付时状态报 `failed` 而非 `ok`。** 当校验接受了文档、但没有任何一行
  提交行通过时，状态为 `failed`，reason 为 `all-rows-rejected`，因此 worker 会写入
  自己的 `review_failures` 行，而不会把「什么都没交付」的轮次留成干净记录。若文档
  合法、目标非空、却零结果（没有任何行被校验丢弃），那是同一种失败，现在报
  `failed`，reason 为 `empty-result`：该轮可归因，且它发送过的行记为
  `invalid-output`（答坏了），绝不算作 `omitted`（从未运行）。部分行被拒仍是 `ok`
  并携带被拒行 ID。读取时 `rejected` 计数由 `rejected_row_ids` 推导，两个计数面
  不可能互相矛盾。
- **`current-code` 结案必须引用本次变更「新增」的行。** 此前一条未改动的上下文行也能
  证明修复：引用逐字匹配、范围落在 hunk 内，于是引用变更前的代码就把该行结案了。证据
  切片现在携带 `addedNewLines`（该 hunk 中 `+` 行占用的新侧行号），`current-code`
  引用必须命中其中之一；只证明「代码还在」的引用会随行丢弃为 `invalid-output`，
  真实替换则引用 `replaced-code`——它的旧侧证明本来就要求代码确有变更。
- **empty-result 轮次不再为从未发送的行计费。** 该判定此前覆盖所有未应答行，因此被
  可信目录无法证明的行（或其切片输给了目录字节预算的行）即使席位从未收到，也会推进
  轮转时钟。现在只有真正上过线的行才是 `invalid-output` 并计入已尝试；目录排除的行
  保持 `no-evidence`，目录预算排除的行保持 `budget`，两者的时钟都不动。
- **「旧行已消失」按行判定。** `removed-code` / `replaced-code` 的守卫不再在拼接后的新侧
  块里搜索拼接后的引用：在被引用块中间插入一行会打断整块，从而伪造出一次删除。现在只按
  被引用范围**自己**在新侧对应的那段行判定（包含块内插入的行），要求每一条非空白的
  规范化被引用行都不在其中：插入因此仍然不能证明任何删除，而真实替换可以通过——范围内
  残留的相同上下文行、以及仅仅在 hunk 别处重复出现的同一段文字，都不会再让它看起来
  「还在」。
- **尺寸预算按真正上线的输入判定。** §7.3 字节预算此前用所有候选行的证据来衡量每一行，
  其中包含本轮即将被丢掉的行，因此早先被排除的行即使证据集随后缩小也再也回不来。现在
  每一行只用已接受的行所带的证据来衡量：被丢弃的邻居不贡献切片，唯一被排除的是确实放不进
  最终输入的行。
- **状态 `reason` 是封闭词表。** 只接受 `budget`、`aborted`、`all-rows-rejected`、
  `empty-result`、`seat-failed`、`invalid-document`（两侧共用一个常量）。worker 的逐行
  账目正是按这些字面值分支，因此词表外的值在读取时被丢弃，而不是静默走进某个分支。
- **丢失的重审文档会说出真实原因。** 席位报告 `ok`、但文档在读取侧失败（缺失 / 超出上限 /
  校验失败）时，此前会写入 `error: "ok: null: null"`；现在读取原因排在最前，且零字节的
  文档读作 `absent`：席位什么都没写，因此不会把它从未产出的负载格式错误算到该轮头上。
- **过期的丢弃记录不再抹掉真实答案。** 当状态点名了某行、而存活的文档也给出了该行的答案时，
  以答案为准，而不是覆盖成 `unverifiable/invalid-output`。
- **发布覆盖行只统计席位真正给出的回答。** 被校验丢弃的行是「已尝试」的，轮转时钟
  （`last_assessed_ms`）照常前进，但它从未被真正评估：覆盖行与该轮的账目日志字段
  只统计携带文档结果的行，一轮再也无法声称席位从未交付的重审数量。生命周期时钟
  仍然包含已尝试的行，因此公平轮转不变。每个被选中的行只会落在其中一个条目下——
  `assessed`、`invalid-output` 或 `omitted`，即 `assessed + invalid-output + omitted
  = selected`——中间一项正是闭合表使用的标签，所以覆盖行与表格行不会互相矛盾。
  校验丢弃且没有可用行 ID 的行，按其位置归到已发送但无回答的那一行，而不是报成
  `omitted`；状态现在携带 `rejected_unnamed`（一个计数——这种丢弃无法被命名），
  因此即使文档已被 runner 过滤，归因依然成立。该计数由席位自述、没有上限，因此会被
  夹到它合法能声称的行数（已发送、无回答、未命名）；超出的部分被忽略，并以
  `rejected_unnamed_ignored` 记录，绝不会摊到席位从未收到的行上。
- **超大 hunk 内的 finding 仍保有局部证据。** 超过 80 行切片上限的 hunk 不再被整体
  排除（那会让它内部的每个 finding 永久成为 `no-evidence`）：它按连续 ≤80 行切成
  多个窗口，离原始关注行最近的优先，每个窗口的起始行号直接来自 hunk 头的行号算术。
  窗口内的引用可校验通过；窗口外的引用仍然失败。
- **`recheck` 与 `usage` 失败不再触发告警。** 定时失败扫描此前统计窗口内所有
  `review_failures` 行——查询没有任何 stage 条件，且 `recheck` 当时还不是可选
  stage——因此两类归因行都可能为正常发布的评审唤来 on-call：预算跳过 / 席位失联 /
  文档无效的重审轮，以及用量事件写入失败但评审继续的轮次。现在两个阶段都在告警
  统计之外，也都不计入单个 PR 的失败数量。单个 PR 的失败历史两者都会列出，让丢失的
  计量记录和「未产出可用文档」的重审轮在 App 详情页各自保有可见面。阶段清单只在
  `src/contracts/failure-stages.ts` 写一次，并插值进扫描与仪表盘查询；失败历史
  查询完全不带 stage 条件。
- **复核轮次能在预算内完成**：复核席位改用所属审查档位自身的墙钟（quick 300 秒、default 600 秒、deep 900 秒），不再使用会在读取途中杀掉它的固定 180 秒；该墙钟再以外层守卫减去 60 秒发布尾部为上限，因此实际生效的上限为 300 秒、540 秒和 780 秒。失败轮次的状态错误现在会记录子进程的 `abortReason`、stderr 尾部或退出码，超时可直接从 D1 归因，而不再只有一句 `unavailable`。
- **大型重审轮现在按席位的上下文预算来提问。** 此前席位的 assignment 会原样嵌入整份
  `mstar.recheck-input/v1` 文档——最高可达 512 KiB 输入上限、约 131k–150k token 的 JSON——
  于是大轮次索要的提示远超一次性席位可靠容纳的量，`yield` 永远不会到达
  （`failed / seat-failed`、状态 `unavailable`；I-000396）。现在提问被裁剪到有界预算内：
  所有 target 与 discussion 始终保留，证据切片在预算内原样保留——先保证每行一个切片，
  因此裁剪只会饿死预算从未覆盖到的行，绝不会因为排序而饿死后面的行。证明未被保留的行，
  席位被要求回答 `unverifiable`/`context-incomplete`，绝不允许没有保留证据的 `addressed`；
  并且校验以席位实际收到的目录为准，引用被裁剪切片的行会按行名丢弃，不会被当作
  `addressed` 发布。文档级校验与严格输出 schema 均不变。
- **无法提问的轮次会被记录，绝不照样派单。** 当仅 targets 加 discussion 就超出预算时，
  不会启动任何席位：该轮报 `skipped`/`budget`，附带点明所需与可用字节数的有界错误，
  worker 因此把每个已发送行记账为 `unverifiable/budget`，而不是把 180 秒窗口花在一次
  注定空手而归的调用上。
- **提问预算是运维可配项。** `review.recheck.assignment_max_bytes`（默认 `65536`，
  范围 `8192..262144`）是运维控制台上的系统运行参数，每轮读取一次并作为 runner 顶层
  输入字段传入——冻结的 `mstar.recheck-input/v1` 文档不变。窗口更大的模型因此无需重新
  部署即可承受更大的提问。
- **被移除的登录无法被重新创建**：登录自己的建行逻辑（`signInCreateUser`）带有 `WHERE NOT EXISTS（移除记录）`，因此 OAuth 回调无法为 `removed_logins` 中记录的登录创建 `users` 行。
- **墓碑作用于在线账号时阻止的是新建邀请，不是登录**：仍然存在 `users` 行的登录可以继续登录并保留成员关系，墓碑之前发出的待接受邀请仍可被接受；只有新建邀请会被拒绝。在该行被删除之后，登录才会被拒绝。
- **移除没有产品内入口**：任何 owner 都无法撤销墓碑。邀请接口会返回 409 `invite.login_removed`（dashboard 只显示通用的邀请失败提示），而唯一会清除墓碑的写入者（`createUser`）没有生产调用者——墓碑由部署运维者直接在 D1 中维护。**退出工作区不是移除**：那只会删除 `workspace_members` 行，账号、既有邀请与 GitHub 登录均不受影响。
- **持久化的 runner 失败文本现在按真实 UTF-8 字节数报告 stdout。** `runnerFailureDetail` 之前用 `String.length` 加 `B` 后缀，因此输出过非 ASCII 内容的 run 会被低估——按 UTF-16 代码单元计数，而不是 UTF-8 字节。现在与相邻的 git 阶段详情一致，统计方式相同；stdout 为空时仍显示 `0B`。
- **runner 输入改走 exec 的 stdin 管道**：`--input` 文档不再拼进 shell 字符串，而是以 base64 写入容器步骤的 stdin（`base64 -d > '<路径>'`）。当评审轮次的发现足够多时，编码后的文档会超过 Linux 单参数 128 KiB 上限，`execve` 返回 `E2BIG`，此后每一轮都在 `stage=sandbox`、`timeout` 尚未启动时失败。写文件步骤非零退出仍会判定该轮失败。
- **接近单参数上限的命令直接拒绝，并给出可读错误**：`runCommand` 在启动容器或任何进程之前，按 UTF-8 字节测量命令与各 env 值，命令超过 96 KiB（env 单值 8 KiB）即拒绝。错误信息只给出实际大小与上限，不回显命令内容，因此超限步骤可以定位到功能本身，而不再是平台的 `E2BIG`。
- **沙箱镜像不再从 GitHub 的 release 资产 CDN 获取工具链。** `github.com/…/releases/download/…` 对 Bun 与 gh CLI 资产返回 `504`，导致镜像构建失败，进而使 staging 部署失败。重试无法恢复：从构建网络发出的 8 次尝试全部返回 `504`，而 `github.com`、`codeload` 与 `git` 均正常。Bun 改从官方 Docker Hub 镜像按 digest 固定复制（仍为 1.4.0，以 `bunImageDigest` 与 `bunVersion` 一并声明），gh 改从 GitHub 自己的 apt 源安装。Docker Hub 本就是该 Dockerfile 的硬依赖——基础镜像与 sandbox shim 都从那里复制。
- **gh CLI 有意从 GitHub 的 apt 源非固定安装。** 2026-11-08 对该源的四次探测中，2.98.0 与 2.103.3 可解析，2.90.0 与 2.80.0 返回 404，说明旧版本在该源上并无可靠的长期可获取性，把版本写进文件名的 URL 可能让未来的冷构建变成 404。镜像因此安装该源当前提供的版本，并把解析到的 `bun`、`gh` 版本写入 `/etc/mstar-image-versions`——仅构建日志无法从运行中的执行器查询。`gh` 是唯一未记录在 `OMP_SANDBOX_IMAGE_PINS` 中的构建输入，该取舍写在类型注释里。
- **镜像中移除 `unzip`。** 它原本只用于解开 Bun 的 release zip，而该 zip 已不存在；文件中没有其他解包动作。
- **参数异常的拒绝响应不再在设置页打印 `[object Object]`。** 映射型 400 响应体的两个读取点——共享的设置/固定项操作解析器与密钥校验路径——此前仅凭 `typeof === "object"` 就把 `params` 断言成 `Record<string, string | number>`，于是当服务端返回的参数值是对象或数组时，本地化句子会把 `String(value)` 插进去（`[object Object] 不是受支持的 provider…`），或留下未填充的 `{provider}`。现在只有每个值都是字符串或数字时才接受该参数表；否则该读取点放弃 keyed 文案，改渲染自己的通用提示，绝不回落到原始 JSON 响应体。
- **仪表盘外壳固定在视口内。** 侧边栏与顶栏不再随页面滚走：外壳与内容区均为视口高度且不滚动，只有页面主体是唯一的纵向滚动容器。窄屏仍保留流式侧栏列。
- **打印仪表盘页面不再被裁成一屏。** 固定在视口内的外壳在屏幕上仍保持侧边栏与顶栏不动，但在打印媒体下解除固定高度与隐藏溢出，打印输出会延展到完整内容。
- **审阅线程恢复绑定与解析**：两处身份/锚点形状不一致，曾让每一条关联永远停在 `pending`。GitHub 通过 REST 把本 App 自己的登录名报成 `<slug>[bot]`，而 GraphQL `author.login` 只给裸 `<slug>`，所有权比较却只认带后缀的形式——于是每次发现都判成 `unknown`/`foreign`，thread、comment、review 三个 id 从未被写入。线程所有权与 review 存根身份现在同时接受同一身份的两种形状，并仍要求 `Bot` 作者类型；只读发布恢复则完全不再信任登录名文本——复制的正文不构成作者证明——改用 GitHub 在抓取到的评论上给出的已认证「查看者即作者」标记，因此与 App 同名的人类账号无法通过。另外，新建行审阅返回的评论改为按评论正文中可信的线程标记匹配到对应 finding，因为该端点返回的 `line`、`original_line`、`side` 全为 null；路径+行号锚点只作为没有可读标记时的兜底，未知或重复的标记绝不凭空构造映射。端点不变，请求次数不变。
- **评审会话现在可以收尾**：复查轮会在抓取讨论之前，先绑定每条既有发现对应的评审会话；因此即使最初的发送响应丢失、没有存下会话 id，该对应关系也能获得经过验证的解决结果，而不是一直保持未关闭。该过程每轮审查有上限，未能覆盖到的对应关系会留待后续轮次。新建行内评审的评论 ID 改为从该评审自身的 comments 连接读回——GitHub 的 create-review 响应不带 comments 数组，没有这些 ID 就无法把已发布的评论匹配回对应发现。读取失败只会让捕获保持未确认，不会让整轮审查失败，也不会凭空编造结果。
- **触发模式选择在保存成功后立即回显**：应用设置的触发模式控件不再在保存成功后高亮滞留旧值——保存请求成功返回（成功即已写入）后新模式立即高亮，不再等待后台刷新；保存失败时仍会从已存模式重新同步。
- **Escape 关闭你最后打开的那个用量面板**：即使重渲染为该面板换上了新的关闭回调，Escape 依旧关闭最后打开的面板。
- **工作区 `check_min_score` 审计记录工作区实际生效的下限。** 此前即使存储值不可读、
  从未生效，账本的 `before` 也会写成平台默认值（60）。现在读取方不信任的任何值都记录为
  缺失状态（`null`），账本只记录工作区真正运行过的下限。
- 当工作区的默认评分下限无法读取时，连接 GitHub App 不再显示笼统的“数据库拒绝了写入”：连接页面会指明无法读取的是工作区设置、说明未存储任何内容，并链接到工作区设置页面，修复后重新提交即可。真正的数据库故障仍保留原有提示。
- **部署存在多个工作区后，App 创建仍然可用。** 创建权限现在按请求所指工作区判定
  （在该工作区为 `owner`/`admin`），而不再依赖在出现第二个工作区时就不存在的「部署唯一
  工作区」。SPA 的创建按钮提交到当前页面的工作区前缀，所选工作区随签名 state 与加密
  hold 一路传递，因此 App 落在操作者开始流程的那个工作区。多工作区部署上未指明工作区的
  请求现在返回 `409 {"code": "workspace_required", …}`（页面导航时返回同款错误页），
  而不是裸 `403`。
- **创建按钮不再静默消失。** 调用方无法执行该流程时，SPA 显示禁用的控件并给出原因——
  当前工作区的角色，或缺少工作区——两种语言均有文案。
- **`/dashboard` 落到真实路由。** 拥有多个成员关系的登录会跳转到其第一个工作区（成员
  关系按名称、再按 id 排序）的 Apps 页，而不是已退役的 `/dashboard/apps`，侧边栏导航
  也跟随该工作区。
- **运维审计顺序测试变得确定。** 同一请求批次写入的 `audit_events` 行共享毫秒级时间戳，
  因此测试改用 `rowid`（写入顺序）而不再用随机 UUID 主键打破并列。

### Removed

- **破坏性变更——部署级审查总闸已删除。** `REVIEW_ENABLED` Worker 变量不再存在：
  没有读取方、没有 env 声明、没有文档表格行、没有 `keep_vars` 说明、没有测试夹具。
  唯一的审查控制是 per-App `github_apps.review_enabled`（dashboard 的 Pause/Resume
  开关），任何部署级取值都无法冻结全部租户的审查。除此之外行为不变：
  `review_enabled = 1` 的 App 收到 webhook 会入队，`0` 的 App 返回 2xx 且零入队。
- **仍保留 `REVIEW_ENABLED=false` 的部署，会在本次 Worker 上线的那一刻恢复审查——
  除已经暂停的 App 之外。** 该值已无读取方，因此再也冻结不了任何东西：
  `review_enabled = 1` 的 App 会在下一次 webhook 时开始真实审查，而已处于
  `review_enabled = 0` 的 App 仍然保持冻结。**部署之前**，请对每个你要继续保持冻结的
  App 施加三种停止手段之一：暂停它（在其 dashboard Settings 页把 `review_enabled`
  置为 `0`）、在 dashboard 中停用它（`POST /apps/:slug/disable` 会置
  `status = 'disabled'`，停用的 App 在 webhook 面返回 404），或在 GitHub 侧 suspend
  该 App。不存在部署级总闸。**升级提示：** 请删除残留的 `REVIEW_ENABLED` Worker 变量
  （以及可能设置过的同名 GitHub Actions 变量）——已无任何读取方，留着只会暗示一个
  已不存在的控制手段。

## [1.0.0-alpha.2] - 2026-09-14

### Changed

- **应用设置页新增 GitHub 信息卡**：展示头像、可点击直达 GitHub 设置页的 App 名称、描述与 App ID——数据由服务端以 per-App App JWT 从 GitHub 拉取，D1 缓存 + 24 小时惰性刷新，GitHub 不可达时优雅降级。
- **Provider 选择器重构**：214 项平铺下拉改为输入即筛选的 combobox（完整键盘可达），新增「常用提供方」分组（Anthropic、OpenAI、Google Gemini、GitHub Copilot、xAI）置于目录模板之前；中文术语统一为「模型提供方」。运行时/ BYOK 机制零变化。
- **模型链微交互**：新建链的 draft tab 标签随链名称输入实时更新；「放弃」按钮移入保存行，改为清晰可见的 outline 样式。
- **审查记录统计区图表化**：按严重程度/按类别统计改为计数柱图，每周趋势改为审查/发现双系列图（带日期轴与图例）——手写 SVG、零新依赖、适配明暗双主题。

## [1.0.0-alpha.1] - 2026-09-07

### Added

- 新增 **GitHub Actions 发版链**：手动触发的 **Release prep** workflow 汇稿 changelog 片段、bump 版本面、验证并开启 `release vX` PR；merge 后触发 **Release** workflow，在 merge commit 上复验并打 annotated tag、创建双语 GitHub Release。发版与部署完全解耦——staging 自动化不受影响。
- 建立**双语 changelog 片段协议**（`.changes/`）：每次变更随代码提交 EN/CN 成对片段，发版时汇稿进 `CHANGELOG.md` / `CHANGELOG_CN.md`，并按已发布版本归档。
- **版本可见性**：`/healthz` 上报部署版本，仪表盘同步展示（单源 `package.json#version`），一致性由 `release:validate` 钉住。
- **发版↔部署对账**：release notes 记录部署的 Worker Version ID、Sandbox 镜像 digest 与 deploy run 链接（来自 deploy evidence）——绝不阻断 tag，证据缺失时显式标注。

### Baseline

- **以真实代理会话执行自动 PR 评审**：每次评审都在一次性 Cloudflare Sandbox 容器内运行多席位编码代理会话（克隆 → 评审 → 销毁），镜像内不烘焙任何密钥。
- **审查管线**：GitHub webhook 进入 Hono Worker 网关（per-App 路由 + 签名验证）→ Cloudflare 队列 → Sandbox 执行 → PR 上单条 upsert 评论，结构化 `mstar.review/v1` 发现存入 D1。
- **审查引擎**：`/amazing-pr-review` 多档位评审（quick / default / deep），含分类发现、行级评论、模型链降级与评审版本记录持久化。
- **运营硬化**：per-App Sandbox 镜像管理、固定 provider 允许清单、限流、Cron 监控与 fail-closed 审查语义——配置错误的 App 用自己的凭据大声失败，绝不波及他人凭据。
- **洞察能力**：发现指纹去重与 per-App Health 报告，将存量发现转化为复发与质量信号。
- **部署自动化**：GitHub Actions 全链——PR CI、staging 自动部署（secrets 注入、D1 迁移、部署后冒烟、镜像 digest 记录）。
- **Dashboard 平台化**：一套部署即可注册并运营任意多个 GitHub App，各自拥有访问控制、BYOK provider 密钥、模型链与运营面（暂停/恢复、设置、成员管理）。
- **Dashboard 体验**：en / zh-CN 双语 Vite SPA——shadcn 视觉地基、信息架构重设计、per-App Sandbox 镜像注册选择与反馈驱动的打磨。

