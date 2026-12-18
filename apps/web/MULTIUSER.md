# 多用户 Web 服务端

如需每个用户在自己的 Pod 中运行完整的原版 5180 页面、HTTP、WebSocket 和 DSH，请使用[受管 Local Web 部署指南](MANAGED.md)。下文说明默认企业模式，两种模式需要独立的数据和入口。

本指南使用独立的 Compose 项目或 Kubernetes 命名空间。单用户模式仍按 [README](README.md) 部署。以下命令使用 Bash、Node 24.15 以上的 24.x 版本，从仓库根目录进入 Web 包后执行。

前端镜像直接构建 LobsterAI 原版浏览器界面和企业控件。用户在站点根路径用令牌或已配置的 SSO 登录。管理员可点「进入管理后台」，已登录的管理员也可访问 `/#admin`。文件、扩展、定时任务和审批都连接当前账号的服务端运行时。无需部署本机 5180 服务。升级时同步更新前端、控制服务和用户运行时，确保会话标识与消息位置响应头能传到浏览器。

原版「我的文件」中的 Word 编辑器需要 WebAssembly。若 Ingress 另设内容安全策略，请在 `script-src` 中允许 `'wasm-unsafe-eval'`，与[前端镜像配置](deploy/nginx.conf)保持一致。升级前备份用户工作区和 SQLite 数据。启动时会补充定时任务字段并创建独立的编辑草稿表。

## 1. 创建用户

```sh
cd apps/web
npm ci
node deploy/platform.ts init alice bob
```

用户 ID 以小写字母开头，只能包含小写字母和数字，最长 31 个字符。初始化不会覆盖已有 private 目录。新增用户使用 `node deploy/platform.ts add carol`，配置其模型后重新生成清单、更新 Secret 并重启管理和调度服务。不要复用已分配的用户 ID 或持久卷。

| 私有文件 | 用途 |
| --- | --- |
| private/alice.login | 仅交给 Alice 的登录令牌，浏览器中输入此值 |
| private/lobster-u-alice.env | Alice 的运行时内部令牌、模型和 MCP 配置 |
| private/platform.env | 用户 ID、登录令牌摘要、运行时内部凭据、数据库连接和可选 IDLE_SECONDS |
| private/database.env | 本地 Compose 的 PostgreSQL 初始化密码 |

分别填写每个用户的 MODEL、MODEL_API_KEY、MODEL_ENDPOINT，地址需包含 /chat/completions。MCP_SERVERS 和 MCP_ALLOWED_TOOLS 见单用户说明。保留自动生成的 WEB_TOKEN，仅供管理服务访问该运行时。支持独立随机令牌和可选的企业 OIDC 单点登录。浏览器只在内存中保存手动输入的令牌。管理中心的账号变更保存在 PostgreSQL，重启不会覆盖。

### 预留账号与管理员

新建配置默认首个账号为管理员。已有部署首次升级前，在 private/platform.env 设置 `PLATFORM_ADMINS=alice`，多个 ID 用英文逗号分隔。若需线上开通用户，先用 add 生成全新的账号和资源，在首次启动这些资源前设置 `RESERVED_RUNTIMES=slot1,slot2`，不要分发这些预留账号的 .login 文件。以上字段和 PLATFORM_USERS 的登录摘要仅在首次写入对应账号时使用。升级时同步更新控制、调度和运行时镜像。备份并保护 PostgreSQL，丢失数据库会导致凭据和权限重新从初始化配置导入。

管理员登录后进入「管理中心 → 用户管理」。展开预留账号，填写名称、勾选启用、保存，然后签发一次性展示的随机令牌，或填写企业身份。普通账号不能管理用户或发布技能。管理员不能停用自己或取消自己的管理权限。修改自己的绑定或令牌后关闭窗口并重新登录。保留至少一个可用的应急管理员。

- 客户端每分钟发送一次心跳，最近两分钟有请求的用户显示为在线。点击刷新更新列表。浏览器休眠会影响此状态。
- 保存账号会清除此账号的企业会话。签发新令牌会替换旧令牌并注销企业会话。撤销令牌与会话后仍可用已绑定的企业身份重新登录。停用会同时清除令牌并阻止后续登录和新调度，重新启用不会恢复旧令牌。已受理的请求可能继续执行。Kubernetes 调度器会将停用账号的运行时缩到零，Compose 保留容器。
- 不要将曾使用的运行时转交给另一个人。改名、解绑和停用都不会清除工作区和历史。容量用完后通过 add 和部署流程补充新资源。

### 企业 SSO

在企业身份提供商创建机密 Web 应用，启用授权码、PKCE S256、OIDC discovery 和签名 ID Token。登记精确回调地址 `https://ai.example.com/api/auth/callback`。在 private/platform.env 设置以下字段，更新管理和调度服务的 Secret 并重启。公网入口必须启用 HTTPS，反向代理保留 Origin、Cookie 和 Set-Cookie，不记录回调查询参数。

```dotenv
PUBLIC_ORIGIN=https://ai.example.com
OIDC_ISSUER=https://id.example.com/realms/company
OIDC_CLIENT_ID=lobster-web
OIDC_CLIENT_SECRET=replace-with-client-secret
```

管理员为账号绑定该应用返回的精确 sub。系统按 issuer 和 sub 匹配，不按邮箱自动创建或匹配用户。浏览器点击「企业单点登录」。授权流程有效期五分钟且仅能使用一次。会话 Cookie 有效期八小时，退出仅清除本平台会话。要强制某个用户只用企业身份，绑定并验证成功后由另一管理员撤销该用户的令牌。企业目录停用用户时应同步在管理中心停用，不提供 SCIM 自动同步。

