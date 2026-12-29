# 更新日志（Changelog）

## [1.1.1] - 2026-12-30

### 稳定性与 Bug 修复

- **群聊日报无头 Edge 进程泄漏修复（`group-daily-digest@1.0.1`）**：启动无头浏览器前清理继承的 `__COMPAT_LAYER` 环境变量，并为 Microsoft Edge 附加 `--edge-skip-compat-layer-relaunch`，修复 Windows 兼容层重启触发的「无头浏览器提前退出（code=0）」及后台孤儿 Edge 进程泄漏；关闭时改为优先 CDP `Browser.close` 优雅退出，超时再清理整棵进程树并重试移除临时目录。
- **群聊日报分析结果先行落盘（`group-daily-digest@1.0.1`）**：模型结构化分析完成后先原子写入 JSON 缓存再渲染 PNG，巡检仅在安静日或 JSON+PNG 均齐全时跳过，避免渲染偶发失败后重复调用后台模型。
- **每日定时任务早醒双触发防护（`scheduler.js`）**：`scheduler.at('HH:MM')` 在系统定时器提前醒来（剩余 > 50ms）时自动补等至目标时刻，并记录 `lastFiredTargetMs` 防止同一天同一时刻连续触发两次。

## [1.1.0] - 2026-12-29

### 核心优化与修复

- **ACP 会话池与增量发送修复**：`50-telegram-bridge` 的 `wrapUserPrompt` 透传 `preservesCacheStableTranscript` 标记，恢复 `delta-prompt.mjs` 跨唤醒增量发送（本机真机 10 轮连续对话实测 9/9 命中，单轮提示词字数压缩 85.5%–95.5%、缓存命中率稳在 93.4%–95.1%）；`20-agy-acp-mcp` 接通按渠道生效 `acp.maxConcurrentSessions`（出厂默认仍保守维持 `2 / 8 / 100k`，支持按渠道在配置中调高）。
- **提醒循环稳定性修复**：修复 `reminders` 在扩展启停/重载时触发「插件实例已失效」导致进程退出的问题。
- **Telegram 治理与展示增强**：新增 `blockedUsers` 黑名单支持；修复用量与会话面板中 TG 群聊/私聊名称展示。
- **成员记忆 MBTI 卡片**：新增成员记忆 MBTI 卡片展示、规范化整理与编辑器支持。
- **离线架构与缓存蓝图**：新增零 CDN、已脱敏的交互式蓝图 `docs/architecture-blueprint.html`（含双平台拓扑、3 场景消息链路、缓存/增量实测对比与 GitHub 开源项目公开反馈参照）。

### 可选扩展新增与升级（16 个扩展，均默认关闭）

- **新增 3 个可选插件**：`ai-meme-lore@1.0.0`（热梗尾置词典）、`group-daily-digest@1.0.0`（群聊每日日报长图）、`cross-strait-lexicon@1.0.0`（两岸用语对照彩蛋）。
- **核心扩展升级**：`her-life@2.6.5`（QQ/TG 精准群互动计数与醒来重置冷场计时）、`memory-book@2.5.0`（23:30 自动日记抽样当天最多 10 组真实互动）、`ai-status@2.8.1`（模型展示名清洗）、`keeper@1.0.5`。

## [1.0.0] - 2026-12-15

Glimmerisle v1.0.0 独立开源发行版，本地优先的双平台 AI 伴侣与模块化扩展宿主引擎。

### 核心架构与新特性

- **双平台统一运行**：保留 QQ（OneBot v11）全能力的同时，内置 `50-telegram-bridge` 覆盖层，支持 Telegram Bot 接入、主人跨平台账号绑定及统一记忆读写。
- **原生 `acp://` + stdio MCP 通道（`20-agy-acp-mcp`，可选）**：可选通过 **ACP（Agent Client Protocol）** 协议驱动本地智能体 CLI 与 stdio **MCP（Model Context Protocol）** 工具，按聊天会话池隔离并保留上下文缓存命中率。
- **四槽位模型路由与原生联网搜索**：独立管理对话、看图、后台扩展、记忆整理四个模型槽位（各槽位均原生支持任意标准 HTTP API 模型，亦可选配 `acp://` 或专用本地宿主桥接），支持模型自带只读联网搜索与一键连通探测。
- **真实回复边界识别（`40-reply-to-self-wake`）**：修复群聊中昵称撞名或引用误判导致的错误唤醒问题。
- **13 个模块化可选扩展**：整理并统一 `8 plugins`（含纯本地 Three.js 3D 交互小屋 `glimmerisle-room`、生活日程、记忆守卫等）与 `5 skills`（二次元识图、群情报、资料库、记忆簿、语音条），默认全部关闭、按需启用。

### 控制台体验与视觉升级

- **8 组明暗双配色预设**：新增「樱雾粉岚」「晴海天青」「琥珀流金」「墨韵极简」4 组主题与原有 4 组共同构成 8 组 WCAG AA 对比度达标的浅色/深色配对主题，优化响应式排版与快捷撤销交互。
- **多源实时定价与汇率刷新**：接入 `models.dev` 与 `LiteLLM (jsDelivr)` 双源按需拉取模型定价，并自动匹配 `jsDelivr Currency API` / `Frankfurter` / `ExchangeRate-API` 实时美元兑人民币汇率；同步清理内置价格表中的过时或未对齐条目（140 项精简至 68 项规范基准）。

### 开源合规与隐私清理

- **移除旧社区/市场与默认遥测**：彻底移除早期硬编码的外部社区域名外联、市场发布/人机验证页面与匿名遥测开关，保留纯本地 ZIP 扩展安装与本地黑名单管理。
- **按需 GitHub Releases 版本检查**：取消启动时自动静默联网轮询，改为在「设置 → 桌面端」手动触发，检查 `EvelethLL/Glimmerisle` GitHub Releases 最新版本（含无 API 配额限制的网页 JSON 回退）。
- **隐私与依赖梳理**：清理测试夹具与扩展默认配置中的个人标识与本机绝对路径，补全 `package.json` 中的 `undici` 依赖声明与标准脚本，新增 `SECURITY.md` 与 `THIRD_PARTY_NOTICES.md`。
