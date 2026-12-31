<div align="center">

<img src="assets/logo.svg" alt="Morning Star Inspector" width="96">

# [Morning Star Inspector](https://github.com/btspoony/mstar-inspector)

用于自动化 PR 审查的自托管 GitHub App

[English](README.md) / 中文

[![CI](https://img.shields.io/github/actions/workflow/status/btspoony/mstar-inspector/ci.yml?branch=main&style=flat-square&label=CI&labelColor=black)](https://github.com/btspoony/mstar-inspector/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-MIT-white?labelColor=black&style=flat-square)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/btspoony/mstar-inspector?color=c4f042&labelColor=black&style=flat-square)](https://github.com/btspoony/mstar-inspector/commits/main)

</div>

**mstar-inspector** 是一个自托管的 GitHub App：PR 一旦打开或更新，即刻触发云端自动审查。每次审查作为真实的
多席位 coding-agent 会话运行在隔离的 Cloudflare Sandbox 容器中，结果以单条 upsert 评论回到 PR，结构化
findings 落入 D1 供后续分析。

- **一份部署，多 App 共用** —— 通过 dashboard 注册任意数量的 GitHub App；每个 App 拥有独立的 webhook URL（`/webhook/<workspaceId>/<appId>`）、加密凭据、BYOK provider keys 和模型链
- **隔离执行** —— 每次审查运行在一次性 Cloudflare Sandbox 容器中（clone → review → 销毁），镜像内零密钥
- **结构化结果** —— 审查产出 `mstar.review/v1` envelope（verdict + 分级 findings）持久化到 D1，为后续去重、复现统计和健康分析提供数据层
- **findings 生命周期跨轮保留** —— 未解决的 findings 跨轮存续：每轮将它们对照当前代码与讨论重新验证，结果呈现在同一条总体评论中，且只自动 resolve 那些 Inspector 能证明属于自己、且被积极修复的 review thread（finding 的 *addressed* 处置从不等同于 *resolved* 的 GitHub thread）
- **按仓库的触发模式** —— 在仓库的 **评审配置** 页设置 **审查触发**，工作区默认在 **所有仓库**：`open`（`opened` 与 `ready_for_review`）、`every_push`（默认——再加上 `synchronize` 与 `reopened`）或 `manual`（从不自动审查）；任何模式下，PR 作者或仓库所有者在 PR 评论中 @提及 App 的 bot（`@your-app-slug`）即可（重新）启动一次审查；由 bot 账号（登录名以 `[bot]` 结尾）创建的 PR 遵循工作区级 **Bot PR 模式**（位于 **工作区设置 → 配置**）：`ignore`（默认）、`allow_list`（仅白名单中的外部 bot 登录名）或 `all`（所有外部 bot PR），且本 App 自身的 bot 账号与 bot 评论始终排除
- **审查规则与范围** —— 自定义审查规则、忽略路径 glob、目标分支过滤与审查输出语言，支持工作区默认值与按仓库覆盖；当无进行中的复核（recheck）且全部变更文件都被忽略时，审查以零模型调用短路返回
- **受保护的仓库内指令** —— 严格从 PR 基提交 SHA（绝不从 PR head 或工作树）读取 `.mstar-inspector.md` 或 `.github/mstar-inspector.md`，有界且脱敏，文件缺失或不可读时 fail-open
- **可执行的审查产出** —— PR 评论内嵌可折叠的 **Fix prompt for AI coding agents** 区块；发现项反馈（`helpful` / `false_positive` / `intentional` / `noisy_style`）可晋升为工作区或仓库规则；**质量洞察** 提供真实可信的生命周期、复核、成本、分类、热点、按 Bot 及反馈准确率指标
- **重新审查入口与静态徽标** —— 工作区 App 管理员可在 PR 详情页一键重新审查当前 head，审查评论附静态 `[Rerun review]` 链接指向同一确认页
- **Remote MCP** —— 无状态 `/mcp` 服务，支持 MCP 客户端通过 OAuth 2.1 PKCE 浏览器连接或工作区 bearer token 访问 10 个工作区级工具；SaaS 上需要 Pro 套餐，自托管完全开放
- **套餐** —— 在 SaaS 上，Free 工作区成员上限为 5 人，Pro 工作区拥有无限成员，Remote MCP 需要 Pro；自托管部署运行在无成员上限的 `unlimited` 套餐上
- **设计上 fail-closed** —— 暂停的 App 不再启动新的审查（包括其模型运行）、发布与行内评论创建；只有有界的[恢复例外](docs/deploy.md#lifecycle-recovery-7111)可以完成已授权的工作，且仅限仍处于活跃状态的 App。每个 App 必须自带 provider key 与模型链：配置缺失的 App 审查会大声失败，绝不动用别人的凭据

## 架构

```mermaid
flowchart LR
    D["Dashboard SPA<br/>注册 App · BYOK keys · 模型链"] -->|"per-App 加密凭据"| DB[("D1 存储")]
    GH["GitHub webhook<br/>POST /webhook/:workspaceId/:appId"] --> WH["用该 App 的 secret<br/>验签"]
    WH --> Q[("Queue")]
    Q --> CO["Consumer"]
    CO --> SB["Sandbox 容器<br/>clone → 多席位 agent 审查"]
    SB --> CM["单条 upsert PR 评论<br/>+ advisory Check Run"]
    SB --> DB
```

一份部署服务任意数量的 GitHub App。每个 App 通过 dashboard 注册，自带加密凭据、provider key（BYOK）
与模型链，存放在 D1——部署层不存在共享的审查凭据。入站 webhook 按工作区与 App 路由
（`/webhook/:workspaceId/:appId`），审查在一次性 Sandbox 容器中逐个运行，每个结果都以结构化形式
（`mstar.review/v1`）落入 D1，供去重、复现统计与健康
分析使用。

部署形态只有一个开关：`DEPLOYMENT_MODE`——`self-hosted`（`wrangler.jsonc` 顶层默认值，用于你自己的
副本）或 `saas`（本仓库自己的多租户服务）。代码层没有默认值：未设置或拼错会在启动时明确失败。你几乎
一定需要 `self-hosted`；另一种形态的说明面向运营方，见
[`docs/deploy.md` § Deployment mode](docs/deploy.md#deployment-mode-deployment_mode)。

## 快速开始

把某个定版 release 部署到你自己的 Cloudflare 账号：

> 前置：[Cloudflare](https://developers.cloudflare.com/workers/) 账号（Workers + D1 + Queues + Containers）、GitHub 账号、本地
> [Bun](https://bun.sh) ≥ 1.4.0。完整 runbook——Cloudflare 资源初始化、D1 迁移、secrets 清单、go-live
> checklist——见 [`docs/deploy.md`](docs/deploy.md)。

1. **锁定定版**——发布的版本以 tag 形式提供（见 [Releases 页面](https://github.com/btspoony/mstar-inspector/releases)）；部署某个 tag 即部署该份源码，sandbox 容器镜像也会在该 checkout 上于部署时重新构建：

   ```bash
   git clone https://github.com/btspoony/mstar-inspector && cd mstar-inspector
   git checkout <tag>          # 例如 v1.0.0
   bun install
   ```

2. **创建你自己的 Cloudflare 资源**并渲染本地配置——仓库里的 `wrangler.jsonc` 是公开占位模板（`__STAGING_KV_ID__`、`__STAGING_D1_ID__` 以及 production 占位符）；不要把真实 id 直接写进去，而是保存在 gitignored 的 `wrangler.local.jsonc` 中：

   ```bash
   wrangler queues create review-queue
   wrangler queues create review-dlq
   wrangler queues create review-signal-queue
   wrangler kv namespace create IDEMPOTENCY_KV   # 新 id → STAGING_KV_ID
   wrangler d1 create mstar-inspector-db         # 新 id → STAGING_D1_ID
   wrangler r2 bucket create mstar-inspector-review-input   # 私有 R2 bucket → wrangler.jsonc r2_buckets

   export STAGING_KV_ID=<your-32-hex-kv-id>
   export STAGING_D1_ID=<your-d1-uuid>
   bun scripts/render-wrangler-config.ts --out wrangler.local.jsonc
   ```

   本仓库自己的 CI 读取六个 GitHub Actions Variables——`STAGING_KV_ID`、`STAGING_D1_ID`、`PROD_KV_ID`、`PROD_D1_ID`、`PROD_ROUTE_HOST`、`PROD_ZONE_NAME`——并在每次部署时渲染 `./wrangler.deploy.jsonc`；详见 [`docs/deploy.md` § Wrangler config template and rendering](docs/deploy.md#wrangler-config-template-and-rendering)。

3. **应用 D1 迁移并打开审查路由门禁**——全新部署读取到的 `review.route.workflow` 为 `off`，在该幂等门禁 SQL 执行前，所有队列投递都会被拒绝：

   ```bash
   wrangler d1 migrations apply mstar-inspector-db --remote --config wrangler.local.jsonc
   bunx wrangler d1 execute mstar-inspector-db --remote --config wrangler.local.jsonc --file scripts/review-route-gate.sql
   ```

4. **设置 Worker secret 与 R2 review-input 配置**（Worker 层命名，直接设置——不经过 GitHub Secrets；两个随机值用 `openssl rand -base64 32` 生成；OAuth App 为 GitHub **OAuth App**，回调地址 `{origin}/dashboard/oauth/callback`）。审查用的 GitHub App 不是 Worker secret——后面通过 dashboard 按 App 注册。准入签名还需要第 2 步创建的私有 R2 bucket：设置下面两个 R2 presign Worker secret，并在渲染后的 `wrangler.local.jsonc` 中设置 `REVIEW_INPUT_ACCOUNT_ID` 与 `REVIEW_INPUT_BUCKET_NAME` 两个 `vars`（不要改受版本控制的 `wrangler.jsonc` 模板；`REVIEW_INPUT_ACCOUNT_ID` 默认为空，`REVIEW_INPUT_BUCKET_NAME` 已指向该 bucket）——见 [`docs/deploy.md` § R2 review-input bucket prerequisite](docs/deploy.md#r2-review-input-bucket-prerequisite)：

   ```bash
   wrangler secret put GITHUB_OAUTH_CLIENT_ID --config wrangler.local.jsonc
   wrangler secret put GITHUB_OAUTH_CLIENT_SECRET --config wrangler.local.jsonc
   wrangler secret put DASHBOARD_SESSION_SECRET --config wrangler.local.jsonc
   wrangler secret put DASHBOARD_ENCRYPTION_KEY --config wrangler.local.jsonc
   wrangler secret put R2_PRESIGN_ACCESS_KEY_ID --config wrangler.local.jsonc
   wrangler secret put R2_PRESIGN_SECRET_ACCESS_KEY --config wrangler.local.jsonc
   ```

5. **构建、部署、验证**——`/healthz` 会回报部署的版本，可直接确认线上跑的就是你 pin 的 tag：

   ```bash
   bun run build:spa        # 必需——SPA 产物不进 git
   wrangler deploy --config wrangler.local.jsonc   # 同时构建/推送 sandbox 容器镜像
   curl https://<your-worker>/healthz   # {"ok":true,"version":"vX.Y.Z"}
   ```

   `wrangler deploy` 从 `wrangler.jsonc` 顶层 `vars` 取 `DEPLOYMENT_MODE`（`self-hosted`）——对自托管副本
   是正确取值。部署形态开关见[架构](#架构)一节。

   无需任何登录名单：登录对任意 GitHub 账号开放，第一个进来的人创建工作区并成为其所有者——见
   [`docs/deploy.md`](docs/deploy.md) § 6。

6. **登录并创建 GitHub App** —— 访问 `https://<your-worker>/dashboard`，用 GitHub 登录，走 **Create GitHub App**
   manifest 流程。它会在你的账号上创建 GitHub App（per-App webhook URL 形如
   `{origin}/webhook/<workspaceId>/<appId>`），把 PEM 与 webhook secret 加密存入 D1，并展示需要你在
   GitHub 侧设置的准确 webhook URL。

7. **配置 Bot** —— 在该 dashboard Bot 页（`/dashboard/<workspaceRef>/bots/<botId>`）添加审查模型所需的
   provider API key（BYOK，加密落 D1）和模型链。App 的 GitHub 身份设置（名称、client id/client secret、
   webhook、可见性）位于 `/dashboard/<workspaceRef>/apps/<appId>?tab=settings`。缺这些的 Bot 审查会
   fail-closed——见 [Per-App 配置](#per-app-配置)。

8. **添加仓库** —— 打开 **仓库**，选择 **添加仓库**。选中 App、确认安装，然后添加要评审的仓库。新仓库继承当前 **所有仓库** 的默认值（新工作区出厂为审查开启、触发模式 `every_push`）。尚未添加的仓库里的 PR 会得到 `200`，且不会开始审查：不入队，也不写 PR 台账行。

9. **提交 PR** —— 在该仓库开一个（或更新一个）PR。**审查触发**在该仓库的 **评审配置** 页修改，工作区默认在 **所有仓库**。设为 `manual` 时开 PR 不会触发审查，但 PR 作者或仓库 owner 在 PR 评论中 @提及 App 仍会触发。

   审查在 sandbox 容器内运行，结果以单条评论出现在 PR 上（upsert——force-push 不会产生评论刷屏）。

## 审查如何运作

- **Per-App 路由**：GitHub 把 webhook 送到 `POST /webhook/:workspaceId/:appId`。Worker 解析该工作区与 App、用该 App
  解密出的 secret 验签，入队一条带 App 身份的审查任务。审查没有其他入口。
- **Bot PR 策略**：由 bot 创建的 PR 按工作区策略判定（与目标设置在同一路径实时读取）：`ignore`（默认）跳过所有 `[bot]` 创建的 PR，`allow_list` 仅放行工作区白名单中的外部 `[bot]` 登录名（最多 50 项），`all` 放行所有外部 bot PR。本 App 自身的 bot 登录名（`<appSlug>[bot]`）始终排除，评论中的 bot 发送方始终忽略，App slug 未同步时 `allow_list` 与 `all` 均 fail-closed。该策略同时适用于 PR 自动触发与由人工 @提及机器人触发的 bot 创建 PR 评论。
- **所有者允许名单**：已退役。`0057` 把它挪到目标上，`0067` 删除了 `allowlist_enabled` 与 `target_owner_allowlist`。投递不再因仓库所有者被拒绝。见 [`docs/deploy.md` § Check gate, and the retired owner allowlist](docs/deploy.md#check-gate-and-the-retired-owner-allowlist)。
- **GitHub App 可见性（visibility）**：App 是公开还是私有并没有 API 字段，因此元数据刷新以匿名方式探测（`GET /apps/{slug}`：`200` 为公开，`404` 为私有；其它响应保留已存值；从未探测过的 App 读作 `unknown`），并把结果缓存为 `github_visibility`。`404` 也可能是 slug 缺失或改名所致，因此 `private` 只是界面提示。准入从不读取该缓存。
- **Queue → Sandbox**：Cloudflare Queue consumer 在一次性 Sandbox 容器里 clone PR 并运行多席位 agent 会话——见 [Agent 运行时](#agent-运行时)。
- **用途受限的凭据**：Worker 从单一认证点铸造两份 installation grant，各自限定在一个仓库。Sandbox
  总是拿到 `sandbox-read` grant（`contents: read`、`metadata: read`、`pull_requests: read`——最后一项
  覆盖 `gh pr diff` 步骤，该步骤正是以此 token 运行），且 Worker 在使用前会校验*返回*的 capability，
  越权或未限定范围的 token 会 fail-closed，永远到不了审查容器。GitHub 写操作走独立的 `review-write`
  grant。
- **权限**：App manifest 请求 `contents: write`、`metadata: read`、`pull_requests: write`、
  `issues: write`、`checks: write`。`contents: write` 只为一个 Worker 专属用途存在——resolve 已被积极
  验证的、属于 Inspector 自己的 review thread——不授予任何模型、push、merge 或代码写入权限。
  `checks: write` 仅为 advisory review Check Run 存在。
- **Advisory Check runs**：符合条件的审查会在被审 commit 上先出现一个进行中的 Check Run
  （名为 `mstar-inspector review`），随后终态化为 `success` 或 `failure`。`success` 的含义是审查
  **已发布且满足该目标的审查门禁**——其 verdict 属于目标的通过 verdict 集合，且 tally 分数不低于
  目标的分数下限。门禁是目标的有效 `check_min_score` 与 `check_pass_verdicts`（目标跟随工作区时用工作区默认值；工作区下限为 NULL 时读作 80）。不跟随的目标使用自己的下限，列默认值仍是历史的 80。只有 verdict 属于通过集合（默认 `ship it`）且分数达到该下限的
  审查，才能通过门禁。确认的降级发布、发布未确认、
  执行失败，或已发布但未达门禁的审查，均为 `failure`。结论**绝不是**批准、merge 门禁或
  `REQUEST_CHANGES` 等价物，App 也从不请求这些。结论由持久化的发布证据加上已应用的 review 决定，
  而非代码路径。Check 失败从不阻塞或拖延审查本身。summary 会说明属于哪种情况——因门禁失败时会
  写明 verdict、分数、下限与允许的 verdict 集合。仅当 `dashboard.public_origin` 解析为非 null、该 App 与仓库存在活跃的
  目标行，且工作区未启用 `suppress_public_repo_badge` 或 PR 台账行证明 `repo_private = 1` 时（fail-closed：缺失、`NULL`
  或 `0` 的 `repo_private` 均省略），Check Run 才携带 `details_url` =
  `${public_origin}/dashboard/${encodeURIComponent(workspaceRef)}/repos/${encodeURIComponent(targetId)}?tab=pull-requests&pr=${owner}/${repo}/${prNumber}`
  （不含 `&rerun=1`，不含 token、secret 或执行状态）；否则省略 `details_url`。分支保护始终**由用户控制**
  ——本 App 不配置、不要求、也不推荐任何 required status check。
- **同名 Check 可能出现两次运行**：本地 attempt fencing 不是外部 exactly-once（RL-12）。若一次创建
  attempt 未被确认——响应丢失，或 refusal 在请求发出后才落地——该 attempt 由 recovery **只读**结算：
  采纳并终态化，绝不创建第二个 run。`external_id` 是关联字段，不是服务端幂等键，因此**同一 commit
  的后一次 attempt**（带新 `external_id` 的新 generation）会创建自己的 run 而不是采纳前一次。GitHub
  上会看到该 commit 的**两个 `mstar-inspector review` 运行**，**最新的适用 attempt** 才是权威——它携带
  最新的持久化证据。重复运行不是重复审查，也绝不是重复发布的理由。
- **addressed 不是 resolved**：finding 由类型化代码证据判定为 `addressed`；GitHub thread 只有在 Worker
  证明 thread 属于自己（不透明的 Inspector 关联 + App 自身的认证身份）、复核了被审 HEAD 与当时检查的
  确切对话、并从 GitHub 收到确认的 `isResolved` 之后才 `resolved`。失败、歧义与过期上下文会让该行
  保持 open 且可见，而不是宣称已 resolve。
- **崩溃安全的发布**：完整发布 payload 在任何 GitHub 变更之前先私密地暂存在 D1。若崩溃或 API 故障
  打断了发送或随后的数据库落库，15 分钟 cron reconciler 会从该 journal 完成发布——或重试一次已授权
  的 thread resolve——不重跑已付费的审查，带界重试并有可见的终态放弃状态。契约：
  [`docs/specs/feature/review-lifecycle.md`](docs/specs/feature/review-lifecycle.md) §7。

> 上述生命周期、凭据与恢复行为由实现的范围化行为测试与静态检查覆盖。线上 GitHub / GitHub App 行为
> ——尤其是返回的 installation grant 与远端 thread resolution——**未在本仓库验证**：未授权任何线上
> 范围化运行（spec §7.13）。

## 审查规则、范围与仓库内指令

每个审查目标独立解析四个字段——工作区持有默认值（位于 **所有仓库** → **评审配置** 的 **审查规则与范围**），每个仓库的 **评审配置** 页可按字段覆盖或恢复继承：

- **自定义审查规则** —— 注入审查提示词的自由文本审查指令（最多 4,000 字符）。
- **忽略路径 glob** —— 路径匹配 glob（`*`、`**`、`?`；线性时间匹配）的 diff 块与发现项会被过滤；当无进行中的复核（recheck）且全部变更文件都被忽略时，审查以零模型调用短路返回。
- **目标分支过滤** —— 非空分支模式列表只放行基分支匹配的 `pull_request` 自动触发（支持 `*`、`**`、`?` glob）；空列表放行所有分支。评论 @提及 与 Check 重跑请求不受影响。
- **审查输出语言** —— `auto`（默认）、`en`、`zh-CN`、`ja`、`ko`、`es`、`fr` 或 `de`。

**受保护的基分支仓库内指令：** `.mstar-inspector.md` 或 `.github/mstar-inspector.md` 严格从 PR **基提交 SHA** 读取——绝不从 PR head 分支或工作树——并限制白名单路径、有界大小、不拆分代理对的截断与密钥脱敏。文件以 `<repo_base_review_rules>` 围栏块注入，从属于工作区规则与输出 schema，文件缺失或不可读时 fail-open。

## 反馈、Fix Prompt 与重新审查

- **PR 评论中的 Fix Prompt** —— 可执行的发现项在整体审查评论内渲染确定、已脱敏、围栏安全且受长度预算约束的可折叠 **Fix prompt for AI coding agents** 区块，按 `must-fix` → `should-fix` → `may-fix` 排序（默认排除 `nit`；无可执行发现项时省略），包含文件/行号、标题、正文摘要与验证说明。
- **Dashboard 复制 Fix Prompt** —— PR 详情页从该 PR 的发现项构建 agent 修复提示词并复制到剪贴板，复制成功或失败均给出诚实反馈。
- **发现项反馈** —— 可为每条发现项记录或清除一个信号：`helpful`、`false_positive`、`intentional` 或 `noisy_style`。反馈对所有套餐开放；写入需要工作区管理员，非管理员看到只读标识。
- **驳回转规则** —— 驳回类信号（`false_positive`、`intentional`、`noisy_style`）生成确定性的晋升候选，内联 **提升为规则** 面板可将其晋升为工作区默认或仓库级自定义规则或路径忽略 glob。
- **一键重新审查** —— 工作区 App 管理员（服务端强制校验 `canManageApp`）可在 PR 详情页重新审查当前 PR head；`?rerun=1` 链接打开确认横幅，页面加载时绝不自动提交。
- **静态重跑徽标** —— 审查评论附加一个纯 `[Rerun review](...)` 链接（绝不写入 PR 描述，不含 token 或执行状态），点击进入同一确认页。当运营设置 `dashboard.public_origin` 解析为 null 时不显示——自托管上未设置即解析为 null（不显示徽标），SaaS 上未设置默认取 `https://inspector.mstar.page`，需显式禁用才隐藏——工作区设置 **在公开仓库中隐藏重跑徽标** 可在公开仓库中隐藏。

## 质量洞察与 Remote MCP

- **质量洞察（Insights）** —— dashboard 的 **Insights** 页在所选窗口内提供真实可信的审查指标：生命周期结果（addressed 率、驳回/噪声率）、按合并级别细分、复核真实性、高频问题分类、热点文件、积分消耗、每个 addressed 发现项的成本与按 Bot 效率。存在发现项反馈时，新增 **准确率** 指标（附各信号计数，无分母时显示 `—`）与 **主要误报类别** 表格；不含反馈摘要的数据渲染保持不变。
- **Remote MCP（`/mcp`）** —— 无状态 Streamable HTTP MCP 服务（协议 `2025-03-26`），SaaS 与自托管部署均可用。MCP 客户端可通过 **OAuth 2.1 授权码 + PKCE（S256）** 浏览器流程连接（RFC 9728 受保护资源与 RFC 8414 授权服务器发现、RFC 7591 动态客户端注册），或使用在 **工作区设置 → 配置** 铸造的工作区 bearer token（`msm_...`）。所有者与管理员最多可铸造、查看并撤销 10 个有效 token；明文密钥仅展示一次，撤销后该 token 的下一次请求立即失败。
- **MCP 工具集** —— 10 个工作区级工具：8 个只读工具（`list_repositories`、`list_pull_requests`、`get_pr_review`、`list_open_findings`、`get_fix_prompt`、`get_quality_insights`、`get_review_rules`、`list_feedback_candidates`）和 2 个状态变更工具（`record_finding_feedback`、`trigger_rerun`）。Token 严格限定在单个工作区；`/mcp` 对缺失、无效或已撤销的 token 返回带 `WWW-Authenticate: Bearer` 的 `401`，对非 `POST` 请求返回 `405`。
- **MCP 权益** —— 在 SaaS 上，铸造 token 以及每次 `/mcp` 请求都要求付费套餐（`pro` 或 `unlimited`）；Free 工作区收到 `403 { "error": "mcp_requires_pro" }`，设置页显示 Pro 锁定提示而非铸造表单。自托管部署上 Remote MCP 完全开放（自托管解析为无上限的 `unlimited` 套餐）。

## Agent 运行时

审查 runtime 是一个极小的端口（`AgentRuntime.runReview()`——单方法，输入进、`mstar.review/v1`
出）。审查命令、席位编排与结构化 findings 全部来自
[mstar-harness](https://github.com/btspoony/mstar-harness) 插件；至于由哪个 coding agent
执行，是可插拔的：

| Runtime | 状态 |
|---------|------|
| [omp](https://github.com/oh-my-pi/omp) | **已内置** —— 当前适配器（`packages/runner/src/runtime-omp.ts`），覆盖全部审查档位（quick / default / deep） |
| dsh 及其它 | 尚未接入 —— 端口即扩展点；新适配器无需改动 webhook / queue / store 管线即可插入 |

## Per-App 配置

审查所需的一切都在 dashboard 的 Bot 页（`/dashboard/<workspaceRef>/bots/<botId>`）**按 Bot 配置**；App 页
（`/dashboard/<workspaceRef>/apps/<appId>?tab=settings`）只负责 GitHub 身份设置（名称、client id/client secret、
webhook、可见性）。不存在跨 App 泄漏的部署级 provider key 或模型链旋钮。

- **Provider key（BYOK）**—— 加密存 D1，只从该 Bot 自己的配置注入审查容器，经内置 provider
  白名单（当前仅有 `opencode`；历史存储的 Anthropic、OpenAI、Gemini、OpenRouter、Groq 等 id 在运行时仍可解析；`ark` 已退役（需配置 `volcengine` catalog template），`cursor` 已移除）。
  其他 provider 可在同一页面声明为自定义 provider。
- **模型链**——逗号分隔的模型选择器，首个 = 主模型，其余 = 回退链；App 拥有默认链以及可选命名链与按席位分配（席位未指定时回退到默认链）。运行器按主/回退故障转移使用模型链——先用主模型，只有失败后才切换到下一个选择器，绝不并行运行多个模型。
- **Fail-closed**——没有链的 App，或链引用了未配 key 的 provider 的 App，审查将以结构化错误 fail-closed（settings 页可见 + `review_failures` 表），且发生在任何 sandbox / token 工作之前。为 App 开启审查前先配齐。

## 运维

- **审查控制**：目标的有效 `review_enabled` 是 dashboard 暂停（目标继承该设置时用工作区默认值）。`github_apps.review_enabled = 0` 仍会暂停该 App。不存在部署级总闸变量。暂停仍返回 2xx 且零入队，webhook 保持健康。清单见 [`docs/runtime-configuration.md`](docs/runtime-configuration.md)。
- **失败语义、回滚、secrets 清单、完整 Multi-App go-live checklist** → [`docs/deploy.md`](docs/deploy.md)。
- **切定版发版** → [`docs/release.md`](docs/release.md) 与 [Releases 页面](https://github.com/btspoony/mstar-inspector/releases)。

> 本仓库另有自己的 staging 与 production 实例，跑在自动部署与发版流水线之后。那套机制面向运营方，
> 记录在 `docs/deploy.md` / `docs/release.md`；它不属于自托管部署的一部分。

## 本地开发

```bash
bun install
bun run typecheck
bun test
```

- 本地 `wrangler dev` 的 secrets 放 `.dev.vars`，渲染配置放 `wrangler.local.jsonc` / `wrangler.deploy.jsonc` / `.wrangler.env`（均已 gitignored）——见 `.env.example`。
- 审查 runner CLI（镜像内入口）：`bun run review --level <quick|default|deep> --input <json-file>` —— 在 stdout 打印 `mstar.review/v1` envelope JSON。
- Sandbox 冒烟：`bun run scripts/sandbox-smoke.ts`（需 `SMOKE_APP_ID` / `SMOKE_PRIVATE_KEY`；见文件头）——它铸造与 Worker 相同的仓库限定**只读** `sandbox-read` grant，返回 capability 越界即 fail-closed；完整 runbook 见 [`docs/deploy.md`](docs/deploy.md#sandbox-smoke)。

## 文档

| 文档 | 内容 |
|------|------|
| [`docs/deploy.md`](docs/deploy.md) | 完整部署 runbook：Cloudflare 资源、D1 迁移、secrets 清单、手工参考步骤、Multi-App go-live checklist、回滚——以及本仓库自己的运营文档（staging/production 自动部署、`DEPLOYMENT_MODE`） |
| [`SECURITY_MODEL.md`](SECURITY_MODEL.md) | 安全模型：信任边界、入口、资产、sandbox 出站锁定与已交付安全控制 |
| [`docs/runtime-configuration.md`](docs/runtime-configuration.md) | 运行时配置清单：全部 system/workspace/target/Bot 设置、`server_flags`、Worker secrets 与部署期绑定 |
| [`docs/release.md`](docs/release.md) | 发版文档：切定版（片段 changelog → `release vX` PR → tag + GitHub Release）、首切 live 验收 checklist、失败与恢复路径 |
| [`docs/specs/`](docs/specs/README.md) | 实现背后的行为 spec（如 [`review-lifecycle.md`](docs/specs/feature/review-lifecycle.md)）——测试与文档引用的契约 |

## 许可

[MIT](LICENSE)
