# 合作者预览版：源码与本地构建

中文 | [English](en/collaborator-preview.md)

合作者通过 [pcj-sudo/CoworkOS-1](https://github.com/pcj-sudo/CoworkOS-1) 的 `release/collab-preview-1` 分支同步。当前源码版本为 `0.1.4-collab.2`。记录 `git rev-parse HEAD` 的结果以标识使用的快照。

## 获取与构建

需要 Node >=22.19.0 和 npm。macOS 桌面构建另需 Xcode Command Line Tools，以及彼此兼容的 Swift 编译器和 macOS SDK；本次验证环境为 Apple Silicon Mac。其他平台的桌面构建与运行未在本次交付中验证。

```sh
gh repo clone pcj-sudo/CoworkOS-1 CoworkOS-1 --no-upstream -- --branch release/collab-preview-1 --single-branch --depth 1
cd CoworkOS-1
git rev-parse HEAD
npm ci
npm run desktop
```

已有检出时，先完全退出 CoworkOS，再同步并启动：

```sh
git switch release/collab-preview-1
git pull --ff-only origin release/collab-preview-1
npm ci
npm run desktop
```

如需从 Finder 启动，运行 `npm run desktop:install-dev`，然后打开 `~/Applications/CoworkOS Dev.app`。

需要本地桌面资源时执行 `npm run desktop:prepare`，生成 CLI、界面资源和原生辅助程序；本地开发启动见 [开发指南](development.md)。执行 `npm run desktop:dist` 可在本地生成 Apple Silicon DMG 和校验值，不会上传。未配置 Developer ID 时为 ad-hoc 签名、未 Apple 公证，目标为 macOS 14+ arm64；首次启动按系统提示及“隐私与安全性”批准，不关闭 Gatekeeper。不需要运行发布、上传或 npm publish 命令。若 Swift 提示 SDK 与编译器版本不匹配，应安装或通过 `SDKROOT` 选择兼容 SDK，而不是跳过编译检查。

后续更新以此 GitHub 分支的提交为准。安装版的应用内更新指向上游 npm 源。

## 首次配置子智能体

先在「设置 → 模型连接」填写自己的 API 地址、模型 ID 和 API Key。打开右栏「智能体团队」，在 Claude Code 或 Hermes 对应行点「配置」。安装 CLI 后，选择跟随主智能体或指定一条独立模型连接，再点「测试并启用」。已接入后可以通过「管理」切换、重新测试或停用。

Claude Code 的模型网关需要支持 Anthropic Messages，也可以使用 Claude Code 自己的 CLI 登录。Hermes 安装需要本机 `uv`。Codex 通过本机 CLI 安装和登录后会出现在可用列表中。[子智能体接入说明](subagent-backends.md) · [uv 安装说明](https://docs.astral.sh/uv/getting-started/installation/)

## 数据与本次改动

配置自己的模型连接及密钥，不使用发布者的密钥或工作区。首次运行前备份已有数据，建议使用独立系统账号；应用默认数据位置与正式版共用，见 [数据布局](task-workspace-layout.md)。

- 导入 Codex 会话的发现、选择、原生媒体、原件保留、续聊压缩及删除后重导入。
- 新建会话的上下文准备、手动压缩与相关会话操作。
- 会话标题和整轮耗时预估，以及辅助请求的有界重试、取消和安全终态诊断。
- 对应侧栏、会话视图、桌面恢复与回归测试；修复零实例应用的打开操作和同进程记忆并发写入。
- 可重现的 PPTist 对应源归档，以及第三方许可收集和来源核验。
- Claude Code、Hermes、Codex 和 Pi 的可用状态，Claude Code 与 Hermes 的右栏引导及独立模型连接。

已有导入会话的格式升级未替用户执行，不是启动时自动迁移，需另行显式操作。升级前备份，不以覆盖旧记录来修复历史。

## 已验证与限制

源码交付以对应 commit 的验证记录为准。另一台 Mac 的首次启动、同学实际使用的模型网关和系统授权需要在目标机器上验收。[测试分层](testing-local-run.md)

默认轻量桌面配置会从原有公开组件源准备 CAD/Blender；普通会话可在下载期间继续。组件不会随 fork 分支复制，来源与许可见 [应用与组件](optional-components.md)。

自有代码采用 [MIT](../LICENSE)，第三方依赖保留各自许可，见 [第三方声明](../THIRD_PARTY_NOTICES.md)。如后续自行分发 App，仍须保留 PPTist 对应源码、AGPL 许可和第三方许可，并独立完成 [Mac 发布要求](mac-release.md)；本次源码交付不代替这些义务。
