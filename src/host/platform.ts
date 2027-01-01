/** 主机测试返回的原始版本字符串仅供管理页面使用。 */
export function isWindowsHost(osInfo?: string): boolean {
  return /^(?:Microsoft )?Windows(?:\b|_NT\b)/i.test(osInfo?.trim() ?? "");
}

export function hostPlatform(osInfo: string) {
  if (isWindowsHost(osInfo)) return "Windows";
  if (/^Linux\b/i.test(osInfo)) return "Linux";
  if (/^(Darwin|macOS)\b/i.test(osInfo)) return "macOS";
  if (/^\w*BSD\b/i.test(osInfo)) return "BSD";
  return undefined;
}

export function platformLabel(osInfo: string): string {
  const platform = hostPlatform(osInfo);
  return platform ? ` [${platform}]` : "";
}

export const WINDOWS_HOST_GUIDANCE =
  'Windows 主机的 SSH 默认 Shell 可能是 cmd 或 PowerShell。优先使用 tasklist、ipconfig /all、sc.exe query、ping -n 4 等非交互命令。需要 PowerShell 时显式调用 powershell.exe -NoProfile -NonInteractive -Command "Get-Service"。读取日志请用 host_read_log 和 Windows 文件路径。';

/** 日志路径是数据。Windows 上只把 Base64 字节传过外层 cmd / PowerShell，再交给 -LiteralPath。 */
export function prepareHostLogRead(osInfo: string | undefined, path: string, requestedLines?: unknown) {
  const count = Number(requestedLines);
  const lines = Number.isFinite(count) ? Math.min(500, Math.max(1, Math.trunc(count))) : 100;
  const windowsPath = /^(?:[a-z]:[\\/]|\\\\)/i.test(path);
  if (isWindowsHost(osInfo) || (!osInfo && windowsPath)) {
    const encodedPath = Buffer.from(path, "utf8").toString("base64");
    // Windows PowerShell 用错误的编码从文件末尾倒读时可能静默丢字。先抽样最后
    // 4 KiB，跳过采样切断的 UTF-8 续字节。无效 UTF-8 回退系统 ANSI，BOM 由
    // Get-Content 自动识别。脚本统一编码，防止外层 PowerShell 提前展开变量。
    const script = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$file = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))
try {
  [byte[]]$bytes = Get-Content -LiteralPath $file -Encoding Byte -Tail 4096
  $start = 0
  if ($bytes.Length -eq 4096) {
    while ($start -lt 3 -and ($bytes[$start] -band 192) -eq 128) { $start++ }
  }
  $encoding = 'UTF8'
  if ($bytes.Length -and [Text.Encoding]::UTF8.GetString($bytes, $start, $bytes.Length - $start).Contains([char]65533)) {
    $encoding = 'Default'
  }
  Get-Content -LiteralPath $file -Encoding $encoding -Tail ${lines}
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`;
    return {
      label: `Get-Content -LiteralPath '${path.replaceAll("'", "''")}' -Tail ${lines}`,
      command: `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`,
    };
  }
  return {
    label: `tail -n ${lines} ${path}`.trim(),
    command: `tail -n ${lines} "${path.replace(/(["\\$`])/g, "\\$1")}"`,
  };
}
