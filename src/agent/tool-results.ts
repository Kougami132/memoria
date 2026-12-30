import type { Models, ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  defineEntry,
  type ContextEdit,
  type Conversation,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Harness,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  err,
  FileError,
  ok,
  type BinaryReader,
  type ExecutionEnv,
  type FileInfo,
  type Result,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createReadTool } from "@earendil-works/pi-durable/tools";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { AppDatabase } from "../db/database.ts";
import { contentText } from "../../shared/content-text.ts";
import { usedTokens } from "./context-usage.ts";
import { reserveTokensFor } from "./compaction.ts";

/** 普通工具单条结果字符上限（ADR-0016）。 */
export const RESULT_CHAR_LIMIT = 100_000;
/** 内置主机工具单条结果字符上限，超过即卸载。 */
export const HOST_RESULT_CHAR_LIMIT = 8_000;
/** 同一推理轮次全部工具结果的字符上限。 */
export const ROUND_CHAR_LIMIT = 200_000;
/** 卸载预览保留的开头与末尾字符数（2:1 缩短）。 */
export const PREVIEW_HEAD_CHARS = 1_000;
export const PREVIEW_TAIL_CHARS = 500;
/** 受限回读工具名：始终豁免卸载。 */
export const READ_TOOL_RESULT_NAME = "read_tool_result";
/** 回读工具豁免卸载：读取本身不再生成结果文件。 */
export function isReadResultTool(toolName: string): boolean {
  return toolName === READ_TOOL_RESULT_NAME;
}
/** 内置主机工具：8,000 字符门槛。 */
export const HOST_TOOL_NAMES = new Set(["host_exec", "host_read_log"]);

/** 预览脚注起始标记，用于识别、缩短已卸载结果。 */
const OFFLOAD_FOOTER = "[工具结果已卸载]";
const FAILURE_FOOTER = "[工具结果未能保存]";
const OMIT_PREFIX = "\n... [已省略 ";
const OMIT_SUFFIX = " 字符] ...\n";
/** 回读页脚注标记。 */
const READ_FOOTER_MARK = "\n\n[read_tool_result]";
/** 回读页单页字节上限（与 pi 原生 read 一致）。 */
const READ_PAGE_BYTES = 50 * 1024;
/** 回读页默认行数。 */
const READ_DEFAULT_LINES = 200;
/** 本功能拥有的结果文件名；只有匹配该模式的文件会被回收。 */
const OWNED_RESULT_FILE = /^res_[0-9a-f]{32}\.(txt|tmp)$/;

/** 无法安全容纳时的最小安全提示（不含虚假的暂停声明，真正暂停由请求前判定完成）。 */
const PAUSE_NOTICE =
  "[工具结果超出当前上下文容量] 剩余空间不足以安全容纳必要的结果说明，请重试或切换到窗口更大的模型。";

/** 卸载动作：整轮卸载、缩短预览与暂停。 */
export type OffloadAction = "offload" | "shorten" | "pause";
/** 生成引用的路径：单条、整轮与请求前复核。 */
export type ResultMode = "single" | "round" | "recovery";

export const OffloadEntry = defineEntry<{
  items: Array<{
    entryId: number;
    callId: string;
    toolName: string;
    action: OffloadAction;
    path?: string;
    chars?: number;
  }>;
  blocked?: { reason: string };
}>("memoria.offload");

export function charLimitForTool(toolName: string): number {
  return HOST_TOOL_NAMES.has(toolName) ? HOST_RESULT_CHAR_LIMIT : RESULT_CHAR_LIMIT;
}

export interface ResultBudget {
  contextWindow: number;
  reserveTokens: number;
  usedTokens: number;
  /** 本轮工具结果可用的剩余空间 `max(0, W - U - R)`。 */
  available: number;
  /** 单条 Token 上限 `min(floor(W * 15%), A)`。 */
  singleTokens: number;
  /** 整轮 Token 上限 `min(floor(W * 30%), A)`。 */
  roundTokens: number;
}

/** 按当前模型窗口、已用占用与自动压缩预留量计算单条与整轮预算。 */
export function computeBudget(
  model: { contextWindow: number; maxTokens: number } | undefined,
  used: number,
): ResultBudget {
  const window = model?.contextWindow ?? 0;
  const reserve = model ? reserveTokensFor(model) : 0;
  const available = Math.max(0, window - used - reserve);
  return {
    contextWindow: window,
    reserveTokens: reserve,
    usedTokens: used,
    available,
    singleTokens: window > 0 ? Math.min(Math.floor(window * 0.15), available) : Number.POSITIVE_INFINITY,
    roundTokens: window > 0 ? Math.min(Math.floor(window * 0.3), available) : Number.POSITIVE_INFINITY,
  };
}

function toolMessage(toolName: string, callId: string, text: string, isError: boolean): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: 0,
  } as ToolResultMessage;
}

/** 用 pi-ai 的逐消息估算计算一条工具结果交给模型时的 Token 数。 */
export function estimateToolMessageTokens(
  toolName: string,
  text: string,
  isError = false,
  callId = "call",
): number {
  return estimateMessageTokens(toolMessage(toolName, callId, text, isError));
}

export function joinContentText(content: ToolExecutionResult["content"] | undefined): string {
  return contentText(content);
}

/** 生成首尾预览 + 脚注；`path` 存在时附带回读示例，否则说明全文未能保存。 */
const FOOTER_SEPARATOR = "\n\n";
const FOOTER_START_RE = /\n\n\[(工具结果已卸载|工具结果未能保存)\]/;
const TOTAL_CHARS_RE = /原文共 (\d+) 字符/;

/**
 * 生成首尾预览 + 脚注；`path` 存在时附带回读示例，否则说明全文未能保存。
 * 即使原文很短，也要保留路径与回读说明（否则模型无从得知还有未展示的内容）。
 */
export function buildPreview(
  text: string,
  options: { path?: string; headChars?: number; tailChars?: number; note?: string },
): string {
  const headChars = options.headChars ?? PREVIEW_HEAD_CHARS;
  const tailChars = options.tailChars ?? PREVIEW_TAIL_CHARS;
  const total = text.length;
  const lines: string[] = [];
  if (total <= headChars + tailChars) {
    lines.push(text);
  } else {
    const head = text.slice(0, headChars);
    const tail = text.slice(total - tailChars);
    const omitted = total - headChars - tailChars;
    lines.push(`${head}${OMIT_PREFIX}${omitted}${OMIT_SUFFIX}${tail}`);
  }
  lines.push("");
  lines.push(
    options.path
      ? `${OFFLOAD_FOOTER} 原文共 ${total} 字符，完整内容已保存到：${options.path}`
      : `${FAILURE_FOOTER} 原文共 ${total} 字符，全文未能保存供回读，以上仅为安全预览。`,
  );
  if (options.path) {
    lines.push(
      `可用 ${READ_TOOL_RESULT_NAME} 分段读取（offset 从 1 开始，负数从末尾倒数）：` +
        `${READ_TOOL_RESULT_NAME}(path="${options.path}", offset=1, limit=200)`,
    );
  }
  if (options.note) lines.push(options.note);
  return lines.join("\n");
}

export function isOffloadPreview(text: string): boolean {
  return text.includes(OFFLOAD_FOOTER) || text.includes(FAILURE_FOOTER);
}

interface PreviewParts {
  head: string;
  tail: string;
  footer: string;
  /** 首尾之间是否已有省略标记。 */
  hasOmit: boolean;
  /** 原文总字符数（从脚注读取）。 */
  originalChars: number | undefined;
}

/** 拆出首尾预览与脚注；不是预览时返回 undefined。 */
function splitPreview(text: string): PreviewParts | undefined {
  const footerAt = text.search(FOOTER_START_RE);
  if (footerAt < 0) return undefined;
  const body = text.slice(0, footerAt);
  const footer = text.slice(footerAt + FOOTER_SEPARATOR.length);
  const parsedTotal = TOTAL_CHARS_RE.exec(footer);
  const originalChars = parsedTotal ? Number(parsedTotal[1]) : undefined;
  const omitAt = body.indexOf(OMIT_PREFIX);
  if (omitAt < 0) {
    return { head: body, tail: "", footer, hasOmit: false, originalChars };
  }
  const omitEnd = body.indexOf(OMIT_SUFFIX, omitAt);
  if (omitEnd < 0) return { head: body, tail: "", footer, hasOmit: false, originalChars };
  return {
    head: body.slice(0, omitAt),
    tail: body.slice(omitEnd + OMIT_SUFFIX.length),
    footer,
    hasOmit: true,
    originalChars,
  };
}

/**
 * 按 2:1 缩短首尾预览，优先保留状态、路径与恢复说明。
 * 省略量始终按原文总长度减去可见首尾长度计算，重复缩短不会失真。
 */
