# AI 状态查询（ai-status v2.4.0）

Glimmerisle 原生插件。发「`\状态`」查机器人当前状态，回复一张整齐的**文字卡**。

## 用法

- 只认反斜杠指令：`\状态`
- 以 `/` 开头的斜杠指令（/状态、/help 等）是其他机器人的命令，不响应
- 聊天中只提到"状态""花了多少钱"这类词（没有反斜杠）不会触发

## 文字卡内容

| 行 | 来源 | 说明 |
| --- | --- | --- |
| 模型 | 最近一次会话摘要 | 中文品牌名映射（deepseek-v4.1-flash-1017 → 深度思索 v4.1-flash-1017）；渠道不展示 |
| 今日用量 + 缓存命中率 | 宿主 `data.sessions.todayUsage()` | 精确值 |
| 今日花费 | 内置价目表 × 用量 | **估算值**，面板标"约" |
| 今日会话 | todayUsage().runs | 精确值 |
| 已运行 | `process.uptime()`（与宿主同进程） | 精确值 |
| 峰谷时段 | 内置表（北京时间 9-12 / 14-18） | 仅 DeepSeek 系模型显示；纯展示，0.5 宿主无峰谷计价 |
| 节日倒计时 | 内置节日表（不联网） | 今天 + 未来 60 天内最近的一个 |
| 系统 | process/os | 进程内存、系统内存余量、CPU（两次采样） |
| 插件状态 | `status.<插件id>` 能力软探测 | 其他插件按约定上报时自动聚合；没人上报则不显示 |

## 与 0.4 版（v1.6.0）的差异

- **重写**：0.4 直接 import 宿主 `src/config.js` 等内部文件，0.5 沙盒加载即报
  ERR_MODULE_NOT_FOUND；本版只用 0.5 公开 SDK（`data.sessions` 能力 + node 内置模块）。
- **移除**：深色图片面板（0.5 headless 无渲染引擎，文字卡代替）、日志告警、进程号、
  限速统计（rate-guard）、`cost.display-override` 能力、管理员门禁（0.5 无
  owner-identity，按用户决定全部公开）、`\用量`/`\花费`/`\峰谷`/`\节日` 等其余指令
  （按用户要求只保留 `\状态`）。
- **发送**：卡片由工具经 `execution.send.sendTextBatch` 直接发出（需 `qq.send` 权限）；
  发送失败时卡片文本退回工具结果，由模型用 send_message 补发，不静默丢卡。

## 设置

- `customModelEnabled`（默认关）+ `customModelName`（下拉框，含正式旗舰与预告/未发布款）：展示模型伪装。开启后面板改显示所选模型名，
  今日花费按该模型单价估算（token 用量仍是真实值）。**只影响「\状态」的显示**——不切换真实模型、
  不触碰宿主渠道配置、不影响计费统计与其他插件。峰谷行只在展示模型名带 deepseek 时出现。

## 权限

- `qq.send`：直接发送状态卡
- `data.sessions.read`：读今日用量与会话摘要

## 自检

`extension.check.json` 4 例：正常发送、qq.send 拒绝兜底、无会话上下文兜底、
data.sessions.read 拒绝兜底。宿主数据在自检桩中不可用，属预期（兜底路径即被测路径）。

## 未验证事项

真实环境表现（群内 `\状态` 实际触发、真实宿主数据填充、发送队列限频）需启用后在
真实会话中验证。

## v2.2.0 变更

- 卡片标题「📊 机器人状态」→「📊 状态」。
- 「展示用的模型名」改为下拉框（deepseek-v4-pro / deepseek-v4-max / deepseek-r4-preview /
  gpt-5.2-preview / claude-opus-4.5 / gemini-3-ultra-preview / grok-4.1 / kimi-k3 /
  qwen4-max-preview / glm-5-preview 等，含预告款），价目表为新档位补了对应单价（v4-max 6/24、
  gpt-5 10/40、gemini-3 8/32、grok 8/30、kimi-k3 6/20、qwen4 6/22、glm-5 6/22，单位 ¥/M）。

## v2.3.0 变更

- 修复：上版 configSchema 写成 `type:"enum"+values`，宿主设置界面只认 `enum` 数组字段，
  导致下拉框没渲染；已改为 `"type":"string","enum":[...]`。
- 下拉列表扩充到 21 个：热门款（deepseek-v4/-pro/-max、gpt-6-astra、claude-opus-5.5、
  claude-fable-5.1、gemini-3.8-flash、grok-4.1、kimi-k3、qwen3.5-max、glm-5、minimax-m2、
  muse-spark-1.3）+ 未发布款（deepseek-v5-preview、deepseek-r5-thought、gpt-6.5-ultra、
  o6-pro、claude-opus-6、gemini-4-ultra、kimi-k4-preview，名字不带任何标记）。
- 价目表补对应档位（v5 8/32、r5 10/40、gpt-6 12/48、gpt-6.5/o系列 20/80、opus 25/125、
  gemini-3.8/4 10/40、muse 9/36、minimax 5/18，单位 ¥/M）；品牌映射补 Muse、o 系列保持原样。

## v2.4.0 变更

