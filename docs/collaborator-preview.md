# 合作者预览版：源码与本地构建

中文 | [English](en/collaborator-preview.md)

本次通过 [pcj-sudo/CoworkOS-1](https://github.com/pcj-sudo/CoworkOS-1) fork 的 `release/collab-preview-1` 分支交付源码，不是 RUC-NLPIR 的官方发行。源码版本为 `0.1.4-collab.1`；按 commit 固定所使用的快照。安装包仅在本地构建和交付，不上传 GitHub Release、不建立候选 tag，也不发布 npm 包。

## 获取与构建

需要 Node >=22.19.0 和 npm。macOS 桌面构建另需 Xcode Command Line Tools，以及彼此兼容的 Swift 编译器和 macOS SDK；本次验证环境为 Apple Silicon Mac。其他平台的桌面构建与运行未在本次交付中验证。

```sh
git clone --branch release/collab-preview-1 https://github.com/pcj-sudo/CoworkOS-1.git
cd CoworkOS-1
git rev-parse HEAD
npm ci
npm run build:cli
npm run verify
```

需要本地桌面资源时执行 `npm run desktop:prepare`，生成 CLI、界面资源和原生辅助程序；本地开发启动见 [开发指南](development.md)。执行 `npm run desktop:dist` 可在本地生成 Apple Silicon DMG 和校验值，不会上传。未配置 Developer ID 时为 ad-hoc 签名、未 Apple 公证，目标为 macOS 14+ arm64；首次启动按系统提示及“隐私与安全性”批准，不关闭 Gatekeeper。不需要运行发布、上传或 npm publish 命令。若 Swift 提示 SDK 与编译器版本不匹配，应安装或通过 `SDKROOT` 选择兼容 SDK，而不是跳过编译检查。

后续从同一分支获取源码并重新构建。现有应用内更新仍指向上游 npm 源，不是此 fork 的源码更新渠道。机器绑定的 Dev 启动器及本机生成目录不作为源码交付内容。

## 数据与本次改动

配置自己的模型连接及密钥，不使用发布者的密钥或工作区。首次运行前备份已有数据，建议使用独立系统账号；应用默认数据位置与正式版共用，见 [数据布局](task-workspace-layout.md)。

- 导入 Codex 会话的发现、选择、原生媒体、原件保留、续聊压缩及删除后重导入。
- 新建会话的上下文准备、手动压缩与相关会话操作。
- 会话标题和整轮耗时预估，以及辅助请求的有界重试、取消和安全终态诊断。
- 对应侧栏、会话视图、桌面恢复与回归测试；修复零实例应用的打开操作和同进程记忆并发写入。
- 可重现的 PPTist 对应源归档，以及第三方许可收集和来源核验。

已有导入会话的格式升级未替用户执行，不是启动时自动迁移，需另行显式操作。升级前备份，不以覆盖旧记录来修复历史。

## 已验证与限制

已从干净检出安装锁定依赖并完成源码构建，包含 macOS 桌面资源。关联记忆回归 155/155、许可收集与源归档回归 12/12 通过；原生 CAD 与文档附件在独立测试环境中完成定向复验。完整 Node 首轮曾有失败，浏览器全量尝试也未全部完成；这些结果不改写为全量通过。详见 [测试分层](testing-local-run.md)。

本地应用 smoke 和组件准备专项使用隔离数据与假模型。它们不代表另一台干净 Mac、真实模型质量、语音录入、系统控制权限、真实公开组件冷下载或全部原生导出的验收；无系统输入权限的原生分支明确跳过。本地候选使用 ad-hoc 签名，不提供 Developer ID 或 Apple 公证，也不代表已通过另一台机器的首次安装验收。

默认轻量桌面配置会从原有公开组件源准备 CAD/Blender；普通会话可在下载期间继续。组件不会随 fork 分支复制，来源与许可见 [应用与组件](optional-components.md)。

自有代码采用 [MIT](../LICENSE)，第三方依赖保留各自许可，见 [第三方声明](../THIRD_PARTY_NOTICES.md)。如后续自行分发 App，仍须保留 PPTist 对应源码、AGPL 许可和第三方许可，并独立完成 [Mac 发布要求](mac-release.md)；本次源码交付不代替这些义务。
