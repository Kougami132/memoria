import net from "node:net";
import ssh2, { type ConnectConfig } from "ssh2";
const { Client } = ssh2;
import {
  normalizeSecurityProfile,
  type HostChannelKey,
  type HostCustomRule,
  type HostSecurityMode,
  type HostSecurityProfile,
  type SessionDynamicGrant,
} from "../../shared/types.ts";
import {
  DEFAULT_HOST_DANGEROUS_PATTERNS,
  DEFAULT_HOST_SENSITIVE_PATHS,
  type AppDatabase,
} from "../db/database.ts";
import { decryptSecret, encryptSecret } from "./crypto.ts";
import {
  CommandGuard,
  HostApprovalManager,
  ensureNonInteractiveSudo,
  resolveHostSecurityMode,
} from "./guard.ts";
import {
  createProxyTunnelSocket,
  maskProxyUrl,
  mergeProxyUrl,
  ProxyAuthError,
  ProxyServerUnreachableError,
  TargetUnreachableViaProxyError,
  validateProxyUrl,
} from "./proxy.ts";

export interface HostExecutionOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** SSH 接收层字节硬上限：超出即截断并关闭流，杜绝大文件 cat 撑爆内存。 */
export const MAX_STREAM_BYTES = 256 * 1024;

const MIN_HOST_TIMEOUT_MS = 5_000;
const MAX_HOST_TIMEOUT_MS = 600_000;
const DEFAULT_HOST_TIMEOUT_MS = 30_000;

export type HostTransportRunner = (
  hostRecord: {
    id: string;
    name: string;
    host: string;
    port: number;
    username: string;
    auth_type: "password" | "key";
    credential: string;
    proxy_url: string;
    default_cwd: string;
  },
  command: string,
) => Promise<HostExecutionOutput>;

/**
 * 输出敏感凭据脱敏器：在返回工具文本与落审计预览前统一执行。
 * 1. PEM 私钥块；2. 高置信度密钥键值（= / JSON）；3. URI 内嵌密码；4. Authorization Bearer 头。
 */
export function redactHostOutput(text: string | null | undefined): string {
  if (!text) return "";
  let out = text;

  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );

  // JSON 风格：`"db_password": "value"`
  out = out.replace(
    /("([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|BEARER_TOKEN)[A-Za-z0-9_]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    '$1"[REDACTED]"',
  );

  // 环境变量 / 配置赋值风格：`DB_PASSWORD=value` / `API_KEY='value'`
  out = out.replace(
    /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|BEARER_TOKEN)[A-Za-z0-9_]*)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|]+)/gi,
    "$1=[REDACTED]",
  );

  // URI 内嵌密码：`scheme://user:password@host`
  out = out.replace(
    /([A-Za-z][A-Za-z0-9+.-]*:\/\/[^:/@\s]+:)([^@\s/]+)(@)/g,
    "$1[REDACTED]$3",
  );

  // Authorization: Bearer <token>
  out = out.replace(/(Authorization\s*:\s*Bearer\s+)(\S+)/gi, "$1[REDACTED]");

  return out;
}

function clampTimeoutMs(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_HOST_TIMEOUT_MS;
  const n = Number(value);
  if (n < MIN_HOST_TIMEOUT_MS) return MIN_HOST_TIMEOUT_MS;
  if (n > MAX_HOST_TIMEOUT_MS) return MAX_HOST_TIMEOUT_MS;
  return n;
}

