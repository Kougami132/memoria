import {
  clampProfileToCeiling,
  normalizeSecurityProfile,
  profileToLegacyMode,
  type HostApprovalRecord,
  type HostCustomRule,
  type HostSecurityMode,
  type HostSecurityProfile,
  type OperationRiskTier,
  type PolicyVerdict,
  type SessionDynamicGrant,
} from "../../shared/types.ts";
import { DEFAULT_HOST_DANGEROUS_PATTERNS } from "../db/database.ts";
import {
  analyzeCommandRisk,
  analyzeReadPathRisk,
  compilePatterns,
  extractActionSignature,
  type PathEvalContext,
} from "./analyzer.ts";

// 统一对外重导出：保持外部 `import { ... } from "../host/guard.ts"` 零破坏。
export {
  analyzeCommandRisk,
  analyzeReadPathRisk,
  compilePatterns,
  extractActionSignature,
  ensureNonInteractiveSudo,
  type HostCommandRiskResult,
  type PathEvalContext,
} from "./analyzer.ts";
export {
  HostApprovalManager,
  type CreateApprovalParams,
  type HostApprovalCreatedListener,
  type HostApprovalDecision,
} from "./approval-manager.ts";
export type { HostApprovalRecord } from "../../shared/types.ts";

export const MAX_OUTPUT_CHARS = 8000;

/** 4×5 画像 × 风险等级默认裁决矩阵。 */
export const PROFILE_RISK_MATRIX: Record<
  HostSecurityProfile,
  Record<OperationRiskTier, PolicyVerdict>
> = {
  observe_only: {
    observe: "allow",
    sensitive_read: "deny",
    operate: "deny",
    mutate: "deny",
    forbidden: "deny",
  },
  guarded: {
    observe: "allow",
    sensitive_read: "ask",
    operate: "ask",
    mutate: "ask",
    forbidden: "deny",
  },
  ops_trusted: {
    observe: "allow",
    sensitive_read: "ask",
    operate: "allow",
    mutate: "ask",
    forbidden: "deny",
  },
  autonomous: {
    observe: "allow",
    sensitive_read: "ask",
    operate: "allow",
    mutate: "allow",
    forbidden: "deny",
  },
};

export class CommandSafetyViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandSafetyViolation";
  }
}

export class CommandApprovalRequired extends Error {
  readonly command: string;

  constructor(message: string, command = "") {
    super(message);
    this.name = "CommandApprovalRequired";
    this.command = command;
  }
}

/** 交互式挂死命令被拦截时抛出，附带明确的批处理改写提示。 */
export class CommandInteractiveBlocked extends CommandSafetyViolation {
  readonly command: string;
  readonly guidance: string;

  constructor(message: string, command = "", guidance = "") {
    super(message);
    this.name = "CommandInteractiveBlocked";
    this.command = command;
    this.guidance = guidance;
  }
}

export interface HostOperationHostContext {
  id?: string;
  securityProfile?: HostSecurityProfile | null;
  security_mode?: HostSecurityMode | null;
  safe_mode?: boolean | null;
  defaultCwd?: string;
  writablePaths?: string[];
  sensitivePaths?: string[];
  customRules?: HostCustomRule[];
}

export interface AnalyzeHostOperationInput {
  toolName: "host_exec" | "host_read_log" | string;
  command?: string;
  path?: string;
  host?: HostOperationHostContext;
  /** 会话级收紧画像（不得高于主机上限）。 */
  sessionProfile?: HostSecurityProfile | null;
  dynamicGrants?: SessionDynamicGrant[];
  globalDangerousPatterns?: string[];
  globalSensitivePaths?: string[];
}

export type HostOperationReason =
  | "allow"
  | "approval_required"
  | "session_granted"
  | "blocked_forbidden"
  | "blocked_interactive"
  | "blocked_policy";

export interface HostOperationAssessment {
  riskTier: OperationRiskTier;
  verdict: PolicyVerdict;
  reason: HostOperationReason;
  effectiveProfile: HostSecurityProfile;
  crossesWritableBoundary: boolean;
  actionSignature: string | null;
  sensitiveHit: boolean;
  interactive: { command: string; guidance: string } | null;
  matchedForbiddenPattern: string | null;
}

