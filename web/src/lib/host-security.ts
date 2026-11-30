import type {
  HostAuditVerdict,
  HostChannelKey,
  HostSecurityProfile,
  OperationRiskTier,
  PolicyVerdict,
} from '../api'

/**
 * 主机安全四档画像的展示元数据。
 * 所有页面（Hosts / AgenticChat / Logs / HostAgentTab）统一从这里取，避免标签与样式重复漂移。
 */
export const HOST_PROFILES: HostSecurityProfile[] = [
  'observe_only',
  'guarded',
  'ops_trusted',
  'autonomous',
]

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
    desc: '仅放行只读观测指令；敏感读取、写与变更操作一律直接拦截。',
    note: '仅只读可放行',
    activeClass: 'border-emerald-500 bg-emerald-50/60 dark:bg-emerald-950/20',
    iconClass: 'text-emerald-600 dark:text-emerald-400',
  },
  guarded: {
    label: '标准受控',
    tagline: 'guarded · 推荐',
    desc: '只读自动放行；敏感读取、运维与变更操作需人工审批后执行。',
    note: '写/变更需审批',
    activeClass: 'border-blue-500 bg-blue-50/60 dark:bg-blue-950/20',
    iconClass: 'text-blue-600 dark:text-blue-400',
  },
  ops_trusted: {
    label: '运维免批',
    tagline: 'ops_trusted',
    desc: '只读与常规运维（重启服务等）自动放行；高危变更仍需审批。',
    note: '常规运维免批',
    activeClass: 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/20',
    iconClass: 'text-indigo-600 dark:text-indigo-400',
  },
  autonomous: {
    label: '沙箱自治',
    tagline: 'autonomous',
    desc: '常规运维与变更自动执行；仅保留敏感读取审批与全局硬拦截红线。',
    note: '变更自动执行',
    activeClass: 'border-amber-500 bg-amber-50/60 dark:bg-amber-950/20',
    iconClass: 'text-amber-600 dark:text-amber-400',
  },
}

export const PROFILE_LABEL: Record<HostSecurityProfile, string> = {
  observe_only: PROFILE_META.observe_only.label,
  guarded: PROFILE_META.guarded.label,
  ops_trusted: PROFILE_META.ops_trusted.label,
  autonomous: PROFILE_META.autonomous.label,
}

export const PROFILE_BADGE_CLASS: Record<HostSecurityProfile, string> = {
  observe_only: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  guarded: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
  ops_trusted: 'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/30',
  autonomous: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
}

/** 主机接入通道选项。 */
export const CHANNEL_OPTIONS: { key: HostChannelKey; label: string; desc: string }[] = [
  { key: 'web', label: 'Web 控制台', desc: '允许在 Web 对话中调用该主机' },
  { key: 'qq_private', label: 'QQ 私聊', desc: '允许通过 QQ 私聊通道调用' },
  { key: 'openai_api', label: '外部 /v1 API', desc: '允许第三方客户端经 /v1 接口调用' },
]

export const CHANNEL_LABEL: Record<HostChannelKey, string> = {
  web: 'Web',
  qq_private: 'QQ 私聊',
  openai_api: '外部 /v1',
}

/** Logs 审计页使用的更完整通道标签。 */
export const CHANNEL_LABEL_LONG: Record<HostChannelKey, string> = {
  web: 'Web 控制台',
  qq_private: 'QQ 私聊',
  openai_api: '外部 /v1',
}

export const RISK_TIER_ORDER: OperationRiskTier[] = [
  'observe',
  'sensitive_read',
  'operate',
  'mutate',
  'forbidden',
]

/** 五级风险徽章元数据。 */
export const RISK_TIER_META: Record<OperationRiskTier, { label: string; className: string }> = {
  observe: {
    label: '观测',
    className: 'bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/30',
  },
  sensitive_read: {
    label: '敏感读取',
    className: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/30',
  },
  operate: {
    label: '运维操作',
    className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30',
  },
  mutate: {
    label: '变更操作',
    className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
  },
  forbidden: {
    label: '高危禁止',
    className: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
}

/** 风险等级的中文短标签（HostAgentTab 矩阵列头）。 */
export const RISK_TIER_LABEL: Record<OperationRiskTier, string> = {
  observe: '观测',
  sensitive_read: '敏感读取',
  operate: '运维',
  mutate: '变更',
  forbidden: '高危',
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

/** 4×5 画像 × 风险等级默认裁决矩阵（与后端 PROFILE_RISK_MATRIX 保持一致）。 */
export const PROFILE_RISK_MATRIX: Record<
  HostSecurityProfile,
  Record<OperationRiskTier, PolicyVerdict>
> = {
  observe_only: {
    observe: 'allow',
    sensitive_read: 'deny',
    operate: 'deny',
    mutate: 'deny',
    forbidden: 'deny',
  },
  guarded: {
    observe: 'allow',
    sensitive_read: 'ask',
    operate: 'ask',
    mutate: 'ask',
    forbidden: 'deny',
  },
  ops_trusted: {
    observe: 'allow',
    sensitive_read: 'ask',
    operate: 'allow',
    mutate: 'ask',
    forbidden: 'deny',
  },
  autonomous: {
    observe: 'allow',
    sensitive_read: 'ask',
    operate: 'allow',
    mutate: 'allow',
    forbidden: 'deny',
  },
}
