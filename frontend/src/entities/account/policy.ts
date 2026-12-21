/**
 * 账户的规则：账号和密码怎么写才算数，一次登录是否还有效，管理员能对哪个账户做什么。
 * 全是纯函数，时间由调用方传入。
 */
import {
  findAccount, isBuiltinAdmin, normalizeUsername, usernameKey,
  type Account, type AccountDirectory, type Session,
} from './model'

export const USERNAME_MIN = 2
export const USERNAME_MAX = 20
/** 不能高于 6：内置管理员的初始密码 123456 是 6 位。 */
export const PASSWORD_MIN = 6
export const PASSWORD_MAX = 64
/** 一个浏览器里最多存多少个账户。 */
export const ACCOUNT_LIMIT = 200
/** 勾了「保持登录」的登录有效多久。 */
export const SESSION_REMEMBER_MS = 7 * 24 * 60 * 60 * 1000
/** 没勾的：只在登录的那个标签页里有效，关掉标签页就退出，一直开着也只到这么久。 */
export const SESSION_TAB_MS = 12 * 60 * 60 * 1000

const USERNAME_PATTERN = /^[A-Za-z0-9_\u4e00-\u9fff]+$/

function charLength(value: string): number {
  return Array.from(value).length
}

/** 账号哪里不对（按规范写法检查）；null 表示可以用。不查重名，见 usernameTaken。 */
export function usernameProblem(raw: string): string | null {
  const name = normalizeUsername(raw)
  if (!name) return '请填写账号。'
  const length = charLength(name)
  if (length < USERNAME_MIN || length > USERNAME_MAX) return `账号长度需为 ${USERNAME_MIN}–${USERNAME_MAX} 个字符。`
  if (!USERNAME_PATTERN.test(name)) return '账号只能包含中文、字母、数字和下划线。'
  return null
}

/** 这个账号已经有人用了（不分大小写）。 */
export function usernameTaken(directory: AccountDirectory, raw: string): boolean {
  const key = usernameKey(raw)
  return directory.accounts.some(account => usernameKey(account.username) === key)
}

/** 新密码哪里不对；null 表示可以用。只管长度和「别和账号一样」，强弱另由 passwordStrength 提示。 */
export function passwordProblem(password: string, username = ''): string | null {
  if (!password) return '请填写密码。'
  const length = charLength(password)
  if (length < PASSWORD_MIN) return `密码至少 ${PASSWORD_MIN} 位。`
  if (length > PASSWORD_MAX) return `密码最长 ${PASSWORD_MAX} 位。`
  if (!password.trim()) return '密码不能全是空格。'
  if (username && usernameKey(password) === usernameKey(username)) return '密码不能和账号相同。'
  return null
}

export type PasswordStrength = 'none' | 'weak' | 'fair' | 'strong'
export const PASSWORD_STRENGTH_TEXT: Readonly<Record<PasswordStrength, string>> = { none: '', weak: '弱', fair: '中', strong: '强' }

const COMMON_PASSWORDS = new Set([
  '123456', '1234567', '12345678', '123456789', '1234567890', '111111', '000000', '666666', '888888', '123123', '654321',
  'password', 'passw0rd', 'qwerty', 'qwertyuiop', 'abc123', 'abcdef', 'admin', 'admin123', 'iloveyou', '1q2w3e4r', 'a123456',
])

/** 每一位都比前一位大 1 或都小 1（123456、fedcba）。 */
function isSequence(text: string): boolean {
  if (text.length < 4) return false
  const step = text.charCodeAt(1) - text.charCodeAt(0)
  if (step !== 1 && step !== -1) return false
  for (let i = 2; i < text.length; i++) if (text.charCodeAt(i) - text.charCodeAt(i - 1) !== step) return false
  return true
}

/**
 * 密码大致有多难猜，只用来提示，不拦提交：看长度和用了几类字符（小写、大写、数字、其他），
 * 常见密码、同一个字符重复、顺着数下去的一律算弱。
 */
export function passwordStrength(password: string): PasswordStrength {
  if (!password) return 'none'
  const length = charLength(password)
  const lower = password.toLowerCase()
  if (length < 8 || COMMON_PASSWORDS.has(lower) || new Set(lower).size <= 2 || isSequence(lower)) return 'weak'
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(pattern => pattern.test(password)).length
  if ((length >= 12 && kinds >= 2) || (length >= 10 && kinds >= 3)) return 'strong'
  return kinds >= 2 || length >= 14 ? 'fair' : 'weak'
}

