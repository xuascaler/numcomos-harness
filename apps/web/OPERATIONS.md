# 企业生产运维

适用于多用户版。命令从 `apps/web` 目录运行，使用 Node.js 24。进入“企业运维 → 运维告警”查看[桌面页面](../../specs/features/web-runtime/assets/operations-alerts.png)或[移动页面](../../specs/features/web-runtime/assets/operations-alerts-mobile.png)。页面按部署汇总，只有管理员可以查看账号、部门和供应商。告警编号可与 Webhook 关联。

## 开启采集

1. 在 `private/platform.env` 或对应的 `lobster-platform` Secret 中设置 `METRICS_TOKEN`。使用独立的 32–256 位随机令牌，只含字母、数字、下划线和短横线。可用 `openssl rand -hex 32` 生成。避免复用登录令牌、工作区令牌和模型密钥。未设置时指标端点返回 404，后台告警仍可用。
2. 按需填写下表中的阈值和 `ALERT_WEBHOOK_URL`。升级控制服务、调度器和前端，重启所有控制服务及调度器副本，保证配置一致。启动时会创建 `lobster_ops_alerts` 表。前端代理不开放 `/metrics`。
3. 使用独立的只读 Secret 文件，将相同令牌挂载到 Prometheus 的 `/etc/prometheus/secrets/metrics-token`。不要向采集器挂载整个 `lobster-platform`。合并[采集任务](deploy/prometheus/prometheus.yml)和[规则](deploy/prometheus/rules.yml)到现有配置，保留自己的 Alertmanager 接收配置。示例以同一命名空间内的 `lobster-api:8080` 为一个目标。跨命名空间时替换为实际 Service DNS。示例使用集群内 HTTP，生产环境按需通过服务网格加密，并限制采集器访问范围。
4. 在 Prometheus 查询 `up{job="lobster-control"}` 应为 1，检查 `lobster_service_replicas{role="scheduler"}` 与预期一致。后台“Prometheus 已启用”仅表示服务已配置令牌。真实采集结果以 Targets 和 `up` 为准。

采集只允许 `GET /metrics` 和专用 Bearer 凭据，认证失败返回 401。控制服务从 PostgreSQL 读取汇总，不唤醒工作区。每个副本最多缓存 5 秒，跨 UTC 日重新读取。数据库读取失败时返回 503。指标均为部署级 gauge，重复采集多个控制副本会得到相同范围的统计，不能把副本数据相加。标签取值固定，不包含用户、部门、模型、供应商地址、文件内容和告警编号。

| 指标 | 含义 |
| --- | --- |
| `lobster_service_replicas`、`lobster_snapshot_timestamp_seconds` | 35 秒内有心跳的控制/调度副本数、采样时间 |
| `lobster_runtime_accounts`、`lobster_active_requests`、`lobster_pending_changes` | 已启用账号按新鲜、休眠、过期状态统计，以及活跃请求租约、待核对配置 |
| `lobster_dispatch_accounts`、`lobster_dispatch_lag_seconds` | 检查中、启动中、等待启动、保温、失败、超期等条件的账号数与最久延迟。条件可重叠，已暂停账号不计入超期 |
| `lobster_model_queue_depth`、`lobster_model_requests_active` | 运行时模型排队总数与有效的跨账号模型预留数 |
| `lobster_model_tokens`、`lobster_model_cost_usd`、`lobster_model_calls_month` | UTC 日/月 Token、估算费用和月调用情况。包含未结算预留，无单价调用不计入金额 |
| `lobster_budget_max_ratio`、`lobster_alerts` | 各额度字段的最大用量比例，以及预算预警、耗尽、积压告警数 |
| `lobster_runs_running`、`lobster_runs_in_review`、`lobster_run_outcomes_24h` | 运行中、待核对及滚动 24 小时结果。交付缺失可能与已完成或失败重叠 |
| `lobster_workspace_pressure_accounts`、`lobster_pending_notifications` | 工作区占用超过配额 90% 的账号数、尚未确认的插件和运维通知 |

运行数、近 24 小时结果、配额压力和模型排队只统计 30 秒内有采样且未休眠的启用账号。待核对执行取各启用账号最近一次可用值。建议同时观察过期账号数，判断统计是否完整。

## 告警阈值

| 配置 | 默认值 | 触发条件 |
| --- | --- | --- |
| `ALERT_BUDGET_PERCENT` | 80 | 1–100。任意企业、部门、账号和供应商的每日或每月 Token、美元用量达到该百分比即预警，达到 100% 升为严重 |
| `ALERT_OVERDUE_COUNT` | 10 | 已到期且未暂停的账号数达到上限 |
| `ALERT_LAG_SECONDS` | 60 | 最早到期账号的延迟秒数达到上限 |
| `ALERT_START_QUEUE` | 8 | 有效租约中等待冷启动的账号数达到上限 |
| `ALERT_MODEL_QUEUE` | 20 | 活跃工作区中等待模型名额的执行轮次达到上限 |

