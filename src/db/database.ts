import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { applySqliteMigrations, SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  normalizeOperationRiskTier,
  normalizeSecurityProfile,
  type ConversationScope,
  type ConversationSummary,
  type HostApprovalDecisionScope,
  type HostApprovalRecord,
  type HostApprovalStatus,
  type HostAuditLogItem,
  type HostAuditVerdict,
  type HostChannelKey,
  type HostSecurityMode,
  type HostSecurityProfile,
  type McpCredentialPublicView,
  type McpCredentialScopeMode,
  type ModelConfigItem,
  type ModelProviderConfig,
  type OperationRiskTier,
  type SessionDynamicGrant,
  type SettingsMap,
  type ThinkingLevel,
} from "../../shared/types.ts";
import {
  normalizeProviderModels,
  type ModelNormalizationContext,
} from "../agent/model-specs.ts";

// QQBot 审计日志的容量上限：防止网关重连风暴时表无限增长。
const QQ_LOGS_MAX_ROWS = 5000;
const QQ_LOGS_TRIM_EVERY = 200;

type ProviderRow = {
  id: string;
  name: string;
  protocol: ModelProviderConfig["protocol"];
  base_url: string;
  api_key: string;
  enabled: number;
  models_json: string;
};

// 主机操作审计表容量上限：滚动裁剪最旧记录，避免单文件 SQLite 无限膨胀。
export const HOST_AUDIT_LOGS_MAX_ROWS = 10_000;
const HOST_AUDIT_LOGS_TRIM_EVERY = 200;

// 全局默认红线黑名单：命中即定级为 forbidden（红线禁令）。
export const DEFAULT_HOST_DANGEROUS_PATTERNS = [
  String.raw`\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\s+(?:/|/\*|\.\.|\./\.\.)(?:\s|$)`,
  String.raw`\brm\s+-[a-zA-Z]*\s+(?:/|/\*)(?:\s|$)`,
  String.raw`\bmkfs(?:\.\w+)?\b`,
  String.raw`\bfdisk\b`,
  String.raw`\bdd\s+if=.*of=/dev/[a-z0-9]+`,
  String.raw`\b(?:reboot|shutdown|poweroff|init\s+0|init\s+6)\b`,
  String.raw`\b(?:Restart-Computer|Stop-Computer|Clear-Disk|Format-Volume|diskpart)\b`,
  String.raw`\bformat(?:\.exe|\.com)?\s+[a-z]:`,
  String.raw`>\s*/dev/(?:sd[a-z]|nvme[0-9]|hd[a-z])`,
  String.raw`\bchmod\s+-[a-zA-Z]*R[a-zA-Z]*\s+[0-7]*777\s+(?:/|/\*)(?:\s|$)`,
  String.raw`\bchown\s+-[a-zA-Z]*R[a-zA-Z]*\s+\S+\s+(?:/|/\*)(?:\s|$)`,
  String.raw`(?:^|[|;&\s])(?:sudo\s+)?(?:passwd|chpasswd)(?:\s|$)`,
  String.raw`:\(\)\s*\{[^}]*:\s*\|[^}]*&\s*\}`,
  // 覆盖擦除 SSH 授权文件（authorized_keys）应视为锁死红线的破坏行为。
  String.raw`(?:>>?\s*|tee\s+(?:-a\s+)?|cp\s+[^\n|;&]+\s+|mv\s+[^\n|;&]+\s+|install\s+[^\n|;&]+\s+)\S*authorized_keys(?:\s|$)`,
];

export const DEFAULT_SYSTEM_PROMPT = `你是一个专业的智能助手。请全程使用简体中文进行思考（包括思维链/CoT推理）与回答。

如果系统提供了参考资料，请优先基于参考资料回答问题，并保持回答简洁准确。若参考资料不足以回答问题，可结合自身知识补充，但需说明哪部分来自推断而非资料。`;

export const DEFAULT_SCOPE: ConversationScope = {
  kbIds: [],
  hostIds: [],
  hostDynamicGrants: [],
  webSearch: false,
  subagentEnabled: true,
};

/** `hosts.allowed_channels_json` 物理列默认值：仅保留存量库兼容，不再对外暴露。 */
const DEFAULT_HOST_ALLOWED_CHANNELS_JSON = '["web","qq_private"]';

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * 归一化会话作用域：只保留 `{ kbIds, hostIds, hostDynamicGrants, webSearch, subagentEnabled }`，
 * 历史存量 `scope_json` 中的 `hostSecurityModes` / `hostSecurityProfiles` 静默忽略。
 */
function normalizeConversationScope(raw: unknown): ConversationScope {
  const parsed =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const stringArray = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((item) => String(item)) : [];
  const grants = Array.isArray(parsed.hostDynamicGrants)
    ? (parsed.hostDynamicGrants as SessionDynamicGrant[])
    : [];
  return {
    kbIds: stringArray(parsed.kbIds),
    hostIds: stringArray(parsed.hostIds),
    hostDynamicGrants: grants,
    webSearch: parsed.webSearch === true,
    subagentEnabled: parsed.subagentEnabled !== false,
  };
}

