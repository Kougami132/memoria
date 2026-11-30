# ADR 0010: 主机安全策略减负与 3×3 阶梯裁决矩阵收敛

## Status

Accepted (Partially supersedes [ADR-0009](0009-host-security-profiles-and-ceiling-governance.md))

## Context

在 [ADR-0009](0009-host-security-profiles-and-ceiling-governance.md) 落地后，受控主机的安全控制虽然补齐了词法拆解、审批冒泡与审计闭环，但在实际面向「已拥有服务器权限的运维人员管理多项目 VPS」这一核心场景时，暴露出明显的配置冗余与过度防御摩擦：

1. **单机路径与规则配置违背多项目运维现实**：一台 VPS 通常同时运行多个服务与项目目录，要求用户在添加主机时配置单一的 `default_cwd`（默认工作目录）与 `writable_paths`（允许常规写入目录）既不符合多项目排障习惯，也显著拉高了接入新主机的维护复杂度；同理，单机 `sensitive_paths` 与单机 `custom_rules` 在已有全局红线与会话级动态授权的前提下几乎无人逐机维护。
2. **颗粒度过碎与最高档位自我矛盾**：原「常规运维 (`operate`)」与「系统变更 (`mutate`)」的区分强依赖逐机维护 `writable_paths`；而最高档位 `autonomous` 既允许免批修改任意文件与执行脚本，却又对读取 `.env` 等文件强制弹窗（防理论上的提示词注入），在已有 `redactHostOutput` 输出凭据自动脱敏兜底的情况下徒增日常查障阻力。此外，全站风险与档位命名在文档、设置页与审计徽章之间存在多套同义词分裂（如画像与风险同叫「只读观测」、`沙箱自治` 带有容器隔离误导）。

## Decision

我们决定在完整保留词法命令拆解、Ceiling 上限钳制、会话动态授权、输出凭据自动脱敏、多通道暴露与持久化审批/审计闭环的基础上，对主机安全策略模型实施系统性减负：

1. **收敛为阶梯式「3 档主机安全画像 × 3 级指令风险」矩阵**：
   - **主机安全画像 (`HostSecurityProfile`)** 收敛为三档：`observe_only`（只读观测）、`guarded`（标准受控 · 默认）、`autonomous`（全权自治，原「沙箱自治」更名）；存量 `ops_trusted` 自动向安全侧降级归一化为 `guarded`。
   - **指令风险等级 (`OperationRiskTier`)** 收敛为三级：`observe`（只读查询）、`mutate`（变更操作，合并原 `operate` 与 `mutate`）、`forbidden`（红线禁令）；彻底移除 `sensitive_read` 等级，历史记录中 `sensitive_read -> observe`、`operate -> mutate`。
   - **3×3 默认裁决矩阵**：

| 主机安全画像 \ 指令风险等级 | 只读查询 (`observe`) | 变更操作 (`mutate`) | 红线禁令 (`forbidden`) |
| :--- | :---: | :---: | :---: |
| **只读观测 (`observe_only`)** | `allow` | `deny` | `deny` |
| **标准受控 (`guarded` · 默认)** | `allow` | `ask` | `deny` |
| **全权自治 (`autonomous`)** | `allow` | `allow` | `deny` |

2. **彻底移除单机目录/规则负担与全局敏感路径清单**：
   - 从主机领域模型、前端表单与列表卡片、Agent 系统提示词及安全评估引擎中彻底移除 `default_cwd`、`writable_paths`、单机 `sensitive_paths`、单机 `custom_rules` 以及审批单的 `crosses_writable_boundary` 概念（SQLite 物理历史列保留默认值，避免破坏性重建表）。
   - SSH 命令直接在登录用户的默认家目录执行，多项目目录切换完全交由 Agent 在命令串内以 `cd <项目目录> && ...` 动态完成。
   - 从「系统设置 -> 主机运维」移除 `host_sensitive_paths`（全局敏感路径守卫清单），页面主标题收口为「主机安全策略」，仅聚焦展示 **3×3 裁决矩阵说明** 与 **全局红线正则黑名单 (`host_dangerous_patterns`)**；凭据防外泄统一由输出层 `redactHostOutput` 自动掩码（PEM 私钥块、密码/密钥键值对、URI 密码与 Bearer Token）承担。

3. **扩充会话动态授权的动作签名覆盖面**：
   - 在 `guarded` 默认画像下，通过扩充 `extractActionSignature` 消除多项目常规运维的重复审批疲劳：在原有 `systemctl`、`docker`/`docker compose`、`pm2`、`kubectl`、`git`、`service` 及固定脚本路径基础上，新增支持 `supervisorctl`、`nginx -s`、`caddy`、`apt`/`apt-get`/`dnf`/`yum`/`apk`、`npm`/`pnpm`/`yarn`、`mkdir`、`cp`、`rsync`、`tar` 的二级动作签名。
   - 对高破坏半径或任意写入/执行原语（`rm`、`rmdir`、`mv`、`chmod`、`chown`、`kill`、`pkill`、`killall`、`dd`、`sed -i`、写重定向 `>`/`tee`、`sh`/`bash`/`python`/`node`/`eval`、`curl`/`wget`）继续严格禁止生成宽泛通配签名，确保每次均经单条确认。

## Consequences

- **正向收益**：
  - 接入新 VPS 回归「填 SSH 凭据 + 3 选 1 安全画像」的极简体验，天然适配单机多项目运维，零目录与规则维护负担。
  - 3×3 阶梯矩阵消除轴重名与概念冗余，`全权自治` 真正实现除防自毁红线外的一站式免批排障，`标准受控` 则依托扩展后的动作签名兼顾安全与流畅度。
  - 清理数百行脆弱的静态路径通配与边界逃逸判定代码，模块更深、可理解性显著提升。
- **权衡与约束**：
  - 移除静态敏感路径读取拦截后，在 `observe_only` 与 `guarded` 画像下读取配置文件不再触发前置审批；对于未命中 `redactHostOutput` 高置信度命名规则的自定义明文机密，管理员需按主机信任程度合理控制通道暴露（如默认关闭外部 `/v1` API 通道）。
