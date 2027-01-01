import type { OperationRiskTier } from "../../shared/types.ts";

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

/** 标准流重定向不视为写盘（`> /dev/null` / `/dev/stdout` / `/dev/stderr`）。 */
function isStandardStreamPath(p: string): boolean {
  const t = (p ?? "").trim();
  return t === "/dev/null" || t === "/dev/stdout" || t === "/dev/stderr";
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
  interactive: { command: string; guidance: string } | null;
}

function stripWrappers(inputWords: string[]): StripResult {
  let words = [...inputWords];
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
        // 裸 `env` 是纯只读查询（不再按敏感环境变量读取拦截）。
        words = [];
        break;
      }
      words = rest.slice(idx);
      continue;
    }
    if (cmd === "printenv") {
      // 环境变量列举为只读查询。
      words = [];
      break;
    }
    if (cmd === "export") {
      // 仅裸 `export` / `export -p` 是无副作用的变量列举；带赋值或其它参数会改变 shell 状态。
      if (words.length === 1 || (words.length === 2 && words[1] === "-p")) {
        words = [];
      }
      break;
    }
    if (cmd === "set") {
      // 仅无参 `set` 是变量列举；带标志或位置参数会改变 shell 状态，交由风险定级处理。
      if (words.length === 1) words = [];
      break;
    }
    if (cmd === "cd") {
      // 目录切换不改变主机状态；多项目目录切换由命令串内的 `cd <目录> && ...` 完成。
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
  return { words, interactive };
}

// ------------------------------------------------------------------
// 交互式挂死命令拦截
// ------------------------------------------------------------------

/** 判断短选项组是否包含某个字符（支持合并写法，如 `-bn1` / `-c4` / `-100f`）。 */
function shortOptionGroupHas(args: string[], letterRe: RegExp): boolean {
  return args.some((a) => letterRe.test(a));
}

function detectInteractive(words: string[]): { command: string; guidance: string } | null {
  if (words.length === 0) return null;
  const cmd = baseName(words[0]);
  const args = words.slice(1);
  const joined = words.join(" ");
  const hasFlag = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));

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
// 命令风险定级（三级：observe / mutate / forbidden）
// ------------------------------------------------------------------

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
  "top",
]);

const SYSTEMCTL_READ_SUBS = new Set([
  "status",
  "is-active",
  "is-enabled",
  "is-failed",
  "list-units",
  "list-unit-files",
  "list-timers",
  "cat",
  "show",
  "help",
]);

const SERVICE_READ_SUBS = new Set(["status"]);

const DOCKER_READ_SUBS = new Set([
  "ps",
  "logs",
  "stats",
  "inspect",
  "images",
  "version",
  "info",
  "port",
  "top",
  "diff",
  "history",
]);

const DOCKER_COMPOSE_READ_SUBS = new Set(["ps", "logs", "config", "top", "images"]);

const PM2_READ_SUBS = new Set(["list", "ls", "show", "describe", "status", "logs", "jlist"]);

const KUBECTL_READ_SUBS = new Set([
  "get",
  "describe",
  "logs",
  "version",
  "config",
  "top",
  "explain",
  "api-resources",
  "api-versions",
]);

const GIT_READ_SUBS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "remote",
  "describe",
  "blame",
  "tag",
]);

const IP_READ_ACTIONS = new Set(["", "show", "list", "ls", "get"]);

/** 保留只读子命令白名单的工具：未命中的子命令一律定级为变更操作。 */
const READONLY_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  systemctl: SYSTEMCTL_READ_SUBS,
  pm2: PM2_READ_SUBS,
  kubectl: KUBECTL_READ_SUBS,
  git: GIT_READ_SUBS,
};

function firstNonFlag(args: string[]): string | undefined {
  for (const a of args) {
    if (!a.startsWith("-")) return a;
  }
  return undefined;
}

const RISK_RANK: Record<OperationRiskTier, number> = {
  observe: 0,
  mutate: 1,
  forbidden: 2,
};

function maxRisk(a: OperationRiskTier, b: OperationRiskTier): OperationRiskTier {
  return RISK_RANK[a] >= RISK_RANK[b] ? a : b;
}

