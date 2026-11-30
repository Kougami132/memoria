import { randomBytes, randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  clampProfileToCeiling,
  normalizeSecurityProfile,
  type HostApprovalDecisionScope,
  type HostApprovalStatus,
  type HostCustomRule,
  type HostSecurityMode,
  type HostSecurityProfile,
  type OperationRiskTier,
  type PolicyVerdict,
  type SessionDynamicGrant,
} from "../../shared/types.ts";
import { DEFAULT_HOST_DANGEROUS_PATTERNS, type AppDatabase } from "../db/database.ts";

/**
 * 历史遗留的只读白名单前缀。新的词法/路径评估引擎不再依赖它做安全判定，
 * 仅保留导出以兼容旧调用方与排障脚本。
 */
export const SAFE_COMMAND_PREFIXES = [
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "fgrep",
  "awk",
  "sed",
  "ls",
  "dir",
  "pwd",
  "cd",
  "find",
  "stat",
  "file",
  "wc",
  "diff",
  "ps",
  "top",
  "htop",
  "free",
  "df",
  "du",
  "uptime",
  "uname",
  "whoami",
  "id",
  "env",
  "netstat",
  "ss",
  "ip",
  "ifconfig",
  "ping",
  "traceroute",
  "curl",
  "wget",
  "systemctl status",
  "service",
  "journalctl",
  "dmesg",
  "docker ps",
  "docker logs",
  "docker stats",
];

export const MAX_OUTPUT_CHARS = 8000;

const RISK_RANK: Record<OperationRiskTier, number> = {
  observe: 0,
  sensitive_read: 1,
  operate: 2,
  mutate: 3,
  forbidden: 4,
};

function maxRisk(a: OperationRiskTier, b: OperationRiskTier): OperationRiskTier {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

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

// ------------------------------------------------------------------
// 路径与通配工具
// ------------------------------------------------------------------

function globToRegExp(pattern: string): RegExp {
  const trimmed = pattern.trim();
  let out = "^";
  for (const c of trimmed) {
    if (c === "*") out += ".*";
    else if (c === "?") out += ".";
    else out += /[\\^$+.()|[\]{}]/.test(c) ? `\\${c}` : c;
  }
  out += "$";
  return new RegExp(out);
}

function resolvePath(rawPath: string, cwd: string): string {
  const raw = (rawPath ?? "").trim();
  if (!raw) return posix.resolve(cwd || "/");
  let expanded = raw;
  if (expanded === "~") expanded = "/root";
  else if (expanded.startsWith("~/")) expanded = `/root/${expanded.slice(2)}`;
  if (expanded.startsWith("/")) return posix.normalize(expanded);
  return posix.resolve(cwd || "/", expanded);
}

function isWithinBoundary(resolved: string, writablePaths: string[], cwd: string): boolean {
  for (const entry of writablePaths) {
    const base = resolvePath(entry, cwd);
    if (resolved === base) return true;
    const prefix = base.endsWith("/") ? base : `${base}/`;
    if (resolved.startsWith(prefix)) return true;
  }
  return false;
}

interface PathEvalContext {
  cwd: string;
  writablePaths: string[];
  sensitivePaths: string[];
}

function matchesSensitive(rawPath: string, resolved: string, patterns: string[]): boolean {
  const candidates = new Set<string>([rawPath, resolved, posix.basename(resolved)]);
  for (const pattern of patterns) {
    if (!pattern) continue;
    let re: RegExp;
    try {
      re = globToRegExp(pattern);
    } catch {
      continue;
    }
    for (const candidate of candidates) {
      if (re.test(candidate)) return true;
    }
  }
  return false;
}

function evalReadPath(
  rawPath: string,
  ctx: PathEvalContext,
): { risk: OperationRiskTier; sensitive: boolean } {
  const resolved = resolvePath(rawPath, ctx.cwd);
  const sensitive = matchesSensitive(rawPath, resolved, ctx.sensitivePaths);
  return { risk: sensitive ? "sensitive_read" : "observe", sensitive };
}

function evalWritePath(
  rawPath: string,
  ctx: PathEvalContext,
): { risk: OperationRiskTier; sensitive: boolean; crossed: boolean } {
  const resolved = resolvePath(rawPath, ctx.cwd);
  const sensitive = matchesSensitive(rawPath, resolved, ctx.sensitivePaths);
  const within = isWithinBoundary(resolved, ctx.writablePaths, ctx.cwd);
  if (sensitive) {
    return { risk: "mutate", sensitive: true, crossed: !within };
  }
  return { risk: within ? "operate" : "mutate", sensitive: false, crossed: !within };
}

function isDevNullPath(p: string): boolean {
  const t = (p ?? "").trim();
  return t === "/dev/null" || t === "/dev/stdout" || t === "/dev/stderr";
}

// ------------------------------------------------------------------
// 词法扫描：拆分顶层段落、提取命令替换 / 子 Shell、解析词与重定向
// ------------------------------------------------------------------

function splitTopLevel(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  const n = input.length;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let depth = 0;
  let escape = false;
  while (i < n) {
    const ch = input[i];
    if (escape) {
      cur += ch;
      escape = false;
      i++;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inBacktick) {
      cur += ch;
      if (ch === "`") inBacktick = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        cur += ch;
        escape = true;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        cur += ch;
        i++;
        continue;
      }
      cur += ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      cur += ch;
      escape = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === "`") {
      inBacktick = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === "(") {
      depth++;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth--;
      cur += ch;
      i++;
      continue;
    }
    if (depth === 0) {
      if (ch === ";" || ch === "\n") {
        out.push(cur);
        cur = "";
        i++;
        continue;
      }
      if (ch === "&" && input[i + 1] === "&") {
        out.push(cur);
        cur = "";
        i += 2;
        continue;
      }
      if (ch === "|" && input[i + 1] === "|") {
        out.push(cur);
        cur = "";
        i += 2;
        continue;
      }
      if (ch === "|") {
        out.push(cur);
        cur = "";
        i++;
        continue;
      }
    }
    cur += ch;
    i++;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function readBalancedParen(input: string, openIndex: number): { inner: string; next: number } {
  let depth = 0;
  let i = openIndex;
  let inSingle = false;
  let inDouble = false;
  while (i < input.length) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return { inner: input.slice(openIndex + 1, i), next: i + 1 };
      }
    }
    i++;
  }
  return { inner: input.slice(openIndex + 1), next: input.length };
}

