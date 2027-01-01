# Memoria 架构与系统上下文 (System Context)

本文档是 Memoria 系统的整体业务模型、技术架构、核心概念与演进决策全景，旨在为后续维护、协作开发以及 AI Agent 深入理解代码与领域提供单一真实事实来源（Single Source of Truth）。

---

## 1. 系统定位与核心愿景

**Memoria** 是一个基于 **`@earendil-works/pi-durable` 与单文件 `node:sqlite`** 构建的全栈 TypeScript **本地优先个人知识库与受控运维 AI Agent 平台**。它结合了：
- **单文件 SQLite 混合检索 RAG（向量 + FTS5 BM25）与本地目录 / WebDAV Vault 自动同步**：构建零外部依赖的个人长短期外脑。
- **持久化状态机 Agent 引擎（`pi-durable` Harness）**：支持多模型渠道切换、思考深度（Thinking Level）控制、类 Skill 的渐进式资源激活（默认零实例知情，支持 `@` 直达或自然语言发现确认后在会话内按需解锁知识库与受控主机）、运行中实时插话（`steer`）、自动上下文压缩（Compaction）与按需派生隔离的子智能体任务（Subagent）。
- **安全受控的主机运维与基础设施连接器（Host Connector & Remote Execution）**：基于 `ssh2` 连接池与 HTTP CONNECT / SOCKS5 代理隧道，在三档 `HostSecurityProfile` 安全基线、三级指令风险词法评估、输出凭据与连接标识脱敏以及持久化审批/审计闭环约束下，实现对受控服务器的多项目故障诊断与命令执行。
- **统一双向交互接入层**：
  - **Web SPA**：React 19 + Tailwind 控制台，基于 `pi-durable` 原生快照+增量流（`watchEvents`）实现断线/刷新无缝重连、输入框 `@` 资源选定、按模型请求（推理轮次）分段的「思考与执行过程」统一时序折叠总卡（每个有编号的轮次各占一行标题并可按需单独开合，不再归入较早轮次分组；在途默认只展开当前轮，思考默认预览最新 3 行并可原地展开约 12 行高全文；整次回答结束自动收起，重新打开已结束总卡时所有轮次默认收起，子智能体内部轨迹按同一规则独立编号与开合）与实时跟随最新非空请求文本的运行态主气泡。
  - **QQ 官方 Bot 私聊通道**：基于官方 WebSocket 网关的纯单人私聊（C2C）接入，具备用户白名单、限流熔断、`/new` 会话切换、自然语言资源选定、实时主机审批推送与 Markdown 分片渲染能力。
  - **MCP 主机通道 (`/mcp`)**：面向外部 Coding Agent 的无状态 Streamable HTTP 受控主机网关（见 `ADR-0013`），以可独立吊销的**外部接入凭证**（Bearer 令牌，仅存 SHA-256 单向哈希）鉴权，直接暴露 `list_hosts` / `host_read_log` / `host_exec` 三原语，不经内置对话大模型中转且不签发 `Mcp-Session-Id`，按主机安全画像裁决并对需人工审批的变更操作即时拒绝。

### Web 对话中的插话

用户发送插话后，当前气泡继续在上方生成，正在执行的工具留在原过程卡中更新。插话立即显示在下方，每条各自标注「等待处理」。如果还没有正文或过程卡，用户消息旁会加上「插话」标识。

当一条插话进入模型上下文时，页面移除它的等待提示，收起上一张过程卡，在这条插话下方显示新的过程和正文。刷新页面或切回会话时，页面从会话记录和待处理队列恢复顺序。回答结束后沿用原有的历史展示，中途说明仍可在相应过程卡中查看。

---

## 2. 领域术语表 (Ubiquitous Language)