export function shortenPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const parts = splitPreview(text);
  if (!parts) return text;
  const markerCost = OMIT_PREFIX.length + OMIT_SUFFIX.length + 8;
  const room = Math.max(0, maxChars - parts.footer.length - FOOTER_SEPARATOR.length - markerCost);
  if (room <= 0) return parts.footer;
  const headChars = Math.min(parts.head.length, Math.max(40, Math.floor((room * 2) / 3)));
  const remaining = Math.max(0, room - headChars);
  const tailChars = Math.min(parts.tail.length, remaining);
  const head = parts.head.slice(0, headChars);
  const tail = tailChars > 0 ? parts.tail.slice(parts.tail.length - tailChars) : "";
  const visible = head.length + tail.length;
  const original = parts.originalChars ?? visible + (parts.hasOmit ? 1 : 0);
  if (original <= visible) return `${head}${tail}${FOOTER_SEPARATOR}${parts.footer}`;
  const omitted = original - visible;
  return `${head}${OMIT_PREFIX}${omitted}${OMIT_SUFFIX}${tail}${FOOTER_SEPARATOR}${parts.footer}`;
}

export interface ResultRef {
  id: string;
  path: string;
  ownerConversationId: string;
  conversationId: string;
  entryId: number | null;
  callId: string | null;
  toolName: string | null;
  mode: ResultMode;
  chars: number;
  createdAt: string;
  revokedAt: string | null;
}

/** 已替换但尚未落盘的上下文替换（提交失败或进程重启后仍可恢复实际发出的内容）。 */
export interface PendingReplacement {
  entryId: number;
  callId: string | null;
  toolName: string | null;
  text: string;
  details?: unknown;
  /** 原工具结果的执行状态，不得因替换而变成成功。 */
  isError?: boolean;
  action?: OffloadAction;
}

export type WriteOutcome =
  | { ok: true; ref: ResultRef }
  | { ok: false; reason: "write_failed" | "register_failed" | "revoked" };

/**
 * 结果文件仓库：系统生成路径，SQLite 记录归属（所属主会话、实际产生结果的会话、原调用与结果条目），
 * 授权只在当前会话与有效引用同时满足时成立。
 */
export class ToolResultService {
  readonly db: AppDatabase;
  readonly resultDir: string;
  /** 测试注入的故障开关：写入失败、引用登记失败、单条保护失败、整轮钩子失败、替换提交失败与绑定失败。 */
  simulate: {
    failWrite?: boolean;
    failRegister?: boolean;
    failOffload?: boolean;
    failAfterTools?: boolean;
    skipEdit?: boolean;
    failBind?: boolean;
    failCommit?: boolean;
  } = {};
  private harness: Harness | undefined;
  private models: Models | undefined;
  private readonly inFlight = new Set<string>();
  private gcScheduled = false;

