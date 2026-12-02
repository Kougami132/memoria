# ADR 0012: 类 Skill 渐进式资源激活与外部通道/策略减负

- **Status**: Accepted (Partially supersedes [ADR-0002](0002-unified-turn-orchestrator.md), [ADR-0007](0007-pi-durable-typescript-rewrite.md), [ADR-0008](0008-settings-orthogonality-and-provider-unification.md), [ADR-0009](0009-host-security-profiles-and-ceiling-governance.md), and [ADR-0010](0010-host-security-policy-simplification.md))

此前的会话前置勾选挂载（Web 顶栏多选框）与 QQ 全量默认挂载会将未用到的知识库与受控主机持续暴露给模型上下文，同时未实际投入使用的 `/v1` 兼容接口连带引入了外部鉴权凭据、无头通道拒绝策略、单机通道暴露开关与会话级降权等防御负担。我们决定参照 Agent Skill 的会话级渐进披露模型实施**渐进式资源激活（Progressive Resource Activation）**并收敛接入边界：会话初始保持零实例预注且不暴露检索/运维执行工具，主会话仅常驻脱敏的轻量目录发现与激活工具（`list_knowledge_bases` / `activate_knowledge_base`、`list_hosts` / `activate_host`，`Subagent` 不开放发现与激活工具而仅继承父会话已激活资源）；Web 聊天框支持 `@` 分组选定知识库或主机并随消息直达激活（界面移除前置勾选弹窗、常驻资源胶囊与会话权限收紧，主机安全统一直接由其 `HostSecurityProfile` 与审批动态授权裁决），自然语言未明确指明目标对象时（即便全局仅登记 1 个实例）一律先列出候选供用户下一轮确认；同步下线 `/v1` 兼容路由、`external_api_token` 设置卡片、外部 API 调用日志面板与主机 `allowed_channels` 配置，使所有主机对 Web 与 QQ 私聊一致可用，QQ 私聊不再自动挂载任何资源，仅补充 `/new` 口令切换全新空白会话（保留旧会话历史记录）并完全复用自然语言选定链路。

## Considered Options

- **在默认系统提示词中常驻全量知识库与主机的极简目录（Catalog-Preload）**：被否决。虽可省去自然语言触发时的一次 `list_*` 工具调用，但会导致日常普通闲聊请求始终向外部模型渠道暴露全部私有知识库名称与受控主机别名，违背“未触发时零实例知情”的隐私与上下文洁净目标。
- **单轮临时挂载（Per-Turn Ephemeral）或在界面维护常驻已激活胶囊栏与会话权限收紧**：被否决。持久化多轮对话中前序工具调用本就留驻在消息历史内，单轮收回工具会打断“好，继续看一下”这类自然追问；对齐 Skill 的无感会话驻留（通过消息内 `@名称` 与折叠工具轨迹可观测，新开会话归零）及直接信赖主机自身安全画像，可消除多余的状态栏维护与单会话降权心智。
- **为 QQ 私聊单独定制 `@名称` 文本解析器及 `/list`、`/use` 等挂载管理命令**：被否决。QQ 官方私聊客户端不支持自定义 `@` 候选弹窗，单独维护一套正则口令既割裂体验又增加维护面；让 QQ 作为 Web 的纯粹减法子集（复用主会话自然语言发现/确认激活机制 + 唯一 `/new` 新对话口令）即可闭环。
