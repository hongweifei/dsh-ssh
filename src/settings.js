/**
 * The plugin `Config` schema.
 *
 * The Harness projects this schema into the native settings form (Settings ->
 * Plugins -> this bundle), validates every profile row against it, and writes
 * form edits back through the Loader — so the panel and the YAML patch share one
 * source of truth. Field descriptions are the form's helper text, therefore they
 * are user-facing copy rather than implementation notes.
 */
import z from '@deepseek-ai/schemastery'

const AUTH_KINDS = ['agent', 'key', 'password']
const OS_KINDS = ['auto', 'linux', 'macos', 'windows']
const STRICT_KINDS = ['accept-new', 'yes', 'no', 'ask']
const SCP_MODES = ['sftp', 'legacy']
const ENCODING_KINDS = ['auto', 'utf8', 'gbk']
const SESSION_MODES = ['auto', 'off']
const DIR_MODES = ['auto', 'tar', 'scp']

/** One allow-listed remote host. */
const Host = z.object({
  name: z.string().required().description('别名，工具调用时用它指定主机（同一配置内唯一）'),
  host: z.string().description('主机名或 IP；留空则用别名本身，可直接复用 ~/.ssh/config 里已有的 Host 别名'),
  port: z.natural().default(22).description('SSH 端口'),
  username: z.string().description('登录用户；留空则由 ssh 自己解析（含 ~/.ssh/config）'),
  description: z.string().description('备注，仅用于展示'),
  os: z
    .union(OS_KINDS.map((kind) => z.const(kind)))
    .default('auto')
    .description(
      '主机系统类型：auto（默认，首次连接时自动探测）、linux、macos（都是 POSIX shell）、' +
        'windows（cmd.exe）；影响命令语法与权限位处理',
    ),
  auth: z
    .union(AUTH_KINDS.map((kind) => z.const(kind)))
    .default('agent')
    .description('认证方式：agent（交给 OpenSSH/ssh-agent）、key（私钥）、password（密码）'),
  identityFile: z.string().description('私钥路径，auth=key 时使用；支持 ~'),
  password: z
    .string()
    .description('登录密码（明文保存在 profile 的 cordis.patch.yml；不想落盘就用 passwordEnv / passwordFile）'),
  passwordEnv: z.string().description('密码或私钥口令所在的环境变量名（推荐，配置文件里不落明文）'),
  passwordFile: z.string().description('密码或私钥口令所在的 0600 文件；与 passwordEnv 二选一'),
  sudoPasswordEnv: z
    .string()
    .description(
      'sudo 密码所在的环境变量名。留空则复用登录密码；' +
        'Linux 主机上 ssh_exec 传 sudo: true 时用它提权（密码经 stdin 交给 sudo，不进命令行）',
    ),
  sudoPasswordFile: z.string().description('sudo 密码所在的文件；与 sudoPasswordEnv 二选一，留空复用登录密码'),
  knownHostsFile: z.string().description('自定义 known_hosts 文件；留空用 ssh 默认（~/.ssh/known_hosts）'),
  strictHostKeyChecking: z
    .union(STRICT_KINDS.map((kind) => z.const(kind)))
    .default('accept-new')
    .description('主机密钥校验：accept-new（首次信任）、yes（严格）、no、ask'),
  extraOptions: z
    .array(z.string())
    .description('追加的 -o Key=Value，例如 ProxyJump=bastion'),
  connectTimeoutSec: z.natural().description('连接超时（秒），留空用全局值'),
  commandTimeoutMs: z.natural().description('命令超时（毫秒），留空用全局值'),
})

// Every field is `volatile`: the settings panel may change it while the plugin
// keeps running, and the Harness only offers entries that declare a live field.
// The plugin therefore reads each value through its reference at call time.
export const Config = z.object({
  hosts: z
    .array(Host)
    .default([])
    .volatile()
    .description('允许连接的远程主机白名单；未列出的别名一律拒绝'),
  commandTimeoutMs: z.natural().default(60_000).volatile().description('每条命令的默认超时（毫秒）'),
  connectTimeoutSec: z.natural().default(15).volatile().description('连接与认证超时（秒）'),
  maxOutputBytes: z
    .natural()
    .default(65_536)
    .volatile()
    .description('stdout / stderr 各自的字节上限，超出会明确标注截断'),
  remoteEncoding: z
    .union(ENCODING_KINDS.map((kind) => z.const(kind)))
    .default('auto')
    .volatile()
    .description(
      '远端输出编码：auto（默认，先按 UTF-8 解，失败再按 GBK 解）、utf8、gbk。' +
        'Windows 中文主机的 cmd.exe 通常输出 GBK，auto 即可，不需要 chcp',
    ),
  sessionMode: z
    .union(SESSION_MODES.map((mode) => z.const(mode)))
    .default('auto')
    .volatile()
    .description(
      'auto（默认）：ssh_exec 优先复用每台主机的常驻登录 shell，免重复认证并保留 cd/环境变量；' +
        'off：每条命令都用一次性的 ssh 进程（等价于旧行为）',
    ),
  sessionIdleMs: z
    .natural()
    .default(300_000)
    .volatile()
    .description('常驻 shell 空闲多久后关闭（毫秒；0 表示不自动关闭）'),
  connectionRetries: z
    .natural()
    .default(2)
    .volatile()
    .description(
      '连接在密钥/横幅交换阶段被对端断开时，额外重试几次（0 = 不重试）。' +
        '这类失败发生在命令执行之前，重试是安全的；常用于 MaxStartups 限流或网络抖动的主机',
    ),
  dirTransfer: z
    .union(DIR_MODES.map((mode) => z.const(mode)))
    .default('auto')
    .volatile()
    .description(
      '复制目录时的方式：auto（默认，远端有 tar 就用 tar，否则回退 scp -r）、' +
        'tar（始终用 tar 管道，保留权限位与空目录）、scp（始终用 scp -r）',
    ),
  tarPath: z.string().default('tar').volatile().description('本地 tar 可执行文件路径'),
  taskRoot: z
    .string()
    .default('.dsh-tasks')
    .volatile()
    .description(
      '后台任务状态目录（保存日志、退出码与进程号）。相对路径按登录目录解析；' +
        '状态放在远端主机上，因此 DSH 重启后任务仍然可查',
    ),
  scpMode: z
    .union(SCP_MODES.map((mode) => z.const(mode)))
    .default('sftp')
    .volatile()
    .description('scp 远端路径的传法：sftp（默认，OpenSSH 9+ 原样传，空格与引号安全）、legacy（按远端 shell 加引号，仅给旧协议/加 -O 的场景）'),
  sshPath: z.string().default('ssh').volatile().description('ssh 可执行文件路径'),
  scpPath: z.string().default('scp').volatile().description('scp 可执行文件路径'),
  strictHostKeyChecking: z
    .union(STRICT_KINDS.map((kind) => z.const(kind)))
    .default('accept-new')
    .volatile()
    .description('主机密钥校验的默认策略：accept-new（首次信任）、yes（严格）、no、ask'),
  askpassPath: z
    .string()
    .volatile()
    .description('自定义 SSH_ASKPASS helper（Windows 上若自动生成的 .cmd 不被接受时使用）'),
})

export default Config