  /** 保存待补交的替换（持久化，重启后仍可恢复实际发给模型的预览）。 */
  savePendingReplacements(conversationId: string, items: readonly PendingReplacement[]): void {
    if (items.length === 0) return;
    const now = new Date().toISOString();
    const statement = this.db.raw.prepare(
      `INSERT OR REPLACE INTO tool_result_replacements
        (conversation_id, entry_id, call_id, tool_name, text, details_json, is_error, action, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of items) {
      statement.run(
        conversationId,
        item.entryId,
        item.callId ?? null,
        item.toolName ?? null,
        item.text,
        item.details === undefined ? null : JSON.stringify(item.details),
        item.isError === true ? 1 : 0,
        item.action ?? "shorten",
        now,
      );
    }
  }

  listPendingReplacements(conversationId: string): PendingReplacement[] {
    const rows = this.db.raw
      .prepare(
        "SELECT entry_id, call_id, tool_name, text, details_json, is_error, action FROM tool_result_replacements WHERE conversation_id = ? ORDER BY entry_id ASC",
      )
      .all(conversationId) as any[];
    return rows.map((row) => ({
      entryId: Number(row.entry_id),
      callId: row.call_id ?? null,
      toolName: row.tool_name ?? null,
      text: String(row.text),
      details: row.details_json ? JSON.parse(String(row.details_json)) : undefined,
      isError: Number(row.is_error) === 1,
      action: (row.action ?? "shorten") as OffloadAction,
    }));
  }

  clearPendingReplacements(conversationId: string, entryIds: readonly number[]): void {
    if (entryIds.length === 0) return;
    const statement = this.db.raw.prepare(
      "DELETE FROM tool_result_replacements WHERE conversation_id = ? AND entry_id = ?",
    );
    for (const entryId of entryIds) statement.run(conversationId, entryId);
  }

  private clearAllPendingReplacements(conversationId: string): void {
    this.db.raw
      .prepare("DELETE FROM tool_result_replacements WHERE conversation_id = ?")
      .run(conversationId);
  }
  private readonly nodeEnv: NodeExecutionEnv;

  constructor(db: AppDatabase, resultDir: string) {
    this.db = db;
    this.resultDir = resolve(resultDir);
    mkdirSync(this.resultDir, { recursive: true });
    this.nodeEnv = new NodeExecutionEnv({ cwd: this.resultDir });
  }

  attach(harness: Harness, models: Models): void {
    this.harness = harness;
    this.models = models;
  }

  conversation(id: string | number, context: any): Promise<Conversation | undefined> {
    if (!this.harness) return Promise.resolve(undefined);
    return this.harness.conversation(Number(id) as ConversationId, context);
  }

  getModels(): Models | undefined {
    return this.models;
  }

  /** 归一化结果路径，避免相对路径或分隔符差异绕过授权检查。 */
  normalizePath(path: string): string {
    return isAbsolute(path) ? resolve(path) : resolve(this.resultDir, path);
  }

  private rowToRef(row: any): ResultRef {
    return {
      id: String(row.id),
      path: String(row.path),
      ownerConversationId: String(row.owner_conversation_id),
      conversationId: String(row.conversation_id),
      entryId: row.entry_id === null || row.entry_id === undefined ? null : Number(row.entry_id),
      callId: row.call_id ?? null,
      toolName: row.tool_name ?? null,
      mode: String(row.mode) as ResultMode,
      chars: Number(row.chars ?? 0),
      createdAt: String(row.created_at),
      revokedAt: row.revoked_at ?? null,
    };
  }

  listRefs(conversationId: string): ResultRef[] {
    const rows = this.db.raw
      .prepare("SELECT * FROM tool_result_refs WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conversationId);
    return rows.map((row) => this.rowToRef(row));
  }

  activeRef(conversationId: string, callId: string): ResultRef | undefined {
    const row = this.db.raw
      .prepare(
        "SELECT * FROM tool_result_refs WHERE conversation_id = ? AND call_id = ? AND revoked_at IS NULL ORDER BY created_at ASC LIMIT 1",
      )
      .get(conversationId, callId);
    return row ? this.rowToRef(row) : undefined;
  }

  private revokedRef(conversationId: string, callId: string): ResultRef | undefined {
    const row = this.db.raw
      .prepare(
        "SELECT * FROM tool_result_refs WHERE conversation_id = ? AND call_id = ? AND revoked_at IS NOT NULL LIMIT 1",
      )
      .get(conversationId, callId);
    return row ? this.rowToRef(row) : undefined;
  }

  /** 当前会话 + 有效引用才可读；知道路径不等于持有授权。 */
  authorize(conversationId: string, path: string): ResultRef | undefined {
    const normalized = this.normalizePath(path);
    const row = this.db.raw
      .prepare(
        "SELECT * FROM tool_result_refs WHERE path = ? AND conversation_id = ? AND revoked_at IS NULL ORDER BY created_at ASC LIMIT 1",
      )
      .get(normalized, conversationId);
    return row ? this.rowToRef(row) : undefined;
  }

  writeResult(input: {
    conversationId: string;
    ownerConversationId: string;
    callId?: string | null;
    entryId?: number | null;
    toolName?: string | null;
    mode: ResultMode;
    content: string;
  }): WriteOutcome {
    // 已撤销的访问权不能被迟到的写入恢复。
    if (input.callId && this.revokedRef(input.conversationId, input.callId)) {
      return { ok: false, reason: "revoked" };
    }
    const existing = input.callId ? this.activeRef(input.conversationId, input.callId) : undefined;
    if (existing && existsSync(existing.path)) {
      if (input.entryId !== undefined && input.entryId !== null && existing.entryId === null) {
        this.bindEntry(input.conversationId, input.callId ?? "", input.entryId);
        return { ok: true, ref: { ...existing, entryId: input.entryId } };
      }
      return { ok: true, ref: existing };
    }
    const id = `res_${randomUUID().replace(/-/g, "")}`;
    const path = join(this.resultDir, `${id}.txt`);
    this.inFlight.add(path);
    try {
      if (this.simulate.failWrite) return { ok: false, reason: "write_failed" };
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, input.content, "utf8");
      } catch {
        return { ok: false, reason: "write_failed" };
      }
      if (this.simulate.failRegister) {
        rmSync(path, { force: true });
        return { ok: false, reason: "register_failed" };
      }
      const now = new Date().toISOString();
      try {
        this.db.raw
          .prepare(
            `INSERT INTO tool_result_refs
              (id, path, owner_conversation_id, conversation_id, entry_id, call_id, tool_name, mode, chars, created_at, revoked_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          )
          .run(
            id,
            path,
            input.ownerConversationId,
            input.conversationId,
            input.entryId ?? null,
            input.callId ?? null,
            input.toolName ?? null,
            input.mode,
            input.content.length,
            now,
          );
      } catch {
        rmSync(path, { force: true });
        return { ok: false, reason: "register_failed" };
      }
      const ref = this.db.raw.prepare("SELECT * FROM tool_result_refs WHERE id = ?").get(id);
      return { ok: true, ref: this.rowToRef(ref) };
    } finally {
      this.inFlight.delete(path);
    }
  }

  /** 把引用绑定到原工具结果条目。 */
  bindEntry(conversationId: string, callId: string, entryId: number): void {
    if (this.simulate.failBind) throw new Error("simulated bindEntry failure");
    this.db.raw
      .prepare(
        "UPDATE tool_result_refs SET entry_id = ? WHERE conversation_id = ? AND call_id = ? AND entry_id IS NULL",
      )
      .run(entryId, conversationId, callId);
  }

  private revokeRows(rows: ResultRef[]): ResultRef[] {
    const now = new Date().toISOString();
    const revoked: ResultRef[] = [];
    for (const ref of rows) {
      this.db.raw
        .prepare("UPDATE tool_result_refs SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(now, ref.id);
      revoked.push({ ...ref, revokedAt: now });
    }
    return revoked;
  }

  /** 撤销受影响轮次的引用：按结果条目与调用标识匹配。 */
  revokeForEntries(conversationId: string, entryIds: readonly number[], callIds: readonly string[]): ResultRef[] {
    const rows = this.listRefs(conversationId).filter(
      (ref) =>
        ref.revokedAt === null &&
        ((ref.entryId !== null && entryIds.includes(ref.entryId)) ||
          (ref.callId !== null && callIds.includes(ref.callId))),
    );
    return this.revokeRows(rows);
  }

  /** 撤销整个会话（含其子会话）的引用，用于删除、重置与回退。 */
  revokeConversation(conversationId: string): ResultRef[] {
    const rows = (this.db.raw
      .prepare(
        "SELECT * FROM tool_result_refs WHERE revoked_at IS NULL AND (conversation_id = ? OR owner_conversation_id = ?)",
      )
      .all(conversationId, conversationId) as any[]).map((row) => this.rowToRef(row));
    const revoked = this.revokeRows(rows);
    // 撤销后不得再用待补交的替换内容恢复已撤销轮次。
    for (const ref of revoked) this.clearAllPendingReplacements(ref.conversationId);
    this.clearAllPendingReplacements(conversationId);
    return revoked;
  }

  /**
   * 清理指向已删除条目的待补交替换（回退历史时同步清理）。
   * 按条目是否仍存在判定：按助手消息回退会连带删除更早的助手与工具结果条目。
   */
  prunePendingReplacements(conversationId: string): void {
    this.db.raw
      .prepare(
        `DELETE FROM tool_result_replacements
          WHERE conversation_id = ?
            AND entry_id NOT IN (SELECT id FROM entries WHERE conversation_id = ?)`,
      )
      .run(conversationId, conversationId);
  }

  /** 回收无有效引用的文件，清理崩溃或写入中断遗留的孤立文件；只限本功能拥有的文件。 */
  collectGarbage(): string[] {
    const removed: string[] = [];
    const active = this.db.raw
      .prepare("SELECT path FROM tool_result_refs WHERE revoked_at IS NULL")
      .all() as Array<{ path: string }>;
    const keep = new Set(active.map((row) => resolve(String(row.path))));
    if (!existsSync(this.resultDir)) return removed;
    for (const name of readdirSync(this.resultDir)) {
      if (!OWNED_RESULT_FILE.test(name)) continue;
      const full = resolve(this.resultDir, name);
      if (this.inFlight.has(full) || keep.has(full)) continue;
      try {
        rmSync(full, { force: true });
        removed.push(full);
      } catch {
        // 忽略并发删除
      }
    }
    // 撤销记录保留：用于阻止迟到的写入重新激活已撤销的访问权。
    return removed;
  }

  /** 撤销后异步回收无引用文件（同一轮事件循环内合并多次调度）。 */
  scheduleGarbageCollection(): void {
    if (this.gcScheduled) return;
    this.gcScheduled = true;
    setImmediate(() => {
      this.gcScheduled = false;
      try {
        this.collectGarbage();
      } catch {
        // 回收失败不影响主流程，下次轮询重试。
      }
    });
  }

  /** 只读受限环境：模型只能读取当前会话获授权的结果文件。 */
  restrictedEnv(conversationId: string): ExecutionEnv {
    const service = this;
    const allowed = (path: string): boolean => Boolean(service.authorize(conversationId, path));
    const deny = (path: string): Result<never, FileError> =>
      err(new FileError("permission_denied", `结果文件未在当前会话授权：${basename(path)}`, path));
    const unsupported = (): Result<never, FileError> =>
      err(new FileError("not_supported", "read_tool_result 只提供受限的结果文件读取能力"));
    const env: ExecutionEnv = {
      id: this.nodeEnv.id,
      cwd: this.resultDir,
      absolutePath: async (path) => ok(this.normalizePath(path)),
      joinPath: async (parts, context) => this.nodeEnv.joinPath(parts, context),
      canonicalPath: async (path) => ok(this.normalizePath(path)),
      exists: async (path) => ok(allowed(path) && existsSync(this.normalizePath(path))),
      fileInfo: async (path, context): Promise<Result<FileInfo, FileError>> =>
        allowed(path) ? this.nodeEnv.fileInfo(this.normalizePath(path), context) : deny(path),
      openBinaryReader: async (path, options, context): Promise<Result<BinaryReader, FileError>> => {
        if (!allowed(path)) return deny(path);
        const opened = await this.nodeEnv.openBinaryReader(this.normalizePath(path), options, context);
        if (!opened.ok) return opened;
        const reader = opened.value;
        return ok({
          info: (readContext) => reader.info(readContext),
          read: (offset, length, readContext) => reader.read(offset, length, readContext),
          scanLines: (options, readContext) => reader.scanLines(options, readContext),
          close: (readContext) => reader.close(readContext),
        });
      },
      readTextFile: async (path, context) => (allowed(path) ? this.nodeEnv.readTextFile(this.normalizePath(path), context) : deny(path)),
      readBinaryFile: async (path, context) => (allowed(path) ? this.nodeEnv.readBinaryFile(this.normalizePath(path), context) : deny(path)),
      openTextLineReader: async (path, context) => (allowed(path) ? this.nodeEnv.openTextLineReader(this.normalizePath(path), context) : deny(path)),
      readTextLines: async (path, options, context) =>
        allowed(path) ? this.nodeEnv.readTextLines(this.normalizePath(path), options, context) : deny(path),
      writeFile: async () => unsupported(),
      appendFile: async () => unsupported(),
      truncateFile: async () => unsupported(),
      flushFile: async () => unsupported(),
      renameFile: async () => unsupported(),
      remove: async () => unsupported(),
      createDir: async () => unsupported(),
      createTempDir: async () => unsupported(),
      createTempFile: async () => unsupported(),
      listDir: async () => unsupported(),
      openDirReader: async () => unsupported(),
      watch: async () => unsupported(),
      cleanup: async () => {},
      exec: async () => err({ code: "shell_unavailable", message: "read_tool_result 不提供命令执行" } as any),
    };
    return env;
  }

  fileSize(path: string): number {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }
}

/** 读取指定调用发起时（本轮工具结果之外）的上下文占用。 */
export async function usedTokensBeforeRound(
  service: ToolResultService,
  conversationId: string | number,
  context: any,
  options?: { callId?: string; assistantEntryId?: number },
): Promise<number> {
  const conv = await service.conversation(conversationId, context);
  if (!conv) return 0;
  let assistantId = options?.assistantEntryId;
  if (assistantId === undefined && options?.callId) {
    const page = await conv.entries({ order: "descending" }, 64, undefined, context);
    const found = page.items.find(
      (entry: EntryRecord) =>
        entry.kind === "pi.assistant" &&
        (entry.model?.[0] as any)?.content?.some?.(
          (block: any) => block?.type === "toolCall" && block.id === options.callId,
        ),
    );
    assistantId = found ? Number(found.id) : undefined;
  }
  if (assistantId !== undefined) {
    const view = await conv.context(context, { at: assistantId as EntryId });
    return usedTokens(view);
  }
  return usedTokens(await conv.context(context));
}

