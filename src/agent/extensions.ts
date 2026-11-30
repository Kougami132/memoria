import { Type } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  section,
  type Extension,
} from "@earendil-works/pi-durable";
import {
  clampProfileToCeiling,
  normalizeSecurityProfile,
  type ConversationScope,
  type HostAuditVerdict,
  type HostChannelKey,
  type HostSecurityProfile,
  type SessionDynamicGrant,
} from "../../shared/types.ts";
import type { AppDatabase } from "../db/database.ts";
import { redactHostOutput, type HostManager } from "../host/executor.ts";
import { CommandGuard, analyzeHostOperation } from "../host/guard.ts";
import type { HybridRagPipeline } from "../rag/hybrid-retriever.ts";
import { MemoriaScopeDoc } from "./documents.ts";
import { executeWebSearch, fetchWebPage } from "./web-search.ts";

/** 把会话通道（`web` / `qq` / `openai`）映射为主机 allowed_channels 键。 */
export function mapChannelToHostKey(channel?: string | null): HostChannelKey {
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

function profileToLegacyMode(profile: HostSecurityProfile): "read_only" | "ask_confirmation" | "unrestricted" {
  switch (profile) {
    case "observe_only":
      return "read_only";
    case "autonomous":
      return "unrestricted";
    default:
      return "ask_confirmation";
  }
}

/** 归一化读取会话级画像：优先 hostSecurityProfiles，兼容旧 hostSecurityModes。 */
function resolveSessionProfile(
  hostId: string,
  profiles: Record<string, HostSecurityProfile> | undefined,
  modes: Record<string, string> | undefined,
): HostSecurityProfile | null {
  const direct = profiles?.[hostId];
  if (direct) return normalizeSecurityProfile(direct);
  const legacy = modes?.[hostId];
  if (legacy) return normalizeSecurityProfile(legacy);
  return null;
}

const AUDIT_PREVIEW_CHARS = 500;

function previewOutput(text: string | null | undefined): string {
  const redacted = redactHostOutput(text ?? "");
  return redacted.length > AUDIT_PREVIEW_CHARS ? `${redacted.slice(0, AUDIT_PREVIEW_CHARS)}…` : redacted;
}

export interface MemoriaExtensionsBundle {
  base: Extension;
  knowledge: Extension;
  host: Extension;
  web: Extension;
  subagent: Extension;
  all: Extension[];
}

export function resolveToolAgentMeta(toolName: string): {
  agent_id: string;
  agent_name: string;
  agent_role: "orchestrator" | "specialist";
} {
  if (toolName === "delegate_subagent") {
    return { agent_id: "subagent", agent_name: "Subagent", agent_role: "specialist" };
  }
  if (
    toolName === "kb_search" ||
    toolName === "kb_read" ||
    toolName === "list_knowledge_bases" ||
    toolName === "search_knowledge_base" ||
    toolName === "read_knowledge_document" ||
    toolName === "delegate_to_knowledge_agent"
  ) {
    return { agent_id: "knowledge_agent", agent_name: "KnowledgeAgent", agent_role: "specialist" };
  }
  if (
    toolName === "host_exec" ||
    toolName === "host_read_log" ||
    toolName === "list_hosts" ||
    toolName === "get_host_info" ||
    toolName === "run_host_command" ||
    toolName === "read_host_log_tail" ||
    toolName === "delegate_to_host_agent"
  ) {
    return { agent_id: "host_agent", agent_name: "HostAgent", agent_role: "specialist" };
  }
  if (
    toolName === "web_search" ||
    toolName === "web_fetch" ||
    toolName === "delegate_to_web_agent"
  ) {
    return { agent_id: "web_agent", agent_name: "WebAgent", agent_role: "specialist" };
  }
  return { agent_id: "main", agent_name: "Agent", agent_role: "orchestrator" };
}

function collectSubagentTrace(entries: readonly any[], parentCallId: string) {
  const sources: any[] = [];
  const spans: any[] = [];
  const toolSpanMap = new Map<string, any>();
  const contextMessages: Array<Record<string, unknown>> = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;

  for (const entry of entries) {
    if (entry.kind === "pi.system") {
      const sysMsg = entry.model?.[0];
      if (sysMsg) {
        const sections = sysMsg.sections ? Object.values(sysMsg.sections).filter(Boolean).join("\n\n") : "";
        const sysContent = typeof sysMsg.content === "string" ? sysMsg.content : "";
        const combined = [sysContent, sections].filter(Boolean).join("\n\n");
        if (combined) {
          contextMessages.push({ role: "system", content: combined });
        }
      }
    } else if (entry.kind === "pi.user") {
      const userMsg = entry.model?.[0];
      const text =
        typeof userMsg?.content === "string"
          ? userMsg.content
          : Array.isArray(userMsg?.content)
            ? userMsg.content
                .filter((b: any) => b.type === "text")
                .map((b: any) => b.text)
                .join("\n")
            : "";
      contextMessages.push({ role: "user", content: text });
    } else if (entry.kind === "pi.assistant") {
      const asst = entry.model?.[0];
      if (!asst || asst.stopReason === "error") continue;
      const inp = Number(asst.usage?.input ?? 0);
      const out = Number(asst.usage?.output ?? 0);
      const tot = Number(asst.usage?.totalTokens ?? inp + out);
      const genUsage =
        inp > 0 || out > 0 || tot > 0
          ? { prompt_tokens: inp, completion_tokens: out, total_tokens: tot }
          : null;
      if (genUsage) {
        promptTokens += inp;
        completionTokens += out;
        totalTokens += tot;
      }

      const blocks = Array.isArray(asst.content) ? asst.content : [];
      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const toolCalls: any[] = [];
      for (const b of blocks) {
        if (b.type === "thinking" && b.thinking) thinkingParts.push(b.thinking);
        else if (b.type === "text" && b.text) textParts.push(b.text);
        else if (b.type === "toolCall") toolCalls.push(b);
      }

      const startedMs = typeof asst.timestamp === "number" ? asst.timestamp : undefined;
      const durationMs = typeof asst.durationMs === "number" ? asst.durationMs : null;
      const endedMs =
        startedMs !== undefined ? startedMs + (durationMs !== null ? durationMs : 0) : undefined;
      const thought = thinkingParts.join("\n\n").trim();
      const content = textParts.join("\n").trim();
      const genToolCalls = toolCalls.map((tc) => ({
        id: tc.id || `sub_call_${entry.id}`,
        name: tc.name,
        arguments: tc.arguments,
      }));
      const genOutput: Record<string, unknown> = {};
      if (thought) genOutput.thought = thought;
      if (genToolCalls.length > 0) {
        genOutput.tool_calls = genToolCalls;
      }
      if (content) genOutput.content = content;
      if (genUsage) genOutput.usage = genUsage;

      spans.push({
        id: `sub_gen_${entry.id}`,
        parent_id: parentCallId,
        type: "generation",
        name: asst.model || "llm",
        agent_id: "subagent",
        agent_name: "Subagent",
        agent_role: "specialist",
        started_at: startedMs !== undefined ? new Date(startedMs).toISOString() : undefined,
        ended_at: endedMs !== undefined ? new Date(endedMs).toISOString() : new Date().toISOString(),
        duration_ms: durationMs,
        reasoning: thought || null,
        usage: genUsage,
        data: {
          input: [...contextMessages],
          output: Object.keys(genOutput).length > 0 ? genOutput : content || null,
        },
      });

      contextMessages.push({
        role: "assistant",
        ...(content ? { content } : {}),
        ...(genToolCalls.length > 0 ? { tool_calls: genToolCalls } : {}),
      });

      for (const tc of toolCalls) {
        const roleMeta = resolveToolAgentMeta(tc.name);
        const toolSpan = {
          id: tc.id || `sub_call_${entry.id}`,
          parent_id: parentCallId,
          type: "tool",
          name: tc.name,
          agent_id: roleMeta.agent_id,
          agent_name: roleMeta.agent_name,
          agent_role: roleMeta.agent_role,
          started_at: endedMs !== undefined ? new Date(endedMs).toISOString() : undefined,
          data: { input: tc.arguments } as Record<string, unknown>,
        };
        spans.push(toolSpan);
        if (tc.id) toolSpanMap.set(tc.id, toolSpan);
      }
    } else if (entry.kind === "pi.tool-result") {
      const toolMsg = entry.model?.[0];
      if (!toolMsg) continue;
      const outText = Array.isArray(toolMsg.content)
        ? toolMsg.content
            .filter((b: any) => b.type === "text")
            .map((b: any) => b.text)
            .join("\n")
        : "";
      contextMessages.push({
        role: "tool",
        tool_call_id: toolMsg.toolCallId,
        name: toolMsg.toolName,
        content: outText,
      });
      const span = toolSpanMap.get(toolMsg.toolCallId);
      if (span) {
        span.data.output = outText;
        span.ended_at =
          typeof toolMsg.timestamp === "number"
            ? new Date(toolMsg.timestamp).toISOString()
            : new Date().toISOString();
        if (typeof toolMsg.durationMs === "number") {
          span.duration_ms = toolMsg.durationMs;
        }
        if (toolMsg.details) {
          span.data.details = toolMsg.details;
          const maybeSources = (toolMsg.details as any)?.sources;
          if (Array.isArray(maybeSources)) {
            sources.push(...maybeSources);
          }
        }
        if (toolMsg.isError) {
          span.error = outText || "Tool execution failed";
        }
      }
    }
  }

  const usage =
    promptTokens > 0 || completionTokens > 0 || totalTokens > 0
      ? { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens }
      : null;

  return { sources, spans, usage };
}

function extractAssistantText(entryRecord: { model?: readonly any[] } | undefined): string {
  const msg = entryRecord?.model?.[0];
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b: any) => b.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("\n")
    .trim();
}

