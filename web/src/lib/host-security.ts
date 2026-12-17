import type {
  HostAuditVerdict,
  HostChannelKey,
  HostSecurityProfile,
  OperationRiskTier,
  PolicyVerdict,
} from '../api'

/**
 * 主机安全三档画像的展示元数据。
 * 所有页面（Hosts / AgenticChat / Logs / HostAgentTab）统一从这里取，避免标签与样式重复漂移。
 */
export const HOST_PROFILES: HostSecurityProfile[] = ['observe_only', 'guarded', 'autonomous']

export const PROFILE_META: Record<
  HostSecurityProfile,
  {
    label: string
    tagline: string
    desc: string
    /** HostAgentTab 矩阵行内使用的简短说明。 */
    note: string
    activeClass: string
    iconClass: string
  }
> = {
  observe_only: {
    label: '只读观测',
    tagline: 'observe_only',
    desc: '仅放行只读查询指令；变更操作与红线禁令一律直接拦截。',
    note: '仅只读可放行',
    activeClass: 'border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/20',
    iconClass: 'text-emerald-600 dark:text-emerald-400',
  },
  guarded: {
    label: '标准受控',
    tagline: 'guarded · 推荐',
    desc: '只读查询自动放行；变更操作需人工审批（支持同类指令本会话免批）。',
    note: '变更需审批',
    activeClass: 'border-blue-500 bg-blue-50/60 dark:bg-blue-950/20',
    iconClass: 'text-blue-600 dark:text-blue-400',
  },
  autonomous: {
    label: '全权自治',
    tagline: 'autonomous',
    desc: '只读查询与变更操作全部自动放行；仅保留全局红线禁令硬拦截。',
    note: '变更自动执行',
    activeClass: 'border-amber-500 bg-amber-50/60 dark:bg-amber-950/20',
    iconClass: 'text-amber-600 dark:text-amber-400',
  },
}

export const PROFILE_LABEL: Record<HostSecurityProfile, string> = {
  observe_only: PROFILE_META.observe_only.label,
  guarded: PROFILE_META.guarded.label,
  autonomous: PROFILE_META.autonomous.label,
}

export const PROFILE_BADGE_CLASS: Record<HostSecurityProfile, string> = {
  observe_only: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  guarded: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
  autonomous: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
}

/**
 * 把历史画像值（`ops_trusted` / `read_only` / `unrestricted` / 旧 `security_mode`）
 * 归一化为三档画像。存量 `ops_trusted` 一律向安全侧降级为 `guarded`。
 */
export function normalizeSecurityProfile(
  raw?: string | null,
  legacySafeMode?: boolean,
): HostSecurityProfile {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'observe_only':
    case 'read_only':
      return 'observe_only'
    case 'autonomous':
    case 'unrestricted':
      return 'autonomous'
    case 'guarded':
    case 'ops_trusted':
    case 'ask_confirmation':
      return 'guarded'
    default:
      return legacySafeMode === true ? 'observe_only' : 'guarded'
  }
}

/** 按 `Host` 行（可能来自历史版本）解析出有效画像。 */
export function resolveHostProfile(host?: {
  security_profile?: string | null
  security_mode?: string | null
  safe_mode?: boolean | null
}): HostSecurityProfile {
  return normalizeSecurityProfile(
    host?.security_profile || host?.security_mode,
    host?.safe_mode === true,
  )
}

/** 主机接入通道标签（web / qq_private / mcp；`openai_api` 已随 /v1 渠道下线）。 */
export const CHANNEL_LABEL: Record<HostChannelKey, string> = {
  web: 'Web',
  qq_private: 'QQ 私聊',
  mcp: 'MCP',
}

/** Logs 审计页使用的更完整通道标签。 */
export const CHANNEL_LABEL_LONG: Record<HostChannelKey, string> = {
  web: 'Web 控制台',
  qq_private: 'QQ 私聊',
  mcp: 'MCP 通道',
}

