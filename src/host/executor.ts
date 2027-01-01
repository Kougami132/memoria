import net from "node:net";
import ssh2, { type ConnectConfig } from "ssh2";
const { Client } = ssh2;
import {
  normalizeSecurityProfile,
  type HostSecurityMode,
  type HostSecurityProfile,
  type SessionDynamicGrant,
} from "../../shared/types.ts";
import { DEFAULT_HOST_DANGEROUS_PATTERNS, type AppDatabase } from "../db/database.ts";
import { decryptSecret, encryptSecret } from "./crypto.ts";
import { hostPlatform, isWindowsHost } from "./platform.ts";
import {
  CommandGuard,
  HostApprovalManager,
  ensureNonInteractiveSudo,
} from "./guard.ts";
import {
  createProxyTunnelSocket,
  maskProxyUrl,
  mergeProxyUrl,
  parseAndValidateProxyUrl,
  ProxyAuthError,
  ProxyServerUnreachableError,
  TargetUnreachableViaProxyError,
  validateProxyUrl,
} from "./proxy.ts";

export interface HostExecutionOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** 输出采集触达 256 KiB 上限。 */
  truncated?: boolean;
}

/** SSH 接收层字节硬上限：超出即截断并关闭流，杜绝大文件 cat 撑爆内存。 */
export const MAX_STREAM_BYTES = 256 * 1024;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const gbkDecoder = new TextDecoder("gbk");

/**
 * 远端输出解码：中文 Windows 的 cmd.exe 按 CP936（GBK）写控制台，字节流不是合法 UTF-8，
 * 统一按 UTF-8 解码会得到一片 U+FFFD。这里先严格按 UTF-8 解码，失败再按 GBK 回退。
 */
function decodeHostOutput(bytes: Buffer): string {
  if (bytes.length === 0) return "";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le", 2);
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return gbkDecoder.decode(bytes);
  }
}

const MIN_HOST_TIMEOUT_MS = 5_000;
const MAX_HOST_TIMEOUT_MS = 600_000;
const DEFAULT_HOST_TIMEOUT_MS = 30_000;

/** 把三档画像映射为历史 `hosts.security_mode` 物理列兼容值（仅局部写盘映射，不参与安全裁决）。 */
function legacySecurityMode(profile: HostSecurityProfile): HostSecurityMode {
  switch (profile) {
    case "observe_only":
      return "read_only";
    case "autonomous":
      return "unrestricted";
    default:
      return "ask_confirmation";
  }
}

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

  // URI 内嵌密码：`scheme://user:password@host`。任意长度的 scheme 都要脱敏；
  // 只从 scheme 起点开始匹配，避免长串字母数字/Base64 输出上的回溯。
  out = out.replace(
    /(?<![A-Za-z0-9+.-])([A-Za-z0-9+.-]+:\/\/[^:/@\s]+:)([^@\s/]+)(@)/g,
    "$1[REDACTED]$3",
  );

  // Authorization: Bearer <token>
  out = out.replace(/(Authorization\s*:\s*Bearer\s+)(\S+)/gi, "$1[REDACTED]");

  return out;
}

/**
 * 输出在敏感字段中途结束（采集触顶、错误信息截断等）时，结束标记缺失使整块规则失效。
 * 此处遮蔽或省略未完整采集的敏感片段，绝不依赖结束标记。
 * 截断提示只是工具输出文字，不能当作可信边界：按提示分段处理每一段。
 */
export function redactIncompleteSecrets(text: string | null | undefined): string {
  if (!text) return "";
  const NOTE_RE = /(\n*\.\.\. \[Output truncated at \d+ bytes\] \.\.\.)/g;
  const parts = text.split(NOTE_RE);
  return parts
    .map((part, index) => (index % 2 === 1 ? part : redactIncompleteSegment(part)))
    .join("");
}