export function maskSecret(value: string): string {
  if (!value) return "";
  if (value.length <= 8) return "******";
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

export class AppDatabase {
  readonly raw: DatabaseSync;
  readonly dbPath: string;
  private qqbotLogWrites = 0;
  private hostAuditWrites = 0;

  constructor(dbPath = process.env.DB_PATH || "./data/memoria.db") {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.raw = new DatabaseSync(dbPath);
    try {
      try {
        this.raw.exec("PRAGMA journal_mode = WAL");
        if (dbPath !== ":memory:") {
          this.raw.exec("BEGIN IMMEDIATE; COMMIT;");
        }
      } catch {
        this.raw.exec("PRAGMA locking_mode = EXCLUSIVE");
        this.raw.exec("PRAGMA journal_mode = DELETE");
        this.raw.exec("PRAGMA locking_mode = NORMAL");
      }
      this.raw.exec("PRAGMA synchronous = NORMAL");
      this.raw.exec("PRAGMA foreign_keys = ON");
      this.raw.exec("PRAGMA busy_timeout = 5000");
      this.initSchema();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private hasTable(tableName: string): boolean {
    const row = this.raw
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    return Boolean(row);
  }

  private hasColumn(tableName: string, columnName: string): boolean {
    if (!this.hasTable(tableName)) return false;
    const cols = this.raw.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === columnName);
  }

  private initSchema(): void {
    if (this.hasTable("vault_files") && !this.hasColumn("vault_files", "kb_id")) {
      this.raw.exec("DROP TABLE vault_files");
    }
    if (this.hasTable("tasks") && this.hasColumn("tasks", "task_type")) {
      this.raw.exec("DROP TABLE tasks");
    }
    if (this.hasTable("bot_host_links")) {
      this.raw.exec("DROP TABLE bot_host_links");
    }
    if (this.hasTable("bot_kb_links")) {
      this.raw.exec("DROP TABLE bot_kb_links");
    }

    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL DEFAULT 'openai-completions',
        base_url TEXT NOT NULL,
        api_key TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        models_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_conversations (
        id TEXT PRIMARY KEY,
        durable_id INTEGER NOT NULL UNIQUE,
        title TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'web',
        model_provider TEXT NOT NULL DEFAULT 'default',
        model_id TEXT NOT NULL DEFAULT '',
        thinking_level TEXT NOT NULL DEFAULT 'off',
        scope_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_conversations_updated ON app_conversations(updated_at DESC);

      CREATE TABLE IF NOT EXISTS knowledge_bases (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT 'upload',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kb_documents (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        path TEXT,
        source TEXT NOT NULL DEFAULT 'upload',
        content TEXT NOT NULL DEFAULT '',
        chunk_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kb_documents_kb ON kb_documents(kb_id);

      CREATE TABLE IF NOT EXISTS kb_chunks (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
        doc_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        segmented_text TEXT NOT NULL DEFAULT '',
        embedding BLOB,
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_kb_chunks_kb ON kb_chunks(kb_id);
      CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc ON kb_chunks(doc_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
        chunk_id UNINDEXED,
        kb_id UNINDEXED,
        doc_id UNINDEXED,
        segmented_text
      );

      CREATE TABLE IF NOT EXISTS vaults (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL UNIQUE REFERENCES knowledge_bases(id) ON DELETE CASCADE,
        type TEXT NOT NULL DEFAULT 'local',
        local_path TEXT,
        webdav_url TEXT,
        webdav_path TEXT,
        webdav_username TEXT,
        webdav_password TEXT,
        last_synced_at TEXT,
        syncing INTEGER NOT NULL DEFAULT 0,
        auto_sync INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vault_files (
        id TEXT PRIMARY KEY,
        vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
        kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
        doc_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
        rel_path TEXT NOT NULL,
        file_hash TEXT NOT NULL,
        mtime_ms REAL NOT NULL DEFAULT 0,
        synced_at TEXT NOT NULL,
        UNIQUE(vault_id, rel_path)
      );

      CREATE TABLE IF NOT EXISTS hosts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 22,
        username TEXT NOT NULL,
        auth_type TEXT NOT NULL DEFAULT 'password',
        credential TEXT NOT NULL DEFAULT '',
        proxy_url TEXT NOT NULL DEFAULT '',
        default_cwd TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        safe_mode INTEGER NOT NULL DEFAULT 1,
        security_mode TEXT NOT NULL DEFAULT 'ask_confirmation',
        security_profile TEXT NOT NULL DEFAULT 'guarded',
        writable_paths_json TEXT NOT NULL DEFAULT '["/tmp"]',
        sensitive_paths_json TEXT NOT NULL DEFAULT '[]',
        custom_rules_json TEXT NOT NULL DEFAULT '[]',
        allowed_channels_json TEXT NOT NULL DEFAULT '["web","qq_private"]',
        timeout_seconds INTEGER NOT NULL DEFAULT 30,
        status TEXT NOT NULL DEFAULT 'inactive',
        os_info TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invocation_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        method TEXT NOT NULL,
        model TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        error_msg TEXT
      );

      CREATE TABLE IF NOT EXISTS qqbot_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        category TEXT NOT NULL,
        level TEXT NOT NULL,
        event_type TEXT NOT NULL,
        source_type TEXT,
        source_id TEXT,
        user_name TEXT,
        summary TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        details TEXT
      );

      CREATE TABLE IF NOT EXISTS host_approvals (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        child_conversation_id TEXT,
        tool_call_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        host_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        command TEXT NOT NULL,
        risk_tier TEXT NOT NULL,
        action_signature TEXT,
        crosses_writable_boundary INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        decision_scope TEXT,
        reject_reason TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER,
        UNIQUE(conversation_id, tool_call_id)
      );
      CREATE INDEX IF NOT EXISTS idx_host_approvals_status ON host_approvals(status);
      CREATE INDEX IF NOT EXISTS idx_host_approvals_conv ON host_approvals(conversation_id);

      CREATE TABLE IF NOT EXISTS host_audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        session_id TEXT,
        channel TEXT NOT NULL,
        host_id TEXT NOT NULL,
        host_name TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        command TEXT NOT NULL,
        risk_tier TEXT NOT NULL,
        effective_profile TEXT NOT NULL,
        verdict TEXT NOT NULL,
        approval_id TEXT,
        reject_reason TEXT,
        exit_code INTEGER,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        output_preview TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_host_audit_timestamp ON host_audit_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_host_audit_host ON host_audit_logs(host_id);
      CREATE INDEX IF NOT EXISTS idx_host_audit_verdict ON host_audit_logs(verdict);

      CREATE TABLE IF NOT EXISTS mcp_credentials (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_mask TEXT NOT NULL,
        scope_mode TEXT NOT NULL DEFAULT 'subset',
        host_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mcp_credentials_created ON mcp_credentials(created_at DESC);
    `);

    // QQ 私聊专属键值表：用于持久化 `active_session:<userOpenid>` 等活跃指针。
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS qqbot_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // 工具结果卸载引用：关联所属主会话、实际产生结果的会话、原调用与结果条目。
    // 结果文件本身保存在独立目录，完整备份与恢复需同时覆盖 SQLite 与该目录。
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS tool_result_refs (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        owner_conversation_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        entry_id INTEGER,
        call_id TEXT,
        tool_name TEXT,
        mode TEXT NOT NULL DEFAULT 'single',
        chars INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tool_result_refs_conversation ON tool_result_refs(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_tool_result_refs_owner ON tool_result_refs(owner_conversation_id);
      CREATE INDEX IF NOT EXISTS idx_tool_result_refs_call ON tool_result_refs(conversation_id, call_id);
    `);

    // 待补交的工具结果替换：上下文替换记录提交失败（含进程重启）时，保留实际发给模型的预览、说明与执行状态。
    this.raw.exec(`
      CREATE TABLE IF NOT EXISTS tool_result_replacements (
        conversation_id TEXT NOT NULL,
        entry_id INTEGER NOT NULL,
        call_id TEXT,
        tool_name TEXT,
        text TEXT NOT NULL,
        details_json TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        action TEXT NOT NULL DEFAULT 'shorten',
        created_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, entry_id)
      );
    `);
    // 已存在旧表时补上执行状态与卸载动作，避免替换后的失败结果变成成功。
    if (this.hasTable("tool_result_replacements")) {
      if (!this.hasColumn("tool_result_replacements", "is_error")) {
        this.raw.exec("ALTER TABLE tool_result_replacements ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0");
      }
      if (!this.hasColumn("tool_result_replacements", "action")) {
        this.raw.exec("ALTER TABLE tool_result_replacements ADD COLUMN action TEXT NOT NULL DEFAULT 'shorten'");
      }
    }

    if (this.hasTable("runtime_settings")) {
      this.raw.exec(`
        INSERT OR IGNORE INTO app_settings (key, value, updated_at)
        SELECT "key", value, updated_at FROM runtime_settings
      `);
    }
    if (this.hasTable("api_invocation_logs")) {
      this.raw.exec(`
        INSERT OR IGNORE INTO invocation_logs (
          id, timestamp, endpoint, method, model, status_code, duration_ms,
          prompt_tokens, completion_tokens, total_tokens, session_id, error_msg
        )
        SELECT
          id, timestamp, endpoint, method, model, status_code, duration_ms,
          prompt_tokens, completion_tokens, total_tokens, session_id, error_msg
        FROM api_invocation_logs
      `);
    }

    // ADR 0008: Migrate legacy openai_base_url / openai_api_key to embedding_base_url / embedding_api_key
    try {
      const legacyUrlRow = this.raw.prepare("SELECT value FROM app_settings WHERE key = 'openai_base_url'").get() as { value: string } | undefined;
      const newUrlRow = this.raw.prepare("SELECT value FROM app_settings WHERE key = 'embedding_base_url'").get() as { value: string } | undefined;
      if (legacyUrlRow?.value && !newUrlRow) {
        this.setSetting("embedding_base_url", legacyUrlRow.value);
      }
      const legacyKeyRow = this.raw.prepare("SELECT value FROM app_settings WHERE key = 'openai_api_key'").get() as { value: string } | undefined;
      const newKeyRow = this.raw.prepare("SELECT value FROM app_settings WHERE key = 'embedding_api_key'").get() as { value: string } | undefined;
      if (legacyKeyRow?.value && !newKeyRow) {
        this.setSetting("embedding_api_key", legacyKeyRow.value);
      }
    } catch {
      // ignore
    }
    if (this.hasTable("documents") && this.hasColumn("documents", "kb_id")) {
      this.raw.exec(`
        INSERT OR IGNORE INTO kb_documents (id, kb_id, filename, path, source, content, chunk_count, created_at)
        SELECT id, kb_id, filename, path, source, '', COALESCE(chunk_count, 0), created_at FROM documents;
        DROP TABLE documents;
      `);
    }
    if (!this.hasColumn("hosts", "default_cwd")) {
      this.raw.exec("ALTER TABLE hosts ADD COLUMN default_cwd TEXT NOT NULL DEFAULT ''");
    }
    if (!this.hasColumn("hosts", "tags_json")) {
      this.raw.exec("ALTER TABLE hosts ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (this.hasColumn("hosts", "tags")) {
      this.raw.exec(`
        UPDATE hosts
        SET tags_json = COALESCE(tags, '[]')
        WHERE (tags_json = '[]' OR tags_json = '') AND tags IS NOT NULL AND tags != ''
      `);
    }

    // 主机安全画像与运维边界的增量列（无损迁移存量库）。
    const hostColumnMigrations: Array<[string, string]> = [
      ["security_profile", "TEXT NOT NULL DEFAULT 'guarded'"],
      ["writable_paths_json", "TEXT NOT NULL DEFAULT '[\"/tmp\"]'"],
      ["sensitive_paths_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["custom_rules_json", "TEXT NOT NULL DEFAULT '[]'"],
      ["allowed_channels_json", "TEXT NOT NULL DEFAULT '[\"web\",\"qq_private\"]'"],
      ["timeout_seconds", "INTEGER NOT NULL DEFAULT 30"],
    ];
    const needsSecurityProfileBackfill = !this.hasColumn("hosts", "security_profile");
    for (const [column, declaration] of hostColumnMigrations) {
      if (!this.hasColumn("hosts", column)) {
        this.raw.exec(`ALTER TABLE hosts ADD COLUMN ${column} ${declaration}`);
      }
    }
    if (needsSecurityProfileBackfill) {
      // 存量库回填：优先按 security_mode 归一化，其次回落到 safe_mode。
      const rows = this.raw
        .prepare("SELECT id, security_mode, safe_mode FROM hosts")
        .all() as Array<{ id: string; security_mode?: string | null; safe_mode?: number | null }>;
      const update = this.raw.prepare("UPDATE hosts SET security_profile = ? WHERE id = ?");
      for (const row of rows) {
        const profile = normalizeSecurityProfile(
          row.security_mode ?? undefined,
          row.safe_mode === 1,
        );
        update.run(profile, row.id);
      }
    }

    // 存量 `ops_trusted`（运维免批）一律向安全侧降级为 `guarded`，绝不越权升为 `autonomous`。
    // 幂等执行：物理旧列保留默认值，不做破坏性重建。
    this.raw.exec(
      `UPDATE hosts
       SET security_profile = 'guarded', security_mode = 'ask_confirmation', safe_mode = 0
       WHERE security_profile = 'ops_trusted'`,
    );

    this.ensureDefaultProvider();
  }

  async openDurableStorage(): Promise<SqliteStorage> {
    const nodeDb = new NodeSqliteDatabase(this.raw);
    await applySqliteMigrations(nodeDb);
    return SqliteStorage.open(nodeDb);
  }

  // ------------------------------------------------------------------
  // Settings
  // ------------------------------------------------------------------
  getAllRawSettings(): Record<string, string> {
    const rows = this.raw.prepare("SELECT key, value FROM app_settings").all() as Array<{
      key: string;
      value: string;
    }>;
    const out: Record<string, string> = {};
    for (const r of rows) {
      out[r.key] = r.value;
    }
    return out;
  }

  setSetting(key: string, value: string): void {
    const now = nowIso();
    this.raw
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  getEffectiveSettings(): SettingsMap {
    const overrides = this.getAllRawSettings();
    const rawEmbedUrl = overrides.embedding_base_url || overrides.openai_base_url || process.env.EMBEDDING_BASE_URL || process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
    let normalizedEmbedUrl = rawEmbedUrl.replace(/\/+$/, "");
    if (!normalizedEmbedUrl.endsWith("/v1") && !normalizedEmbedUrl.includes("anthropic") && !normalizedEmbedUrl.includes("googleapis")) {
      normalizedEmbedUrl += "/v1";
    }

    const embedApiKey = overrides.embedding_api_key ?? overrides.openai_api_key ?? process.env.EMBEDDING_API_KEY ?? process.env.OPENAI_API_KEY ?? "";
    const llmModel = overrides.llm_model || process.env.LLM_MODEL || "deepseek-v4-flash";
    const embeddingModel = overrides.embedding_model || process.env.EMBEDDING_MODEL || "text-embedding-3-large";

    return {
      embedding_base_url: normalizedEmbedUrl,
      embedding_api_key: embedApiKey,
      openai_base_url: normalizedEmbedUrl,
      openai_api_key: embedApiKey,
      embedding_provider: overrides.embedding_provider || overrides.default_provider || "default",
      embedding_model: embeddingModel,
      llm_model: llmModel,
      default_provider: overrides.default_provider || "default",
      default_thinking_level: (overrides.default_thinking_level as ThinkingLevel) || "medium",
      system_prompt: overrides.system_prompt ?? process.env.SYSTEM_PROMPT ?? DEFAULT_SYSTEM_PROMPT,
      top_k: overrides.top_k ?? process.env.TOP_K ?? "5",
      min_score: overrides.min_score ?? process.env.MIN_SCORE ?? "0.5",
      chunk_size: overrides.chunk_size ?? process.env.CHUNK_SIZE ?? "512",
      chunk_overlap: overrides.chunk_overlap ?? process.env.CHUNK_OVERLAP ?? "128",
      vault_sync_interval_minutes: overrides.vault_sync_interval_minutes ?? "15",
      host_dangerous_patterns:
        overrides.host_dangerous_patterns ?? JSON.stringify(DEFAULT_HOST_DANGEROUS_PATTERNS),
      enable_web_search:
        overrides.enable_web_search ?? (process.env.ENABLE_WEB_SEARCH === "true" ? "true" : "false"),
      web_search_provider: overrides.web_search_provider ?? process.env.WEB_SEARCH_PROVIDER ?? "duckduckgo",
      web_search_api_key: overrides.web_search_api_key ?? process.env.WEB_SEARCH_API_KEY ?? "",
      web_search_endpoint: overrides.web_search_endpoint ?? process.env.WEB_SEARCH_ENDPOINT ?? "",
    };
  }

  getQQSettings(): Record<string, string> {
    const raw = this.getAllRawSettings();
    // QQ 通道已收敛为纯单人私聊（C2C）：不再下发任何群聊相关默认项。
    const defaults: Record<string, string> = {
      enabled: "false",
      app_id: "",
      client_secret: "",
      gateway_intents: "0",
      c2c_enabled: "true",
      user_allowlist: "[]",
      allow_unlisted_users: "false",
      max_queue_size: "32",
      run_timeout_seconds: "300",
    };
    for (const key of Object.keys(defaults)) {
      if (`qq_${key}` in raw) {
        defaults[key] = raw[`qq_${key}`];
      }
    }
    return defaults;
  }

  /**
   * 读取某 QQ 用户当前活跃会话 ID。
   * 优先读 `qqbot_settings`；未命中时兼容回退查询一次存量 `app_settings`。
   * 两者都未设置时回退到存量约定 `qq_c2c_<userOpenid>`，保证升级后历史会话无缝续接。
   */
  getQQActiveConversationId(userOpenid: string): string {
    const key = `active_session:${userOpenid}`;
    const row = this.raw
      .prepare("SELECT value FROM qqbot_settings WHERE key = ?")
      .get(key) as { value: string } | undefined;
    let value = row?.value?.trim();
    if (!value) {
      const legacy = this.raw
        .prepare("SELECT value FROM app_settings WHERE key = ?")
        .get(key) as { value: string } | undefined;
      value = legacy?.value?.trim();
    }
    return value || `qq_c2c_${userOpenid}`;
  }

  /** 持久化某 QQ 用户的活跃会话指针到 `qqbot_settings`（`/new` 轮转后指向新会话，重启后仍有效）。 */
  setQQActiveConversationId(userOpenid: string, conversationId: string): void {
    const now = nowIso();
    this.raw
      .prepare(
        `INSERT INTO qqbot_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(`active_session:${userOpenid}`, conversationId, now);
  }

  // ------------------------------------------------------------------
  // Multi-Model Providers
  // ------------------------------------------------------------------
  ensureDefaultProvider(): void {
    const existing = this.raw
      .prepare("SELECT id FROM model_providers WHERE id = 'default'")
      .get() as { id: string } | undefined;
    const eff = this.getEffectiveSettings();
    const now = nowIso();
    if (!existing) {
      const defaultModels = this.normalizeModelsForProvider("default", [
        {
          id: eff.llm_model || "deepseek-v4-flash",
          name: eff.llm_model || "deepseek-v4-flash",
        },
      ]);
      this.raw
        .prepare(
          `INSERT INTO model_providers (id, name, protocol, base_url, api_key, enabled, models_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "default",
          "默认渠道 (OpenAI 兼容)",
          "openai-completions",
          eff.openai_base_url,
          eff.openai_api_key,
          1,
          JSON.stringify(defaultModels),
          now,
          now,
        );
    }
  }

  /** 角色归一化与对话规格保护的共用上下文（历史未分类条目按当前全局嵌入指派归一化）。 */
  private modelNormalizationContext(providerId: string): ModelNormalizationContext {
    const eff = this.getEffectiveSettings();
    const raw = this.getAllRawSettings();
    return {
      providerId,
      embeddingModel: eff.embedding_model,
      embeddingProvider: eff.embedding_provider,
      embeddingProviderExplicit: Boolean((raw.embedding_provider ?? "").trim()),
    };
  }

  /** 渠道模型条目的统一归一化入口：读取、创建与更新均走同一套角色与参数保护。 */
  normalizeModelsForProvider(
    providerId: string,
    rawModels: unknown,
    previous?: ModelConfigItem[],
  ): ModelConfigItem[] {
    return normalizeProviderModels(
      rawModels,
      this.modelNormalizationContext(providerId),
      previous,
    );
  }

  syncDefaultProviderFromSettings(): void {
    // Deprecated per ADR 0008: Providers are now managed independently without implicit overrides.
  }

  listProviders(includeRawSecrets = false): ModelProviderConfig[] {
    this.ensureDefaultProvider();
    const rows = this.raw
      .prepare("SELECT * FROM model_providers ORDER BY CASE WHEN id = 'default' THEN 0 ELSE 1 END, created_at ASC")
      .all() as ProviderRow[];
    return rows.map((r) => this.mapProviderRow(r, includeRawSecrets));
  }

  /** 按标识读取单个模型渠道，避免单渠道查询时全表反序列化。 */
  getProvider(id: string, includeRawSecrets = false): ModelProviderConfig | undefined {
    this.ensureDefaultProvider();
    const row = this.raw.prepare("SELECT * FROM model_providers WHERE id = ?").get(id) as
      | ProviderRow
      | undefined;
    return row ? this.mapProviderRow(row, includeRawSecrets) : undefined;
  }

  private mapProviderRow(
    r: ProviderRow,
    includeRawSecrets: boolean,
  ): ModelProviderConfig {
    let models: unknown = [];
    try {
      models = JSON.parse(r.models_json);
    } catch {
      models = [];
    }
    return {
      id: r.id,
      name: r.name,
      protocol: r.protocol,
      baseUrl: r.base_url,
      apiKey: includeRawSecrets ? r.api_key : maskSecret(r.api_key),
      apiKeyMasked: maskSecret(r.api_key),
      hasApiKey: Boolean(r.api_key),
      enabled: Boolean(r.enabled),
      models: this.normalizeModelsForProvider(r.id, models),
    };
  }

  upsertProvider(input: {
    id?: string;
    name: string;
    protocol?: ModelProviderConfig["protocol"];
    baseUrl: string;
    apiKey?: string;
    enabled?: boolean;
    models?: ModelProviderConfig["models"];
  }): ModelProviderConfig {
    const id = input.id?.trim() || `prov_${randomUUID().slice(0, 8)}`;
    const existing = this.raw
      .prepare("SELECT * FROM model_providers WHERE id = ?")
      .get(id) as
      | {
          id: string;
          name: string;
          protocol: ModelProviderConfig["protocol"];
          base_url: string;
          api_key: string;
          enabled: number;
          models_json: string;
          created_at: string;
        }
      | undefined;

    const now = nowIso();
    const protocol = input.protocol ?? existing?.protocol ?? "openai-completions";
    const baseUrl = input.baseUrl.trim();
    const resolvedKey =
      input.apiKey === undefined || input.apiKey.includes("****") || input.apiKey === "******"
        ? (existing?.api_key ?? "")
        : input.apiKey;
    const enabled = input.enabled === undefined ? (existing ? Boolean(existing.enabled) : true) : input.enabled;
    const existingModels = existing
      ? (() => {
          try {
            return this.normalizeModelsForProvider(id, JSON.parse(existing.models_json));
          } catch {
            return [];
          }
        })()
      : [];
    const models =
      input.models === undefined
        ? existingModels
        : this.normalizeModelsForProvider(id, input.models, existingModels);

    if (existing) {
      this.raw
        .prepare(
          `UPDATE model_providers
           SET name = ?, protocol = ?, base_url = ?, api_key = ?, enabled = ?, models_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.name,
          protocol,
          baseUrl,
          resolvedKey,
          enabled ? 1 : 0,
          JSON.stringify(models),
          now,
          id,
        );
    } else {
      this.raw
        .prepare(
          `INSERT INTO model_providers (id, name, protocol, base_url, api_key, enabled, models_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          protocol,
          baseUrl,
          resolvedKey,
          enabled ? 1 : 0,
          JSON.stringify(models),
          now,
          now,
        );
    }

    // ADR 0008: Provider configs are now completely decoupled from embedding settings.
    return this.getProvider(id, false)!;
  }

  deleteProvider(id: string): boolean {
    if (id === "default") {
      throw new Error("Default provider cannot be deleted");
    }
    const res = this.raw.prepare("DELETE FROM model_providers WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  // ------------------------------------------------------------------
  // Conversations Index
  // ------------------------------------------------------------------
  registerConversation(params: {
    id?: string;
    durableId: number;
    title?: string;
    channel?: "web" | "qq";
    modelProvider?: string;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    scope?: Partial<ConversationScope>;
  }): ConversationSummary {
    const eff = this.getEffectiveSettings();
    const id = params.id || String(params.durableId);
    const now = nowIso();
    const scope: ConversationScope = {
      ...DEFAULT_SCOPE,
      webSearch: eff.enable_web_search === "true",
      ...params.scope,
    };
    const modelProvider = params.modelProvider || eff.default_provider || "default";
    const modelId = params.modelId || eff.llm_model;
    const thinkingLevel = params.thinkingLevel || eff.default_thinking_level || "medium";
    const title = params.title || "新对话";
    const channel = params.channel || "web";

    this.raw
      .prepare(
        `INSERT INTO app_conversations (
          id, durable_id, title, channel, model_provider, model_id, thinking_level, scope_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        params.durableId,
        title,
        channel,
        modelProvider,
        modelId,
        thinkingLevel,
        JSON.stringify(scope),
        now,
        now,
      );

    return this.getConversation(id)!;
  }

  getConversation(idOrDurableId: string | number): ConversationSummary | undefined {
    const key = String(idOrDurableId);
    const row = this.raw
      .prepare("SELECT * FROM app_conversations WHERE id = ? OR CAST(durable_id AS TEXT) = ?")
      .get(key, key) as
      | {
          id: string;
          durable_id: number;
          title: string;
          channel: string;
          model_provider: string;
          model_id: string;
          thinking_level: ThinkingLevel;
          scope_json: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return undefined;
    let parsedScope: unknown = DEFAULT_SCOPE;
    try {
      parsedScope = JSON.parse(row.scope_json);
    } catch {
      // ignore invalid JSON
    }
    const scope = normalizeConversationScope(parsedScope);
    return {
      id: row.id,
      durableId: Number(row.durable_id),
      title: row.title,
      // 通道收敛为 web / qq：历史 `openai` 行按 web 兜底，避免旧数据渲染报错。
      channel: row.channel === "qq" ? "qq" : "web",
      modelProvider: row.model_provider,
      modelId: row.model_id,
      thinkingLevel: row.thinking_level,
      scope,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  listConversations(channel?: "web" | "qq"): ConversationSummary[] {
    const rows = (
      channel
        ? this.raw
            .prepare("SELECT id FROM app_conversations WHERE channel = ? ORDER BY updated_at DESC")
            .all(channel)
        : this.raw.prepare("SELECT id FROM app_conversations ORDER BY updated_at DESC").all()
    ) as Array<{ id: string }>;
    return rows.map((r) => this.getConversation(r.id)!).filter(Boolean);
  }

  updateConversationMeta(
    id: string,
    patch: {
      title?: string;
      modelProvider?: string;
      modelId?: string;
      thinkingLevel?: ThinkingLevel;
      scope?: ConversationScope;
    },
  ): ConversationSummary | undefined {
    const existing = this.getConversation(id);
    if (!existing) return undefined;

    const title = patch.title ?? existing.title;
    const modelProvider = patch.modelProvider ?? existing.modelProvider;
    const modelId = patch.modelId ?? existing.modelId;
    const thinkingLevel = patch.thinkingLevel ?? existing.thinkingLevel;
    const scope = patch.scope ?? existing.scope;
    const now = nowIso();

    this.raw
      .prepare(
        `UPDATE app_conversations
         SET title = ?, model_provider = ?, model_id = ?, thinking_level = ?, scope_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(title, modelProvider, modelId, thinkingLevel, JSON.stringify(scope), now, existing.id);

    return this.getConversation(existing.id);
  }

  touchConversation(id: string, maybeTitle?: string): void {
    const existing = this.getConversation(id);
    if (!existing) return;
    const nextTitle =
      maybeTitle && (existing.title === "新对话" || existing.title === "New Chat")
        ? maybeTitle.slice(0, 48)
        : existing.title;
    this.raw
      .prepare("UPDATE app_conversations SET title = ?, updated_at = ? WHERE id = ?")
      .run(nextTitle, nowIso(), existing.id);
  }

  deleteConversation(id: string): boolean {
    const existing = this.getConversation(id);
    if (!existing) return false;
    const res = this.raw.prepare("DELETE FROM app_conversations WHERE id = ?").run(existing.id);
    return Number(res.changes) > 0;
  }

  truncateConversationEntries(
    durableId: number,
    targetEntryId: number,
    inclusive = true,
  ): { count: number; callIds: string[]; childConversationIds: string[] } {
    const rows = this.raw
      .prepare("SELECT id, record FROM entries WHERE conversation_id = ? ORDER BY id ASC")
      .all(durableId) as Array<{ id: number; record: string }>;
    if (rows.length === 0) return { count: 0, callIds: [], childConversationIds: [] };

    const ids = rows.map((r) => r.id);
    const idx = ids.indexOf(targetEntryId);
    if (idx === -1) return { count: 0, callIds: [], childConversationIds: [] };

    let startIndex = idx;
    if (inclusive) {
      try {
        const rec = JSON.parse(rows[idx].record);
        if (rec.kind === "pi.assistant") {
          let i = idx - 1;
          while (i >= 0) {
            const prevRec = JSON.parse(rows[i].record);
            if (
              prevRec.kind === "pi.tool-result" ||
              (prevRec.kind === "pi.assistant" &&
                prevRec.model?.[0]?.content?.some((b: any) => b.type === "toolCall"))
            ) {
              startIndex = i;
              i--;
            } else {
              break;
            }
          }
        }
      } catch {}
    } else {
      startIndex = idx + 1;
    }

    const targetIds = ids.slice(startIndex);
    if (targetIds.length === 0) return { count: 0, callIds: [], childConversationIds: [] };

    // 被删除的工具结果条目对应的调用标识与子任务会话，用于同步撤销结果引用。
    const callIds: string[] = [];
    const childConversationIds: string[] = [];
    for (const row of rows.slice(startIndex)) {
      try {
        const rec = JSON.parse(row.record);
        const message = rec.model?.[0];
        if (rec.kind === "pi.tool-result" && message?.toolCallId) {
          callIds.push(String(message.toolCallId));
          const child = message.details?.conversationId;
          if (child !== undefined && child !== null) childConversationIds.push(String(child));
        }
      } catch {}
    }

    const ph = targetIds.map(() => "?").join(",");
    this.raw
      .prepare(`DELETE FROM entries WHERE conversation_id = ? AND id IN (${ph})`)
      .run(durableId, ...targetIds);

    const subRows = this.raw
      .prepare("SELECT id, record FROM submissions WHERE conversation_id = ?")
      .all(durableId) as Array<{ id: number; record: string }>;
    const subIdsToDelete: number[] = [];
    for (const sub of subRows) {
      try {
        const rec = JSON.parse(sub.record);
        if (
          (rec.entry && targetIds.includes(rec.entry)) ||
          (rec.answer && targetIds.includes(rec.answer)) ||
          targetIds.includes(sub.id)
        ) {
          subIdsToDelete.push(sub.id);
        }
      } catch {}
    }
    if (subIdsToDelete.length > 0) {
      const subPh = subIdsToDelete.map(() => "?").join(",");
      this.raw.prepare(`DELETE FROM submissions WHERE id IN (${subPh})`).run(...subIdsToDelete);
    }

    const taskRows = this.raw
      .prepare("SELECT id, record FROM tasks WHERE conversation_id = ?")
      .all(durableId) as Array<{ id: number; record: string }>;
    const taskIdsToDelete: number[] = [];
    for (const task of taskRows) {
      try {
        const rec = JSON.parse(task.record);
        if (
          targetIds.includes(task.id) ||
          (rec.checkpoint?.assistant && targetIds.includes(rec.checkpoint.assistant)) ||
          (rec.checkpoint?.cutoff && targetIds.includes(rec.checkpoint.cutoff))
        ) {
          taskIdsToDelete.push(task.id);
        }
      } catch {}
    }
    if (taskIdsToDelete.length > 0) {
      const taskPh = taskIdsToDelete.map(() => "?").join(",");
      this.raw.prepare(`DELETE FROM tasks WHERE id IN (${taskPh})`).run(...taskIdsToDelete);
    }

    const allDeletedIds = Array.from(new Set([...targetIds, ...subIdsToDelete, ...taskIdsToDelete]));
    if (allDeletedIds.length > 0) {
      const allPh = allDeletedIds.map(() => "?").join(",");
      this.raw.prepare(`DELETE FROM record_ids WHERE id IN (${allPh})`).run(...allDeletedIds);
    }

    const remainingCount = (
      this.raw
        .prepare("SELECT COUNT(*) as c FROM entries WHERE conversation_id = ?")
        .get(durableId) as { c: number }
    )?.c ?? 0;

    const now = nowIso();
    if (remainingCount === 0) {
      this.raw
        .prepare("UPDATE app_conversations SET title = '新对话', updated_at = ? WHERE durable_id = ?")
        .run(now, durableId);
    } else {
      this.raw
        .prepare("UPDATE app_conversations SET updated_at = ? WHERE durable_id = ?")
        .run(now, durableId);
    }

    return { count: targetIds.length, callIds, childConversationIds };
  }

  // ------------------------------------------------------------------
  // Knowledge Bases & Hosts (Metadata for Scope Toggles & Management)
  // ------------------------------------------------------------------
  listKBs(): Array<{ id: string; name: string; description: string; type: "upload" | "vault"; created_at: string }> {
    return this.raw
      .prepare("SELECT id, name, description, type, created_at FROM knowledge_bases ORDER BY created_at DESC")
      .all() as Array<{ id: string; name: string; description: string; type: "upload" | "vault"; created_at: string }>;
  }

  getKB(id: string) {
    return this.raw
      .prepare("SELECT id, name, description, type, created_at FROM knowledge_bases WHERE id = ?")
      .get(id) as
      | { id: string; name: string; description: string; type: "upload" | "vault"; created_at: string }
      | undefined;
  }

  createKB(input: { name: string; description?: string; type?: "upload" | "vault" }) {
    const id = `kb_${randomUUID().slice(0, 8)}`;
    const now = nowIso();
    this.raw
      .prepare("INSERT INTO knowledge_bases (id, name, description, type, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, input.name, input.description ?? "", input.type ?? "upload", now);
    return this.getKB(id)!;
  }

  updateKB(id: string, input: { name?: string; description?: string }) {
    const kb = this.getKB(id);
    if (!kb) return undefined;
    this.raw
      .prepare("UPDATE knowledge_bases SET name = ?, description = ? WHERE id = ?")
      .run(input.name ?? kb.name, input.description ?? kb.description, id);
    return this.getKB(id);
  }

  deleteKB(id: string): boolean {
    const res = this.raw.prepare("DELETE FROM knowledge_bases WHERE id = ?").run(id);
    this.raw.prepare("DELETE FROM kb_chunks_fts WHERE kb_id = ?").run(id);
    return Number(res.changes) > 0;
  }

  listDocs(kbId?: string) {
    if (kbId) {
      return this.raw
        .prepare(
          "SELECT id, kb_id, filename, path, source, chunk_count, created_at FROM kb_documents WHERE kb_id = ? ORDER BY created_at DESC",
        )
        .all(kbId);
    }
    return this.raw
      .prepare("SELECT id, kb_id, filename, path, source, chunk_count, created_at FROM kb_documents ORDER BY created_at DESC")
      .all();
  }

  listHosts() {
    const rows = this.raw.prepare("SELECT * FROM hosts ORDER BY created_at DESC").all() as Array<any>;
    return rows.map((r) => this.formatHostRow(r));
  }

  getHost(id: string) {
    const row = this.raw.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as any;
    return row ? this.formatHostRow(row) : undefined;
  }

  createHost(input: {
    name: string;
    host: string;
    port?: number;
    username: string;
    auth_type?: "password" | "key";
    credential?: string;
    proxy_url?: string;
    description?: string;
    tags?: string[];
    safe_mode?: boolean;
    security_mode?: HostSecurityMode;
    security_profile?: HostSecurityProfile;
    timeout_seconds?: number;
  }) {
    const id = `host_${randomUUID().slice(0, 8)}`;
    const now = nowIso();
    const securityProfile: HostSecurityProfile =
      input.security_profile ??
      (input.security_mode
        ? normalizeSecurityProfile(input.security_mode)
        : input.safe_mode === undefined
          ? "guarded"
          : input.safe_mode
            ? "observe_only"
            : "autonomous");
    const securityMode: HostSecurityMode =
      input.security_mode ??
      (securityProfile === "observe_only"
        ? "read_only"
        : securityProfile === "autonomous"
          ? "unrestricted"
          : "ask_confirmation");
    const safeMode = input.safe_mode === undefined ? securityProfile === "observe_only" : input.safe_mode;
    this.raw
      .prepare(
        `INSERT INTO hosts (
          id, name, host, port, username, auth_type, credential, proxy_url,
          description, tags_json, safe_mode, security_mode, security_profile,
          allowed_channels_json, timeout_seconds, status, os_info, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'inactive', '', ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.host,
        input.port ?? 22,
        input.username,
        input.auth_type ?? "password",
        input.credential ?? "",
        input.proxy_url ?? "",
        input.description ?? "",
        JSON.stringify(input.tags ?? []),
        safeMode ? 1 : 0,
        securityMode,
        securityProfile,
        // 物理列保留默认值：仅用于兼容存量库与旧备份导入，不再参与业务判定。
        DEFAULT_HOST_ALLOWED_CHANNELS_JSON,
        input.timeout_seconds ?? 30,
        now,
        now,
      );
    return this.getHost(id)!;
  }

  deleteHost(id: string): boolean {
    const res = this.raw.prepare("DELETE FROM hosts WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  // ------------------------------------------------------------------
  // MCP External Access Credentials (外部接入凭证：仅存单向 SHA-256 哈希与掩码)
  // ------------------------------------------------------------------
  private formatCredentialRow(r: any): McpCredentialPublicView {
    return {
      id: String(r.id),
      name: String(r.name),
      token_mask: String(r.token_mask ?? ""),
      scope_mode: (r.scope_mode === "all" ? "all" : "subset") as McpCredentialScopeMode,
      host_ids: this.parseJsonArray<string>(r.host_ids_json, []).map(String),
      created_at: String(r.created_at),
      last_used_at: r.last_used_at ? String(r.last_used_at) : null,
    };
  }

  listMcpCredentials(): McpCredentialPublicView[] {
    const rows = this.raw
      .prepare("SELECT * FROM mcp_credentials ORDER BY created_at DESC, rowid DESC")
      .all() as any[];
    return rows.map((r) => this.formatCredentialRow(r));
  }

  getMcpCredential(id: string): McpCredentialPublicView | undefined {
    const row = this.raw.prepare("SELECT * FROM mcp_credentials WHERE id = ?").get(id);
    return row ? this.formatCredentialRow(row) : undefined;
  }

  findMcpCredentialByTokenHash(tokenHash: string): McpCredentialPublicView | undefined {
    const row = this.raw
      .prepare("SELECT * FROM mcp_credentials WHERE token_hash = ?")
      .get(tokenHash);
    return row ? this.formatCredentialRow(row) : undefined;
  }

  createMcpCredential(input: {
    name: string;
    tokenHash: string;
    tokenMask: string;
    scopeMode: McpCredentialScopeMode;
    hostIds: string[];
  }): McpCredentialPublicView {
    const id = `mcpcred_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = nowIso();
    this.raw
      .prepare(
        `INSERT INTO mcp_credentials (
           id, name, token_hash, token_mask, scope_mode, host_ids_json, created_at, last_used_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        input.name,
        input.tokenHash,
        input.tokenMask,
        input.scopeMode,
        JSON.stringify(input.hostIds),
        now,
      );
    return this.getMcpCredential(id)!;
  }

  updateMcpCredential(
    id: string,
    patch: { name?: string; scopeMode?: McpCredentialScopeMode; hostIds?: string[] },
  ): McpCredentialPublicView | undefined {
    const existing = this.getMcpCredential(id);
    if (!existing) return undefined;
    this.raw
      .prepare(
        "UPDATE mcp_credentials SET name = ?, scope_mode = ?, host_ids_json = ? WHERE id = ?",
      )
      .run(
        patch.name ?? existing.name,
        patch.scopeMode ?? existing.scope_mode,
        JSON.stringify(patch.hostIds ?? existing.host_ids),
        id,
      );
    return this.getMcpCredential(id);
  }

  deleteMcpCredential(id: string): boolean {
    const res = this.raw.prepare("DELETE FROM mcp_credentials WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  touchMcpCredentialLastUsed(id: string, timestamp = nowIso()): void {
    this.raw.prepare("UPDATE mcp_credentials SET last_used_at = ? WHERE id = ?").run(timestamp, id);
  }

  // ------------------------------------------------------------------
  // Invocation & QQBot Audit Logs
  // ------------------------------------------------------------------
  logInvocation(entry: {
    endpoint: string;
    method: string;
    model: string;
    statusCode: number;
    durationMs: number;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    sessionId?: string | null;
    errorMsg?: string | null;
  }): void {
    const id = `inv_${randomUUID().slice(0, 10)}`;
    this.raw
      .prepare(
        `INSERT INTO invocation_logs (
          id, timestamp, endpoint, method, model, status_code, duration_ms,
          prompt_tokens, completion_tokens, total_tokens, session_id, error_msg
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        nowIso(),
        entry.endpoint,
        entry.method,
        entry.model,
        entry.statusCode,
        entry.durationMs,
        entry.promptTokens ?? 0,
        entry.completionTokens ?? 0,
        entry.totalTokens ?? 0,
        entry.sessionId ?? null,
        entry.errorMsg ?? null,
      );
  }

  listInvocations(limit = 100, offset = 0) {
    return this.raw
      .prepare("SELECT * FROM invocation_logs ORDER BY timestamp DESC LIMIT ? OFFSET ?")
      .all(limit, offset);
  }

  clearInvocations(): void {
    this.raw.prepare("DELETE FROM invocation_logs").run();
  }

  logQQBotEvent(entry: {
    category: string;
    level: string;
    eventType: string;
    sourceType?: string | null;
    sourceId?: string | null;
    userName?: string | null;
    summary: string;
    durationMs?: number;
    details?: string | null;
  }): void {
    const id = `qqlog_${randomUUID().slice(0, 10)}`;
    this.raw
      .prepare(
        `INSERT INTO qqbot_logs (
          id, timestamp, category, level, event_type, source_type, source_id, user_name, summary, duration_ms, details
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        nowIso(),
        entry.category,
        entry.level,
        entry.eventType,
        entry.sourceType ?? null,
        entry.sourceId ?? null,
        entry.userName ?? null,
        entry.summary,
        entry.durationMs ?? 0,
        entry.details ?? null,
      );
    // 写入时就地裁剪，避免调用方忘记调用；每 200 条触发一次以免每条都扫全表。
    if (++this.qqbotLogWrites % QQ_LOGS_TRIM_EVERY === 0) {
      this.trimQQBotLogs(QQ_LOGS_MAX_ROWS);
    }
  }

  listQQBotLogs(params?: { category?: string; level?: string; limit?: number; offset?: number }) {
    const limit = params?.limit ?? 100;
    const offset = params?.offset ?? 0;
    const clauses: string[] = [];
    const args: any[] = [];
    if (params?.category) {
      clauses.push("category = ?");
      args.push(params.category);
    }
    if (params?.level) {
      clauses.push("level = ?");
      args.push(params.level);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    // 同一毫秒内写入的事件时间戳相同，用 rowid 兼作并列次序键，保证新的在前。
    return this.raw
      .prepare(`SELECT * FROM qqbot_logs ${whereSql} ORDER BY timestamp DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);
  }

  getQQBotStats() {
    const total = (this.raw.prepare("SELECT COUNT(*) AS c FROM qqbot_logs").get() as any)?.c ?? 0;
    const msgCount =
      (this.raw.prepare("SELECT COUNT(*) AS c FROM qqbot_logs WHERE category = 'message'").get() as any)?.c ?? 0;
    const connCount =
      (this.raw.prepare("SELECT COUNT(*) AS c FROM qqbot_logs WHERE category = 'connection'").get() as any)?.c ??
      0;
    const errCount =
      (this.raw.prepare("SELECT COUNT(*) AS c FROM qqbot_logs WHERE level = 'ERROR'").get() as any)?.c ?? 0;
    const lastRow = this.raw
      .prepare("SELECT timestamp FROM qqbot_logs ORDER BY timestamp DESC LIMIT 1")
      .get() as { timestamp: string } | undefined;
    return {
      total_events: Number(total),
      message_count: Number(msgCount),
      connection_count: Number(connCount),
      error_count: Number(errCount),
      last_event_time: lastRow?.timestamp ?? null,
    };
  }

  clearQQBotLogs(category?: string): void {
    if (category) {
      this.raw.prepare("DELETE FROM qqbot_logs WHERE category = ?").run(category);
    } else {
      this.raw.prepare("DELETE FROM qqbot_logs").run();
    }
  }

  /**
   * 只保留最新的 maxRows 条。QQ 网关重连风暴时事件会成批涌入，
   * 没有裁剪的话表只增不减。
   * 同一毫秒内的事件时间戳相同，因此用 rowid 兼作并列次序键。
   */
  trimQQBotLogs(maxRows: number): void {
    this.raw
      .prepare(
        `DELETE FROM qqbot_logs WHERE rowid NOT IN (
           SELECT rowid FROM qqbot_logs ORDER BY timestamp DESC, rowid DESC LIMIT ?
         )`,
      )
      .run(maxRows);
  }

  // ------------------------------------------------------------------
  // Host Approvals (持久化审批单：支持进程重启续接)
  // ------------------------------------------------------------------
  private formatApprovalRow(r: any): HostApprovalRecord {
    return {
      id: String(r.id),
      conversation_id: String(r.conversation_id),
      child_conversation_id: r.child_conversation_id ?? null,
      tool_call_id: String(r.tool_call_id),
      host_id: String(r.host_id),
      host_name: String(r.host_name),
      tool_name: String(r.tool_name),
      command: String(r.command),
      risk_tier: normalizeOperationRiskTier(r.risk_tier),
      action_signature: r.action_signature ?? null,
      status: r.status as HostApprovalStatus,
      decision_scope: (r.decision_scope ?? null) as HostApprovalDecisionScope | null,
      reject_reason: r.reject_reason ?? null,
      created_at: Number(r.created_at),
      expires_at: Number(r.expires_at),
      decided_at: r.decided_at === null || r.decided_at === undefined ? null : Number(r.decided_at),
    };
  }

  getApprovalById(id: string): HostApprovalRecord | undefined {
    const row = this.raw.prepare("SELECT * FROM host_approvals WHERE id = ?").get(id);
    return row ? this.formatApprovalRow(row) : undefined;
  }

  getApprovalByCall(conversationId: string, toolCallId: string): HostApprovalRecord | undefined {
    const row = this.raw
      .prepare("SELECT * FROM host_approvals WHERE conversation_id = ? AND tool_call_id = ?")
      .get(conversationId, toolCallId);
    return row ? this.formatApprovalRow(row) : undefined;
  }

  /**
   * 幂等落库一条 pending 审批单。
   * - 若同一 (conversationId, toolCallId) 已存在且仍未过期的 pending 单，直接复用原 id（重启续接不重复发卡）。
   * - 若已存在但已结单/已过期，则原子重置为新的 pending 载荷（复用原 id，避免悬挂引用）。
   */
  upsertPendingApproval(input: {
    id?: string;
    conversationId: string;
    childConversationId?: string | null;
    toolCallId: string;
    hostId: string;
    hostName: string;
    toolName: string;
    command: string;
    riskTier: OperationRiskTier;
    actionSignature?: string | null;
    expiresAt: number;
  }): HostApprovalRecord {
    const now = Date.now();
    const existing = this.getApprovalByCall(input.conversationId, input.toolCallId);
    if (existing) {
      if (existing.status === "pending" && now < existing.expires_at) {
        return existing;
      }
      this.raw
        .prepare(
          `UPDATE host_approvals SET
             child_conversation_id = ?, host_id = ?, host_name = ?, tool_name = ?, command = ?,
             risk_tier = ?, action_signature = ?,
             status = 'pending', decision_scope = NULL, reject_reason = NULL,
             created_at = ?, expires_at = ?, decided_at = NULL
           WHERE id = ?`,
        )
        .run(
          input.childConversationId ?? null,
          input.hostId,
          input.hostName,
          input.toolName,
          input.command,
          input.riskTier,
          input.actionSignature ?? null,
          now,
          input.expiresAt,
          existing.id,
        );
      return this.getApprovalById(existing.id)!;
    }

    const id = input.id ?? `appr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    this.raw
      .prepare(
        `INSERT INTO host_approvals (
           id, conversation_id, child_conversation_id, tool_call_id, host_id, host_name, tool_name,
           command, risk_tier, action_signature, status,
           decision_scope, reject_reason, created_at, expires_at, decided_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.conversationId,
        input.childConversationId ?? null,
        input.toolCallId,
        input.hostId,
        input.hostName,
        input.toolName,
        input.command,
        input.riskTier,
        input.actionSignature ?? null,
        now,
        input.expiresAt,
      );
    return this.getApprovalById(id)!;
  }

  listPendingApprovals(options?: { conversationId?: string; now?: number }): HostApprovalRecord[] {
    const now = options?.now ?? Date.now();
    const clauses = ["status = 'pending'", "expires_at > ?"];
    const args: any[] = [now];
    if (options?.conversationId) {
      clauses.push("conversation_id = ?");
      args.push(options.conversationId);
    }
    const rows = this.raw
      .prepare(`SELECT * FROM host_approvals WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`)
      .all(...args) as any[];
    return rows.map((r) => this.formatApprovalRow(r));
  }

  decideApproval(
    id: string,
    decision: {
      status: HostApprovalStatus;
      decisionScope?: HostApprovalDecisionScope | null;
      rejectReason?: string | null;
    },
  ): HostApprovalRecord | undefined {
    this.raw
      .prepare(
        `UPDATE host_approvals
         SET status = ?, decision_scope = ?, reject_reason = ?, decided_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        decision.status,
        decision.decisionScope ?? null,
        decision.rejectReason ?? null,
        Date.now(),
        id,
      );
    return this.getApprovalById(id);
  }

  expireStaleApprovals(now = Date.now()): number {
    const res = this.raw
      .prepare("UPDATE host_approvals SET status = 'timeout', decided_at = ? WHERE status = 'pending' AND expires_at <= ?")
      .run(now, now);
    return Number(res.changes);
  }

  // ------------------------------------------------------------------
  // Host Audit Logs (主机操作审计：滚动容量 + 筛选统计)
  // ------------------------------------------------------------------
  private formatAuditRow(r: any): HostAuditLogItem {
    return {
      id: String(r.id),
      timestamp: String(r.timestamp),
      session_id: r.session_id ?? null,
      channel: r.channel as HostChannelKey,
      host_id: String(r.host_id),
      host_name: String(r.host_name),
      tool_name: String(r.tool_name),
      command: String(r.command),
      risk_tier: normalizeOperationRiskTier(r.risk_tier),
      effective_profile: normalizeSecurityProfile(r.effective_profile),
      verdict: r.verdict as HostAuditVerdict,
      approval_id: r.approval_id ?? null,
      reject_reason: r.reject_reason ?? null,
      exit_code: r.exit_code === null || r.exit_code === undefined ? null : Number(r.exit_code),
      duration_ms: Number(r.duration_ms ?? 0),
      output_preview: r.output_preview ?? null,
    };
  }

  logHostAudit(input: {
    id?: string;
    timestamp?: string;
    sessionId?: string | null;
    channel: HostChannelKey;
    hostId: string;
    hostName: string;
    toolName: string;
    command: string;
    riskTier: OperationRiskTier;
    effectiveProfile: HostSecurityProfile;
    verdict: HostAuditVerdict;
    approvalId?: string | null;
    rejectReason?: string | null;
    exitCode?: number | null;
    durationMs?: number;
    outputPreview?: string | null;
  }): HostAuditLogItem {
    const id = input.id ?? `haudit_${randomUUID().slice(0, 12)}`;
    const timestamp = input.timestamp ?? nowIso();
    this.raw
      .prepare(
        `INSERT INTO host_audit_logs (
           id, timestamp, session_id, channel, host_id, host_name, tool_name, command,
           risk_tier, effective_profile, verdict, approval_id, reject_reason, exit_code,
           duration_ms, output_preview
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        timestamp,
        input.sessionId ?? null,
        input.channel,
        input.hostId,
        input.hostName,
        input.toolName,
        input.command,
        input.riskTier,
        input.effectiveProfile,
        input.verdict,
        input.approvalId ?? null,
        input.rejectReason ?? null,
        input.exitCode === undefined ? null : input.exitCode,
        input.durationMs ?? 0,
        input.outputPreview ?? null,
      );
    if (++this.hostAuditWrites % HOST_AUDIT_LOGS_TRIM_EVERY === 0) {
      this.trimHostAuditLogs(HOST_AUDIT_LOGS_MAX_ROWS);
    }
    return this.formatAuditRow(this.raw.prepare("SELECT * FROM host_audit_logs WHERE id = ?").get(id));
  }

  listHostAuditLogs(params?: {
    hostId?: string;
    channel?: HostChannelKey;
    riskTier?: OperationRiskTier;
    verdict?: HostAuditVerdict;
    search?: string;
    limit?: number;
    offset?: number;
  }): {
    items: HostAuditLogItem[];
    total: number;
    stats: { total: number; auto_allowed: number; approved: number; blocked: number };
  } {
    const clauses: string[] = [];
    const args: any[] = [];
    if (params?.hostId) {
      clauses.push("host_id = ?");
      args.push(params.hostId);
    }
    if (params?.channel) {
      clauses.push("channel = ?");
      args.push(params.channel);
    }
    if (params?.riskTier) {
      // 历史兼容：`operate` 归入 `mutate`，`sensitive_read` 归入 `observe`。
      const tier = normalizeOperationRiskTier(params.riskTier);
      if (tier === "mutate") {
        clauses.push("risk_tier IN ('mutate', 'operate')");
      } else if (tier === "observe") {
        clauses.push("risk_tier IN ('observe', 'sensitive_read')");
      } else {
        clauses.push("risk_tier = 'forbidden'");
      }
    }
    if (params?.verdict) {
      clauses.push("verdict = ?");
      args.push(params.verdict);
    }
    if (params?.search) {
      clauses.push(
        "(command LIKE ? OR host_name LIKE ? OR output_preview LIKE ? OR session_id LIKE ?)",
      );
      const like = `%${params.search}%`;
      args.push(like, like, like, like);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const totalRow = this.raw
      .prepare(`SELECT COUNT(*) AS c FROM host_audit_logs ${whereSql}`)
      .get(...args) as { c: number } | undefined;
    const total = Number(totalRow?.c ?? 0);

    const verdictRows = this.raw
      .prepare(`SELECT verdict, COUNT(*) AS c FROM host_audit_logs ${whereSql} GROUP BY verdict`)
      .all(...args) as Array<{ verdict: string; c: number }>;
    let autoAllowed = 0;
    let approved = 0;
    let blocked = 0;
    for (const row of verdictRows) {
      const count = Number(row.c);
      if (row.verdict === "auto_allowed" || row.verdict === "session_granted") {
        autoAllowed += count;
      } else if (row.verdict === "approved") {
        approved += count;
      } else {
        blocked += count;
      }
    }

    const limit = params?.limit ?? 100;
    const offset = params?.offset ?? 0;
    const rows = this.raw
      .prepare(
        `SELECT * FROM host_audit_logs ${whereSql} ORDER BY timestamp DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as any[];

    return {
      items: rows.map((r) => this.formatAuditRow(r)),
      total,
      stats: { total, auto_allowed: autoAllowed, approved, blocked },
    };
  }

  clearHostAuditLogs(hostId?: string): void {
    if (hostId) {
      this.raw.prepare("DELETE FROM host_audit_logs WHERE host_id = ?").run(hostId);
    } else {
      this.raw.prepare("DELETE FROM host_audit_logs").run();
    }
  }

  trimHostAuditLogs(maxRows: number): void {
    this.raw
      .prepare(
        `DELETE FROM host_audit_logs WHERE rowid NOT IN (
           SELECT rowid FROM host_audit_logs ORDER BY timestamp DESC, rowid DESC LIMIT ?
         )`,
      )
      .run(maxRows);
  }

  private parseJsonArray<T = unknown>(raw: unknown, fallback: T[]): T[] {
    if (typeof raw !== "string" || raw === "") return fallback;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : fallback;
    } catch {
      return fallback;
    }
  }

  private formatHostRow(r: any) {
    const tags = this.parseJsonArray<string>(r.tags_json, []);
    return {
      id: r.id,
      name: r.name,
      host: r.host,
      port: Number(r.port),
      username: r.username,
      auth_type: r.auth_type as "password" | "key",
      credential_set: Boolean(r.credential),
      proxy_url: r.proxy_url ? r.proxy_url.replace(/:\/\/([^:@]+):([^@]+)@/, "://$1:******@") : "",
      proxy_url_set: Boolean(r.proxy_url),
      description: r.description || "",
      tags,
      safe_mode: Boolean(r.safe_mode),
      security_mode: (r.security_mode || "ask_confirmation") as HostSecurityMode,
      security_profile: normalizeSecurityProfile(r.security_profile ?? r.security_mode, Boolean(r.safe_mode)),
      timeout_seconds: Number.isFinite(Number(r.timeout_seconds)) ? Number(r.timeout_seconds) : 30,
      status: (r.status || "inactive") as "active" | "inactive" | "error",
      os_info: r.os_info || "",
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  close(): void {
    try {
      if (this.raw.isOpen) {
        this.raw.close();
      }
    } catch {
      // already closed by SqliteStorage
    }
  }
}