/**
 * 历史审计行可能残留已下线通道字符串（如 `openai_api`）。未知值原样兜底展示，
 * 避免旧记录渲染时报错或显示 `undefined`。
 */
export function channelLabel(channel?: string | null): string {
  const key = (channel ?? '').trim()
  return (CHANNEL_LABEL as Record<string, string>)[key] ?? key
}

/** 同上，返回审计页更完整的通道名称。 */
export function channelLabelLong(channel?: string | null): string {
  const key = (channel ?? '').trim()
  return (CHANNEL_LABEL_LONG as Record<string, string>)[key] ?? key
}

export const RISK_TIER_ORDER: OperationRiskTier[] = ['observe', 'mutate', 'forbidden']

/** 三级风险徽章元数据。 */
export const RISK_TIER_META: Record<OperationRiskTier, { label: string; className: string }> = {
  observe: {
    label: '只读查询',
    className: 'bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/30',
  },
  mutate: {
    label: '变更操作',
    className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
  },
  forbidden: {
    label: '红线禁令',
    className: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
}

/** 风险等级的中文短标签（HostAgentTab 矩阵列头 / 审计筛选器）。 */
export const RISK_TIER_LABEL: Record<OperationRiskTier, string> = {
  observe: '只读查询',
  mutate: '变更操作',
  forbidden: '红线禁令',
}

/** 三级指令风险的典型命令范围（HostAgentTab 矩阵说明）。 */
export const RISK_TIER_EXAMPLE: Record<OperationRiskTier, string> = {
  observe: 'ls / ps / 查看日志与配置',
  mutate: '服务与容器启停重启 / 写改删文件 / 装包 / 脚本',
  forbidden: 'rm -rf / / mkfs / 写块设备 / 关机重启',
}

/**
 * 把历史五级风险（`operate` / `sensitive_read`）归一化为三级风险。
 * 用于审批卡、审计表等处的历史记录兜底展示。
 */
export function normalizeRiskTier(raw?: string | null): OperationRiskTier {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'forbidden':
      return 'forbidden'
    case 'mutate':
    case 'operate':
      return 'mutate'
    default:
      return 'observe'
  }
}

/** 历史值安全兜底的徽章元数据。 */
export function riskTierMeta(raw?: string | null): { label: string; className: string } {
  return RISK_TIER_META[normalizeRiskTier(raw)]
}

/** 主机审计裁决状态元数据。 */
export const VERDICT_META: Record<HostAuditVerdict, { label: string; className: string }> = {
  auto_allowed: {
    label: '自动放行',
    className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  },
  session_granted: {
    label: '会话授权放行',
    className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  },
  approved: {
    label: '人工批准',
    className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
  },
  rejected: {
    label: '人工拒绝',
    className: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
  timeout: {
    label: '审批超时',
    className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
  },
  blocked_policy: {
    label: '策略阻断',
    className: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
  blocked_forbidden: {
    label: '红线熔断',
    className: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
  blocked_interactive: {
    label: '交互命令阻断',
    className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
  },
  blocked_channel: {
    label: '通道阻断',
    className: 'bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/30',
  },
}

/** 策略裁决（allow / ask / deny）元数据。 */
export const POLICY_VERDICT_META: Record<PolicyVerdict, { label: string; className: string }> = {
  allow: {
    label: '放行',
    className: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  },
  ask: {
    label: '审批',
    className: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30',
  },
  deny: {
    label: '拒绝',
    className: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
}

/** 3×3 画像 × 风险等级阶梯裁决矩阵（与后端 PROFILE_RISK_MATRIX 保持一致）。 */
export const PROFILE_RISK_MATRIX: Record<
  HostSecurityProfile,
  Record<OperationRiskTier, PolicyVerdict>
> = {
  observe_only: {
    observe: 'allow',
    mutate: 'deny',
    forbidden: 'deny',
  },
  guarded: {
    observe: 'allow',
    mutate: 'ask',
    forbidden: 'deny',
  },
  autonomous: {
    observe: 'allow',
    mutate: 'allow',
    forbidden: 'deny',
  },
}
