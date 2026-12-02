# Codex 会话导入

本页记录 RFC-0003 首个实现的支持边界。打开导入窗口后自动发现本机可能位置的 Codex 会话，用户勾选会话导入；不会执行历史工具、恢复 Codex 审批或读取 Codex 认证配置。只有用户在导入后的 Task 中发送新消息，才会开始 CoworkOS Run 并向当前模型发送历史资料。

## 来源支持范围

适配器 `codex-legacy-strict-v1` 保留旧版支持；新增 `codex-paginated-alpha0.167.0-v1`，按 Codex `rust-v0.167.0-alpha.4.1` 固定源码 commit `d2c035639366e0bf2c316aa2065c24aabc12bcdc` 移植新版恢复语义。按实际记录结构验证，不仅凭安装的 CLI 版本判断。

| 来源形态                                                                                                 | 当前处理                                                                    |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 通过完整性校验的自包含 legacy JSONL，普通 user/assistant 与 function/custom 调用和结果                   | 解析、归档并编译                                                            |
| 明确给出 `replacement_history` 的 compact，且没有 rollback                                               | 使用替换后的有效历史；空数组表示清空                                        |
| response_item 与 event_msg 展示镜像                                                                      | response_item 入模；镜像不再追加                                            |
| 自由文本 patch、旧 shell、无法证明原生兼容的调用                                                         | 完整结构化转录，保留原参数、输入与结果                                      |
| 缺少工具结果                                                                                             | 明确标注来源未记录，执行状态未知；不执行或重试                              |
| alpha0.167 paginated JSONL / JSONL.zst、history_base 共享前缀                                            | 有界解压并按不可变 rollout ID 解析继承链；校验 ordinal 与解压后字节双截点   |
| 新版 replacement、parallel metadata、window、rollback、world-state full/patch、retained/inter-agent 状态 | 按固定版本逆向分段与正向回放；恢复状态作为清单 sidecar 保留，不冒充当前环境 |
| 无 replacement 的旧式文本 compact；独立 guardian checkpoint 后的 rollback                                | 具体 blocker，尚未移植这些特殊重建语义                                      |
| 未知且可能影响模型输入的记录                                                                             | 阻塞，不悄悄忽略                                                            |

本地安装 Codex 版本本身不能证明某个 thread 是自包含 legacy。存在 thread history 数据库也不能反推所有 thread 均为分页历史。应以选定来源的元数据和完整性为准。

## 保真与执行边界

原始快照、规范记录与编译清单独立保存。档案和结构化转录不按 2000 或 4000 字符截断；资源上限会拒绝处理，不返回截断后的“成功”。JSON 参数可以重新序列化，但原始参数字符串仍在档案。自由文本 patch 保留原文。

`codex-pi-nt-v2` 编译器把 function/custom 工具结果数组中明确声明的内联图片块编译为真实 Pi image blocks；文本载体使用 MIME、原始字节 SHA-256、输出块和图片块索引引用，不把 base64 当普通文本重复送入模型。仅解释声明的图片数组，不猜测普通字符串或任意嵌套 JSON，也不抓取外部 URL。原始来源、规范记录与档案仍完整保留；无法取得或验证的图片明确标记，不声称已送入模型。旧 `codex-pi-nt-v1` 会话不会原地重编译或改写；需要 v2 图片表达时，通过同 Task 的导入升级生成并原子选定新 Pi revision，旧 Pi、来源档案与导入后的完整尾消息保留。升级本身不调用模型。显式压缩副本也会先验证旧冷历史前缀、recordMappings 与档案，再从已绑定的来源图片构造输入。

导入服务按物理文件和共享历史分别计限。`maxSourceBytes` 默认 512 MiB，限制每个原始 JSONL 或 Zstd 文件。 `maxLineageBytes` 默认 1 GiB，分别限制整条共享历史的原始对象、解压数据和展开快照的累计体积。单条解码记录上限为 64 MiB，导入快照最多 10 万条记录。每个祖先的完整原始对象都归档，并校验 SHA-256 和精确的字节及 ordinal 截点。任何一项超过上限都会报错。续聊的模型预算按 checkpoint 归约后的有效上下文独立判断。

N 表示已验证目标协议下的原生 function 历史，T 表示完整结构化转录。普通 function 调用只有满足调用配对、批次与目标能力条件才使用 N；否则整个调用片段共同使用 T。历史工具名称不会注册成当前工具。来源 system/developer 和工具定义作为历史资料，不替换当前 CoworkOS 系统指令或权限。

