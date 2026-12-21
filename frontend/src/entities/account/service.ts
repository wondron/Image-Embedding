/**
 * 账户上的操作：登录、注册、改密码，以及管理员在「账号管理」里做的事。
 * 每个操作都先重新读存储（别的标签页可能刚改过），在最新的账户表上判断和修改，再写回去。
 */
import { randomBytes, toHex } from '../../shared/lib/pbkdf2'
import {
  BUILTIN_ADMIN_PASSWORD, findAccount, findByUsername, normalizeUsername, usernameKey,
  type Account, type AccountDirectory, type AccountRole, type PasswordRecord,
} from './model'
import { LOGIN_MAX_FAILURES, guardStatus, withFailure, withoutEntry } from './loginGuard'
import { PASSWORD_ITERATIONS, hashPassword, samePassword, verifyPassword } from './password'
import {
  ACCOUNT_LIMIT, isAdmin, manageProblem, newSession, passwordProblem, usernameProblem, usernameTaken,
  type ManageAction,
} from './policy'
import { accountStore, type AccountStore } from './store'

/** 操作用到的外部东西；测试里换掉存储、时钟和摘要的迭代次数。 */
export interface AccountServiceDeps {
  store: AccountStore
  now: () => number
  newId: () => string
  hash: (password: string) => Promise<PasswordRecord>
  verify: (password: string, record: PasswordRecord) => Promise<boolean>
}

const DEFAULT_DEPS: AccountServiceDeps = {
  store: accountStore,
  now: () => Date.now(),
  newId: () => toHex(randomBytes(8)),
  hash: password => hashPassword(password),
  verify: verifyPassword,
}

function resolveDeps(overrides?: Partial<AccountServiceDeps>): AccountServiceDeps {
  return overrides ? { ...DEFAULT_DEPS, ...overrides } : DEFAULT_DEPS
}

/** 字段下面的错误，`form` 是不属于某个字段的。 */
export type AccountErrors<Field extends string> = Partial<Record<Field | 'form', string>>

function hasErrors(errors: object): boolean {
  return Object.keys(errors).length > 0
}

function patchAccount(directory: AccountDirectory, id: string, patch: Partial<Account>): AccountDirectory {
  if (!findAccount(directory, id)) return directory
  return { ...directory, accounts: directory.accounts.map(account => account.id === id ? { ...account, ...patch } : account) }
}

/** 账号不存在时也照样算一次摘要：从耗时看不出这个账号有没有。 */
const ABSENT_ACCOUNT_RECORD: PasswordRecord = {
  algorithm: 'pbkdf2-sha256', iterations: PASSWORD_ITERATIONS, salt: '00'.repeat(16), hash: '00'.repeat(32),
}

async function passwordMatches(account: Account | null, password: string, verify: AccountServiceDeps['verify']): Promise<boolean> {
  if (!account) {
    await verify(password, ABSENT_ACCOUNT_RECORD)
    return false
  }
  // 内置管理员没改过密码：就是初始密码
  if (account.password === null) return samePassword(password, BUILTIN_ADMIN_PASSWORD)
  return verify(password, account.password)
}

// -- 登录、退出 -----------------------------------------------------------------------------

export interface LoginInput {
  username: string
  password: string
  /** 保持登录：登录写在 localStorage 里，否则关掉浏览器就退出。 */
  remember: boolean
}

export type LoginOutcome =
  | { ok: true; account: Account }
  /** 账号或密码不对（不说是哪个）；`remaining`：再输错几次会暂停登录。 */
  | { ok: false; reason: 'invalid'; remaining: number }
  /** 输错太多次，这个账号暂停登录。 */
  | { ok: false; reason: 'locked'; retryAfterMs: number }
  /** 密码对，但账号被停用了。 */
  | { ok: false; reason: 'disabled' }

