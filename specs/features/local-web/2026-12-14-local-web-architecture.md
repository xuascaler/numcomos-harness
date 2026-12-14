# LobsterAI 本地网页版架构

2026-12-14 · 以原仓库 `129c2f0` 源码和锁定的 DSH 为对照。当前使用方法、部署边界和已知差异见[本地网页版使用说明](../../../docs/local-web.zh-CN.md)。

## 1. 两个部分

```text
本机浏览器
  原版 React、Redux、输入框、会话、文件面板、Office 编辑器
  src/renderer/web/ 实现前端使用的桥接接口
       │ HTTP 请求、上传和下载
       │ WebSocket 回复、审批、工具状态和编辑请求
       ▼
本机 Node.js 服务（127.0.0.1）
  src/web/ 提供静态页面、校验同源请求、保存配置和会话
  DshHostManager + DshRuntimeAdapter + LobsterAI 的 DSH 插件
  本机项目文件、SQLite、记忆、Skills、MCP 和定时任务
```

本阶段只在同一台电脑上运行。没有部署 Docker、服务端用户系统或公网入口。浏览器不加载 Electron。网页服务以启动者身份访问本机，远程模型和远程连接器会收到完成任务所需的数据。

## 2. 工作目录与身份

| 对照源 | 网页实现 |
| --- | --- |
| `src/main/main.ts` 中的 `resolveSessionWorkingDirectory` 和 `resolveAgentDefaultWorkingDirectory` | `workspaces/directories.ts`、`workspaces/api.ts` 与 `agent/api.ts` 按会话显式目录、Agent 配置、全局默认依次选择。已有会话按持久化的 `cwd` 校验目录。 |
| `src/main/libs/coworkWorkingDirectory.ts` | 使用同一目录检查函数。默认项目为 `~/lobsterai/project`。网页目录选择器支持浏览、显式新建子目录、输入绝对路径，避免创建丢失的挂载目录。 |
| `src/main/libs/dsh/dshAgentSync.ts` | `workspaces/delegation.ts` 调用原版 `buildDshHostAgentSpecs`，同步启用的 Agent、模型、角色、工作目录、技能和协作名单。 |
| `dsh-bundles/lobsterai-host/plugins/agent-delegation.mjs` | 使用原版委派实现。专员按显式参数、专员目录、父会话目录解析执行路径。运行权限继续由 DSH 处理。 |
| `dshSubagentSessions.ts`、`agentManager.ts`、`expertStore.ts` | 共用会话库中的父会话、子任务和原生绑定，按所属父会话路由事件。网页向原版 AgentManager 提供本机匿名用户的存储接口和原版专家模板。 |

工作文件位于用户的真实项目目录。会话、记忆、身份、启停配置与 DSH 运行数据保存在 `~/.lobsterai-web-local`。独立会话和受委派的专员按 Agent ID 访问各自的身份与记忆。多个 Agent 可以选择同一目录，也可以使用不同目录。项目文件按真实路径交付，系统不在 Agent 之间自动复制文件。

文件 API 在已校验的工作目录下解析相对路径，按实际目录复用 Office 编辑锁和写入队列。DSH 交互会话使用本机权限策略，允许的读写范围由对应会话和系统决定。网页文件接口的路径限制不会隔离命令、技能脚本或本地 MCP 进程。

## 3. 本地适配

