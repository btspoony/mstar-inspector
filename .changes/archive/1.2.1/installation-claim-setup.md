---
category: Added
---

- **Installation claim from the GitHub setup URL**: the App manifest now registers `setup_url` at `{origin}/setup/{appId}`, an App-level URL because one GitHub App has one setup URL and every consumer of a shared App is redirected to it. After installing, GitHub returns the installer to a zero-JS confirmation page that names the installation's GitHub account and renders one form per eligible workspace; submitting the form (a signed, single-use intent token) starts the existing OAuth step-up, which still proves the signed-in manager administers the installation account before any binding is written. A single eligible workspace also confirms explicitly, so a navigation link alone can never start a claim. The manual bind for existing shared Apps is unchanged, and an existing owned App needs no claim to review.
- **App-level claim state and copy**: the App detail reports the installation this workspace claimed, names a claiming workspace only when it is another one, and offers a manager the copyable setup URL. The install hint and the operator note distinguish automatic return from manual claim and state that an App created before the manifest field needs its GitHub App **Setup URL** updated.

<!-- CN -->
- **通过 GitHub setup URL 完成安装认领**：App manifest 现在注册 App 级 `setup_url`（`{origin}/setup/{appId}`）——一个 GitHub App 只有一个 setup URL，共享 App 的每个安装者都会被送到同一地址。安装完成后 GitHub 把安装者带回零 JS 确认页，页面展示安装所属 GitHub 账号，并为每个可认领工作区渲染一个表单；提交表单（签名的一次性 intent token）才启动既有 OAuth step-up，仍由安装账号管理员证明后才写入绑定。只有一个候选工作区时同样需要显式确认，单纯打开链接无法发起认领。已有共享 App 的手动绑定不变；已有自有 App 无需认领即可评审。
- **App 详情展示认领状态与文案**：App 详情显示当前工作区已认领的安装，仅在认领方是其他工作区时标出其名称，并向管理员提供可复制的 setup URL。安装提示与运维说明区分自动返回与手动认领，并写明早于该 manifest 字段创建的 App 需要在 GitHub App 设置里更新 **Setup URL**。
