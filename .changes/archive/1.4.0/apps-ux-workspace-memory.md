---
category: Changed
---

- **Last-used workspace memory**: Remember the workspace a user last switched to in a signed `HttpOnly` cookie so returning to `/dashboard` lands directly in that workspace, falling back to the first live membership if it is no longer accessible.
- **Official default platform App persistence**: Sharing an active App on the official workspace atomically seeds `workspaces.default_app_id` when unset or stale without overwriting an existing valid platform App, and the official workspace's default-App control offers a one-click save action when the selected shared active App is not yet persisted.
- **Apps page empty & Free-plan clarity**: Show the platform-unavailable notice only when no installable Apps are listed (without duplicating the empty-catalog line), and replace the Free workspace's multi-line upgrade card in "My created Apps" with a single centered upgrade prompt and no redundant empty line beneath it.
- **App detail share button state**: Render the App detail share toggle with the `destructive-outline` style and "Stop sharing" label while shared, matching the Bot settings share control while keeping `role="switch"` and `aria-checked`.
- **Concise dashboard copy & spacing**: Trim repetitive helper copy and tighten section spacing across Apps, Bots, Repositories, and Settings pages so actions and state remain scannable.

<!-- CN -->
- **记住上次访问的工作区**：用户通过切换器切换工作区后，使用签名 `HttpOnly` Cookie 记住当前选择；再次访问 `/dashboard` 时自动回到该工作区，若工作区已不可访问则安全回退到首个可用工作区。
- **官方平台默认应用自动持久化**：在官方工作区共享活跃应用时，若 `workspaces.default_app_id` 为空或失效，会在同一批事务中自动写入且不覆盖已有的有效平台应用；当官方工作区当前选中的共享活跃应用尚未持久化为默认应用时，默认应用选择器提供一键「设为默认应用」按钮。
- **Free 方案应用页精简**：仅在可安装应用列表为空且无平台应用时展示「平台应用未配置」提示（不再重复叠加空列表文案）；将 Free 工作区「我创建的应用」下的多行升级卡片精简为居中单行提示，并移除下方多余空状态文案。
- **应用详情页共享按钮状态**：应用处于已共享状态时，详情页共享按钮切换为 `destructive-outline` 样式与「停止共享」文案，与机器人设置页保持一致，同时保留 `role="switch"` 与 `aria-checked` 语义。
- **控制台文案与间距精简**：精简应用、机器人、仓库与设置页面的冗余说明文案并收紧区块间距，突出核心操作与当前状态。
