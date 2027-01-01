import { createHash, randomBytes } from "node:crypto";
import {
  normalizeSecurityProfile,
  type HostAuditVerdict,
  type HostSecurityProfile,
  type McpCredentialPublicView,
  type OperationRiskTier,
} from "../../shared/types.ts";
import type { AppDatabase } from "../db/database.ts";
import type { HostManager } from "../host/executor.ts";
import { analyzeHostOperation, truncateHostOutput } from "../host/guard.ts";
import { isWindowsHost, platformLabel, prepareHostLogRead, WINDOWS_HOST_GUIDANCE } from "../host/platform.ts";

const MCP_TOKEN_PREFIX = "mem_mcp_";
const MCP_TOKEN_RANDOM_BYTES = 24;

const AUDIT_PREVIEW_CHARS = 500;
const AUDIT_IDENTIFIER_MAX_CHARS = 120;

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const SERVER_INFO = { name: "memoria-mcp-host-channel", version: "1.0.0" };

/** 计算外部接入凭证令牌的单向 SHA-256 十六进制哈希（数据库仅存该值）。 */
export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 生成带 `mem_mcp_` 前缀的高熵随机令牌，同时产出哈希与掩码展示前缀。 */
export function generateMcpToken(): { token: string; tokenHash: string; tokenMask: string } {
  const raw = randomBytes(MCP_TOKEN_RANDOM_BYTES).toString("base64url");
  const token = `${MCP_TOKEN_PREFIX}${raw}`;
  const tokenMask = `${MCP_TOKEN_PREFIX}${raw.slice(0, 4)}****${raw.slice(-4)}`;
  return { token, tokenHash: hashMcpToken(token), tokenMask };
}

export interface McpHostGatewayDeps {
  db: AppDatabase;
  hostManager: HostManager;
}

const SERVER_INSTRUCTIONS = [
  "本服务端提供经脱敏的受控主机工具：list_hosts、host_read_log、host_exec（不经过内置对话大模型中转）。",
  "所有受控主机的 SSH 凭据、真实地址、端口、登录用户名与代理地址均由服务端托管并脱敏，不会对外暴露。",
  "当用户未明确指定目标受控主机时，必须先调用 list_hosts 列出可见候选并向用户确认目标，禁止盲目猜测执行（即使可见目录仅有 1 台受控主机）。",
  "安全裁决由服务端词法引擎统一执行：三档主机安全画像均可自动执行只读查询；「只读观测」与「标准受控」主机上的变更操作会被立即拒绝且不会进入人工审批，仅「全权自治」主机允许执行变更操作；红线禁令与交互式挂死指令在所有主机上一律硬拦截。",
].join("\n");

const HOST_CONFIRM_REMINDER =
  "严格确认：当用户未明确指名目标受控主机时（即使上述可见目录仅有 1 台受控主机），必须先列出候选主机请用户确认，再调用 host_read_log 或 host_exec，禁止盲目猜测执行。";

/** 未命中与未授权统一使用同一文案：不回显任何主机标识，杜绝存在性侧信道探测。 */
export const HOST_TARGET_UNAVAILABLE_TEXT =
  "目标受控主机不存在或当前外部接入凭证未授权访问，请先调用 list_hosts 核对可见受控主机目录（可使用受控主机 id 或可见范围内的唯一别名）。";

const MCP_TOOL_NAMES = new Set(["list_hosts", "host_read_log", "host_exec"]);