export interface BudgetContext {
  conversationId: string;
  callId: string;
  models: Models;
  model: { contextWindow: number; maxTokens: number } | undefined;
}

/** 解析当前调用可用的结果预算。 */
export async function resolveBudget(
  service: ToolResultService,
  params: {
    conversationId: string | number;
    context: any;
    model: { provider: string; modelId: string } | undefined;
    models: Models | undefined;
    callId?: string;
    assistantEntryId?: number;
  },
): Promise<ResultBudget> {
  const models = params.models ?? service.getModels();
  const model =
    params.model && models ? models.getModel(params.model.provider, params.model.modelId) : undefined;
  const used = await usedTokensBeforeRound(service, params.conversationId, params.context, {
    callId: params.callId,
    assistantEntryId: params.assistantEntryId,
  });
  return computeBudget(model as any, used);
}

// ─────────────────────────── 单条卸载 ───────────────────────────

export interface SingleOffloadParams {
  service: ToolResultService;
  toolName: string;
  result: ToolExecutionResult;
  api: any;
  context: any;
  ownerConversationId: string;
}

/**
 * 工具执行包装层的单条保护：早于 pi 的最终截断与持久化，
 * 结果超出字符或 Token 上限时保存全文并返回首尾预览。
 */
export async function offloadSingleResult(params: SingleOffloadParams): Promise<ToolExecutionResult> {
  const { service, toolName, result, api, context } = params;
  if (service.simulate.failOffload) throw new Error("simulated offload failure");
  if (isReadResultTool(toolName)) return result;
  const text = joinContentText(result.content);
  if (!text) return result;
  const isError = result.isError === true;
  const budget = await resolveBudget(service, {
    conversationId: api.conversationId,
    context,
    model: (await api.agent(context)).model,
    models: api.models,
    callId: api.callId,
  });
  const charLimit = charLimitForTool(toolName);
  const tokens = estimateToolMessageTokens(toolName, text, isError, api.callId);
  const capNote = hostCapNote(toolName, result);
  if (text.length <= charLimit && tokens <= budget.singleTokens) {
    // 采集触顶时即使不卸载，也让模型知道只能看到已采集的脱敏内容。
    if (!capNote) return result;
    return { ...result, content: [{ type: "text", text: `${text}\n\n${capNote}` }] };
  }

  // 采集触顶时文件与预览均注明只可恢复已采集的脱敏内容。
  const savedContent = capNote ? `${text}\n\n${capNote}` : text;
  const outcome = service.writeResult({
    conversationId: String(api.conversationId),
    ownerConversationId: params.ownerConversationId,
    callId: api.callId,
    toolName,
    mode: "single",
    content: savedContent,
  });
  const preview = outcome.ok
    ? fitPreview(buildPreview(text, { path: outcome.ref.path, note: capNote }), budget.singleTokens, toolName, isError, api.callId)
    : safeFailurePreview({
        text,
        budget,
        toolName,
        isError,
        callId: api.callId,
        note: capNote ? `${capNote} 写入或登记引用失败，无法回读。` : undefined,
      });
  return { ...result, content: [{ type: "text", text: preview }] };
}

/** 主机工具采集触顶时在预览中注明可恢复范围。 */
function hostCapNote(toolName: string, result: ToolExecutionResult): string | undefined {
  if (!HOST_TOOL_NAMES.has(toolName)) return undefined;
  const details = result.details as any;
  if (details?.collection_capped) {
    return "注：SSH 输出采集已达上限，仅保存已采集的脱敏内容，未采集部分无法恢复。";
  }
  return undefined;
}

/**
 * 写入或登记引用失败时的安全预览：只给受单条 Token 预算约束的预览，省略无效路径与回读指令。
 * 预算不可用时退到最小必要提示（只保留失败脚注），绝不返回原文。
 */
export function safeFailurePreview(params: {
  text: string;
  budget?: ResultBudget;
  toolName: string;
  isError: boolean;
  callId: string;
  note?: string;
}): string {
  const preview = buildPreview(params.text, {
    note: params.note ?? "写入或登记引用失败，无法回读。",
  });
  if (!params.budget) return shortenPreview(preview, 0);
  return fitPreview(preview, params.budget.singleTokens, params.toolName, params.isError, params.callId);
}

function fitPreview(
  preview: string,
  maxTokens: number,
  toolName: string,
  isError: boolean,
  callId: string,
): string {
  const measure = (candidate: string) => estimateToolMessageTokens(toolName, candidate, isError, callId);
  if (measure(preview) <= maxTokens) return preview;
  // 先按 2:1 逐步缩短首尾预览，保留路径与恢复说明。
  let current = preview;
  for (let i = 0; i < 40 && measure(current) > maxTokens; i++) {
    const next = shortenPreview(current, Math.floor(current.length * 0.8));
    if (next === current) break;
    current = next;
  }
  // 已缩到只剩脚注（最小必要提示）时保留它：绝不返回空文本，剩下的交给整轮与暂停流程。
  return current;
}

// ─────────────────────────── 整轮卸载 ───────────────────────────

export interface ResultItem {
  callId: string;
  toolName: string;
  message: ToolResultMessage;
  entryId?: number;
}

export interface EnforceOptions {
  mode: "round" | "recovery";
  conversationId: string;
  ownerConversationId: string;
  budget: ResultBudget;
  single: boolean;
  round: boolean;
}

export interface EnforcedItem {
  item: ResultItem;
  changed: boolean;
  action?: "offload" | "shorten" | "pause";
  path?: string;
}

export interface EnforceOutcome {
  items: EnforcedItem[];
  blocked?: { reason: string };
}

function messageText(message: ToolResultMessage): string {
  return contentText(message.content);
}

function withText(message: ToolResultMessage, text: string): ToolResultMessage {
  return { ...message, content: [{ type: "text", text }] } as ToolResultMessage;
}

function itemTokens(item: ResultItem): number {
  return estimateMessageTokens(item.message);
}

/** 可继续缩短的条目：已卸载预览、失败提示与回读页。 */
function shrinkable(item: ResultItem): boolean {
  const text = messageText(item.message);
  if (isReadResultTool(item.toolName)) return true;
  return isOffloadPreview(text);
}

/**
 * 整轮预算处理：按最大结果优先逐条卸载可缩减的原文，字符相同按调用顺序；
 * 每次替换后重算，满足预算即停止；已生成的预览、失败提示与回读页只缩短、不再卸载。
 */
export function enforceResultBudget(
  service: ToolResultService,
  items: ResultItem[],
  options: EnforceOptions,
): EnforceOutcome {
  const results: EnforcedItem[] = items.map((item) => ({ item, changed: false }));
  const totalChars = () => results.reduce((sum, entry) => sum + messageText(entry.item.message).length, 0);
  const totalTokens = () => results.reduce((sum, entry) => sum + itemTokens(entry.item), 0);
  const overBudget = () => totalChars() > ROUND_CHAR_LIMIT || totalTokens() > options.budget.roundTokens;

  if (options.single) {
    for (const entry of results) {
      const text = messageText(entry.item.message);
      const limit = charLimitForTool(entry.item.toolName);
      const tooLong = text.length > limit || itemTokens(entry.item) > options.budget.singleTokens;
      if (!tooLong) continue;
      if (isReadResultTool(entry.item.toolName)) {
        shortenItem(service, entry, options, options.budget.singleTokens);
        continue;
      }
      if (isOffloadPreview(text)) {
        shortenItem(service, entry, options, options.budget.singleTokens);
        continue;
      }
      offloadItem(service, entry, options);
    }
  }

  if (options.round && overBudget()) {
    // 先卸载可缩减的原文，按原文字符数从大到小，同大小按调用顺序。
    const candidates = results
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => {
        if (isReadResultTool(entry.item.toolName)) return false;
        return !isOffloadPreview(messageText(entry.item.message));
      })
      .sort((a, b) => {
        const diff = messageText(b.entry.item.message).length - messageText(a.entry.item.message).length;
        return diff !== 0 ? diff : a.index - b.index;
      });
    for (const { entry } of candidates) {
      if (!overBudget()) break;
      // 只卸载确实能节省空间的结果：预览比原文更长时不值得生成新的结果文件。
      if (!offloadSavesSpace(service, messageText(entry.item.message))) continue;
      offloadItem(service, entry, options);
    }
    // 再缩短预览、失败提示与回读页，每次替换后重算。
    for (let pass = 0; pass < 60 && overBudget(); pass++) {
      let changed = false;
      const shrinkables = results
        .filter((entry) => shrinkable(entry.item))
        .sort((a, b) => messageText(b.item.message).length - messageText(a.item.message).length);
      for (const entry of shrinkables) {
        if (!overBudget()) break;
        if (shortenItem(service, entry, options, undefined, 0.8)) changed = true;
      }
      if (!changed) break;
    }
    // 仍超限时保留已缩到最小的预览/回读页（含路径或失败提示），由发出请求前的复核与暂停判定处理。
  }
  return {
    items: results,
    blocked: overBudget() ? { reason: "insufficient_context_budget" } : undefined,
  };
}

