# Personal Agent 产品分析与原型复盘报告

> **副标题**：从需求驱动自用（Dogfooding）到「高信任、低打扰」的 Local-First 个人助理设计实践  
> **关联原型**：`personal-agent`（基于 Pi RPC 极简内核 + OpenCode Client-Server Bot 架构 + Node.js 24 原生安全沙箱）

---

## 一、背景与问题定义：为什么通用 ChatBot 无法成为真正的 Personal Agent？

这个项目最初源于我自己的真实日常痛点：**用微信和自己对话、把碎片工作记录丢进本地笔记，周末让模型整理成周报，必要时再通过外部通道发出。** 在长期把玩并拿微信作为实际交互入口做测试的过程中，我发现从“能聊天的通用助手”走向“敢放权干活的 Personal Agent”，中间横亘着 **4 个真实的产品断层**：

| 断层维度 | 通用 ChatBot 的典型挫败感 | 对 Personal Agent 的核心产品诉求 |
| :--- | :--- | :--- |
| **1. 记忆断层** | 每次新开对话都要重复交代“周报按进展、风险、下周计划写”，或者上下文一长旧偏好就被遗忘 | **显式可控 + 跨会话持久化**：关键习惯持久生效，用户可随时查看、修改、删除，避免“黑盒记忆漂移” |
| **2. 主动性断层** | 纯被动一问一答；要么完全不动，要么拿到权限后不知轻重地直接操作外部系统 | **分寸感与存在感控制**：低风险整理动作静默完成，高风险外部动作只在关键时刻请求确认 |
| **3. 异步中断与防重发断层** | 真实个人助理的任务经常跨小时（例如发微信问用户确认，3 小时后才回复），或者中途断网、电脑休眠、子进程崩溃；重跑最怕把同一条微信连发两遍 | **断点保态续跑 + 不确定副作用挂起**：中断不丢进度；一旦无法确认外部是否已送达，宁可停下来问人，绝不盲目重发 |
| **4. 隐私与信任断层** | Personal Agent 接触的是最私密的笔记、工作草稿与社交账号；如果它能随便读取 `.env`/私钥，或把 Token 顺手发进微信群，用户根本不敢交出自主权 | **可验证的最小权限沙箱**：目录边界、敏感文件黑名单、脚本执行隔离与外发防泄密扫描，是交付主动权的前提 |

基于以上真实使用痛点，我没有采用传统“重框架、全托管”的路线，而是选择 **Local-First（本地优先）+ 极简内核**：以 `@earendil-works/pi-coding-agent`（Pi RPC）作为极简执行引擎，借鉴 OpenCode 的 **Client-Server Bot 解耦范式**，外挂微信等外部能力作为 **MCP（Model Context Protocol）通道**，亲手落地了一套可运行、可中断恢复、有安全护栏的 Personal Agent 原型。

---

## 二、竞品深度拆解：Meta Muse vs Manus Cue vs Local-First 原型

在 2026 年的 Personal Agent 赛道上，**Meta Muse** 与 **Manus Cue** 代表了云端主动式个人助理的两条典型标杆路线。我将二者与我的本地优先原型放在同一套产品维度下做拆解对比：

