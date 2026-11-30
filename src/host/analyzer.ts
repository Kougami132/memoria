import { posix } from "node:path";
import type { OperationRiskTier } from "../../shared/types.ts";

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

export interface PathEvalContext {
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

/**
 * 拆分顶层复合命令。除 `;` / 换行 / `&&` / `||` / `|` 外，还必须把**单个后台操作符 `&`**
 * 识别为子命令分隔符，否则形如 `sleep 1 & rm -rf /etc/passwd` 会被整条当作 `sleep` 而免审放行。
 * 注意排除文件描述符重定向：`2>&1`、`1>&2`、`>&2`、`<&`、`&>`、`&>>` 中的 `&` 不是后台分隔符。
 */
function isBackgroundSeparator(input: string, i: number): boolean {
  if (input[i] !== "&") return false;
  const prev = input[i - 1];
  const next = input[i + 1];
  if (next === "&") return false; // `&&`
  if (next === ">") return false; // `&>` / `&>>`
  if (prev === ">" || prev === "<") return false; // `2>&1` / `<&` / `>&2`
  return true;
}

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
      if (isBackgroundSeparator(input, i)) {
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

/** 判断短选项组是否包含某个字符（支持合并写法，如 `-bn1` / `-c4` / `-100f`）。 */
function shortOptionGroupHas(args: string[], letterRe: RegExp): boolean {
  return args.some((a) => letterRe.test(a));
}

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
    // 支持 `-b` 与合并短选项组（如 `-bn1`）。
    if (!hasFlag("-b") && !shortOptionGroupHas(args, /^-[a-zA-Z]*b/)) {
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
  if (
    cmd === "tail" &&
    (args.includes("-f") ||
      args.includes("-F") ||
      shortOptionGroupHas(args, /^-\d*[a-zA-Z]*[fF]/) ||
      hasFlag("--follow"))
  ) {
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
    // 支持 `-c4` / `-w2` 以及合并短选项组。
    const bounded = shortOptionGroupHas(args, /^-[a-zA-Z]*[cw]/);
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

interface AssessState extends PathEvalContext {
  risk: OperationRiskTier;
  crosses: boolean;
  sensitiveHit: boolean;
  forbiddenMatch: string | null;
  interactive: { command: string; guidance: string } | null;
  requiredSignatures: Set<string>;
  unsignedNeeded: boolean;
  /** 被判定为 sensitive_read 的目标路径（供上层判断 allow 规则是否显式匹配目标）。 */
  sensitiveTargets: string[];
  forbiddenRegexes: RegExp[];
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

function noteSensitive(state: AssessState, rawPath: string): void {
  state.sensitiveHit = true;
  state.sensitiveTargets.push(rawPath);
}

function classifyCore(words: string[], ctx: PathEvalContext, state: AssessState): void {
  if (words.length === 0) return;
  const cmd = baseName(words[0]);
  const args = words.slice(1);

  if (READ_FILE_CMDS.has(cmd)) {
    for (const a of args) {
      if (a.startsWith("-") || isNumeric(a)) continue;
      const r = evalReadPath(a, ctx);
      if (r.sensitive) noteSensitive(state, a);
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
      if (r.sensitive) noteSensitive(state, a);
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
      if (r.sensitive) noteSensitive(state, a);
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
      if (r.sensitive) noteSensitive(state, first);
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
        noteSensitive(state, nonFlag[nonFlag.length - 2]);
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
    if (r.sensitive) noteSensitive(state, target);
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
    sensitiveTargets: [],
  };
  classifyCore(stripped.words, ctx, local);

  state.risk = maxRisk(state.risk, local.risk);
  if (local.crosses) state.crosses = true;
  if (local.sensitiveHit) state.sensitiveHit = true;
  if (local.sensitiveTargets.length) state.sensitiveTargets.push(...local.sensitiveTargets);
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
// 风险分析结果（供 guard 的矩阵裁决编排消费）
// ------------------------------------------------------------------

export interface HostCommandRiskResult {
  risk: OperationRiskTier;
  crosses: boolean;
  sensitiveHit: boolean;
  forbiddenMatch: string | null;
  interactive: { command: string; guidance: string } | null;
  requiredSignatures: Set<string>;
  unsignedNeeded: boolean;
  sensitiveTargets: string[];
}

function emptyState(forbiddenRegexes: RegExp[], ctx: PathEvalContext): AssessState {
  return {
    risk: "observe",
    crosses: false,
    sensitiveHit: false,
    forbiddenMatch: null,
    interactive: null,
    requiredSignatures: new Set<string>(),
    unsignedNeeded: false,
    sensitiveTargets: [],
    forbiddenRegexes,
    cwd: ctx.cwd,
    writablePaths: ctx.writablePaths,
    sensitivePaths: ctx.sensitivePaths,
  };
}

function toResult(state: AssessState): HostCommandRiskResult {
  return {
    risk: state.risk,
    crosses: state.crosses,
    sensitiveHit: state.sensitiveHit,
    forbiddenMatch: state.forbiddenMatch,
    interactive: state.interactive,
    requiredSignatures: state.requiredSignatures,
    unsignedNeeded: state.unsignedNeeded,
    sensitiveTargets: state.sensitiveTargets,
  };
}

/** 分析一条 `host_exec` 命令文本，返回最高风险归并与动作签名所需信息。 */
export function analyzeCommandRisk(
  command: string,
  ctx: PathEvalContext,
  forbiddenRegexes: RegExp[],
): HostCommandRiskResult {
  const state = emptyState(forbiddenRegexes, ctx);
  assessCommandText(command ?? "", ctx, state, 0);
  return toResult(state);
}

/** 分析一次 `host_read_log` 目标路径读取风险。 */
export function analyzeReadPathRisk(
  targetPath: string,
  ctx: PathEvalContext,
  forbiddenRegexes: RegExp[],
): HostCommandRiskResult {
  const state = emptyState(forbiddenRegexes, ctx);
  checkForbidden(targetPath, forbiddenRegexes, state);
  if (targetPath) {
    const r = evalReadPath(targetPath, ctx);
    if (r.sensitive) noteSensitive(state, targetPath);
    bump(state, r.risk);
  }
  return toResult(state);
}

/** 编译全局危险命令正则（大小写不敏感，非法表达式跳过）。 */
export function compilePatterns(patterns: string[] | undefined): RegExp[] {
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