| 术语 | 英文 / 标识 | 业务定义与系统角色 |
| :--- | :--- | :--- |
| **持久化智能体运行时** | `Harness` (`pi-durable`) | 管理所有会话、模型生成、工具调用任务与状态文档的事务性内核，所有状态变更先落盘 SQLite 再向外广播。 |
| **会话** | `Conversation` | 唯一的对话与任务上下文容器（彻底统一原 `bot` 与 `agentic` 会话），包含不可变消息记录（`Entry`）与关联状态文档（`Document`）。 |
| **渐进式资源激活** | `ProgressiveResourceActivation` | 会话初始对知识库与受控主机保持零实例知情，仅在用户通过 Web `@` 选定或自然语言指名/候选确认后，才将目标资源及对应执行工具增量纳入当前会话作用域。 |
| **会话作用域** | `ConversationScope` (`memoria.scope`) | 会话级持久化配置文档，记录当前会话已渐进激活的知识库集合（`kbIds`）、受控主机集合（`hostIds`）、会话动态授权列表与联网搜索开关（`webSearch`）。 |
| **模型与思考配置** | `AgentConfig` (`pi.agent`) | 会话级模型选择（Provider + Model ID）、思考深度（`thinkingLevel`: `off`/`low`/`medium`/`high`）与启用扩展列表。 |
| **领域扩展** | `Extension` | `pi-durable` 的能力模块化单元（包括发现激活扩展、`KnowledgeExtension`、`HostExtension`、`WebExtension`、`SubagentExtension`），封装工具、动态系统提示词切片（`Section`）与拦截钩子（`Hook`）。 |
| **子智能体委派** | `Subagent` (`delegate_subagent`) | 由当前工具调用任务拥有的隔离子会话（Task-owned Child Conversation），仅继承父会话已激活的资源与执行工具，用于处理多步排障或重度检索并将结论回传主会话。 |
| **插话纠偏** | `steer` | 用户在回答过程中补充或修正当前任务。若工具执行完后还有下一轮推理，智能体可以从该轮起参考补充内容。若当前回答直接结束，插话留到下一次回答处理。 |
| **排队追问** | `followUp` | 用户在回答过程中提前提交下一次提问。智能体等当前回答结束后再处理。 |
| **知识库** | `KnowledgeBase` (`kb`) | 文档逻辑集合，支持 `upload`（手动上传 `.md`/`.txt`/`.pdf`/`.docx`）或 `vault`（绑定外部目录/WebDAV 自动同步）。 |
| **知识库保险库** | `Vault` | 外部存储源绑定实体（Local 目录或 WebDAV），支持定时 SHA-256 增量扫描与自动重索引。 |
| **文档与分块** | `Document` / `Chunk` | 知识库中的具体文件与切分片段，在 SQLite 中同时存储 `Float32Array` 向量 BLOB 与 `FTS5` 中文分词全文索引。 |
| **受控主机** | `Host` | 通过 SSH 接入的受控计算节点，支持安全画像基线、单机执行超时与代理隧道穿透，对 Web 与 QQ 私聊通道一致可用，多项目目录切换由命令内动态完成。 |
| **主机代理连接** | `HostProxy` (`proxy_url`) | 为受管主机建立的出口隧道，支持 `http://`、`https://`、`socks5://`、`socks5h://`（默认远程 DNS 解析），凭据经 AES-256-GCM 加密存储并脱敏回显。 |
| **主机安全画像** | `HostSecurityProfile` | 主机的操作安全授权基线：`observe_only`（只读观测）、`guarded`（标准受控·默认）、`autonomous`（全权自治），直接决定所有会话中对各指令风险等级的默认裁决。 |
| **安全审批流** | `ApprovalFlow` | 命中需确认指令时，按 `(conversation_id, tool_call_id)` 持久化待审批单（支持 Subagent 向根父会话冒泡与 QQ 私聊实时推送），支持仅本次允许、基于动作签名的会话动态授权以及带指导原因拒绝。 |
| **模型渠道** | `ModelProvider` | 统一管理上游模型服务接入端点（OpenAI 兼容 / Anthropic / Gemini）与鉴权凭据的供给单元，可在同一渠道下同时登记 **文本生成模型** 与 **向量嵌入模型** 并供全局按用途独立指派，所有渠道在系统中平等治理并支持在线可视化编辑。 |
| **文本生成模型** | `TextGenerationModel` | 登记在模型渠道下承担对话生成、工具编排与思维链推理的模型条目，自带固有的上下文窗口、最大输出与推理能力规格（未知自定义模型默认 128K / 16K / 开启思考），仅向智能体会话顶栏模型切换与全局默认对话指派开放；未开启思考的模型在全链路上将思考深度钳制为「关」。 |
| **向量嵌入模型** | `EmbeddingModel` | 登记在模型渠道下专供知识库切片与查询向量化的模型条目，与文本生成模型在目录与消费入口上严格隔离，不进入任何对话模型选择列表；全局向量嵌入指派只要指向非空占位的有效模型渠道（含本地免密 Ollama 与内网免密端点）即按统一规范化路径发起真实向量化请求，仅在未配置或上游异常时降级为本地哈希向量并退化为纯全文检索。 |
| **笔记库调度器** | `VaultScheduler` | 位于知识库模块的后台轮询调度器，按全局同步周期自动串行扫描开启了 `auto_sync` 的 Vault 仓库并执行增量 RAG 摄取。 |
| **QQ 私聊网关** | `QQGateway` | 基于腾讯开放平台官方 WebSocket 协议的单人私聊（C2C）异步消息网关，负责心跳、重连、用户白名单策略、`/new` 会话切换与实时主机审批交互。 |
| **MCP 主机通道** | `MCP Host Channel` (`/mcp`) | 面向外部智能体直连受控主机诊断与操作能力的无交互脱敏工具通道，不经由平台内置对话智能体中转，复用统一的主机安全画像、风险定级、脱敏边界与审计记录，并对需人工审批的变更操作即时拒绝。 |
| **外部接入凭证** | `External Access Credential` | 授予外部智能体访问 MCP 主机通道的可独立吊销身份许可，按凭证界定可见的受控主机范围（指定受控主机子集或全部受控主机）并对未授权主机保持零知情，不附加独立于主机安全画像之外的权限上限。 |