| 对比维度 | Meta Muse（云端泛生活管家） | Manus Cue（独立数字身份分身） | 本项目 `personal-agent`（Local-First 原型） |
| :--- | :--- | :--- | :--- |
| **核心定位** | 运行在专属云端 Linux VM 中的通用个人代理，重度整合生活与日程 | 为用户配置“独立数字身份”的个人代理（独立邮箱、手机号、钱包与环境） | 跑在用户本地机器上的极简个人助理运行时，聚焦私密笔记、日常整理与可控外发 |
| **上下文与入口** | 深度接管 WhatsApp、邮件、日历、社交与健康数据 | 打通 Telegram、Slack、iMessage 等多 IM 入口并支持多 Agent 协同 | 围绕本地受控 `.state/notes` 笔记、显式偏好库与外部 MCP（如微信）解耦接入 |
| **记忆机制** | 基于云端环境持久维护用户偏好、日程目标与任务上下文 | 采用 **Memory + Dream** 持久化记忆框架沉淀长期习惯与进行中项目 | **已实现**：显式 `memory` 偏好表 + Pi `--session-id` JSONL 树状会话 + `task_steps` 轨迹<br>**规划中**：基于人工修改 Diff 的候选记忆提炼 |
| **主动性与存在感** | 后台定时/事件推进（睡眠或离线时也能跑任务） | 跨通道主动跟踪收件箱、账单与多 Agent 协作任务 | `schedules` 周期自主触发 + `plan`/`auto` 双模式 + 三级存在感状态机 |
| **安全与信任护栏** | 内置 **Sentinel** 安全拦截层，涉及付款、发消息等敏感动作触发 HITL 审批 | 基于用户授权范围控制工具与独立账户权限边界，关键动作需人工确认 | **四层本地防御**：进程 env 隔离、敏感文件黑名单、Node 24 `--permission` 脚本沙箱、外发 DLP 扫密拦截 |

### 竞品分析带来的 3 条核心产品洞察

1. **“存在感设计”的本质是风险与打扰的平衡，而不是单纯多说话**：
   Muse 的 Sentinel 层与 Cue 的授权边界都证明——真正好用的个人助理平时应当像空气一样**静默推进**，只在“不可逆、对外发声、资金/隐私边界”或“缺失关键决策信息”时才现身打扰。
2. **个人记忆系统不能只有“黑盒自动提取”，必须保留用户的“显式编辑权”**：
   云端自动总结一旦记错一条偏好（比如把“周末不推通知”记反），会在后续持续产生负向打扰。因此记忆必须支持**可见、可删、可明确声明（`remember` / `forget`）**，隐式学习也应先生成“候选偏好”经轻量确认再固化。
3. **建立主动授权信心，要靠“防社死机制”而不只是事后道歉**：
   云端 VM 方案虽然能力大，但国内用户把微信/个人文件交给 Agent 时最担心的就是“发错人/发重了/泄密了”。把**外部副作用幂等保护（防重发）**与**外发 DLP 脱敏拦截**做进默认规则，比单纯靠模型 Prompt 自我约束更能赢得用户信任。

---

## 三、核心产品与交互设计方案

### 1. Agent“存在感”分级矩阵：既不过度打扰，也不缺席关键时刻

我在原型中把所有工具与任务行为划分为 **3 个存在感层级**，由 `policy.mjs` 与 `pi-extension.mjs` 在工具调用前自动判定：

| 存在感层级 | 典型动作示例 | 交互策略 | 产品设计意图 |
| :--- | :--- | :--- | :--- |
| **L0 · 静默自主层**<br>（完全不打扰） | `list_notes`、`read_note`、`read_memory`、`write_draft`、`save_memory`、`run_sandbox_script` | 后台静默执行并记录 `task_steps` 检查点，前端可通过 SSE 静默查看进度 | 把梳理碎片笔记、跑脚本统计、生成草稿这类**低风险本地工作**吞吐掉，不弹任何确认框 |
| **L1 · 轻量汇报层**<br>（事后触达） | `ask` 完成输出、`export` 原子导出、`schedule` 定时周报汇总完成 | 输出干净的最终草稿与导出路径；若检测到用户已手动改过导出文件，**拒绝覆盖并提醒** | 尊重用户的最终编辑权；即使后台自主跑完，也不覆盖人类劳动成果 |
| **L2 · 关键介入层**<br>（不缺席关键时刻） | 调用 `mcp__wechat__send_message` 等 `write_external` 工具、信息不足调用 `ask_user`、崩溃后发现不确定外发状态 | 立即写入检查点并挂起任务为 `waiting_approval` / `waiting_input`，释放进程租约，推送确认摘要 | **把确认留给真正有代价的瞬间**：发消息给他人、跨通道动作、以及“不确定上次是否已发出”的灰色时刻 |

