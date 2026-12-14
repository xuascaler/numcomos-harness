# 多用户 Web 服务端

本指南使用独立的 Compose 项目或 Kubernetes 命名空间。单用户模式仍按 [README](README.md) 部署。以下命令使用 Bash、Node 24.15 以上的 24.x 版本，从仓库根目录进入 Web 包后执行。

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

## 4. 调度、休眠与恢复

- **管理服务 lobster-api** 根据 Bearer 凭据在服务端确定用户。GET /api/identity 返回当前用户 ID。客户端提供的用户头不会传给运行时。管理服务用单独的凭据和当前启动编号转发请求，保留流式响应、幂等键及执行 ID。
- **独立调度服务 lobster-scheduler** 每两秒检查用户运行时。PostgreSQL 的 lobster_runtimes 保存用户运行时的启动编号、活动时间、下次到期时间和休眠状态。调度和唤醒通过按用户加锁协调，并发轮询跳过已有锁的用户。控制服务故障期间已在执行的任务可继续，恢复后按第一阶段规则合并补跑。
- **用户运行时 lobster-u-用户ID** 独占 DSH、工作区、模型与 MCP 配置以及 /data 上的 SQLite。定时规则、执行记录和会话仍以各自的 SQLite 为准。受管模式关闭本地定时器，收到调度服务的内部请求后在本地事务中领取到期任务，沿用第一阶段去重和恢复机制。每个用户最多一个写入实例。
- **Kubernetes 休眠** 默认 1800 秒无活动后缩到零，可在 platform.env 设置 IDLE_SECONDS，最小值 60。活跃请求、执行中、取消中、待核对或一分钟内到期的任务都会阻止休眠。用户请求和下次执行前约 30 秒可触发唤醒，冷启动较慢时任务可能延迟。新实例必须返回匹配的用户和新的启动编号。运行时只支持已纳入 Web 执行记录的任务，不能跟踪脱离 Agent 独立运行的外部进程。
- **权限边界** 由管理员生成每个用户的 Deployment、Service、PVC 和入站 NetworkPolicy。控制服务只能修改清单中明确列出的 Deployment 的 scale 子资源。用户 Pod 不挂载 Kubernetes API 令牌。普通请求无法创建任意镜像、路径或 Pod。不要把控制服务的 ServiceAccount 授予用户 Pod。

## 5. 验证与迁移

先用两个账号写入同名文件，检查各自文件内容、历史和任务。随后创建每分钟任务，关闭浏览器，重新登录确认只执行一轮。集群中可观察 Deployment 副本数和下一次登录后的会话恢复。诊断时检查调度服务日志与 PostgreSQL 的 last_active、next_due、sleeping 和 generation 字段，时间戳单位为毫秒。

```sh
npm run build
npm test
# 仅指向独立的测试数据库。测试会创建表和临时记录。
TEST_DATABASE_URL=postgres://user:password@localhost/test npm test
```

单用户数据不会自动迁移。迁移前停写并备份整个 /data，只将备份恢复到一个明确归属的用户卷，核对文件所有者、模型及待核对任务，再开放访问。不要把同一份带有凭据和历史记录的数据复制给多个用户。应分别备份控制数据库、各用户卷和 Secret。
