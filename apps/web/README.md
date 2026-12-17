# LobsterAI Web 服务端

服务端与 [5180 本地网页版](../../docs/local-web.zh-CN.md) 共用 LobsterAI 的 React 首页、会话侧栏、输入框和消息列表。服务端由浏览器同源访问已认证的 API，DSH、文件、MCP 和定时任务在服务器运行。无需在用户电脑上启动 5180 服务。

本页介绍单用户部署。需要多个用户独立登录、隔离工作区和定时唤醒时，使用[多用户部署指南](MULTIUSER.md)。

支持在 Linux 上分别部署 React 静态前端和 Node.js 24 后端。前端由 Nginx 托管，浏览器同源请求经 Nginx 转发到 lobster-api。后端复用桌面项目的 SSE 解析器和会话分页大小，调用兼容 OpenAI Chat Completions 的模型服务。

Docker 后端使用仓库固定的 Linux x64 DSH、补丁和 LobsterAI Host Bundle。Node 通过 DshHostManager 启动本地子进程，同步模型、工作区工具和 MCP，再通过 Typert 执行交互与定时会话。DSH 仅监听容器回环地址。运行期间无需开启桌面应用。

这是单用户部署。使用同一令牌的人共享全部会话、工作区、MCP 权限和定时任务。浏览器刷新后需重新输入令牌。请按用户隔离部署，限制网络访问。桌面端仍能独立运行，桌面数据库、历史文件、MCP 凭据和任务不会自动导入。旧版 Web 普通对话沿用原协议，新建对话使用 DSH。

## 配置

以下命令均在仓库根目录执行。新建忽略提交的 `apps/web/.env`，每行一个值，不加引号。不要使用示例占位值。

```dotenv
WEB_TOKEN=替换为至少32个字符的随机令牌
MODEL_ENDPOINT=https://model.example.com/v1/chat/completions
MODEL_API_KEY=替换为上游密钥
MODEL=替换为上游模型ID
```

用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"` 生成令牌。模型地址必须是后端可访问的完整路径，容器里的 localhost 指向容器本身。模型需支持 SSE 并以 [DONE] 结束。浏览器只输入 WEB_TOKEN。

## 在 Docker 中启动服务端

在 Linux amd64 或 WSL 中执行以下命令。首次构建会下载项目固定版本的 DSH 和 pnpm，并执行仓库的运行时补丁脚本。上游需支持 OpenAI Chat Completions、流式响应与工具调用。

```sh
docker compose --env-file apps/web/.env -f apps/web/compose.yaml up -d --build
docker compose --env-file apps/web/.env -f apps/web/compose.yaml logs -f lobster-api
```

访问 http://127.0.0.1:8080 ，输入 WEB_TOKEN，首次使用时点击「进入工作区」。使用命名卷保存 /data，备份时同时保留 web.sqlite、dsh-profile 和 workspace。

### 浏览器工作台

登录后，在[首页](../../specs/features/web-runtime/assets/enterprise-lobster.png)左侧管理会话。点「我的文件」「定时任务」或「技能与连接器」进入 LobsterAI 原版页面。三个页面都使用当前账号的服务端数据。右上角「工作台」保留目录管理、Office 选区 AI 修改、审批和执行记录等功能，按 Esc 收起。[窄屏](../../specs/features/web-runtime/assets/enterprise-lobster-mobile.png)首次进入时侧栏默认收起。

服务端只允许访问当前账号的工作区，模型由后端配置。浏览器不会连接本机 DSH 或读取任意磁盘目录。需要本机文件权限和本机模型配置时，使用本地网页版。

「我的文件」支持批量导入、新建 Markdown 和 Office 文件、收藏及重命名。以下多标签操作在「工作台」的文件面板中使用。

- 支持拖入文件、筛选当前目录、打开最多 10 个文件标签。Markdown 和 HTML 可切换源码与静态预览。静态预览只保留排版和表格，不执行脚本或加载外部资源。PNG、JPEG、GIF、WebP、BMP 可直接查看。
- 文本编辑按 Ctrl+S 或 Cmd+S 保存。保存会校验文本内容摘要，发生冲突时先下载草稿，再关闭标签重新打开服务器版本。草稿只保留在当前页面内存中，刷新前请保存。
- 点击「在对话中引用」会将已保存文本文件的相对路径插入输入框。发送后由 DSH 根据任务读取，不会自动发送整个文件。
- 旧版文件写入接口和 DSH 仍可直接覆盖普通文本文件。请同步更新 Web、管理服务和用户运行时，避免新旧接口混用。

### 界面插件与热更新

在聊天页右上角点击拼图图标，也可以打开「工作台 → 扩展 → 界面插件」。企业管理员还能从独立管理后台顶部进入。点「安装插件」即可选择配色、间距、内容宽度与欢迎标题。点「载入示例」可以试用带周报模板和执行记录入口的插件。核对预览后点击「发布」并确认。也可以导入或导出 JSON 文件。