---

## 3. 架构分层与核心模块

```
┌────────────────────────────────────────────────────────────────────────┐
│                        外部接入层 (Ingress)                             │
│  React 19 SPA (Vite) │ QQ Bot Gateway (WSS) │ 外部 Coding Agent (MCP)  │
└───────────┬─────────────────────┬────────────────────────┬─────────────┘
            │                     │                        │
┌───────────▼─────────────────────▼────────────────────────▼─────────────┐
│                   TypeScript 服务端路由与流适配层                       │
│    /api/conversations (watchEvents SSE · submit · steer · abort)       │
│    /api/knowledge-bases · /api/hosts · /api/settings · /api/logs       │
│    /mcp (无状态 MCP 主机通道 · Bearer 外部接入凭证 · 三原语直通)       │
└───────────────────┬───────────────────────────────────────┬────────────┘
                    │                                       │
┌───────────────────▼───────────────────────────────────────▼────────────┐
│                 业务与智能体核心引擎 (Node.js >= 22.19)                 │
│  ┌─────────────────────────────────┐  ┌─────────────────────────────┐  │
│  │  pi-durable Harness & Extensions│  │  SQLite Hybrid RAG Engine   │  │
│  │  - Conversation & Scope Docs    │  │  - unpdf / mammoth / Chunker│  │
│  │  - KB / Host / Web Extensions   │  │  - Float32 Vector Cosine    │  │
│  │  - Task-owned Subagent Tool     │  │  - SQLite FTS5 + Segmenter  │  │
│  │  - Auto Compaction & Truncation │  │  - RRF Hybrid Fusion        │  │
│  └────────────────┬────────────────┘  └──────────────┬──────────────┘  │
│                   │                                  │                 │
│  ┌────────────────▼────────────────┐  ┌──────────────▼──────────────┐  │
│  │  SSH Host Connector (ssh2)      │  │  Vault Syncer               │  │
│  │  - Connection Pool & Proxy      │  │  - Local / WebDAV Scanner   │  │
│  │  - CommandGuard & Approval Flow │  │  - SHA-256 Incremental Sync │  │
│  └─────────────────────────────────┘  └─────────────────────────────┘  │
└───────────────────────────────────────┬────────────────────────────────┘
                                        │
┌───────────────────────────────────────▼────────────────────────────────┐
│                    单文件持久化层 (node:sqlite WAL)                     │
│  memoria.db:                                                           │
│  - pi-durable 事务表 (conversations, entries, tasks, docs, usage)      │
│  - 业务与检索表 (kbs, docs, chunks, chunks_fts, vaults, hosts,          │
│                  host_approvals, host_audit_logs, logs)                │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 4. 关键架构决策记录 (ADR 索引)

- **[ADR-0003](adr/0003-agent-tool-matrix-and-web-agent.md)**: 确立知识库（`kb_search`/`kb_read`）、受控主机（`host_exec`/`host_read_log`）与联网搜索（`web_search`/`web_fetch` + Local-First 开关）三大核心工具集。
- **[ADR-0004](adr/0004-agent-configuration-modularization.md)**: 系统设置采用水平分段 Tab、URL 深链接、Keep-Alive 保活挂载与差量提交（Differential Payloads）。
- **[ADR-0005](adr/0005-deep-host-execution-and-pipeline-pruning.md)**: 主机命令安全校验（`CommandGuard`）、审批生命周期与一次性授权下沉为内聚深模块。
- **[ADR-0006](adr/0006-host-proxy-tunneling.md)**: 受控主机支持 `proxy_url`（HTTP CONNECT 与 SOCKS5 远程 DNS 解析）、凭据强加密与分层连通性诊断。
- **[ADR-0007](adr/0007-pi-durable-typescript-rewrite.md)**: 全面重构为基于 `@earendil-works/pi-durable@1.1.0` 与单文件 `node:sqlite` 的全栈 TypeScript 架构；砍掉冗余 `Chat`/`Bots` 模块，统一为单主 Agent + 会话级作用域开关 + 按需 Subagent；向量与 BM25 检索收敛至单文件 SQLite（`Float32Array` BLOB + `FTS5`）。
- **[ADR-0008](adr/0008-settings-orthogonality-and-provider-unification.md)**: 系统全局设置职责正交化（拆分独立向量嵌入、对话渠道与外部鉴权凭据）；多模型渠道平等化与在线编辑能力；Vault 笔记库同步管理收敛至知识库页面并补齐后台串行定时轮询器。
- **[ADR-0009](adr/0009-host-security-profiles-and-ceiling-governance.md)**: 建立主机权限上限（Ceiling）、词法级命令拆解、动作签名动态授权、输出凭据脱敏、持久化审批与审计日志闭环；同步将 QQ 通道彻底收敛为纯单人私聊（C2C）（其中 4×5 矩阵与单机路径/规则已被 ADR-0010 取代，`/v1` 通道、单机通道暴露与会话权限收紧已被 ADR-0012 下线）。
- **[ADR-0010](adr/0010-host-security-policy-simplification.md)**: 面向多项目 VPS 真实运维场景移除 `default_cwd`、`writable_paths`、单机 `sensitive_paths`、单机 `custom_rules` 与全局敏感路径清单，将安全模型收敛为阶梯式「3 档主机安全画像（`只读观测` / `标准受控` / `全权自治`）× 3 级指令风险（`只读查询` / `变更操作` / `红线禁令`）」矩阵，并扩充会话动态授权的动作签名覆盖面。
- **[ADR-0011](adr/0011-host-endpoint-redaction.md)**: 在不区分模型渠道信任度、不影响排障便利性与其他模块的前提下，剥离 `controlled_hosts` 系统提示词中的 `username@host:port`，并对主机工具回显与连接异常中命中的 `hosts` 已登记主机地址（`[HOST:<主机别名>]`）及代理节点（`[REDACTED_PROXY]`）实施确定性单向脱敏。
- **[ADR-0012](adr/0012-progressive-resource-activation-and-channel-pruning.md)** *(资源编排与通道收敛)*: 将知识库与受控主机切换为类 Skill 的会话级「渐进式资源激活」（初始零实例预注 + 主会话按需发现激活工具 + Web `@` 直达 + 未明确点名时严格确认），移除会话前置勾选栏、常驻胶囊与会话权限收紧；同步下线 `/v1` 兼容接口、`external_api_token`、外部 API 调用日志与主机 `allowed_channels` 配置，QQ 私聊不再默认自动挂载资源并补充 `/new` 会话切换口令（外部受控主机接入需求已由 ADR-0013 以无状态 `/mcp` 通道独立承接，内部会话的渐进激活边界不变）。
- **[ADR-0013](adr/0013-stateless-mcp-host-channel.md)** *(最新外部接入通道)*: 新增无状态 Streamable HTTP MCP 主机通道（`/mcp`）与 SHA-256 单向哈希存储的多外部接入凭证（默认「指定受控主机子集」与显式「全部受控主机」两档可见范围，不附加额外权限上限），直接暴露 `list_hosts` / `host_read_log` / `host_exec` 三原语且不经内置大模型中转，100% 复用词法风险评估、3×3 主机安全画像（`标准受控` 主机的 `ask` 变更操作 0 等待即时拒绝，仅 `全权自治` 主机放行变更）、双层脱敏与主机操作审计记录（`mcp` 通道）；内部 Web 与 QQ 私聊会话继续保留 `activate_host` 渐进激活与子智能体隔离边界。
- **[ADR-0014](adr/0014-model-role-segregation-and-capacity-governance.md)** *(模型角色与容量治理)*: 在统一模型渠道「端点与密钥只配一次」底座上局部演进 ADR-0008：渠道内模型条目分流为文本生成模型与向量嵌入模型双角色（远端拉取按命名特征自动预分流、已录入模型一键互转、历史未分类模型无感归一化），对话引擎注册、会话顶栏模型切换与全局对话/嵌入指派严格角色隔离；上下文窗口、最大输出 Token 与思考支持作为文本生成模型固有规格维护（未知自定义对话模型默认 128K / 16K / 开启思考，解除原 8192 硬编码对高档思考预算的锁死，编辑渠道保留既有自定义规格，未开启思考者全链路钳制为「关」）；补齐全局嵌入渠道指派持久化并放行本地免密与内网免密嵌入端点按统一 `/v1` 规范化路径发起真实向量化请求。
- **[ADR-0015](adr/0015-automatic-context-compaction.md)** *(自动上下文压缩)*: 会话上下文逼近模型窗口时自动切分早期历史并生成摘要，按模型最大输出预留回答空间，摘要与后台/阻塞压缩状态可观测。
- **[ADR-0016](adr/0016-tool-result-offloading.md)** *(工具结果卸载与按需回读)*: 单条（普通 100,000 / 主机 8,000 字符）与整轮（200,000 字符）超限时把可安全展示的全文单独落盘，模型先看到首尾预览与回读途径，再用受限的 `read_tool_result` 按行或行内续读取回；主机输出先凭据与连接标识脱敏再进入预算、文件、预览、会话与审计；删除、回退与重启同步撤销引用并异步回收无引用文件，完整备份需同时覆盖 SQLite 与结果目录。
