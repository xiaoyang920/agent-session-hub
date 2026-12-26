# Agent Session Hub

**跨 AI 编程助手的本地统一工作台与会话中枢** — 在一个统一时间线里浏览、直连、切换并接力 **Codex**、**Antigravity**、**Claude Code**、**Gemini CLI** 与 **Cursor** 会话，复用官方客户端与订阅额度，无需反代或手工复制粘贴。

基于 Electron + React + TypeScript 构建，所有会话解析、同步与归档完全在本地运行。

---

## 核心能力

| 能力 | 说明 |
|---|---|
| **App 直连（默认）** | 在 Hub 统一输入框中一键切换 **Codex App** 或 **Antigravity App**，消息直接投递到目标原生会话，回复实时汇总回统一时间线，不自动抢占/跳转窗口 |
| **静默钩子上下文互通** | 配对后由用户级 Hooks 在下次提问时自动静默注入对端增量摘录（不插模拟气泡、不额外请求模型、不改写对方原会话文件） |
| **额度耗尽断点接力** | 任一端中途触发限额、失败或中止时，自动捕获原任务、公开进度、工具摘要、写入文件、测试退出码与 Git 现场，一键切给另一端说「继续」无缝接手 |
| **模型选择** | Antigravity 直连支持直接在 Hub 下拉选择本机模型与思考等级（`agy models` + 别名）；Codex 可一键打开原生会话切换模型并实时回显记录模型名 |
| **原生风格统一时间线** | 同轮聚合 Agent 标识与模型、连续工具合并展示（可展开详情）、按时间线归并公开进度与原生任务清单 |
| **窗口内直聊（CLI）+ 执行记录** | 支持直接调用官方 `codex` / `agy` CLI 续聊，发即落盘、流式保存完整 `traces/*.jsonl` 执行日志、支持固定约束与中断现场恢复 |
| **多 Agent 汇入 & 接力导出** | 只读跟进同项目 **Claude Code / Gemini CLI** 会话；支持一次性 **原生副本** 合并导入、**智能/高保真接力包**、本机双端侧栏及 **通用 MCP Server** |

---

## 快速开始

### 环境要求
- Node.js 20+ 与 npm
- 本机已安装并登录至少一个支持的 Agent（App 直连目前在 macOS 上完整验证，Codex 需支持 `queue` 命令）

### 安装与启动

```bash
git clone https://github.com/xiaoyang920/agent-session-hub.git
cd agent-session-hub
npm ci
npm start
```

### 3 步开启 Codex ↔ Antigravity 互通

1. **准备会话**：在 Codex 和 Antigravity 中打开**同一项目目录**，两边各有一条已有对话。
2. **配对并安装钩子**：在 Hub 打开任一会话，点击顶部 **「App 互通」** → 选定两端会话 → 点击 **「配对并安装钩子」**。
   - 按提示在 Codex 设置 → Hooks 中授权指向 `~/.agent-session-hub/bridge/native-hook.js` 的命令；
   - 首次配对后重启一次 Antigravity 使 PreInvocation 钩子生效。
3. **开启 App 直连发送**：回到统一会话，底部默认即为 **「App 直连」**。
   - 首次直连 Antigravity 时点击 **「安装直连组件」**，并在 Antigravity → Automations 中启用 **Session Hub Direct**；
   - 状态显示「可投递 / 已连接」后，即可在 Hub 底部自由切换目标 Agent 发送消息。

---

## 主要工作流

### 1. App 直连与模型选择
- **Codex**：通过官方 `codex queue` 向配对的原会话投递消息。Hub 停留在当前窗口后台等待并回读回复；若会话尚未加载，可随时点击「打开会话 ↗」手动查看，或点击「切换模型 ↗」在 Codex 中更换模型。
- **Antigravity**：通过官方 Sidecar（`Session Hub Direct`）调用 `agentapi send-message --as-user` 向配对原会话投递消息。可在输入框工具栏直接下拉选择模型（通过 `agy models` 查询并缓存 5 分钟，亦支持 `pro` / `flash` / `flash_lite` 别名，默认「跟随 App」）。
- **执行状态**：打开配对的统一会话，聊天区会在原生 App 写出进度后显示当前 Agent、操作和耗时。点击进度下的工具统计，可查看命令、文件及已返回的退出码或输出片段。新增工具和晚到的结果会在原位置更新。仅收到请求时显示「已收到 · 等待进度」。90 秒没有新日志时会提示核对原生 App，普通进度在 5 分钟后收起。日志静默不代表任务已停止。原生界面临时生成但未写入日志的标题可能无法显示。
- **等待确认**：命令请求在沙盒外运行且 6 秒没有返回时，Hub 会显示「可能需要确认」。普通命令等待 15 秒后会展开命令预览。原生工具明确提问时，会直接显示问题和可用选项。点击卡片里的「打开」回到原生 App 处理。Hub 不代替你审批、提交答案或重发消息。命令预览会截短并遮盖部分敏感信息，请在原生 App 核对完整命令。问题和可能需要确认的提示在 30 分钟没有新记录后收起。
- **固定约束**：点击输入框上方 **「约束」** 按钮可固定项目目标与红线规则，随每次发送自动携带，避免长会话压缩遗忘。