export async function login(input: LoginInput, overrides?: Partial<AccountServiceDeps>): Promise<LoginOutcome> {
  const { store, now, verify } = resolveDeps(overrides)
  const key = usernameKey(input.username)
  const locked = guardStatus(store.loginGuard(), key, now()).lockedFor
  if (locked > 0) return { ok: false, reason: 'locked', retryAfterMs: locked }

  store.refresh()
  const account = findByUsername(store.directory(), input.username)
  if (!await passwordMatches(account, input.password, verify) || !account) {
    const guard = withFailure(store.loginGuard(), key, now())
    store.saveLoginGuard(guard)
    const status = guardStatus(guard, key, now())
    return status.lockedFor > 0
      ? { ok: false, reason: 'locked', retryAfterMs: status.lockedFor }
      : { ok: false, reason: 'invalid', remaining: status.remaining }
  }
  store.saveLoginGuard(withoutEntry(store.loginGuard(), key))

  const at = now()
  // 账户表和登录一起改，只通知一次
  const signedIn = store.batch(() => {
    const result: { account: Account | null } = { account: null }
    store.updateDirectory(current => {
      // 核对密码的这段时间里，别的标签页可能删了或停用了这个账号：以最新的为准
      const latest = findAccount(current, account.id)
      if (!latest || latest.disabled) {
        result.account = latest
        return current
      }
      result.account = { ...latest, lastLoginAt: at }
      return patchAccount(current, latest.id, result.account)
    })
    if (result.account && !result.account.disabled) store.startSession(newSession(result.account, at, input.remember), input.remember)
    return result.account
  })
  if (!signedIn) return { ok: false, reason: 'invalid', remaining: LOGIN_MAX_FAILURES }
  if (signedIn.disabled) return { ok: false, reason: 'disabled' }
  return { ok: true, account: signedIn }
}

export function logout(overrides?: Partial<AccountServiceDeps>): void {
  resolveDeps(overrides).store.endSession()
}

// -- 新账号 ---------------------------------------------------------------------------------

interface AccountDraft {
  username: string
  password: string
  role: AccountRole
}

type DraftErrors = AccountErrors<'username' | 'password'>

/** 这份新账号为什么不能建；`refusal` 说现在能不能建（注册关了、操作的人不是管理员）。 */
function draftErrors(directory: AccountDirectory, draft: AccountDraft, refusal: (directory: AccountDirectory) => string | null): DraftErrors {
  const refused = refusal(directory)
  if (refused) return { form: refused }
  const errors: DraftErrors = {}
  const nameProblem = usernameProblem(draft.username)
  if (nameProblem) errors.username = nameProblem
  else if (usernameTaken(directory, draft.username)) errors.username = '这个账号已经有人用了，换一个试试。'
  const secretProblem = passwordProblem(draft.password, draft.username)
  if (secretProblem) errors.password = secretProblem
  if (!hasErrors(errors) && directory.accounts.length >= ACCOUNT_LIMIT) {
    errors.form = `这个浏览器里的账号已经有 ${ACCOUNT_LIMIT} 个，不能再加了。请管理员先删掉不用的账号。`
  }
  return errors
}

async function addAccount(
  deps: AccountServiceDeps,
  draft: AccountDraft,
  refusal: (directory: AccountDirectory) => string | null,
  signedIn: boolean,
): Promise<{ ok: true; account: Account } | { ok: false; errors: DraftErrors }> {
  const { store, hash, now, newId } = deps
  store.refresh()
  const errors = draftErrors(store.directory(), draft, refusal)
  if (hasErrors(errors)) return { ok: false, errors }
  const password = await hash(draft.password)
  const result: { account: Account | null; errors: DraftErrors } = { account: null, errors: {} }
  store.updateDirectory(current => {
    // 算摘要的这段时间里，别的标签页可能刚建了同名账号，或者关掉了注册
    result.errors = draftErrors(current, draft, refusal)
    if (hasErrors(result.errors)) return current
    let id = newId()
    while (findAccount(current, id)) id = newId()
    const at = now()
    result.account = {
      id,
      username: normalizeUsername(draft.username),
      role: draft.role,
      password,
      disabled: false,
      sessionEpoch: 0,
      createdAt: at,
      lastLoginAt: signedIn ? at : null,
      passwordChangedAt: null,
    }
    return { ...current, accounts: [...current.accounts, result.account] }
  })
  return result.account ? { ok: true, account: result.account } : { ok: false, errors: result.errors }
}

export interface RegisterInput {
  username: string
  password: string
  confirm: string
  remember: boolean
}

