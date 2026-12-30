import { Type } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionTask,
  GenerationTask,
  configure,
  defineExtension,
  defineTool,
  hook,
  section,
  wrapTool,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  channelToHostKey,
  normalizeSecurityProfile,
  type ConversationScope,
  type HostAuditVerdict,
  type HostChannelKey,
  type SessionDynamicGrant,
} from "../../shared/types.ts";
import type { AppDatabase } from "../db/database.ts";
import type { HostManager } from "../host/executor.ts";
import { analyzeHostOperation } from "../host/guard.ts";
import type { HybridRagPipeline } from "../rag/hybrid-retriever.ts";
import { MemoriaScopeDoc, type MemoriaScopeDocState } from "./documents.ts";
import { executeWebSearch, fetchWebPage } from "./web-search.ts";
import {
  createReadResultTool,
  handleAfterTools,
  offloadSingleResult,
  resolveBudget,
  safeBeforeRequestFallback,
  verifyBeforeRequest,
  type ToolResultService,
} from "./tool-results.ts";

/** 预算内的工具结果可能占用的 UTF-8 字节与行数，抬高 pi 默认的 50 KiB / 2,000 行兜底上限。 */
const RESULT_OUTPUT_LIMITS = { maxBytes: 1_000_000, maxLines: 100_001 };

const AUDIT_PREVIEW_CHARS = 500;

function truncatePreview(text: string): string {
  return text.length > AUDIT_PREVIEW_CHARS ? `${text.slice(0, AUDIT_PREVIEW_CHARS)}…` : text;
}

/**
 * 主会话资源发现扩展的系统提示词切片：只声明渐进披露与严格确认铁律，
 * 绝不包含任何具体知识库名称、主机别名、ID 或数量。
 */
const RESOURCE_DISCOVERY_PROMPT = [
  "你可以按需发现并激活私有资源（知识库与受控主机），但默认对它们保持零知情：未激活的资源不会出现在上下文中，也不提供执行工具。",
  "",
  "1. 普通闲聊、通用知识问答或代码编写请直接回答，禁止调用 list_knowledge_bases 或 list_hosts。",
  "2. 仅当用户意图明确涉及检索私有知识库文档，或连接、部署、排查受控主机（VPS），且目标尚未在当前会话激活时，才调用对应的 list_knowledge_bases 或 list_hosts 查询可用目录。",
  "3. 严格确认铁律：只有当用户在消息中明确说出了目标知识库或主机的名称或唯一可辨识特征（或明确回复确认了上一轮列出的候选），且唯一匹配时，才允许调用 activate_knowledge_base 或 activate_host 激活并在同一轮继续执行；只要用户未明确指明具体哪一个知识库或哪台主机（即使目录中总共只有 1 个），或存在多个可能匹配项，严禁调用 activate_*，必须先列出候选名称与简介，请用户在下一轮确认。",
  "4. 激活后的资源会持续驻留当前会话，后续追问无需重复激活；子智能体不提供发现与激活工具，只继承父会话已激活的资源。",
].join("\n");

const KB_CONFIRM_REMINDER =
  "严格确认：只有用户在消息中明确点名唯一匹配的知识库，或明确确认了上述候选之一时，才可调用 activate_knowledge_base；用户未明确点名时必须先列出候选请用户确认，禁止自动激活（即使目录中只有 1 个知识库）。";

const HOST_CONFIRM_REMINDER =
  "严格确认：只有用户在消息中明确点名唯一匹配的受控主机，或明确确认了上述候选之一时，才可调用 activate_host；用户未明确点名时必须先列出候选请用户确认，禁止自动激活（即使目录中只有 1 台主机）。";

/** 从会话作用域文档投影出纯业务作用域（不含历史画像字段）。 */
function scopeFromDocState(doc: MemoriaScopeDocState): ConversationScope {
  return {
    kbIds: [...(doc.kbIds ?? [])],
    hostIds: [...(doc.hostIds ?? [])],
    hostDynamicGrants: [...(doc.hostDynamicGrants ?? [])],
    webSearch: Boolean(doc.webSearch),
    subagentEnabled: doc.subagentEnabled !== false,
  };
}

function uniqueIds(ids: readonly string[]): string[] {
  return Array.from(new Set(ids.filter((id) => typeof id === "string" && id.trim() !== "")));
}

