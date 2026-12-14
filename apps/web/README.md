# LobsterAI Web 服务端

需要多个用户独立登录、独立 Agent 工作区和定时唤醒时，使用[多用户部署指南](MULTIUSER.md)。本页介绍原有单用户模式。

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

访问 http://127.0.0.1:8080 ，输入 WEB_TOKEN。看到 DSH 服务器按钮后即可操作工作区和定时任务。使用命名卷保存 /data，备份时同时保留 web.sqlite、dsh-profile 和 workspace。

### 文件与工具权限

工作区位于 /data/workspace。网页支持列出、新建、读取、覆盖和删除单层 UTF-8 文本文件，每个文件上限 512000 字节。Agent 只能调用 workspace_list、workspace_read、workspace_write 和管理员显式允许的 MCP 工具。写入可覆盖已有文件。需要确认的操作默认拒绝，不开启交互式审批或 Shell。不要把敏感数据放进工作区，模型可接收文件内容。

### 配置 MCP

由部署管理员在 .env 或 Kubernetes Secret 中添加以下可选配置，修改后重建容器或重启 Pod。示例中的地址、服务名和工具名需要替换。MCP_SERVERS 为单行 JSON 数组，MCP_ALLOWED_TOOLS 为逗号分隔的完整工具名。浏览器只显示启用的服务名和传输方式。

```dotenv
MCP_SERVERS=[{"name":"docs","transport":"streamable-http","url":"https://mcp.example.com/mcp"}]
MCP_ALLOWED_TOOLS=mcp__docs__search
```

支持 streamable-http、sse 和 stdio。stdio 需要 command 和 args，程序及依赖须已安装在容器内。仅配置可信服务，stdio 进程以应用用户运行，可访问该用户的数据。外部 MCP 可产生工作区以外的副作用，请限制工具权限和 Pod 出站网络。不要把密钥写入镜像或提交到版本库。

### 定时任务

在服务器面板输入五段 Cron、IANA 时区和任务指令。例如 `0 9 * * 1-5` 配合 `Asia/Shanghai` 表示上海时间工作日上午九点。后端每两秒检查 SQLite，串行执行到期任务。每次运行会启动独立 DSH 会话，可在面板刷新后查看最近结果，或在历史列表查看以前的结果。删除任务保留已产生的会话。运行中的任务不能删除。

停机期间错过的多次触发在恢复后合并执行一次。定时任务和交互会话使用相同的工作区和工具权限。若手动迁移桌面定时任务，请先停用原任务，避免重复执行。

### 执行记录与恢复

打开“DSH · 服务器 → 执行记录”查看 Agent 就绪状态、活跃执行数、各次执行的进度、工具名、配置快照及结果。选择具体任务的“执行记录”可按任务筛选。“立即执行”会创建独立的一轮，保留原定时计划。任务面板的“查看结果”指向最近一次成功的会话，失败不会清除上次成功的结果。

关闭浏览器不会取消 DSH 执行。短时断流会自动按事件游标恢复，重新登录后可在执行记录里查看进度。需要终止时点击“停止”。取消请求被接收后仍需等待 DSH 确认，已产生的外部副作用不会自动撤销。

| 状态 | 恢复方式 |
| --- | --- |
| 已领取，未派发 | 重启后检查运行时、模型和工具配置快照，匹配时继续派发 |
| 已完整返回，提交失败 | 持久化完整回答后，重试本地事务，不再调用模型 |
| 派发后中断、取消未确认或配置已变更 | 标记待核对，暂停该任务或会话。先核实文件和外部操作，再点击“已核对，解除暂停” |
| 已确认取消或失败 | 保留该次记录，下一计划时间正常触发 |

解除暂停不会重放原执行。若已有新的计划时间到期，调度器会合并补跑一次。外部 MCP、模型和文件系统无法与 SQLite 进行同一事务，不能保证外部操作恰好执行一次。无法确认时请先查外部系统，避免手动重跑造成重复操作。

Agent 经 workspace_write 写出的文本会按执行保存版本、字节数和 SHA-256。后续修改工作区文件不会改写历史快照。删除任务保留执行记录，删除会话会清除对应 Web 输入、事件和文件快照，但保留运行状态及时间。删除工作区原件不会删除历史版本。快照及事件占用 /data，未启用自动过期，请监控卷容量。MCP 产生的外部文件不在快照范围内。

### 从早期 Web 版本升级

先停止旧实例并备份整个 /data，再用新镜像挂载同一卷。首次启动会追加 task_runs、run_events、run_files 表。旧任务只导入可验证的最近结果，旧版运行中的任务进入待核对，未记录的历史无法补回。保持单副本和单写入者。回滚前停止新实例，核对已派发的任务再恢复一致的备份，避免旧调度器重放已执行的操作。

## 本地开发

使用 Node 24.15 或更新的 24.x，Web 包有独立锁文件。

```sh
npm --prefix apps/web ci
npm --prefix apps/web test
npm --prefix apps/web run build
npm --prefix apps/web run local
```

访问 http://127.0.0.1:8080 。本地模式由 Node 同时提供静态文件，历史保存在 apps/web/data。单独启动 API 用 `npm --prefix apps/web start`，由运行环境注入变量，支持 HOST、PORT 和 DATA_DIR。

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
| GET /api/sessions?offset=0 | 按最近活动分页 |
| GET 或 DELETE /api/sessions/{id} | 读取或删除一段对话 |
| POST /api/chat | JSON 提交 prompt 和可选 id，逐行返回 JSON 文本增量 text，最后返回 id |
| GET /api/agent | DSH 启用状态和 MCP 配置摘要 |
| GET /api/files | 列表，附带 ?name=文件名 时读取内容 |
| POST 或 DELETE /api/files | 传入 name 和写入时的 content |
| GET、POST 或 DELETE /api/tasks | 列表、创建或删除。创建传入 prompt、schedule、zone，删除传入 id |
| GET /api/runs 或 /api/tasks/{id}/runs | 按执行编号倒序，每页 30 条，下一页传入上页最后一条的 cursor |
| POST /api/tasks/{id}/runs | 立即执行，必须传 Idempotency-Key 请求头，返回执行 id |
| GET /api/runs/{id}/events?after=0 | 返回当前状态、会话和最多 100 个事件。下次传入最后收到的 seq |
| GET /api/runs/{id}/files/{fileId} | 读取本次 Agent 写入的文本快照，fileId 来自 artifact 事件 |
| POST /api/runs/{id}/cancel | 请求停止，继续查询事件确认最终状态 |
| POST /api/runs/{id}/acknowledge | 人工核实后解除暂停，不重复执行 |
| GET /v1/models | 返回配置的单个模型 |
| POST /v1/chat/completions | 透传该模型的流式或普通请求，不写入 Web 会话 |

DSH 管理原生会话上下文。DSH 对话支持 Idempotency-Key，响应头 X-Run-Id 标识本次执行。每次新提交使用新的随机键，网络重试应保持原键及输入不变。键允许 1 至 128 个英文字母、数字、下划线或短横线。旧版普通对话和 /v1 网关不使用 DSH 执行记录。普通对话使用最近 20 轮。每次输入最多 16000 个 UTF-16 代码单元，单轮超时 180 秒。

桌面端可在自定义 OpenAI 兼容提供商中填写服务地址加 /v1，选择 Chat Completions，密钥填 WEB_TOKEN，模型 ID 与 MODEL 保持一致。工具调用需要上游模型支持。网关仅代理模型请求，桌面会话和工具仍由本机管理。
