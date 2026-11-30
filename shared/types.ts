export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type ProviderProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export interface ModelConfigItem {
  id: string;
  name?: string;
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

/** 主机允许接入的通道标识。 */
export type HostChannelKey = "web" | "qq_private" | "openai_api";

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

/** 按主机画像上限钳制会话画像，绝不允许向上提权。 */
export function clampProfileToCeiling(
  hostProfile: HostSecurityProfile,
  sessionProfile?: HostSecurityProfile | null,
): HostSecurityProfile {
  if (!sessionProfile) return hostProfile;
  return PROFILE_RANK[sessionProfile] <= PROFILE_RANK[hostProfile] ? sessionProfile : hostProfile;
}

/**
 * 把四档安全画像转换为历史三级兼容枚举。
 * 仅供旧调用方 / 序列化兼容使用，安全判定请使用画像本身。
 */
export function profileToLegacyMode(profile: HostSecurityProfile): HostSecurityMode {
  switch (profile) {
    case "observe_only":
      return "read_only";
    case "autonomous":
      return "unrestricted";
    default:
      return "ask_confirmation";
  }
}

/**
 * 把会话通道（`web` / `qq` / `openai` 或主机通道键）归一化为主机 `allowed_channels` 键。
 */
export function channelToHostKey(channel?: string | null): HostChannelKey {
  switch (String(channel ?? "").trim()) {
    case "qq":
    case "qq_private":
      return "qq_private";
    case "openai":
    case "openai_api":
      return "openai_api";
    default:
      return "web";
  }
}

export interface ConversationScope {
  kbIds: string[];
  hostIds: string[];
  /** @deprecated 历史字段，读取时应归一化到 `hostSecurityProfiles`。 */
  hostSecurityModes: Record<string, HostSecurityMode>;
  /** 会话级安全画像收紧（不得高于主机画像上限）。 */
  hostSecurityProfiles?: Record<string, HostSecurityProfile>;
  /** 会话动态授权列表。 */
  hostDynamicGrants?: SessionDynamicGrant[];
  webSearch: boolean;
  subagentEnabled: boolean;
}

export interface ConversationSummary {
  id: string;
  durableId: number;
  title: string;
  channel: "web" | "openai" | "qq";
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
}

export interface SettingsMap {
  embedding_base_url: string;
  embedding_api_key: string;
  openai_base_url: string;
  openai_api_key: string;
  external_api_token: string;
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