function readBacktick(input: string, openIndex: number): { inner: string; next: number } {
  let i = openIndex + 1;
  while (i < input.length) {
    if (input[i] === "\\") {
      i += 2;
      continue;
    }
    if (input[i] === "`") {
      return { inner: input.slice(openIndex + 1, i), next: i + 1 };
    }
    i++;
  }
  return { inner: input.slice(openIndex + 1), next: input.length };
}

/** 提取 `$(...)`、反引号与顶层子 Shell `(...)` 中的内层命令，并从原串中移除。 */
function extractNested(segment: string): { cleaned: string; nested: string[] } {
  let out = "";
  const nested: string[] = [];
  let i = 0;
  const n = segment.length;
  let inSingle = false;
  let inDouble = false;
  while (i < n) {
    const ch = segment[i];
    if (inSingle) {
      out += ch;
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        out += ch;
        if (i + 1 < n) {
          out += segment[i + 1];
          i += 2;
          continue;
        }
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        out += ch;
        i++;
        continue;
      }
      if (ch === "$" && segment[i + 1] === "(") {
        const { inner, next } = readBalancedParen(segment, i + 1);
        nested.push(inner);
        out += " ";
        i = next;
        continue;
      }
      if (ch === "`") {
        const { inner, next } = readBacktick(segment, i);
        nested.push(inner);
        out += " ";
        i = next;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      if (i + 1 < n) {
        out += segment[i + 1];
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      const { inner, next } = readBalancedParen(segment, i + 1);
      nested.push(inner);
      out += " ";
      i = next;
      continue;
    }
    if (ch === "`") {
      const { inner, next } = readBacktick(segment, i);
      nested.push(inner);
      out += " ";
      i = next;
      continue;
    }
    if (ch === "(") {
      const { inner, next } = readBalancedParen(segment, i);
      nested.push(inner);
      out += " ";
      i = next;
      continue;
    }
    out += ch;
    i++;
  }
  return { cleaned: out, nested };
}

function readWord(input: string, start: number): { value: string; next: number } {
  let i = start;
  let out = "";
  let inSingle = false;
  let inDouble = false;
  while (i < input.length) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
        i++;
      } else {
        out += ch;
        i++;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        i++;
      } else if (ch === "\\") {
        out += input[i + 1] ?? "";
        i += 2;
      } else {
        out += ch;
        i++;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === "\\") {
      out += input[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") break;
    if (ch === ";" || ch === "|" || ch === "&") break;
    if (ch === ">" || ch === "<") break;
    out += ch;
    i++;
  }
  return { value: out, next: i };
}

function scanWords(input: string): { words: string[]; writes: string[]; reads: string[] } {
  const words: string[] = [];
  const writes: string[] = [];
  const reads: string[] = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (ch === " " || ch === "\t" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      i++;
      continue;
    }
    const rest = input.slice(i);
    const m = rest.match(/^(\d*)(&>>|&>|>>|>|<<|<)/);
    if (m) {
      const op = m[2];
      let j = i + m[0].length;
      if ((op === ">" || op === ">>" || op === "<") && input[j] === "&") {
        // fd 复制（如 2>&1 / >&2），忽略。
        j++;
        while (j < n && /[0-9-]/.test(input[j])) j++;
        i = j;
        continue;
      }
      while (j < n && /\s/.test(input[j])) j++;
      const { value, next } = readWord(input, j);
      if (value) {
        if (op === "<") reads.push(value);
        else if (op === "<<") {
          /* heredoc 分隔符，忽略 */
        } else writes.push(value);
      }
      i = next;
      continue;
    }
    const { value, next } = readWord(input, i);
    if (value !== "") words.push(value);
    if (next === i) i++;
    else i = next;
  }
  return { words, writes, reads };
}

// ------------------------------------------------------------------
// 前导透明包装剥离
// ------------------------------------------------------------------

function baseName(cmd: string): string {
  const trimmed = cmd.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return (idx >= 0 ? trimmed.slice(idx + 1) : trimmed).toLowerCase();
}

interface StripResult {
  words: string[];
  cwd: string;
  sensitiveEnv: boolean;
  interactive: { command: string; guidance: string } | null;
}

function stripWrappers(inputWords: string[], initialCwd: string): StripResult {
  let words = [...inputWords];
  let cwd = initialCwd;
  let sensitiveEnv = false;
  let interactive: { command: string; guidance: string } | null = null;

  const dropEnvAssignments = () => {
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      words = words.slice(1);
    }
  };
  dropEnvAssignments();

  let guard = 0;
  while (words.length && guard++ < 24) {
    const cmd = baseName(words[0]);
    if (cmd === "timeout") {
      words = words.slice(1);
      while (words.length && words[0].startsWith("-")) {
        const opt = words[0];
        words = words.slice(1);
        if (["-s", "--signal", "-k", "--kill-after"].includes(opt) && words.length) {
          words = words.slice(1);
        }
      }
      if (words.length) words = words.slice(1); // duration
      dropEnvAssignments();
      continue;
    }
    if (cmd === "nice") {
      words = words.slice(1);
      if (words[0] === "-n" && words.length > 1) words = words.slice(2);
      else if (words.length && /^-\d+$/.test(words[0])) words = words.slice(1);
      continue;
    }
    if (cmd === "nohup" || cmd === "command" || cmd === "builtin" || cmd === "exec") {
      words = words.slice(1);
      continue;
    }
    if (cmd === "env") {
      const rest = words.slice(1);
      let idx = 0;
      let hasCmd = false;
      while (idx < rest.length) {
        const w = rest[idx];
        if (["-i", "--ignore-environment", "-0", "--null"].includes(w)) {
          idx++;
          continue;
        }
        if (w === "-u" || w === "--unset") {
          idx += 2;
          continue;
        }
        if (w.startsWith("-")) {
          idx++;
          continue;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
          idx++;
          continue;
        }
        hasCmd = true;
        break;
      }
      if (!hasCmd) {
        sensitiveEnv = true;
        words = [];
        break;
      }
      words = rest.slice(idx);
      continue;
    }
    if (cmd === "printenv") {
      sensitiveEnv = true;
      words = [];
      break;
    }
    if (cmd === "export") {
      if (words.includes("-p")) sensitiveEnv = true;
      words = [];
      break;
    }
    if (cmd === "set" && words.length === 1) {
      sensitiveEnv = true;
      words = [];
      break;
    }
    if (cmd === "cd") {
      const dir = words[1] ?? "~";
      cwd = resolvePath(dir, cwd);
      words = [];
      break;
    }
    if (cmd === "sudo" || cmd === "doas") {
      words = words.slice(1);
      let i = 0;
      while (i < words.length) {
        const w = words[i];
        if (w === "--") {
          i++;
          break;
        }
        if (w === "-i" || w === "--login" || w === "-s" || w === "--shell") {
          interactive = {
            command: `sudo ${words.slice(i).join(" ")}`.trim(),
            guidance: "请改用 sudo -n <具体命令>，避免交互式登录 shell 导致远端等待输入而挂死",
          };
          i++;
          continue;
        }
        if (!w.startsWith("-")) break;
        if (
          [
            "-u",
            "--user",
            "-g",
            "--group",
            "-p",
            "--prompt",
            "-C",
            "--close-from",
            "-h",
            "--host",
            "-r",
            "--role",
            "-t",
            "--type",
          ].includes(w)
        ) {
          i += 2;
          continue;
        }
        i++;
      }
      words = words.slice(i);
      dropEnvAssignments();
      continue;
    }
    break;
  }
  return { words, cwd, sensitiveEnv, interactive };
}

