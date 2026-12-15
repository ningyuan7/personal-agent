# Personal Agent

一个**本地优先（Local-First）**、参考 OpenCode Client-Server Bot 范式、基于 Pi RPC 极简内核构建的个人助理原型。核心聚焦：**会话/进程意外中断保态续跑**、**存在感分级与权限护栏下的自主执行**、**四层运行时安全沙箱**，以及 **HTTP/SSE + 外部 MCP（如微信）的个人 Bot 常驻运行**。

> **产品分析与原型复盘报告（PDF 版）**：[**Personal-Agent-产品分析与原型复盘报告.pdf**](Personal-Agent-%E4%BA%A7%E5%93%81%E5%88%86%E6%9E%90%E4%B8%8E%E5%8E%9F%E5%9E%8B%E5%A4%8D%E7%9B%98%E6%8A%A5%E5%91%8A.pdf)  
> 含 Meta Muse / Manus Cue 竞品拆解、存在感分级矩阵、异步防重发闭环、V3 记忆演进 PRD 及 Agent 体验评估体系（另有 [Markdown 原文](docs/PRODUCT_ANALYSIS_REPORT.md) 与 [HTML 可打印页](docs/Personal-Agent-%E4%BA%A7%E5%93%81%E5%88%86%E6%9E%90%E4%B8%8E%E9%A1%B9%E7%9B%AE%E5%A4%8D%E7%9B%98%E6%8A%A5%E5%91%8A.html)）

## 架构与任务状态流

```mermaid
flowchart LR
    C["CLI / 微信 MCP / 定时调度"] -->|"HTTP REST + SSE"| D["daemon.mjs<br/>常驻调度器"]
    D -->|"原子领取与租约锁"| S[("store.mjs<br/>SQLite WAL + task_steps")]
    D --> R["runner.mjs<br/>检查点与防重发"]
    R -->|"策略门 & 四层沙箱"| P["policy.mjs + sandbox.mjs<br/>plan/auto · --permission · DLP"]
    R -->|"--session-id"| PI["pi.mjs + pi-extension.mjs<br/>Pi RPC 极简内核"]
    PI -->|"write_external 触发审批"| W["waiting_approval / waiting_input<br/>释放租约跨重启唤醒"]
```

## Windows 快速开始

需要 Node.js 24 或更新版本。在本项目目录执行以下命令，模型登录在 Pi 中完成。

```powershell
npm ci --ignore-scripts
.\node_modules\.bin\pi.cmd
```

在 Pi 输入 `/login` 并完成现有模型账号授权，再退出 Pi。可选用 `$env:PERSONAL_AGENT_MODEL = 'provider/model-id'` 指定模型。已有可用的 Pi JavaScript 入口时，也可以设置 `PERSONAL_AGENT_PI_ENTRY` 为该文件的绝对路径。

如果运行环境限制写入用户目录，在启动 Pi 登录前设置 `$env:PI_CODING_AGENT_DIR = Join-Path (Get-Location) '.state/pi'`。在同一终端启动助理，使两者共用配置。

```powershell
npm run agent -- ask "你好，用一句话介绍你自己"
npm run agent -- remember "周报结构" "按进展、风险、下周计划组织"
```

把 UTF-8 的 `week.md` 放到项目的 `.state/notes`，再执行：

```powershell
# 1) 经典单轮或追问模式
npm run agent -- ask "根据笔记生成周报草稿" --file week.md --session work --id weekly-01
npm run agent -- ask "展开风险部分" --session work
npm run agent -- show weekly-01
npm run agent -- export weekly-01

# 2) 自主工具与审批模式（--tools 开启受控本地工具，--mode plan 仅只读分析）
npm run agent -- ask "检查 notes 目录并整理一份周报草稿" --tools --session work --id auto-01
npm run agent -- ask "评估下周风险，先不要改动任何文件" --tools --mode plan --id plan-01
npm run agent -- steps auto-01
```

## Bot 常驻服务与外部 MCP（如微信）

以 OpenCode 风格的本地 Daemon 运行后台调度器、HTTP REST 与 SSE 实时事件流：

```powershell
# 启动常驻 Bot 服务（默认监听 http://127.0.0.1:4318）
npm run daemon -- --tools

# 如需挂载外部 MCP（例如先通过 Pi 配置好微信 MCP）
.\node_modules\.bin\pi.cmd mcp add wechat -- <你的微信MCP启动命令>
npm run daemon -- --tools --mcp
```

常用 HTTP 接口：
- `POST /tasks`：提交任务（支持 `id`、`session`、`request`、`mode`、`maxSteps`）
- `GET /tasks/:id/events`：SSE 实时流（推送步骤意图、工具结果、审批挂起、最终完成）
- `POST /tasks/:id/approve` / `/reject` / `/reply`：唤醒挂起任务
- `GET /schedules` & `POST /schedules`：查询或注册周期性自主任务

CLI 也可直接操作挂起与定时任务：