function redactIncompleteSegment(text: string): string {
  if (!text) return "";
  let out = text;

  // 1) 未闭合的私钥块：从最后一个 BEGIN 起整段省略。
  const begin = out.lastIndexOf("-----BEGIN ");
  if (begin >= 0) {
    const rest = out.slice(begin);
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(rest) && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(rest)) {
      out = `${out.slice(0, begin)}[已省略未完整采集的私钥内容]`;
    }
  }

  // 2) 末尾未闭合的 JSON 密钥字段：`"password": "...`
  out = out.replace(
    /("[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|BEARER_TOKEN)[A-Za-z0-9_]*"\s*:\s*")[^"\\]*$/i,
    '$1[REDACTED]',
  );

  // 3) 末尾未闭合的赋值密钥字段：`DB_PASSWORD=...` / `API_KEY='...`
  out = out.replace(
    /(\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN|BEARER_TOKEN)[A-Za-z0-9_]*\s*=\s*)("?)([^"\s;&|]*)$/i,
    "$1$2[REDACTED]",
  );

  return out;
}

/** 受控主机 / 代理连接标识脱敏的输入目标（`hosts` 表登记记录的投影）。 */
export interface HostEndpointTarget {
  name: string;
  host: string;
  port?: number | null;
  proxyUrl?: string | null;
}

/** 无需脱敏的回环与通配主机名（`127.0.0.0/8` 另行按网段判定）。 */
const LOOPBACK_OR_UNSPECIFIED_HOSTNAMES = new Set([
  "",
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "0.0.0.0",
  "255.255.255.255",
  "::",
  "::1",
  "0:0:0:0:0:0:0:0",
  "0:0:0:0:0:0:0:1",
]);

