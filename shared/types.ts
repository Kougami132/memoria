export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type ProviderProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export type ModelRole = "chat" | "embedding";

export interface ModelConfigItem {
  id: string;
  name?: string;
  /** 模型角色：文本生成模型（`chat`）或向量嵌入模型（`embedding`）。 */
  role?: ModelRole;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface ModelProviderConfig {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  apiKeyMasked?: string;
  hasApiKey?: boolean;
  enabled: boolean;
  models: ModelConfigItem[];
}

/**
 * 历史遗留的三级安全模式枚举，仅作为向后兼容过渡保留。
 * 新代码请统一使用 `HostSecurityProfile`，并通过 `normalizeSecurityProfile` 归一化。
 */
export type HostSecurityMode = "read_only" | "ask_confirmation" | "unrestricted";

/** 主机安全画像：主机可被操作的不可突破最高权限上限（Ceiling），三档阶梯。 */
export type HostSecurityProfile = "observe_only" | "guarded" | "autonomous";

/** 安全画像的序关系，数值越大权限越高。 */
export const PROFILE_RANK: Record<HostSecurityProfile, number> = {
  observe_only: 0,
  guarded: 1,
  autonomous: 2,
};

/** 指令风险等级（三级语义分类）。 */
export type OperationRiskTier = "observe" | "mutate" | "forbidden";

/** 策略裁决结果。 */
export type PolicyVerdict = "allow" | "ask" | "deny";

/** 主机操作来源通道标识（历史 `openai_api` 审计行仅在读取层兜底展示）。 */
export type HostChannelKey = "web" | "qq_private" | "mcp";

/** 外部接入凭证的主机可见范围模式：`subset` 仅限显式勾选子集，`all` 动态跟随全部受控主机。 */
export type McpCredentialScopeMode = "subset" | "all";

/** 外部接入凭证公开视图：绝不包含明文令牌或令牌哈希。 */
export interface McpCredentialPublicView {
  id: string;
  name: string;
  /** 掩码展示前缀（如 `mem_mcp_xxxx****yyyy`）。 */
  token_mask: string;
  scope_mode: McpCredentialScopeMode;
  /** 有效授权受控主机 ID 列表（`all` 模式为空数组，表示动态跟随全部受控主机）。 */
  host_ids: string[];
  created_at: string;
  last_used_at: string | null;
}

/** 创建外部接入凭证入参。 */
export interface McpCredentialCreateInput {
  name: string;
  scope_mode?: McpCredentialScopeMode;
  host_ids?: string[];
}

/** 创建外部接入凭证响应：仅本次响应携带一次性明文令牌。 */
export interface McpCredentialCreateResponse extends McpCredentialPublicView {
  token: string;
}

/** 更新外部接入凭证入参（不轮换令牌）。 */
export interface McpCredentialUpdateInput {
  name?: string;
  scope_mode?: McpCredentialScopeMode;
  host_ids?: string[];
}

/** 会话动态授权：基于动作签名的会话内同类操作免重复审批许可。 */
export type SessionDynamicGrant = {
  id: string;
  hostId: string;
  signature: string;
  createdAt: number;
};

/** 审批单状态。 */
export type HostApprovalStatus = "pending" | "approved" | "rejected" | "timeout";

/** 审批决策范围：仅本次或本会话同类。 */
export type HostApprovalDecisionScope = "once" | "session";

/** 持久化审批单记录（`host_approvals` 表行）。 */
export interface HostApprovalRecord {
  id: string;
  conversation_id: string;
  child_conversation_id?: string | null;
  tool_call_id: string;
  host_id: string;
  host_name: string;
  tool_name: string;
  command: string;
  risk_tier: OperationRiskTier;
  action_signature?: string | null;
  status: HostApprovalStatus;
  decision_scope?: HostApprovalDecisionScope | null;
  reject_reason?: string | null;
  created_at: number;
  expires_at: number;
  decided_at?: number | null;
  /** @deprecated 兼容旧调用方：映射 conversation_id。 */
  session_id?: string;
  /** @deprecated 兼容旧调用方：保留字段，历史内存审批单曾携带随机令牌。 */
  authorization_token?: string;
}

/** 主机审计裁决状态。 */
export type HostAuditVerdict =
  | "auto_allowed"
  | "session_granted"
  | "approved"
  | "rejected"
  | "timeout"
  | "blocked_policy"
  | "blocked_forbidden"
  | "blocked_interactive"
  | "blocked_channel";

/** 持久化主机审计记录（`host_audit_logs` 表行）。 */
export interface HostAuditLogItem {
  id: string;
  timestamp: string;
  session_id?: string | null;
  channel: HostChannelKey;
  host_id: string;
  host_name: string;
  tool_name: string;
  command: string;
  risk_tier: OperationRiskTier;
  effective_profile: HostSecurityProfile;
  verdict: HostAuditVerdict;
  approval_id?: string | null;
  reject_reason?: string | null;
  exit_code?: number | null;
  duration_ms: number;
  output_preview?: string | null;
}

/** 把历史 `security_mode` / `safe_mode` 归一化为新安全画像（存量 `ops_trusted` 一律降级为 `guarded`）。 */
export function normalizeSecurityProfile(
  raw?: string | null,
  legacySafeMode?: boolean,
): HostSecurityProfile {
  const value = (raw ?? "").trim().toLowerCase();
  switch (value) {
    case "observe_only":
    case "read_only":
      return "observe_only";
    case "autonomous":
    case "unrestricted":
      return "autonomous";
    case "guarded":
    case "ops_trusted":
    case "ask_confirmation":
      return "guarded";
    default:
      return legacySafeMode === true ? "observe_only" : "guarded";
  }
}

/** 把历史五级风险归一化为三级风险（`operate -> mutate`、`sensitive_read -> observe`）。 */
export function normalizeOperationRiskTier(raw?: string | null): OperationRiskTier {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "forbidden":
      return "forbidden";
    case "mutate":
    case "operate":
      return "mutate";
    default:
      return "observe";
  }
}