聊天展示与模型载体分开：T 策略中用于承载环境、developer、工具结果等历史材料的 Pi `user` 角色，不等于真人提问。读取会话详情时，服务端先核验已有导入清单的冷会话消息前缀数量与 SHA-256，再结合 `recordMappings` 和规范记录恢复展示分类；历史环境、调用、结果、思考与缺失结果说明默认以可展开记录显示，不切出伪用户 query，也不混入普通助手答案。正文可完整展开，载体原文可在“原始记录”中查看；真正的来源用户输入（即使内容恰好是相同格式的 JSON）和后续新输入不被过滤。旧导入会话直接在读取时获得此展示，无须重新导入。缺少或损坏 provenance 时保留原展示，不按文本猜测隐藏消息。这个投影不改写 Pi、`messages.json`、原始档案、哈希或模型续聊输入。

来源助手身份与 usage 是兼容适配数据，不作为当前模型产生的内容或 CoworkOS 费用。导入不生成历史 Run。原始日志未必含当时完整 system、tools 或服务端状态，因此不能据日志完整就宣称原请求完全重建。

## 持久化与恢复

导入准备工作在普通 Task 扫描目录之外进行。只有原生 Pi 会话通过冷打开验证、Task 元数据与来源档案已准备完成后，才发布 Task。重试使用稳定操作身份，避免重复创建。用户取消批量导入时保留此前已经提交的会话。

新版会话的私有预览把原始对象按 SHA-256 保存为二进制文件，预览元数据保存来源、哈希和历史截点。原始对象与展开后的快照字节相同时，共用一份文件。提交前校验对象和快照，发布后仍可读取每个完整原始对象。旧版 Base64 预览支持由现有事务继续提交。见[归档与重启回归](../test/session-import-lineage-budget.test.js)。

