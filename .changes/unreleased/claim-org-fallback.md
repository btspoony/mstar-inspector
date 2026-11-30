---
category: Fixed
---

- **An organization installation can be claimed again when the membership read is unreadable**: the bind callback still proves the signed-in manager administers the installation's GitHub account. A definitive GitHub answer is honoured — an active admin passes, and a proven non-admin (`member`, pending, or any other role/state) is still refused. Only when GitHub cannot answer at all (a token without `read:org` after a prior grant, an organization that restricts OAuth apps, or a timeout) does it fall back to GitHub's own `GET /user/installations` association check. That check proves the caller's user can SEE the installation; it is not proof of organization administration, which is why it is used only as the unreadable-read fallback. A refused claim renders a dedicated account-admin notice naming the installation's GitHub account, not the sign-in-failed page.

<!-- CN -->
- **组织成员关系读不到时，组织安装重新可以认领**：绑定回调仍会证明登录的管理员能够管理该安装所属的 GitHub 账号。GitHub 的明确答复一律照办——活跃管理员通过；已确认为非管理员（`member`、待处理，或其他任何角色/状态）仍然拒绝。只有当 GitHub 完全无法作答时（此前授权未包含 `read:org`、组织限制了 OAuth 应用，或请求超时），才回退到 GitHub 官方的 `GET /user/installations` 关联检查。该检查证明的是调用者能看到该安装，并非组织管理员身份，因此仅在成员关系读取失败时作为回退。被拒绝的认领显示专门的账号管理员提示并写明安装所属 GitHub 账号，不再使用登录失败页面。
