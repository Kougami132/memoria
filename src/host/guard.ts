import {
  normalizeSecurityProfile,
  type HostSecurityMode,
  type HostSecurityProfile,
  type OperationRiskTier,
  type PolicyVerdict,
  type SessionDynamicGrant,
} from "../../shared/types.ts";
import { DEFAULT_HOST_DANGEROUS_PATTERNS } from "../db/database.ts";
import {
  actionSignatureFromRisk,
  analyzeCommandRisk,
  analyzeReadPathRisk,
  analyzeWindowsCommandRisk,
  compilePatterns,
} from "./analyzer.ts";
import { isWindowsHost } from "./platform.ts";

// 统一对外重导出：保持外部 `import { ... } from "../host/guard.ts"` 零破坏。
export {
  actionSignatureFromRisk,
  analyzeCommandRisk,
  analyzeReadPathRisk,
  compilePatterns,
  extractActionSignature,
  ensureNonInteractiveSudo,
  type HostCommandRiskResult,
} from "./analyzer.ts";
export {
  HostApprovalManager,
  type CreateApprovalParams,
  type HostApprovalCreatedListener,
  type HostApprovalDecision,
} from "./approval-manager.ts";
export type { HostApprovalRecord } from "../../shared/types.ts";

export const MAX_OUTPUT_CHARS = 8000;

/** 统一的主机输出/错误回显截断：超长时保留前缀并标注省略字符数。 */
export function truncateHostOutput(
  text?: string | null,
  maxChars: number = MAX_OUTPUT_CHARS,
): string {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  const truncated = text.slice(0, maxChars);
  const omitted = text.length - maxChars;
  return `${truncated}\n\n... [Output truncated: ${omitted} characters omitted] ...`;
}

/** 把三档画像映射为历史三级物理列兼容值（仅用于旧字段回写，不参与安全裁决）。 */
function legacyModeFromProfile(profile: HostSecurityProfile): HostSecurityMode {
  switch (profile) {
    case "observe_only":
      return "read_only";
    case "autonomous":
      return "unrestricted";
    default:
      return "ask_confirmation";
  }
}

/** 3×3 阶梯裁决矩阵：三档主机安全画像 × 三级指令风险。 */
export const PROFILE_RISK_MATRIX: Record<
  HostSecurityProfile,
  Record<OperationRiskTier, PolicyVerdict>
> = {
  observe_only: {
    observe: "allow",
    mutate: "deny",
    forbidden: "deny",
  },
  guarded: {
    observe: "allow",
    mutate: "ask",
    forbidden: "deny",
  },
  autonomous: {
    observe: "allow",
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
  osInfo?: string;
  securityProfile?: HostSecurityProfile | null;
  security_mode?: HostSecurityMode | null;
  safe_mode?: boolean | null;
}

export interface AnalyzeHostOperationInput {
  toolName: "host_exec" | "host_read_log" | string;
  command?: string;
  path?: string;
  host?: HostOperationHostContext;
  dynamicGrants?: SessionDynamicGrant[];
  globalDangerousPatterns?: string[];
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
  actionSignature: string | null;
  interactive: { command: string; guidance: string } | null;
  matchedForbiddenPattern: string | null;
}

/**
 * 词法级主机操作安全评估引擎。
 * 统一裁决 `host_exec`（命令）与 `host_read_log`（目标文件路径），
 * 按 3×3 画像 × 风险矩阵给出 allow / ask / deny。
 */
export function analyzeHostOperation(input: AnalyzeHostOperationInput): HostOperationAssessment {
  const host = input.host ?? {};
  // 有效安全画像直接取主机自身画像，不再接受会话级降权投影。
  const effectiveProfile = normalizeSecurityProfile(host.securityProfile);

  const forbiddenRegexes = compilePatterns(
    input.globalDangerousPatterns ?? DEFAULT_HOST_DANGEROUS_PATTERNS,
  );

  const riskState =
    input.toolName === "host_read_log"
      ? analyzeReadPathRisk((input.path ?? input.command ?? "").trim(), forbiddenRegexes)
      : isWindowsHost(host.osInfo)
        ? analyzeWindowsCommandRisk(input.command ?? "", forbiddenRegexes)
        : analyzeCommandRisk(input.command ?? "", forbiddenRegexes);

  const riskTier = riskState.risk;
  // 直接复用同一份风险分析结果导出签名，避免二次词法扫描导致复合命令误生成宽泛签名。
  const actionSignature =
    input.toolName === "host_read_log" ? null : actionSignatureFromRisk(riskState);

  let verdict: PolicyVerdict;
  let reason: HostOperationReason;

  if (riskTier === "forbidden") {
    verdict = "deny";
    reason = "blocked_forbidden";
  } else if (riskState.interactive) {
    verdict = "deny";
    reason = "blocked_interactive";
  } else {
    const matrixVerdict = PROFILE_RISK_MATRIX[effectiveProfile][riskTier];
    if (matrixVerdict === "ask") {
      const grants = (input.dynamicGrants ?? []).filter((g) => !host.id || g.hostId === host.id);
      const grantSignatures = new Set(grants.map((g) => g.signature));
      const grantsCover =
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
  }

  return {
    riskTier,
    verdict,
    reason,
    effectiveProfile,
    actionSignature,
    interactive: riskState.interactive,
    matchedForbiddenPattern: riskState.forbiddenMatch,
  };
}

// ------------------------------------------------------------------
// 向后兼容的 CommandGuard
// ------------------------------------------------------------------

export interface CommandGuardOptions {
  osInfo?: string;
  safeMode?: boolean;
  securityMode?: HostSecurityMode;
  dangerousPatterns?: string[];
  maxOutputChars?: number;
  hostId?: string;
  profile?: HostSecurityProfile;
  dynamicGrants?: SessionDynamicGrant[];
}

export class CommandGuard {
  readonly securityMode: HostSecurityMode;
  readonly safeMode: boolean;
  readonly dangerousPatterns: string[];
  readonly maxOutputChars: number;
  readonly hostContext: HostOperationHostContext;
  private readonly dynamicGrants: SessionDynamicGrant[];

  constructor(options?: CommandGuardOptions) {
    if (options?.securityMode) {
      this.securityMode = options.securityMode;
    } else if (options?.profile) {
      this.securityMode = legacyModeFromProfile(options.profile);
    } else {
      this.securityMode = options?.safeMode ? "read_only" : "ask_confirmation";
    }
    this.safeMode = this.securityMode === "read_only";
    this.dangerousPatterns = options?.dangerousPatterns ?? DEFAULT_HOST_DANGEROUS_PATTERNS;
    this.maxOutputChars = options?.maxOutputChars ?? MAX_OUTPUT_CHARS;
    this.hostContext = {
      id: options?.hostId,
      osInfo: options?.osInfo,
      securityProfile: options?.profile,
      security_mode: options?.securityMode,
      safe_mode: options?.safeMode,
    };
    this.dynamicGrants = options?.dynamicGrants ?? [];
  }

  analyze(command: string): HostOperationAssessment {
    return analyzeHostOperation({
      toolName: "host_exec",
      command,
      host: this.hostContext,
      dynamicGrants: this.dynamicGrants,
      globalDangerousPatterns: this.dangerousPatterns,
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
        `Command execution blocked by host security profile '${assessment.effectiveProfile}': '${command}' classified as risk '${assessment.riskTier}'`,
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
    return truncateHostOutput(text, this.maxOutputChars);
  }
}