export interface MemoriaExtensionsBundle {
  base: Extension;
  discovery: Extension;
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
    toolName === "activate_knowledge_base" ||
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
    toolName === "activate_host" ||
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

function collectSubagentTrace(
  entries: readonly any[],
  parentCallId: string,
  pendingReplacements: ReadonlyArray<{ entryId: number; text: string }> = [],
) {
  const sources: any[] = [];
  const spans: any[] = [];
  const toolSpanMap = new Map<string, any>();
  const contextMessages: Array<Record<string, unknown>> = [];
  // 子会话同样按生效的上下文替换重建模型输入；替换从被替换条目生效（模型在下一次请求里就收到它）。
  // 尚未补交的待恢复替换与已落盘的替换记录一样生效：模型当时收到的就是预览。
  const effectiveByEntry = new Map<number, string>();
  for (const pending of pendingReplacements) {
    effectiveByEntry.set(Number(pending.entryId), pending.text);
  }
  for (const entry of entries) {
    if (!Array.isArray(entry.edits)) continue;
    for (const edit of entry.edits) {
      if (!edit || edit.target === undefined) continue;
      const replacement =
        edit.action === "omit"
          ? ""
          : (edit.messages?.[0]?.content ?? [])
              .filter((b: any) => b?.type === "text")
              .map((b: any) => b.text)
              .join("");
      effectiveByEntry.set(Number(edit.target), replacement);
    }
  }
  const cloneContext = () => contextMessages.map((message) => ({ ...message }));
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
          input: cloneContext(),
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
      const effectiveText = effectiveByEntry.has(Number(entry.id))
        ? effectiveByEntry.get(Number(entry.id))!
        : outText;
      contextMessages.push({
        role: "tool",
        tool_call_id: toolMsg.toolCallId,
        name: toolMsg.toolName,
        content: effectiveText,
      });
      const span = toolSpanMap.get(toolMsg.toolCallId);
      if (span) {
        span.data.output = effectiveText;
        if (effectiveText !== outText) span.data.original_output = outText;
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
  toolResults: ToolResultService,
): MemoriaExtensionsBundle {
  /** 由 `createMemoriaExtensions` 末尾回填：发现/激活工具需要按最新作用域重新解析扩展集。 */
  let bundle!: MemoriaExtensionsBundle;

  /** 所属主会话的持久化会话 ID：只用于管理清理范围，不授予跨会话读取权限。 */
  const ownerConversationOf = async (api: any, context: any): Promise<string> => {
    const scope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
    const own = db.getConversation(String(api.conversationId));
    const rootId = scope?.rootConversationId ?? own?.id ?? String(api.conversationId);
    const root = db.getConversation(rootId);
    return String(root?.durableId ?? api.conversationId);
  };

  /**
   * 解析根会话作用域：子会话通过 `rootConversationId` 把审批与主机配置冒泡到根父会话，
   * 同时从根会话摘要兜底补全通道 / 主机集。
   * `runGuardedHostOperation` 与 `controlled_hosts` 共用，避免重复实现。
   */
  const resolveHostScopeContext = (
    scope: MemoriaScopeDocState | undefined,
    conversationId: string,
  ) => {
    const ownSummary = db.getConversation(String(conversationId));
    const rootId = scope?.rootConversationId ?? ownSummary?.id ?? String(conversationId);
    const rootSummary = db.getConversation(rootId) ?? ownSummary;
    const rootScope = rootSummary?.scope;
    const channel: HostChannelKey =
      scope?.channel ?? channelToHostKey(rootSummary?.channel ?? ownSummary?.channel ?? "web");
    const hostIds = rootScope?.hostIds ?? scope?.hostIds ?? [];
    return { ownSummary, rootId, rootSummary, rootScope, channel, hostIds };
  };

  type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

  /**
   * 解析激活目标的 ID：空列表或包含任何不存在的 ID 时一律严格报错，
   * 绝不执行部分静默激活；全部有效时返回去重后的 ID 列表。
   */
  const validateActivationIds = (
    requestedRaw: readonly string[] | undefined,
    existingIds: readonly string[],
    resourceLabel: string,
    listToolName: string,
  ): { ok: true; valid: string[] } | { ok: false; result: ToolResult } => {
    const requested = uniqueIds(requestedRaw ?? []);
    if (requested.length === 0) {
      return {
        ok: false,
        result: {
          content: [
            {
              type: "text",
              text: `未提供${resourceLabel} ID。请先调用 ${listToolName} 核对可用目录，禁止臆造 ID。`,
            },
          ],
          isError: true,
        },
      };
    }
    const existing = new Set(existingIds);
    const invalid = requested.filter((id) => !existing.has(id));
    if (invalid.length > 0) {
      return {
        ok: false,
        result: {
          content: [
            {
              type: "text",
              text: `包含无效的${resourceLabel} ID：${invalid.join(", ")}。请先调用 ${listToolName} 核对可用目录，禁止臆造 ID。`,
            },
          ],
          isError: true,
        },
      };
    }
    return { ok: true, valid: requested };
  };

  /**
   * 把增量激活的 ID 写入会话作用域文档并立即重配扩展集：
   * 同一轮紧随其后的下一 `GenerationTask.prepare` 就能拿到新切片与新工具。
   */
  const commitActivation = async (
    api: any,
    context: any,
    mutate: (doc: MemoriaScopeDocState) => void,
  ): Promise<ConversationScope> => {
    const currentScope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
    const ownSummary = db.getConversation(String(api.conversationId));
    const rootId =
      currentScope?.rootConversationId ?? ownSummary?.id ?? String(api.conversationId);

    return api.commit(async (tx: any) => {
      const doc = await tx.doc(MemoriaScopeDoc, api.conversationId);
      mutate(doc);
      const next = scopeFromDocState(doc);
      // 状态文档与会话索引在同一事务回调内更新，避免二者短暂不一致。
      db.updateConversationMeta(rootId, { scope: next });
      await configure(tx, api.conversationId, {
        extensions: resolveExtensionsForScope(next, bundle, { isSubagent: false }),
      });
      return next;
    }, context);
  };

  const baseSection = section(
    "system_instructions",
    () => {
      const eff = db.getEffectiveSettings();
      return eff.system_prompt;
    },
    { tag: false },
  );

  /**
   * 主会话常驻的轻量发现与激活扩展：不预注任何实例，只在用户明确点名时增量激活。
   */
  const discovery = defineExtension({
    name: "resource-discovery",
    sections: [section("resource_discovery", () => RESOURCE_DISCOVERY_PROMPT)],
    tools: [
      defineTool({
        name: "list_knowledge_bases",
        description:
          "列出当前系统已登记的知识库目录（仅 id / 名称 / 简介 / 类型 / 是否已在当前会话激活）。仅当用户意图涉及私有知识库且目标尚未激活时调用；普通问答禁止调用。",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async (_args, api, context) => {
          const scope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
          const activated = new Set(scope?.kbIds ?? []);
          const allKbs = db.listKBs();
          if (allKbs.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "当前系统尚未创建任何知识库。请如实告知用户，并建议其先在知识库页面创建并上传文档。",
                },
              ],
            };
          }
          const lines = allKbs.map(
            (kb) =>
              `- [${kb.id}] ${kb.name}${kb.description ? `: ${kb.description}` : ""} (type=${kb.type}, activated=${activated.has(kb.id) ? "yes" : "no"})`,
          );
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  "当前系统已登记以下知识库目录（未激活的知识库不会进入上下文，也不提供检索工具）：",
                  ...lines,
                  "",
                  KB_CONFIRM_REMINDER,
                ].join("\n"),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "activate_knowledge_base",
        description:
          "把用户已明确点名的知识库激活到当前会话，同一轮即可使用 kb_search / kb_read。未明确点名时严禁调用。",
        parameters: Type.Object({
          kb_ids: Type.Array(Type.String({ description: "要激活的知识库 ID 列表" })),
        }),
        execute: async (args, api, context) => {
          const allKbs = db.listKBs();
          const validation = validateActivationIds(
            args.kb_ids,
            allKbs.map((kb) => kb.id),
            "知识库",
            "list_knowledge_bases",
          );
          if (!validation.ok) return validation.result;

          await commitActivation(api, context, (doc) => {
            doc.kbIds = uniqueIds([...(doc.kbIds ?? []), ...validation.valid]);
          });

          const activated = allKbs.filter((kb) => validation.valid.includes(kb.id));
          const lines = activated.map(
            (kb) =>
              `- [${kb.id}] ${kb.name}${kb.description ? `: ${kb.description}` : ""} (type=${kb.type})`,
          );
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  "已在当前会话激活以下知识库，本轮即可使用 kb_search 与 kb_read 检索：",
                  ...lines,
                ].join("\n"),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "list_hosts",
        description:
          "列出当前系统已登记的受控主机目录（仅 id / 别名 / 简介 / 标签 / 安全画像 / 是否已激活，绝不返回地址、端口、用户名或代理）。仅当用户意图涉及受控主机且目标尚未激活时调用；普通问答禁止调用。",
        parameters: Type.Object({}),
        replay: "safe",
        execute: async (_args, api, context) => {
          const scope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
          const activated = new Set(scope?.hostIds ?? []);
          const hosts = hostManager.listPublicHosts();
          if (hosts.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "当前系统尚未登记任何受控主机。请如实告知用户，并建议其先在主机管理页面添加。",
                },
              ],
            };
          }
          // 严格遵循 ADR-0011：连接标识（host / port / username / proxy_url）绝不进入模型上下文。
          const lines = hosts.map(
            (h) =>
              `- [${h.id}] ${h.name}${h.description ? `: ${h.description}` : ""} (tags=${h.tags.length > 0 ? h.tags.join("/") : "-"}, securityProfile=${normalizeSecurityProfile(h.security_profile)}, activated=${activated.has(h.id) ? "yes" : "no"})`,
          );
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  "当前系统已登记以下受控主机目录（未激活的主机不会进入上下文，也不提供执行工具）：",
                  ...lines,
                  "",
                  HOST_CONFIRM_REMINDER,
                ].join("\n"),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "activate_host",
        description:
          "把用户已明确点名的受控主机激活到当前会话，同一轮即可使用 host_exec / host_read_log。未明确点名时严禁调用。",
        parameters: Type.Object({
          host_ids: Type.Array(Type.String({ description: "要激活的受控主机 ID 列表" })),
        }),
        execute: async (args, api, context) => {
          const hosts = hostManager.listPublicHosts();
          const validation = validateActivationIds(
            args.host_ids,
            hosts.map((h) => h.id),
            "受控主机",
            "list_hosts",
          );
          if (!validation.ok) return validation.result;

          await commitActivation(api, context, (doc) => {
            doc.hostIds = uniqueIds([...(doc.hostIds ?? []), ...validation.valid]);
          });

          const activated = hosts.filter((h) => validation.valid.includes(h.id));
          const lines = activated.map(
            (h) =>
              `- [${h.id}] ${h.name} (securityProfile=${normalizeSecurityProfile(h.security_profile)})`,
          );
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  "已在当前会话激活以下受控主机，本轮即可使用 host_exec 与 host_read_log：",
                  ...lines,
                ].join("\n"),
              },
            ],
          };
        },
      }),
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
   * 2) 统一安全评估，`ask` 走三态审批；
   * 3) 所有出口分支落盘 `host_audit_logs`（含脱敏截断输出预览与来源通道）。
   */
  const runGuardedHostOperation = async (
    kind: "host_exec" | "host_read_log",
    args: { host_id: string; command?: string; path?: string; lines?: number },
    api: any,
    context: any,
  ): Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
    details?: any;
  }> => {
    const started = Date.now();
    const scope = await api.snapshot(MemoriaScopeDoc, api.conversationId, context);
    const {
      rootId,
      rootSummary,
      rootScope,
      channel: effectiveChannel,
      hostIds,
    } = resolveHostScopeContext(scope, api.conversationId);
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
      },
      dynamicGrants: grants.filter((g) => g.hostId === targetHost.id),
      globalDangerousPatterns: hostManager.getDangerousPatterns(),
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
        `Command execution blocked by host security profile '${assessment.effectiveProfile}': '${commandLabel}' classified as risk '${assessment.riskTier}'`,
      );
    }

    let auditVerdict: HostAuditVerdict;
    let approvalId: string | null = null;
    let rejectReason: string | null = null;

    if (assessment.verdict === "ask") {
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
        // `runOnHost` 的返回值已完成输出凭据脱敏与主机连接标识脱敏，此处只做长度截断。
        outputPreview: truncatePreview(res.output),
      });
      const completedDetails = {
        host_id: targetHost.id,
        host_name: targetHost.name,
        command: commandLabel,
        exit_code: res.exitCode,
        status: "completed",
        ...(res.truncated ? { collection_capped: true } : {}),
      };
      await api.details(completedDetails, context);
      // 8,000 字符从截断点改为卸载门槛：已脱敏全文交给卸载层，由预算决定预览或原文。
      return {
        content: [{ type: "text" as const, text: res.output || "(命令执行成功，无标准输出)" }],
        isError: res.exitCode !== 0,
        details: completedDetails,
      };
    } catch (err: any) {
      // 外层异常同样必须经过完整脱敏出口（输出凭据脱敏 + 主机连接标识脱敏）后才可进入模型上下文与审计预览。
      const message = hostManager.redactOutput(err?.message || String(err));
      db.logHostAudit({
        ...auditBase,
        verdict: auditVerdict,
        approvalId,
        exitCode: 255,
        durationMs: Date.now() - started,
        outputPreview: truncatePreview(message),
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
        const { hostIds } = resolveHostScopeContext(scope, String(input.conversationId));
        if (hostIds.length === 0) return undefined;
        const hosts = hostManager.listPublicHosts().filter((h) => hostIds.includes(h.id));
        if (hosts.length === 0) return undefined;
        const lines = hosts.map(
          (h) => `- [${h.id}] ${h.name} (securityProfile=${normalizeSecurityProfile(h.security_profile)})`,
        );
        return [
          "当前会话已激活以下受控主机，可使用 host_exec 与 host_read_log 执行诊断：",
          ...lines,
          "执行准则：SSH 命令默认在登录用户家目录执行，多项目目录切换请在命令内使用 `cd <目录> && ...`；禁止使用裸 top/less/ping 等交互式命令，请改用批处理写法（如 top -b -n 1、ping -c 4）；需要人工确认的高危操作会进入审批流。",
        ].join("\n");
      }),
    ],
    tools: [
      defineTool({
        name: "host_exec",
        description:
          "在已授权的受控主机上执行 Shell 命令（受三档安全画像 × 三级风险矩阵与审批流保护）",
        parameters: Type.Object({
          host_id: Type.String({ description: "目标受控主机 ID" }),
          command: Type.String({ description: "要执行的命令" }),
        }),
        execute: async (args, api, context) =>
          runGuardedHostOperation("host_exec", { host_id: args.host_id, command: args.command }, api, context),
      }),
      defineTool({
        name: "host_read_log",
        description: "安全读取受控主机上指定日志文件末尾若干行（受三档安全画像 × 三级风险矩阵与审批保护）",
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
            channelToHostKey(parentSummary?.channel ?? "web");
          const childScopeConfig: ConversationScope = {
            kbIds: [...(parentScope?.kbIds ?? [])],
            hostIds: [...(parentScope?.hostIds ?? [])],
            hostDynamicGrants: [...(parentScope?.hostDynamicGrants ?? [])],
            webSearch: Boolean(parentScope?.webSearch),
            subagentEnabled: false,
          };
          // 子会话严禁挂载发现/激活扩展：只精确继承父会话已激活的资源与动态授权。
          const childExtensions = resolveExtensionsForScope(childScopeConfig, bundle, {
            isSubagent: true,
          });

          const childId = await api.commit(async (tx) => {
            const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
            if (existing !== undefined) {
              const existingScope = await tx.doc(MemoriaScopeDoc, existing.id);
              existingScope.rootConversationId = rootConversationId;
              existingScope.channel = channel;
              existingScope.hostDynamicGrants = [...(childScopeConfig.hostDynamicGrants ?? [])];
              return existing.id;
            }

            const created = await tx.createConversation({
              ownership: { kind: "task", taskId: api.taskId },
            });
            const childScope = await tx.doc(MemoriaScopeDoc, created.id);
            childScope.kbIds = childScopeConfig.kbIds;
            childScope.hostIds = childScopeConfig.hostIds;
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
          const childTrace = collectSubagentTrace(
            childEntries,
            api.callId,
            toolResults.listPendingReplacements(String(childId)),
          );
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

  // 基础扩展：主、子会话共有。包含受限回读工具、单条卸载包装与整轮预算钩子。
  const wrappedTools: ToolRegistration[] = [discovery, knowledge, host, web, subagent]
    .flatMap((extension) => [...(extension.tools ?? [])]);
  const base: Extension = defineExtension({
    name: "memoria-base",
    sections: [baseSection],
    tools: [createReadResultTool(toolResults) as ToolRegistration],
    hooks: [
      hook(GenerationTask, {
        // 发出请求前按最终有效上下文复核本轮工具结果，补齐缺失的替换。
        beforeRequest: async (request, api, context) => {
          try {
            const ownerConversationId = await ownerConversationOf(api, context);
            const messages = await verifyBeforeRequest(toolResults, {
              messages: request.messages,
              api,
              context,
              ownerConversationId,
            });
            return messages ? { messages } : undefined;
          } catch {
            // 复核失败时只做纯文本安全替换，绝不把超限原文交给模型。
            let budget;
            try {
              const runtimeApi = api as any;
              const agent = await runtimeApi.agent(context);
              budget = await resolveBudget(toolResults, {
                conversationId: api.conversationId,
                context,
                model: agent?.model,
                models: api.models,
              });
            } catch {
              budget = undefined;
            }
            return {
              messages: safeBeforeRequestFallback(toolResults, { messages: request.messages, budget }),
            };
          }
        },
        // 整轮预算：对齐本轮全部结果，超限时优先卸载最大的结果。
        afterTools: async (assistant, results, api, context) => {
          try {
            const ownerConversationId = await ownerConversationOf(api, context);
            await handleAfterTools(toolResults, {
              assistantEntryId: Number(assistant),
              resultEntryIds: results.map((id) => Number(id)),
              api,
              context,
              ownerConversationId,
            });
          } catch {
            // 钩子异常时由发出请求前的复核补齐替换。
          }
        },
      }),
      hook(CompactionTask, {
        // 待补交的替换仍未落盘时，摘要模型会读到被替换前的原文：宁可不做摘要，也不把原文交给模型。
        beforeCompact: async (compaction, api) => {
          const pending = toolResults.listPendingReplacements(String(api.conversationId));
          if (pending.length === 0) return undefined;
          const summarized = new Set(compaction.entries.map((entry: any) => Number(entry.id)));
          return pending.some((record) => summarized.has(record.entryId)) ? { decline: true } : undefined;
        },
      }),
    ],
    wraps: wrappedTools.map((tool) =>
      wrapTool(tool, (target) => ({
        ...target,
        outputLimits: RESULT_OUTPUT_LIMITS,
        async execute(args: any, api: any, context: any) {
          const result = await target.execute(args, api, context);
          try {
            const ownerConversationId = await ownerConversationOf(api, context);
            return await offloadSingleResult({
              service: toolResults,
              toolName: target.name,
              result,
              api,
              context,
              ownerConversationId,
            });
          } catch {
            // 保护失败时只给受预算约束的安全预览，保留原调用标识与执行状态。
            const text = result.content
              ?.filter((block: any) => block?.type === "text")
              .map((block: any) => block.text)
              .join("");
            if (!text) return result;
            const preview = text.slice(0, 2_000);
            return {
              ...result,
              content: [
                {
                  type: "text" as const,
                  text: `${preview}\n\n[工具结果未能保存] 全文未能保存供回读，以上仅为安全预览。`,
                },
              ],
            };
          }
        },
      })) as any,
    ),
  });

  bundle = {
    base,
    discovery,
    knowledge,
    host,
    web,
    subagent,
    all: [base, discovery, knowledge, host, web, subagent],
  };
  return bundle;
}

/**
 * 按会话作用域解析扩展集：
 * 1. 始终包含 `base`；
 * 2. 主会话（`!options.isSubagent`）始终常驻 `discovery`，子会话严禁挂载；
 * 3. 仅当已激活知识库 / 主机时挂载对应执行扩展；
 * 4. `webSearch` 与主会话的 `subagent` 按开关挂载。
 */
export function resolveExtensionsForScope(
  scope: ConversationScope,
  bundle: MemoriaExtensionsBundle,
  options?: { isSubagent?: boolean },
): Extension[] {
  const isSubagent = options?.isSubagent === true;
  const selected: Extension[] = [bundle.base];
  if (!isSubagent) {
    selected.push(bundle.discovery);
  }
  if (scope.kbIds && scope.kbIds.length > 0) {
    selected.push(bundle.knowledge);
  }
  if (scope.hostIds && scope.hostIds.length > 0) {
    selected.push(bundle.host);
  }
  if (scope.webSearch) {
    selected.push(bundle.web);
  }
  if (!isSubagent && scope.subagentEnabled !== false) {
    selected.push(bundle.subagent);
  }
  return selected;
}
