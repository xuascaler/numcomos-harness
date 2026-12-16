# Web 工作区与 numcomos-harness 对比

参考 [numcomos-harness 9418147](https://github.com/xuascaler/numcomos-harness/tree/9418147a5a6a9122d5a76ceb3cf941d85e439e01)，许可证 MIT。本次按行为独立实现，没有引入该仓库的运行脚本和依赖。

| 能力 | 参考实现 | LobsterAI Web 的处理 |
| --- | --- | --- |
| 服务边界 | [本地网页说明](https://github.com/xuascaler/numcomos-harness/blob/9418147/docs/local-web.zh-CN.md)面向单机，复用桌面界面与 Cowork | 保留用户身份路由、独立卷、任务恢复、SSO 和服务端密钥，拒绝用户提供宿主机绝对路径 |
| 文件 | [工作区 API](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/workspaces/files.ts)支持目录、导入、下载 | 目录逐级浏览，重名导入用原子链接避免覆盖。二进制与文本接口分开，DSH 读写仍限文本 |
| 访问约束 | [路径校验](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/workspaces/paths.ts)拒绝链接和隐藏项 | 逐段检查，Linux 以打开的目录描述符定位下一级，Windows 本地开发使用逐级检查。导入要求文件系统支持硬链接 |
| 对话 | 搜索、导出与分叉 | 对用户自己的 SQLite 历史按提问和回答做字面匹配，保留分页和原始标题，提供 Markdown 下载，按选定轮次复制已提交的可见问答并建立独立分支 |
| 多 Agent | [参考委派](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/workspaces/delegation.ts) | 用户显式选择分析、规划和复核角色。独立只读 DSH 会话并行协作，主 Agent 汇总。未开放任意自定义角色或递归委派 |
| 工具审批 | [参考交互审批](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/agent/advancedSide.ts) | 在用户运行时绑定执行和单次请求，写文件和允许的 MCP 工具须确认，拒绝和超时不执行，保留审批结果 |
| Office | [参考 Office 接口](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/office/api.ts) | 复用 LobsterAI 空白模板与压缩包校验，浏览器独立编辑 DOCX 正文、XLSX 单元格和 PPTX 文本，服务端按摘要检查冲突。未接入实时协同和 AI 文档联动 |
| 模型供应商 | [模型配置](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/agent/config.ts)支持多供应商及模型引用 | 企业管理员维护加密目录、探测模型和分配版本。每个运行环境一次使用一个 OpenAI Chat Completions 兼容服务，保留 HTTPS 白名单。未移植其他协议及凭据导入导出 |
| MCP 市场 | [参考目录](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/mcp/marketplace.ts) | 每个运行时使用部署方配置的可选服务目录和工具白名单，按版本安装、停用或更新。未开放任意命令、公共目录同步及 OAuth 授权 |
| Skills | [参考技能市场](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/web/agent/skillMarketplace.ts) | 企业共享版本和个人 Markdown 安装集中展示，支持单文件 ZIP、摘要预览与版本替换，不执行附件脚本 |

## 浏览器工作台

参考 [advancedPreview.ts](https://github.com/xuascaler/numcomos-harness/blob/9418147/src/renderer/web/advancedPreview.ts) 的静态预览边界。当前实现将会话、对话和工作台并排显示，用 DOMPurify 白名单呈现静态 HTML 与 Markdown，禁用外部资源、交互控件和脚本。文件标签支持草稿切换和摘要冲突检测。窄屏改为单侧面板，主题可跟随系统。原有定时任务、执行记录及管理中心沿用当前认证和用户运行时。

## 验收

导入同名文件确认旧内容不变。下载含零字节的文件并核对字节。用嵌套目录中的链接尝试读取或删除卷外文件应失败。搜索仅在回答中出现的关键字，检查翻页和导出。部署时同步升级 Web、管理服务和用户运行时。