/** 卸载后的预览是否比原文更短；结果路径长度固定（res_ + 32 位十六进制 + .txt）。 */
function offloadSavesSpace(service: ToolResultService, text: string): boolean {
  const placeholder = join(service.resultDir, `res_${"0".repeat(32)}.txt`);
  return buildPreview(text, { path: placeholder }).length < text.length;
}

function offloadItem(service: ToolResultService, entry: EnforcedItem, options: EnforceOptions): void {
  const item = entry.item;
  const text = messageText(item.message);
  const outcome = service.writeResult({
    conversationId: options.conversationId,
    ownerConversationId: options.ownerConversationId,
    callId: item.callId,
    entryId: item.entryId ?? null,
    toolName: item.toolName,
    mode: options.mode,
    content: text,
  });
  const preview = outcome.ok
    ? buildPreview(text, { path: outcome.ref.path })
    : buildPreview(text, { note: "写入或登记引用失败，无法回读。" });
  entry.item = { ...item, message: withText(item.message, preview) };
  entry.changed = true;
  entry.action = "offload";
  if (outcome.ok) entry.path = outcome.ref.path;
}

function shortenItem(
  service: ToolResultService,
  entry: EnforcedItem,
  options: EnforceOptions,
  maxTokens: number | undefined,
  factor = 0.8,
): boolean {
  const item = entry.item;
  const text = messageText(item.message);
  const measure =
    maxTokens !== undefined
      ? (candidate: string) =>
          estimateToolMessageTokens(item.toolName, candidate, item.message.isError === true, item.callId)
      : undefined;
  let next = text;
  let nextDetails: ReadPageDetails | undefined;
  if (isReadResultTool(item.toolName)) {
    // 整轮缩短（未传 maxTokens）每次只缩一步，由调用方重算合计后再决定；否则缩到满足单条上限。
    const passes = maxTokens === undefined ? 1 : 60;
    for (let i = 0; i < passes; i++) {
      if (measure && maxTokens !== undefined && measure(next) <= maxTokens) break;
      const shortened = shortenReadPage((item.message as any).details, next, factor);
      if (shortened.text === next) break;
      next = shortened.text;
      if (shortened.details) nextDetails = shortened.details;
    }
  } else {
    next = shortenPreview(text, Math.max(120, Math.floor(text.length * factor)));
  }
  if (measure && maxTokens !== undefined && measure(next) > maxTokens) {
    next = fitPreview(next, maxTokens, item.toolName, item.message.isError === true, item.callId);
  }
  if (next === text) return false;
  const updated = withText(item.message, next) as any;
  if (nextDetails) updated.details = nextDetails;
  entry.item = { ...item, message: updated };
  entry.changed = true;
  entry.action = "shorten";
  return true;
}

// ─────────────────────────── 回读页 ───────────────────────────

export interface ReadPageDetails {
  path: string;
  start_line: number;
  start_char_offset: number;
  total_lines: number;
  next_offset: number | null;
  next_char_offset: number;
  page_chars: number;
  /** 是否为行内续读片段。 */
  inline?: boolean;
}

/** 组装回读页：页面正文 + 续读说明脚注。 */
export function buildReadPage(text: string, details: ReadPageDetails): string {
  const footer: string[] = [];
  if (details.next_offset === null) {
    footer.push(`已读完：共 ${details.total_lines} 行，本页从第 ${details.start_line} 行开始。`);
  } else if (details.next_char_offset > 0) {
    footer.push(
      `第 ${details.next_offset} 行未读完（共 ${details.total_lines} 行）。` +
        `续读：${READ_TOOL_RESULT_NAME}(path="${details.path}", offset=${details.next_offset}, char_offset=${details.next_char_offset})`,
    );
  } else {
    footer.push(
      `共 ${details.total_lines} 行。` +
        `续读：${READ_TOOL_RESULT_NAME}(path="${details.path}", offset=${details.next_offset})`,
    );
  }
  return `${text}${READ_FOOTER_MARK} ${footer.join(" ")}`;
}

/** 从回读页内容中拆出正文。 */
export function stripReadFooter(content: string): string {
  const at = content.lastIndexOf(READ_FOOTER_MARK);
  return at < 0 ? content : content.slice(0, at);
}

/** 去掉末尾的高位代理码元，保证不拆开 UTF-16 代理对（非 BMP 字符）。 */
function safeCutLength(text: string, length: number): number {
  if (length <= 0) return 0;
  if (length >= text.length) return text.length;
  const prev = text.charCodeAt(length - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? length - 1 : length;
}

/**
 * 按“字符上限 + Token 上限（计入续读说明与诊断）”拟合一个回读页，
 * 同时更新正文、续读说明与结构化游标。
 */
export function fitReadPage(input: {
  text: string;
  base: Omit<ReadPageDetails, "next_offset" | "next_char_offset" | "page_chars">;
  endsAtSuffixBoundary: boolean;
  maxTokens: number;
  charLimit: number;
  extraText?: string;
  toolName: string;
  callId: string;
  isError?: boolean;
}): { body: string; details: ReadPageDetails; content: string } {
  const measure = (content: string) => {
    const blocks = [{ type: "text", text: content }];
    if (input.extraText) blocks.push({ type: "text", text: input.extraText });
    return estimateMessageTokens({
      role: "toolResult",
      toolCallId: input.callId,
      toolName: input.toolName,
      content: blocks,
      isError: input.isError === true,
      timestamp: 0,
    } as any);
  };
  const build = (length: number) => {
    const len = safeCutLength(input.text, length);
    const body = input.text.slice(0, len);
    const endsAtBoundary = len >= input.text.length ? input.endsAtSuffixBoundary : body.endsWith("\n");
    const next = advancePosition(
      {
        start_line: input.base.start_line,
        start_char_offset: input.base.start_char_offset,
        total_lines: input.base.total_lines,
      },
      body,
      endsAtBoundary,
    );
    const details: ReadPageDetails = { ...input.base, ...next, page_chars: body.length };
    const content = buildReadPage(body, details);
    return { body, details, content };
  };
  const fits = (candidate: { content: string }) =>
    candidate.content.length <= input.charLimit && measure(candidate.content) <= input.maxTokens;
  const full = build(input.text.length);
  if (fits(full)) return full;
  let low = 0;
  let high = input.text.length;
  let best = build(0);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = build(mid);
    if (fits(candidate)) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** 按整轮预算缩短回读页，并更新续读位置到第一处未返回内容。 */
export function shortenReadPage(
  details: ReadPageDetails | undefined,
  content: string,
  factor: number,
): { text: string; details?: ReadPageDetails } {
  const body = stripReadFooter(content);
  if (!details || typeof details.start_line !== "number") {
    return { text: shortenPreview(content, Math.max(120, Math.floor(content.length * factor))) };
  }
  if (body.length === 0) {
    // 已无正文：不再缩短，避免产生原地循环的空页。
    return { text: content, details };
  }
  let target = safeCutLength(body, Math.max(1, Math.floor(body.length * factor)));
  if (target === 0) target = safeCutLength(body, 2);
  if (target === 0) target = body.length;
  if (target >= body.length) return { text: content, details };
  const kept = body.slice(0, target);
  const endsAtBoundary = kept.endsWith("\n");
  const next = advancePosition(details, kept, endsAtBoundary);
  const updated: ReadPageDetails = { ...details, ...next, page_chars: kept.length };
  return { text: buildReadPage(kept, updated), details: updated };
}

/**
 * 根据已返回正文计算下一处未返回内容的位置。
 * `endsAtLineBoundary` 表示 `kept` 的最后一行是否已经完整返回。
 */
export function advancePosition(
  details: Pick<ReadPageDetails, "start_line" | "start_char_offset" | "total_lines">,
  kept: string,
  endsAtLineBoundary: boolean,
): { next_offset: number | null; next_char_offset: number } {
  const lines = kept.split("\n");
  const last = lines[lines.length - 1] ?? "";
  let nextLine: number;
  let charOffset = 0;
  if (last.length === 0) {
    // 以换行结束：最后一行空串不算未返回内容。
    nextLine = details.start_line + lines.length - 1;
  } else if (endsAtLineBoundary) {
    nextLine = details.start_line + lines.length;
  } else {
    nextLine = details.start_line + lines.length - 1;
    const baseChar = lines.length === 1 ? details.start_char_offset : 0;
    charOffset = baseChar + last.length;
  }
  if (nextLine > details.total_lines) return { next_offset: null, next_char_offset: 0 };
  return { next_offset: nextLine, next_char_offset: charOffset };
}

// ─────────────────────────── 回读工具 ───────────────────────────

const readTool = createReadTool();

function textResult(text: string, isError = false, details?: unknown) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
    ...(details === undefined ? {} : { details: details as any }),
  };
}

