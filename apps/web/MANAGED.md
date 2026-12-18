# 受管 Local Web 部署指南

适用于独立新环境和离线迁移后的环境。开启 `LOBSTER_WEB_MANAGED=1` 后，浏览器访问同一个 HTTPS/WSS 入口。控制服务处理登录、企业管理和模型预算，将工作区页面、HTTP 和 WebSocket 转发给当前用户的 Local Web 服务。原版 React、Office、DSH、工作区、MCP、IM 和定时任务均运行在用户实例中。开发者本机的 `npm run web` 仍只监听回环地址。

| 组件 | 端口和职责 |
| --- | --- |
| lobster-api | 8080，唯一对接 Ingress 的 Service。处理登录、鉴权、唤醒、转发和退出 |
| lobster-scheduler | 8080 仅供健康检查。检查各实例状态，协调休眠和任务唤醒 |
| lobster-u-用户ID | 5180 仅集群内部可见。每个账号独立的凭据、Service、Deployment 和 RWO PVC |
| PostgreSQL | 保存账号、会话摘要、审计、运行时状态和租约，不保存用户的 SQLite 文件 |

## 使用范围

图片和视频任务由控制服务与调度服务统一管理。请按[企业媒体生成中心](MEDIA.md)配置模型、预算、灰度和存储。Compose 可在 `private/platform.env` 中设置相关变量，Kubernetes 使用控制服务和调度服务共用的 Secret。

- 使用单独的域名、数据库、命名空间及数据卷。不能将存量企业版直接原地切换。控制服务检查账号的部署模式，实例检查卷根目录的 `.lobster-owner` 和旧版 `web.sqlite`。不要手工删除这些标识。恢复时从同一账号的备份还原。
- 从原版工作区侧栏进入 `/manage`。普通成员可查阅和安装共享 Skills。管理员还可以管理用户、绑定 OIDC subject、发布或下架技能、管理供应商和预算、查看审计与运行状态。可直接访问 `/manage` 登录，无需先唤醒个人工作区。控制服务复用[企业模式](MULTIUSER.md)的权限、账单和插件管理接口。企业页面的插件插槽不会自动出现在原版工作区。
- 适用于受信任用户。每个账号独立一个工作负载，同一账号下的 Agent 可以共享目录。按租户限制出站流量及敏感内网访问。按需放通模型、工具和 IM 服务。不要向用户实例挂载 Docker socket、宿主目录或集群管理令牌。需要浏览器自动化时额外准备可在沙箱内启动的 Chromium，当前精简镜像仅包含 Playwright 客户端。依赖浏览器回连本机的 MCP OAuth 需要另外配置可达的回调。
- 挂载点固定为 `/data`，项目文件在 `/data/workspace`，应用状态在 `/data/local-web`。容器以 UID 1000 运行，根文件系统只读。DSH 可写的 `/tmp` 使用独立临时卷，禁止将持久工作区置于该目录内。

## 本机 Docker 验证

以下 Bash 命令从仓库根目录执行。使用 Node 24、npm 11 和 Docker Compose。选择尚未生成过 `apps/web/private` 的独立检出目录，保留原有环境的凭据。

```bash
cd apps/web
npm ci
node deploy/platform.ts init alice slot1
printf '%s\n' 'LOBSTER_WEB_MANAGED=1' 'PUBLIC_ORIGIN=http://127.0.0.1:8080' >> private/platform.env
sed -i 's/^RESERVED_RUNTIMES=.*/RESERVED_RUNTIMES=slot1/' private/platform.env
node deploy/platform.ts compose > compose.multi.yaml
docker compose -p lobster-managed -f compose.multi.yaml up -d --build
```