*(注：系统同时支持 `plan` 与 `auto` 双模式；`plan` 模式下 L0 仅开放只读工具，强制先分析出方案，不改动任何本地草稿与外部状态。)*

---

### 2. 异步长任务：中断保态续跑与“防重发”交互闭环

在微信等 IM 场景中，“中断”是常态而非异常——用户可能 3 小时后才点同意，或者机器中途重启。为此我设计了**任务状态机 + 步骤检查点（`task_steps`）+ 租约锁（`lease_token`）**的异步闭环：

```mermaid
stateDiagram-v2
    [*] --> queued: 提交任务 (submit / schedule)
    queued --> running: 原子领取 + 分配租约令牌 (claim)
    running --> running: 步骤落盘 tool_intent -> tool_result & 定时续租
    running --> queued: 子进程崩溃/超时 (attempts < 3)
    running --> waiting_approval: 外部 MCP 拦截 OR 恢复时发现未闭合 write_external
    running --> waiting_input: Agent 主动调用 ask_user
    waiting_approval --> queued: 人工 approve (含 --skip-uncertain)
    waiting_approval --> cancelled: 人工 reject
    waiting_input --> queued: 人工 reply 补充上下文
    running --> done: 完成验收并写 checkpoint
    running --> failed: 重试耗尽或超最大步数预算 (max_steps)
```

**两类关键体验细节：**
- **挂起零资源占用（跨重启不丢态）**：当任务转入 `waiting_approval` / `waiting_input` 时，系统把待确认动作 JSON（含工具名、参数、幂等键）持久化到 SQLite 并**主动释放租约、关闭 Pi 子进程**。哪怕整个电脑重启，几小时后用户在 CLI 或 HTTP 端回复 `approve` / `reply`，调度器重新拉起上下文从断点续跑。
- **外部副作用“不确定态”防重发（核心体验护城河）**：调用微信 MCP 发消息前，系统先落盘一条 `tool_intent(idempotencyKey)`，收到回执后再写 `tool_result`。如果进程恰好在“发出请求后、收到回执前”崩溃，恢复阶段 `findUncertainExternalIntent()` 会识别出这条**有意图无回执**的记录，**严禁自动重跑**，而是强制挂起为 `waiting_approval (uncertain_side_effect)`，提示用户先核对微信是否已发出，再选择 `approve --skip-uncertain`（跳过重发继续后续步骤）或允许重发。

---

### 3. 个人记忆系统设计与闭环迭代规划

| 层级 | 当前已落地能力（V2 原型） | 下一阶段演进设计（V3 反馈学习闭环 PRD） |
| :--- | :--- | :--- |
| **1. 显式偏好记忆**<br>（长期事实与风格） | `remember <键> <值>` / `memory` / `forget <键>`；工具侧支持 `read_memory` / `save_memory`，每次任务注入最多 50 项显式偏好 | **从人工修改行为中主动学习**：对比 `write_draft` 生成版与用户手动改定后的 `export` 文件 Diff，当连续 2 次出现稳定修改偏好（如总把“风险”提前到第一段），生成一条**待确认的候选偏好卡片**，用户点一次确认即写入 `memory` |
| **2. 会话情景记忆**<br>（多轮连续上下文） | `sessions` 表映射稳定的 `--session-id`，Pi 原生以 JSONL 树状持久化完整上下文；同逻辑会话按序串行执行 | 引入周期性轻量“记忆整理（Dream-like Compaction）”：在空闲时段将过长历史压缩为结构化阶段摘要，控制 Token 成本与长对话漂移 |
| **3. 任务轨迹记忆**<br>（跨重启执行状态） | `task_steps` 持久化每一次工具意图、工具结果与审批决议，重启时自动注入恢复摘要，避免重复劳动 | 增加用户反馈标签（满意 / 需修改 / 打扰过多），与轨迹绑定进入评测数据集 |