function readFailure(message: string) {
  return textResult(`无法回读：${message}`, true);
}

/**
 * 受限回读工具：按行读取本会话获授权的结果文件，支持从末尾倒数与超长单行续读；
 * 读取本身始终豁免卸载，超限时只缩短当前页。
 */
export function createReadResultTool(service: ToolResultService): ToolRegistration<any, any> {
  return {
    name: READ_TOOL_RESULT_NAME,
    description:
      "分段读取本会话已卸载的工具结果文件（只读、按行分页）。offset 从 1 开始，负数从末尾倒数；limit 指定行数；超长单行用 char_offset 在行内续读。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "卸载结果文件路径" },
        offset: { type: "number", description: "起始行号（从 1 开始，负数从末尾倒数）" },
        limit: { type: "number", description: "读取行数，默认 200" },
        char_offset: { type: "number", description: "行内起始字符位置，默认 0" },
      },
      required: ["path"],
      additionalProperties: false,
    } as any,
    replay: "safe",
    outputLimits: { maxBytes: 1_000_000, maxLines: 100_001 },
    async execute(args: any, api: any, context: any) {
      const conversationId = String(api.conversationId);
      const rawPath = typeof args?.path === "string" ? args.path : "";
      if (!rawPath) return readFailure("缺少结果文件路径。");
      const ref = service.authorize(conversationId, rawPath);
      if (!ref) {
        return readFailure("结果路径未在当前会话授权，或引用已失效；请勿重跑原操作，可回到原结论继续分析。");
      }
      const env = api.env as ExecutionEnv | undefined;
      if (!env) return readFailure("当前会话没有可用的受限读取环境。");
      const opened = await env.openBinaryReader(ref.path, undefined, context);
      if (!opened.ok) {
        return readFailure("结果文件缺失或无法读取，引用仍保留但内容不可恢复；请勿重跑原操作。");
      }
      const reader = opened.value;
      try {
        const info = await reader.info(context);
        if (!info.ok) return readFailure("结果文件缺失或无法读取；请勿重跑原操作。");
        const full = await reader.scanLines({ startLine: 0 }, context);
        if (!full.ok) return readFailure("结果文件无法扫描行号；请勿重跑原操作。");
        const totalLines = full.value.newlines + 1;
        const limitArg = args?.limit;
        if (limitArg !== undefined && (!Number.isInteger(limitArg) || limitArg <= 0)) {
          return readFailure(`limit 必须为正整数，收到 ${String(limitArg)}。`);
        }
        const limit = Math.min(2_000, limitArg ?? READ_DEFAULT_LINES);
        const offsetArg = args?.offset;
        if (offsetArg !== undefined && (!Number.isInteger(offsetArg) || offsetArg === 0)) {
          return readFailure(`offset 必须为非零整数（负数从末尾倒数），收到 ${String(offsetArg)}。`);
        }
        let startLine = 1;
        if (offsetArg !== undefined) {
          startLine = offsetArg < 0 ? totalLines + offsetArg + 1 : offsetArg;
        }
        if (startLine < 1 || startLine > totalLines) {
          return readFailure(`offset ${String(offsetArg)} 超出文件行范围（共 ${totalLines} 行）。`);
        }
        const charOffsetArg = args?.char_offset;
        if (charOffsetArg !== undefined && (!Number.isInteger(charOffsetArg) || charOffsetArg < 0)) {
          return readFailure(`char_offset 必须为非负整数，收到 ${String(charOffsetArg)}。`);
        }
        const charOffset = charOffsetArg ?? 0;

        const budget = await resolveBudget(service, {
          conversationId,
          context,
          model: (await api.agent(context)).model,
          models: api.models,
          callId: api.callId,
        });

        // 先判断首行是否超长：超长单行用 BinaryReader 在行内续读。
        const lineScan = await reader.scanLines({ startLine: startLine - 1, endLine: startLine }, context);
        const firstLineBytes = lineScan.ok ? lineScan.value.firstLineBytes : 0;
        const pageCharLimit = charLimitForTool(READ_TOOL_RESULT_NAME);
        if (firstLineBytes > READ_PAGE_BYTES || charOffset > 0) {
          const lineText = await readLineText(reader, context, startLine - 1);
          if (lineText === undefined) return readFailure("结果文件无法读取指定行。");
          if (charOffset >= lineText.length) {
            return readFailure(
              `char_offset ${charOffset} 超出第 ${startLine} 行长度（该行共 ${lineText.length} 字符）。`,
            );
          }
          const slice = lineText.slice(charOffset);
          const fitted = fitReadPage({
            text: slice,
            base: {
              path: ref.path,
              start_line: startLine,
              start_char_offset: charOffset,
              total_lines: totalLines,
              inline: true,
            },
            endsAtSuffixBoundary: true,
            maxTokens: budget.singleTokens,
            charLimit: pageCharLimit,
            toolName: READ_TOOL_RESULT_NAME,
            callId: api.callId,
          });
          return textResult(fitted.content, false, fitted.details);
        }

        // 常规读取复用 pi 原生 read（受 50 KiB / 2,000 行分页限制）。
        const nativeResult = await readTool.execute(
          { path: ref.path, offset: startLine, limit } as any,
          api,
          context,
        );
        const rawText = joinContentText(nativeResult.content);
        const diagnostics = (nativeResult.diagnostics ?? []).filter(
          (diagnostic: any) => !/bash:|sed -n/i.test(String(diagnostic?.message ?? "")),
        );
        const diagnosticsText = diagnostics.map((diagnostic: any) => String(diagnostic?.message ?? "")).join("\n");
        const fitted = fitReadPage({
          text: rawText,
          base: {
            path: ref.path,
            start_line: startLine,
            start_char_offset: 0,
            total_lines: totalLines,
          },
          endsAtSuffixBoundary: true,
          maxTokens: budget.singleTokens,
          charLimit: pageCharLimit,
          extraText: diagnosticsText || undefined,
          toolName: READ_TOOL_RESULT_NAME,
          callId: api.callId,
          isError: nativeResult.isError === true,
        });
        return {
          ...textResult(fitted.content, nativeResult.isError === true, fitted.details),
          ...(diagnostics.length > 0 ? { diagnostics } : {}),
        };
      } finally {
        await reader.close(context);
      }
    },
  };
}

async function readLineText(
  reader: BinaryReader,
  context: any,
  lineIndex: number,
): Promise<string | undefined> {
  const scan = await reader.scanLines({ startLine: lineIndex, endLine: lineIndex + 1 }, context);
  if (!scan.ok) return undefined;
  const bytes = scan.value;
  const length = Math.max(0, bytes.end - bytes.start);
  if (length === 0) return "";
  const read = await reader.read(bytes.start, length, context);
  if (!read.ok) return undefined;
  return new TextDecoder("utf-8").decode(read.value);
}

// ─────────────────────────── 发出请求前的安全兑底 ───────────────────────────

/** 最后一条助手消息之后的工具结果条目（本轮工具结果）。 */
export function trailingToolItems(messages: readonly any[]): ResultItem[] {
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const items: ResultItem[] = [];
  for (let i = lastAssistant + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role !== "toolResult") continue;
    items.push({ callId: String(message.toolCallId ?? ""), toolName: String(message.toolName ?? ""), message });
  }
  return items;
}

/** 绑定引用是记账，不得因它失败而放弃卸载与替换。 */
function safeBind(service: ToolResultService, conversationId: string, callId: string, entryId: number): void {
  try {
    service.bindEntry(conversationId, callId, entryId);
  } catch {
    // 绑定失败不影响本次安全替换；下次请求前复核会重试。
  }
}

/** 提交上下文替换记录；提交失败时本次请求仍使用安全替换，下次复核重试。 */
async function safeCommit(
  service: ToolResultService,
  api: any,
  context: any,
  edits: ContextEdit[],
  data: unknown,
): Promise<boolean> {
  try {
    if (service.simulate.failCommit) throw new Error("simulated commit failure");
    await api.commit(async (tx: any) => {
      await tx.appendEntry(OffloadEntry, Number(api.conversationId), { edits, data });
      return undefined;
    }, context);
    return true;
  } catch {
    return false;
  }
}

/**
 * 发出请求前的最后一道安全兑底：任何复核失败都不得把超限原文交给模型。
 * 只做纯文本替换，不写文件、不访问存储，因此不会再次抛出。
 */