/** 对含空格等特殊字符的 default_cwd 做安全 Shell 转义（简单路径保持原样）。 */
function shellQuoteCwd(cwd: string): string {
  if (/^[A-Za-z0-9_./~+-]+$/.test(cwd)) return cwd;
  return `-- '${cwd.replace(/'/g, `'\\''`)}'`;
}

export async function executeSshCommand(
  host: {
    host: string;
    port: number;
    username: string;
    auth_type: "password" | "key";
    credential?: string;
    proxy_url?: string;
  },
  command: string,
  timeoutMs = 15000,
): Promise<HostExecutionOutput> {
  let sock: net.Socket | undefined;
  if (host.proxy_url) {
    sock = await createProxyTunnelSocket(host.proxy_url, host.host, host.port, Math.min(timeoutMs, 5000));
  }

  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      try {
        conn.end();
        conn.destroy();
      } catch {
        // ignore
      }
      if (sock && !sock.destroyed) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
    };

    const done = (err: Error | null, res?: HostExecutionOutput) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(res!);
    };

    timer = setTimeout(() => {
      done(new Error(`SSH 操作超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    conn.on("ready", () => {
      conn.exec(command, (err, stream) => {
        if (err) return done(err);
        let stdout = "";
        let stderr = "";
        let totalBytes = 0;
        let truncated = false;

        const finishTruncated = () => {
          const note = `\n\n... [Output truncated at ${MAX_STREAM_BYTES} bytes] ...`;
          if (!stdout.includes("[Output truncated at") && !stderr.includes("[Output truncated at")) {
            stdout += note;
          }
          try {
            stream.close();
          } catch {
            // ignore
          }
        };

        const appendChunk = (target: "stdout" | "stderr", data: Buffer) => {
          if (truncated) return;
          const remaining = MAX_STREAM_BYTES - totalBytes;
          if (remaining <= 0) {
            truncated = true;
            finishTruncated();
            return;
          }
          let chunk = data;
          if (data.length > remaining) {
            chunk = data.subarray(0, remaining);
            truncated = true;
          }
          const text = chunk.toString("utf8");
          if (target === "stdout") stdout += text;
          else stderr += text;
          totalBytes += chunk.length;
          if (truncated) finishTruncated();
        };

        stream.on("data", (data: Buffer) => appendChunk("stdout", data));
        stream.stderr.on("data", (data: Buffer) => appendChunk("stderr", data));
        stream.on("close", (code: number | null, signal: string | null) => {
          done(null, {
            exitCode: typeof code === "number" ? code : signal ? 128 : 0,
            stdout,
            stderr,
          });
        });
        stream.on("error", (streamErr: Error) => {
          done(streamErr);
        });
      });
    });

    conn.on("error", (err: any) => {
      if (err?.level === "client-authentication") {
        done(new Error(`SSH 认证失败: 用户名或密码/私钥错误 (${err.message || "auth failed"})`));
      } else {
        done(err);
      }
    });

    conn.on("close", () => {
      if (!settled) {
        done(new Error("SSH 连接已关闭"));
      }
    });

    const connectConfig: ConnectConfig = {
      username: host.username || "root",
      readyTimeout: Math.min(timeoutMs, 10000),
      keepaliveInterval: 5000,
    };

    if (sock) {
      connectConfig.sock = sock;
    } else {
      connectConfig.host = host.host;
      connectConfig.port = host.port;
    }

    if (host.auth_type === "key") {
      if (host.credential) {
        connectConfig.privateKey = host.credential;
      }
    } else {
      if (host.credential) {
        connectConfig.password = host.credential;
      }
    }

    if (!host.credential && process.env.SSH_AUTH_SOCK) {
      connectConfig.agent = process.env.SSH_AUTH_SOCK;
    }

    try {
      conn.connect(connectConfig);
    } catch (err: any) {
      done(err);
    }
  });
}

function parseJsonArray<T>(raw: unknown, fallback: T[]): T[] {
  if (typeof raw !== "string" || raw === "") return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : fallback;
  } catch {
    return fallback;
  }
}

function legacyModeForProfile(profile: HostSecurityProfile): HostSecurityMode {
  switch (profile) {
    case "observe_only":
      return "read_only";
    case "autonomous":
      return "unrestricted";
    default:
      return "ask_confirmation";
  }
}

export class HostManager {
  readonly db: AppDatabase;
  readonly approvalManager: HostApprovalManager;
  private customRunner?: HostTransportRunner;

  constructor(
    db: AppDatabase,
    options?: {
      approvalManager?: HostApprovalManager;
      customRunner?: HostTransportRunner;
    },
  ) {
    this.db = db;
    this.approvalManager = options?.approvalManager ?? new HostApprovalManager({ db: this.db });
    this.customRunner = options?.customRunner;
  }

  setCustomRunner(runner: HostTransportRunner | undefined): void {
    this.customRunner = runner;
  }

  getDangerousPatterns(): string[] {
    const eff = this.db.getEffectiveSettings();
    try {
      const parsed = JSON.parse(eff.host_dangerous_patterns);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // ignore
    }
    return DEFAULT_HOST_DANGEROUS_PATTERNS;
  }

  getSensitivePaths(): string[] {
    const eff = this.db.getEffectiveSettings();
    try {
      const parsed = JSON.parse(eff.host_sensitive_paths);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // ignore
    }
    return DEFAULT_HOST_SENSITIVE_PATHS;
  }