// ------------------------------------------------------------------
// 交互式挂死命令拦截
// ------------------------------------------------------------------

function detectInteractive(
  words: string[],
): { command: string; guidance: string } | null {
  if (words.length === 0) return null;
  const cmd = baseName(words[0]);
  const args = words.slice(1);
  const joined = words.join(" ");
  const hasFlag = (flag: string) =>
    args.some((a) => a === flag || a.startsWith(`${flag}=`));

  if (cmd === "top") {
    if (!hasFlag("-b") && !args.includes("-b")) {
      return { command: joined, guidance: "非交互 SSH 下裸 top 会持续刷新挂死，请改用批处理：top -b -n 1" };
    }
    return null;
  }
  if (cmd === "htop") {
    return { command: joined, guidance: "非交互 SSH 下 htop 会挂死，请改用批处理：top -b -n 1" };
  }
  if (["less", "more", "most"].includes(cmd)) {
    return {
      command: joined,
      guidance: "非交互 SSH 下分页器会挂死，请改用 cat / head -n / tail -n，或使用 host_read_log 读取文件",
    };
  }
  if (["vim", "vi", "nano", "emacs", "pico"].includes(cmd)) {
    return {
      command: joined,
      guidance: "非交互 SSH 下无法使用交互式编辑器，请改用 sed -i 或受控脚本修改文件",
    };
  }
  if (cmd === "tail" && (args.includes("-f") || args.includes("-F") || hasFlag("--follow"))) {
    return { command: joined, guidance: "持续跟随会挂死，请改用 tail -n <行数> 或 host_read_log" };
  }
  if (cmd === "journalctl" && (args.includes("-f") || hasFlag("--follow"))) {
    return { command: joined, guidance: "请去掉 -f，改用 journalctl -n <行数> 一次性输出" };
  }
  if (cmd === "docker" && args[0] === "logs" && (args.includes("-f") || hasFlag("--follow"))) {
    return {
      command: joined,
      guidance: "请去掉 -f，改用 docker logs --tail <行数> 或 host_read_log",
    };
  }
  if (cmd === "ping") {
    const bounded = args.some((a) => a === "-c" || a === "-w" || /^-c\d/.test(a) || /^-w\d/.test(a));
    if (!bounded) {
      return { command: joined, guidance: "非交互 SSH 下裸 ping 会无限发包挂死，请限定次数：ping -c 4 <host>" };
    }
    return null;
  }
  if (cmd === "su") {
    return {
      command: joined,
      guidance: "请避免交互式 su 切换用户，请使用 sudo -n <具体命令>",
    };
  }
  return null;
}

// ------------------------------------------------------------------
// 命令风险定级
// ------------------------------------------------------------------

const HARD_PRIMITIVES = new Set([
  "rm",
  "rmdir",
  "kill",
  "pkill",
  "killall",
  "chmod",
  "chown",
  "dd",
  "mv",
  "iptables",
  "ufw",
  "nft",
  "sh",
  "bash",
  "python",
  "node",
  "eval",
  "curl",
  "wget",
]);

const READ_FILE_CMDS = new Set([
  "cat",
  "tac",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "stat",
  "file",
  "diff",
  "cmp",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "od",
  "hexdump",
  "strings",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "jq",
]);

const OBSERVE_CMDS = new Set([
  "ls",
  "dir",
  "pwd",
  "echo",
  "printf",
  "true",
  "false",
  "sleep",
  "which",
  "whereis",
  "type",
  "whoami",
  "id",
  "hostname",
  "date",
  "uname",
  "uptime",
  "free",
  "df",
  "du",
  "ps",
  "dmesg",
  "ss",
  "netstat",
  "lsof",
  "lsblk",
  "blkid",
  "traceroute",
  "who",
  "w",
  "last",
  "users",
  "groups",
  "env",
  "printenv",
  "getent",
]);

function firstNonFlag(args: string[]): string | undefined {
  for (const a of args) {
    if (!a.startsWith("-")) return a;
  }
  return undefined;
}

function isNumeric(s: string): boolean {
  return /^-?\d+$/.test(s);
}

interface AssessState {
  risk: OperationRiskTier;
  crosses: boolean;
  sensitiveHit: boolean;
  forbiddenMatch: string | null;
  interactive: { command: string; guidance: string } | null;
  requiredSignatures: Set<string>;
  unsignedNeeded: boolean;
}

function bump(state: AssessState, risk: OperationRiskTier, crossed = false): void {
  state.risk = maxRisk(state.risk, risk);
  if (crossed) state.crosses = true;
}

function checkForbidden(text: string, patterns: RegExp[], state: AssessState): void {
  if (!text) return;
  for (const re of patterns) {
    if (re.test(text)) {
      bump(state, "forbidden");
      state.forbiddenMatch = state.forbiddenMatch ?? re.source;
      return;
    }
  }
}