访问 [本机入口](http://127.0.0.1:8080/)。用 `private/alice.login` 中的令牌登录。预留的 `private/slot1.login` 仅作为一次性注册邀请，注册时填写显示名称并保存只显示一次的新令牌。不要提交、打印或共享其他账号的凭据。Compose 启动时全部用户容器常驻，用户之间使用不同的 Docker 网络。停止时使用 `docker compose -p lobster-managed -f compose.multi.yaml down`，保留命名卷。

## 模型、预算和共享 Skills

- 在 `private/lobster-u-账号.env` 或相应的 Secret 中同时配置 `MODEL`、`MODEL_ENDPOINT` 和 `MODEL_API_KEY`，地址为完整的 OpenAI 兼容 HTTPS 聊天端点，路径以 `/chat/completions` 结尾。三项留空可登录、管理和浏览文件，无法调用模型。配置不完整会阻止用户服务启动。修改环境变量后重建对应容器。管理中心可从已上报的模型列表中指定默认模型，额外型号由逗号分隔的 `MODEL_ALLOWLIST` 指定。受管用户不能替换供应商、导出密钥或直接测试自选端点。
- 控制服务地址由部署脚本设置为 `MODEL_CONTROL_URL=http://lobster-api:8080`。用户实例每 5 秒同步默认模型和调度暂停状态。控制服务不可达时暂停新任务。模型网关在每次调用前校验账号、允许的型号和已安装的共享技能版本及摘要，再将内容加入系统提示。下架后下一次调用生效。已发出的请求和已有上下文不受影响。共享技能仅提供文本指令，管理员应审查内容。
- 在管理中心的“预算与账单”设置企业、团队、账号或供应商的并发及日/月限额。设置美元限额时须为每个模型配置每百万 Token 的美元单价，例如 `MODEL_PRICING={"model-id":{"input":1,"output":3}}`。缺失价格或超限会阻止调用。网关先预留含共享指令的输入及输出上限，再按实际用量结算。上游未返回用量时保留估算。“模型用量”只显示最近 24 小时有实测回执的成功调用。工作区和插件自主发出的外部网络请求不在模型网关计量范围内，应在出口限制可访问的服务。
- Kubernetes 的供应商分配和资源调整默认关闭。按[企业部署说明](MULTIUSER.md)配置 `K8S_ADMIN_SETTINGS=true`、`ADMIN_MODEL_ENDPOINTS` 和 `PROVIDER_VAULT_KEY`，重新生成清单。先让目标实例休眠再变更配置。Compose 下可直接更新对应环境文件。

## 从企业版离线迁移

1. 停止原入口写入、调度器和所有用户实例，确认没有在途请求、未结算调用、配置变更或待处理的任务。完成 SQLite checkpoint，创建 PostgreSQL 副本以及按账号对应的只读卷快照。保留原环境和密钥。旧卷没有可验证的账号绑定，需按原 PVC 名逐个核对账号。不要在生产库或已有用户卷上运行下列命令。
2. 为每个账号准备新卷，保证 UID 1000 可写。含数据的旧卷须有 `web.sqlite` 和 `workspace/`，可选 `extensions.sqlite`。从未启动且没有数据的预留账号可使用空卷。以下 Bash 示例中 `LEGACY` 和 `TARGET` 必须对应已存在的卷，`WORKER_IMAGE` 为本次构建的 managed 镜像。

```bash
set -eu
export RUNTIME_OWNER=alice
export LEGACY=alice-offline-snapshot TARGET=alice-new
docker volume inspect "$LEGACY" "$TARGET" >/dev/null
for mode in plan apply verify; do
  docker run --rm --network none --read-only --tmpfs /tmp -e RUNTIME_OWNER \
    -v "$LEGACY:/legacy:ro" -v "$TARGET:/data" "${WORKER_IMAGE:?}" \
    node dist-web/migrate.cjs "$mode"
done
```

3. `plan` 读取会话、对话轮数和文件数。`apply` 拒绝非空目标、重叠路径、未提交的日志、链接和特殊文件。失败后带有 `.lobster-importing` 的卷不能启动，应另外准备空卷重试。首次启动前运行 `verify`，按 SHA-256 校验源快照、文件树和目标数据库，启动后数据库会变化。迁移清单保存在新卷的 `.lobster-migration.json`。
4. 迁移已完成的对话文本、标题、置顶与分叉关系、工作区文件、定时任务和仍关联任务的运行历史。旧 DSH 原生会话、未完成执行、审批、工具事件和历史文件快照保留在原备份中。所有导入任务默认停用，旧的只读约束、交付要求和资源限制在清单中保留，逐项复核后再启用。个人文本技能以 `imported-` 前缀导入并停用。MCP 只记录安装清单，凭据和工具授权需重新配置。
5. 全部新卷验证后，准备 `private/cutover.env`，沿用原 `PLATFORM_USERS` 完整账号集合，设置 `LOBSTER_WEB_MANAGED=1`、新的 `PUBLIC_ORIGIN` 和指向**离线副本**的 `DATABASE_URL`。将控制镜像与副本放在隔离网络，保持其他服务关闭。

```bash
docker run --rm --network "${MIGRATION_NETWORK:?}" --env-file private/cutover.env \
  "${CONTROL_IMAGE:?}" --migrate-platform
```

6. 切换事务检查完整账号集合、近 45 秒心跳、在途租约、未结算调用和配置变更，发现冲突即回滚。切换会注销旧会话、清理运行状态并写入审计。保留账号权限、SSO 绑定、共享技能及安装版本、供应商、预算和账单。重复执行已切换的副本会返回 0。恢复原供应商加密密钥、用户 Secret 和模型覆盖配置，并使平台连接到已切换的副本。
7. 在新命名空间挂载各自的新卷，启动控制服务与调度器，按下文验收后再切换入口。核对默认模型、共享技能、账单及导入任务。回退时先停新环境再恢复原环境，切换后产生的新数据需单独核对，两套环境不能同时执行同一批任务。

## Kubernetes 首次部署

在另一套全新配置中初始化账号，设置上述受管标志和预留账号。将 `private/platform.env` 中的 `PUBLIC_ORIGIN` 设为实际的 HTTPS 源，例如 `https://work.example.com`，末尾不要加斜杠。将 `DATABASE_URL` 设为集群可达的专用 PostgreSQL 连接串。准备支持 NetworkPolicy 的 CNI、可用的默认存储类和镜像拉取权限。以下命令在 `apps/web` 中执行，将示例镜像仓库替换为自己的地址。

```bash
export NS=lobster-managed
export IMAGE_PREFIX=registry.example.com/team
export IMAGE_TAG=$(git rev-parse --short HEAD)
for pair in control:control managed:local-web; do
  image="$IMAGE_PREFIX/lobster-${pair#*:}:$IMAGE_TAG"
  docker build --platform linux/amd64 -f Dockerfile --target "${pair%:*}" -t "$image" ../..
  docker push "$image"
done

node deploy/platform.ts cluster > cluster.multi.yaml
kubectl create namespace "$NS"
kubectl -n "$NS" create secret generic lobster-platform --from-env-file=private/platform.env
for file in private/lobster-u-*.env; do
  kubectl -n "$NS" create secret generic "$(basename "$file" .env)" --from-env-file="$file"
done
kubectl -n "$NS" apply -f cluster.multi.yaml
kubectl -n "$NS" rollout status deployment/lobster-api
kubectl -n "$NS" rollout status deployment/lobster-scheduler
kubectl -n "$NS" get deployment,svc,pvc,networkpolicy
```

- 将站点根路径转发到 `lobster-api:8080`，保留 Host、Origin、Cookie、Set-Cookie、路径和查询参数。启用 WebSocket Upgrade，关闭流式响应缓冲，上传上限至少 80 MiB。为首次拉取镜像和挂载卷预留超过 120 秒的请求时间，长连接需要更长的读取超时。入口限制登录频率、拒绝外部访问 `/internal/` 和监控端点。不要记录 Cookie、回调参数或 DSH 票据路径。
- 用户资源按账号预先声明，初始副本为 0。注册不创建 Pod。首次访问工作区时在用户租约内扩容至 1，校验 owner 和 generation 后转发。使用延迟绑定存储类时，PVC 在首次调度前可处于 Pending。默认仅授权指定用户 Deployment 的缩放操作。不要为用户实例添加 HPA，升级时避免持续将运行中的实例副本强制同步为 0。
- 新增名额使用 `node deploy/platform.ts add slot2`，同步更新预留名单、平台 Secret、用户 Secret、RBAC 和用户资源，再滚动重启控制及调度服务。禁用账号或撤销会话可中止已有连接。备份 PostgreSQL 与各用户 PVC 时保持账号映射一致。
- `IDLE_SECONDS` 默认 1800，最小 60。调度器依据活跃请求、Agent、编辑状态、IM 和定时任务判断是否可休眠。长连接会固定实例。休眠时保留 PVC，临近任务时间由平台唤醒，执行仍由用户服务负责。镜像拉取过慢时任务可能延迟，需结合集群启动耗时评估预热策略。

## 验收

1. 匿名访问首页应转到 `/auth/login`，业务接口和两条 WebSocket 应返回 401。注册后用户实例仍为 0。用两个浏览器同时登录同一账号，应只有一个实例。
2. `GET /auth/session` 返回当前账号，`POST /auth/refresh` 续期。登录、注册、刷新和退出的 POST 请求都需要正确的 Origin。浏览器使用 HttpOnly 和 Secure 的 8 小时会话 Cookie，令牌登录支持 JSON 或同源表单。
3. 验证工作区、会话、文件版本和 IM，确认 `/api/agent/stream` 与 `/api/office/online` 能返回 101。打开 DSH 完整视图，地址应保持在站内 `/dsh/view/`，重复消费同一票据应返回 410。
4. 两个账号不能读取彼此的文件。退出当前会话应使旧 Cookie 和连接失效，同一账号的其他会话仍可使用。退出不依赖用户 Pod 在线，本入口立即断开连接，其他入口副本每 5 秒复核一次会话。
5. 在测试命名空间验证空闲缩容、再次唤醒和数据持久化。需要回退时将流量切回原企业环境，保留新环境的数据卷和数据库供核查。
