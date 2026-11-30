export const RECOMMENDED_HOST_DANGEROUS_PATTERNS = [
  '\\brm\\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\\s+(?:/|/\\*|\\.\\.|\\./\\.\\.)(?:\\s|$)',
  '\\brm\\s+-[a-zA-Z]*\\s+(?:/|/\\*)(?:\\s|$)',
  '\\bmkfs(?:\\.\\w+)?\\b',
  '\\bfdisk\\b',
  '\\bdd\\s+if=.*of=/dev/[a-z0-9]+',
  '\\b(?:reboot|shutdown|poweroff|init\\s+0|init\\s+6)\\b',
  '>\\s*/dev/(?:sd[a-z]|nvme[0-9]|hd[a-z])',
  '\\bchmod\\s+-[a-zA-Z]*R[a-zA-Z]*\\s+[0-7]*777\\s+(?:/|/\\*)(?:\\s|$)',
  '\\bchown\\s+-[a-zA-Z]*R[a-zA-Z]*\\s+\\S+\\s+(?:/|/\\*)(?:\\s|$)',
  '(?:^|[|;&\\s])(?:sudo\\s+)?(?:passwd|chpasswd)(?:\\s|$)',
  ':\\(\\)\\s*\\{[^}]*:\\s*\\|[^}]*&\\s*\\}',
  // 覆盖擦除 SSH 授权文件（authorized_keys）应视为锁死红线的破坏行为。
  '(?:>>?\\s*|tee\\s+(?:-a\\s+)?|cp\\s+[^\\n|;&]+\\s+|mv\\s+[^\\n|;&]+\\s+|install\\s+[^\\n|;&]+\\s+)\\S*authorized_keys(?:\\s|$)',
]

/** 全局默认敏感路径守卫清单：命中即至少升为 sensitive_read（与后端 DEFAULT_HOST_SENSITIVE_PATHS 保持一致）。 */
export const RECOMMENDED_HOST_SENSITIVE_PATHS = [
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d/*',
  '~/.ssh/*',
  '*/.ssh/*',
  '/etc/ssh/*_key',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '.env',
  '.env.*',
  '*/.env',
  '*/.env.*',
  '~/.aws/*',
  '~/.kube/config',
  '~/.docker/config.json',
  '/proc/*/environ',
]
