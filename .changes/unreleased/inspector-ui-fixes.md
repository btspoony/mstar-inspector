---
category: Fixed
---

- **Blocked repositories in the repository list:** when a repository's Bot sharing is no longer available, the repository list now shows a danger-toned Blocked status badge instead of Reviewable, matching the repository detail page and the review pipeline in both English and Chinese.
- **Quick Setup form retention:** pasting an API Key or Base URL and verifying models in Quick Setup now keeps that draft intact when switching between Bot cards, switching between an existing BYOK Bot and creating a new one, or reopening the new-Bot form after creating a Bot; choosing "Use existing" for an already-selected BYOK Bot no longer discards Bots added as draft rows.
- **Continue entry on pending App cards:** pending App installations with the next step of choosing Bots now show the Continue entry even when the App's GitHub slug has not synced yet, while only starting a new GitHub installation stays gated on the slug.
- **Feedback on manual installation refresh failures:** clicking refresh or retry on App/Bot installation now surfaces a clear failure message when the re-read returns no installation data, while silent background refreshes keep their existing non-intrusive behavior; Apps list load failures also distinguish installation-projection errors from general loading errors.
- **Clearer chain-save refusal messages:** saving a model chain outside confirmation mode now names the actual refusal rule (a Bot that is not ready versus a Bot whose sharing was revoked), while confirmation mode keeps the installation panel's copy.
- **Readiness copy for unconfigured shared Bots:** a Bot shared with your workspace whose owner has not finished configuring it now shows a dedicated, non-sensitive explanation instead of the misleading "No longer shared with this workspace" message.
- **Accurate model-options failure notice:** when fetching model options fails, the notice now states only that model options are unavailable and that existing chain rows can still be edited and saved, rather than claiming the chain editor is unavailable.
- **Reviewing badge during pending settlement:** a pull request head no longer shows a live reviewing badge while a pending unknown settlement is holding capacity.
- **Credit-lots filter without false empty frames:** switching the credit lots filter between All, Active, and Inactive moves straight to the loading state without flashing a false empty result or stale error, keeping the selected filter and previously loaded rows intact.
- **Keyboard toggle for onboarding estimate breakdowns:** pressing Enter or Space on the estimate breakdown summary inside an onboarding Bot card now expands or collapses the breakdown instead of triggering the outer card's radio selection.
- **Mobile tab strip scroll cue:** at 375px width, the pull-request queue, repository-detail, and App-detail line tab strips scroll horizontally with a right-edge fade cue built from semantic theme tokens, while PR record tabs are horizontally scrollable and the desktop layout stays unchanged.

<!-- CN -->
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