export type RegisterErrors = AccountErrors<'username' | 'password' | 'confirm'>
export type RegisterOutcome = { ok: true; account: Account } | { ok: false; errors: RegisterErrors }

const registrationRefusal = (directory: AccountDirectory) => directory.settings.registrationOpen
  ? null
  : '管理员已关闭自助注册，请联系管理员开通账号。'

/** 登录页的注册：建一个成员账号，随即登录。 */
export async function register(input: RegisterInput, overrides?: Partial<AccountServiceDeps>): Promise<RegisterOutcome> {
  const deps = resolveDeps(overrides)
  const draft: AccountDraft = { username: input.username, password: input.password, role: 'member' }
  deps.store.refresh()
  const errors: RegisterErrors = draftErrors(deps.store.directory(), draft, registrationRefusal)
  if (!errors.form) {
    if (!input.confirm) errors.confirm = '请再输入一次密码。'
    else if (!samePassword(input.confirm, input.password)) errors.confirm = '两次输入的密码不一致。'
  }
  if (hasErrors(errors)) return { ok: false, errors }
  const added = await addAccount(deps, draft, registrationRefusal, true)
  if (!added.ok) return added
  deps.store.startSession(newSession(added.account, deps.now(), input.remember), input.remember)
  return added
}

export interface CreateAccountInput {
  username: string
  password: string
  role: AccountRole
}

export type CreateAccountOutcome = { ok: true; account: Account } | { ok: false; errors: AccountErrors<'username' | 'password'> }

/** 管理员在「账号管理」里建账号（注册关着时也能建）。 */
export async function createAccount(actorId: string, input: CreateAccountInput, overrides?: Partial<AccountServiceDeps>): Promise<CreateAccountOutcome> {
  const refusal = (directory: AccountDirectory) => isAdmin(findAccount(directory, actorId)) ? null : '只有管理员可以新建账号。'
  return addAccount(resolveDeps(overrides), { username: input.username, password: input.password, role: input.role }, refusal, false)
}

// -- 密码 -----------------------------------------------------------------------------------

export interface ChangePasswordInput {
  current: string
  next: string
  confirm: string
}

export type ChangePasswordErrors = AccountErrors<'current' | 'next' | 'confirm'>
export type ChangePasswordOutcome = { ok: true } | { ok: false; errors: ChangePasswordErrors }

/**
 * 改自己的密码。改完后此前的登录都不算数了，只有做这件事的这个标签页（和共用它那份
 * 「保持登录」的标签页）接着登录着。
 */
export async function changePassword(accountId: string, input: ChangePasswordInput, overrides?: Partial<AccountServiceDeps>): Promise<ChangePasswordOutcome> {
  const { store, now, hash, verify } = resolveDeps(overrides)
  const gone: ChangePasswordOutcome = { ok: false, errors: { form: '这个账号已经不能用了，请重新登录。' } }
  store.refresh()
  const account = findAccount(store.directory(), accountId)
  if (!account || account.disabled) return gone

  const errors: ChangePasswordErrors = {}
  if (!input.current) errors.current = '请填写当前密码。'
  const nextProblem = passwordProblem(input.next, account.username)
  if (nextProblem) errors.next = nextProblem
  else if (input.current && samePassword(input.next, input.current)) errors.next = '新密码不能和当前密码相同。'
  if (!input.confirm) errors.confirm = '请再输入一次新密码。'
  else if (!samePassword(input.confirm, input.next)) errors.confirm = '两次输入的新密码不一致。'
  if (hasErrors(errors)) return { ok: false, errors }
  if (!await passwordMatches(account, input.current, verify)) return { ok: false, errors: { current: '当前密码不对。' } }

  const password = await hash(input.next)
  // 账户的纪元和这次登录的纪元一起变，订阅者只收到一次通知
  const changed = store.batch(() => {
    store.refresh()
    const latest = findAccount(store.directory(), accountId)
    if (!latest || latest.disabled) return false
    const sessionEpoch = latest.sessionEpoch + 1
    // 先写登录、再写账户表：共用这份「保持登录」的标签页是一处一处收到的，
    // 反过来写的话，它会先看到「账户的纪元比登录新」，把这份刚换好的登录当成失效的删掉
    const session = store.session()
    if (session?.accountId === accountId) store.startSession({ ...session, epoch: sessionEpoch }, store.sessionPersistent())
    store.updateDirectory(current => patchAccount(current, accountId, { password, passwordChangedAt: now(), sessionEpoch }))
    return true
  })
  return changed ? { ok: true } : gone
}