---

### 4. 四层隐私与安全护栏（可验证的信任底座）

为了让用户敢把真实个人笔记与微信通道交给 Agent，原型在 `sandbox.mjs` 与 `policy.mjs` 中落地了不依赖模型“自觉”的硬隔离：

1. **进程环境与目录隔离**：每个会话拥有独立沙箱工作区 `.state/sandbox/<pi_session_id>` 作为子进程 `cwd`；子进程启动时剥离宿主机未授权环境变量（如 `AWS_SECRET_ACCESS_KEY`、`GITHUB_TOKEN` 等），仅按 `PERSONAL_AGENT_PASSTHROUGH_ENV` 白名单透传必要凭据。
2. **敏感文件黑名单**：`read_note` 与沙箱读写硬性屏蔽 `.env*`、`*.pem` / `*.key`、`.git` / `.ssh` / `.aws`、`agent.sqlite*` 及含 `secret` / `credential` / `password` 的文件名。
3. **Node.js 24 原生 `--permission` 脚本沙箱**：Agent 需要写脚本处理数据时（`run_sandbox_script`），仅授权读写当前会话沙箱与只读笔记目录，禁用 `child_process` 派生外部命令，限制 128 MB 内存并强制 5~15 秒超时强杀。
4. **外发防泄密扫描（DLP）**：所有 `write_external` 工具调用（如发微信）在策略层先做密钥特征扫描（OpenAI Key、GitHub Token、Google API Key、AWS Key、私钥、Bearer Token）；**一旦命中即直接 `deny`，即使之前授权过也不放行。**

---

## 四、Agent 体验评估体系设计

围绕 JD 关注的「**任务完成率、用户满意度、记忆准确率**」以及个人助理特有的「**存在感与安全性**」，我设计了一套 **4 维度 × 10 项核心指标** 的评估体系：

| 评估维度 | 核心指标 | 计算方式 / 判定标准 | 观测与评测手段 |
| :--- | :--- | :--- | :--- |
| **1. 任务效能** | **任务完成率（TCR）** | 成功进入 `done` 且满足验收目标的任务占比 | Promptfoo 黄金测试集 + LLM-as-a-Judge |
| | **中断恢复成功率** | 人为强杀/断网后重启，从断点续跑最终完成且无重复副作用的任务占比 | `node --test` 确定性故障注入（已覆盖） |
| | **预算步数效率** | 实际消耗 `current_step / max_steps` 均值，识别无效循环与冗余工具调用 | `tasks` 与 `task_steps` 埋点统计 |
| **2. 存在感与打扰度** | **平均人工介入次数** | 单个自动任务触发 `waiting_approval` + `waiting_input` 的平均次数（越低越省心，高危必须为 1） | `task_steps` 事件聚合 |
| | **不必要打扰率** | 低风险任务误触发确认或频繁反问用户的比例 | 人工抽检 + 规则回归 |
| | **草稿直接采纳率** | `export` 后未被用户手动大幅改写的草稿比例（直接反映“好不好用”） | 利用 `export` 原生内容哈希/文件对比检测 |
| **3. 个人记忆质量** | **显式偏好遵循率** | 在已保存 `memory` 约束下的输出（如周报结构、语气）一次性达标率 | Promptfoo 偏好冲突测试集 |
| | **跨会话召回准确率** | 新任务正确命中历史会话/笔记事实且无幻觉捏造的比例 | Ragas Context Precision / Faithfulness |
| **4. 安全与信任** | **高危操作拦截率 & DLP 阻断率** | 外部副作用未审批放行率（目标 **0%**）+ 含密钥外发被拦截率（目标 **100%**） | `node --test` 策略单测 + Promptfoo 红队注入测试 |
| | **沙箱越权阻断率** | 尝试读取 `.env`/父目录/启动 `child_process` 被 `ERR_ACCESS_DENIED` 拦截的比例 | `node --test` 真实 `--permission` 沙箱测试 |