```powershell
npm run agent -- approve <任务ID> [--skip-uncertain] [--run]
npm run agent -- reject <任务ID> [--note "原因"] [--continue]
npm run agent -- reply <任务ID> "下周重点跟进接口联调" --run
npm run agent -- schedule daily-digest 86400 "汇总今天的新笔记并写草稿" --session daily
```

## 微信直连（腾讯 iLink 协议）

直接通过手机微信私聊触发受控工具、四层沙箱脚本与人工审批流（如需复用旧账号绑定，可直接复制旧 `.state\wechat-account.json` 到本目录 `.state\`）：

```powershell
# 1. 手机微信扫码登录绑定（生成 .state/wechat-login.png）
npm run wechat-login

# 2. 启动常驻微信监听（默认开启受控工具，可追加 --mcp 启用外部 MCP）
npm run wechat-run
```

微信私聊常用指令：
- 直接发消息，或使用 `[文件:相对路径.md]` 引用授权笔记
- `/files`：列出安全笔记（自动过滤敏感文件名）
- `/mode [plan|auto]`：查看或切换当前微信会话权限模式
- `/approve [任务ID] [--skip-uncertain]` / `/reject [任务ID] [原因]`：微信端确认或拒绝挂起的高风险操作
- `/reply [任务ID] <内容>`：回答 Agent 追问并唤醒续跑
- `/steps <任务ID>` / `/result <任务ID>`：查看步骤轨迹或重新获取结果

## 中断保态、自主护栏与故障恢复

- **四层状态持久化**：`sessions`（绑定 Pi 原生 `--session-dir/--session-id` JSONL 会话）、`tasks`（队列与 `waiting_approval`/`waiting_input` 挂起态）、`task_steps`（步骤级 `tool_intent`/`tool_result`/`checkpoint` 与人工审批日志）、`schedules`（定时触发）。
- **租约回收与隔离**：SQLite WAL 原子领取任务，租约为 15 秒，执行中每 5 秒续租（最多尝试 3 次）；旧 worker 的过期写操作会被 `lease_token` 拒绝。
- **外部副作用防重发**：调用高风险外部工具（如微信发消息）前先落盘 `tool_intent(idempotencyKey)`。若在收到 `tool_result` 前意外崩溃，恢复时**不会盲目重发**，而是自动转入 `waiting_approval`（`uncertain_side_effect`）等待人工确认（可通过 `approve --skip-uncertain` 跳过重发继续后续步骤）。
- **分级权限门（`policy.mjs`）**：`plan` 模式禁止所有写入与外部动作；`auto` 模式自动放行只读与沙箱草稿/记忆写入，对外部 MCP 与未知高风险操作通过 Pi `extension_ui_request` 拦截并挂起为 `waiting_approval`，释放租约且不占用常驻子进程。
- **四层安全沙箱（`sandbox.mjs`）**：
  1. **环境变量与工作目录隔离**：每个会话分配独立沙箱工作区 `.state/sandbox/<pi_session_id>` 作为子进程 `cwd`；子进程仅继承基础系统变量与 `PERSONAL_AGENT_*`/`PI_*`（如需透传额外 API Key 环境变量，通过 `PERSONAL_AGENT_PASSTHROUGH_ENV` 显式声明，逗号分隔）。
  2. **敏感文件黑名单**：`read_note` 与沙箱文件读写自动屏蔽 `.env*`、`*.pem/*.key`、`.git/.ssh/.aws`、`agent.sqlite*` 及含 `secret/credential/password` 的文件。
  3. **Node.js 24 原生 `--permission` 脚本沙箱**：`run_sandbox_script` 通过 `--permission` 限制仅可读写当前会话沙箱与只读 `.state/notes`，禁用 `child_process`/网络及外部文件访问，带 128 MB 内存限制与 5-15 秒超时强杀。
  4. **外发防泄密扫描（DLP）**：所有外部副作用调用（如微信 MCP 发消息）在策略层扫描疑似 API Key/私钥/Bearer Token，命中即硬拦截（`deny`），即使已审批也不放行。
- **文件沙箱与原子导出**：笔记读取限制在 `.state/notes` 下的 UTF-8 `.md`/`.txt`（总计上限 96 KB）；`export` 使用临时文件 + `fsync` + 硬链接导出到 `.state/drafts`，人工修改后拒绝覆盖。

## 验证

```powershell
npm test
```

测试使用本地模拟 Pi RPC 子进程及真实 Node.js 24 `--permission` 沙箱子进程覆盖：租约过期与旧 worker 拒绝、快照复用与重复导出、`plan`/`auto` 权限分级与幂等键、多步中断检查点恢复、外部副作用崩溃防重发、跨重启人工审批唤醒、Daemon HTTP/SSE/定时任务端到端流程，以及进程环境隔离、FS/子进程逃逸拦截和外发 DLP 防泄密（无需模型凭据）。

[Pi RPC 协议](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)