export function safeBeforeRequestFallback(
  service: ToolResultService,
  params: { messages: readonly any[]; budget: ResultBudget | undefined },
): readonly any[] {
  const messages = params.messages as any[];
  const items = trailingToolItems(messages);
  if (items.length === 0) return messages;
  const budget = params.budget;
  const next = [...messages];
  const replace = (item: ResultItem, text: string) => {
    const updated = withText(item.message, text);
    const index = next.findIndex(
      (message) => message?.role === "toolResult" && message.toolCallId === item.callId,
    );
    if (index >= 0) next[index] = updated;
    item.message = updated;
  };
  for (const item of items) {
    const text = messageText(item.message);
    const limit = charLimitForTool(item.toolName);
    const tokens = itemTokens(item);
    const fits = budget
      ? text.length <= limit && tokens <= budget.singleTokens
      : text.length <= limit;
    if (fits) continue;
    if (!budget) {
      replace(item, PAUSE_NOTICE);
      continue;
    }
    const failure = buildPreview(text, { note: "写入或登记引用失败，无法回读。" });
    const fitted = fitPreview(failure, budget.singleTokens, item.toolName, item.message.isError === true, item.callId);
    replace(item, fitted);
  }
  // 整轮仍超限时，从最大结果开始换成最小安全提示。
  const over = () =>
    budget !== undefined &&
    (items.reduce((sum, item) => sum + messageText(item.message).length, 0) > ROUND_CHAR_LIMIT ||
      items.reduce((sum, item) => sum + itemTokens(item), 0) > budget.roundTokens);
  for (let pass = 0; pass < items.length + 1 && over(); pass++) {
    const largest = [...items].sort((a, b) => messageText(b.message).length - messageText(a.message).length)[0];
    if (!largest || messageText(largest.message) === PAUSE_NOTICE) break;
    replace(largest, PAUSE_NOTICE);
  }
  return next;
}

/**
 * 发出请求前的暂停判定：即使只保留最小必要提示（或失败提示）也放不进本轮预算时，
 * 按 ADR-0016 暂停生成并说明原因（由生成任务提交失败状态，不发出模型请求）。
 */
export function evaluateRoundPause(
  view: { messages: readonly any[] },
  model: { contextWindow: number; maxTokens: number } | undefined,
): string | undefined {
  if (!model || model.contextWindow <= 0) return undefined;
  const items = trailingToolItems(view.messages);
  if (items.length === 0) return undefined;
  const trailingTokens = items.reduce((sum, item) => sum + itemTokens(item), 0);
  const used = Math.max(0, usedTokens(view as any) - trailingTokens);
  const budget = computeBudget(model, used);
  const minimal = items.map((item) => {
    const text = messageText(item.message);
    const current = itemTokens(item);
    if (isReadResultTool(item.toolName)) {
      const details = (item.message as any).details;
      if (details && typeof details.start_line === "number") {
        const minimalPage = shortenReadPage(details, text, 0.0001).text;
        return Math.min(
          current,
          estimateToolMessageTokens(item.toolName, minimalPage, item.message.isError === true, item.callId),
        );
      }
    } else if (isOffloadPreview(text)) {
      const minimalPreview = shortenPreview(text, 0);
      return Math.min(
        current,
        estimateToolMessageTokens(item.toolName, minimalPreview, item.message.isError === true, item.callId),
      );
    }
    // 原文可卸载为预览（写入失败时退为最小提示），最小可达量取两者较小值。
    const notice = estimateToolMessageTokens(item.toolName, PAUSE_NOTICE, item.message.isError === true, item.callId);
    return Math.min(current, notice);
  });
  const total = minimal.reduce((sum, value) => sum + value, 0);
  const fits = total <= budget.roundTokens && minimal.every((value) => value <= budget.singleTokens);
  if (fits) return undefined;
  return (
    `工具结果超出当前上下文容量：即使只保留必要提示也需约 ${total} Token，` +
    `当前仅剩 ${budget.available} Token（窗口 ${budget.contextWindow}，已用 ${budget.usedTokens}，回答预留 ${budget.reserveTokens}）。` +
    "已暂停本次生成并保留原工具执行状态；请重试、缩短输入或切换到窗口更大的模型。"
  );
}

// ─────────────────────────── 钩子入口 ───────────────────────────

/** 所属主会话（管理清理范围），缺省为当前会话。 */
function ownerIdFrom(conversationId: string, ownerId: string | undefined): string {
  return String(ownerId ?? conversationId);
}

/** 整轮钩子：对齐本轮全部结果，超限时卸载最大结果并写入上下文替换记录。 */
export async function handleAfterTools(
  service: ToolResultService,
  params: {
    assistantEntryId: number;
    resultEntryIds: readonly number[];
    api: any;
    context: any;
    ownerConversationId: string;
  },
): Promise<void> {
  const { api, context } = params;
  if (service.simulate.failAfterTools) throw new Error("simulated afterTools failure");
  const conversationId = String(api.conversationId);
  const items: ResultItem[] = [];
  for (const id of params.resultEntryIds) {
    const entry = await api.entry(id, context);
    const message = entry?.model?.[0] as ToolResultMessage | undefined;
    if (!message || message.role !== "toolResult") continue;
    // 绑定单条卸载已建立的引用到原结果条目（记账失败不得影响卸载）。
    safeBind(service, conversationId, message.toolCallId, Number(id));
    items.push({ callId: message.toolCallId, toolName: message.toolName, message, entryId: Number(id) });
  }
  if (items.length === 0) return;

  const budget = await resolveBudget(service, {
    conversationId,
    context,
    model: (await api.agent(context)).model,
    models: api.models,
    assistantEntryId: params.assistantEntryId,
  });
  const outcome = enforceResultBudget(service, items, {
    mode: "round",
    conversationId,
    ownerConversationId: ownerIdFrom(conversationId, params.ownerConversationId),
    budget,
    single: false,
    round: true,
  });
  const changed = outcome.items.filter((entry) => entry.changed && entry.item.entryId !== undefined);
  // 整轮卸载新建的引用同样绑定到原结果条目。
  for (const entry of outcome.items) {
    if (entry.item.entryId !== undefined) {
      safeBind(service, conversationId, entry.item.callId, entry.item.entryId);
    }
  }
  if (changed.length === 0) return;
  // 先持久化待补交的替换：即使提交失败或进程重启，下次发请求前仍能恢复实际发出的预览。
  service.savePendingReplacements(
    conversationId,
    changed.map((entry) => ({
      entryId: Number(entry.item.entryId),
      callId: entry.item.callId,
      toolName: entry.item.toolName,
      text: messageText(entry.item.message),
      details: (entry.item.message as any).details,
      isError: entry.item.message.isError === true,
      action: entry.action ?? "shorten",
    })),
  );
  if (service.simulate.skipEdit) return;
  const edits: ContextEdit[] = changed.map((entry) => ({
    target: entry.item.entryId as EntryId,
    action: "replace",
    messages: [entry.item.message],
  }));
  const data = {
    items: changed.map((entry) => ({
      entryId: Number(entry.item.entryId),
      callId: entry.item.callId,
      toolName: entry.item.toolName,
      action: entry.action ?? "shorten",
      ...(entry.path ? { path: entry.path } : {}),
      chars: messageText(entry.item.message).length,
    })),
    ...(outcome.blocked ? { blocked: outcome.blocked } : {}),
  };
  const persisted = await safeCommit(service, api, context, edits, data);
  if (persisted) {
    service.clearPendingReplacements(
      conversationId,
      changed.map((entry) => Number(entry.item.entryId)),
    );
  }
}

/** 按已持久化的待补交预览重建上下文替换用的工具结果消息（保留原执行状态）。 */
export function pendingReplacementMessage(
  record: Pick<PendingReplacement, "callId" | "toolName" | "text" | "details" | "isError">,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: record.callId ?? "",
    toolName: record.toolName ?? "",
    content: [{ type: "text", text: record.text }],
    isError: record.isError === true,
    timestamp: 0,
    ...(record.details === undefined ? {} : { details: record.details }),
  } as ToolResultMessage;
}

/** 每个条目生效的上下文替换：待补交记录先生效，已落盘的替换记录覆盖之。 */
export function effectiveReplacements(
  entries: readonly any[],
  pendingReplacements: readonly PendingReplacement[] = [],
): Map<number, { text: string; details?: unknown }> {
  const effective = new Map<number, { text: string; details?: unknown }>();
  for (const pending of pendingReplacements) {
    effective.set(Number(pending.entryId), { text: pending.text, details: pending.details });
  }
  for (const entry of entries) {
    const edits = (entry as any)?.edits;
    if (!Array.isArray(edits)) continue;
    for (const edit of edits) {
      if (!edit || edit.target === undefined) continue;
      effective.set(Number(edit.target), {
        text: edit.action === "omit" ? "" : contentText(edit.messages?.[0]?.content),
        details: (edit.messages?.[0] as any)?.details,
      });
    }
  }
  return effective;
}

