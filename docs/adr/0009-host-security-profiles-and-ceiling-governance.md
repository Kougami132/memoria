# ADR 0009: 受控主机安全画像、语义风险矩阵、权限上限治理与 QQ 通道私聊收敛

## Status

Accepted (Partially superseded by [ADR-0010](0010-host-security-policy-simplification.md): 4×5 matrix, sensitive path guard, per-host directory boundaries, and per-host custom rules simplified to a zero-path-config 3×3 matrix)

## Context

在早期版本（ADR-0003、ADR-0005、ADR-0007）中，受控主机的操作安全控制仅采用粗略的三级静态枚举（`read_only` / `ask_confirmation` / `unrestricted`）配合简单字符串前缀匹配（`SAFE_COMMAND_PREFIXES`）与内存态 `HostApprovalManager`，同时保留了历史遗留的 `safe_mode` 布尔列。随着全栈架构与多通道接入落地，该粗糙模型在六个维度暴露出系统性缺陷：

1. **命令语法与文件读取旁路**：按 `/[|;&]/` 切分前缀无法识别重定向（`>`）、命令替换（`$()`）、包装执行（`env <cmd>`）及白名单命令的破坏性参数（如 `sed -i`、`find -delete`、`service stop`、`ip link set down`、`curl -X POST`）；且 `host_read_log` 完全绕过安全守卫，可读取 `/etc/shadow`、`~/.ssh/id_rsa`、`.env` 等机密文件；`env` 等输出亦会将主机密钥明文送入外部大模型上下文。
2. **颗粒度断层与审批疲劳**：在“每条非白名单命令逐一点确认”与“除毁灭黑名单外全自动放行”之间缺乏运维中间态，且不支持会话内同类动作免重复审批或带指导原因拒绝。
3. **跨层级越权风险**：`ConversationScope` 中的会话级设置可反向突破主机管理台设定的只读限制（将 `read_only` 主机提权至 `unrestricted`），且对话界面缺乏可视化的状态与收紧入口。
4. **多通道与子会话死锁**：`/v1/chat/completions` 与 QQ 通道默认自动挂载全部主机；Subagent（`delegate_subagent`）子会话触发审批时无法向父会话冒泡；QQ 挂起审批时不主动推送通知；`/v1` 无交互通道触发审批时静默挂死 300 秒。此外，QQ 群聊（Group）多人共享场景与本项目“个人知识库与受控运维平台”的私密定位天然冲突。
5. **运行时与审计缺位**：缺乏非交互阻塞指令（裸 `top`/`less`/`ping`）拦截、SSH 流式内存硬上限、进程重启后的挂起审批续接以及持久化的主机安全审计表。

## Decision

> _Updates host safety & channel contracts in ADR-0003, ADR-0005, and ADR-0007._

我们决定将受控主机安全控制升级为 **「预设安全画像（Ceiling）× 五级语义风险矩阵 × 多通道闭环治理」** 架构，并将 QQ 通道彻底收敛为纯单人私聊（C2C）：

### 1. 四档「主机安全画像 (`HostSecurityProfile`)」× 五级「指令风险等级 (`OperationRiskTier`)」
废弃冗余列 `safe_mode` 与旧版三枚举，平滑迁移历史数据（`read_only -> observe_only`，`ask_confirmation -> guarded`，`unrestricted -> autonomous`），确立如下默认裁决矩阵：

| 指令风险等级 \ 主机安全画像 | `observe_only`（只读观测） | `guarded`（标准受控 · 默认） | `ops_trusted`（运维免批） | `autonomous`（沙箱自治） |
| :--- | :---: | :---: | :---: | :---: |
| **1. 只读观测 (`Observe`)** | `allow` | `allow` | `allow` | `allow` |
| **2. 敏感读取 (`SensitiveRead`)** | `deny` | `ask` | `ask` | `ask` |
| **3. 常规运维 (`Operate`)** | `deny` | `ask` | `allow` | `allow` |
| **4. 系统变更 (`Mutate`)** | `deny` | `ask` | `ask` | `allow` |
| **5. 红线禁令 (`Forbidden`)** | `deny` | `deny` | `deny` | `deny` |

- 即便在 `autonomous` 画像下，`SensitiveRead` 默认仍要求人工确认，防止提示词注入静默窃取凭据。
- 支持可选的**单机自定义安全规则**（前缀/通配符三态规则），固定裁决优先级为：**① 全局红线禁令（最高，含宿主机关机/重启，任何单机规则与人工审批不可突破） → ② 单机自定义规则（`deny > ask > allow`） → ③ 主机安全画像默认矩阵**。