function ruleMatches(pattern: string, text: string): boolean {
  const p = (pattern ?? "").trim();
  if (!p) return false;
  const lower = text.toLowerCase();
  if (p.includes("*")) {
    const re = new RegExp(
      `^${p
        .split("*")
        .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
      "i",
    );
    return re.test(text);
  }
  return lower.startsWith(p.toLowerCase());
}

/**
 * 词法与路径级主机操作安全评估引擎。
 * 统一裁决 `host_exec`（命令）与 `host_read_log`（目标文件路径）。
 */
export function analyzeHostOperation(input: AnalyzeHostOperationInput): HostOperationAssessment {
  const host = input.host ?? {};
  const hostProfile = normalizeSecurityProfile(
    (host.securityProfile ?? host.security_mode ?? undefined) as string | undefined,
    host.safe_mode === true,
  );
  const effectiveProfile = clampProfileToCeiling(hostProfile, input.sessionProfile ?? null);

  const ctx: PathEvalContext = {
    cwd: host.defaultCwd && host.defaultCwd.trim() ? host.defaultCwd : "/",
    writablePaths: host.writablePaths && host.writablePaths.length > 0 ? host.writablePaths : ["/tmp"],
    sensitivePaths: [...(input.globalSensitivePaths ?? []), ...(host.sensitivePaths ?? [])],
  };

  const forbiddenRegexes = compilePatterns(
    input.globalDangerousPatterns ?? DEFAULT_HOST_DANGEROUS_PATTERNS,
  );

  let matchText = "";
  let riskState;
  if (input.toolName === "host_read_log") {
    const targetPath = (input.path ?? input.command ?? "").trim();
    matchText = targetPath;
    riskState = analyzeReadPathRisk(targetPath, ctx, forbiddenRegexes);
  } else {
    const command = input.command ?? "";
    matchText = command;
    riskState = analyzeCommandRisk(command, ctx, forbiddenRegexes);
  }

  const riskTier = riskState.risk;
  const crosses = riskState.crosses;
  const actionSignature = input.toolName === "host_read_log" ? null : extractActionSignature(input.command ?? "");

  // 单机自定义规则：deny > ask > allow（严格受全局 Forbidden 红线压制）。
  const customRules = host.customRules ?? [];
  let customDeny = false;
  let customAsk = false;
  let customAllow = false;
  for (const rule of customRules) {
    if (!ruleMatches(rule.pattern, matchText)) continue;
    if (rule.action === "deny") customDeny = true;
    else if (rule.action === "ask") customAsk = true;
    else if (rule.action === "allow") customAllow = true;
  }

  const matrixVerdict = PROFILE_RISK_MATRIX[effectiveProfile][riskTier];

  // observe_only 是只读观测硬上限：单机规则不得放行 sensitive_read / operate / mutate。
  const observeOnlyLocked = effectiveProfile === "observe_only" && riskTier !== "observe";

  // 敏感读取：命令级通用 allow（如 `cat *` / `tail *`）不得静默免审，
  // 除非某条 allow 规则模式本身显式匹配了被判定为 sensitive_read 的目标路径。
  const allowRuleMatchesSensitiveTarget =
    riskTier === "sensitive_read" &&
    customRules.some(
      (rule) =>
        rule.action === "allow" &&
        riskState.sensitiveTargets.some((target) => ruleMatches(rule.pattern, target)),
    );

  const effectiveAsk = customAsk && !observeOnlyLocked;
  const effectiveAllow =
    customAllow &&
    !observeOnlyLocked &&
    !(riskTier === "sensitive_read" && !allowRuleMatchesSensitiveTarget);

  let verdict: PolicyVerdict;
  let reason: HostOperationReason;

  if (riskTier === "forbidden") {
    verdict = "deny";
    reason = "blocked_forbidden";
  } else if (riskState.interactive) {
    verdict = "deny";
    reason = "blocked_interactive";
  } else if (customDeny) {
    verdict = "deny";
    reason = "blocked_policy";
  } else if (effectiveAsk) {
    verdict = "ask";
    reason = "approval_required";
  } else if (effectiveAllow) {
    verdict = "allow";
    reason = "allow";
  } else if (matrixVerdict === "ask") {
    const grants = (input.dynamicGrants ?? []).filter(
      (g) => !host.id || g.hostId === host.id,
    );
    const grantSignatures = new Set(grants.map((g) => g.signature));
    const grantsCover =
      riskTier !== "sensitive_read" &&
      !riskState.unsignedNeeded &&
      riskState.requiredSignatures.size > 0 &&
      [...riskState.requiredSignatures].every((sig) => grantSignatures.has(sig));
    if (grantsCover) {
      verdict = "allow";
      reason = "session_granted";
    } else {
      verdict = "ask";
      reason = "approval_required";
    }
  } else {
    verdict = matrixVerdict;
    reason = matrixVerdict === "deny" ? "blocked_policy" : "allow";
  }

  return {
    riskTier,
    verdict,
    reason,
    effectiveProfile,
    crossesWritableBoundary: crosses,
    actionSignature,
    sensitiveHit: riskState.sensitiveHit,
    interactive: riskState.interactive,
    matchedForbiddenPattern: riskState.forbiddenMatch,
  };
}

// ------------------------------------------------------------------
// 向后兼容的 CommandGuard
// ------------------------------------------------------------------

export interface CommandGuardOptions {
  safeMode?: boolean;
  securityMode?: HostSecurityMode;
  dangerousPatterns?: string[];
  maxOutputChars?: number;
  hostId?: string;
  profile?: HostSecurityProfile;
  defaultCwd?: string;
  writablePaths?: string[];
  sensitivePaths?: string[];
  customRules?: HostCustomRule[];
  sessionProfile?: HostSecurityProfile | null;
  dynamicGrants?: SessionDynamicGrant[];
  globalSensitivePaths?: string[];
}

export class CommandGuard {
  readonly securityMode: HostSecurityMode;
  readonly safeMode: boolean;
  readonly dangerousPatterns: string[];
  readonly maxOutputChars: number;
  readonly hostContext: HostOperationHostContext;
  private readonly sessionProfile: HostSecurityProfile | null;
  private readonly dynamicGrants: SessionDynamicGrant[];
  private readonly globalSensitivePaths: string[];

  constructor(options?: CommandGuardOptions) {
    if (options?.securityMode) {
      this.securityMode = options.securityMode;
    } else if (options?.profile) {
      this.securityMode = profileToLegacyMode(options.profile);
    } else {
      this.securityMode = options?.safeMode ? "read_only" : "ask_confirmation";
    }
    this.safeMode = this.securityMode === "read_only";
    this.dangerousPatterns = options?.dangerousPatterns ?? DEFAULT_HOST_DANGEROUS_PATTERNS;
    this.maxOutputChars = options?.maxOutputChars ?? MAX_OUTPUT_CHARS;
    this.hostContext = {
      id: options?.hostId,
      securityProfile: options?.profile,
      security_mode: options?.securityMode,
      safe_mode: options?.safeMode,
      defaultCwd: options?.defaultCwd ?? "/",
      writablePaths: options?.writablePaths ?? ["/tmp"],
      sensitivePaths: options?.sensitivePaths ?? [],
      customRules: options?.customRules ?? [],
    };
    this.sessionProfile = options?.sessionProfile ?? null;
    this.dynamicGrants = options?.dynamicGrants ?? [];
    this.globalSensitivePaths = options?.globalSensitivePaths ?? [];
  }

  analyze(command: string): HostOperationAssessment {
    return analyzeHostOperation({
      toolName: "host_exec",
      command,
      host: this.hostContext,
      sessionProfile: this.sessionProfile,
      dynamicGrants: this.dynamicGrants,
      globalDangerousPatterns: this.dangerousPatterns,
      globalSensitivePaths: this.globalSensitivePaths,
    });
  }

  validateCommand(command: string, approved = false): void {
    const trimmed = (command ?? "").trim();
    if (!trimmed) return;

    const assessment = this.analyze(trimmed);

    if (assessment.verdict === "deny") {
      if (assessment.reason === "blocked_forbidden") {
        throw new CommandSafetyViolation(
          `Command execution blocked: potentially dangerous pattern detected in '${command}'`,
        );
      }
      if (assessment.reason === "blocked_interactive") {
        const guidance = assessment.interactive?.guidance ?? "交互式命令在非交互 SSH 会话中会挂死";
        throw new CommandInteractiveBlocked(
          `Command '${command}' blocked: ${guidance}`,
          command,
          guidance,
        );
      }
      throw new CommandSafetyViolation(
        `Command execution blocked by host security profile '${assessment.effectiveProfile}': '${command}' classified as risk '${assessment.riskTier}'${assessment.crossesWritableBoundary ? " (crosses writable boundary)" : ""}`,
      );
    }

    if (assessment.verdict === "ask" && !approved) {
      throw new CommandApprovalRequired(
        `Command '${command}' requires user approval before execution`,
        command,
      );
    }
  }

  truncateOutput(text?: string | null): string {
    if (!text) return "";
    if (text.length <= this.maxOutputChars) return text;
    const truncated = text.slice(0, this.maxOutputChars);
    const omitted = text.length - this.maxOutputChars;
    return `${truncated}\n\n... [Output truncated: ${omitted} characters omitted] ...`;
  }
}

/**
 * 解析旧接口下的主机安全模式：先归一化为四档画像，按主机画像上限钳制会话画像，
 * 再转回历史三级兼容枚举，彻底堵死旧接口反向提权可能。
 */
export function resolveHostSecurityMode(
  hostInfo:
    | {
        security_mode?: HostSecurityMode;
        security_profile?: HostSecurityProfile;
        safe_mode?: boolean;
      }
    | undefined,
  sessionSecurityModes: Record<string, HostSecurityMode> | undefined,
  hostId: string,
): HostSecurityMode {
  const hostProfile = normalizeSecurityProfile(
    hostInfo?.security_profile ?? hostInfo?.security_mode,
    hostInfo?.safe_mode === true,
  );
  const sessionRaw = sessionSecurityModes?.[hostId];
  const sessionProfile = sessionRaw ? normalizeSecurityProfile(sessionRaw) : null;
  return profileToLegacyMode(clampProfileToCeiling(hostProfile, sessionProfile));
}