积压阈值为 1–1000000 的整数。告警阈值只改变提醒，不更改模型准入、费用预算或启动并发。控制台每 15 秒刷新，休眠的页面暂停刷新。预算按 UTC 日、月归属。并发占用是瞬时值，在预算页展示，积压告警统计实际排队数量。

### 通知和处置

设置 `ALERT_WEBHOOK_URL` 后，调度器每 30 秒独立检查。每批最多领取 16 条，最多并行投递 4 条，单次等待 5 秒。多个调度器通过 PostgreSQL 领取投递租约。相同编号、相同级别每 30 分钟提醒一次，级别变更可提前通知。失败后至少等 60 秒再尝试，恢复发送 `resolved`。接收端应能处理重复通知。接收地址必须使用 HTTPS。运维告警只发送范围类型和摘要编号，实际名称在管理员页面查阅。

```json
{
  "type": "model.budget",
  "status": "firing",
  "severity": "warning",
  "scope": "team",
  "field": "monthTokens",
  "period": "2026-12",
  "value": 270,
  "limit": 300,
  "threshold": 240,
  "id": "c1a3404048c9…",
  "at": 1797422482000
}
```

另一个事件类型为 `scheduler.backlog`，字段为 `overdue`、`lag`、`queuedStarts` 或 `modelQueue`。预算编号随 UTC 周期变化，积压按字段生成固定编号。以上示例缩写了编号，真实编号为 64 位十六进制字符串。恢复通知引用上一次告警的值。控制库导出跳过通知租约，恢复演练前确认测试环境不会发送生产通知。

- **预算**　打开“预算与账单”查看当前规则、未结算和无单价调用。核对部门归属和请求上限，再判断是否调整预算。
- **积压**　核对调度器心跳、失败账号、启动队列、模型并发和数据库连接。只有调度能力不足时才增加调度副本。用户工作区保持单写入。
- **采集或调度中断**　调度器全部离线时自身无法发送 Webhook。独立 Prometheus 规则在采集失败持续 2 分钟、调度副本归零持续 1 分钟、通知积压持续 5 分钟时报警。预算预警、预算耗尽和积压规则分别要求持续 1 分钟、30 秒和 1 分钟。若同时启用两路通知，按接收端策略去重。

```sh
cd deploy/prometheus
promtool check config --syntax-only prometheus.yml
promtool test rules rules.test.yml
```

## Kubernetes 压测与故障演练

[清单生成器](deploy/rehearsal.ts)创建独立随机命名空间、临时 PostgreSQL、两个控制服务副本、一个调度 Deployment 和一个[演练 Job](deploy/drill.ts)。Job 内运行模拟工作区和第二个调度进程。它只会终止自己启动的子进程，不会删除业务 Pod，也不需要 Kubernetes API 凭据。所有 Pod 关闭 ServiceAccount 令牌自动挂载。数据库使用 `emptyDir`，不读取正式平台环境、PVC、模型或用户数据。生成的 YAML 含随机测试凭据，请直接送入测试集群，勿保存到版本库。

使用已发布的第九阶段 control 镜像，确认独立测试集群可拉取该镜像及 `postgres:17-alpine`。将下方变量替换为实际测试上下文和镜像。Job 的资源只存在于新命名空间，执行者需要创建命名空间和相关资源的权限。

```sh
export CTX=local-test
export DRILL_IMAGE=registry.example.com/team/lobster-control:phase9
export DRILL_REQUESTS=500 DRILL_CONCURRENCY=8
node deploy/rehearsal.ts | kubectl --context "$CTX" create -f -
```

从生成器输出的 `Drill namespace` 复制本次名称。每轮 1–10000 个请求，并发 1–64，默认每轮 500、并发 8。Job 最长运行 420 秒，失败时不自动重跑。

```sh
NS=lobster-drill-替换成本次随机后缀
kubectl --context "$CTX" -n "$NS" get pods
kubectl --context "$CTX" -n "$NS" logs -f job/lobster-drill
kubectl --context "$CTX" -n "$NS" wait --for=condition=complete job/lobster-drill --timeout=430s
```

三轮请求通过真实控制服务，用观察头读取 `/api/agent`，核对模拟工作区的启动编号，统计错误、每秒请求和 P50/P95/P99。期间模拟预算预警和拒绝，强制结束一个调度进程，等待过期心跳退出统计并确认另一个调度器继续轮询，再注入 90 秒积压及运行时 503，恢复后检查告警清零并重建双调度器。验收要求 Job 完成且最后一行结果为 `passed`。本演练覆盖鉴权、数据库、路由和调度，未测量真实模型推理吞吐、卷挂载速度或集群 HPA。

Job 完成后模拟工作区会退出，其他测试 Deployment 仍在运行。收集结果后只清理本次测试命名空间。删除前核对上下文、命名空间和专用标签。

```sh
if printf '%s\n' "$NS" | grep -Eq '^lobster-drill-[0-9a-f]{12}$' &&
   [ "$(kubectl --context "$CTX" get namespace "$NS" -o jsonpath='{.metadata.labels.lobster-drill}')" = true ]; then
  kubectl --context "$CTX" delete namespace "$NS"
fi
```