export function createMemoriaExtensions(
  db: AppDatabase,
  pipeline: HybridRagPipeline,
  hostManager: HostManager,
): MemoriaExtensionsBundle {
  const base = defineExtension({
    name: "memoria-base",
    sections: [
      section(
        "system_instructions",
        () => {
          const eff = db.getEffectiveSettings();
          return eff.system_prompt;
        },
        { tag: false },
      ),
    ],
  });

  const knowledge = defineExtension({
    name: "knowledge",
    sections: [
      section("knowledge_bases", async (input, context) => {
        const scope = await input.read.snapshot(MemoriaScopeDoc, input.conversationId, context);
        const kbIds = scope?.kbIds ?? [];
        if (kbIds.length === 0) return undefined;
        const allKbs = db.listKBs().filter((kb) => kbIds.includes(kb.id));
        if (allKbs.length === 0) return undefined;
        const lines = allKbs.map(
          (kb) => `- [${kb.id}] ${kb.name}${kb.description ? `: ${kb.description}` : ""} (type=${kb.type})`,
        );
        return `当前会话已挂载以下知识库，可使用 kb_search (向量+BM25混合检索) 与 kb_read (全文阅读) 检索资料：\n${lines.join("\n")}`;
      }),
    ],
    tools: [
      defineTool({
        name: "kb_search",
        description: "在当前会话已启用的知识库中执行向量与 FTS5 BM25 混合检索 (RRF 融合)，返回高相关片段",
        parameters: Type.Object({
          query: Type.String({ description: "检索关键词或语义问题" }),
          kb_id: Type.Optional(Type.String({ description: "可选限定特定知识库 ID" })),
          top_k: Type.Optional(Type.Number({ description: "返回条数，默认 5" })),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const scope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
          const allowedKbs = scope?.kbIds ?? [];
          if (allowedKbs.length === 0) {
            return {
              content: [{ type: "text", text: "当前会话未挂载任何知识库。" }],
              isError: true,
            };
          }
          const targetKbs = args.kb_id
            ? allowedKbs.filter((id) => id === args.kb_id)
            : allowedKbs;
          if (targetKbs.length === 0) {
            return {
              content: [{ type: "text", text: `知识库 ${args.kb_id} 未在当前会话启用。` }],
              isError: true,
            };
          }

          const { chunks: hits, degradedReason } = await pipeline.retrieveDetailed({
            kbIds: targetKbs,
            query: args.query,
            topK: args.top_k,
          });

          const sources = hits.map((r) => ({
            text: r.text,
            score: r.score,
            doc_id: r.doc_id,
            kb_id: r.kb_id,
            filename: r.filename,
            path: r.path ?? null,
            source: r.source,
          }));
          await api.details({ sources, degraded_reason: degradedReason ?? null }, context);

          // 降级时必须告知模型：关键词检索的召回范围比向量检索窄，避免其过度断言。
          const degradedNote = degradedReason
            ? `⚠️ 向量检索不可用（${degradedReason}），本次结果仅来自关键词（BM25）匹配，召回可能不完整。若未找到相关内容，请告知用户知识库检索已降级，不要自行推测。\n\n`
            : "";

          if (hits.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: degradedNote
                    ? `${degradedNote}未找到与 "${args.query}" 相关的知识库片段。`
                    : `未找到与 "${args.query}" 相关的知识库片段。`,
                },
              ],
            };
          }

          const formatted =
            degradedNote +
            hits
              .map(
                (r, i) =>
                  `[#${i + 1}] (${r.filename}, score=${r.score}, doc_id=${r.doc_id}, kb_id=${r.kb_id}):\n${r.text}`,
              )
              .join("\n\n---\n\n");
          return {
            content: [{ type: "text", text: formatted }],
          };
        },
      }),
      defineTool({
        name: "kb_read",
        description: "读取当前会话已启用知识库中指定文档的全文或片段内容（防切片截断）",
        parameters: Type.Object({
          doc_id: Type.String({ description: "文档 ID" }),
          max_chars: Type.Optional(Type.Number({ description: "最大读取字符数，默认 4000" })),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const scope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
          const allowedKbs = new Set(scope?.kbIds ?? []);
          const doc = db.raw
            .prepare("SELECT id, kb_id, filename, content FROM kb_documents WHERE id = ?")
            .get(args.doc_id) as { id: string; kb_id: string; filename: string; content: string } | undefined;
          if (!doc || !allowedKbs.has(doc.kb_id)) {
            return {
              content: [{ type: "text", text: `文档 ${args.doc_id} 不存在或未在当前会话授权。` }],
              isError: true,
            };
          }
          const maxChars = args.max_chars ?? 4000;
          const sliced = doc.content.slice(0, maxChars);
          return {
            content: [{ type: "text", text: `# ${doc.filename}\n\n${sliced}` }],
          };
        },
      }),
    ],
  });

  /**
   * host_exec 与 host_read_log 的统一受控执行入口：
   * 1) 解析根会话最新作用域（子会话实时感知运行中途授予的动态授权）；
   * 2) 通道校验（`allowed_channels`），未开放即 `blocked_channel`；
   * 3) 统一安全评估，`ask` 走审批（`openai_api` 无交互 0ms Fail-Closed）；
   * 4) 所有出口分支落盘 `host_audit_logs`（含脱敏截断输出预览）。
   */
  const runGuardedHostOperation = async (
    kind: "host_exec" | "host_read_log",
    args: { host_id: string; command?: string; path?: string; lines?: number },
    api: any,
    context: any,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> => {
    const started = Date.now();
    const scope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
    const ownSummary = db.getConversation(String(api.conversationId));
    const rootId = scope?.rootConversationId ?? ownSummary?.id ?? String(api.conversationId);
    const rootSummary = db.getConversation(rootId) ?? ownSummary;
    const rootScope = rootSummary?.scope;
    const effectiveChannel: HostChannelKey =
      scope?.channel ?? mapChannelToHostKey(rootSummary?.channel ?? ownSummary?.channel ?? "web");
    const hostIds = rootScope?.hostIds ?? scope?.hostIds ?? [];
    const profiles = rootScope?.hostSecurityProfiles ?? scope?.hostSecurityProfiles ?? {};
    const modes = rootScope?.hostSecurityModes ?? scope?.hostSecurityModes ?? {};
    const grants = (rootScope?.hostDynamicGrants ?? scope?.hostDynamicGrants ?? []) as SessionDynamicGrant[];
    const isChild = rootSummary ? Number(rootSummary.durableId) !== Number(api.conversationId) : false;
    const commandLabel =
      kind === "host_read_log"
        ? `tail -n ${Math.min(500, Math.max(1, args.lines ?? 100))} ${args.path ?? ""}`.trim()
        : (args.command ?? "");

    const targetHost = hostManager.getDecryptedHost(args.host_id);
    if (!targetHost) {
      db.logHostAudit({
        sessionId: rootId,
        channel: effectiveChannel,
        hostId: args.host_id,
        hostName: args.host_id,
        toolName: kind,
        command: commandLabel,
        riskTier: "observe",
        effectiveProfile: "guarded",
        verdict: "blocked_policy",
        durationMs: Date.now() - started,
      });
      return {
        content: [{ type: "text", text: `主机 ${args.host_id} 不存在。` }],
        isError: true,
      };
    }

    const assessment = analyzeHostOperation({
      toolName: kind,
      command: args.command,
      path: args.path,
      host: {
        id: targetHost.id,
        securityProfile: targetHost.security_profile,
        defaultCwd: targetHost.default_cwd || "/",
        writablePaths: targetHost.writable_paths ?? ["/tmp"],
        sensitivePaths: targetHost.sensitive_paths ?? [],
        customRules: targetHost.custom_rules ?? [],
      },
      sessionProfile: resolveSessionProfile(targetHost.id, profiles, modes),
      dynamicGrants: grants.filter((g) => g.hostId === targetHost.id),
      globalDangerousPatterns: hostManager.getDangerousPatterns(),
      globalSensitivePaths: hostManager.getSensitivePaths(),
    });

    const auditBase = {
      sessionId: rootId,
      channel: effectiveChannel,
      hostId: targetHost.id,
      hostName: targetHost.name,
      toolName: kind,
      command: commandLabel,
      riskTier: assessment.riskTier,
      effectiveProfile: assessment.effectiveProfile,
    };
    const deny = (verdict: HostAuditVerdict, text: string) => {
      db.logHostAudit({ ...auditBase, verdict, durationMs: Date.now() - started });
      return { content: [{ type: "text" as const, text }], isError: true };
    };

    if (!targetHost.allowed_channels.includes(effectiveChannel)) {
      return deny(
        "blocked_channel",
        `主机 ${targetHost.name} 未向当前通道（${effectiveChannel}）开放，主机操作已被拒绝。`,
      );
    }
    if (!hostIds.includes(args.host_id)) {
      return deny("blocked_policy", `主机 ${args.host_id} 未在当前会话启用。`);
    }
    if (assessment.verdict === "deny") {
      if (assessment.reason === "blocked_forbidden") {
        return deny(
          "blocked_forbidden",
          `Command execution blocked: potentially dangerous pattern detected in '${commandLabel}'`,
        );
      }
      if (assessment.reason === "blocked_interactive") {
        return deny(
          "blocked_interactive",
          `Command '${commandLabel}' blocked: ${assessment.interactive?.guidance ?? "交互式命令在非交互 SSH 会话中会挂死"}`,
        );
      }
      return deny(
        "blocked_policy",
        `Command execution blocked by host security profile '${assessment.effectiveProfile}': '${commandLabel}' classified as risk '${assessment.riskTier}'${assessment.crossesWritableBoundary ? " (crosses writable boundary)" : ""}`,
      );
    }

    let auditVerdict: HostAuditVerdict;
    let approvalId: string | null = null;
    let rejectReason: string | null = null;

    if (assessment.verdict === "ask") {
      // /v1 等无交互通道：绝不允许挂起等待审批，0ms 立即 Fail-Closed。
      if (effectiveChannel === "openai_api") {
        return deny(
          "blocked_channel",
          `当前 /v1 无交互通道不支持人工审批，命令 '${commandLabel}' 已被策略拒绝（风险等级 ${assessment.riskTier}）。请仅使用当前安全画像允许的只读或可自动执行指令完成回答。`,
        );
      }
      const toolCallId = api.callId ? String(api.callId) : undefined;
      const approval = hostManager.approvalManager.createApproval({
        conversationId: rootId,
        childConversationId: isChild ? String(api.conversationId) : null,
        toolCallId,
        hostId: targetHost.id,
        hostName: targetHost.name,
        toolName: kind,
        command: commandLabel,
        riskTier: assessment.riskTier,
        actionSignature: assessment.actionSignature,
        crossesWritableBoundary: assessment.crossesWritableBoundary,
      });
      approvalId = approval.id;
      const pendingDetails = {
        approval_id: approval.id,
        tool_call_id: approval.tool_call_id,
        host_id: targetHost.id,
        host_name: targetHost.name,
        command: commandLabel,
        status: "pending_approval",
        risk_tier: assessment.riskTier,
        action_signature: assessment.actionSignature,
        crosses_writable_boundary: assessment.crossesWritableBoundary,
      };
      await api.details(pendingDetails, context);
      const decision = await hostManager.approvalManager.waitForDecision(approval.id, context.abortSignal);
      if (decision !== "approved") {
        const record = hostManager.approvalManager.getApproval(approval.id);
        rejectReason = record?.reject_reason ?? null;
        db.logHostAudit({
          ...auditBase,
          verdict: decision === "timeout" ? "timeout" : "rejected",
          approvalId,
          rejectReason,
          durationMs: Date.now() - started,
        });
        await api.details(
          {
            host_id: targetHost.id,
            host_name: targetHost.name,
            command: commandLabel,
            status: decision,
          },
          context,
        );
        const text =
          decision === "timeout"
            ? `命令 '${commandLabel}' 未获批准（审批超时）。`
            : `命令未获批准（用户拒绝执行${rejectReason ? `，指导意见：${rejectReason}` : ""}）。`;
        return { content: [{ type: "text" as const, text }], isError: true };
      }
      auditVerdict = "approved";
      // 审批通过后立即把 details 切到 running（清掉 approval_id），避免轮询 /messages 仍看到待审批卡片。
      await api.details(
        {
          host_id: targetHost.id,
          host_name: targetHost.name,
          command: commandLabel,
          status: "running",
        },
        context,
      );
    } else {
      auditVerdict = assessment.reason === "session_granted" ? "session_granted" : "auto_allowed";
    }

    try {
      const execCommand =
        kind === "host_read_log"
          ? `tail -n ${Math.min(500, Math.max(1, args.lines ?? 100))} "${String(args.path ?? "").replace(/(["\\$`])/g, "\\$1")}"`
          : (args.command ?? "");
      const res = await hostManager.runOnHost(targetHost.id, execCommand);
      db.logHostAudit({
        ...auditBase,
        verdict: auditVerdict,
        approvalId,
        exitCode: res.exitCode,
        durationMs: Date.now() - started,
        outputPreview: previewOutput(res.output),
      });
      await api.details(
        {
          host_id: targetHost.id,
          host_name: targetHost.name,
          command: commandLabel,
          exit_code: res.exitCode,
          status: "completed",
        },
        context,
      );
      const truncated = new CommandGuard().truncateOutput(res.output);
      return {
        content: [{ type: "text" as const, text: truncated || "(命令执行成功，无标准输出)" }],
        isError: res.exitCode !== 0,
      };
    } catch (err: any) {
      const message = err?.message || String(err);
      db.logHostAudit({
        ...auditBase,
        verdict: auditVerdict,
        approvalId,
        exitCode: 255,
        durationMs: Date.now() - started,
        outputPreview: previewOutput(message),
      });
      return {
        content: [{ type: "text" as const, text: `主机命令执行异常: ${message}` }],
        isError: true,
      };
    }
  };

  const host = defineExtension({
    name: "host",
    sections: [
      section("controlled_hosts", async (input, context) => {
        const scope = await input.read.snapshot(MemoriaScopeDoc, input.conversationId, context);
        const ownSummary = db.getConversation(String(input.conversationId));
        const rootId = scope?.rootConversationId ?? ownSummary?.id ?? String(input.conversationId);
        const rootSummary = db.getConversation(rootId) ?? ownSummary;
        const rootScope = rootSummary?.scope;
        const channel: HostChannelKey =
          scope?.channel ?? mapChannelToHostKey(rootSummary?.channel ?? ownSummary?.channel ?? "web");
        const hostIds = rootScope?.hostIds ?? scope?.hostIds ?? [];
        const profiles = rootScope?.hostSecurityProfiles ?? scope?.hostSecurityProfiles ?? {};
        const modes = rootScope?.hostSecurityModes ?? scope?.hostSecurityModes ?? {};
        if (hostIds.length === 0) return undefined;
        const hosts = hostManager
          .listPublicHosts()
          .filter((h) => hostIds.includes(h.id) && h.allowed_channels.includes(channel));
        if (hosts.length === 0) return undefined;
        const lines = hosts.map((h) => {
          const hostProfile = normalizeSecurityProfile(h.security_profile);
          const effective = clampProfileToCeiling(
            hostProfile,
            resolveSessionProfile(h.id, profiles, modes),
          );
          const writable = (h.writable_paths ?? []).join(",") || "/tmp";
          const interactiveNote = channel === "openai_api" ? "，无交互通道：不得请求人工审批" : "";
          return `- [${h.id}] ${h.name} (${h.username}@${h.host}:${h.port}, effectiveProfile=${effective}, cwd=${h.default_cwd || "/"}, writable_paths=${writable}${interactiveNote})`;
        });
        return [
          `当前会话已挂载以下受控主机（通道=${channel}），可使用 host_exec 与 host_read_log 执行诊断：`,
          ...lines,
          "执行准则：禁止使用裸 top/less/ping 等交互式命令，请改用批处理写法（如 top -b -n 1、ping -c 4）；需要人工确认的高危操作会进入审批流。",
        ].join("\n");
      }),
    ],
    tools: [
      defineTool({
        name: "host_exec",
        description:
          "在已授权的受控主机上执行 Shell 命令（受四档安全画像 × 五级风险矩阵、路径双守卫与审批流保护）",
        parameters: Type.Object({
          host_id: Type.String({ description: "目标受控主机 ID" }),
          command: Type.String({ description: "要执行的命令" }),
        }),
        execute: async (args, api, context) =>
          runGuardedHostOperation("host_exec", { host_id: args.host_id, command: args.command }, api, context),
      }),
      defineTool({
        name: "host_read_log",
        description: "安全读取受控主机上指定日志文件末尾若干行（统一路径守卫与审批保护）",
        parameters: Type.Object({
          host_id: Type.String({ description: "目标受控主机 ID" }),
          path: Type.String({ description: "日志文件路径" }),
          lines: Type.Optional(Type.Number({ description: "读取末尾行数，默认 100" })),
        }),
        replay: "safe",
        execute: async (args, api, context) =>
          runGuardedHostOperation(
            "host_read_log",
            { host_id: args.host_id, path: args.path, lines: args.lines },
            api,
            context,
          ),
      }),
    ],
  });

  const web = defineExtension({
    name: "web",
    tools: [
      defineTool({
        name: "web_search",
        description: "搜索互联网公开网页与技术文档（支持 DuckDuckGo / Tavily / SearXNG）",
        parameters: Type.Object({
          query: Type.String({ description: "搜索关键词" }),
          max_results: Type.Optional(Type.Number({ description: "最大结果数，默认 5" })),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const eff = db.getEffectiveSettings();
          const res = await executeWebSearch({
            query: args.query,
            provider: eff.web_search_provider,
            apiKey: eff.web_search_api_key,
            endpoint: eff.web_search_endpoint,
            maxResults: args.max_results ?? 5,
          });
          if (!res.success) {
            return {
              content: [{ type: "text", text: `联网搜索失败 (${res.provider}): ${res.error}` }],
              isError: true,
            };
          }
          const sources = res.results.map((item, idx) => ({
            type: "web",
            title: item.title,
            url: item.url,
            text: item.snippet,
            score: Number((1 - idx * 0.05).toFixed(2)),
            doc_id: item.url,
            filename: item.title,
          }));
          await api.details({ sources }, context);

          if (res.results.length === 0) {
            return {
              content: [{ type: "text", text: `未找到与 "${args.query}" 相关的网页结果。` }],
            };
          }
          const formatted = res.results
            .map((item, i) => `[#${i + 1}] ${item.title}\nURL: ${item.url}\n摘要: ${item.snippet}`)
            .join("\n\n");
          return {
            content: [{ type: "text", text: formatted }],
          };
        },
      }),
      defineTool({
        name: "web_fetch",
        description: "抓取指定公开网页 URL 的正文文本内容",
        parameters: Type.Object({
          url: Type.String({ description: "要抓取的网页 URL" }),
          max_chars: Type.Optional(Type.Number({ description: "最大字符数，默认 6000" })),
        }),
        replay: "safe",
        execute: async (args) => {
          try {
            const content = await fetchWebPage(args.url, args.max_chars ?? 6000);
            return {
              content: [{ type: "text", text: content || "(网页正文为空)" }],
            };
          } catch (err: any) {
            return {
              content: [{ type: "text", text: `抓取网页失败: ${err?.message || err}` }],
              isError: true,
            };
          }
        },
      }),
    ],
  });

  const subagent: Extension = defineExtension({
    name: "subagent",
    tools: [
      defineTool({
        name: "delegate_subagent",
        description:
          "将需要多步排障、大量日志分析或独立深度检索的子任务委派给隔离的 Subagent 子会话执行，仅返回最终结论以保持当前上下文干净。",
        parameters: Type.Object({
          task: Type.String({ description: "完整、自包含的子任务说明与目标" }),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          const parentScope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
          const parentAgent = await api.agent(context);
          const parentSummary = db.getConversation(String(api.conversationId));
          const rootConversationId =
            parentScope?.rootConversationId ?? parentSummary?.id ?? String(api.conversationId);
          const channel: HostChannelKey =
            parentScope?.channel ??
            mapChannelToHostKey(parentSummary?.channel ?? "web");
          const childScopeConfig: ConversationScope = {
            kbIds: [...(parentScope?.kbIds ?? [])],
            hostIds: [...(parentScope?.hostIds ?? [])],
            hostSecurityModes: { ...(parentScope?.hostSecurityModes ?? {}) },
            hostSecurityProfiles: { ...(parentScope?.hostSecurityProfiles ?? {}) },
            hostDynamicGrants: [...(parentScope?.hostDynamicGrants ?? [])],
            webSearch: Boolean(parentScope?.webSearch),
            subagentEnabled: false,
          };
          const childExtensions = resolveExtensionsForScope(childScopeConfig, {
            base,
            knowledge,
            host,
            web,
            subagent,
            all: [base, knowledge, host, web, subagent],
          });

          const childId = await api.commit(async (tx) => {
            const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
            if (existing !== undefined) {
              const existingScope = await tx.doc(MemoriaScopeDoc, existing.id);
              existingScope.rootConversationId = rootConversationId;
              existingScope.channel = channel;
              existingScope.hostSecurityProfiles = { ...childScopeConfig.hostSecurityProfiles };
              existingScope.hostDynamicGrants = [...(childScopeConfig.hostDynamicGrants ?? [])];
              return existing.id;
            }

            const created = await tx.createConversation({
              ownership: { kind: "task", taskId: api.taskId },
            });
            const childScope = await tx.doc(MemoriaScopeDoc, created.id);
            childScope.kbIds = childScopeConfig.kbIds;
            childScope.hostIds = childScopeConfig.hostIds;
            childScope.hostSecurityModes = childScopeConfig.hostSecurityModes;
            childScope.hostSecurityProfiles = { ...childScopeConfig.hostSecurityProfiles };
            childScope.hostDynamicGrants = [...(childScopeConfig.hostDynamicGrants ?? [])];
            childScope.rootConversationId = rootConversationId;
            childScope.channel = channel;
            childScope.webSearch = childScopeConfig.webSearch;
            childScope.subagentEnabled = false;
            await configure(tx, created.id, {
              ...(parentAgent.model ? { model: parentAgent.model } : {}),
              thinkingLevel: parentAgent.thinkingLevel === "off" ? null : parentAgent.thinkingLevel,
              extensions: childExtensions,
            });
            return created.id;
          }, context);

          await api.details({ conversationId: Number(childId), task: args.task }, context);

          const childHandle = await api.conversation(childId, context);
          if (!childHandle) {
            return {
              content: [{ type: "text", text: "无法获取子会话句柄" }],
              isError: true,
            };
          }

          const submission = await childHandle.submit(
            {
              type: "input",
              content: args.task,
              requestId: `subagent:${api.taskId}`,
            },
            context,
          );
          const settled = await submission.wait(context);
          const childEntries = await api.commit(
            async (tx) => (await tx.scanEntries({ conversationId: childId, order: "ascending" }, 200)).items,
            context,
          );
          const childTrace = collectSubagentTrace(childEntries, api.callId);
          const detailsPayload = {
            conversationId: Number(childId),
            task: args.task,
            sources: childTrace.sources,
            usage: childTrace.usage,
            spans: childTrace.spans,
          };
          await api.details(detailsPayload, context);

          if (settled.status === "done" && settled.type === "input") {
            const answerEntry = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
            const text = extractAssistantText(answerEntry);
            return {
              content: [{ type: "text", text: text || "(子智能体已完成任务，无文本输出)" }],
              details: detailsPayload,
            };
          }
          return {
            content: [{ type: "text", text: `子智能体未完成: ${settled.status}` }],
            isError: true,
            details: detailsPayload,
          };
        },
      }),
    ],
  });

  return {
    base,
    knowledge,
    host,
    web,
    subagent,
    all: [base, knowledge, host, web, subagent],
  };
}

export function resolveExtensionsForScope(
  scope: ConversationScope,
  bundle: MemoriaExtensionsBundle,
): Extension[] {
  const selected: Extension[] = [bundle.base];
  if (scope.kbIds && scope.kbIds.length > 0) {
    selected.push(bundle.knowledge);
  }
  if (scope.hostIds && scope.hostIds.length > 0) {
    selected.push(bundle.host);
  }
  if (scope.webSearch) {
    selected.push(bundle.web);
  }
  if (scope.subagentEnabled !== false) {
    selected.push(bundle.subagent);
  }
  return selected;
}