### 2. 静默钩子同步与断点接力
- **静默增量同步**：
  - Codex 使用 `UserPromptSubmit` 钩子，Antigravity 使用 `PreInvocation` 钩子（同轮仅在首个调用注入，不重复干扰工具循环）。
  - 正常切换时，只同步上次读取位置之后的对话摘录和执行摘要。首次配对会附上最近任务的摘要。摘要优先保留写入涉及的文件、测试命令与退出码、失败操作和最新任务清单，再补充公开进度、去重后的读文件和搜索记录。正常摘要的字符预算随工作量变化，约 500～1500 字，中断时适当放宽。不会为生成摘要调用模型。
  - 有新增工具或进度时，钩子将可获取的详情按批写到本机 `~/.agent-session-hub/threads/<id>/traces/native-<agent>-<批次>.jsonl`，可在「App 互通」点击「定位最近执行记录」。默认仅随摘要提供本机路径。接手的 Agent 需有文件读取权限，主动读取后内容可能进入该模型的上下文。请勿分享包含敏感信息的记录。
  - 工具信息取决于原生 App 写入的公开日志。没有退出码时不推断成功，写入操作也不等于文件已修改。断开配对会保留本机执行记录。
  - 顶栏与「App 互通」弹窗会实时显示双向状态（`已同步` / `待传入 N 条` / `异常`）。每份执行摘要计为一条。「待传入」表示对端已有新增记录，将在你下次向本端发消息时自动静默传入，不会主动消耗额度。
- **额度用完 / 中断后无缝接手**：
  1. 直连任务遇到限额、失败或中止事件时，Hub 自动保存断点并解除等待（若原生 App 未写结束事件，也可点「保存断点并停止等待」手动保留现场）。
  2. 点击 **「查看断点」** 可核对原任务、公开进度、错误摘要、写入文件、测试退出码和 Git 工作区状态。
  3. 点击 **「切到 Antigravity / Codex 继续」** 并发送，配对钩子会在下一次请求中一次性附上断点摘要，接手完成后自动清除断点。

### 3. 窗口内直聊（CLI）与执行记录
在输入框底部将交互方式切到 **「窗口内直聊（CLI）」** 即可直接驱动本机 `codex` / `agy` CLI：
- **防丢消息**：发送前立即写入 `thread.json`，流式进度、工具入参/输出和错误实时追加到 `~/.agent-session-hub/threads/<id>/traces/<runId>.jsonl`。
- **可追溯执行记录**：点击回复上的 **「查看执行记录」** 可直接预览完整工具日志；中途停止或进程异常退出会保留现场，换端时自动传递紧凑摘要与 trace 文件路径。

### 4. 更多来源、双端侧栏、原生副本与 MCP
- **只读关联更多会话**：在统一会话顶部打开「App 互通 / 会话来源」→ 展开「更多会话来源」，可只读汇入同项目的 **Claude Code** 与 **Gemini CLI** 会话。
- **双端记录侧栏**：配对弹窗提供本机只读地址 `http://127.0.0.1:47361/#<配对 ID>`，可在两个 App 内置浏览器侧栏打开实时查看合并时间线。
- **原生副本（macOS）**：点击顶部 **「原生副本」** 可将单条或双端文字问答按时间线合并生成一份独立的原生会话快照（写入 Antigravity 副本前需先完全退出 Antigravity，原会话不会被修改）。
- **单次接力包**：在原生会话底部支持 `smart`（智能接力）、`active-context`（轻量）、`full-history`（高保真分卷归档）与 `recent-turns`（最近 N 轮），发送前可预览完整内容。
- **通用 MCP Server**：点击侧栏底部 **「通用 MCP 接入任意 Agent」** 复制配置，可让 Cursor、Windsurf、Cline 等任意支持 MCP 的客户端直接检索并拉取跨端会话接力包。