/** 归一化连接标识主机串：去首尾空白、剥离外层方括号并转小写。 */
function normalizeEndpointHost(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  let host = String(raw).trim().toLowerCase();
  if (host.length > 1 && host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  return host;
}

/**
 * 回环 / 通配地址豁免判定：主机自身回显（如 `127.0.0.1`、`localhost`、`::1`）属于
 * 排障常态，脱敏会破坏模型对本地服务的分析，故一律不生成匹配项。
 */
export function isLoopbackOrUnspecifiedHost(raw: string | null | undefined): boolean {
  const host = normalizeEndpointHost(raw);
  if (LOOPBACK_OR_UNSPECIFIED_HOSTNAMES.has(host)) return true;
  if (net.isIP(host) === 4) {
    return host.split(".")[0] === "127";
  }
  return false;
}

/** 已脱敏标签的匹配分支：用于保护替换产物不被重复扫描。 */
const REDACTION_LABEL_PATTERN = "\\[HOST:[^\\]]*\\]|\\[REDACTED_PROXY\\]";

interface HostEndpointCandidate {
  literal: string;
  replacement: string;
  /** 纯 IPv4 字面量需要额外的前后 `\d.` 断言，避免被更长地址切碎。 */
  ipv4: boolean;
}

function escapeRegExpLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 展开单个连接标识的候选字面量（主机地址与代理地址共用）：
 * 带端口形式优先，IPv6 额外补充方括号形式，最后回落到裸地址。
 */
function expandEndpointLiterals(
  add: (literal: string, ipv4: boolean) => void,
  host: string,
  port: number | null | undefined,
): void {
  const ipFamily = net.isIP(host);
  const ipv4 = ipFamily === 4;
  const portNumber = Number(port);
  const hasPort = Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535;

  if (hasPort) {
    add(ipFamily === 6 ? `[${host}]:${portNumber}` : `${host}:${portNumber}`, ipv4);
  }
  if (ipFamily === 6) {
    add(`[${host}]`, false);
    add(host, false);
  } else {
    add(host, ipv4);
  }
}

/** 解析 `proxy_url` 中的非回环代理节点；非法 / 不支持的 URL 返回 `undefined`。 */
function resolveProxyEndpoint(
  rawProxyUrl: string | null | undefined,
): { host: string; port: number } | undefined {
  const proxyUrl = typeof rawProxyUrl === "string" ? rawProxyUrl.trim() : "";
  if (!proxyUrl) return undefined;
  try {
    const parsed = parseAndValidateProxyUrl(proxyUrl);
    if (!parsed) return undefined;
    const host = normalizeEndpointHost(parsed.hostname);
    if (!host || isLoopbackOrUnspecifiedHost(host)) return undefined;
    return { host, port: Number(parsed.port) };
  } catch {
    // 非法 / 不支持的代理 URL 静默忽略，绝不阻断输出出口。
    return undefined;
  }
}

function collectEndpointCandidates(
  targets: ReadonlyArray<HostEndpointTarget>,
): HostEndpointCandidate[] {
  // 键为小写字面量：同一字面量只保留首次登记者。
  const byLiteral = new Map<string, HostEndpointCandidate>();
  const add = (literal: string, replacement: string, ipv4: boolean) => {
    const key = literal.toLowerCase();
    if (!key || byLiteral.has(key)) return;
    byLiteral.set(key, { literal, replacement, ipv4 });
  };

  const targetList = (targets ?? []).filter((target): target is HostEndpointTarget =>
    Boolean(target),
  );

  // 第一趟：先收集全部主机地址，确保「主机优先于代理」不受 `targets` 顺序影响。
  for (const target of targetList) {
    const host = normalizeEndpointHost(target.host);
    if (!host || isLoopbackOrUnspecifiedHost(host)) continue;
    const label = `[HOST:${target.name ?? ""}]`;
    expandEndpointLiterals((literal, ipv4) => add(literal, label, ipv4), host, target.port);
  }

  // 第二趟：再收集全部代理地址，仅登记未被主机占用的字面量。
  for (const target of targetList) {
    const proxy = resolveProxyEndpoint(target.proxyUrl);
    if (!proxy) continue;
    expandEndpointLiterals(
      (literal, ipv4) => add(literal, "[REDACTED_PROXY]", ipv4),
      proxy.host,
      proxy.port,
    );
  }

  // 长度降序：更具体的 `host:port` / `[ipv6]:port` 必须先于裸地址尝试。
  return [...byLiteral.values()].sort((a, b) => b.literal.length - a.literal.length);
}

/**
 * 主机连接标识脱敏：把 `hosts` 表已登记的非回环主机地址与代理地址
 * 按单遍交替正则替换为 `[HOST:<别名>]` / `[REDACTED_PROXY]`。
 *
 * 单遍 `replace` 保证替换产物不会被二次扫描，即便主机别名本身包含原地址片段；
 * 交替正则最前方的「已脱敏标签」保护分支进一步保证重复调用严格幂等。
 */
export function redactHostEndpoints(
  text: string | null | undefined,
  targets: ReadonlyArray<HostEndpointTarget>,
): string {
  if (!text) return "";
  const candidates = collectEndpointCandidates(targets);
  if (candidates.length === 0) return text;

  const alternatives = candidates.map((candidate) => {
    const body = escapeRegExpLiteral(candidate.literal);
    const left = candidate.ipv4 ? "(?<![A-Za-z0-9_-])(?<!\\d\\.)" : "(?<![A-Za-z0-9_-])";
    const right = candidate.ipv4 ? "(?![A-Za-z0-9_-])(?!\\.\\d)" : "(?![A-Za-z0-9_-])";
    return `${left}${body}${right}`;
  });
  // 保护分支必须置于最前：已脱敏标签整体原样保留，别名内的地址片段不再被二次扫描。
  const pattern = new RegExp([REDACTION_LABEL_PATTERN, ...alternatives].join("|"), "gi");
  const replacements = new Map(candidates.map((c) => [c.literal.toLowerCase(), c.replacement]));

  return text.replace(pattern, (match) => replacements.get(match.toLowerCase()) ?? match);
}

function clampTimeoutMs(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_HOST_TIMEOUT_MS;
  const n = Number(value);
  if (n < MIN_HOST_TIMEOUT_MS) return MIN_HOST_TIMEOUT_MS;
  if (n > MAX_HOST_TIMEOUT_MS) return MAX_HOST_TIMEOUT_MS;
  return n;
}

interface SshTarget {
  host: string;
  port: number;
  username: string;
  auth_type: "password" | "key";
  credential?: string;
  proxy_url?: string;
}

type RunCommand = (command: string) => Promise<HostExecutionOutput>;

const UNIX_VERSION = "uname -sr";
const WINDOWS_VERSION = "cmd /c ver";
const POWERSHELL_VERSION = 'powershell.exe -NoProfile -NonInteractive -Command "[Environment]::OSVersion.VersionString"';
const WINDOWS_SHELL_ERROR = /CommandNotFoundException|不是内部或外部命令|命令提示符|not recognized as an internal/i;

async function probeOperatingSystem(run: RunCommand, previous: string) {
  const platform = hostPlatform(previous);
  // 旧版在没有输出时误存了 "Linux"，只有带版本的 Unix 记录才可信。
  const unixFirst = platform && platform !== "Windows" && /\s\S/.test(previous);
  const probes = unixFirst ? [UNIX_VERSION, WINDOWS_VERSION] : [WINDOWS_VERSION, UNIX_VERSION];
  let windows = platform === "Windows";
  let windowsError = "";
  let unixError = "";
  for (const probe of [...probes, POWERSHELL_VERSION]) {
    if (windows && probe === UNIX_VERSION) continue;
    if (!windows && probe === POWERSHELL_VERSION) continue;
    const res = await run(probe).catch((err: unknown) => {
      // ssh2 用这个错误表示服务端拒绝了该条 exec 请求。认证、代理、断线等错误直接上报。
      if (err instanceof Error && err.message === "Unable to exec") {
        return { exitCode: 1, stdout: "", stderr: "SSH 服务端拒绝执行系统探测命令" };
      }
      throw err;
    });
    const detail = res.stderr.trim() || res.stdout.trim();
    windows ||= WINDOWS_SHELL_ERROR.test(detail);
    const lines = res.stdout.split(/\r?\n/).map((line) => line.trim());
    const osInfo = probe === UNIX_VERSION
      ? !windows && lines.find((line) => /^(?!uname\b)[a-z][\w.+/-]*\s+\S+/i.test(line))
      : lines.find(isWindowsHost);
    if (res.exitCode === 0 && osInfo) return { osInfo, failure: "" };
    if (probe === UNIX_VERSION) unixError = detail;
    else windowsError ||= detail;
  }
  // 两类探测均失败时，保留目标系统的诊断，不向 Windows 用户展示 uname 错误。
  return { osInfo: "", failure: windows ? windowsError : unixError || windowsError };
}

export function executeSshCommand(
  host: SshTarget,
  command: string,
  timeoutMs = 15000,
): Promise<HostExecutionOutput> {
  return withSshSession(host, timeoutMs, (run) => run(command));
}

// 同一次连接测试的系统探测共用登录、代理隧道与总超时，每条命令独立收集输出。
async function withSshSession<T>(
  host: SshTarget,
  timeoutMs: number,
  operation: (run: RunCommand) => Promise<T>,
): Promise<T> {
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

    const done = (err: Error | null, res?: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(res!);
    };

    timer = setTimeout(() => {
      done(new Error(`SSH 操作超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    const run: RunCommand = (command) => new Promise((resolveCommand, rejectCommand) => {
      conn.exec(command, (err, stream) => {
        if (err) return rejectCommand(err);
        // 原始字节先落桶，流结束再整体解码：既不会被网络分包切断多字节字符，也留得下 GBK 回退的余地。
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let totalBytes = 0;
        let truncated = false;

        const finishTruncated = () => {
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
          (target === "stdout" ? stdoutChunks : stderrChunks).push(Buffer.from(chunk));
          totalBytes += chunk.length;
          if (truncated) finishTruncated();
        };

        stream.on("data", (data: Buffer) => appendChunk("stdout", data));
        stream.stderr.on("data", (data: Buffer) => appendChunk("stderr", data));
        stream.on("close", (code: number | null, signal: string | null) => {
          let stdout = decodeHostOutput(Buffer.concat(stdoutChunks));
          const stderr = decodeHostOutput(Buffer.concat(stderrChunks));
          if (truncated && !stdout.includes("[Output truncated at")) {
            stdout += `\n\n... [Output truncated at ${MAX_STREAM_BYTES} bytes] ...`;
          }
          resolveCommand({
            exitCode: typeof code === "number" ? code : signal ? 128 : 0,
            stdout,
            stderr,
            ...(truncated ? { truncated: true } : {}),
          });
        });
        stream.on("error", rejectCommand);
      });
    });

    conn.on("ready", () => {
      if (!settled) operation(run).then((res) => done(null, res), (err) => done(err));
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
      description: String(row.description || ""),
      tags,
      safe_mode: Boolean(row.safe_mode),
      security_mode: (row.security_mode || legacySecurityMode(securityProfile)) as HostSecurityMode,
      security_profile: securityProfile,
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
      description: hostRecord.description,
      tags: hostRecord.tags,
      // 兼容字段（工单 03/04 前的调用方可能仍读取 security_mode / safe_mode）
      safe_mode: hostRecord.safe_mode,
      security_mode: hostRecord.security_mode,
      security_profile: hostRecord.security_profile,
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
    description?: string;
    tags?: string[];
    safe_mode?: boolean;
    security_mode?: HostSecurityMode;
    security_profile?: HostSecurityProfile;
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
    const secMode: HostSecurityMode = input.security_mode ?? legacySecurityMode(profile);

    const created = this.db.createHost({
      name: input.name,
      host: input.host,
      port: input.port ?? 22,
      username: input.username ?? "root",
      auth_type: input.auth_type ?? "password",
      credential: encryptedCred,
      proxy_url: encryptedProxy,
      description: input.description ?? "",
      tags: input.tags ?? [],
      safe_mode: profile === "observe_only",
      security_mode: secMode,
      security_profile: profile,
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
      description?: string;
      tags?: string[];
      safe_mode?: boolean;
      security_mode?: HostSecurityMode;
      security_profile?: HostSecurityProfile;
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
        : legacySecurityMode(nextProfile));

    const targetChanged = (patch.host ?? existing.host) !== existing.host
      || (patch.port ?? existing.port) !== existing.port;
    const now = new Date().toISOString();
    this.db.raw
      .prepare(
        `UPDATE hosts
         SET name = ?, host = ?, port = ?, username = ?, auth_type = ?, credential = ?,
             proxy_url = ?, description = ?, tags_json = ?,
             safe_mode = ?, security_mode = ?, security_profile = ?,
             timeout_seconds = ?,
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
        patch.description ?? existing.description,
        JSON.stringify(patch.tags ?? existing.tags),
        nextProfile === "observe_only" ? 1 : 0,
        nextSecMode,
        nextProfile,
        patch.timeout_seconds ?? existing.timeout_seconds,
        patch.status ?? (targetChanged ? "inactive" : existing.status),
        patch.os_info ?? (targetChanged ? "" : existing.os_info),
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
    const probeSystem = (run: RunCommand) => probeOperatingSystem(run, host.os_info);

    try {
      const runner = this.customRunner;
      const { osInfo, failure } = runner
        ? await probeSystem((command) => runner(host, command))
        : await withSshSession(host, 8000, probeSystem);
      const latency = Math.max(1, Date.now() - start);
      if (osInfo) {
        this.updateHost(hostId, { status: "active", os_info: osInfo });
        return { ok: true, status: "active", latency_ms: latency, os_info: osInfo, message: "连接成功" };
      }
      this.updateHost(hostId, { status: "error" });
      return {
        ok: false,
        status: "error",
        latency_ms: latency,
        message: failure || "SSH 命令执行失败",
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
    _sessionSecurityModes?: Record<string, HostSecurityMode>,
    extra?: { dynamicGrants?: SessionDynamicGrant[] },
  ): CommandGuard {
    const host = this.getDecryptedHost(hostId);
    const profile: HostSecurityProfile = host?.security_profile ?? "guarded";
    return new CommandGuard({
      osInfo: host?.os_info,
      securityMode: legacySecurityMode(profile),
      profile,
      dangerousPatterns: this.getDangerousPatterns(),
      hostId,
      dynamicGrants: extra?.dynamicGrants ?? [],
    });
  }

  /** 读取 `hosts` 表全部已登记主机（含解密后的代理地址）作为脱敏目标。 */
  private collectEndpointTargets(): HostEndpointTarget[] {
    try {
      const rows = this.db.raw
        .prepare("SELECT name, host, port, proxy_url FROM hosts")
        .all() as Array<{ name: unknown; host: unknown; port: unknown; proxy_url: unknown }>;
      return rows.map((row) => ({
        name: String(row.name ?? ""),
        host: String(row.host ?? ""),
        port: Number.isFinite(Number(row.port)) ? Number(row.port) : null,
        proxyUrl: row.proxy_url ? decryptSecret(String(row.proxy_url)) : "",
      }));
    } catch {
      // 目标读取失败时退化为仅输出凭据脱敏，绝不阻断主机输出出口。
      return [];
    }
  }

  /**
   * 主机输出统一脱敏出口：先跑既有输出凭据脱敏规则（URI 内嵌密码等），
   * 再按 `hosts` 表登记记录做主机连接标识脱敏，最后遮蔽没有结束标记的敏感片段。
   * 未闭合的私钥块与密钥字段不依赖采集触顶：错误信息或正常输出都可能在中途结束。
   */
  redactOutput(text: string | null | undefined): string {
    const redacted = redactHostEndpoints(redactHostOutput(text), this.collectEndpointTargets());
    return redactIncompleteSecrets(redacted);
  }

  /** 标准输出与错误输出各自脱敏后再合并：一个流的截断提示不能充当另一个流的可信边界。 */
  private combineStreams(res: HostExecutionOutput): string {
    const parts = [res.stdout, res.stderr]
      .filter((part): part is string => Boolean(part))
      .map((part) => this.redactOutput(part));
    return parts.join("\n").trim();
  }

  private hostTimeoutMs(host: { timeout_seconds?: number }): number {
    const seconds = Number(host.timeout_seconds);
    return clampTimeoutMs(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_HOST_TIMEOUT_MS);
  }

  async runOnHost(
    hostId: string,
    command: string,
  ): Promise<{ exitCode: number; output: string; truncated?: boolean }> {
    const host = this.getDecryptedHost(hostId);
    if (!host) {
      throw new Error(`Host ${hostId} not found`);
    }

    // SSH 直接在远端登录用户的默认家目录执行；多项目目录切换由命令串内的
    // `cd <项目目录> && ...` 动态完成，不再前置拼接 default_cwd。
    const finalCmd = isWindowsHost(host.os_info) ? command : ensureNonInteractiveSudo(command);

    if (this.customRunner) {
      const res = await this.customRunner(host, finalCmd);
      const truncated = res.truncated === true;
      return { exitCode: res.exitCode, output: this.combineStreams(res), ...(truncated ? { truncated: true } : {}) };
    }

    try {
      const res = await executeSshCommand(host, finalCmd, this.hostTimeoutMs(host));
      const truncated = res.truncated === true;
      return { exitCode: res.exitCode, output: this.combineStreams(res), ...(truncated ? { truncated: true } : {}) };
    } catch (err: any) {
      return { exitCode: 255, output: this.redactOutput(err?.message || String(err)) };
    }
  }
}
