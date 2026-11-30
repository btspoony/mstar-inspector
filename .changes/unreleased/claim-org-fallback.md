---
category: Fixed
---

- **An organization installation can be claimed again**: the bind callback still proves the signed-in manager can administer the installation's GitHub account, but when the OAuth token cannot read the organization membership (missing `read:org` after a prior grant, or an organization that restricts OAuth apps) it now falls back to GitHub's own `GET /user/installations` association check instead of refusing with "not an admin". A refused claim renders a dedicated account-admin notice naming the installation's GitHub account, not the sign-in-failed page.

<!-- CN -->
- **组织安装重新可以认领**：绑定回调仍会证明登录的管理员能够管理该安装所属的 GitHub 账号；当 OAuth token 读不到组织成员关系时（此前授权未包含 `read:org`，或组织限制了 OAuth 应用），改为回退到 GitHub 官方的 `GET /user/installations` 关联检查，而不是以“非管理员”拒绝。被拒绝的认领现在显示专门的账号管理员提示并写明安装所属 GitHub 账号，不再使用登录失败页面。