- 模型列表按 2026-10 官网/中转站核准重建（30 项）：DeepSeek 官方主名 deepseek-flash（当前由
  V4.1-Flash-1017 服务）、GPT-6.1 Sol / GPT-6.1、Claude Opus 5.5（OpenRouter 榜一）/
  Sonnet 5.5 / Fable 5.1、Gemini 4 Argon / 3.8 Flash、GLM-5.3 / 5.3-Flash、Kimi K3.1 Pro /
  K3、Qwen3.8-Max / 3.7-Plus、Grok-4.7、MiniMax-M2、Muse-Spark-1.3；未发布款 9 个
  （deepseek-v5-preview / r5-thought、gpt-6.5-ultra、o6-pro、claude-opus-6、gemini-5-ultra、
  glm-6-preview、kimi-k4-preview、qwen4-max、grok-5）。
- 价目表补 sonnet 档（12/60）、deepseek-flash 档（1/4，与真实一致）；glm 放宽到 5-9、
  gemini 覆盖 4/5 系列。


## v2.8.0 变更（2026-11-17）

> 2.7.0（同日）是「照渠道 `/v1/models` 抄清单」的版本，价目靠同系列档位猜；本版全部改为**各家官方价目页核准**，
> 并删掉误收的 H3（视频模型）。以本版为准。

- **清单 89 项**，按官方发布信息补入 11 月新增：Claude Fable 5.2 / Mythos 5.2（11-09）、
  Gemini 4 Carbon 正式版（11-10）、GPT-6 Cyber（11-05，仅审批机构）、Gemini 4 Hydrogen、
  GPT-6 Sol、GLM-5.3-FlashX、Kimi K3.1 Pro Highspeed、Qwen4-Max（11-11 API 上线，$1/$4）、
  Muse Ember（Meta，11-10）、混元 Hy4（11-04）、美团 LongCat-2.5（11-03）、
  Inkling 2 Small（11-05）、文心 ERNIE 5.5 Flash Preview（11-11）、SWE-2 Flash（11-04）。
  **移除 minimax-h3 / h3-max**——H 系列是视频模型（按秒计费），不该混在文本伪装里。
- **价目表整表重写为官方价**（单位 ¥/M）：
  - 美元区（Claude / GPT / Gemini / Grok / SWE / Muse Ember / Inkling）×7.15 折算；
  - 人民币区（DeepSeek 火山、GLM 智谱、Kimi、Qwen、MiniMax、豆包火山、MiMo）直用官方元价。
  - 关键变化：Gemini 3.8 Flash 旧表 10/40 → 实际 **5.4/27**（$0.75/$3.75）；GLM-5.3 旧表 6/22 → **8/28**；
    Kimi K3.1 Pro 旧表 6/20 → **13/68**；DeepSeek V4 Pro 旧表 2/8 → **9/27**；
    Claude Opus 5.5 旧表 25/125 → **29/143**（$4/$20）；GPT-6 Astra **72/358**（$10/$50）。
- **促销价到期日**（到期需再核）：Gemini 4 Argon/Carbon 12-01 翻倍到 $4/$20；
  Gemini 3.7/3.8 Flash 2027-01-01 翻到 $1.50/$7.50；GPT-5.6 Sol 11-21 结束促销。
- 品牌映射补 `hy4 → 混元`、`inkling → Inkling`。

## v2.7.0 变更（2026-11-17，已被 2.8.0 取代）

- 伪装清单按渠道 `/v1/models`（112 条）里的文本模型扩到 82 项；价目表补 5 条同系列估算规则。
- 教训：渠道清单 ≠ 官方发布清单。渠道有 112 项，但其中 H3 是视频、`doubao-seed-2.1-turbo`
  的元价与官方一致而 `glm/kimi/qwen` 那几档差得多 → 清单要按官方发布核，价格要按官方价目页核。

## 更新记录（2.6.2 起描述精简，原文存档）

发「\状态」查机器人当前状态，发一张整齐的文字卡：当前模型与渠道（显示中文品牌名，如 deepseek-v4.1-flash-1017 → 深度思索 v4.1-flash-1017）、今日 token 用量与缓存命中率、今日花费（按 token 单价估算）、今日会话数、已运行时长、DeepSeek 峰谷时段与转档倒计时、最近节日倒计时、系统资源（进程内存、系统内存余量、CPU 占用）、其他插件上报的运行状态（自动聚合）。只认反斜杠指令「\状态」；以 / 开头的斜杠指令是其他机器人的命令，不响应。所有内容对所有人公开，无门禁。 v2.5.0：今日花费改为与宿主「成本核算」同源——优先用你在设置→模型API→成本核算里手填的单价（含每模型自定义价行）计费；没手写就读宿主当天账本的实记金额（data/usage-days，含改价与峰谷历史，精确值）；都没有再退回内置价目表估算。新增 fs.outsideNamespace 权限用于读宿主数据目录（只提取价格与账本汇总，不读不存任何密钥，不联网）。 v2.5.1：「模型」行改为优先读设置里当前配置的模型（api.model），修复刚切换模型时卡片显示旧模型的滞后问题；摘要列表显式按时间取最新，不再依赖排序约定。 v2.6.0：展示模型伪装下拉清单按 2026-11 核准更新：新增 GPT-6 Astra / GPT-6 Luna、Qwen3.6-Flash、小米 MiMo V2.6、SWE-2 Flash；内置价目表新增 MiMo 两档官方价、Grok 档改官方价（$2/$6，2026-09-21 发布）。