在[组件编排](../../specs/features/web-runtime/assets/plugin-designer.png)中点「说明文本」「提示词」或「快捷入口」添加组件。选中一行可修改位置、中英文显示文字、草稿内容或目标页面。拖动左侧手柄或使用上下箭头排序，同一位置按清单顺序显示。每个插件最多 8 个组件。删除最后一个组件且没有外观设置时，会保留默认配色。

「实时预览」可切换语言和桌面、手机布局。点击预览中的提示词可试填草稿，快捷入口显示目标页名称。预览只展示当前草稿，实际发布时还会叠加其他已启用插件。展开「清单 JSON」可直接编辑配置，发布前仍需通过前后端校验。

- 单机模式使用服务端 SQLite，持有服务令牌的用户可以管理。企业模式由控制面在 PostgreSQL 存储。只有管理员可变更，审计日志记录操作者、动作、插件 ID、版本和灰度范围。普通用户只能获取本账号生效的清单。更新和轮询都不会启动用户的运行环境。
- 更新时选择「编辑升级」，系统以最高已上传版本自动递增补丁号。相同 ID 的新清单必须高于所有历史版本，包括撤回的灰度版。回滚、恢复和灰度转正保留启停状态及安装顺序。并发修改时先核对其他人发布的版本，再决定是否继续提交本地草稿。
- 点击「版本历史」查看每版的发布人、时间、与稳定版有差异的字段和完整清单。展开「对比稳定版」，可并排查看修改前后的配色、标题、间距、宽度和各组件配置。可导出 JSON，也可「设为稳定版」恢复任一保留的版本。单机和企业版每个插件最多保留 20 版，优先保留稳定版和快捷回滚的上一版。卸载清除该插件所有清单。旧数据自动兼容，无法追溯的原始发布信息会标为旧版记录。
- [企业版灰度发布](MULTIUSER.md#企业界面插件)可先选少数账号验证，在「灰度效果」查看应用、交互及异常账号数，再调整比例、撤回或全量。按批次配置告警和自动回滚，默认只告警。单机共用一个令牌，不区分灰度账号。
- 发布页立即应用，同源标签页收到通知后重新鉴权拉取。其他可见窗口约每 3 秒检查一次配置版本，后台页面恢复可见时同步。临时网络故障保留最后一次有效配置并退避重试。更新无需刷新页面或重启 DSH、容器或 Pod。首次部署此功能要同时升级 Web 前端和服务端镜像，企业版还要升级控制面。
- 当前支持声明式界面插件。清单只允许以下字段和值。文本按纯文本展示，禁止脚本、任意 HTML、CSS 和外部资源。不要写入凭据、私密信息或个人数据。插件不能发送对话、授权工具或读取文件。

可先查看示例插件在[桌面浏览器](../../specs/features/web-runtime/assets/plugin-workbench.png)和[手机浏览器](../../specs/features/web-runtime/assets/plugin-mobile.png)中的显示效果。以下清单可保存为 `team-desk.json` 后导入。

```json
{
  "apiVersion": 1,
  "id": "team-desk",
  "version": "1.0.0",
  "name": { "zh": "团队工作台", "en": "Team desk" },
  "appearance": {
    "palette": "teal", "width": "wide", "density": "compact",
    "welcome": { "zh": "今天想完成什么？", "en": "What is on your agenda?" }
  },
  "widgets": [
    { "slot": "sidebar", "type": "open", "label": "执行记录", "target": "runs" },
    { "slot": "banner", "type": "note", "label": "请在发送前核对文档中的敏感信息" },
    { "slot": "composer", "type": "prompt", "label": "周报模板", "text": "请把以下内容整理成周报，列出进展、风险和下周计划。" }
  ]
}
```

| 字段 | 规则 |
| --- | --- |
| `apiVersion`、`id`、`version`、`name` | 必填。接口版本为 1。ID 以小写英文字母开头，只含小写字母、数字和连字符，最多 48 个字符。版本各段最多 6 位，无多余前导零。名称最长 64 个字符。 |
| `appearance` | 可选字段为 `palette`（`original`、`blue`、`teal`、`plum`）、`density`（`normal`、`compact`）、`width`（`normal`、`wide`）、`welcome`（最多 100 个字符）。后安装且已启用的插件按字段覆盖先安装的设置。 |
| `widgets` | 按安装顺序追加。`slot` 支持 `sidebar`、`banner`、`welcome`、`composer`。每项需要 `label`（最多 96 个字符）和 `type`。 |
| `type` | `note` 展示文本。`prompt` 需要 `text`（最多 2000 个字符），点击追加到草稿。`open` 需要 `target`（`files`、`tasks`、`runs`、`extensions`），仅在启用 DSH 时显示。 |

每个插件至少提供一项外观配置或一个组件。名称、欢迎标题、标签和提示词可使用普通字符串或同时提供 `zh` 与 `en` 的对象。每个部署最多安装 12 个插件，每个插件最多 8 个组件。导入文件和压缩空白后的 JSON 清单分别限制为 16 KiB。

部署自动化可调用 `GET /api/ui-plugins?history=team-desk` 获取已安装插件的发布历史。安装或变更前通过 `GET /api/ui-plugins` 读取 `revision`、`canManage` 和 `items`，再向相同地址 POST `{"action":"publish","revision":0,"manifest":{...}}`，将版本和清单替换为实际值。其余操作使用 `{"action":"disable","revision":1,"id":"team-desk"}`，动作可选 `enable`、`disable`、`rollback` 或 `remove`。恢复历史版本用 `restore` 并额外指定 `version`。沿用工作台认证。版本冲突返回 409，需重新读取并核对变更。

### 会话检索与导出

侧栏支持重命名、置顶和删除。打开会话时先加载最近 20 轮，向上滚动或跳转搜索结果时再按需读取。每个历史分页请求最多返回 500 条消息。分叉位置按原会话中的实际轮次计算。

在同一标签页刷新后，用同一账号重新登录可恢复上次会话。DSH 执行中断网或刷新时，浏览器通过最近一次提交的回执查询执行状态，按事件序号补齐回答，不会自动重发提问。关闭标签页会丢失这份回执，已保存的结果仍可通过会话列表和执行记录查看。

点击侧栏搜索图标可检索当前账号已保存的提问和回答。会话文本支持导出为 Markdown 或 JSON。与参考项目的取舍见[功能对比](../../specs/features/web-runtime/2026-12-15-numcomos-comparison.md)。

### 多 Agent 协作与分叉

- 在输入框上方展开「多 Agent 协作」，可同时选择分析、规划和复核。未勾选时只运行主 Agent。发送前请核对勾选的角色，切换会话后选择仍会保留。每个角色使用独立临时 DSH 会话和当前模型，并行读取同一工作区，只能列目录和读取文本。主 Agent 检查各自意见并汇总，可使用已启用的 Skills 和经审批的工具。独立会话会增加模型用量。
- 发送时可查看角色进度，结束后展开查看意见，历史意见可在「执行记录」中查看。单个角色失败时主 Agent 可继续，取消协作会停止后续汇总。临时会话结束后尝试清理，每个角色最多保留 12000 字符的输出。整轮仍受 180 秒限制。
- 在已完成的回答下点击「从此处分叉」。分支复制截至该回答的完整可见问答，独立保存，删除原会话不会删除分支。分支不继承工具记录、审批或隐藏状态，也不复制工作区文件。分支首轮和协作角色接收最近 20 轮的文本上下文，序列化后最多保留末尾 32000 个字符。后续主对话使用自己的 DSH 会话。

### 工具审批

DSH 主 Agent 可直接列目录和读取工作区文本。每次 workspace_write 和已授权的 MCP 调用默认需要一次人工确认。对话时工作台自动显示工具名、参数和截止时间。核对来源和参数后选择「仅允许一次」或「拒绝」。60 秒未处理、取消或执行结束时请求失效。刷新页面后可点「工具审批」查看本账号的待处理请求。打开此面板会持续轮询并可能使用户环境保持唤醒。执行记录保留工具名与审批结果，审批事件不保存请求参数。成功写入的文件仍按运行快照规则存档。

定时任务同样需要审批。无人值守时，可在对应运行时环境设置 SCHEDULED_AUTO_APPROVE，以英文逗号列出允许自动执行的完整工具名，例如 workspace_write。仅对按计划触发的任务生效，手动执行仍需审批。MCP 工具仍需通过 MCP_ALLOWED_TOOLS 和安装状态检查。无论是否审批，Shell 和未授权工具都不可用。使用同一令牌的人可审批同一账号的请求。

### 执行中追加指令

DSH 对话执行时，在输入框中补充约束并选择「追加指令」。从执行记录展开手动运行的任务也可以追加。每次执行最多 8 条，每条最多 2000 个字符。协作任务由主 Agent 接收，已启动的子 Agent 不会重新执行。按计划自动触发的任务和 Office 预览关闭此入口。等待工具审批时请先处理审批。

「已收到」表示后端已保存。「已传给模型」表示观察到了对应的 DSH 用户消息和后续模型响应。未派发或明确拒绝的指令标为「未送达」。无法确认派发结果时显示「送达情况待核对」。可在执行记录核对，避免重复提交。成功会话只将确认送达的补充要求写入对话历史。删除会话时一并清理该会话的指令和回执。

### Office 在线编辑

从「我的文件」新建或导入 DOCX、XLSX、PPTX，点击文件进入 LobsterAI 原版编辑器。按 Ctrl+S 或 ⌘S 保存。服务器按文件摘要校验版本，拒绝覆盖他人已保存的修改。恢复草稿按账号、标签页和相对路径隔离，保存在工作区外，同一运行时合计最多 32 MiB。超过 24 小时的草稿在启动、打开文档或写入草稿时清理。草稿不能替代正式保存。

如需选区 AI 修改，进入「工作台」文件面板。以下说明适用于该面板的简易编辑器。点击 Word、Excel 或 PPT 新建文件，也可上传后点击文件名。按 Ctrl+S 或 ⌘S 保存到服务端工作区。「下载当前版本」包含未保存的修改。多人打开同一文档时，旧版本保存会被拒绝，请先下载草稿，再重新打开服务器上的版本核对。

- DOCX 可分段修改正文文字和添加段落。不同格式的文字分别编辑。
- XLSX 可切换工作表，按行列翻页，修改数值和文本。日期等显示原始值，已有公式只读，以等号开头的新内容按文本保存。
- PPTX 可切换幻灯片，编辑文本并复制当前页。复制页不带原页备注和批注。

需要 AI 辅助时，先保存文件，再点击非空的 Word 或 PPT 段落文本框或 Excel 非公式单元格。每次选择一个格式片段或单元格，最多 12000 个字符。输入修改要求，点击「预览修改」对照原文与建议。选择「确认并保存」才会写入服务器。放弃预览不会改动原件。其他人修改或删除原件后，旧预览将被拒绝，请重新打开文件核对。

预览使用独立的只读 DSH 会话，禁用工作区与 MCP 工具。选区原文和修改要求会传给已配置的模型并保存在本账号的执行记录中。记录包含源文件路径、版本、位置、原文摘要和确认保存后的版本。关闭标签或放弃预览不会删除执行记录。如需清理，请删除对应会话。

手动编辑在浏览器中修改文档包，图片等未编辑的部件随文件保留。界面不还原完整排版，不提供多人实时共同编辑或 DSH 直接改写 Office 文件。重要文档请保留原件，在 Office 中复核版式和计算结果。旧版二进制、加密、受保护、宏和签名文档不支持在线编辑。单文件及单个解压部件上限均为 8 MiB，解压总计最多 32 MiB、1500 个部件。

### 文件与工具权限

工作区位于 /data/workspace。网页支持多级目录、创建与删除空目录、批量导入和下载。每个文件传输上限 8 MiB，重名导入自动编号。文本编辑上限 512000 字节，只接受 UTF-8。二进制文件可下载，不能用文本编辑器打开。目录深度最多 15 层，隐藏文件、符号链接和多硬链接文件不可用。请同步更新前端 Nginx 与后端，Ingress 请求体限制至少设为 8 MiB。Agent 只能调用 workspace_list、workspace_read、workspace_write 和管理员显式允许的 MCP 工具。写入可覆盖已有文件。写入和 MCP 调用遵循上面的工具审批规则。不要把敏感数据放进工作区，模型可接收文件内容。

### 扩展安装中心

启用 DSH 后，从侧栏进入「技能与连接器」。「技能」管理个人和共享 Skills，「连接器」展示管理员授权的 MCP 服务。「工作台」中的「扩展」使用同一份安装记录。两个页面都可搜索和筛选已安装项目。变更个人安装或 MCP 时需等待活动任务结束，若配置已变化请刷新后重试。

- **MCP 市场**展示管理员预置及可选服务。展开可选项，核对传输方式和已授权工具，再安装。停用保留安装记录，卸载会删除该记录。预置项由部署管理员管理。
- **Skills 安装中心**支持导入 UTF-8 Markdown 或 ZIP。ZIP 仅接受一份 SKILL.md，允许放在一层目录下，不解压到工作区，不安装脚本或依赖。上传最多 64 KiB，正文最多 8192 个字符。预览原文和 SHA-256 后确认技能标识和版本，可自动识别文件开头由三条短横线分隔的 name 和 version 字段。标识为小写字母开头的字母、数字或短横线，最多 48 个字符，版本为三段数字。再次导入同名技能时更换版本号可替换原文。
- 每个运行环境最多保留 16 个个人技能，正文合计不超过 32768 个字符。已启用的指令随下一轮对话和定时任务发送给模型，请只安装可信内容。企业模式还可浏览共享版本并安装、切换或卸载。个人和共享技能分别管理，可能同时生效。
- 个人技能正文和 MCP 安装状态保存在 DATA_DIR 下的 extensions.sqlite，需持久化和备份。单用户部署共用该文件。任务快照记录启用的版本和摘要。

### 配置 MCP

由部署管理员在 .env 或 Kubernetes Secret 中添加以下可选配置，修改后重建容器或重启 Pod。示例中的地址、服务名和工具名需要替换。MCP_SERVERS 为单行 JSON 数组，MCP_ALLOWED_TOOLS 为逗号分隔的完整工具名。任务页显示启用的服务名和传输方式，扩展页还会显示授权工具，服务地址、命令和凭据留在服务端。

```dotenv
MCP_SERVERS=[{"name":"docs","transport":"streamable-http","url":"https://mcp.example.com/mcp"}]
MCP_ALLOWED_TOOLS=mcp__docs__search
```

要提供可选服务，在 MCP_SERVERS 内为该项设置 enabled=false 并增加 marketplace 元数据。示例需要替换为实际可信服务。

```dotenv
MCP_SERVERS=[{"name":"docs","enabled":false,"transport":"streamable-http","url":"https://mcp.example.com/mcp","marketplace":{"version":"1.0.0","description":"检索团队文档"}}]
MCP_ALLOWED_TOOLS=mcp__docs__search,mcp__docs__lookup
```

市场服务名使用与个人技能相同的标识规则，版本为三段数字，说明最多 512 个字符。每项至少批准一个工具，原始工具名仅含英文字母、数字、下划线和短横线，拼接后的完整工具名最多 64 个字符。市场自动按白名单生成 toolFilter，不要另配此字段。调整服务配置、授权工具或版本并重启后，旧安装需在页面确认更新。启动时不可连接的可选项会停用，修复后重新启用。移除市场条目并重启将清除其安装记录。

支持 streamable-http、sse 和 stdio。stdio 需要 command 和 args，程序及依赖须已安装在容器内。仅配置可信服务，stdio 进程以应用用户运行，可访问该用户的数据。外部 MCP 可产生工作区以外的副作用，请限制工具权限和 Pod 出站网络。不要把密钥写入镜像或提交到版本库。

### 定时任务

在侧栏「定时任务」中创建一次性或周期性任务，可编辑、暂停、恢复、手动运行、停止并筛选执行历史。一次性任务到期被领取后自动停用。过期后再次启用前，请先设置新的执行时间。运行中或等待人工复核的任务不能编辑或删除。原版页面编辑时保留服务端的只读策略、交付文件和预算设置。

使用「工作台」创建周期性任务时，输入五段 Cron、IANA 时区和任务指令。例如 `0 9 * * 1-5` 配合 `Asia/Shanghai` 表示上海时间工作日上午九点。后端每两秒检查 SQLite，按到期时间和优先级领取有空位的任务。每次运行会启动独立 DSH 会话，可在面板刷新后查看最近结果，或在历史列表查看以前的结果。删除任务保留已产生的会话。

已有任务默认保留写权限和串行互斥。等待审批时仍占用该任务和写入名额。独立的查询或报告分析可勾选“独立只读任务”，此时服务端只允许工作区列举和读取，禁止写入、MCP 和交付文件要求。该选项对定时和手动执行均生效。读取共享工作区仍可能看到其他任务刚写入的内容。

可在后端环境或对应用户的运行时 Secret 设置以下参数，重启后生效。

| 参数 | 默认值 | 作用 |
| --- | --- | --- |
| `TASK_CONCURRENCY` | 3 | 一个账号的任务并发数，范围 1–8，包含手动触发。最多一项非只读任务。无空位的到期任务等待后续调度，冲突的手动请求返回 409 |
| `MODEL_CONCURRENCY` | 4 | 每个运行时共享的模型并发数，范围 1–32。主 Agent、子 Agent、普通对话和网关共享队列。并发大于 1 时子 Agent 最多占用上限减一，余下额度可供主 Agent 汇总 |
| `MODEL_PROVIDER_ID` | 模型服务来源地址 | 用于区分用量统计，可填稳定的非敏感标识。管理后台分配的供应商会自动写入其 ID |
| `RUN_TIMEOUT_SECONDS` | 180 | 每次 DSH 执行的总期限，整数 1–180 秒，包括排队、审批、重启和恢复 |
| `RUN_MAX_TOKENS`、`RUN_MAX_USD` | 不限制 | 每次执行的输入与输出 Token 总数、美元费用上限。美元限额要求在 `MODEL_PRICING` 中为所选模型定价 |
| `TASK_MODELS` | `{}` | 可按用途选模型，例如 `{"office":"fast","scheduled":"primary","team":"secondary"}`。模型须属于 `MODEL` 或 `MODEL_ALLOWLIST`。未配置的用途沿用当前所选模型 |

创建任务时可展开“优先级与限额”。优先级为 0、1、2，每提高一级可提前最多约 5 秒参与排序，已等待较久的任务仍能排到前面。任务的时间、Token 和费用上限与服务端设置取较小值。运行时根据 DSH 上报的用量检查限额，累计主 Agent 和协作角色的用量。单次调用可使实际用量超出限额，未上报的用量也无法在此检查。执行记录显示收到的用量和按配置计算的费用。

等待写入或外部工具审批时让出模型名额，仍保留当前任务及写入互斥。并行审批全部处理后，主 Agent 重新排队取得名额再继续。取消或超时会移除等待项。另可在企业版设置[跨账号并发和费用预算](MULTIUSER.md#预算与账单)。

“预期交付的文本文件路径”可留空，也可以填入工作区相对路径，例如 `reports/daily.md`。请先创建父目录。每次运行会提示模型写入该文件，并核对本轮最后一次同路径写入的快照、字节数和 SHA-256。核验只证明本轮保存过这份文本，内容是否正确仍需业务检查。Office 文件、直接上传和外部 MCP 文件不在此范围内。

执行记录分别显示执行状态、文件交付状态、审批拒绝和超时次数。即使模型正常回复，未保存指定文件也会显示“未交付指定文件”。拒绝可选操作不影响已核验的文件。指定交付要求后，任务页保留最近一次执行完成且通过核验的会话。打开执行记录查看运行中的任务会自动检查审批。审批事件按编号关联，仅记录工具名、决策、时间和编号。

停机期间错过的多次触发在恢复后合并执行一次。定时任务和交互会话使用相同的工作区和工具权限。若手动迁移桌面定时任务，请先停用原任务，避免重复执行。

### 执行记录与恢复

打开“DSH · 服务器 → 执行记录”查看 Agent 就绪状态、活跃执行数、各次执行的进度、工具名、配置快照及结果。选择具体任务的“执行记录”可按任务筛选。“立即执行”会创建独立的一轮，保留原定时计划。任务面板的“查看结果”指向最近一次成功的会话，失败不会清除上次成功的结果。

刷新当前标签页并重新登录后，工作台会用本次提交编号查询服务器。已受理的 DSH 对话继续读取原执行的事件或已保存的结果，无需再次派发。找不到提交时请先检查执行记录，页面不会自动重发。提交回执保存在标签页的 `sessionStorage` 中，包含账号与数据库范围标识和随机提交编号，成功结束、退出或切换账号时清理。页面另按账号保存上次会话编号和编辑器的标签页标识。关闭标签页或禁止浏览器存储后，可从执行记录找回。

关闭浏览器不会取消 DSH 执行。短时断流会自动按事件游标恢复，重新登录后可在执行记录里查看进度。需要终止时点击“停止”。取消请求被接收后仍需等待 DSH 确认，已产生的外部副作用不会自动撤销。

| 状态 | 恢复方式 |
| --- | --- |
| 已领取，未派发 | 重启后检查运行时、模型和工具配置快照，匹配时继续派发 |
| 协作角色全部返回，主 Agent 尚未派发 | 保留协作结果。配置一致且时间和额度允许时从主 Agent 继续，沿用本次已耗时间、Token 和费用 |
| 已完整返回，提交失败 | 持久化完整回答后，重试本地事务，不再调用模型 |
| 派发后中断、取消未确认或配置已变更 | 标记待核对，暂停该任务或会话。先核实文件和外部操作，再点击“已核对，解除暂停” |
| 已确认取消或失败 | 保留该次记录，下一计划时间正常触发 |

已批准的 MCP 调用若缺少匹配的成功回执，会进入待核对。解除暂停不会重放原执行。若已有新的计划时间到期，调度器会合并补跑一次。外部 MCP、模型和文件系统无法与 SQLite 进行同一事务，不能保证外部操作恰好执行一次。无法确认时请先查外部系统，避免手动重跑造成重复操作。

Agent 经 workspace_write 写出的文本会按执行保存版本、字节数和 SHA-256。后续修改工作区文件不会改写历史快照。删除任务保留执行记录，删除会话会清除对应 Web 输入、事件和文件快照，但保留运行状态及时间。删除工作区原件不会删除历史版本。快照和事件持续占用 /data，请监控卷容量。MCP 产生的外部文件不在快照范围内。

### 数据治理

以下参数配置在用户运行时。企业管理员可以在“企业运维 → 数据治理”按账号查看最近一次采样。未配置工作区配额时跳过目录扫描。

| 变量 | 默认值 | 效果 |
| --- | --- | --- |
| `WORKSPACE_QUOTA_MB` | 0 | 正整数，单位 MiB。0 关闭。保存文本、Office、上传和 Agent 工作区写入前统计普通文件大小，超限后仍允许缩小文件。历史库、临时文件和外部进程写入另由卷配额管理 |
| `EVENT_ARCHIVE_DAYS` | 30 | 压缩已结束且无需核对的历史文本事件，保留原序号与回放内容。0 关闭，最大 36500 |
| `USAGE_RETENTION_DAYS` | 0 | 0 保留明细。设置 2–36500 后，将到期模型用量按 UTC 日、供应商和模型汇总，再删除对应明细和过期排队记录。启用前请备份，汇总后无法还原每条记录 |

新交付快照在账号内按 SHA-256 去重、压缩保存，下载时核对长度及摘要。删除最后一个引用才回收共享内容。启动及每分钟分批处理，单批最多迁移 8 个旧快照、压缩 100 条事件、汇总 1000 条用量并清理 1000 条排队记录。释放的 SQLite 页可复用，数据库文件不一定立即缩小。企业账单、审批和交付凭据独立保留。使用 [恢复演练](MULTIUSER.md#8-自动备份与隔离恢复)中的脚本校验备份。

### 从早期 Web 版本升级

先停止旧实例并备份整个 /data，再用新镜像挂载同一卷。升级后首次启动会在事务内回填会话标题、最近活动序号和搜索索引。数据量大时请预留磁盘空间和启动时间。支持 FTS5 时先按单字和相邻双字筛选，再按原文子串核验。使用 Web 后端写入会话，索引触发器依赖服务注册的 SQLite 函数。首次启动会创建缺失的任务表并追加交付和审批字段。历史执行默认为未配置交付要求，拒绝和超时不追溯计数。旧任务只导入可验证的最近结果，旧版运行中的任务进入待核对，未记录的历史无法补回。保持单副本和单写入者。旧版本无法读取新压缩快照和归档事件。回滚前停止新实例，核对已派发的任务再恢复升级前的一致备份，避免旧调度器重放已执行的操作。

## 本地开发

使用 Node 24.15 或更新的 24.x 和 npm 11.17 或更新的 11.x。在仓库根目录执行以下命令。根目录构建共用界面，Web 包通过独立锁文件构建企业控件、控制服务和用户运行时。先按上文配置 `apps/web/.env`。

```sh
npm ci
npm run web:enterprise
npm --prefix apps/web ci
npm --prefix apps/web test
npm --prefix apps/web run build
npm --prefix apps/web run local
```

访问 http://127.0.0.1:8080 。Node 同时提供 `dist-web/enterprise` 和 `apps/web/dist/app.*`，历史保存在 `apps/web/data`。如果希望沿用 5180，可先停掉占用该端口的本地网页版，再在 `apps/web/.env` 中设置 `PORT=5180`。单独启动 API 用 `npm --prefix apps/web start`，由运行环境注入变量，支持 HOST、PORT 和 DATA_DIR。

未设置 DSH_RUNTIME 时本地 Node 只提供普通对话和模型网关。完整功能使用上面的 Docker 方式，镜像已配置 DSH_RUNTIME=/opt/dsh。

## Kubernetes

以下示例使用 Bash。先登录镜像仓库，将 apps/web/deploy/kustomization.yaml 里的两个 newName 改成实际镜像地址。确保目标命名空间有拉取权限和可用的默认 StorageClass，使用支持 SQLite 文件锁的持久块存储。

```sh
REGISTRY=registry.example.com/team
docker build -f apps/web/Dockerfile --target backend -t "$REGISTRY/lobster-api:1.0.0" .
docker build -f apps/web/Dockerfile --target frontend -t "$REGISTRY/lobster-web:1.0.0" .
docker push "$REGISTRY/lobster-api:1.0.0"
docker push "$REGISTRY/lobster-web:1.0.0"

kubectl create namespace lobster
kubectl -n lobster create secret generic lobster-config --from-env-file=apps/web/.env --dry-run=client -o yaml | kubectl apply -f -
kubectl -n lobster apply -k apps/web/deploy
kubectl -n lobster rollout status deployment/lobster-api
kubectl -n lobster rollout status deployment/lobster-web
kubectl -n lobster port-forward service/lobster-web 8080:80
```

在本机访问 http://127.0.0.1:8080 。两个 Service 均为 ClusterIP。需要外部访问时，仅向 lobster-web 的 80 端口配置 HTTPS Ingress，保留根路径，关闭响应缓冲，读取超时设为 200 秒以上。更新 Secret 后执行 `kubectl -n lobster rollout restart deployment/lobster-api`。

后端使用单副本和 Recreate 策略。升级时会短暂中断，请备份挂载到 /data 的 PVC，避免删除 PVC。前端可独立扩容。/livez 检查进程，/readyz 检查数据库，均不调用计费模型。上线后需实际发送一条消息验证上游配置。

## 接口和桌面接入

除探针外，API 均要求 Authorization 请求头使用 Bearer WEB_TOKEN。

| 方法和路径 | 用途 |
| --- | --- |
| GET /api/sessions | 可选 q 搜索，按最近活动分页。下一页传 before=上次返回的 next，兼容 offset |
| GET /api/sessions/{id}?page=1 | 返回最近 20 轮 messages、此前轮数 skipped 和下一页游标 next。向前翻页用 before 指定游标 |
| GET /api/sessions/{id}?renderer=1 | 默认返回最近 20 轮和会话信息。传入 offset、limit 按消息位置读取，位置从 0 开始，最多 500 条。rail=1 返回消息导航摘要 |
| GET /api/submissions | 使用 Idempotency-Key 请求头查询本账号的 DSH 对话，返回原执行 id、session、status、prompt 和最近历史。记录不存在或已删除时返回 404 |
| GET 或 DELETE /api/sessions/{id} | 读取或删除一段对话 |
| POST /api/chat | JSON 提交 prompt、可选 id 和 team 数组（analyst、planner、reviewer，不重复）。逐行返回 JSON，specialist 为角色进度的 JSON 字符串，text 为正文增量，最后返回 id |
| GET、POST /api/extensions | 查看目录或提交 kind、name、revision、action，个人技能安装还需 version 和 content |
| POST /api/extensions/preview | 二进制 Markdown 或 ZIP，返回预览原文、摘要和可识别的名称及版本 |
| POST /api/sessions/fork | id 为源会话，turn 从 1 开始，返回新会话 id |
| GET /api/approvals | 本账号仍有效的审批请求，包含实际调用参数 |
| POST /api/approvals | 提交 id、runId 和 decision（allow 或 deny），重复或无效请求返回 409 |
| GET /api/agent | DSH 启用状态和 MCP 配置摘要 |
| GET /api/office | name 指定工作区路径，new=1 获取空白模板。响应头 x-office-version 为文件摘要 |
| POST /api/office | name 和 revision 作为查询参数，正文为二进制。revision 留空仅允许新建，版本冲突返回 409 |
| POST /api/office/editor | 原版编辑器使用 name、tab、action 打开、读取、新建、保存文档及管理草稿。写入时附带 baseVersion、revision 和文档二进制，按返回的 success 和 code 判断结果 |
| GET /api/files | 列表，附带 ?name=文件名 时读取内容 |
| POST 或 DELETE /api/files | 传入 name 和写入时的 content |
| GET、POST 或 DELETE /api/tasks | 列表、创建、编辑或删除。POST 携带 id 更新任务，仅传 id 和 enabled 可暂停或恢复。创建传入 prompt、schedule、zone，一次性任务用 `@once` 并传毫秒时间戳 at。可选 name、expectedFile 或 readOnly=true，也可附带 `limits` 对象，例如 `{"priority":2,"seconds":90,"tokens":12000,"usd":0.8}`。删除传入 id |
| GET /api/task-history | 按 taskId、起止毫秒时间戳 from 和 until（不含）、可重复的 state 筛选。offset、limit 控制分页，返回 count 和 rows |
| GET /api/runs 或 /api/tasks/{id}/runs | 按执行编号倒序，每页 30 条，下一页传入上页最后一条的 cursor。`phase` 为当前执行阶段，`meteredTokens` 和 `meteredUsd` 为已上报的用量和预估美元费用 |
| POST /api/tasks/{id}/runs | 立即执行，必须传 Idempotency-Key 请求头，返回执行 id |
| GET /api/runs/{id}/events?after=0 | 返回执行状态、交付状态 delivery、审批拒绝次数 denied、超时次数 timeouts、会话和最多 100 个事件。下次传入最后收到的 seq |
| GET /api/runs/{id}/files/{fileId} | 读取本次 Agent 写入的文本快照，fileId 来自 artifact 事件 |
| POST /api/runs/{id}/cancel | 请求停止，继续查询事件确认最终状态 |
| POST /api/runs/{id}/acknowledge | 人工核实后解除暂停，不重复执行 |
| GET /v1/models | 返回配置的单个模型 |
| POST /v1/chat/completions | 透传该模型的流式或普通请求，不写入 Web 会话 |

DSH 管理原生会话上下文。DSH 对话支持 Idempotency-Key，响应头 X-Run-Id 标识本次执行。每次新提交使用新的随机键，网络重试应保持原键及输入不变。键允许 1 至 128 个英文字母、数字、下划线或短横线。旧版普通对话和 /v1 网关不使用 DSH 执行记录。普通对话使用最近 20 轮。每次输入最多 16000 个 UTF-16 代码单元，单轮超时 180 秒。

桌面端可在自定义 OpenAI 兼容提供商中填写服务地址加 /v1，选择 Chat Completions，密钥填 WEB_TOKEN，模型 ID 与 MODEL 保持一致。工具调用需要上游模型支持。网关仅代理模型请求，桌面会话和工具仍由本机管理。
