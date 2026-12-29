# Glimmerisle v1.1.0（微光星屿）

> 本地优先的桌面端 / 网页端 AI 伴侣与模块化扩展宿主引擎（Electron + Node.js ESM + 本地控制台 `http://127.0.0.1:3210`）。

## 核心特性

- **双平台统一接入**：原生支持 **QQ（OneBot v11 正向 WebSocket + HTTP API）** 与 **Telegram Bot（`50-telegram-bridge`）**，可单独使用任一平台或双端同时在线，支持主人跨平台身份映射、私聊/群聊白名单隔离与统一记忆归档。
- **薄内核 + 组合覆盖层（Overrides）+ 扩展生态**：内核专注消息收发、提示词组装、模型调度、工具执行与用量记账；通过 `overrides/`（`20-agy-acp-mcp`、`30-no-poke-wake`、`40-reply-to-self-wake`、`50-telegram-bridge`）及 `plugin` / `skill` 体系非侵入式定制行为。
- **四槽位统一模型路由**：在「设置 → 模型」独立配置主对话、识图（Vision）、后台扩展（生活日程/自动日记等）与记忆整理四个槽位；**所有槽位均原生支持任意标准 HTTP API 模型**（OpenAI / Responses / Anthropic / Gemini 及兼容接口，可自由指定普通低价或轻量模型作后台副轨，无需任何额外桥接插件），也兼容可选的本地 `acp://` CLI 通道。
- **原生 `acp://` + stdio MCP 引擎（可选）**：可选通过 **ACP（Agent Client Protocol）** 与标准 stdio **MCP（Model Context Protocol）** 驱动本地代理 CLI 工具，支持按会话池隔离、懒加载、跨唤醒 `delta-prompt` 增量发送与按渠道配置 `maxConcurrentSessions`（使用标准 HTTP API 时无需启用）。
- **记忆与跨端体验增强**：支持成员记忆 MBTI 卡片与编辑、Telegram 黑名单 `blockedUsers` 及双平台群聊/私聊名称展示。
- **模型自带联网搜索**：支持开启模型原生只读搜索能力，并保留传统搜索回退与连通性探测。
- **实时模型定价与汇率同步**：按需点击刷新（无静默后台轮询），主源直连 `models.dev` 官方定价目录并支持 `LiteLLM (jsDelivr)` 自动回退，配合多源实时美元兑人民币（USD→CNY）汇率折算。
- **本地视觉定制**：内置 **8 组浅色 + 深色预设主题**（满足 WCAG AA 对比度），支持莫奈屏幕取色、毛玻璃材质、背景图与字体/动效偏好调节。
- **隐私与本地优先**：无遥测统计、无强制云端社区或账号体系；版本检查按需直连 GitHub Releases（`EvelethLL/Glimmerisle`）。
- **专用宿主后台副轨桥接（可选）**：记忆整理、生活日程与自动日记默认即可在「设置 → 模型」中**直接指定任意普通 HTTP API 模型**或跟随主模型运行。`integrations/dsh-background-bridge/` **仅用于**需要把后台任务路由到特定宿主工具内部模型通道的场景——例如挂载在 **DeepSeek Harness（简称 DSH）**、**Codex** 等本地宿主内、无法直接导出独立 API Key 的指定渠道。

## 可选扩展清单（默认全部关闭，按需启用）

以下 16 个扩展位于 `extensions/` 目录，出厂默认 `enabledByDefault: false`，可在控制台「插件 / 技能」面板按账号单独启用与配置：