export type ResetPasswordOutcome = { ok: true } | { ok: false; errors: AccountErrors<'password'> }

/** 管理员给别的账户换一个密码；那个账户此前的登录都不算数了。 */
export async function resetPassword(actorId: string, targetId: string, next: string, overrides?: Partial<AccountServiceDeps>): Promise<ResetPasswordOutcome> {
  const { store, now, hash } = resolveDeps(overrides)
  const refusal = (directory: AccountDirectory): string | null => {
    const target = findAccount(directory, targetId)
    return target ? manageProblem(findAccount(directory, actorId), target, 'reset-password') : '这个账号已经不存在了。'
  }
  store.refresh()
  const refused = refusal(store.directory())
  if (refused) return { ok: false, errors: { form: refused } }
  const problem = passwordProblem(next, findAccount(store.directory(), targetId)?.username)
  if (problem) return { ok: false, errors: { password: problem } }

  const password = await hash(next)
  const result: { message: string | null } = { message: null }
  store.updateDirectory(current => {
    result.message = refusal(current)
    if (result.message) return current
    const target = findAccount(current, targetId)!
    return patchAccount(current, targetId, { password, passwordChangedAt: now(), sessionEpoch: target.sessionEpoch + 1 })
  })
  return result.message ? { ok: false, errors: { form: result.message } } : { ok: true }
}

// -- 管理员的其他操作 -----------------------------------------------------------------------

export type ManageResult = { ok: true } | { ok: false; message: string }

/** 在最新的账户表上核对 `actor` 能不能对 `target` 做 `action`，能就改。 */
function manage(
  deps: AccountServiceDeps,
  actorId: string,
  targetId: string,
  action: ManageAction,
  apply: (directory: AccountDirectory, target: Account) => AccountDirectory,
): ManageResult {
  const result: { message: string | null } = { message: null }
  deps.store.updateDirectory(current => {
    const target = findAccount(current, targetId)
    result.message = target ? manageProblem(findAccount(current, actorId), target, action) : '这个账号已经不存在了。'
    return target && !result.message ? apply(current, target) : current
  })
  return result.message ? { ok: false, message: result.message } : { ok: true }
}

/** 停用（不能再登录，已登录的马上退出）或重新启用。 */
export function setDisabled(actorId: string, targetId: string, disabled: boolean, overrides?: Partial<AccountServiceDeps>): ManageResult {
  return manage(resolveDeps(overrides), actorId, targetId, disabled ? 'disable' : 'enable', (directory, target) => patchAccount(directory, targetId, {
    disabled,
    // 停用时作废它的登录：以后重新启用，旧的登录也不会跟着回来
    sessionEpoch: disabled ? target.sessionEpoch + 1 : target.sessionEpoch,
  }))
}

export function setRole(actorId: string, targetId: string, role: AccountRole, overrides?: Partial<AccountServiceDeps>): ManageResult {
  return manage(resolveDeps(overrides), actorId, targetId, role === 'admin' ? 'promote' : 'demote', directory => patchAccount(directory, targetId, { role }))
}

export function removeAccount(actorId: string, targetId: string, overrides?: Partial<AccountServiceDeps>): ManageResult {
  return manage(resolveDeps(overrides), actorId, targetId, 'remove', directory => ({
    ...directory,
    accounts: directory.accounts.filter(account => account.id !== targetId),
  }))
}

/** 开关登录页的自助注册。 */
export function setRegistrationOpen(actorId: string, open: boolean, overrides?: Partial<AccountServiceDeps>): ManageResult {
  const result: { message: string | null } = { message: null }
  resolveDeps(overrides).store.updateDirectory(current => {
    if (!isAdmin(findAccount(current, actorId))) {
      result.message = '只有管理员可以改这个设置。'
      return current
    }
    return current.settings.registrationOpen === open ? current : { ...current, settings: { ...current.settings, registrationOpen: open } }
  })
  return result.message ? { ok: false, message: result.message } : { ok: true }
}