### 协作、会话分叉和工具审批

登录工作台后可选择只读协作角色、从任意已完成的回答分叉并处理待审批工具，详见[工作台说明](README.md#多-agent-协作与分叉)。每个账号在自己的运行时中处理审批，管理后台不提供跨用户审批。分支和协作角色共用该账号工作区。角色调用计入模型用量。

升级时同步更新 Web 和用户运行时。**现有定时任务的写文件和 MCP 调用默认也需人工审批**。无人值守的任务请先核对必要权限，按用户在运行时 Secret 设置 SCHEDULED_AUTO_APPROVE 并重启对应 Pod，未列出的工具仍需审批。

### MCP 市场与个人 Skills

在每个用户的运行时 Secret 中配置 MCP_SERVERS 和 MCP_ALLOWED_TOOLS，按[扩展安装中心说明](README.md#扩展安装中心)声明可选服务并更新对应的 Pod。管理服务沿用账号鉴权、唤醒及路由机制。工作台「扩展」可浏览和管理该运行时的 MCP 与个人技能，也可直接选择下方的共享版本。用户无法从浏览器指定 MCP 命令、密钥或外部服务地址。

个人技能和 MCP 安装记录位于各自 PVC 的 /data/extensions.sqlite，共享技能仍由控制数据库管理。重新分配账号或恢复卷时，请核对个人指令和已启用的服务。个人安装与共享安装独立，下架共享版本不会删除用户自行导入的副本。

### 企业界面插件

管理员可在独立管理后台顶部打开「界面插件」，也可以在聊天页点击右上角的拼图图标。控制面按已认证账号选择版本，普通成员的响应仅包含本账号实际生效的插件。发布和轮询不唤醒工作区。

1. 新建、导入或「编辑升级」后，点「灰度发布」。搜索并勾选试用账号，或将比例调整至 1%～99%。比例为 0 时仅向指定账号发布。最多可指定 128 个启用账号。页面显示两组去重后的预计覆盖人数。
2. 确认开始灰度后，范围外的用户继续使用稳定版。若为首次试发，其他人暂时看不到插件。管理员也按同一规则使用插件，在管理页可查看本账号生效版本。灰度期间可紧急停用整个插件，重新启用时沿用原来的发布范围。
3. 选择「调整范围」扩大或缩小覆盖。分组取插件 ID 和账号 ID 的 SHA-256 摘要，映射到 0～99，分组值低于所选比例即入选。相同账号跨浏览器、控制面副本和重启保持分组。小规模团队的实际占比可能偏离所选百分比，指定账号始终额外入选。账号列表变化时百分比覆盖范围会动态变化。
4. 「全量发布」将灰度版设为稳定版。「撤回灰度」让所有账号恢复原有界面。已撤回的版本仍可在「版本历史」中重新灰度或设为稳定版。每个插件同时只允许一个灰度版本。全量替换、恢复历史、快捷回滚或卸载前，先结束该插件的灰度。

可参考[手机端灰度范围设置](../../specs/features/web-runtime/assets/rollout-mobile.png)和[桌面端版本对比](../../specs/features/web-runtime/assets/rollout-history.png)。示例使用三个测试账号。

#### 灰度效果与自动回滚

打开「界面插件」查看[当前灰度批次](../../specs/features/web-runtime/assets/rollout-health.png)和近 30 天内最新 10 条告警。面板可见时每 5 秒刷新。下列统计均按账号去重，刷新、重复点击和多标签页不会放大样本。

| 指标 | 口径 |
| --- | --- |
| 已上报 | 控制面收到至少一个有效事件的入选账号。预计覆盖人数包括尚未打开工作台的账号 |
| 已应用 | 浏览器在前台应用了该批次的工作台配置，或已使用该版本的组件。管理后台预览不计入 |
| 已交互 | 触发过插入草稿或打开工作台操作。纯外观插件可以为零 |
| 异常账号 | 组件渲染、点击处理报错或成员确认「反馈异常」的账号并集。异常率为异常账号数除以已上报账号数 |
| 用户反馈 | 成员在聊天页的「界面插件」内主动反馈过异常的账号，已计入异常账号 |

默认累计至少 5 个账号、异常率达到 20% 时告警，每批仅一次。最少上报账号数可设为 2 至 10000，阈值为 1% 至 100% 的整数。样本少于最小值时只统计。勾选「达到阈值时自动撤回灰度版」后，在同一事务内撤回该批次并写入审计记录。可查看[自动回滚示例](../../specs/features/web-runtime/assets/rollout-auto-rollback.png)。已发布过的插件恢复稳定版，首次试发的插件隐藏，版本历史保留。全量发布后不再自动撤回。调整范围、策略或重新启用插件会开启新批次，旧事件失效。

这些指标源自已认证客户端，可以反映使用和反馈，无法检测浏览器整体崩溃、离线或旧客户端未上报等情况。小团队启用自动回滚前请评估单个账号反馈的影响。控制面只保存批次内的账号摘要和事件标志，批次结束后清理明细。告警不含账号、文案、提示词或堆栈。未配置 `ALERT_WEBHOOK_URL` 时仅站内告警，配置后调度器向同一个 HTTPS 地址发送 `type=ui-plugin.alert` 的聚合快照。发送失败后至少等待 60 秒重试，最多重试 30 天。接收方可按插件 ID 和批次号去重。

#### 自动化接口

管理员使用 `GET /api/ui-plugins?audience=team-desk` 查询启用账号及分组值，使用 `GET /api/ui-plugins?history=team-desk` 查看指定插件的版本清单。向 `/api/ui-plugins` 发送 POST 时必须附带最新的 `revision`。每次成功操作返回更新后的快照。并发写入只有一个能成功，收到 409 时先重新读取。下表示例假设插件 ID 为 `team-desk`，目标版本为 `1.2.0`。

| 操作 | 请求字段 |
| --- | --- |
| 新版本灰度 | `action` 为 `stage`，附完整 `manifest` 和 `audience` |
| 历史版本灰度 | `{"action":"stage","id":"team-desk","version":"1.2.0","revision":3,"audience":{"percent":0,"accounts":["alice"]}}` |
| 调整范围 | `{"action":"audience","id":"team-desk","version":"1.2.0","revision":4,"audience":{"percent":25,"accounts":["alice"]}}` |
| 转正或撤回 | `{"action":"promote","id":"team-desk","version":"1.2.0","revision":5}`，撤回时改用 `withdraw` |

`audience` 支持可选的 `policy`，例如 `{"percent":10,"accounts":[],"policy":{"minimum":20,"failurePercent":10,"autoRollback":true}}`。未提供策略时使用默认值。管理员可用 `GET /api/ui-plugins/health` 查询当前聚合统计和告警。仅本账号入选的批次随插件快照的 `checks` 字段下发。上报时向该接口发送 POST，字段为 `id`、`version`、`batch` 和 `event`。事件支持 `applied`、`used`、`failed`、`issue`。控制面会重新核对身份、分组和批次。过期或未入选返回 409，不会唤醒用户运行时。

控制面在同一事务中校验管理员权限、插件配置版本和灰度目标，保存配置并写入审计日志。审计目标包含插件 ID、版本及本次设置的比例和指定账号。首次启用灰度前请先升级所有控制面副本及浏览器前端，避免旧副本按旧格式写回。

首次上线时升级控制面、工作区服务端和前端镜像。控制面启动时自动创建 `lobster_ui_plugins` 表，已有的全库备份会包含插件和回滚版本。发布和接口示例见[界面插件与热更新](README.md#界面插件与热更新)。

### 共享 Skills

管理员在「管理中心 → 共享 Skills」发布小写英文标识、三段数字版本和 Markdown 指令。版本发布后不可覆盖。用户查看内容后选择使用、切换版本或卸载。全员下架会移除所有对应安装。每版最多 8192 个字符，每人最多 16 项，安装结果序列化后最多 32768 个字符。

管理服务在转发和调度前同步已安装版本。DSH 在后续轮次的系统提示中加载指令，执行快照记录标识、版本和 SHA-256 摘要。已开始的轮次保留原上下文。发布前应审查指令，避免敏感信息或不可信操作。当前仅支持文本指令，不分发脚本、依赖包或额外工具权限。

private 已被 Git 和镜像构建上下文排除。将它保存在受控路径并加密备份。不要把目录、环境变量或展开后的 Compose 配置发给普通用户。使用 WSL 的 Windows 挂载目录时还应检查 Windows 文件权限。

## 2. 用 Compose 启动

```sh
node deploy/platform.ts compose > compose.multi.yaml
docker compose -p lobster-multi -f compose.multi.yaml up -d --build
docker compose -p lobster-multi -f compose.multi.yaml ps
```

打开 http://127.0.0.1:8080 ，使用各自的登录令牌。避免与单用户模式同时占用该端口。Compose 中每个用户独占一个常驻容器和卷，只有 Nginx 端口映射到宿主机。PostgreSQL 17 使用独立命名卷。首次启动需等待模型和 MCP 初始化。停止时使用 `docker compose -p lobster-multi -f compose.multi.yaml down`，不要附加删除卷的选项。

## 3. 部署到 Kubernetes

准备独立命名空间、默认块存储类、支持 NetworkPolicy 的网络插件、镜像拉取权限和可从管理 Pod 访问的 PostgreSQL。将 private/platform.env 的 DATABASE_URL 替换为该数据库的连接串。使用独立数据库账号，允许在目标 schema 建表、建索引和读写。不要沿用 Compose 的本地 database 主机名。多用户清单不在集群内安装数据库。

```sh
export IMAGE_PREFIX=registry.example.com/team
export IMAGE_TAG=2.0.0
export NS=lobster-multi

for pair in backend:api frontend:web control:control; do
  target=${pair%:*}
  image="$IMAGE_PREFIX/lobster-${pair#*:}:$IMAGE_TAG"
  docker build --platform linux/amd64 -f Dockerfile --target "$target" -t "$image" ../..
  docker push "$image"
done

node deploy/platform.ts cluster > cluster.multi.yaml
kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
for file in private/platform.env private/lobster-u-*.env; do
  name=$(basename "$file" .env)
  if [ "$name" = platform ]; then name=lobster-platform; fi
  kubectl -n "$NS" create secret generic "$name" --from-env-file="$file" \
    --dry-run=client -o yaml | kubectl apply -f -
done
kubectl -n "$NS" apply -f cluster.multi.yaml
kubectl -n "$NS" rollout status deployment/lobster-api
kubectl -n "$NS" rollout status deployment/lobster-scheduler
kubectl -n "$NS" rollout status deployment/lobster-web
kubectl -n "$NS" port-forward service/lobster-web 8080:80
```

不要复用旧单用户命名空间中的 lobster-api。模型、令牌和 MCP 配置保存在 Secret，变更后对应 Deployment 需要滚动重启。对外提供服务时只暴露 lobster-web，通过 HTTPS Ingress 访问，关闭流式响应缓冲并设置至少 330 秒读取超时。集群内部使用 HTTP，应限制命名空间访问，按需使用服务网格加密。建议发布不可变镜像标签。

### 多副本与滚动升级

企业清单默认保留每个服务 1 个副本。需要多副本时，在生成清单前设置以下环境变量，均接受 1 至 16 的整数。请按节点资源和 PostgreSQL 连接预算选择数量，每个控制服务或调度器进程的连接池上限为 12。

```sh
export WEB_REPLICAS=2 CONTROL_REPLICAS=2 SCHEDULER_REPLICAS=2
node deploy/platform.ts cluster > cluster.multi.yaml
kubectl -n "$NS" diff -f cluster.multi.yaml
```

核对差异后按上面的步骤应用。三个服务均以 `maxUnavailable=0`、`maxSurge=1` 滚动更新，要求连续就绪 5 秒并尽量分散到不同主机，升级时须给新增 Pod 预留资源。多副本服务另生成 `PodDisruptionBudget`，每次最多允许 1 个副本自愿中断。缩回 1 个副本时需要核对并清理旧的预算对象。每个用户的 DSH 和 SQLite 继续独占 PVC，使用单副本 `Recreate`，休眠时允许缩至零。多副本不提供 PostgreSQL、节点或存储本身的高可用能力。

管理后台的概览显示控制服务和调度器在线副本、活跃请求租约、待处理配置和待投递插件告警。管理进程每 10 秒向 PostgreSQL 写入心跳，近 35 秒内有心跳才计为在线。调度器的 `/livez` 检查轮询循环，`/readyz` 还要求近 30 秒成功写入心跳。若调度器在线数为零，先核对 Pod 日志、数据库连接和最新镜像，再检查各账号的最近采样。平台服务心跳不能替代单个运行时的健康检查。

### 自动扩缩容

可在生成 Kubernetes 清单前设置 `WEB_MAX_REPLICAS`、`CONTROL_MAX_REPLICAS`、`SCHEDULER_MAX_REPLICAS`。每个上限都是 1–16 的整数，不能小于对应的 `*_REPLICAS`。例如 `CONTROL_REPLICAS=2 CONTROL_MAX_REPLICAS=5` 会生成 CPU 目标 70%、缩容稳定窗口 300 秒的 HPA。清单省略该 Deployment 的固定副本数，避免重新应用时覆盖扩容结果。需在集群提供 CPU 资源指标。未设上限时沿用固定副本数，关闭自动伸缩时还需移除旧 HPA。用户工作区始终独占数据卷，伸缩范围保持 0–1。

## 4. 调度、休眠与恢复

- **管理服务 lobster-api** 根据 Bearer 凭据在服务端确定用户。GET /api/identity 返回当前用户 ID。客户端提供的用户头不会传给运行时。管理服务用单独的凭据和当前启动编号转发请求，保留流式响应、幂等键及执行 ID。
- **独立调度服务 lobster-scheduler** 按索引分批领取到期工作。每个副本最多并行检查 `SCHEDULER_CONCURRENCY` 个账号（默认 16，范围 1–256）。满批后约 250 毫秒补充空位，空闲时约每秒查询一次。活跃运行时的检查间隔至少两秒，失败按 2–60 秒退避。多个副本通过 `FOR UPDATE SKIP LOCKED` 分工。PostgreSQL 的 lobster_runtimes 保存用户运行时的启动编号、活动时间、下次到期时间和休眠状态。代理、调度和管理员操作共用按账号领取的 PostgreSQL 租约。短事务负责领取和核验，扩缩容、就绪等待和控制请求均在事务外执行。调度跳过已领取的账号，重复请求等待已有唤醒。操作租约有效期 45 秒，每 10 秒续租，过期后可接管。回写时检查操作编号、账号启用状态和原启动编号。控制服务故障时无法获取新的模型预留，已开始的模型响应可继续传输，恢复后按第一阶段规则合并补跑。
- **用户运行时 lobster-u-用户ID** 独占 DSH、工作区、模型与 MCP 配置以及 /data 上的 SQLite。定时规则、执行记录和会话仍以各自的 SQLite 为准。受管模式关闭本地定时器，收到调度服务的内部请求后在本地事务中领取到期任务，沿用第一阶段去重和恢复机制。每个用户最多一个写入实例。
- **Kubernetes 休眠** 默认 1800 秒无活动后缩到零，可在 platform.env 设置 IDLE_SECONDS，最小值 60。活跃请求、执行中、取消中、待核对或一分钟内到期的任务都会阻止休眠。用户请求和下次执行前约 30 秒可触发唤醒，冷启动较慢时任务可能延迟。新实例必须返回匹配的用户和新的启动编号。运行时只支持已纳入 Web 执行记录的任务，不能跟踪脱离 Agent 独立运行的外部进程。
- **观察与休眠** 审批列表默认仅观察。执行历史、执行事件和 Agent 状态的后台轮询采用 `X-Lobster-Observe: 1`。这些 GET 请求不续期活跃时间、不触发扩容，也不占用代理请求租约。休眠期间返回上次采样时间戳 `X-Lobster-Sampled-At`，工作台保留已加载的执行记录并显示采样时间，点击“唤醒并刷新”才主动启动。页面隐藏时暂停观察轮询，回到前台立即刷新。真实执行、待审批、待核对状态仍由运行时保护。
- **任务与模型并发** 在每个账号的运行时 Secret 分别设置 `TASK_CONCURRENCY` 和 `MODEL_CONCURRENCY`。默认值为 3 和 4。详见[任务设置](README.md#定时任务)。跨账号、跨 Pod 的并发上限可在[预算与账单](#预算与账单)另行设置。
- **并发唤醒** 管理服务与调度器在 PostgreSQL 中共享启动名额。在 `private/platform.env` 设置 `MAX_CONCURRENT_STARTS`，默认 4，取正整数。所有控制实例应使用同一配置。已就绪账号无需领取启动名额。交互唤醒优先，后台唤醒等待 10 秒后也按到达时间竞争。名额等待与启动就绪分别最多等待 120 秒，按集群容量调整并发和入口超时。
- **高频账号预热** 在 `private/platform.env` 设置 `WARM_SECONDS`，默认 0 关闭，启用时为 1–86400 秒。账号在五分钟窗口内累计 10 个普通请求后延长保温时间，并安排次日窗口开始前五分钟预热。若届时已经休眠，调度器在这五分钟内尝试预热。仅观察的轮询不计入。暂停账号不主动预热，停用账号或手动休眠会清除预热计划。
- **调度监控** [调度概览](../../specs/features/web-runtime/assets/scheduler-operations.png)显示正在检查的账号数、启动队列、正在启动、保温、检查失败、过期账号数和最大延迟。延迟依据运行时最后上报的最近到期时间，单个账号的多条任务合并计数。
- **权限边界** 由管理员生成每个用户的 Deployment、Service、PVC 和入站 NetworkPolicy。控制服务默认只能修改清单中明确列出的 Deployment 的 scale 子资源。用户 Pod 不挂载 Kubernetes API 令牌。普通请求无法创建任意镜像、路径或 Pod。不要把控制服务的 ServiceAccount 授予用户 Pod。

## 5. 验证与迁移

先用两个账号写入同名文件，检查各自文件内容、历史和任务。随后创建每分钟任务，关闭浏览器，重新登录确认只执行一轮。集群中可观察 Deployment 副本数和下一次登录后的会话恢复。诊断时检查调度服务日志与 PostgreSQL 的 last_active、next_due、sleeping 和 generation 字段，时间戳单位为毫秒。

```sh
npm run build
npm test
# 仅指向独立的测试数据库。测试会创建表和临时记录。
TEST_DATABASE_URL=postgres://user:password@localhost/test npm test
```

单用户数据不会自动迁移。迁移前停写并备份整个 /data，只将备份恢复到一个明确归属的用户卷，核对文件所有者、模型及待核对任务，再开放访问。不要把同一份带有凭据和历史记录的数据复制给多个用户。应分别备份控制数据库、各用户卷和 Secret。

## 6. 企业运维后台

登录页输入管理员令牌并选择「进入管理后台」。企业 SSO 从 https://ai.example.com/#admin 进入登录页。也可在对话页选择「管理中心 → 企业运维」。独立入口只访问控制服务，无需启动管理员自己的 DSH。

升级前备份控制数据库和用户卷。在维护窗口内停止旧调度器，同步更新运行时、管理服务、调度器和前端，避免旧版本遗漏暂停策略。启动时自动迁移 PostgreSQL 和 SQLite。基础监控沿用原有 RBAC。可选的部署设置需要第 7 节中的额外权限。

| 功能 | 操作与限制 |
| --- | --- |
| 运行环境 | 按名称或 ID 筛选，查看在线用户、心跳、待核对次数、执行完成率、文件交付率、审批拒绝和超时次数、定时任务数、最近 10 次执行、工具调用、当前模型并发和排队数。观察请求计数为累计总数和休眠期间由控制服务响应的次数。后台不返回对话正文、工具参数或模型密钥。 |
| 暂停与恢复 | 暂停该用户后续定时派发。手动执行和进行中的任务不受影响。恢复时沿用原有过期合并规则。 |
| 容器管理 | Kubernetes 模式可休眠、唤醒和重启。休眠后访问或临近定时派发时会自动唤醒。Compose 页面不开放副本操作。 |
| 资源 | CPU 核数和内存来自 cgroup v2，卷空间来自工作区所在文件系统，共享卷可能显示整个文件系统容量。缺失数据以横线表示。超过限额 90% 时页面提示。可按第 7 节调整 CPU 和内存上限，卷配额由存储系统配置。 |
| 运维告警 | 汇总预算、调度和模型排队告警，显示当前值、阈值和通知状态。详见[生产运维与故障演练](OPERATIONS.md) |
| 预算与账单 | 企业、部门、账号和供应商限额，按月查账和导出。默认用量达到 80% 时页面提示 |
| 数据治理 | 查看最近采样的工作区空间、快照去重与压缩存储量、事件归档和用量保留策略。采样周期约一分钟 |
| 模型用量 | 按账号和供应商汇总最近 24 小时获准的执行轮次、排队取消或超时次数、总等待时间。单轮可能包含多次模型调用。Token 与调用次数按 DSH assistant/message 上报，普通对话和 /v1 网关只计入额度与等待统计。价格按当前单价估算，不区分缓存折扣。 |
| 审计日志 | PostgreSQL lobster_audit 记录网页登录、SSO 会话退出、账号变更、技能操作、运维操作的操作者、时间和对象，页面显示最近 100 条。令牌退出仅清理浏览器内存。近期工具调用来自用户执行记录，删除会话会清除对应明细。 |

页面每 15 秒刷新。运行时采样缓存 10 秒，超过 30 秒没有心跳时会标记过期。休眠时保留上次采样。比率和用量只统计有近期心跳的启用账号，时间窗口为最近 24 小时开始的执行。执行完成率为完成次数除以完成与失败次数之和。文件交付率为已核验次数除以已核验与缺失次数之和，未配置、待核对和等待中的执行不进入分母。审计和企业账单长期保留，用户运行时的用量明细可按保留策略汇总。

休眠或重启要求运行时可响应且没有活动请求、运行中或待核对的执行。未暂停调度且一分钟内有任务到期时也会拒绝操作。代理请求在就绪后登记，连接存续期间每 60 秒续租，关闭时释放，异常断开后最长 200 秒过期。重启交给容器监管器拉起，操作成功表示已接受请求，请等待新的心跳。

### 配置可选模型

在用户运行时的 private/lobster-u-ID.env 或对应 Secret 中设置，更新后重启该用户运行时。示例单价为每百万 Token 的美元价格。

```dotenv
MODEL=primary
MODEL_ALLOWLIST=secondary,fast
MODEL_PRICING={"primary":{"input":1,"output":2},"secondary":{"input":0.5,"output":1}}
```

候选模型共用此用户的 MODEL_ENDPOINT 和 MODEL_API_KEY。管理员展开账号后选择模型并点击「设置模型」，后续派发和对话会使用新模型。历史快照保持不变。移除候选模型前先切换回部署默认值。默认密钥由部署环境管理。可选的在线覆盖见第 7 节。

### 预算与账单

升级前备份 PostgreSQL、用户卷和配置。先升级控制服务，再更新调度器、用户运行时和前端。重新生成 Compose 或 Kubernetes 清单，确认每个用户运行时都已设置 `MODEL_CONTROL_URL=http://lobster-api:8080`，旧清单没有该变量。未接入的运行时仍会直连模型，启用预算前请逐账号确认调用进入账单。

1. 打开“企业运维 → [预算与账单](../../specs/features/web-runtime/assets/budget-billing.png) → 新增规则”。选择全企业、部门、用户或供应商。部门名称用于归属历史账单，成员填写账号 ID，每个账号最多归属一个部门。调整成员只影响之后的调用。供应商按 `MODEL_PROVIDER_ID` 匹配，未设置时使用服务来源地址，可从账单复制。
2. 填写并发请求数、每日和每月 Token 上限、每日和每月美元限额。留空表示该项不限。匹配的规则必须全部满足。未配置任何规则时仍记录调用。保存时检查管理员身份和策略版本，冲突后重新加载。变更写入审计日志。
3. 上方显示本月和当天已用额度，达到 `ALERT_BUDGET_PERCENT` 设定的比例后提示，默认 80%。下方按 UTC 月份和账号筛选每日账单，导出 CSV 包含当前筛选的全部页。检查失败次数、估算次数和无单价次数。页内约每 30 秒刷新，历史月份选择不改变当前额度读数。

管理员可用 `GET /api/admin/resources?month=2026-12` 查询指定月份的账单和当前规则，省略月份时使用 UTC 本月。使用 `POST /api/admin/resources` 提交完整的 `rules` 数组和最新 `revision`，成功后重新读取。规则的 `scope` 为 `enterprise`、`team`、`user` 或 `provider`，`name` 为相应名称或 ID，企业规则填写空字符串。仅部门规则填写 `members` 数组。可选额度字段为 `parallel`、`dayTokens`、`monthTokens`、`dayUsd` 和 `monthUsd`。

DSH、普通对话和 `/v1/chat/completions` 在用户运行时经本机网关调用模型。控制服务只接收账号、供应商、模型、单价和用量，按 UTC 请求日记账。模型请求前先预留，并发不足最多等约 30 秒，仍无名额返回 429。预算不足或美元限额缺少单价时返回 402。控制服务不可用时不绕过额度检查。并发预留最多保留 210 秒，结算回执按编号去重。

输入按 JSON 请求字节数估算，输出按请求上限乘候选数预留，未指定时使用 `MODEL_RESERVE_OUTPUT`（默认 4096）。匹配 Token 或金额上限且请求未指定输出上限时，网关同时下发该输出上限。流式请求默认请求 `stream_options.include_usage`，不支持的供应商可设置 `MODEL_STREAM_USAGE=false` 关闭自动添加。收到用量后按输入与输出修正，响应中断或缺少用量则保留估算。价格使用请求时的 `MODEL_PRICING`，每次费用向上取整至百万分之一美元。未知单价不计入费用合计。实际用量可能超过预留，缓存折扣、多模态和供应商差异请以正式账单核对。

故障切换默认关闭。仅在允许把相同请求发送给备用供应商时，在用户 Secret 同时配置完整 HTTPS Chat Completions 地址 `MODEL_FALLBACK_URL`、密钥 `MODEL_FALLBACK_KEY` 和可切换的同名模型列表 `MODEL_FALLBACK_MODELS`（英文逗号分隔）。主服务明确返回 429 或 503 后切换一次，该模型在本运行时冷却 30 秒。连接结果不明或已开始传输时不重放。两次尝试分别预留和结算，备用服务按来源地址分组，使用同一份模型单价。

### 数据治理

在[数据治理页](../../specs/features/web-runtime/assets/data-governance.png)查看各账号采样，休眠账号展示最近一次记录。按[用户运行时参数](README.md#数据治理)设置 `WORKSPACE_QUOTA_MB`、`EVENT_ARCHIVE_DAYS` 和 `USAGE_RETENTION_DAYS` 后重启相应运行时。页面只展示统计和当前策略。工作区配额仅约束通过工作区接口写入的文件，另为 SQLite、DSH 数据和临时文件预留卷空间。

## 7. 可选的 Kubernetes 部署设置

默认关闭。仅在专用命名空间启用，并限制谁能访问管理服务。将下列配置写入 private/platform.env，重新生成并应用第 3 节的清单、Secret，重启管理与调度服务。只需要配额功能时省略 ADMIN_MODEL_ENDPOINTS。

```dotenv
K8S_ADMIN_SETTINGS=true
ADMIN_MODEL_ENDPOINTS=https://model.example.com/v1/chat/completions
```

- 生成器为管理 API 分配独立的 lobster-operator 身份，允许 patch 已列出的用户 Deployment 和 scale 子资源。配置模型地址后还允许 patch 专用的 lobster-u-ID-model Secret。调度器仍只能修改 scale。应用只发送固定字段，Kubernetes RBAC 本身不限制 patch 的字段，请评估授予 Deployment 修改权限的风险。关闭功能时切回原身份并移除旧的 RoleBinding、Role 和 ServiceAccount，普通 apply 不会自动清理旧对象。
- 进入「企业运维 → 运行环境」，先休眠目标环境，再展开「部署设置」。可设置 CPU 500 至 16000 毫核、内存 768 至 65536 MiB。仅改变 limits，保持 requests 和 PVC 不变。若模板调整过 requests，需保证上限满足集群约束。
- 多个模型服务地址使用英文逗号分隔，要求完整的 HTTPS 地址，以 /chat/completions 结尾，不含用户信息、查询参数或片段。运行环境中的手动修改每次都要提交新密钥，会解除供应商关联并恢复部署的模型列表。恢复部署凭据会清除模型覆盖值及供应商统计标识。管理接口和审计不返回或记录密钥。确保 HTTPS 入口、Secret 静态加密及日志脱敏已配置。
- 唤醒后检查上报的资源及实际对话。面板记录最近一次在线提交的配置，手动重发 Deployment 清单可能覆盖在线调整，请同步维护部署配置。变更失败时先核对集群实际值再重试。

### 中断的配置变更

管理后台给分配供应商、更新地址和密钥、恢复部署凭据、设置配额生成唯一的 `operationId`。调用 `POST /api/admin/operations` 的客户端也应提供小写 UUID，未提供时服务器会生成。重复编号返回 409，不再次下发。控制服务先提交 `lobster_changes` 中的目标版本、配置摘要和审计意图，再在事务外调用 Kubernetes。变更记录不含密钥。未完成分配期间，目标供应商版本不能修改或删除。

明确被拒绝的更新会记录为未生效。通信中断、回写失败或下发超过 30 秒没有确认时，后台显示待核对，重启后保留。此时禁止自动和手动唤醒、代理请求和后续配置覆盖。

1. 在「企业运维 → 运行环境」展开对应账号，记录操作编号和目标配置。确认没有仍在处理的 Kubernetes 请求。
2. 由有权限的运维人员对照目标资源的 `lobster-change` 标签与实际配置。配额使用 Deployment 的 `spec.template.metadata.labels`，模型配置使用专属 Secret 的 `metadata.labels`。控制服务无需新增读取 Secret 的权限。以下命令仅打印编号。

```bash
kubectl -n "$NS" get deployment "lobster-u-$ACCOUNT" -o jsonpath='{.spec.template.metadata.labels.lobster-change}'
kubectl -n "$NS" get secret "lobster-u-$ACCOUNT-model" -o jsonpath='{.metadata.labels.lobster-change}'
```

3. 若编号和目标配置一致，选择「确认已生效」同步数据库。确认仍是原配置时，选择「确认未生效」保留旧值。两种确认只修改数据库并写审计，不发送补偿请求。单凭标签缺失无法确定结果，请先核对集群变更记录，状态不明时保持暂停。

### 模型供应商管理

如需跨账号复用配置，在上节配置基础上为 private/platform.env 添加 PROVIDER_VAULT_KEY。可用以下命令生成 32 字节随机密钥并追加一次，已有此项时不要覆盖。

```bash
grep -q '^PROVIDER_VAULT_KEY=' private/platform.env || node -e "console.log('PROVIDER_VAULT_KEY='+require('node:crypto').randomBytes(32).toString('hex'))" >> private/platform.env
```

所有控制服务副本使用相同密钥，保存在平台 Secret 中，勿写入用户环境或版本库。更新 Secret 并重启控制服务。PostgreSQL 使用 AES-256-GCM 保存供应商密钥密文，绑定供应商 ID 和地址。请单独备份加密密钥，丢失或替换后需为每个供应商重新填写 API 密钥。

1. 通过 /#admin 进入企业运维，打开「模型供应商」，新增名称、白名单地址和 API 密钥。编辑时密钥留空表示沿用，改变地址必须重填。
2. 填写最多 50 个模型 ID，首个是默认模型。获取模型列表会请求同一服务的 /models，最多展示 500 个候选。也可手工输入。测试默认模型会发送一条短消息，可能产生费用。仅支持 OpenAI Chat Completions 兼容服务。
3. 先在「运行环境」休眠目标账号，再在供应商下分配。系统将 MODEL_ENDPOINT、MODEL_API_KEY、MODEL、MODEL_ALLOWLIST 和 MODEL_PROVIDER_ID 一次写入用户专属 Secret，清空原模型选择。唤醒后对话和定时任务使用新配置。分配会覆盖该账号的旧配置。
4. 每次保存生成新版本，不自动更改已分配的账号。轮换密钥时逐个重新分配并验证，再撤销旧密钥。移出白名单不会撤销已经下发的密钥。删除前需将使用中的账号改派或恢复默认值。数据库与 Kubernetes 无跨系统事务，调用中断时请核对实际 Secret 与后台记录。

### Webhook 告警

可选设置 private/platform.env 中的 ALERT_WEBHOOK_URL 为组织内部的 HTTPS 接收地址，更新 Secret 并重启控制服务。调度器每 30 秒检查一次。启动后两分钟内忽略心跳告警。触发条件包含超过一分钟没有心跳、待核对执行、近 24 小时失败记录、指定文件缺失（`deliveryMissing`）、审批拒绝（`approvalDenied`）、审批超时（`approvalTimeout`）及 CPU、内存、卷空间或已配置的工作区配额占用超过 90%。相同告警每 30 分钟最多提醒一次，条件解除、账号停用或休眠后发送 resolved。失败会重试，接收方应能处理重复事件。调度器自身中断需要集群侧独立监控。预算与积压事件单独领取投递。参见[Prometheus 采集、告警处置与 Kubernetes 演练](OPERATIONS.md)。

```json
{"owner":"alice","status":"firing","reasons":["memory","review"],"at":1797206400000}
```

## 8. 自动备份与隔离恢复

适用于独立命名空间、PostgreSQL 17 和支持卷快照的 Velero 部署。脚本生成清单，应用后才启动计划。备份包含数据库、用户文件和 Secret，使用加密的备份存储并限制访问。卷快照和数据库导出在不同时间执行，无法保证跨卷事务一致性。重要迁移前应另行停写并制作一致备份。

```sh
export NS=lobster-multi VELERO_NAMESPACE=velero
node deploy/recovery.ts schedule | kubectl apply -f -
kubectl -n "$NS" get cronjob lobster-dump
kubectl -n "$VELERO_NAMESPACE" get schedules.velero.io
```

每天 UTC 01:00 用 pg_dump 导出控制数据库，保留预算策略和已累计账单，跳过会话、临时登录状态、在途请求、服务心跳及短期模型预留回执和运维通知租约。未结算预留在账单中保留估算。文件和 SHA-256 校验值写入 lobster-dumps 卷，成功后清理超过 7 天的旧文件。默认卷容量 10 GiB。UTC 02:00 由 Velero 备份 PVC、PV 和 Secret，保留 14 天。检查 CronJob 日志中的文件名和 Velero 备份状态、实际快照数量。数据库导出失败时，较晚的卷快照可能只有前几天的导出。

恢复使用全新的隔离命名空间和空数据库，先确认目标集群与存储类。以下名称和时间替换成实际备份记录。先恢复存储与 Secret，再执行数据库恢复任务，期间保持业务服务关闭。

```sh
export RESTORE_NS=lobster-drill BACKUP_NAME=lobster-lobster-multi-20261214020000
kubectl create namespace "$RESTORE_NS"
node deploy/recovery.ts volumes | kubectl create -f -
kubectl -n "$VELERO_NAMESPACE" get restores.velero.io
kubectl -n "$RESTORE_NS" get pvc
```

等待 Velero 完成并核对所有卷。将新数据库的连接串写入受保护的 private/restore.env，仅含 DATABASE_URL 一行。恢复任务拒绝已有业务表的数据库，校验失败时不执行导入。

```sh
export DUMP_FILE=platform-20261214T010000Z.dump
kubectl -n "$RESTORE_NS" create secret generic lobster-restore-db --from-env-file=private/restore.env
node deploy/recovery.ts database | kubectl create -f -
kubectl -n "$RESTORE_NS" wait --for=condition=complete job/lobster-restore --timeout=1800s
kubectl -n "$RESTORE_NS" logs job/lobster-restore
```

在隔离环境使用 Node 24 对每个恢复出的用户卷副本运行以下命令。脚本只读检查 SQLite 一致性、外键、快照长度和摘要、压缩事件与原始序号的关联及摘要。成功输出快照数和压缩事件数，失败返回非零。失败时保留副本并核对其他备份。脚本不验证外部文件、Office 原件和 MCP 的实际执行结果。

```sh
node deploy/verifyHistory.ts /restored/data/web.sqlite
```

恢复后定时派发默认暂停，运行时旧操作租约、启动队列和预热状态清零。存在未确认配置的账号保留原启动编号和休眠标记，启动前保持这些 Deployment 为零副本，按恢复环境实际配置逐项核对。启动前**必须替换恢复出的 lobster-platform 中的原 DATABASE_URL**，并核对 OIDC、告警、模型、MCP 与令牌配置，避免连接到生产服务。确认备份后撤销的账号和凭据没有重新生效。重新生成目标环境的部署清单，在隔离网络核对每个工作区、任务记录和外部操作结果，最后逐个恢复调度。恢复演练期间不要同时启用原环境和演练环境的任务。