/** 会话安全画像降权已下线：有效画像直接取主机自身画像。 */

/**
 * 把会话通道（`web` / `qq`）归一化为主机审计来源通道键。
 */
export function channelToHostKey(channel?: string | null): HostChannelKey {
  return channel === "qq" || channel === "qq_private" ? "qq_private" : "web";
}

export interface ConversationScope {
  kbIds: string[];
  hostIds: string[];
  /** 会话动态授权列表。 */
  hostDynamicGrants?: SessionDynamicGrant[];
  webSearch: boolean;
  subagentEnabled: boolean;
}

export interface ConversationSummary {
  id: string;
  durableId: number;
  title: string;
  channel: "web" | "qq";
  modelProvider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  scope: ConversationScope;
  created_at: string;
  updated_at: string;
}

export interface AvailableModelOption {
  provider: string;
  providerName: string;
  modelId: string;
  name: string;
  reasoning: boolean;
  supportedThinkingLevels: ThinkingLevel[];
  /** 生效的上下文窗口（Token）。 */
  contextWindow: number;
  /** 生效的单轮最大输出（Token）。 */
  maxTokens: number;
}

/** 远端模型拉取的富元数据条目：推荐角色与对话推荐规格。 */
export interface FetchedModelInfo {
  id: string;
  role: ModelRole;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
}

export interface SettingsMap {
  embedding_base_url: string;
  embedding_api_key: string;
  openai_base_url: string;
  openai_api_key: string;
  embedding_provider: string;
  embedding_model: string;
  llm_model: string;
  default_provider: string;
  default_thinking_level: ThinkingLevel;
  system_prompt: string;
  top_k: string;
  min_score: string;
  chunk_size: string;
  chunk_overlap: string;
  vault_sync_interval_minutes: string;
  host_dangerous_patterns: string;
  enable_web_search: string;
  web_search_provider: string;
  web_search_api_key: string;
  web_search_endpoint: string;
}

/** 统一构造与识别已落盘条目、排队提交及前端乐观态的消息标识。 */
export const entryMessageId = (entryId: number | string) => `msg_${entryId}`;

export function parseEntryMessageId(id: string): number | undefined {
  const raw = id.startsWith("msg_") ? id.slice(4) : id;
  if (!raw.trim()) return undefined;
  const parsed = Number(raw);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export const submissionMessageId = (submissionId: number | string) => `user_${submissionId}`;

export function parseSubmissionMessageId(id: string): number | undefined {
  const match = /^user_(\d+)$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

export const sendingMessageId = (token: string) => `sending-${token}`;
export const isSendingMessageId = (id: string) => id.startsWith("sending-");

export const tempMessageId = (token: number | string = Date.now()) => `temp-${token}`;
export const isTempMessageId = (id: string) => id.startsWith("temp-");

export const matchesMessageId = (a: string, b: string) =>
  a === b || entryMessageId(a) === b || a === entryMessageId(b);
