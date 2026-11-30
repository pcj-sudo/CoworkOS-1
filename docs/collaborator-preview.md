# 合作者预览版

中文 | [English](en/collaborator-preview.md)

此候选由 [pcj-sudo/CoworkOS-1](https://github.com/pcj-sudo/CoworkOS-1) fork 分发，不是 RUC-NLPIR 的官方发行。候选分支为 `release/collab-preview-1`，版本为 `0.1.4-collab.1`；实际发布状态、固定 tag、commit、产物校验值与本次验收结果以该仓库的 GitHub Release 说明及附件清单为准。

## 使用与更新

仅供 macOS 14+、Apple Silicon（arm64）Mac 小范围预览；Intel Mac、Windows 和 Linux 不在本次安装包支持范围。下载 Release 的 DMG，核对 SHA-256，安装到 Applications；无需安装 Node、npm 或源码。此候选使用 ad-hoc 签名，没有 Developer ID 签名或 Apple 公证。首次启动按 macOS 系统提示和“隐私与安全性”批准，不通过关闭 Gatekeeper 或清空系统权限来安装。详见 [安装指南](getting-started.md)。

配置自己的模型连接及密钥，按需授予系统权限。不要使用发布者的密钥或工作区。首次测试建议备份已有数据，并使用独立系统账号；应用默认数据位置与正式版共用，见 [数据布局](task-workspace-layout.md)。

本候选只通过 fork 的 GitHub DMG 手动更新，不发布 npm 包或独立自动更新 feed。现有应用内更新仍指向上游 npm 发布源，不用于获取本 fork 的后续候选；请从同一 fork 的 Releases 获取新版本。不要把不同候选安装包覆盖为同一个版本。

## 本次改动范围

- 导入 Codex 会话的发现、选择、原生媒体、原件保留、续聊压缩及删除后重导入。
- 新建会话的上下文准备、手动压缩与相关会话操作。
- 会话标题和整轮耗时预估，以及辅助请求的有界重试、取消和安全终态诊断。
- 对应侧栏、会话视图、桌面恢复与回归测试。

已有导入会话的格式升级不是安装时自动执行的迁移，需另行显式操作；升级前备份，不以覆盖旧记录来修复历史。

## 验收与限制

源码构建、确定性测试、浏览器测试、打包 smoke、真实模型和另一台干净 Mac 安装是不同证据。以 Release 中逐项记录的实际结果为准；未执行、失败或跳过的检查不能记为通过。本地假模型测试不证明真实模型服务、语音录入、系统控制权限或模型质量；发布者不能代替合作者完成另一台机器的首次安装验收。

默认小包首次启动从原有公开组件发行源准备 CAD/Blender，不随 fork 的版本 tag 自动复制组件。下载期间普通会话可继续；组件来源与许可见 [应用与组件](optional-components.md)。本地 HTTP 组件测试不能替代真实冷下载和原生导出验收。

源码及许可证随固定 tag 提供，自有代码采用 [MIT](../LICENSE)，第三方依赖遵守各自许可，见 [第三方声明](../THIRD_PARTY_NOTICES.md)。PPTist 对应源码与许可证必须随候选 App 提供，并在 Release 附件核对。完整发布要求见 [Mac 发布](mac-release.md)。