- `src/renderer/web/dshView.ts` 在用户点击时打开独立标签页。过渡页通过同源 POST 获取只能使用一次的本机跳转路径。服务只允许同源顶层导航使用该路径，30 秒后或 DSH 更换实例时失效。DSH 原生入口负责签发浏览器 Cookie 并移除地址中的凭据，LobsterAI 主题和 DSH 主题各自生效。
- `src/web/agent/ecosystem.ts` 在打开完整视图时同步可用的工作目录和现有对话。首次启动时仅在 DSH 默认模型不可用且无显式覆盖时，用网页已经同步的模型初始化默认值。保留 LobsterAI 原版调度器，同时关闭依赖上游调度器的独立面板。
- `src/web/agent/externalSessions.ts` 用同一数据库适配原版 `DshExternalSessionSync`、会话绑定和删除记录。外部任务沿用原生审批，按已绑定的会话路由宿主工具。侧边栏复用已有的会话变更订阅，应用恢复前台时立即刷新。
- `src/web/agent/coordinator.ts` 保存一套原版 `DshHostManager` 和主机级注册表。每个 Agent 各自保留运行适配器、会话和工具回调。配置同步串行运行，推理、追问和审批可并发。通过 `coworkSessionId` 校验请求归属。注销适配器时解绑监听，最后一个适配器退出后停止主机。
- `src/web/agent/harness.ts` 复用原版模型配置转换器、审批规则、上下文管理、委派、角色规则工具、技能安装与 IM 路由。浏览器端口不能提交 `autoApprove` 等内部启动选项。
- `src/web/agent/advancedStore.ts` 用 SQLite 视图对接原版消息版本与改写存储。共用数据目录的 `agent/chat.sqlite` 按 Agent 标记主会话。任务集中存于 `agent/tasks.sqlite`。原型的其他分库保留，不自动搬迁。
- `src/web/agent/attachments.ts` 使用原版图片签名、大小与引用片段校验。模型和 MCP 凭据可选应用密码加密，重启须解锁。配置按本机服务共享。
- `src/web/tasks/api.ts` 维护一套原版 `LobsterScheduler`。创建或更新时与桌面共用 `applyLocalAnnounceDeliveryNormalization`，执行时按任务归属交给 `executeDshScheduledTask`。设备唤醒由 Node 定时器间隔推测。
- `src/web/agent/turn.ts` 和 `src/renderer/web/coworkBridge.ts` 连接流式回复、工具审批和当前文档。并发审批逐个交给用户处理。断开时不自动批准。交互聊天仅向提交时的活动文档发请求。
- `src/web/agent/api.ts` 与 `src/renderer/web/coworkBridge.ts` 用提交编号核对会话、消息和 DSH 接收状态。普通队列保留原版前端协调器，停止后续发会等待释放会话。另提供 `submitSteer` 入口给运行中的原生轮次。
- `src/web/office/online.ts` 使用单独的本机 WebSocket，按真实路径定位已登记的编辑器。定时任务对每个文档分别记录读取时的编辑器句柄和版本，编辑前核验。浏览器按需复用原版编辑器会话。IM 使用相同的在线编辑通道，并逐次确认编辑请求。
- `src/web/im/` 复用原版消息渠道配置、实例同步、投递和会话映射。共享主机持有唯一的渠道插件。收到消息后核对启用的机器人和绑定的 Agent，立即确认接收，再把事件交给该 Agent 的原版 `DshImInboundHandler`。原版队列、会话路由、斜杠命令与审批中继复用各自 Agent 的 DSH 和聊天记录。共享 IM 库只维护会话索引、路由和命令回执等渠道数据。网页定期读取变更列表，打开会话后可处理审批和停止任务。渠道桥断开时不再绕过绑定的 Agent 发起推理。
- `src/web/agent/messages.ts` 保留调用 ID、结果、版本、上下文和必要展示字段，过滤常见敏感字段和内部推理。不同深度委派的状态仍由 DSH 维护。
- `src/web/agent/skills.ts`、`src/web/agent/kits.ts` 和 `src/web/mcp/` 接入扩展管理。技能、套件、专家和 MCP 公开目录由用户主动打开。MCP 市场仅提供连接模板，用户在可编辑表单中检查参数，本机程序需确认启动。MCP 进程、启停状态及 OAuth 由本机服务统一管理。
- `src/web/browse/` 和 `src/web/media/` 适配独立 Chromium、图片及语音。保留原搜索、访问控制、渲染工具、图像编辑服务和原录音器。个人浏览器接管、保存的登录信息、鼠标键盘控制与官方账号服务不在范围内。
- `scripts/prepare-web-dsh.cjs` 检查运行时版本、平台和补丁指纹，独立缓存 Web 所需的运行时。保留原版 DSH 遥测和冗余插件禁用配置。

## 4. 验收依据

| 场景 | 检查方法 |
| --- | --- |
| 本地文件与跨 Agent | `src/web/workspaces/api.test.ts` 覆盖目录、挂载边界、交付、任务归属及归档。`parallel.test.ts` 让一个 Agent 等待问题答复，同时运行另一个 Agent，校验传给模型的图片内容、回答及各自的会话记录。 |
| 专家、权限与版本 | `experts.test.ts` 验证重复安装、版本选择、忙碌状态和角色更新。`src/web/agent/` 覆盖审批范围、图片、消息版本、分叉、侧聊、目标和凭据保存。 |
| 并发和自动化 | `src/web/agent/concurrent.test.ts` 验证会话并行、模型与工作目录隔离及取消。 `src/web/workspaces/automation.test.ts` 验证在对话中创建停用的计划，再明确触发一次执行，检查命令和委派产物。 |
| IM 双向会话 | `src/web/im/conversation.test.ts` 用真实微信驱动和 DSH 连接本机模拟 iLink 与模型，覆盖发件人限制、权限、专员会话、重启续聊、跨端审批与上下文重置。 |
| 真实 DSH 委派 | `src/web/workspaces/delegation.test.ts` 中专员在项目子目录通过相对路径写文件，尝试越出父工作区写入会被拒绝。父会话收到完成通知、读回产物，服务重开后可查历史。 |
| 交互权限、工具与后台任务 | `src/web/agent/api.test.ts` 与 `harness.test.ts` 验证会话权限、审批排队、取消、Skills、记忆、MCP、Office、后台自动审批及 Webhook。 |
| 浏览器实际保存 | 在临时项目用模拟模型触发并确认 Word、Excel、PPT 修改，解包三种文件检查写入结果。另用浏览器发起原版委派，检查实际文件、主会话回复和刷新后记录。 |

上述检查不覆盖所有模型供应商、真实第三方 OAuth、复杂文件保真度或任意深度的委派链。具体差异按使用说明逐项记录。