  getDecryptedHost(hostId: string) {
    const row = this.db.raw.prepare("SELECT * FROM hosts WHERE id = ?").get(hostId) as
      | Record<string, any>
      | undefined;
    if (!row) return undefined;
    const tags = parseJsonArray<string>(row.tags_json, []);
    const securityProfile = normalizeSecurityProfile(
      row.security_profile ?? row.security_mode ?? undefined,
      row.safe_mode === 1 || row.safe_mode === true,
    );
    return {
      id: String(row.id),
      name: String(row.name),
      host: String(row.host),
      port: Number(row.port),
      username: String(row.username),
      auth_type: (row.auth_type || "password") as "password" | "key",
      credential: decryptSecret(row.credential),
      proxy_url: decryptSecret(row.proxy_url),
      default_cwd: String(row.default_cwd || ""),
      description: String(row.description || ""),
      tags,
      safe_mode: Boolean(row.safe_mode),
      security_mode: (row.security_mode || legacyModeForProfile(securityProfile)) as HostSecurityMode,
      security_profile: securityProfile,
      writable_paths: parseJsonArray<string>(row.writable_paths_json, ["/tmp"]),
      sensitive_paths: parseJsonArray<string>(row.sensitive_paths_json, []),
      custom_rules: parseJsonArray<HostCustomRule>(row.custom_rules_json, []),
      allowed_channels: parseJsonArray<HostChannelKey>(row.allowed_channels_json, ["web", "qq_private"]),
      timeout_seconds: Number.isFinite(Number(row.timeout_seconds)) ? Number(row.timeout_seconds) : 30,
      status: (row.status || "inactive") as "active" | "inactive" | "error",
      os_info: String(row.os_info || ""),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  toPublicHost(hostRecord: ReturnType<HostManager["getDecryptedHost"]>) {
    if (!hostRecord) return undefined;
    return {
      id: hostRecord.id,
      name: hostRecord.name,
      host: hostRecord.host,
      port: hostRecord.port,
      username: hostRecord.username,
      auth_type: hostRecord.auth_type,
      credential_set: Boolean(hostRecord.credential),
      proxy_url: maskProxyUrl(hostRecord.proxy_url),
      proxy_url_set: Boolean(hostRecord.proxy_url),
      default_cwd: hostRecord.default_cwd,
      description: hostRecord.description,
      tags: hostRecord.tags,
      // 兼容字段（工单 03/04 前的调用方可能仍读取 security_mode / safe_mode）
      safe_mode: hostRecord.safe_mode,
      security_mode: hostRecord.security_mode,
      security_profile: hostRecord.security_profile,
      writable_paths: hostRecord.writable_paths,
      sensitive_paths: hostRecord.sensitive_paths,
      custom_rules: hostRecord.custom_rules,
      allowed_channels: hostRecord.allowed_channels,
      timeout_seconds: hostRecord.timeout_seconds,
      status: hostRecord.status,
      os_info: hostRecord.os_info,
      created_at: hostRecord.created_at,
      updated_at: hostRecord.updated_at,
    };
  }

  listPublicHosts() {
    const rows = this.db.raw
      .prepare("SELECT id FROM hosts ORDER BY created_at DESC")
      .all() as Array<{ id: string }>;
    return rows.map((r) => this.toPublicHost(this.getDecryptedHost(r.id))!).filter(Boolean);
  }

  createHost(input: {
    name: string;
    host: string;
    port?: number;
    username?: string;
    auth_type?: "password" | "key";
    credential?: string;
    proxy_url?: string | null;
    default_cwd?: string;
    description?: string;
    tags?: string[];
    safe_mode?: boolean;
    security_mode?: HostSecurityMode;
    security_profile?: HostSecurityProfile;
    writable_paths?: string[];
    sensitive_paths?: string[];
    custom_rules?: HostCustomRule[];
    allowed_channels?: HostChannelKey[];
    timeout_seconds?: number;
  }) {
    const validatedProxy = input.proxy_url ? validateProxyUrl(input.proxy_url) : "";
    const encryptedCred = input.credential ? encryptSecret(input.credential) : "";
    const encryptedProxy = validatedProxy ? encryptSecret(validatedProxy) : "";
    const profile: HostSecurityProfile =
      input.security_profile ??
      (input.security_mode
        ? normalizeSecurityProfile(input.security_mode)
        : input.safe_mode === undefined
          ? "guarded"
          : input.safe_mode
            ? "observe_only"
            : "autonomous");
    const secMode: HostSecurityMode = input.security_mode ?? legacyModeForProfile(profile);

    const created = this.db.createHost({
      name: input.name,
      host: input.host,
      port: input.port ?? 22,
      username: input.username ?? "root",
      auth_type: input.auth_type ?? "password",
      credential: encryptedCred,
      proxy_url: encryptedProxy,
      default_cwd: input.default_cwd ?? "",
      description: input.description ?? "",
      tags: input.tags ?? [],
      safe_mode: profile === "observe_only",
      security_mode: secMode,
      security_profile: profile,
      writable_paths: input.writable_paths,
      sensitive_paths: input.sensitive_paths,
      custom_rules: input.custom_rules,
      allowed_channels: input.allowed_channels,
      timeout_seconds: input.timeout_seconds,
    });
    return this.toPublicHost(this.getDecryptedHost(created.id))!;
  }

  updateHost(
    hostId: string,
    patch: {
      name?: string;
      host?: string;
      port?: number;
      username?: string;
      auth_type?: "password" | "key";
      credential?: string;
      proxy_url?: string | null;
      default_cwd?: string;
      description?: string;
      tags?: string[];
      safe_mode?: boolean;
      security_mode?: HostSecurityMode;
      security_profile?: HostSecurityProfile;
      writable_paths?: string[];
      sensitive_paths?: string[];
      custom_rules?: HostCustomRule[];
      allowed_channels?: HostChannelKey[];
      timeout_seconds?: number;
      status?: "active" | "inactive" | "error";
      os_info?: string;
    },
  ) {
    const existing = this.getDecryptedHost(hostId);
    if (!existing) return undefined;

    const mergedProxyPlain =
      patch.proxy_url === undefined
        ? existing.proxy_url
        : mergeProxyUrl(patch.proxy_url, existing.proxy_url);
    const encryptedProxy = mergedProxyPlain ? encryptSecret(mergedProxyPlain) : "";

    const nextCredPlain =
      patch.credential === undefined || patch.credential === "" || patch.credential === "******"
        ? existing.credential
        : patch.credential;
    const encryptedCred = nextCredPlain ? encryptSecret(nextCredPlain) : "";

    const nextProfile: HostSecurityProfile =
      patch.security_profile ??
      (patch.security_mode
        ? normalizeSecurityProfile(patch.security_mode)
        : patch.safe_mode !== undefined
          ? patch.safe_mode
            ? "observe_only"
            : "guarded"
          : existing.security_profile);

    const nextSecMode: HostSecurityMode =
      patch.security_mode ??
      (patch.safe_mode !== undefined && patch.security_profile === undefined
        ? patch.safe_mode
          ? "read_only"
          : "ask_confirmation"
        : legacyModeForProfile(nextProfile));

    const now = new Date().toISOString();
    this.db.raw
      .prepare(
        `UPDATE hosts
         SET name = ?, host = ?, port = ?, username = ?, auth_type = ?, credential = ?,
             proxy_url = ?, default_cwd = ?, description = ?, tags_json = ?,
             safe_mode = ?, security_mode = ?, security_profile = ?,
             writable_paths_json = ?, sensitive_paths_json = ?, custom_rules_json = ?,
             allowed_channels_json = ?, timeout_seconds = ?,
             status = ?, os_info = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.host ?? existing.host,
        patch.port ?? existing.port,
        patch.username ?? existing.username,
        patch.auth_type ?? existing.auth_type,
        encryptedCred,
        encryptedProxy,
        patch.default_cwd ?? existing.default_cwd,
        patch.description ?? existing.description,
        JSON.stringify(patch.tags ?? existing.tags),
        nextProfile === "observe_only" ? 1 : 0,
        nextSecMode,
        nextProfile,
        JSON.stringify(patch.writable_paths ?? existing.writable_paths),
        JSON.stringify(patch.sensitive_paths ?? existing.sensitive_paths),
        JSON.stringify(patch.custom_rules ?? existing.custom_rules),
        JSON.stringify(patch.allowed_channels ?? existing.allowed_channels),
        patch.timeout_seconds ?? existing.timeout_seconds,
        patch.status ?? existing.status,
        patch.os_info ?? existing.os_info,
        now,
        hostId,
      );

    return this.toPublicHost(this.getDecryptedHost(hostId));
  }

  async testConnection(hostId: string): Promise<{
    ok: boolean;
    status: "active" | "error";
    latency_ms: number;
    os_info?: string;
    message?: string;
  }> {
    const host = this.getDecryptedHost(hostId);
    if (!host) {
      throw new Error(`Host not found: ${hostId}`);
    }
    const start = Date.now();

    try {
      if (this.customRunner) {
        const res = await this.customRunner(host, "uname -sr");
        const latency = Math.max(1, Date.now() - start);
        if (res.exitCode === 0) {
          const osInfo = res.stdout.trim() || "Linux";
          this.updateHost(hostId, { status: "active", os_info: osInfo });
          return { ok: true, status: "active", latency_ms: latency, os_info: osInfo, message: "连接正常" };
        }
        this.updateHost(hostId, { status: "error" });
        return { ok: false, status: "error", latency_ms: latency, message: res.stderr || "SSH 命令执行失败" };
      }

      const res = await executeSshCommand(host, "uname -sr", 8000);
      const latency = Math.max(1, Date.now() - start);
      if (res.exitCode === 0) {
        const osInfo = res.stdout.trim() || "Linux";
        this.updateHost(hostId, { status: "active", os_info: osInfo });
        return {
          ok: true,
          status: "active",
          latency_ms: latency,
          os_info: osInfo,
          message: "连接成功",
        };
      }

      this.updateHost(hostId, { status: "error" });
      return {
        ok: false,
        status: "error",
        latency_ms: latency,
        message: res.stderr.trim() || res.stdout.trim() || "SSH 命令执行失败",
      };
    } catch (err: any) {
      const latency = Math.max(1, Date.now() - start);
      this.updateHost(hostId, { status: "error" });
      if (
        err instanceof ProxyServerUnreachableError ||
        err instanceof ProxyAuthError ||
        err instanceof TargetUnreachableViaProxyError
      ) {
        return {
          ok: false,
          status: "error",
          latency_ms: latency,
          message: err.message,
        };
      }
      return {
        ok: false,
        status: "error",
        latency_ms: latency,
        message: err?.message || "连接测试失败",
      };
    }
  }

  createGuardForHost(
    hostId: string,
    sessionSecurityModes?: Record<string, HostSecurityMode>,
    extra?: { sessionProfile?: HostSecurityProfile | null; dynamicGrants?: SessionDynamicGrant[] },
  ): CommandGuard {
    const host = this.getDecryptedHost(hostId);
    const legacyMode = resolveHostSecurityMode(host, sessionSecurityModes, hostId);
    const sessionProfile =
      extra?.sessionProfile ??
      (sessionSecurityModes && sessionSecurityModes[hostId]
        ? normalizeSecurityProfile(sessionSecurityModes[hostId])
        : null);
    return new CommandGuard({
      securityMode: legacyMode,
      profile: host?.security_profile ?? normalizeSecurityProfile(legacyMode),
      dangerousPatterns: this.getDangerousPatterns(),
      globalSensitivePaths: this.getSensitivePaths(),
      hostId,
      defaultCwd: host?.default_cwd || "/",
      writablePaths: host?.writable_paths ?? ["/tmp"],
      sensitivePaths: host?.sensitive_paths ?? [],
      customRules: host?.custom_rules ?? [],
      sessionProfile,
      dynamicGrants: extra?.dynamicGrants ?? [],
    });
  }

  private hostTimeoutMs(host: { timeout_seconds?: number }): number {
    const seconds = Number(host.timeout_seconds);
    return clampTimeoutMs(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_HOST_TIMEOUT_MS);
  }

  async runOnHost(
    hostId: string,
    command: string,
  ): Promise<{ exitCode: number; output: string }> {
    const host = this.getDecryptedHost(hostId);
    if (!host) {
      throw new Error(`Host ${hostId} not found`);
    }

    let finalCmd = command;
    if (host.default_cwd) {
      finalCmd = `cd ${shellQuoteCwd(host.default_cwd)} && ${finalCmd}`;
    }
    finalCmd = ensureNonInteractiveSudo(finalCmd);

    if (this.customRunner) {
      const res = await this.customRunner(host, finalCmd);
      const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      return { exitCode: res.exitCode, output: redactHostOutput(combined) };
    }

    try {
      const res = await executeSshCommand(host, finalCmd, this.hostTimeoutMs(host));
      const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
      return { exitCode: res.exitCode, output: redactHostOutput(combined) };
    } catch (err: any) {
      return { exitCode: 255, output: redactHostOutput(err?.message || String(err)) };
    }
  }
}