const MCP_TOOL_DEFINITIONS = [
  {
    name: "list_hosts",
    description:
      "列出当前外部接入凭证可见的受控主机目录（仅 id / 别名 / 简介 / 标签 / 主机安全画像 / 已识别的系统类型）。当用户未明确指定目标受控主机时先调用本工具并与用户确认。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      title: "列出可见受控主机",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "host_read_log",
    description:
      "读取可见受控主机上指定日志文件末尾若干行（受服务端词法风险评估与主机安全画像裁决保护；目标受控主机可用 id 或可见范围内的唯一别名指定）。",
    inputSchema: {
      type: "object",
      properties: {
        host_id: {
          type: "string",
          description: "目标受控主机 id 或可见范围内的唯一主机别名（须先通过 list_hosts 核对）",
        },
        path: { type: "string", description: "日志文件绝对路径" },
        lines: { type: "number", description: "读取末尾行数，默认 100，最大 500" },
      },
      required: ["host_id", "path"],
      additionalProperties: false,
    },
    annotations: {
      title: "读取受控主机日志",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "host_exec",
    description:
      "在可见受控主机上执行非交互 Shell 命令（受服务端词法风险评估与主机安全画像裁决保护；「标准受控」主机上的变更操作会 0 等待立即拒绝）。",
    inputSchema: {
      type: "object",
      properties: {
        host_id: {
          type: "string",
          description: "目标受控主机 id 或可见范围内的唯一主机别名（须先通过 list_hosts 核对）",
        },
        command: {
          type: "string",
          description:
            "要执行的 Shell 命令（禁止裸 top / vim / less / 无限 ping 等交互式命令，请改用批处理写法）",
        },
      },
      required: ["host_id", "command"],
      additionalProperties: false,
    },
    annotations: {
      title: "在受控主机执行命令",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

type PublicHost = ReturnType<HostManager["listPublicHosts"]>[number];

/** 解析凭证当前可见受控主机集合：`all` 动态取全量，`subset` 仅取仍存在的已绑定主机。 */
function resolveCredentialVisibleHosts(
  hostManager: HostManager,
  credential: McpCredentialPublicView,
): PublicHost[] {
  const all = hostManager.listPublicHosts();
  if (credential.scope_mode === "all") return all;
  const allowed = new Set(credential.host_ids);
  return all.filter((host) => allowed.has(host.id));
}

/** 列表接口同样自动剔除已被删除的失效受控主机 ID。 */
export function pruneCredentialHostIds(db: AppDatabase, hostIds: readonly string[]): string[] {
  const existing = new Set(db.listHosts().map((h) => h.id));
  return hostIds.filter((id) => existing.has(id));
}

function formatCredentialSessionId(credential: McpCredentialPublicView): string {
  return `mcp:${credential.name} (${credential.id})`;
}

function truncatePreview(text: string): string {
  return text.length > AUDIT_PREVIEW_CHARS ? `${text.slice(0, AUDIT_PREVIEW_CHARS)}…` : text;
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...(headers ?? {}) },
  });
}

function unauthorizedResponse(): Response {
  return jsonResponse(
    { detail: "Unauthorized: 需要有效的 MCP 外部接入凭证 Bearer 令牌" },
    401,
    { "WWW-Authenticate": "Bearer" },
  );
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

interface GatewayContext {
  db: AppDatabase;
  hostManager: HostManager;
  credential: McpCredentialPublicView;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function okResponse(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function renderVisibleHosts(ctx: GatewayContext): string {
  const hosts = resolveCredentialVisibleHosts(ctx.hostManager, ctx.credential);
  if (hosts.length === 0) {
    return "当前外部接入凭证未绑定任何可用的受控主机（无已登记或已授权的受控主机）。请如实告知用户，并建议管理员在系统「MCP 接入」中为该凭证绑定受控主机。";
  }
  // 严格遵循 ADR-0011：host / port / username / proxy_url 绝不进入外部模型上下文。
  const lines = hosts.map(
    (h) =>
      `- [${h.id}] ${h.name}${platformLabel(h.os_info)}${h.description ? `: ${h.description}` : ""} (tags=${h.tags.length > 0 ? h.tags.join("/") : "-"}, securityProfile=${normalizeSecurityProfile(h.security_profile)})`,
  );
  return [
    `当前外部接入凭证（${ctx.credential.name}）可见的受控主机目录（未授权的受控主机不会出现在此目录中）：`,
    ...lines,
    ...(hosts.some((h) => isWindowsHost(h.os_info)) ? [WINDOWS_HOST_GUIDANCE] : []),
    "",
    HOST_CONFIRM_REMINDER,
  ].join("\n");
}

type HostResolution =
  | { ok: true; host: PublicHost }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "ambiguous"; candidates: string[] };

/** 在可见集合内寻址：优先精确匹配 id，未命中再匹配去首尾空白后的唯一主机别名。 */
function resolveTargetHost(visibleHosts: readonly PublicHost[], identifier: string): HostResolution {
  const trimmed = identifier.trim();
  const byId = visibleHosts.find((host) => host.id === trimmed);
  if (byId) return { ok: true, host: byId };

  const byName = visibleHosts.filter((host) => host.name.trim() === trimmed && trimmed !== "");
  if (byName.length === 1) return { ok: true, host: byName[0] };
  if (byName.length > 1) {
    return { ok: false, kind: "ambiguous", candidates: byName.map((host) => host.id) };
  }
  return { ok: false, kind: "not_found" };
}

async function runHostTool(
  kind: "host_read_log" | "host_exec",
  args: { hostIdentifier: string; command?: string; path?: string; lines?: unknown },
  ctx: GatewayContext,
): Promise<ToolCallResult> {
  const started = Date.now();
  const { db, hostManager, credential } = ctx;
  const sessionId = formatCredentialSessionId(credential);
  const redact = hostManager.redactOutput.bind(hostManager);

  const path = args.path ?? "";
  const visibleHosts = resolveCredentialVisibleHosts(hostManager, credential);
  const resolution = resolveTargetHost(visibleHosts, args.hostIdentifier);
  const logRead = kind === "host_read_log"
    ? prepareHostLogRead(resolution.ok ? resolution.host.os_info : undefined, path, args.lines)
    : undefined;
  const commandLabel = logRead?.label ?? args.command ?? "";

  const baseAudit = {
    sessionId,
    channel: "mcp" as const,
    // 未命中/未授权时审计仍记原始入参，故先脱敏再限长，防止超长或敏感标识直落入库。
    hostId: redact(args.hostIdentifier).slice(0, AUDIT_IDENTIFIER_MAX_CHARS),
    hostName: redact(args.hostIdentifier).slice(0, AUDIT_IDENTIFIER_MAX_CHARS),
    toolName: kind,
    command: redact(commandLabel),
  };

  const deny = (
    audit: typeof baseAudit & { riskTier: OperationRiskTier; effectiveProfile: HostSecurityProfile },
    verdict: HostAuditVerdict,
    text: string,
  ): ToolCallResult => {
    // 被拒文本同样经过脱敏与最大字符截断，避免超长命令原样回显。
    const safeText = truncateHostOutput(redact(text));
    db.logHostAudit({
      ...audit,
      verdict,
      durationMs: Date.now() - started,
      outputPreview: truncatePreview(safeText),
    });
    return { content: [{ type: "text", text: safeText }], isError: true };
  };

  if (!resolution.ok) {
    // 寻址失败时尚未确定目标主机：按默认 guarded 画像 + 全局红线规则如实定级该命令的词法风险。
    const lexAssessment = analyzeHostOperation({
      toolName: kind,
      command: kind === "host_exec" ? (args.command ?? "") : undefined,
      path: kind === "host_read_log" ? path : undefined,
      host: {},
      globalDangerousPatterns: hostManager.getDangerousPatterns(),
    });
    const unresolvedAudit = {
      ...baseAudit,
      riskTier: lexAssessment.riskTier,
      effectiveProfile: lexAssessment.effectiveProfile,
    };
    if (resolution.kind === "ambiguous") {
      return deny(
        unresolvedAudit,
        "blocked_policy",
        `目标别名匹配到多台可见受控主机，无法安全定位，请改用受控主机 id 调用（候选 id：${resolution.candidates.join(", ")}）。`,
      );
    }
    return deny(unresolvedAudit, "blocked_policy", HOST_TARGET_UNAVAILABLE_TEXT);
  }

  const targetHost = resolution.host;
  const assessment = analyzeHostOperation({
    toolName: kind,
    command: kind === "host_exec" ? (args.command ?? "") : undefined,
    path: kind === "host_read_log" ? path : undefined,
    host: { id: targetHost.id, securityProfile: targetHost.security_profile, osInfo: targetHost.os_info },
    globalDangerousPatterns: hostManager.getDangerousPatterns(),
  });

  const audit = {
    ...baseAudit,
    hostId: targetHost.id,
    hostName: targetHost.name,
    riskTier: assessment.riskTier,
    effectiveProfile: assessment.effectiveProfile,
  };

  if (assessment.verdict === "deny") {
    if (assessment.reason === "blocked_forbidden") {
      return deny(
        audit,
        "blocked_forbidden",
        `命令 '${commandLabel}' 命中全局红线禁令（forbidden），已在服务端硬拦截，禁止执行。`,
      );
    }
    if (assessment.reason === "blocked_interactive") {
      const guidance =
        assessment.interactive?.guidance ?? "交互式命令在非交互 SSH 会话中会挂死，请改用批处理写法";
      return deny(
        audit,
        "blocked_interactive",
        `命令 '${commandLabel}' 在无交互 MCP 通道下会挂死，已拦截（请改用非交互批处理写法）：${guidance}`,
      );
    }
    return deny(
      audit,
      "blocked_policy",
      `命令 '${commandLabel}' 属于变更操作（risk=${assessment.riskTier}），目标受控主机处于「只读观测」（observe_only）主机安全画像，禁止执行变更操作。`,
    );
  }

  if (assessment.verdict === "ask") {
    // 无交互 Fail-Closed：不创建审批单、不挂起请求、不向 Web/QQ 推送审批。
    return deny(
      audit,
      "blocked_policy",
      `目标受控主机处于「标准受控」（guarded）主机安全画像，MCP 主机通道仅自动放行只读查询指令；命令 '${commandLabel}' 属于变更操作（risk=${assessment.riskTier}），已在无交互通道下 0 等待立即拒绝（不会创建审批单）。如需执行该变更，请由管理员人工执行，或在主机管理中将该受控主机切换为「全权自治」（autonomous）画像。`,
    );
  }

  try {
    const res = await hostManager.runOnHost(targetHost.id, logRead?.command ?? commandLabel);
    // `runOnHost` 已做脱敏，此处幂等再兜底一次后写入审计预览与返回文本。
    const output = redact(res.output);
    db.logHostAudit({
      ...audit,
      verdict: "auto_allowed",
      exitCode: res.exitCode,
      durationMs: Date.now() - started,
      outputPreview: truncatePreview(output),
    });
    const truncated = truncateHostOutput(output);
    return {
      content: [{ type: "text", text: truncated || "(命令执行成功，无标准输出)" }],
      isError: res.exitCode !== 0,
    };
  } catch (err: any) {
    const message = redact(err?.message || String(err));
    db.logHostAudit({
      ...audit,
      verdict: "auto_allowed",
      exitCode: 255,
      durationMs: Date.now() - started,
      outputPreview: truncatePreview(message),
    });
    return {
      content: [{ type: "text", text: truncateHostOutput(`受控主机命令执行异常: ${message}`) }],
      isError: true,
    };
  }
}

async function processMessage(
  raw: unknown,
  ctx: GatewayContext,
): Promise<JsonRpcResponse | null> {
  if (!isPlainObject(raw)) {
    return errorResponse(null, -32600, "Invalid Request");
  }
  const rawId = raw.id;
  const hasId = Object.prototype.hasOwnProperty.call(raw, "id") && rawId !== undefined;
  // JSON-RPC 2.0 / MCP 请求 ID 仅允许字符串或数字（null 也不是合法请求 ID）。
  if (hasId && typeof rawId !== "string" && typeof rawId !== "number") {
    return errorResponse(null, -32600, "Invalid Request");
  }
  const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;

  if (raw.jsonrpc !== "2.0" || typeof raw.method !== "string" || raw.method.trim() === "") {
    return errorResponse(id, -32600, "Invalid Request");
  }
  const method = raw.method;

  // 纯通知（无 id，如 notifications/initialized）：按 Streamable HTTP 规范返回 202 空响应体。
  if (!hasId) return null;

  if (method === "initialize") {
    const params = isPlainObject(raw.params) ? raw.params : {};
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : LATEST_PROTOCOL_VERSION;
    return okResponse(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
      instructions: SERVER_INSTRUCTIONS,
    });
  }

  if (method === "ping") {
    return okResponse(id, {});
  }

  if (method === "tools/list") {
    return okResponse(id, { tools: MCP_TOOL_DEFINITIONS });
  }

  if (method === "tools/call") {
    const params = isPlainObject(raw.params) ? raw.params : {};
    const toolName = typeof params.name === "string" ? params.name.trim() : "";
    if (!toolName) return errorResponse(id, -32602, "Invalid params: missing tool name");
    if (!MCP_TOOL_NAMES.has(toolName)) {
      return errorResponse(id, -32602, `Unknown tool: ${toolName}`);
    }
    const args = isPlainObject(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
    if (toolName === "list_hosts") {
      return okResponse(id, {
        content: [{ type: "text", text: renderVisibleHosts(ctx) }],
        isError: false,
      });
    }
    const hostIdentifier = typeof args.host_id === "string" ? args.host_id.trim() : "";
    if (!hostIdentifier) {
      return errorResponse(id, -32602, "Invalid params: host_id is required");
    }
    if (toolName === "host_read_log") {
      const logPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!logPath) return errorResponse(id, -32602, "Invalid params: path is required");
      return okResponse(
        id,
        await runHostTool("host_read_log", { hostIdentifier, path: logPath, lines: args.lines }, ctx),
      );
    }
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) {
      return errorResponse(id, -32602, "Invalid params: command is required");
    }
    return okResponse(id, await runHostTool("host_exec", { hostIdentifier, command }, ctx));
  }

  return errorResponse(id, -32601, `Method not found: ${method}`);
}

/**
 * 无状态 Streamable HTTP MCP 主机网关入口：
 * Bearer 令牌鉴权 → 刷新 `last_used_at` → 协议方法分发。
 * 不签发、不要求也不存储 `Mcp-Session-Id`。
 */
export async function handleMcpRequest(
  request: Request,
  deps: McpHostGatewayDeps,
): Promise<Response> {
  const token = extractBearerToken(request);
  if (!token) return unauthorizedResponse();
  const credential = deps.db.findMcpCredentialByTokenHash(hashMcpToken(token));
  if (!credential) return unauthorizedResponse();
  deps.db.touchMcpCredentialLastUsed(credential.id);

  const method = request.method.toUpperCase();
  if (method !== "POST") {
    return jsonResponse(
      {
        detail:
          "Method Not Allowed: 本服务端为无状态 MCP 主机通道，仅支持 POST 请求（不提供独立 SSE 推送流，也不支持会话删除）",
      },
      405,
      { Allow: "POST" },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await request.text());
  } catch {
    return jsonResponse(errorResponse(null, -32700, "Parse error"), 400);
  }

  const ctx: GatewayContext = { db: deps.db, hostManager: deps.hostManager, credential };

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return jsonResponse(errorResponse(null, -32600, "Invalid Request"), 400);
    }
    const responses: JsonRpcResponse[] = [];
    let structurallyInvalid = false;
    for (const item of parsed) {
      const res = await processMessage(item, ctx);
      if (res === null) continue;
      if (res.error && res.error.code === -32600) structurallyInvalid = true;
      responses.push(res);
    }
    if (responses.length === 0) return new Response(null, { status: 202 });
    return jsonResponse(responses, structurallyInvalid ? 400 : 200);
  }

  const response = await processMessage(parsed, ctx);
  if (response === null) return new Response(null, { status: 202 });
  const status = response.error?.code === -32600 ? 400 : 200;
  return jsonResponse(response, status);
}