/** 给 `account` 签发一次登录。 */
export function newSession(account: Pick<Account, 'id' | 'sessionEpoch'>, now: number, remember: boolean): Session {
  return { accountId: account.id, epoch: account.sessionEpoch, issuedAt: now, expiresAt: now + (remember ? SESSION_REMEMBER_MS : SESSION_TAB_MS) }
}

/** 为什么没有登录：没登录过，或者原来的登录不算数了。 */
export type SignedOutReason = 'none' | 'expired' | 'revoked' | 'disabled' | 'removed'

export type SessionStatus =
  | { state: 'signed-in'; account: Account; session: Session }
  | { state: 'signed-out'; reason: SignedOutReason }

/**
 * 这次登录现在还算不算数：账户还在、没停用、之后没改过密码、没过期。
 *
 * 纪元只看「登录是不是比账户旧」。改密码时先写新纪元的登录、再写账户表，别的标签页是一处一处
 * 收到的：中间那一下登录比账户新，它是刚发的，照样算数。
 */
export function resolveSession(directory: AccountDirectory, session: Session | null, now: number): SessionStatus {
  if (!session) return { state: 'signed-out', reason: 'none' }
  const account = findAccount(directory, session.accountId)
  if (!account) return { state: 'signed-out', reason: 'removed' }
  if (account.disabled) return { state: 'signed-out', reason: 'disabled' }
  if (session.epoch < account.sessionEpoch) return { state: 'signed-out', reason: 'revoked' }
  if (session.expiresAt <= now) return { state: 'signed-out', reason: 'expired' }
  return { state: 'signed-in', account, session }
}

/** 登录页上说明为什么又要登录；没登录过时没有可说的。 */
export function signedOutMessage(reason: SignedOutReason): string | null {
  switch (reason) {
    case 'expired': return '登录已过期，请重新登录。'
    case 'revoked': return '这个账号的密码改过了，请用新密码登录。'
    case 'disabled': return '这个账号已被停用，请联系管理员。'
    case 'removed': return '这个账号已被删除，请联系管理员。'
    default: return null
  }
}

export function isAdmin(account: Pick<Account, 'role' | 'disabled'> | null | undefined): boolean {
  return Boolean(account && account.role === 'admin' && !account.disabled)
}

export const ROLE_TEXT: Readonly<Record<Account['role'], string>> = { admin: '管理员', member: '成员' }

/** 管理员对别的账户做的事。 */
export type ManageAction = 'reset-password' | 'disable' | 'enable' | 'promote' | 'demote' | 'remove'

const BUILTIN_REFUSAL: Readonly<Record<ManageAction, string | null>> = {
  'reset-password': '内置管理员的密码只能由它自己在「修改密码」里改。',
  disable: '内置管理员不能停用。',
  enable: null,
  promote: null,
  demote: '内置管理员一直是管理员。',
  remove: '内置管理员不能删除。',
}
const SELF_REFUSAL: Readonly<Record<ManageAction, string | null>> = {
  'reset-password': '修改自己的密码请用右上角菜单里的「修改密码」。',
  disable: '不能停用自己正在用的账号。',
  enable: null,
  promote: null,
  demote: '不能取消自己的管理员身份。',
  remove: '不能删除自己正在用的账号。',
}

/**
 * `actor` 为什么不能对 `target` 做这件事；null 表示可以。内置管理员不能被停用、删除、降级，
 * 也没有人能停用、删除、降级自己，所以总有一个能登录的管理员。
 */
export function manageProblem(actor: Account | null, target: Account, action: ManageAction): string | null {
  if (!isAdmin(actor)) return '只有管理员可以管理账号。'
  if (isBuiltinAdmin(target) && BUILTIN_REFUSAL[action]) return BUILTIN_REFUSAL[action]
  if (actor!.id === target.id && SELF_REFUSAL[action]) return SELF_REFUSAL[action]
  if (action === 'disable' && target.disabled) return '这个账号已经停用了。'
  if (action === 'enable' && !target.disabled) return '这个账号没有停用。'
  if (action === 'promote' && target.role === 'admin') return '这个账号已经是管理员。'
  if (action === 'demote' && target.role !== 'admin') return '这个账号不是管理员。'
  return null
}