function classifyCore(words: string[], ctx: PathEvalContext, state: AssessState): void {
  if (words.length === 0) return;
  const cmd = baseName(words[0]);
  const args = words.slice(1);

  if (READ_FILE_CMDS.has(cmd)) {
    for (const a of args) {
      if (a.startsWith("-") || isNumeric(a)) continue;
      const r = evalReadPath(a, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      bump(state, r.risk);
    }
    return;
  }

  if (OBSERVE_CMDS.has(cmd)) {
    // env/printenv 已在包装剥离阶段处理，这里兜底。
    if (cmd === "env" || cmd === "printenv") {
      bump(state, "sensitive_read");
      state.sensitiveHit = true;
    }
    return;
  }

  // 动态解释器
  if (/^python[0-9.]*$/.test(cmd)) {
    if (args.includes("-c")) {
      bump(state, "mutate");
      return;
    }
    bump(state, "operate");
    return;
  }
  if (cmd === "node" || cmd === "nodejs") {
    bump(state, args.includes("-e") || args.includes("--eval") ? "mutate" : "operate");
    return;
  }
  if (cmd === "perl" || cmd === "ruby" || cmd === "php") {
    bump(state, args.includes("-e") || args.includes("-r") ? "mutate" : "operate");
    return;
  }
  if (cmd === "eval") {
    bump(state, "mutate");
    return;
  }
  if (cmd === "awk" || cmd === "gawk" || cmd === "mawk") {
    const joined = args.join(" ");
    if (/system\s*\(/.test(joined)) {
      bump(state, "mutate");
      return;
    }
    let risk: OperationRiskTier = "observe";
    for (const a of args) {
      if (a.startsWith("-") || isNumeric(a)) continue;
      const r = evalReadPath(a, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      risk = maxRisk(risk, r.risk);
    }
    bump(state, risk);
    return;
  }
  if (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "dash" || cmd === "ksh") {
    const cIdx = args.findIndex((a) => a === "-c");
    if (cIdx >= 0 && args[cIdx + 1] !== undefined) {
      assessCommandText(args[cIdx + 1], ctx, state, 1);
    } else {
      bump(state, "mutate");
    }
    return;
  }

  if (cmd === "sed") {
    const hasInPlace = args.some(
      (a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place"),
    );
    if (hasInPlace) {
      const nonFlag = args.filter((a) => !a.startsWith("-"));
      const files = nonFlag.slice(1);
      let risk: OperationRiskTier = "observe";
      for (const f of files) {
        const r = evalWritePath(f, ctx);
        if (r.sensitive) state.sensitiveHit = true;
        risk = maxRisk(risk, r.risk);
        if (r.crossed) state.crosses = true;
      }
      bump(state, risk === "observe" ? "operate" : risk);
      return;
    }
    let risk: OperationRiskTier = "observe";
    for (const a of args) {
      if (a.startsWith("-") || isNumeric(a)) continue;
      const r = evalReadPath(a, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      risk = maxRisk(risk, r.risk);
    }
    bump(state, risk);
    return;
  }

  if (cmd === "find") {
    const joined = ` ${args.join(" ")} `;
    if (/ (?:-delete|-exec|-execdir|-ok|-okdir) /.test(joined)) {
      bump(state, "mutate");
      return;
    }
    if (/ (?:-fprint|-fprint0|-fprintf) /.test(joined)) {
      bump(state, "operate");
      return;
    }
    const first = args[0];
    let risk: OperationRiskTier = "observe";
    if (first && !first.startsWith("-")) {
      const r = evalReadPath(first, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      risk = r.risk;
    }
    bump(state, risk);
    return;
  }

  if (cmd === "curl") {
    const reqIdx = args.findIndex((a) => a === "-X" || a === "--request");
    const method = reqIdx >= 0 ? (args[reqIdx + 1] ?? "").toUpperCase() : "";
    if (method && method !== "GET" && method !== "HEAD") {
      bump(state, "mutate");
      return;
    }
    const dataFlags = ["-d", "--data", "--data-raw", "--data-binary", "--data-urlencode", "--form", "-F", "-T", "--upload-file"];
    if (args.some((a) => dataFlags.includes(a) || (/^--?d/.test(a) && a.length > 2))) {
      bump(state, "mutate");
      return;
    }
    const outIdx = args.findIndex((a) => a === "-o" || a === "--output" || a === "-O" || a === "--remote-name");
    if (outIdx >= 0) {
      const flag = args[outIdx];
      if (flag === "-O" || flag === "--remote-name") {
        bump(state, isWithinBoundary(ctx.cwd, ctx.writablePaths, ctx.cwd) ? "operate" : "mutate", !isWithinBoundary(ctx.cwd, ctx.writablePaths, ctx.cwd));
        return;
      }
      const target = args[outIdx + 1];
      if (!target || target === "-") return;
      const r = evalWritePath(target, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      bump(state, r.risk, r.crossed);
      return;
    }
    return;
  }

  if (cmd === "wget") {
    const joined = args.join(" ");
    if (/(-qO-|--output-document=-)/.test(joined) || args.includes("-qO-")) {
      return;
    }
    const outIdx = args.findIndex((a) => a === "-O" || a === "--output-document");
    if (outIdx >= 0) {
      const target = args[outIdx + 1];
      if (!target || target === "-") return;
      const r = evalWritePath(target, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      bump(state, r.risk, r.crossed);
      return;
    }
    const within = isWithinBoundary(ctx.cwd, ctx.writablePaths, ctx.cwd);
    bump(state, within ? "operate" : "mutate", !within);
    return;
  }

  if (cmd === "tee") {
    let risk: OperationRiskTier = "observe";
    for (const a of args) {
      if (a.startsWith("-")) continue;
      const r = evalWritePath(a, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      risk = maxRisk(risk, r.risk);
      if (r.crossed) state.crosses = true;
    }
    bump(state, risk === "observe" ? "operate" : risk);
    return;
  }

  if (cmd === "touch" || cmd === "mkdir" || cmd === "ln" || cmd === "truncate") {
    let risk: OperationRiskTier = "observe";
    for (const a of args) {
      if (a.startsWith("-")) continue;
      const r = evalWritePath(a, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      risk = maxRisk(risk, r.risk);
      if (r.crossed) state.crosses = true;
    }
    bump(state, risk === "observe" ? "operate" : risk);
    return;
  }

  if (cmd === "cp" || cmd === "rsync") {
    const nonFlag = args.filter((a) => !a.startsWith("-"));
    if (nonFlag.length >= 2) {
      const dest = nonFlag[nonFlag.length - 1];
      const r = evalWritePath(dest, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      bump(state, r.risk, r.crossed);
      const src = evalReadPath(nonFlag[nonFlag.length - 2], ctx);
      if (src.sensitive) {
        state.sensitiveHit = true;
        bump(state, src.risk);
      }
      return;
    }
    bump(state, "operate");
    return;
  }

  if (cmd === "mv" || cmd === "install") {
    bump(state, "mutate");
    return;
  }
  if (cmd === "rm" || cmd === "rmdir" || cmd === "chmod" || cmd === "chown" || cmd === "dd") {
    bump(state, "mutate");
    return;
  }
  if (cmd === "kill" || cmd === "pkill" || cmd === "killall") {
    bump(state, "mutate");
    return;
  }
  if (cmd === "iptables" || cmd === "ufw" || cmd === "nft" || cmd === "firewall-cmd") {
    bump(state, "mutate");
    return;
  }
  if (cmd === "mount" || cmd === "umount" || cmd === "swapoff" || cmd === "swapon" || cmd === "modprobe") {
    bump(state, args.length === 0 && cmd === "mount" ? "observe" : "mutate");
    return;
  }

  if (cmd === "systemctl") {
    const sub = (firstNonFlag(args) ?? "").toLowerCase();
    if (["status", "is-active", "is-enabled", "list-units", "list-unit-files", "cat", "show", "help"].includes(sub)) {
      bump(state, "observe");
      return;
    }
    if (["restart", "reload", "start", "try-restart", "reload-or-restart", "enable"].includes(sub)) {
      bump(state, "operate");
      return;
    }
    if (["stop", "disable", "mask", "kill"].includes(sub)) {
      bump(state, "mutate");
      return;
    }
    bump(state, "operate");
    return;
  }

  if (cmd === "service") {
    const parts = args.filter((a) => !a.startsWith("-"));
    const action = (parts[1] ?? "").toLowerCase();
    if (action === "status") {
      bump(state, "observe");
      return;
    }
    if (["restart", "reload", "start", "force-reload"].includes(action)) {
      bump(state, "operate");
      return;
    }
    if (action === "stop") {
      bump(state, "mutate");
      return;
    }
    bump(state, "operate");
    return;
  }

  if (cmd === "journalctl") {
    bump(state, "observe");
    return;
  }

  if (cmd === "docker") {
    const rest = args.filter((a) => !a.startsWith("-"));
    if (rest[0] === "compose") {
      const sub = (rest[1] ?? "").toLowerCase();
      if (["ps", "logs", "config"].includes(sub)) bump(state, "observe");
      else if (["up", "restart", "start"].includes(sub)) bump(state, "operate");
      else if (["down", "stop", "rm"].includes(sub)) bump(state, "mutate");
      else bump(state, "operate");
      return;
    }
    const sub = (rest[0] ?? "").toLowerCase();
    if (["ps", "logs", "stats", "inspect", "images", "version", "info", "port", "top"].includes(sub)) {
      bump(state, "observe");
      return;
    }
    if (["restart", "start"].includes(sub)) {
      bump(state, "operate");
      return;
    }
    if (["stop", "kill", "rm", "rmi", "prune", "pause", "unpause"].includes(sub)) {
      bump(state, "mutate");
      return;
    }
    bump(state, "operate");
    return;
  }

  if (cmd === "pm2") {
    const sub = (firstNonFlag(args) ?? "").toLowerCase();
    if (["list", "ls", "show", "describe", "status", "logs"].includes(sub)) bump(state, "observe");
    else if (["restart", "reload", "start"].includes(sub)) bump(state, "operate");
    else if (["stop", "delete", "kill"].includes(sub)) bump(state, "mutate");
    else bump(state, "operate");
    return;
  }

  if (cmd === "kubectl") {
    const sub = (firstNonFlag(args) ?? "").toLowerCase();
    if (["get", "describe", "logs", "version", "config", "top", "explain"].includes(sub)) {
      bump(state, "observe");
      return;
    }
    if (["apply", "delete", "scale", "patch", "create", "replace", "edit", "drain", "cordon", "uncordon", "rollout"].includes(sub)) {
      bump(state, "mutate");
      return;
    }
    bump(state, "operate");
    return;
  }

  if (cmd === "git") {
    const sub = (firstNonFlag(args) ?? "").toLowerCase();
    if (["status", "log", "diff", "show", "branch", "rev-parse", "remote", "describe", "blame", "tag"].includes(sub)) {
      bump(state, "observe");
      return;
    }
    bump(state, "operate");
    return;
  }

  if (cmd === "ip") {
    const rest = args.filter((a) => !a.startsWith("-"));
    const obj = (rest[0] ?? "").toLowerCase();
    const action = (rest[1] ?? "").toLowerCase();
    if (["addr", "a", "address", "route", "r", "link", "l", "neigh", "n", "rule"].includes(obj)) {
      if (!action || ["show", "list", "ls", "get"].includes(action)) {
        bump(state, "observe");
        return;
      }
      if (["add", "del", "delete", "set", "change", "flush", "replace", "append"].includes(action)) {
        bump(state, "mutate");
        return;
      }
    }
    bump(state, "mutate");
    return;
  }

  if (cmd === "ping" || cmd === "ifconfig") {
    bump(state, "observe");
    return;
  }

  // 未知命令保守定级为 mutate。
  bump(state, "mutate");
}

function assessSegment(segment: string, ctx: PathEvalContext, state: AssessState, depth: number): void {
  const { cleaned, nested } = extractNested(segment);
  checkForbidden(segment, state.forbiddenRegexes, state);
  checkForbidden(cleaned, state.forbiddenRegexes, state);

  for (const sub of nested) {
    if (depth < 3) {
      assessCommandText(sub, { ...ctx }, state, depth + 1);
    } else {
      bump(state, "mutate");
    }
  }

  const { words, writes, reads } = scanWords(cleaned);
  const stripped = stripWrappers(words, ctx.cwd);
  ctx.cwd = stripped.cwd;
  if (stripped.interactive && !state.interactive) state.interactive = stripped.interactive;

  for (const target of writes) {
    if (!target || isDevNullPath(target)) continue;
    const r = evalWritePath(target, ctx);
    if (r.sensitive) state.sensitiveHit = true;
    bump(state, r.risk, r.crossed);
  }
  for (const target of reads) {
    if (!target || isDevNullPath(target)) continue;
    const r = evalReadPath(target, ctx);
    if (r.sensitive) state.sensitiveHit = true;
    bump(state, r.risk);
  }

  if (stripped.sensitiveEnv) {
    bump(state, "sensitive_read");
    state.sensitiveHit = true;
  }

  if (stripped.words.length === 0) return;

  // 用独立局部状态评估本段风险，避免前序段落的高风险污染本段动作签名归属。
  const local: AssessState = {
    ...state,
    risk: "observe",
    crosses: false,
    forbiddenMatch: null,
  };
  classifyCore(stripped.words, ctx, local);

  state.risk = maxRisk(state.risk, local.risk);
  if (local.crosses) state.crosses = true;
  if (local.sensitiveHit) state.sensitiveHit = true;
  if (local.forbiddenMatch && !state.forbiddenMatch) state.forbiddenMatch = local.forbiddenMatch;
  if (local.interactive && !state.interactive) state.interactive = local.interactive;
  if (local.unsignedNeeded) state.unsignedNeeded = true;

  if (stripped.interactive && !state.interactive) state.interactive = stripped.interactive;
  const coreInteractive = detectInteractive(stripped.words);
  if (coreInteractive && !state.interactive) state.interactive = coreInteractive;

  // 收集本段动作签名用于会话动态授权覆盖判断。
  if (local.risk === "operate" || local.risk === "mutate") {
    const sig = signatureForWords(stripped.words);
    if (sig) state.requiredSignatures.add(sig);
    else state.unsignedNeeded = true;
  }
}

interface AssessState extends PathEvalContext {
  forbiddenRegexes: RegExp[];
}

function assessCommandText(
  command: string,
  ctx: PathEvalContext,
  state: AssessState,
  depth: number,
): void {
  for (const segment of splitTopLevel(command)) {
    assessSegment(segment, ctx, state, depth);
  }
}

// ------------------------------------------------------------------
// 动作签名提取
// ------------------------------------------------------------------

function signatureForWords(words: string[]): string | null {
  if (words.length === 0) return null;
  const rawCmd = words[0];
  const cmd = baseName(rawCmd);
  const args = words.slice(1);

  if (HARD_PRIMITIVES.has(cmd) || /^python[0-9.]*$/.test(cmd) || cmd === "node" || cmd === "eval" || cmd === "perl" || cmd === "ruby") {
    return null;
  }

  if (cmd === "systemctl") {
    const sub = firstNonFlag(args);
    return sub ? `systemctl ${sub} *` : null;
  }
  if (cmd === "docker") {
    const rest = args.filter((a) => !a.startsWith("-"));
    if (rest[0] === "compose") {
      return rest[1] ? `docker compose ${rest[1]} *` : null;
    }
    return rest[0] ? `docker ${rest[0]} *` : null;
  }
  if (cmd === "pm2") {
    const sub = firstNonFlag(args);
    return sub ? `pm2 ${sub} *` : null;
  }
  if (cmd === "kubectl") {
    const sub = firstNonFlag(args);
    return sub ? `kubectl ${sub} *` : null;
  }
  if (cmd === "git") {
    const sub = firstNonFlag(args);
    return sub ? `git ${sub} *` : null;
  }
  if (cmd === "service") {
    const parts = args.filter((a) => !a.startsWith("-"));
    const action = parts[1];
    return action ? `service * ${action}` : null;
  }

  // 固定脚本执行：提取脚本路径签名。
  if (/\.(sh|bash|py|pl|rb|js)$/i.test(rawCmd)) {
    return `${rawCmd} *`;
  }
  return null;
}

/**
 * 提取动作签名。对 `systemctl restart nginx` 这类多子命令工具返回二级通配签名
 * （`systemctl restart *`）；对 `rm`/`chmod`/`sh`/`python` 等高破坏半径原语返回 null，
 * 严禁生成宽泛通配授权。
 */
export function extractActionSignature(command: string): string | null {
  const segments = splitTopLevel(command ?? "");
  for (const segment of segments) {
    const { cleaned } = extractNested(segment);
    const { words } = scanWords(cleaned);
    const stripped = stripWrappers(words, "/");
    if (stripped.words.length === 0) continue;
    const sig = signatureForWords(stripped.words);
    if (sig) return sig;
  }
  return null;
}

/**
 * 对命令中未带 `-n`/`--non-interactive` 的 `sudo` 自动补齐 `-n`，
 * 避免远端等待密码输入而挂死。仅处理命令段落起始处的 `sudo`，避免误改普通参数。
 */
export function ensureNonInteractiveSudo(command: string): string {
  if (!command || !/\bsudo\b/.test(command)) return command;
  const re = /(^|[;&|\n(]\s*)sudo\b((?:\s+--?[A-Za-z][A-Za-z0-9-]*)*)/g;
  return command.replace(re, (match, prefix: string, flags: string) => {
    if (/(?:^|\s)(?:-n|--non-interactive)(?:\s|$)/.test(flags)) return match;
    return `${prefix}sudo -n${flags}`;
  });
}

// ------------------------------------------------------------------
// 统一主机操作评估入口
// ------------------------------------------------------------------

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

function compilePatterns(patterns: string[] | undefined): RegExp[] {
  const out: RegExp[] = [];
  for (const p of patterns ?? []) {
    if (!p) continue;
    try {
      out.push(new RegExp(p, "i"));
    } catch {
      // ignore invalid pattern
    }
  }
  return out;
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

  const state: AssessState = {
    risk: "observe",
    crosses: false,
    sensitiveHit: false,
    forbiddenMatch: null,
    interactive: null,
    requiredSignatures: new Set<string>(),
    unsignedNeeded: false,
    forbiddenRegexes: compilePatterns(input.globalDangerousPatterns ?? DEFAULT_HOST_DANGEROUS_PATTERNS),
    cwd: ctx.cwd,
    writablePaths: ctx.writablePaths,
    sensitivePaths: ctx.sensitivePaths,
  };

  let matchText = "";
  if (input.toolName === "host_read_log") {
    const targetPath = (input.path ?? input.command ?? "").trim();
    matchText = targetPath;
    checkForbidden(targetPath, state.forbiddenRegexes, state);
    if (targetPath) {
      const r = evalReadPath(targetPath, ctx);
      if (r.sensitive) state.sensitiveHit = true;
      bump(state, r.risk);
    }
  } else {
    const command = input.command ?? "";
    matchText = command;
    assessCommandText(command, ctx, state, 0);
  }

  const riskTier = state.risk;
  const crosses = state.crosses;
  const actionSignature = input.toolName === "host_read_log" ? null : extractActionSignature(input.command ?? "");

  // 单机自定义规则：deny > ask > allow（严格受全局 Forbidden 红线压制）。
  const customRules = host.customRules ?? [];
  let customAction: PolicyVerdict | null = null;
  for (const rule of customRules) {
    if (ruleMatches(rule.pattern, matchText)) {
      if (rule.action === "deny") customAction = "deny";
      else if (rule.action === "ask" && customAction !== "deny") customAction = "ask";
      else if (rule.action === "allow" && customAction === null) customAction = "allow";
    }
  }

  const matrixVerdict = PROFILE_RISK_MATRIX[effectiveProfile][riskTier];

  let verdict: PolicyVerdict;
  let reason: HostOperationReason;

  if (riskTier === "forbidden") {
    verdict = "deny";
    reason = "blocked_forbidden";
  } else if (state.interactive) {
    verdict = "deny";
    reason = "blocked_interactive";
  } else if (customAction === "deny") {
    verdict = "deny";
    reason = "blocked_policy";
  } else if (customAction === "ask") {
    verdict = "ask";
    reason = "approval_required";
  } else if (customAction === "allow") {
    verdict = "allow";
    reason = "allow";
  } else if (matrixVerdict === "ask") {
    const grants = (input.dynamicGrants ?? []).filter(
      (g) => !host.id || g.hostId === host.id,
    );
    const grantSignatures = new Set(grants.map((g) => g.signature));
    const grantsCover =
      riskTier !== "sensitive_read" &&
      !state.unsignedNeeded &&
      state.requiredSignatures.size > 0 &&
      [...state.requiredSignatures].every((sig) => grantSignatures.has(sig));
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
    sensitiveHit: state.sensitiveHit,
    interactive: state.interactive,
    matchedForbiddenPattern: state.forbiddenMatch,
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

  isSafeCommand(command: string): boolean {
    const trimmed = command.trim();
    if (!trimmed) return true;
    const subcommands = trimmed
      .split(/[|;&]/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sc of subcommands) {
      const ok = SAFE_COMMAND_PREFIXES.some(
        (prefix) => sc === prefix || sc.startsWith(`${prefix} `) || sc.startsWith(`${prefix}\t`),
      );
      if (!ok) return false;
    }
    return true;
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

function profileToLegacyMode(profile: HostSecurityProfile): HostSecurityMode {
  switch (profile) {
    case "observe_only":
      return "read_only";
    case "autonomous":
      return "unrestricted";
    default:
      return "ask_confirmation";
  }
}

export function resolveHostSecurityMode(
  hostInfo: { security_mode?: HostSecurityMode; safe_mode?: boolean } | undefined,
  sessionSecurityModes: Record<string, HostSecurityMode> | undefined,
  hostId: string,
): HostSecurityMode {
  if (sessionSecurityModes && sessionSecurityModes[hostId]) {
    return sessionSecurityModes[hostId];
  }
  if (hostInfo?.security_mode) {
    return hostInfo.security_mode;
  }
  if (hostInfo?.safe_mode) {
    return "read_only";
  }
  return "ask_confirmation";
}

// ------------------------------------------------------------------
// 持久化 HostApprovalManager
// ------------------------------------------------------------------

export interface HostApprovalRecord {
  id: string;
  conversation_id: string;
  child_conversation_id?: string | null;
  tool_call_id: string;
  host_id: string;
  host_name: string;
  tool_name: string;
  command: string;
  risk_tier: OperationRiskTier;
  action_signature?: string | null;
  crosses_writable_boundary: boolean;
  status: HostApprovalStatus;
  decision_scope?: HostApprovalDecisionScope | null;
  reject_reason?: string | null;
  created_at: number;
  expires_at: number;
  decided_at?: number | null;
  /** @deprecated 兼容旧调用方：映射 conversation_id。 */
  session_id?: string;
  /** @deprecated 兼容旧调用方：保留字段，历史内存审批单曾携带随机令牌。 */
  authorization_token?: string;
}

export type HostApprovalDecision =
  | boolean
  | {
      decision?: "approve_once" | "approve_session" | "reject";
      approved?: boolean;
      reason?: string;
    };

export type HostApprovalCreatedListener = (record: HostApprovalRecord) => void;

interface WaiterEntry {
  waiters: Array<(status: HostApprovalStatus) => void>;
}

export class HostApprovalManager {
  readonly defaultTimeoutMs: number;
  private readonly db?: AppDatabase;
  private readonly waiters = new Map<string, WaiterEntry>();
  private readonly memoryRecords = new Map<string, HostApprovalRecord>();
  private readonly listeners: HostApprovalCreatedListener[] = [];

  constructor(
    options?: number | { db?: AppDatabase; defaultTimeoutMs?: number },
    db?: AppDatabase,
  ) {
    if (typeof options === "number") {
      this.defaultTimeoutMs = options;
      this.db = db;
    } else {
      this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 300_000;
      this.db = options?.db ?? db;
    }
  }

  onApprovalCreated(listener: HostApprovalCreatedListener): () => void {
    this.listeners.push(listener);
    return () => {
      const idx = this.listeners.indexOf(listener);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }

  private emitCreated(record: HostApprovalRecord): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(record);
      } catch {
        // 监听器异常不得影响审批主流程。
      }
    }
  }

  private toManagerRecord(record: HostApprovalRecord): HostApprovalRecord {
    return { ...record, session_id: record.conversation_id };
  }

  createApproval(params: {
    hostId: string;
    hostName: string;
    command: string;
    /** @deprecated 兼容旧调用方，映射 conversationId。 */
    sessionId?: string;
    conversationId?: string;
    childConversationId?: string | null;
    toolCallId?: string;
    toolName?: string;
    riskTier?: OperationRiskTier;
    actionSignature?: string | null;
    crossesWritableBoundary?: boolean;
    timeoutMs?: number;
  }): HostApprovalRecord {
    const conversationId = params.conversationId ?? params.sessionId ?? "unknown_conversation";
    const toolCallId = params.toolCallId ?? `auto_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const expiresAt = Date.now() + (params.timeoutMs ?? this.defaultTimeoutMs);
    const toolName = params.toolName ?? "host_exec";
    const riskTier = params.riskTier ?? "operate";

    if (this.db) {
      const existing = this.db.getApprovalByCall(conversationId, toolCallId);
      const isReuse = Boolean(existing && existing.status === "pending" && Date.now() < existing.expires_at);
      const saved = this.db.upsertPendingApproval({
        conversationId,
        childConversationId: params.childConversationId ?? null,
        toolCallId,
        hostId: params.hostId,
        hostName: params.hostName,
        toolName,
        command: params.command,
        riskTier,
        actionSignature: params.actionSignature ?? null,
        crossesWritableBoundary: params.crossesWritableBoundary ?? false,
        expiresAt,
      });
      const record = this.toManagerRecord(saved);
      if (!isReuse) this.emitCreated(record);
      return record;
    }

    const existing = [...this.memoryRecords.values()].find(
      (r) => r.conversation_id === conversationId && r.tool_call_id === toolCallId,
    );
    if (existing && existing.status === "pending" && Date.now() < existing.expires_at) {
      return existing;
    }
    const id = existing?.id ?? `appr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const record: HostApprovalRecord = {
      id,
      conversation_id: conversationId,
      child_conversation_id: params.childConversationId ?? null,
      tool_call_id: toolCallId,
      host_id: params.hostId,
      host_name: params.hostName,
      tool_name: toolName,
      command: params.command,
      risk_tier: riskTier,
      action_signature: params.actionSignature ?? null,
      crosses_writable_boundary: params.crossesWritableBoundary ?? false,
      status: "pending",
      decision_scope: null,
      reject_reason: null,
      created_at: Date.now(),
      expires_at: expiresAt,
      decided_at: null,
      session_id: conversationId,
      authorization_token: randomBytes(24).toString("base64url"),
    };
    this.memoryRecords.set(id, record);
    this.emitCreated(record);
    return record;
  }

  getApproval(approvalId: string): HostApprovalRecord | undefined {
    if (this.db) {
      const row = this.db.getApprovalById(approvalId);
      return row ? this.toManagerRecord(row) : undefined;
    }
    return this.memoryRecords.get(approvalId);
  }

  listPendingApprovals(sessionId?: string): HostApprovalRecord[] {
    if (this.db) {
      this.db.expireStaleApprovals();
      const rows = this.db.listPendingApprovals(
        sessionId ? { conversationId: sessionId } : undefined,
      );
      return rows.map((r) => this.toManagerRecord(r));
    }
    const now = Date.now();
    const out: HostApprovalRecord[] = [];
    for (const record of this.memoryRecords.values()) {
      if (record.status === "pending" && now >= record.expires_at) {
        record.status = "timeout";
        record.decided_at = now;
      }
      if (record.status !== "pending") continue;
      if (sessionId && record.conversation_id !== sessionId) continue;
      out.push(record);
    }
    return out;
  }

  private persistDecision(
    approvalId: string,
    status: HostApprovalStatus,
    scope: HostApprovalDecisionScope | null,
    reason: string | null,
  ): HostApprovalRecord | undefined {
    if (this.db) {
      this.db.decideApproval(approvalId, {
        status,
        decisionScope: scope,
        rejectReason: reason,
      });
      const row = this.db.getApprovalById(approvalId);
      return row ? this.toManagerRecord(row) : undefined;
    }
    const record = this.memoryRecords.get(approvalId);
    if (!record) return undefined;
    if (record.status === "pending") {
      record.status = status;
      record.decision_scope = scope;
      record.reject_reason = reason;
      record.decided_at = Date.now();
    }
    return record;
  }

  respond(approvalId: string, decision: HostApprovalDecision): HostApprovalRecord | undefined {
    const record = this.getApproval(approvalId);
    if (!record) return undefined;
    if (record.status !== "pending") return record;

    let status: HostApprovalStatus;
    let scope: HostApprovalDecisionScope | null = null;
    let reason: string | null = null;

    if (typeof decision === "boolean") {
      status = decision ? "approved" : "rejected";
      scope = "once";
    } else {
      const decisionKey = decision.decision;
      if (decisionKey === "reject" || (decisionKey === undefined && decision.approved === false)) {
        status = "rejected";
        reason = decision.reason ?? null;
      } else if (decisionKey === "approve_session") {
        status = "approved";
        scope = "session";
        reason = decision.reason ?? null;
      } else {
        status = "approved";
        scope = "once";
        reason = decision.reason ?? null;
      }
    }

    const updated = this.persistDecision(approvalId, status, scope, reason);
    const entry = this.waiters.get(approvalId);
    if (entry) {
      for (const resolve of entry.waiters.splice(0)) resolve(status);
      this.waiters.delete(approvalId);
    }
    return updated ?? this.getApproval(approvalId);
  }

  private ensureWaiterEntry(approvalId: string): WaiterEntry {
    let entry = this.waiters.get(approvalId);
    if (!entry) {
      entry = { waiters: [] };
      this.waiters.set(approvalId, entry);
    }
    return entry;
  }

  async waitForDecision(
    approvalId: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<HostApprovalStatus> {
    const record = this.getApproval(approvalId);
    if (!record) return "rejected";
    if (record.status !== "pending") return record.status;

    const remaining =
      timeoutMs ??
      Math.max(0, (record.expires_at || Date.now() + this.defaultTimeoutMs) - Date.now());

    return new Promise<HostApprovalStatus>((resolve) => {
      const entry = this.ensureWaiterEntry(approvalId);

      const finish = (status: HostApprovalStatus) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const idx = entry.waiters.indexOf(waiter);
        if (idx >= 0) entry.waiters.splice(idx, 1);
        resolve(status);
      };

      const timer = setTimeout(() => {
        if (this.getApproval(approvalId)?.status === "pending") {
          this.persistDecision(approvalId, "timeout", null, null);
        }
        finish("timeout");
      }, remaining);

      const onAbort = () => {
        if (this.getApproval(approvalId)?.status === "pending") {
          this.persistDecision(approvalId, "rejected", "once", null);
        }
        finish("rejected");
      };

      const waiter = (status: HostApprovalStatus) => {
        finish(status);
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.waiters.push(waiter);
    });
  }
}