/**
 * 补交待恢复的替换记录：提交失败的替换在压缩前等新的提交机会重试，
 * 成功后实际发出的预览也进入引擎上下文，压缩、占用与下一次请求看到同一内容。
 */
export async function retryPendingReplacements(
  service: ToolResultService,
  runtime: { conversationId: number; commit: (change: (tx: any) => Promise<undefined>, context: any) => Promise<void> },
  context: any,
): Promise<boolean> {
  const conversationId = String(runtime.conversationId);
  const pending = service.listPendingReplacements(conversationId);
  if (pending.length === 0) return false;
  if (service.simulate.failCommit) return false;
  const edits: ContextEdit[] = pending.map((record) => ({
    target: record.entryId as EntryId,
    action: "replace",
    messages: [pendingReplacementMessage(record)],
  }));
  try {
    await runtime.commit(async (tx: any) => {
      await tx.appendEntry(OffloadEntry, Number(runtime.conversationId), {
        edits,
        data: {
          items: pending.map((record) => ({
            entryId: record.entryId,
            callId: record.callId ?? "",
            toolName: record.toolName ?? "",
            action: record.action ?? "shorten",
            chars: record.text.length,
          })),
        },
      });
      return undefined;
    }, context);
  } catch {
    // 仍无法提交：保留待补交记录，由压缩前的判定阻止把原文交给摘要模型。
    return false;
  }
  service.clearPendingReplacements(
    conversationId,
    pending.map((record) => record.entryId),
  );
  return true;
}

/** 带详情的工具结果文本替换（回读页需要同时更新结构化游标）。 */
function withDetailsText(message: ToolResultMessage, text: string, details?: unknown): ToolResultMessage {
  const updated = withText(message, text) as any;
  if (details !== undefined) updated.details = details;
  return updated;
}

/** 发出请求前的最终复核：结果与替换记录不一致时补齐，绝不回退到超限原文。 */
export async function verifyBeforeRequest(
  service: ToolResultService,
  params: { messages: readonly any[]; api: any; context: any; ownerConversationId: string },
): Promise<readonly any[] | undefined> {
  const { api, context } = params;
  const conversationId = String(api.conversationId);
  const messages = params.messages as any[];
  // 只复核本轮（最后一条助手消息之后）的工具结果；之前提交失败（含进程重启）尚未落盘的替换继续按预览处理。
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  const start = lastAssistant + 1;

  // 持久化的待补交替换：重启后仍能恢复实际发出的预览与说明。
  const pendingByEntry = new Map<number, ReturnType<ToolResultService["listPendingReplacements"]>[number]>();
  const pendingByCall = new Map<string, ReturnType<ToolResultService["listPendingReplacements"]>[number]>();
  for (const record of service.listPendingReplacements(conversationId)) {
    pendingByEntry.set(record.entryId, record);
    if (record.callId) pendingByCall.set(record.callId, record);
  }

  const conv = await service.conversation(conversationId, context);
  const entries = conv
    ? (await conv.entries({ order: "descending" }, 256, undefined, context)).items
    : [];
  const entryIdByCall = new Map<string, number>();
  for (const entry of entries) {
    const message = entry.model?.[0] as any;
    if (entry.kind === "pi.tool-result" && message?.toolCallId) {
      entryIdByCall.set(String(message.toolCallId), Number(entry.id));
    }
  }
  // 当前有效引用：用于补齐条目绑定，以及恢复“已卸载但替换记录丢失”的原文。
  const refsByEntry = new Map<number, ResultRef>();
  const refsByCall = new Map<string, ResultRef>();
  for (const ref of service.listRefs(conversationId)) {
    if (ref.revokedAt !== null) continue;
    if (ref.entryId !== null) refsByEntry.set(ref.entryId, ref);
    if (ref.callId) refsByCall.set(ref.callId, ref);
  }

  // 单条已卸载的引用也要在后续请求前补齐原结果条目绑定（钩子或绑定失败后重启仍可恢复）。
  for (const ref of service.listRefs(conversationId)) {
    if (ref.revokedAt !== null || ref.entryId !== null || !ref.callId) continue;
    const entryId = entryIdByCall.get(ref.callId);
    if (entryId !== undefined) safeBind(service, conversationId, ref.callId, entryId);
  }

  const items: ResultItem[] = [];
  const forced = new Set<string>();
  // 沿用待补交记录里已记下的卸载动作，复核不改文字时也不失真。
  const pendingActions = new Map<string, OffloadAction>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message?.role !== "toolResult") continue;
    const callId = String(message.toolCallId ?? "");
    const entryId = entryIdByCall.get(callId);
    const trailing = i >= start;
    const pending =
      (entryId !== undefined ? pendingByEntry.get(entryId) : undefined) ?? pendingByCall.get(callId);
    const ref =
      (entryId !== undefined ? refsByEntry.get(entryId) : undefined) ?? refsByCall.get(callId);
    const text = messageText(message);
    const staleRaw =
      ref !== undefined && !isOffloadPreview(text) && !isReadResultTool(message.toolName);
    if (!trailing && !pending && !staleRaw) continue;
    // 单条已卸载的引用也要在后续请求前补齐原结果条目绑定（钩子或绑定失败后重启仍可恢复）。
    if (entryId !== undefined) safeBind(service, conversationId, callId, entryId);
    let item: ResultItem = { callId, toolName: message.toolName, message, ...(entryId !== undefined ? { entryId } : {}) };
    if (pending) {
      item = { ...item, message: withDetailsText(message, pending.text, pending.details) };
      forced.add(callId);
      pendingActions.set(callId, pending.action ?? "shorten");
    } else if (staleRaw && ref) {
      item = { ...item, message: withText(message, buildPreview(text, { path: ref.path })) };
      forced.add(callId);
    }
    items.push(item);
  }
  if (items.length === 0) return undefined;

  const budget = await resolveBudget(service, {
    conversationId,
    context,
    model: (await api.agent(context)).model,
    models: api.models,
    assistantEntryId: lastAssistant >= 0 ? await entryIdOfAssistant(service, conversationId, context) : undefined,
  });
  const outcome = enforceResultBudget(service, items, {
    mode: "recovery",
    conversationId,
    ownerConversationId: ownerIdFrom(conversationId, params.ownerConversationId),
    budget,
    single: true,
    round: true,
  });
  const changed = outcome.items.filter((entry) => entry.changed || forced.has(entry.item.callId));
  if (changed.length === 0) return undefined;

  const edits: ContextEdit[] = [];
  const pendingToSave: PendingReplacement[] = [];
  for (const entry of changed) {
    const entryId = entry.item.entryId ?? entryIdByCall.get(entry.item.callId);
    if (entryId === undefined) continue;
    safeBind(service, conversationId, entry.item.callId, entryId);
    const text = messageText(entry.item.message);
    // 先持久化本次实际发出的内容：提交失败或重启后仍能恢复同一预览与执行状态。
    pendingToSave.push({
      entryId,
      callId: entry.item.callId,
      toolName: entry.item.toolName,
      text,
      details: (entry.item.message as any).details,
      isError: entry.item.message.isError === true,
      action: entry.action ?? pendingActions.get(entry.item.callId) ?? "shorten",
    });
    edits.push({ target: entryId as EntryId, action: "replace", messages: [entry.item.message] });
  }
  if (edits.length > 0) {
    service.savePendingReplacements(conversationId, pendingToSave);
    const data = {
      items: changed.map((entry) => ({
        entryId: entryIdByCall.get(entry.item.callId) ?? 0,
        callId: entry.item.callId,
        toolName: entry.item.toolName,
        action: entry.action ?? pendingActions.get(entry.item.callId) ?? "shorten",
        ...(entry.path ? { path: entry.path } : {}),
        chars: messageText(entry.item.message).length,
      })),
      ...(outcome.blocked ? { blocked: outcome.blocked } : {}),
    };
    const persisted = await safeCommit(service, api, context, edits, data);
    if (persisted) service.clearPendingReplacements(conversationId, pendingToSave.map((item) => item.entryId));
  }
  const next = [...messages];
  for (const entry of changed) {
    const index = next.findIndex(
      (message) => message?.role === "toolResult" && message.toolCallId === entry.item.callId,
    );
    if (index >= 0) next[index] = entry.item.message;
  }
  return next;
}

async function entryIdOfAssistant(
  service: ToolResultService,
  conversationId: string,
  context: any,
): Promise<number | undefined> {
  const conv = await service.conversation(conversationId, context);
  if (!conv) return undefined;
  const page = await conv.entries({ order: "descending" }, 64, undefined, context);
  const assistant = page.items.find((entry: EntryRecord) => entry.kind === "pi.assistant");
  return assistant ? Number(assistant.id) : undefined;
}