### 2. 主机策略作为不可突破上限（Ceiling）与会话权限收紧
- 主机管理台配置的 `HostSecurityProfile` 是该主机的**最高权限上限**。
- 会话作用域（`ConversationScope`）仅支持**会话权限收紧（Attenuation）**，严禁向上提权；Web 对话挂载栏实时透出每台主机的有效画像、一键降权开关及已生效的动态授权列表。

### 3. 命令词法拆解、路径双维守卫与输出凭据脱敏
- **统一入口**：`host_exec` 与 `host_read_log` 共享同一安全评估与路径守卫引擎。
- **词法级复合分析**：完整拆解管道、逻辑连接符、子 Shell、命令替换及写重定向，取所有子段最高风险等级；剥离透明前缀，对非切号 `sudo` 透传内层定级并施加非交互保护（防密码输入挂死）；递归拆解 `sh/bash -c`，将 `python -c`、`eval`、`curl | sh` 等不透明动态执行统一归入 `Mutate`。
- **路径分界与敏感守卫**：主机开放 `default_cwd` 与 `writable_paths`（默认含 `/tmp`），规范化后落在范围内的常规写操作定级为 `Operate`，跨出范围写系统路径定级为 `Mutate`；内置覆盖 `/etc/shadow`、`~/.ssh/*`、`*.pem/*.key`、`.env*`、`/proc/*/environ` 等敏感路径及全量环境变量转储（`env`/`printenv`）的 `SensitiveRead` 守卫。
- **输出脱敏与提示词感知**：`HostManager` 对返回输出自动掩码 PEM 私钥与高置信度密钥键值对（`[REDACTED]`），并在 `HostExtension` 系统提示词中向模型注入有效画像、工作目录、通道交互属性与非交互命令规范。

### 4. 动作签名动态授权与带原因拒绝纠偏
- 交互审批升级为三态操作：**仅允许本次**、**本会话允许同类指令（基于 `主程序 + 子动作` 动作签名，对 `rm`/`kill` 等高危原语禁止宽泛通配，绑定当前会话与主机，降权或重置即清空）**、**拒绝并附指导说明（回传给模型引导调整排障方案）**。

### 5. 多通道暴露边界、Subagent 冒泡与 QQ 通道纯私聊（C2C）收敛
- **全系统下线 QQ 群聊**：移除 QQBot 前后端、网关事件订阅与配置中的全部群聊逻辑，QQ 通道纯粹服务于个人私聊（C2C）。
- **三通道独立暴露**：每台主机独立配置允许接入的通道——`Web 控制台`（默认开）、`QQ 私聊`（默认开）、`外部 /v1 API`（默认关，不再全量自动挂载主机）。
- **全链路审批与无头降级**：`delegate_subagent` 触发的审批向上冒泡绑定至根父会话；QQ 私聊在挂起瞬间主动推送待审批指令详情与口令说明；`/v1` 等无交互通道遇到任何 `ask` 裁决时 **0 等待立即 Fail-Closed 拦截**，绝不挂起阻塞。

### 6. SSH 运行时护栏、持久化审批续接与安全审计
- 拦截裸 `top`/`less`/`vim`/`tail -f`/无限 `ping` 等交互阻塞指令并给出批处理改写提示；在 `ssh2` 流接收层实施字节硬上限防内存溢出，支持单机配置执行超时（默认 30s）。
- 审批单按 `(conversation_id, tool_call_id)` 落库 SQLite 并携带过期时间，进程有效期内热重启无缝续接原审批单，超时自动结单。
- 新增 SQLite `host_audit_logs` 表（带滚动容量上限），并在 Web「日志与监控」页新增第 4 个 **`主机审计`** 面板，与主机管理卡片双向联动。

## Consequences

- **正向收益**：
  - 堵死了只读白名单穿透、`host_read_log` 任意读机密、环境变量外泄与会话越权提权四大安全漏洞。
  - 兼顾了日常一键选档位的极简配置与高频排障免重复点确认（`ops_trusted` + 动作签名动态授权）的流畅体验。
  - 彻底消除了 `/v1` 300 秒假死、QQ 盲等超时与 Subagent 吞没审批的跨通道断层，并通过移除不合场景的 QQ 群聊大幅精简网关与权限复杂度。
- **权衡与约束**：
  - 词法静态分析与 `writable_paths` 属于主机连接器侧的语义防护而非远端内核沙箱，对不可静态解析的脚本统一按 `Mutate` 保守升级为人工审批或拦截。