预览将原始文件分块复制到私有目录，逐帧解压并按行解析 JSONL。展开快照、导入计划的消息和规范记录按条写入，prepare 与 commit 分块复核来源内容。报告详情按记录分页。 [HTTP 接口](product-api.md#codex-session-imports)

运行 `COWORK_TEST_CODEX_512_MIB=1 node --test --test-name-pattern='large Codex source imports' test/session-import-pi.test.js` 可验证 512 MiB 的默认入口、原始字节保真和冷重启后的实际 Pi 续聊。先执行 `npm run build:cli`。 [验收用例](../test/session-import-pi.test.js)

已导入 Task 被删除后，旧操作状态返回 `missing`，界面允许再次勾选导入，不将旧成功回执计作本次成功。新的显式 prepare 在来源身份锁内分配并持久化一个后继操作和新 Task；并发点击、重试与重启复用该后继，不复活已删除的旧 Task ID，也不清空旧 journal 或来源快照。仅整个 Task 目录明确不存在才允许重建；目录仍在但档案损坏时保留原数据并报错，不以重复导入覆盖。相关回归见 [事务测试](../test/session-import-service.test.js)、[删除再导入 HTTP 链路](../test/session-reimport-http.test.js) 和 [导入窗口交互](../test/session-import-controller.test.js)。

Main 的选定会话记录独立于消息编辑记录。正常续接恢复选定的原生 Pi 文件，历史不会被当作一条新用户 prompt 或 Inbox 输入。

## 尚未覆盖的 RFC 范围

新版导入严格绑定用户选择的物理 rollout 快照，不把相同 logical thread 的多个文件盲目拼接。共享前缀只在服务端发现的 Codex 根目录内解析，完整原始对象及 SHA-256 保存于 `imports/codex/objects/`，`lineage.json` 记录截点和来源映射。prepare/commit 再次核对整条链；缺片段、环、双截点不一致、来源变化、符号链接或超限会拒绝。手动单文件 API 没有共享目录授权时不读取父片段。发现列表按 canonical Codex root 与精确的 logical thread ID 自动归并，每个会话只显示一行。从 `state_5.sqlite` 的私有 DB+WAL 副本读取白名单线程/项目元数据，按 `threads.id/rollout_path/archived` 选择 Codex 当前使用的 rollout；不会按文件 mtime 猜测。归档状态以数据库为准，不以物理目录名猜测。原路径已原位压缩时，只允许同目录、同不可变 rollout 文件名的 `.jsonl` / `.jsonl.zst` 编码对应，不回退到不同快照。旧快照保留于“历史版本”。DB 选中来源缺失时不偷偷选择旧文件；无权威选择且有多份快照时，需要显式选择版本。不同 ID 的 fork、同名会话、不同 Codex root 不合并。公开的 thread/turn/item 展示 API 仍不能代替模型 context 导出。

测试包含固定源码移植的恢复用例、合成压缩共享链、真实 Pi 双协议续聊和重启。未编译运行官方 Rust oracle，因此不称为运行时逐项等价验证，也不承诺任意未来 Codex 版本支持。

真实网关兼容性、用户真实 Codex thread 的完整迁移和完整来源续接效果，需要分别提供验收证据；本地假模型 HTTP 测试不替代这些结论。

## 同 Task 原生压缩与旧导入升级

导入会话像普通 Pi 会话一样在超出上下文预算时进入原生压缩，并在同一 Task 继续当前轮次；不要求换模型或另建 Task。[有界摘要 hook](../src/runtime/session-import/native-compaction.ts) 使用无工具分块/归并请求，摘要有损且产生模型调用费用，Pi 负责提交 checkpoint、取消/失败和续接；不会重新执行或自动重发历史工具调用。来源档案和完整原生分支不因模型摘要被删除。展示读取完整 `getBranch()`，对其中原始 message 前缀继续严格验证 provenance，而不是用裁掉旧消息的模型上下文取代可见历史；checkpoint 不冒充新用户或助手回答。

每次续接仍在 provider 边界检查当前模型图片能力，并用 Pi SDK 的上下文估算计入 system、tools、messages 与输出预留。估算不是 provider 的精确 tokenizer 结果，也不是把真实图片的 base64 字符数当文本 token 数。无法接收图片的模型不会静默省略图片。单条最新用户输入或原生保留尾部仍过大、摘要失败或无法有界收敛时安全失败，不截断来源、不无限压缩或重复提交用户输入。

旧 v1 图片会话需要先升级表达形式，而非覆盖原始导入或靠摘要吞掉 base64。`GET /api/tasks/:taskId/import-upgrade` 检查当前选择并返回预期会话/清单哈希；`POST` 带上这些值和稳定 `requestId`。服务在 Task/项目空闲准入锁内重验来源、选定 Pi 与完整尾部，生成新 revision 后原子切换同 Task 选择；旧来源、旧 Pi 和清单保留。它不发送模型请求，不创建新 Task，也不把原历史作为新 prompt。字段与恢复边界见 [API](product-api.md#imported-session-upgrade)。

本地回归入口：[预算与有界摘要](../test/session-import-budget.test.js)、[v1 升级与原生压缩](../test/session-import-upgrade.test.js)、[升级空闲准入](../test/session-import-upgrade-service.test.js)、[完整分支展示与重启](../test/codex-conversation-view.test.js)。这些测试不代表真实用户数据、真实网关或生产发布验收已完成。

## 压缩副本后续聊

“创建压缩副本”仍是可独立选择的功能，不是导入会话压缩的唯一途径，也不替代上述同 Task 原生压缩。错误卡片中的本地预算阻塞与 provider 请求失败分别展示，不能把本地估算当成 provider 已拒绝请求的证据或模型连接设置错误。副本的有界分块检查与主会话 SDK 上下文估算各有职责；工具图片的 v2 表达修正也不保证任意历史或最新输入都能装入当前窗口。

确认弹窗明确提示摘要可能遗漏细节、原会话与完整档案保留，以及调用当前模型产生额外费用。只有明确确认后才创建独立 Task；副本沿用来源项目与有效执行目录，不复制工作区，不覆盖来源 Task、选定 Pi 历史、导入档案或 provenance。准备完成也不会自动执行 Main，用户在副本发送新消息才开始 Run。

[服务事务](../src/dashboard/task-compaction-service.ts) 在来源空闲准入下捕获选定原生分支（包含导入后的新消息），保存不可变来源快照及 SHA-256，然后释放来源锁再调用模型。[来源读取](../src/runtime/session-import/compaction-source.ts) 核验冷历史与档案绑定，仅对验证通过的历史载体恢复图片，普通真人 JSON 不按格式猜测为工具记录；无效或缺失图片拒绝压缩，不静默略过，也不读取 Codex 认证数据。

[有界压缩](../src/runtime/session-import/explicit-compaction.ts) 使用无工具的串行 map/reduce 模型请求，每个分块都必须成功，图片另做能力和预算检查。分块结果以内容身份和哈希保存；同一稳定请求身份冷重试仍使用首次快照，复用通过校验且身份匹配的已完成分块，不重新捕获已变化的来源。只有全部分块完成并写入带 SHA-256 的 prepared context 后，`contextPreparation` 才变为 `ready`，失败为 `failed`，不会以部分摘要启动 Main。身份冲突或快照损坏会拒绝，不悄悄替换来源。API 字段及重试契约见 [Product API](product-api.md#explicit-lossy-compacted-copy)。

相关回归入口：[来源保真与图片绑定](../test/compaction-source.test.js)、[压缩副本 HTTP、持久化与重试](../test/task-compaction-api.test.js)、[编译格式](../test/codex-import-format.test.js)、[真实 Pi 双协议工具图片请求](../test/codex-tool-images.test.js)、[实际应用确认、失败重试与导航](../e2e/task-compaction.spec.js) 和 [严格续聊预算](../test/session-import-budget.test.js)。这些是按范围选择的测试入口，不代表真实网关、用户历史或发布验收已通过。

## 界面与当前产品限制

侧栏“导入 Codex 会话”打开导入窗口，自动搜索已知 Codex 存储位置，列出标题、时间、历史项目目录和格式状态。用户可搜索、勾选会话后导入，不需要查找或输入 rollout 文件路径，也不需要判断文件是否自包含；完整格式校验由服务完成。新版分页、继承及压缩会话可选择，并在导入时完整校验；未知格式或无法完整恢复的会话列出具体阻塞原因。可刷新发现列表；历史版本使用不透明 source ID，显式选旧版本才发送 `explicitVersion:true`。默认版本在预览前再次核对 Codex 的持久化选择；选择已变化时要求刷新。普通界面不再提供来源路径或“自包含”声明输入。手动文件导入 API 保留给非标准位置的集成调用，不是默认用户流程。

默认列表采用 Codex 的交互来源过滤（CLI、VSCode、Atlas、ChatGPT），排除内部/附属线程、没有可展示 preview 的活动线程及不在完整目录中的孤立快照，默认隐藏已归档会话。“显示已归档”仅加入归档用户会话，不加入内部线程；关闭后立即取消隐藏条目的选择。这里不以 `has_user_event` 判断可见性。数据库缺失、损坏或旧 schema 无法确认可见性时保留文件恢复列表，并明确标记“恢复列表”，不声称与 Codex 侧栏一致。未推断 Codex 私有账户、provider 或自定义 section 的额外过滤。

会话名称优先使用数据库正式 `name`（缺省时使用兼容 `title`），其次是标题索引和来源 metadata；没有明确标题时，按需越过初始化记录继续查找真实用户消息，而不是只在前 64 KiB 中查找。纯环境上下文不作为会话名；没有真实请求或在标题读取预算内仍找不到名称的来源显示“未命名 Codex 会话”，不把 rollout 文件名或环境说明冒充标题。扩展查找默认限制每文件 2 MiB、每次发现的输入与解码输出分别累计不超过 64 MiB（与原有 64 KiB metadata 快速读取预算独立），普通 JSONL 与多帧 Zstd 均适用；未变更文件的提取结果缓存在当前发现服务中，源文件身份/大小/mtime/ctime 变化时失效，数据库或索引中的新标题优先于缓存。总标题预算用尽时标记结果不完整，刷新可继续补全，但不改变已确定的当前快照选择。标题提取不启动模型，也不修改来源文件。

默认按 Codex 项目身份分组，显示自定义项目名；同一项目的多个根目录归为一组，同名但不同身份的项目分开。项目关系优先采用数据库，兼容读取 UI 状态中白名单项目/分配字段；显式“无项目”不按历史 cwd 重新猜测。目录不可用的恢复模式才按 cwd 分组，无项目会话归入“未关联项目”。支持逐条勾选或项目整组选取，切换历史版本不改变逻辑会话的项目归属。导入默认“保留来源项目”：使用服务端确定的项目根目录和显示名，复用对应的 CoworkOS 项目；若不存在，在用户点击导入后按 Codex 项目名注册该本机目录。已有 CoworkOS 项目的人工名称不覆盖，历史原始 cwd 不改写。导入后的侧栏也按项目组织。来源目录已不存在或不在本机时，提示显式选择目标项目或当前工作区，不会静默归入错误项目。也可主动把所选会话统一导入指定目标。数据库和索引容器不是会话，不显示为“新版历史数据库”等伪会话；它们的存在本身不会判定某一会话不受支持。

发现读取有界目录、索引、会话头部/标题、上述受限目录元数据和 `.codex-global-state.json` 中白名单项目/分配字段（至多 2 MiB），不扫描项目文件，不读取 auth/config/history 等认证或通用历史文件，不启动 Codex app-server。SQLite 连接只打开临时私有 DB+WAL 副本，复制前后检查源指纹，不修改源 DB/WAL/SHM，也不进行初始化或迁移。`CODEX_HOME` 已设置时以该位置为准；未设置时搜索用户目录和平台常见 Codex 配置位置。扫描有深度、文件数和读取预算，达到限制会提示发现结果不完整。列表只返回不透明 source ID，选中后的读取范围由服务端解析和复核；来源变化后需要刷新。

批量导入逐会话显示结果，失败不影响此前已提交 Task。质量报告默认不显示历史正文，主动展开详情可查看按 record ID 标记的完整参数与结果。“打开并续接”只打开 Task，发送新消息才运行模型。

没有原生文件选择器。工具详情在导入报告内，尚未嵌入普通对话时间线。服务 journal 可恢复，但关闭页面后的批次 UI 列表尚不持久。HTTP `auto` 使用完整 T；原生 N 仅供已验证端点能力的可信服务调用。高级选定恢复点、任意版本全历史重建、完整的来源删除/暂存回收策略仍未交付。
