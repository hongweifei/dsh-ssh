/**
 * Retrying transient connection failures.
 *
 * An SSH server can drop a connection during key exchange or banner exchange
 * long before authentication, without ever seeing a command: `MaxStartups`
 * throttling, a firewall/NAT device, a load balancer, or sshd restarting. The
 * failure is random per attempt, so the same call usually succeeds a moment
 * later.
 *
 * Retrying is only safe when nothing ran on the remote host. Every pattern here
 * is a connection-level failure that happens *before* a session or a command
 * exists, and the callers additionally require ssh's own exit code 255
 * ("ssh itself failed") rather than a remote command's exit status.
 */

/** Text ssh prints for failures that happen before a command can run. */
const TRANSIENT_PATTERNS = [
  /kex_exchange_identification/i,
  /banner exchange/i,
  /Connection closed by remote host/i,
  /Connection closed by .+ port \d+/i,
  /Connection reset by peer/i,
  /Connection timed out during banner exchange/i,
  /ssh_exchange_identification/i,
  /No route to host/i,
  /Temporary failure in name resolution/i,
  /connect to host .+ port \d+: (Connection refused|Network is unreachable)/i,
]

/**
 * sshd's explicit "too many unauthenticated connections" answer.
 *
 * OpenSSH prints this banner (and closes) when `MaxStartups` is hit. It is worth
 * detecting separately from generic drops, because it has a concrete remedy on
 * the server and retrying blindly only makes it worse.
 */
const MAX_STARTUPS_PATTERN = /Exceeded MaxStartups|too many authentication failures|maximum number of connections/i

/** Diagnostics for a failure that has a known, server-side cause. */
const HINTS = [
  {
    pattern: MAX_STARTUPS_PATTERN,
    hint:
      '服务端拒绝连接：sshd 的 MaxStartups（未认证连接数上限）被占满。' +
      '这通常是该主机的其他会话/其他客户端占着连接，或 sshd 配置的值很低。' +
      '可在服务端调大 MaxStartups（如 10:30:100），或关掉闲置会话后重试。',
  },
  {
    pattern: /Permission denied, please try again/i,
    hint:
      '口令被服务端拒绝：ssh 已经送出了配置里的密码，但目标账户不认。' +
      '请在「测试连接」里核对密码；若密码确认无误，则是服务端禁止该账户用密码登录' +
      '（sshd_config 的 PasswordAuthentication / 该用户已设公钥强制），改用私钥登录。',
  },
  {
    pattern: /Permission denied \(publickey/i,
    hint:
      '认证被拒绝：服务端只接受公钥，或提供的公钥不被该账户信任。' +
      '改用 auth: key 指向正确的私钥，或把公钥写进服务端的 authorized_keys。',
  },
  {
    pattern: /Permission denied/i,
    hint: '认证被拒绝：检查账号、密码/私钥，以及该用户是否允许登录。',
  },
  {
    pattern: /Host key verification failed/i,
    hint: '主机密钥校验失败：主机密钥变了（重装系统常见），确认无误后更新 known_hosts。',
  },
  {
    pattern: /Connection refused/i,
    hint: '端口未监听：sshd 未启动，或防火墙/安全组没有放行该端口。',
  },
  {
    pattern: /Connection timed out|No route to host/i,
    hint: '网络不可达：检查安全组、防火墙与主机是否在线。',
  },
]

/** Exit code ssh uses when the client itself failed, not the remote command. */
const SSH_CLIENT_FAILURE = 255

/**
 * Whether a failure is a transient connection problem that is safe to retry.
 *
 * MaxStartups is included, but retried with a longer wait: the pool clears on
 * its own once other sessions drop, and a short backoff just adds to the queue.
 * {@link retryDelayFor} encodes that.
 *
 * @param detail - combined stderr/stdout text of the attempt.
 * @param exitCode - the attempt's exit code (omit for exceptions).
 */
export function isTransientConnectionFailure(detail, exitCode) {
  if (exitCode !== undefined && exitCode !== SSH_CLIENT_FAILURE) return false
  const text = String(detail ?? '')
  if (text === '') return false
  if (isMaxStartups(text)) return true
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * How long to wait before the next attempt.
 *
 * A generic drop is retried quickly (it is a race, not a load problem). A full
 * MaxStartups pool needs the other sessions to drain, so it gets a much longer
 * wait; hammering it would only add to the queue that is already too long.
 */
export function retryDelayFor(detail, attempt, baseDelay = DEFAULT_RETRY_DELAY_MS) {
  if (isMaxStartups(detail)) return Math.max(1500, baseDelay * 4) * attempt
  return baseDelay * attempt
}

/** Default number of extra attempts after the first one. */
export const DEFAULT_RETRIES = 2
/** Base delay; grows linearly so a throttling server gets room to recover. */
export const DEFAULT_RETRY_DELAY_MS = 400

/**
 * Run `attempt` until it succeeds, fails for a non-transient reason, or the
 * retry budget is spent.
 *
 * @param attempt - async function returning `{ ok, detail, exitCode }`.
 * @param options - retry count, base delay and an optional abort signal.
 * @returns the last attempt result, plus `attempts` and `retried`.
 */
export async function withConnectionRetry(attempt, options = {}) {
  const retries = options.retries ?? DEFAULT_RETRIES
  const baseDelay = options.delayMs ?? DEFAULT_RETRY_DELAY_MS
  const signal = options.signal
  let last
  let attempts = 0
  for (let index = 0; index <= retries; index += 1) {
    if (signal?.aborted) throw new Error('aborted')
    attempts += 1
    last = await attempt(attempts)
    if (last.ok) return { ...last, attempts, retried: attempts > 1 }
    if (!isTransientConnectionFailure(last.detail, last.exitCode)) {
      return { ...last, attempts, retried: attempts > 1 }
    }
    if (index === retries) break
    // Wait before the next attempt, but stay cancellable.
    await sleep(retryDelayFor(last.detail, index + 1, baseDelay), signal)
  }
  return { ...last, attempts, retried: attempts > 1 }
}

/** Cancellable delay. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

export { TRANSIENT_PATTERNS, SSH_CLIENT_FAILURE, MAX_STARTUPS_PATTERN }

/**
 * Explain a connection failure when there is a known, actionable cause.
 * @param detail - combined stderr/stdout text of the attempt.
 * @returns a short Chinese hint, or '' when nothing specific is known.
 */
export function diagnoseConnectionFailure(detail) {
  const text = String(detail ?? '')
  if (text === '') return ''
  for (const { pattern, hint } of HINTS) {
    if (pattern.test(text)) return hint
  }
  return ''
}

/** Whether MaxStartups is the specific cause (retrying harder will not help). */
export function isMaxStartups(detail) {
  return MAX_STARTUPS_PATTERN.test(String(detail ?? ''))
}