| 类型 | ID | 名称 | 说明 |
|---|---|---|---|
| Plugin | `ai-meme-lore` | AI娘热梗词典 | 平时隐身不破坏前缀缓存，仅在对话提及热梗时尾置释义，支持自定义词条文件热更新 |
| Plugin | `ai-status` | AI状态查询 | 记录最近一次唤醒与对话状态，支持定时或主动状态汇报 |
| Plugin | `cross-strait-lexicon` | 两岸用语彩蛋 | 扫描群聊两岸常用语差异并提示对照说法（不经大模型、不污染记忆），支持词库自动同步 |
| Plugin | `glimmerisle-room` | Glimmerisle · 小屋 | 本地 3D 交互小屋可视化面板（Three.js，零额外网络权限） |
| Plugin | `group-daily-digest` | 群聊每日日报 | 静默分析昨日群聊并生成跟随主题配色的竖版高清日报长图（支持按需发送或定时早报） |
| Plugin | `group-persona` | 群聊人格 | 为指定群聊独立覆写群内说话语气与群聊人设 |
| Plugin | `her-life` | 她的生活 | 按时间线推送角色日常状态、天气联动、主动动态与日记 |
| Plugin | `keeper` | 守夜 | 定时关怀、长时间静默唤醒与夜间守候机制 |
| Plugin | `send-format-guard` | 发送格式守卫 | 外发消息分段与格式规范守卫，防止泄露内部标记 |
| Plugin | `soulmate` | 伴侣认证 | 按账号 ID（QQ / Telegram）识别主人并支持专属人设与伴侣关系档案 |
| Plugin | `sticker-collector` | 表情收藏家 | 自动采集、分类整理并在对话中复用群聊/私聊表情包 |
| Skill | `anime-trace` | 二次元识图 | 识别动漫截图出处、角色与番剧信息 |
| Skill | `group-peek` | 群情报 | 按需检索群内历史消息脉络与群友近期话题（不自动全量注入） |
| Skill | `kb-library` | 资料库 | 管理与检索本地知识库片段、设定文档与常用条目 |
| Skill | `memory-book` | 记忆簿 | 长效记忆分档归纳、关键词检索与思考模式管理 |
| Skill | `voice-note` | 语音条 | 可选接入第三方 Breeze TTS 服务合成自然语气语音条（支持声音标签，需自行配置 API Key） |

## 快速开始

### 1. 使用发行版（Windows）

- **桌面端**：双击安装目录根目录 `Glimmerisle.exe`。
- **无窗口网页端**：双击 `启动网页端.bat`，后台启动控制台后自动打开 `http://127.0.0.1:3210/`。
- **重建快捷方式**：运行 `重建快捷方式.bat` 在桌面与开始菜单生成快捷方式。

### 2. 从源码运行与开发

要求 **Node.js >= 20.0.0**。进入 `resources/app/` 目录：

```bash
cd resources/app
npm install
npm run server    # 仅启动无窗口控制台 http://127.0.0.1:3210
# 或在配备 Electron 运行时后启动桌面窗口：
npm run desktop
```

运行离线自检与单元测试：

```bash
cd resources/app
npm run check     # 检查 Overrides 组合冲突
npm test          # 运行 56 项 Overrides 核心单元测试
```

检查扩展静态规范（可在安装根目录或传入绝对路径）：

```bash
node resources/app/scripts/extension-dev.mjs check extensions/plugins/<扩展ID> --json
```

> **重要提示（协议端说明）**：本仓库不附带或再分发任何第三方 QQ/聊天协议端程序。使用 QQ 通道前请自行准备兼容 OneBot v11 正向 WebSocket 与 HTTP API 的协议端（如 SnowLuma / NapCat），将协议端放入 `protocols/` 或在控制台「设置 → QQ 协议接入」填入地址与访问令牌；Telegram 通道只需在「设置 → Telegram」填入 Bot Token 即可。
>
> **白名单机制说明**：为防止在未授权群聊或陌生私聊中意外触发回复，未加入「设置 → 白名单」的私聊/群聊消息不会唤醒 AI。首次使用请先在控制台启用「私聊全开放 / 群聊按 @ 响应」或填入允许的 QQ 号 / Telegram ID。

## 目录结构

| 路径 | 用途 |
|---|---|
| `Glimmerisle.exe` | 桌面端主程序（发行版） |
| `data-v05/` | 本机运行时数据（配置、API Key、Bot Token、聊天记录、记忆与用账；**含个人隐私，切勿提交 Git 或打包外传**） |
| `extensions/` | 可选用户扩展（`plugins/` 11 个 + `skills/` 5 个） |
| `protocols/` | 用户自行放置本地协议端的目录 |
| `integrations/` | 可选的本地宿主集成插件（如面向 **DeepSeek Harness (DSH)** / **Codex** 等指定内部渠道的后台副轨桥接 `dsh-background-bridge/`；普通 HTTP API 用户无需安装） |
| `resources/app/` | 应用主源码：`src/`（内核与控制台）、`ui/`（控制台前端）、`bundled/`（内置基础能力）、`overrides/`（组合覆盖层）、`scripts/`（检查与维护脚本）、`docs/`（开发文档） |

## 相关文档

- [docs/architecture-blueprint.html](docs/architecture-blueprint.html) — 离线交互式架构、消息链路与缓存实测蓝图（零 CDN）
- [CHANGELOG.md](CHANGELOG.md) — 版本变更记录
- [SECURITY.md](SECURITY.md) — 安全模型、本地数据保护与使用合规边界
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — 第三方开源与专有组件许可清单
- [LICENSE](LICENSE) — MIT 开源许可证（含 GSAP Standard License 例外声明）