---

## 架构概览

```text
任意来源 Agent ──(Adapter Reader)──▶ Canonical Session IR (v1.0)
                                              │
         ┌────────────────────────────────────┼────────────────────────────────────┐
         ▼                                    ▼                                    ▼
   Electron 桌面工作台                   App 直连 + 静默钩子                    导出与开放接口
  (React + TypeScript)          (codex queue / AG Sidecar / Hooks)       (接力包 / 原生副本 / MCP)
         │                                    │
         ▼                                    ▼
  统一时间线 & 执行记录                中断断点接力 (Checkpoint)
 (~/.agent-session-hub/threads)      (~/.agent-session-hub/bridge)
```

### 目录结构

```text
src/
├── core/
│   ├── adapters/           # 各 Agent 读写适配器（codex / antigravity / claude / gemini-cli / cursor）
│   ├── app-bridge.ts       # 配对管理、用户级 Hooks 注册与状态检测
│   ├── app-direct.ts       # App 直连投递（codex queue & Antigravity Sidecar）与模型列表
│   ├── app-sidecar.ts      # Antigravity Session Hub Direct 本地 Sidecar 脚本
│   ├── direct-checkpoint.ts# App 直连中断/限额断点提取与摘要构建
│   ├── native-activity.ts  # 双端工具事件关联、执行摘要与本机记录
│   ├── native-hook.ts      # 独立运行的本地静默钩子脚本（Hub 关闭后仍可工作）
│   ├── shared-chats.ts     # 统一会话持久化、跨源时间线归并、直聊与直连调度
│   ├── chat-runner.ts      # 官方 CLI 非交互流式执行器（codex / agy）
│   ├── execution-trace.ts  # CLI 执行记录（traces/*.jsonl）与 Git 事实采集
│   ├── history-panel.ts    # 本机只读双端记录 HTTP 服务（127.0.0.1:47361）
│   ├── native-copy.ts      # 一次性原生会话副本合并与写入
│   └── registry.ts         # 会话索引与统一调度中枢
├── main/                   # Electron 主进程与 Preload IPC 桥
├── mcp/                    # 通用 MCP Server 入口
├── renderer/               # React 前端（工作台、统一时间线、配对与直连组件）
└── shared/                 # Canonical IR、共享类型、侧栏树与接力引擎
```

### 已内置适配器

| Agent | 读取来源 | 续聊 / 接入方式 |
|---|---|---|
| **OpenAI Codex** | `~/.codex/sessions/**/*.jsonl(.zst)` | App 直连（`codex queue`）、静默钩子、CLI 直聊、原生副本、单次接力 |
| **Google Antigravity** | `~/.gemini/antigravity/brain/*/transcript.jsonl` | App 直连（Sidecar + 选模）、静默钩子、CLI 直聊、原生副本、单次接力 |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` | 统一会话只读跟进、单次接力（生成原生 JSONL + `claude --resume`） |
| **Gemini CLI** | `~/.gemini/tmp/**/chats/*.json` | 统一会话只读跟进、单次接力（`gemini -i`） |
| **Cursor** | 跨平台 `workspaceStorage` | 浏览、单次接力与通用 MCP 拉取 |

新增其他 Agent 只需实现 `src/core/adapters/base.ts` 的 `AgentAdapter` 接口并在 `src/core/registry.ts` 注册即可。

---

## 数据位置与安全说明

- **本地存储**：所有统一会话、执行日志、接力归档、原生副本备份与钩子状态均保存在 `~/.agent-session-hub/`，不会上传至第三方中转服务。
- **钩子与配置备份**：首次配对合并写入 `~/.codex/hooks.json` 和 `~/.gemini/config/hooks.json` 前会自动备份原文件为 `*.before-session-hub`；断开最后一组配对时自动清理 Hub 钩子。
- **脱敏与边界**：摘录、断点与执行记录会尽力遮蔽常见密钥格式，但对话正文和代码片段仍可能包含项目敏感信息；请仅配对允许双方模型服务处理的项目。模型私有思考链与未公开的客户端内部状态无法跨模型迁移。

---

## 常用开发命令

```bash
# 运行全部自动化测试
npm test

# 构建前端（Vite）与 Electron 主进程（TypeScript）
npm run build

# 构建并启动桌面端
npm start

# 打包 macOS 可运行 .app
npm run pack:mac

# 打包 macOS .dmg 安装包
npm run dist:mac

# 打包 Windows 安装包（需在 Windows 上执行）
npm run dist:win
```