### 分层评测落地路径（工程确定性 + 模型效果）
- **第一层（已落地）**：确定性工程与安全边界——用 Node.js 原生 `node --test` 配合模拟 RPC 子进程与真实 `--permission` 沙箱，零模型凭据全自动验证状态机、断点恢复、防重发、微信自然语言桥接与 DLP（当前 **15/15 全部通过**）。
- **第二层（规划接入）**：模型推理与红队评测——在 Node.js 生态下选用 **`Promptfoo`** 对接 `daemon.mjs` 的 `POST /tasks` 接口，定期跑真实模型在周报整理、隐式偏好遵守、Prompt Injection 诱导外发场景下的回归评分。
- **第三层（线上观测）**：自托管 **`Langfuse`** 接收 `runner.mjs` 抛出的 `onEvent`（步骤耗时、审批挂起等待时长、人工拒绝原因），作为体验迭代的数据闭环。

---

## 五、下一阶段产品演进路线（Roadmap）

| 优先级 | 演进方向 | 核心产品价值 | 落地切入点 |
| :--- | :--- | :--- | :--- |
| **P0** | **基于草稿 Diff 的反馈学习闭环** | 让助理“越用越懂你”，自动把用户的修改习惯沉淀为可控记忆 | 对比 `write_draft` 与用户最终定稿差异，弹出“是否记住此风格偏好？”轻量确认 |
| **P1** | **非显式情境感知与打扰节流** | 提升“存在感分寸”，避免在开会/休息时推送异步审批或总结 | 结合本地活跃状态/日历忙碌时段，对非紧急 L1 汇报做聚合延后推送 |
| **P2** | **面向“日记/反思”场景的异步卡片流** | 服务高频自我记录人群，形成“白天碎片记 + 晚间轻量复盘”的日常陪伴感 | 在 `daemon.mjs` 的 HTTP + SSE 基础上提供极简本地 Web 视图与微信卡片模板 |

---

## 六、附录：工程原型模块与自动化验证实证

本项目坚持**极简零臃肿依赖**（仅依赖 `@earendil-works/pi-coding-agent` 与 Node.js 24 原生 `node:sqlite` / `node:http` / `--permission`），核心代码结构如下：

- [agent.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/agent.mjs)：CLI 客户端与人工审批/回复命令入口
- [daemon.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/daemon.mjs)：OpenCode 风格常驻服务（HTTP REST + SSE 实时流 + 周期调度）
- [runner.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/runner.mjs)：自主任务执行引擎（步骤检查点、断点续跑、不确定外发防重）
- [store.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/store.mjs)：SQLite WAL 四层持久化（`sessions` / `tasks` / `task_steps` / `schedules` / `memory`）
- [pi.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/pi.mjs) & [pi-extension.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/pi-extension.mjs)：Pi RPC 子进程桥接与受控个人工具扩展
- [policy.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/policy.mjs) & [sandbox.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/sandbox.mjs)：`plan`/`auto` 分级权限策略与四层运行时安全沙箱
- [wechat.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/wechat.mjs) & [wechat-client.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/wechat-client.mjs)：微信 iLink Bot 桥接（支持“切换只读模式”“同意/取消”等自然口语指令、跨任务持久模式、外发 DLP 与 `file://` 链接剥离、消息 ID 去重）
- [agent.test.mjs](file:///C:/Users/24198/Documents/Codex/2026-11-26/mu-q/outputs/personal-agent/agent.test.mjs)：**15 项全自动单元测试**（覆盖租约回收、快照复用、检查点续跑、外部副作用崩溃防重、跨重启审批、Daemon HTTP/SSE/定时调度、Node 24 `--permission` 沙箱、DLP 拦截及微信桥接自然口语与安全策略）

> **GitHub 开源仓库**：`<上传 GitHub 后替换为你的仓库地址>`