interface AssessState {
  risk: OperationRiskTier;
  forbiddenMatch: string | null;
  interactive: { command: string; guidance: string } | null;
  requiredSignatures: Set<string>;
  unsignedNeeded: boolean;
  forbiddenRegexes: RegExp[];
}

function bump(state: AssessState, risk: OperationRiskTier): void {
  state.risk = maxRisk(state.risk, risk);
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

function hasInPlaceFlag(args: string[]): boolean {
  return args.some(
    (a) => a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place"),
  );
}

function classifyCore(words: string[], state: AssessState, depth: number): void {
  if (words.length === 0) return;
  const cmd = baseName(words[0]);
  const args = words.slice(1);

  if (READ_FILE_CMDS.has(cmd) || OBSERVE_CMDS.has(cmd)) {
    return;
  }

  // 动态解释器与任意代码执行一律为变更操作。
  if (/^python[0-9.]*$/.test(cmd) || ["node", "nodejs", "perl", "ruby", "php", "eval"].includes(cmd)) {
    bump(state, "mutate");
    return;
  }

  if (cmd === "awk" || cmd === "gawk" || cmd === "mawk") {
    if (/system\s*\(/.test(args.join(" "))) bump(state, "mutate");
    return;
  }

  if (cmd === "sh" || cmd === "bash" || cmd === "zsh" || cmd === "dash" || cmd === "ksh") {
    const cIdx = args.findIndex((a) => a === "-c");
    if (cIdx >= 0 && args[cIdx + 1] !== undefined && depth < 3) {
      assessCommandText(args[cIdx + 1], state, depth + 1);
    } else {
      bump(state, "mutate");
    }
    return;
  }

  if (cmd === "sed") {
    if (hasInPlaceFlag(args)) bump(state, "mutate");
    return;
  }

  if (cmd === "find") {
    const joined = ` ${args.join(" ")} `;
    if (/ (?:-delete|-exec|-execdir|-ok|-okdir|-fprint|-fprint0|-fprintf) /.test(joined)) {
      bump(state, "mutate");
    }
    return;
  }

  if (cmd === "curl") {
    const reqIdx = args.findIndex((a) => a === "-X" || a === "--request");
    const method = reqIdx >= 0 ? (args[reqIdx + 1] ?? "").toUpperCase() : "";
    if (method && method !== "GET" && method !== "HEAD") {
      bump(state, "mutate");
      return;
    }
    const dataFlags = [
      "-d",
      "--data",
      "--data-raw",
      "--data-binary",
      "--data-urlencode",
      "--form",
      "-F",
      "-T",
      "--upload-file",
    ];
    if (args.some((a) => dataFlags.includes(a) || (/^--?d/.test(a) && a.length > 2))) {
      bump(state, "mutate");
      return;
    }
    if (args.some((a) => a === "-o" || a === "--output" || a === "-O" || a === "--remote-name")) {
      bump(state, "mutate");
    }
    return;
  }

  if (cmd === "wget") {
    const joined = args.join(" ");
    if (/-qO-|--output-document=-/.test(joined) || args.includes("-qO-")) {
      return;
    }
    bump(state, "mutate");
    return;
  }

  if (
    ["tee", "touch", "mkdir", "ln", "truncate", "cp", "rsync", "tar", "mv", "install"].includes(cmd) ||
    ["rm", "rmdir", "chmod", "chown", "dd", "kill", "pkill", "killall"].includes(cmd) ||
    ["iptables", "ufw", "nft", "firewall-cmd"].includes(cmd)
  ) {
    bump(state, "mutate");
    return;
  }

  if (cmd === "mount" || cmd === "umount" || cmd === "swapoff" || cmd === "swapon" || cmd === "modprobe") {
    if (cmd === "mount" && args.length === 0) return;
    bump(state, "mutate");
    return;
  }

  const readonlySubs = READONLY_SUBCOMMANDS[cmd];
  if (readonlySubs) {
    if (!readonlySubs.has((firstNonFlag(args) ?? "").toLowerCase())) bump(state, "mutate");
    return;
  }

  if (cmd === "service") {
    const parts = args.filter((a) => !a.startsWith("-"));
    const action = (parts[1] ?? "").toLowerCase();
    if (!SERVICE_READ_SUBS.has(action)) bump(state, "mutate");
    return;
  }

  if (cmd === "journalctl") {
    return;
  }

  if (cmd === "docker") {
    const rest = args.filter((a) => !a.startsWith("-"));
    if (rest[0] === "compose") {
      if (!DOCKER_COMPOSE_READ_SUBS.has((rest[1] ?? "").toLowerCase())) bump(state, "mutate");
      return;
    }
    if (!DOCKER_READ_SUBS.has((rest[0] ?? "").toLowerCase())) bump(state, "mutate");
    return;
  }

  if (cmd === "ip") {
    const rest = args.filter((a) => !a.startsWith("-"));
    const obj = (rest[0] ?? "").toLowerCase();
    const action = (rest[1] ?? "").toLowerCase();
    const readObjects = ["addr", "a", "address", "route", "r", "link", "l", "neigh", "n", "rule"];
    if (readObjects.includes(obj) && IP_READ_ACTIONS.has(action)) return;
    bump(state, "mutate");
    return;
  }

  if (cmd === "ping" || cmd === "ifconfig") {
    return;
  }

  if (cmd === "nginx") {
    if (args.includes("-s")) {
      bump(state, "mutate");
      return;
    }
    if (args.includes("-t") || args.includes("-T")) return;
    bump(state, "mutate");
    return;
  }

  // supervisorctl / caddy / 包管理器等仅在 signatureForWords 中提取动作签名，
  // 风险定级统一归为变更操作（不提供只读子命令豁免）。

  // 未知命令保守定级为变更操作。
  bump(state, "mutate");
}

function assessSegment(segment: string, state: AssessState, depth: number): void {
  const { cleaned, nested } = extractNested(segment);
  checkForbidden(segment, state.forbiddenRegexes, state);
  checkForbidden(cleaned, state.forbiddenRegexes, state);

  for (const sub of nested) {
    if (depth < 3) {
      assessCommandText(sub, state, depth + 1);
    } else {
      bump(state, "mutate");
    }
  }

  const { words, writes } = scanWords(cleaned);
  const fileWrites = writes.filter((t) => t && !isStandardStreamPath(t));
  if (fileWrites.length > 0) {
    // 文件写重定向一律为变更操作，且严禁凭主命令签名豁免。
    bump(state, "mutate");
    state.unsignedNeeded = true;
  }

  const stripped = stripWrappers(words);
  if (stripped.interactive && !state.interactive) state.interactive = stripped.interactive;
  if (stripped.words.length === 0) return;

  const local: AssessState = {
    ...state,
    risk: "observe",
    forbiddenMatch: null,
    interactive: null,
    requiredSignatures: new Set<string>(),
    unsignedNeeded: false,
  };
  classifyCore(stripped.words, local, depth);

  state.risk = maxRisk(state.risk, local.risk);
  if (local.forbiddenMatch && !state.forbiddenMatch) state.forbiddenMatch = local.forbiddenMatch;
  if (local.interactive && !state.interactive) state.interactive = local.interactive;
  if (local.unsignedNeeded) state.unsignedNeeded = true;
  for (const sig of local.requiredSignatures) state.requiredSignatures.add(sig);

  const coreInteractive = detectInteractive(stripped.words);
  if (coreInteractive && !state.interactive) state.interactive = coreInteractive;

  // 收集本段动作签名用于会话动态授权覆盖判断；含写盘重定向的段落一律不可签名豁免。
  if (local.risk === "mutate") {
    const sig = signatureForWords(stripped.words);
    if (sig && fileWrites.length === 0) state.requiredSignatures.add(sig);
    else state.unsignedNeeded = true;
  }
}

function assessCommandText(command: string, state: AssessState, depth: number): void {
  for (const segment of splitTopLevel(command)) {
    assessSegment(segment, state, depth);
  }
}

// ------------------------------------------------------------------
// 动作签名提取
// ------------------------------------------------------------------

/** 严禁生成宽泛通配授权的高危 / 任意写入与执行原语。 */
const HARD_PRIMITIVES = new Set([
  "rm",
  "rmdir",
  "mv",
  "chmod",
  "chown",
  "kill",
  "pkill",
  "killall",
  "dd",
  "iptables",
  "ufw",
  "nft",
  "firewall-cmd",
  "sed",
  "tee",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "node",
  "nodejs",
  "perl",
  "ruby",
  "php",
  "eval",
  "curl",
  "wget",
]);

const SUBCOMMAND_SIGNATURE_TOOLS = new Set([
  "systemctl",
  "pm2",
  "kubectl",
  "git",
  "supervisorctl",
  "caddy",
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "apk",
  "npm",
  "pnpm",
  "yarn",
]);

/** 单命令族（无子动作）签名工具：`mkdir *` / `cp *` / `rsync *` / `tar *`。 */
const WHOLE_ACTION_TOOLS = new Set(["mkdir", "cp", "rsync", "tar"]);

function signatureForWords(words: string[]): string | null {
  if (words.length === 0) return null;
  const rawCmd = words[0];
  const cmd = baseName(rawCmd);
  const args = words.slice(1);

  if (HARD_PRIMITIVES.has(cmd) || /^python[0-9.]*$/.test(cmd)) {
    return null;
  }

  if (SUBCOMMAND_SIGNATURE_TOOLS.has(cmd)) {
    const sub = firstNonFlag(args);
    return sub ? `${cmd} ${sub} *` : null;
  }
  if (WHOLE_ACTION_TOOLS.has(cmd)) {
    return args.length > 0 ? `${cmd} *` : null;
  }
  if (cmd === "docker") {
    const rest = args.filter((a) => !a.startsWith("-"));
    if (rest[0] === "compose") {
      return rest[1] ? `docker compose ${rest[1]} *` : null;
    }
    return rest[0] ? `docker ${rest[0]} *` : null;
  }
  if (cmd === "service") {
    const parts = args.filter((a) => !a.startsWith("-"));
    const action = parts[1];
    return action ? `service * ${action}` : null;
  }
  if (cmd === "nginx") {
    return args.includes("-s") ? "nginx -s *" : null;
  }

  // 固定脚本执行：提取脚本路径签名。
  if (/\.(sh|bash|py|pl|rb|js)$/i.test(rawCmd)) {
    return `${rawCmd} *`;
  }
  return null;
}

/**
 * 从已计算的风险状态导出唯一动作签名。
 * 含无法签名的段落（高危原语 / 写盘重定向 / 嵌套执行）或签名不唯一时一律返回 null，
 * 避免复合命令只取首段而生成过宽授权。
 */
export function actionSignatureFromRisk(state: HostCommandRiskResult): string | null {
  if (state.unsignedNeeded || state.requiredSignatures.size !== 1) return null;
  return [...state.requiredSignatures][0] ?? null;
}

/**
 * 提取动作签名。签名完全派生自 `analyzeCommandRisk` 的风险分析结果：
 * 仅当命令整体只产生一个可授权签名且不含未签名段落时返回该唯一签名，否则返回 null。
 */
export function extractActionSignature(command: string): string | null {
  return actionSignatureFromRisk(analyzeCommandRisk(command ?? "", []));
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
  forbiddenMatch: string | null;
  interactive: { command: string; guidance: string } | null;
  requiredSignatures: Set<string>;
  unsignedNeeded: boolean;
}

function emptyState(forbiddenRegexes: RegExp[]): AssessState {
  return {
    risk: "observe",
    forbiddenMatch: null,
    interactive: null,
    requiredSignatures: new Set<string>(),
    unsignedNeeded: false,
    forbiddenRegexes,
  };
}

function toResult(state: AssessState): HostCommandRiskResult {
  return {
    risk: state.risk,
    forbiddenMatch: state.forbiddenMatch,
    interactive: state.interactive,
    requiredSignatures: state.requiredSignatures,
    unsignedNeeded: state.unsignedNeeded,
  };
}

/** 分析一条 `host_exec` 命令文本，返回最高风险归并与动作签名所需信息。 */
export function analyzeCommandRisk(
  command: string,
  forbiddenRegexes: RegExp[],
): HostCommandRiskResult {
  const state = emptyState(forbiddenRegexes);
  assessCommandText(command ?? "", state, 0);
  return toResult(state);
}

const WINDOWS_QUERY_CMDLETS = new Set([
  "get-computerinfo", "get-netipaddress", "get-disk", "get-volume", "get-location",
  "get-childitem", "get-content", "get-process", "get-service",
]);

// cmd 和 PowerShell 的转义、别名与 POSIX 不同。只有完整匹配的简单查询才免审，
// 不按反斜杠转义或剥离执行器，未识别的脚本和复合命令不生成会话授权签名。
function isWindowsQuery(text: string): boolean {
  if (!/^[\p{L}\p{N}_ .:/\\*?[\]"'-]+$/u.test(text)) return false;
  const ps = /^(?:powershell|pwsh)(?:\.exe)?(?: +-(?:NoLogo|NoProfile|NonInteractive))* +-Command +"([^"]+)"$/i.exec(text);
  const [name, ...args] = (ps?.[1] ?? text).toLowerCase().split(/ +/);
  if (WINDOWS_QUERY_CMDLETS.has(name)) return true;
  const cmd = name.replace(/\.exe$/, "");
  const rest = args.join(" ");
  switch (cmd) {
    case "cmd": return /^(?:\/d )?\/c ver$/.test(rest);
    case "ver":
    case "hostname":
    case "systeminfo": return args.length === 0;
    case "whoami":
    case "tasklist": return args.every((arg) => /^\/[a-z]+$/.test(arg));
    case "ipconfig": return !rest || rest === "/all" || rest === "/displaydns";
    case "netstat": return args.every((arg) => /^-[a-z]+$/.test(arg));
    case "sc": return name === "sc.exe" && /^(?:query|queryex|qc)(?: |$)/.test(rest);
    case "ping": return /^-n [1-9]\d* [\w.:-]+$/.test(rest);
    case "dir":
    case "type": return true;
    default: return false;
  }
}

export function analyzeWindowsCommandRisk(command: string, forbiddenRegexes: RegExp[]): HostCommandRiskResult {
  const text = command.trim();
  // 仅复用不含 Shell 特殊字符的跨平台工具子命令，保留其动作签名。
  if (/^(?:git|docker|kubectl|pm2|npm|pnpm|yarn)(?: +[\w./:-]+)*$/i.test(text)) {
    return analyzeCommandRisk(text, forbiddenRegexes);
  }
  const state = emptyState(forbiddenRegexes);
  checkForbidden(command, forbiddenRegexes, state);
  if (/\bping(?:\.exe)?\b[^|;&\r\n]*\s[-/]t\b/i.test(text)) {
    state.interactive = { command, guidance: "请去掉持续探测参数，用 ping -n 4 <host> 限定次数" };
  } else if (/\b(?:Get-Content|gc|cat|type)\b[^|;&\r\n]*\s-w(?:a(?:i(?:t)?)?)?\b/i.test(text)) {
    state.interactive = { command, guidance: "请去掉 -Wait，使用 Get-Content -Tail 100 或 host_read_log" };
  } else if (/^(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(text)
    || /(?:^|[\s|;&"'])(?:pause|Read-Host|more(?:\.com)?)\b|\bdir\s+[^|;&\r\n]*\/p\b/i.test(text)) {
    state.interactive = { command, guidance: "请使用非交互命令，避免等待输入或分页" };
  } else {
    for (const part of text.split(/[|;&\r\n]+/)) {
      const [name, ...args] = part.trim().split(/\s+/);
      const program = name.toLowerCase().replace(/\.exe$/, "");
      if (program === "ping") continue; // Windows ping 默认只发送四次。
      state.interactive = detectInteractive([program, ...args]);
      if (state.interactive) break;
    }
  }
  if (!isWindowsQuery(text)) {
    bump(state, "mutate");
    state.unsignedNeeded = true;
  }
  return toResult(state);
}

/** 分析一次 `host_read_log` 目标路径读取风险：默认只读，命中全局红线即为禁令。 */
export function analyzeReadPathRisk(
  targetPath: string,
  forbiddenRegexes: RegExp[],
): HostCommandRiskResult {
  const state = emptyState(forbiddenRegexes);
  checkForbidden(targetPath, forbiddenRegexes, state);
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
