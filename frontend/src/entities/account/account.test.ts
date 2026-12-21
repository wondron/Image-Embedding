import { describe, expect, it, vi } from 'vitest'
import {
  ACCOUNTS_KEY, BUILTIN_ADMIN_ID, EMPTY_DIRECTORY, SESSION_KEY, builtinAdmin, findAccount, findByUsername,
  serializeDirectory, toDirectory, toSession, usernameKey, usesInitialPassword,
  type Account, type PasswordRecord,
} from './model'
import {
  ACCOUNT_LIMIT, SESSION_REMEMBER_MS, SESSION_TAB_MS, manageProblem, newSession, passwordProblem, passwordStrength,
  resolveSession, signedOutMessage, usernameProblem, usernameTaken,
} from './policy'
import {
  EMPTY_LOGIN_GUARD, LOGIN_FAILURE_WINDOW_MS, LOGIN_LOCK_MS, LOGIN_MAX_FAILURES, guardStatus, toLoginGuard, withFailure, withoutEntry,
} from './loginGuard'
import { hashPassword, samePassword, verifyPassword } from './password'
import { createAccountStore, type KeyValueStorage } from './store'
import {
  changePassword, createAccount, login, logout, register, removeAccount, resetPassword, setDisabled, setRegistrationOpen, setRole,
  type AccountServiceDeps,
} from './service'

const RECORD: PasswordRecord = { algorithm: 'pbkdf2-sha256', iterations: 3, salt: 'ab'.repeat(16), hash: 'cd'.repeat(32) }
const member = (patch: Partial<Account> = {}): Account => ({
  id: 'u1', username: '小王', role: 'member', password: RECORD, disabled: false, sessionEpoch: 0,
  createdAt: 100, lastLoginAt: null, passwordChangedAt: null, ...patch,
})

function memoryStorage(): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value) },
    removeItem: key => { data.delete(key) },
  }
}

/** 一个「标签页」：自己的 sessionStorage，可以和别的标签页共用 localStorage。 */
function setup(local = memoryStorage()) {
  const tab = memoryStorage()
  const store = createAccountStore({ local, session: tab })
  const clock = { now: 1_700_000_000_000 }
  let ids = 0
  const deps: AccountServiceDeps = {
    store,
    now: () => clock.now,
    newId: () => `id-${++ids}`,
    // 少量迭代：测试要的是流程，不是摘要的强度
    hash: password => hashPassword(password, 3),
    verify: verifyPassword,
  }
  return { local, tab, store, deps, clock }
}

describe('账户表的读法', () => {
  it('存储里什么都没有或读不懂时，只有内置管理员，可以注册', () => {
    for (const value of [null, undefined, 'x', 3, [], { accounts: 'no' }]) {
      expect(toDirectory(value)).toEqual(EMPTY_DIRECTORY)
    }
    expect(EMPTY_DIRECTORY.accounts).toEqual([builtinAdmin()])
    expect(usesInitialPassword(EMPTY_DIRECTORY.accounts[0])).toBe(true)
  })

  it('读不懂的条目丢掉，重复的 id 和重名的账号只留第一个，内置管理员排第一', () => {
    const directory = toDirectory({
      accounts: [
        member(),
        member({ id: 'u2', username: '小王' }),               // 重名
        member({ id: 'u3', username: 'Alice' }),
        member({ id: 'u4', username: 'ＡＬＩＣＥ' }),          // 全角、大小写不同，仍是同一个账号
        member({ id: 'u1', username: '另一个' }),             // id 重复
        member({ id: 'u5', username: 'Admin' }),              // 内置管理员的账号不能被占
        { id: 'u6', username: '没有密码' },                    // 普通账户没有摘要就登不上
        member({ id: 'u7', username: '坏摘要', password: { ...RECORD, hash: 'zz' } }),
        { id: '', username: '没有 id' },
        'not an object',
      ],
      settings: { registrationOpen: false },
    })
    expect(directory.accounts.map(account => account.id)).toEqual([BUILTIN_ADMIN_ID, 'u1', 'u3'])
    expect(directory.settings.registrationOpen).toBe(false)
  })

  it('内置管理员的账号、角色和启用状态是固定的；摘要坏了就回到初始密码', () => {
    const directory = toDirectory({
      accounts: [{ ...builtinAdmin(), username: 'root', role: 'member', disabled: true, password: { ...RECORD, iterations: 0 }, sessionEpoch: 4 }],
    })
    expect(directory.accounts).toEqual([{ ...builtinAdmin(), sessionEpoch: 4 }])
    const changed = toDirectory({ accounts: [{ ...builtinAdmin(), password: RECORD }] })
    expect(usesInitialPassword(changed.accounts[0])).toBe(false)
  })

  it('写出去的读得回来', () => {
    const directory = { accounts: [builtinAdmin(), member({ role: 'admin', lastLoginAt: 5, disabled: true })], settings: { registrationOpen: false } }
    expect(toDirectory(JSON.parse(serializeDirectory(directory)))).toEqual(directory)
  })

  it('按 id 和账号查找，账号不分大小写和全半角', () => {
    const directory = toDirectory({ accounts: [member({ username: 'Alice' })] })
    expect(findAccount(directory, 'u1')?.username).toBe('Alice')
    expect(findAccount(directory, 'nope')).toBeNull()
    expect(findByUsername(directory, ' ALICE ')?.id).toBe('u1')
    expect(findByUsername(directory, 'ａｌｉｃｅ')?.id).toBe('u1')
    expect(findByUsername(directory, 'ADMIN')?.id).toBe(BUILTIN_ADMIN_ID)
    expect(findByUsername(directory, '')).toBeNull()
    expect(usernameKey(' Ａdmin ')).toBe('admin')
  })

  it('登录缺字段或类型不对时读成 null', () => {
    expect(toSession({ accountId: 'u1', epoch: 0, issuedAt: 1, expiresAt: 2 })).toEqual({ accountId: 'u1', epoch: 0, issuedAt: 1, expiresAt: 2 })
    for (const value of [null, {}, { accountId: 'u1' }, { accountId: 'u1', epoch: '0', issuedAt: 1, expiresAt: 2 }, { accountId: '', epoch: 0, issuedAt: 1, expiresAt: 2 }]) {
      expect(toSession(value)).toBeNull()
    }
  })
})

describe('账号和密码的规则', () => {
  it('账号：2–20 个字符，中文、字母、数字、下划线', () => {
    for (const name of ['ab', '小王', 'wang_01', 'A'.repeat(20), '  alice  ', 'ａｂｃ']) expect(usernameProblem(name), name).toBeNull()
    expect(usernameProblem('')).toBe('请填写账号。')
    expect(usernameProblem('   ')).toBe('请填写账号。')
    expect(usernameProblem('a')).toContain('2–20')
    expect(usernameProblem('a'.repeat(21))).toContain('2–20')
    for (const name of ['a b', 'a-b', 'a@b.c', '小王!']) expect(usernameProblem(name), name).toContain('只能包含')
  })

  it('重名不分大小写；内置管理员的账号一直被占着', () => {
    const directory = toDirectory({ accounts: [member({ username: 'Alice' })] })
    expect(usernameTaken(directory, 'alice')).toBe(true)
    expect(usernameTaken(directory, 'ADMIN')).toBe(true)
    expect(usernameTaken(directory, 'bob')).toBe(false)
  })

  it('密码：6–64 位，不能全是空格，不能和账号相同', () => {
    expect(passwordProblem('123456')).toBeNull()
    expect(passwordProblem('密码密码密码')).toBeNull()
    expect(passwordProblem('')).toBe('请填写密码。')
    expect(passwordProblem('12345')).toBe('密码至少 6 位。')
    expect(passwordProblem('a'.repeat(65))).toBe('密码最长 64 位。')
    expect(passwordProblem('      ')).toBe('密码不能全是空格。')
    expect(passwordProblem('Alice01', 'alice01')).toBe('密码不能和账号相同。')
    expect(passwordProblem('alice012', 'alice01')).toBeNull()
  })

  it('强弱只是提示：常见的、太短的、单调的算弱', () => {
    expect(passwordStrength('')).toBe('none')
    for (const weak of ['123456', '12345678', 'aaaaaaaaaa', 'abcdefgh', 'password', 'Admin123', '87654321', 'kitchens']) {
      expect(passwordStrength(weak), weak).toBe('weak')
    }
    for (const fair of ['kitchen88', 'Tomato-9', 'longlowercaseonly']) expect(passwordStrength(fair), fair).toBe('fair')
    for (const strong of ['Tomato-Basil9', 'green.tea.2026', '西红柿炒蛋Tomato1']) expect(passwordStrength(strong), strong).toBe('strong')
  })
})

describe('一次登录还算不算数', () => {
  const directory = toDirectory({ accounts: [member({ sessionEpoch: 2 })] })
  const session = { accountId: 'u1', epoch: 2, issuedAt: 1000, expiresAt: 5000 }

  it('账户在、没停用、没改过密码、没过期才算登录着', () => {
    expect(resolveSession(directory, session, 4999)).toMatchObject({ state: 'signed-in', account: { id: 'u1' } })
    expect(resolveSession(directory, null, 4999)).toEqual({ state: 'signed-out', reason: 'none' })
    expect(resolveSession(directory, session, 5000)).toEqual({ state: 'signed-out', reason: 'expired' })
    expect(resolveSession(directory, { ...session, epoch: 1 }, 4999)).toEqual({ state: 'signed-out', reason: 'revoked' })
    // 比账户新的是刚发的：改密码时先写登录、再写账户表，别的标签页中间会看到这一下
    expect(resolveSession(directory, { ...session, epoch: 3 }, 4999).state).toBe('signed-in')
    expect(resolveSession(directory, { ...session, accountId: 'gone' }, 4999)).toEqual({ state: 'signed-out', reason: 'removed' })
    const disabled = toDirectory({ accounts: [member({ sessionEpoch: 2, disabled: true })] })
    expect(resolveSession(disabled, session, 4999)).toEqual({ state: 'signed-out', reason: 'disabled' })
  })

  it('存储里没有账户表时，内置管理员的登录照样算数', () => {
    const builtin = newSession(builtinAdmin(), 1000, true)
    expect(builtin).toEqual({ accountId: BUILTIN_ADMIN_ID, epoch: 0, issuedAt: 1000, expiresAt: 1000 + SESSION_REMEMBER_MS })
    expect(resolveSession(EMPTY_DIRECTORY, builtin, 2000).state).toBe('signed-in')
    expect(newSession(builtinAdmin(), 1000, false).expiresAt).toBe(1000 + SESSION_TAB_MS)
  })

  it('回到登录页时说明原因；没登录过时不说', () => {
    expect(signedOutMessage('none')).toBeNull()
    expect(signedOutMessage('expired')).toContain('过期')
    expect(signedOutMessage('revoked')).toContain('密码')
    expect(signedOutMessage('disabled')).toContain('停用')
    expect(signedOutMessage('removed')).toContain('删除')
  })
})

describe('管理员能对哪个账户做什么', () => {
  const admin = builtinAdmin()
  const second = member({ id: 'a2', username: '老李', role: 'admin' })
  const target = member()

  it('只有没停用的管理员能管理账号', () => {
    expect(manageProblem(target, second, 'disable')).toBe('只有管理员可以管理账号。')
    expect(manageProblem(null, target, 'disable')).toBe('只有管理员可以管理账号。')
    expect(manageProblem({ ...second, disabled: true }, target, 'disable')).toBe('只有管理员可以管理账号。')
    for (const action of ['reset-password', 'disable', 'promote', 'remove'] as const) expect(manageProblem(admin, target, action), action).toBeNull()
  })

  it('内置管理员不能被停用、删除、降级或重置密码', () => {
    for (const action of ['reset-password', 'disable', 'demote', 'remove'] as const) expect(manageProblem(second, admin, action), action).toContain('内置管理员')
  })

  it('不能停用、删除、降级自己，改自己的密码走「修改密码」', () => {
    expect(manageProblem(second, second, 'disable')).toContain('自己')
    expect(manageProblem(second, second, 'remove')).toContain('自己')
    expect(manageProblem(second, second, 'demote')).toContain('自己')
    expect(manageProblem(second, second, 'reset-password')).toContain('修改密码')
  })

  it('已经是那个状态的不用再做', () => {
    expect(manageProblem(admin, target, 'enable')).toBe('这个账号没有停用。')
    expect(manageProblem(admin, { ...target, disabled: true }, 'disable')).toBe('这个账号已经停用了。')
    expect(manageProblem(admin, { ...target, disabled: true }, 'enable')).toBeNull()
    expect(manageProblem(admin, target, 'demote')).toBe('这个账号不是管理员。')
    expect(manageProblem(admin, second, 'promote')).toBe('这个账号已经是管理员。')
    expect(manageProblem(admin, second, 'demote')).toBeNull()
  })
})

describe('登录失败的限制', () => {
  const start = 1_000_000

  it('输错 5 次暂停 1 分钟，到点后重新数', () => {
    let guard = EMPTY_LOGIN_GUARD
    expect(guardStatus(guard, 'alice', start)).toEqual({ lockedFor: 0, remaining: LOGIN_MAX_FAILURES })
    for (let attempt = 1; attempt < LOGIN_MAX_FAILURES; attempt++) {
      guard = withFailure(guard, 'alice', start + attempt)
      expect(guardStatus(guard, 'alice', start + attempt)).toEqual({ lockedFor: 0, remaining: LOGIN_MAX_FAILURES - attempt })
    }
    guard = withFailure(guard, 'alice', start + 10)
    expect(guardStatus(guard, 'alice', start + 10)).toEqual({ lockedFor: LOGIN_LOCK_MS, remaining: 0 })
    expect(guardStatus(guard, 'alice', start + 10 + LOGIN_LOCK_MS - 1).lockedFor).toBe(1)
    // 别的账号不受影响
    expect(guardStatus(guard, 'bob', start + 10).lockedFor).toBe(0)
    // 暂停期间不重新计数
    expect(withFailure(guard, 'alice', start + 20)).toBe(guard)
    const after = start + 10 + LOGIN_LOCK_MS
    expect(guardStatus(guard, 'alice', after)).toEqual({ lockedFor: 0, remaining: LOGIN_MAX_FAILURES })
    expect(guardStatus(withFailure(guard, 'alice', after), 'alice', after).remaining).toBe(LOGIN_MAX_FAILURES - 1)
  })

  it('隔了 15 分钟，之前输错的不再算；登录成功后清掉记录', () => {
    const guard = withFailure(withFailure(EMPTY_LOGIN_GUARD, 'alice', start), 'alice', start + 1)
    expect(guardStatus(guard, 'alice', start + 2).remaining).toBe(3)
    expect(guardStatus(guard, 'alice', start + 1 + LOGIN_FAILURE_WINDOW_MS).remaining).toBe(LOGIN_MAX_FAILURES)
    expect(guardStatus(withFailure(guard, 'alice', start + 1 + LOGIN_FAILURE_WINDOW_MS), 'alice', start + 1 + LOGIN_FAILURE_WINDOW_MS).remaining).toBe(LOGIN_MAX_FAILURES - 1)
    expect(withoutEntry(guard, 'alice')).toEqual({})
    expect(withoutEntry(guard, 'bob')).toBe(guard)
  })

  it('过期的记录顺手清掉，最多记 50 个账号', () => {
    let guard = withFailure(EMPTY_LOGIN_GUARD, 'old', start)
    for (let index = 0; index < 60; index++) guard = withFailure(guard, `name-${index}`, start + LOGIN_FAILURE_WINDOW_MS + index)
    expect(Object.keys(guard)).toHaveLength(50)
    expect(guard.old).toBeUndefined()
    expect(guard['name-59']).toBeDefined()
    expect(guard['name-0']).toBeUndefined()
  })

  it('存储里读不懂的记录丢掉', () => {
    expect(toLoginGuard(null)).toEqual({})
    expect(toLoginGuard({ a: { failures: 2, lastFailureAt: 5, lockedUntil: 0 }, b: { failures: 'x' }, c: 4, d: { failures: -1, lastFailureAt: 5, lockedUntil: 0 } }))
      .toEqual({ a: { failures: 2, lastFailureAt: 5, lockedUntil: 0 } })
  })
})

describe('登录失败的限制：特殊的账号名', () => {
  it('账号叫 __proto__、constructor、toString 也照常计数，存进存储再读回来还在', () => {
    for (const key of ['__proto__', 'constructor', 'tostring']) {
      let guard = EMPTY_LOGIN_GUARD
      expect(guardStatus(guard, key, 1000), key).toEqual({ lockedFor: 0, remaining: LOGIN_MAX_FAILURES })
      guard = withFailure(guard, key, 1000)
      expect(guardStatus(guard, key, 1000), key).toEqual({ lockedFor: 0, remaining: LOGIN_MAX_FAILURES - 1 })
      for (let count = 1; count < LOGIN_MAX_FAILURES; count++) guard = withFailure(guard, key, 1000)
      expect(guardStatus(guard, key, 1000).lockedFor, key).toBe(LOGIN_LOCK_MS)
      const restored = toLoginGuard(JSON.parse(JSON.stringify(guard)))
      expect(guardStatus(restored, key, 1000).lockedFor, key).toBe(LOGIN_LOCK_MS)
      // 别的账号不受它影响
      expect(guardStatus(restored, 'admin', 1000).lockedFor, key).toBe(0)
      expect(Object.keys(withoutEntry(restored, key)), key).toEqual([])
    }
  })
})

describe('密码的保存和核对', () => {
  it('存的是加盐的摘要：同一个密码两次的摘要不同，都能核对上', async () => {
    const first = await hashPassword('Tomato-9', 5)
    const second = await hashPassword('Tomato-9', 5)
    expect(first).toMatchObject({ algorithm: 'pbkdf2-sha256', iterations: 5 })
    expect(first.salt).toMatch(/^[0-9a-f]{32}$/)
    expect(first.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(first.hash).not.toBe(second.hash)
    expect(JSON.stringify(first)).not.toContain('Tomato')
    expect(await verifyPassword('Tomato-9', first)).toBe(true)
    expect(await verifyPassword('Tomato-9', second)).toBe(true)
    expect(await verifyPassword('tomato-9', first)).toBe(false)
    expect(await verifyPassword('', first)).toBe(false)
  })

  it('全角输入的密码和半角的是同一个', async () => {
    const record = await hashPassword('abc123', 5)
    expect(await verifyPassword('ａｂｃ１２３', record)).toBe(true)
    expect(samePassword('ａｂｃ１２３', 'abc123')).toBe(true)
    expect(samePassword('abc123', 'abc124')).toBe(false)
  })

  it('读不懂的摘要一律核对不上', async () => {
    const record = await hashPassword('abc123', 5)
    expect(await verifyPassword('abc123', { ...record, salt: 'xyz' })).toBe(false)
    expect(await verifyPassword('abc123', { ...record, hash: '' })).toBe(false)
    expect(await verifyPassword('abc123', { ...record, iterations: 0 })).toBe(false)
    expect(await verifyPassword('abc123', { ...record, iterations: 5_000_000 })).toBe(false)
  })
})

describe('存放处', () => {
  it('没变化时账户表是同一个对象；写入后通知订阅者', () => {
    const { store, local } = setup()
    const listener = vi.fn()
    store.subscribe(listener)
    expect(store.directory()).toBe(EMPTY_DIRECTORY)
    expect(store.directory()).toBe(store.directory())

    expect(store.updateDirectory(current => current)).toBe(EMPTY_DIRECTORY)
    expect(listener).not.toHaveBeenCalled()
    expect(local.data.has(ACCOUNTS_KEY)).toBe(false)

    const next = store.updateDirectory(current => ({ ...current, accounts: [...current.accounts, member()] }))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(next.accounts.map(account => account.id)).toEqual([BUILTIN_ADMIN_ID, 'u1'])
    expect(store.directory()).toBe(next)
    expect(toDirectory(JSON.parse(local.data.get(ACCOUNTS_KEY)!))).toEqual(next)
  })

  it('别的标签页改了以后，refresh 才看到；内容没变时不通知', () => {
    const first = setup()
    const second = setup(first.local)
    const listener = vi.fn()
    second.store.subscribe(listener)
    first.store.updateDirectory(current => ({ ...current, accounts: [...current.accounts, member()] }))
    expect(second.store.directory().accounts).toHaveLength(1)
    second.store.refresh()
    expect(second.store.directory().accounts).toHaveLength(2)
    expect(listener).toHaveBeenCalledTimes(1)
    second.store.refresh()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('读、改、写用的是存储里最新的内容', () => {
    const first = setup()
    const second = setup(first.local)
    first.store.updateDirectory(current => ({ ...current, accounts: [...current.accounts, member()] }))
    const merged = second.store.updateDirectory(current => ({ ...current, accounts: [...current.accounts, member({ id: 'u2', username: '小张' })] }))
    expect(merged.accounts.map(account => account.id)).toEqual([BUILTIN_ADMIN_ID, 'u1', 'u2'])
  })

  it('保持登录写在 localStorage，否则写在这个标签页的 sessionStorage', () => {
    const { store, local, tab } = setup()
    const session = newSession(builtinAdmin(), 1000, true)
    store.startSession(session, true)
    expect(store.session()).toEqual(session)
    expect(store.sessionPersistent()).toBe(true)
    expect(local.data.has(SESSION_KEY)).toBe(true)
    expect(tab.data.has(SESSION_KEY)).toBe(false)

    // 这个标签页单独登录：用自己的那份，「保持登录」的那份是别的标签页在用，不动
    const own = newSession(member(), 2000, false)
    store.startSession(own, false)
    expect(store.session()).toEqual(own)
    expect(store.sessionPersistent()).toBe(false)
    expect(JSON.parse(local.data.get(SESSION_KEY)!)).toEqual(session)
    expect(JSON.parse(tab.data.get(SESSION_KEY)!)).toEqual(own)

    // 再勾上保持登录：自己的那份去掉，不然会把新的挡住
    store.startSession(own, true)
    expect(store.sessionPersistent()).toBe(true)
    expect(JSON.parse(local.data.get(SESSION_KEY)!)).toEqual(own)
    expect(tab.data.has(SESSION_KEY)).toBe(false)
  })

  it('换一份保持登录是直接覆盖：共用它的标签页不会有一下子读到没登录', () => {
    const local = memoryStorage()
    const first = setup(local)
    const second = setup(local)
    first.store.startSession(newSession(builtinAdmin(), 1000, true), true)
    const seen: boolean[] = []
    const write = local.setItem
    const remove = local.removeItem
    const look = () => {
      second.store.refresh()
      seen.push(second.store.session() !== null)
    }
    local.setItem = (key, value) => { write(key, value); look() }
    local.removeItem = key => { remove(key); look() }
    first.store.startSession(newSession(builtinAdmin(), 2000, true), true)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen).not.toContain(false)
    expect(second.store.session()?.issuedAt).toBe(2000)
  })

  it('退出登录去掉两处的登录；登录失效时只去掉正在用的那一份', () => {
    const { store, local, tab } = setup()
    const kept = newSession(builtinAdmin(), 1000, true)
    const own = newSession(member(), 2000, false)
    store.startSession(kept, true)
    store.startSession(own, false)
    const listener = vi.fn()
    store.subscribe(listener)

    store.endSession('current')
    expect(tab.data.has(SESSION_KEY)).toBe(false)
    // 回到「保持登录」的那一份
    expect(store.session()).toEqual(kept)
    expect(store.sessionPersistent()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)

    store.startSession(own, false)
    listener.mockClear()
    store.endSession()
    expect(store.session()).toBeNull()
    expect(local.data.has(SESSION_KEY)).toBe(false)
    expect(tab.data.has(SESSION_KEY)).toBe(false)
    expect(listener).toHaveBeenCalledTimes(1)
    store.endSession()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('batch 里的几处改动只通知一次，没有改动就不通知', () => {
    const { store } = setup()
    const listener = vi.fn()
    store.subscribe(listener)
    expect(store.batch(() => {
      store.updateDirectory(current => ({ ...current, accounts: [...current.accounts, member()] }))
      store.startSession(newSession(member(), 1000, true), true)
      expect(listener).not.toHaveBeenCalled()
      return 'done'
    })).toBe('done')
    expect(listener).toHaveBeenCalledTimes(1)
    store.batch(() => store.updateDirectory(current => current))
    expect(listener).toHaveBeenCalledTimes(1)
    // 里面抛错也照样把已经做的改动通知出去
    expect(() => store.batch(() => {
      store.endSession()
      throw new Error('半路出错')
    })).toThrow('半路出错')
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('存储用不了时记在内存里，登录和账户照常可用', () => {
    const broken: KeyValueStorage = {
      getItem: () => { throw new Error('SecurityError') },
      setItem: () => { throw new Error('QuotaExceededError') },
      removeItem: () => { throw new Error('SecurityError') },
    }
    for (const storages of [{ local: broken, session: broken }, { local: null, session: null }]) {
      const store = createAccountStore(storages)
      expect(store.directory()).toBe(EMPTY_DIRECTORY)
      store.updateDirectory(current => ({ ...current, accounts: [...current.accounts, member()] }))
      expect(store.directory().accounts).toHaveLength(2)
      store.startSession(newSession(member(), 1000, true), true)
      expect(store.session()?.accountId).toBe('u1')
      store.endSession()
      expect(store.session()).toBeNull()
    }
  })

  it('存储里的内容被改坏了，就当它没有', () => {
    const local = memoryStorage()
    local.data.set(ACCOUNTS_KEY, '{not json')
    local.data.set(SESSION_KEY, '[]')
    const store = createAccountStore({ local, session: memoryStorage() })
    expect(store.directory()).toEqual(EMPTY_DIRECTORY)
    expect(store.session()).toBeNull()
  })
})

describe('登录', () => {
  it('内置管理员用初始密码 admin / 123456 登录，账号不分大小写', async () => {
    const { deps, store, clock } = setup()
    const outcome = await login({ username: ' Admin ', password: '123456', remember: true }, deps)
    expect(outcome).toMatchObject({ ok: true, account: { id: BUILTIN_ADMIN_ID, lastLoginAt: clock.now } })
    expect(store.session()).toEqual({ accountId: BUILTIN_ADMIN_ID, epoch: 0, issuedAt: clock.now, expiresAt: clock.now + SESSION_REMEMBER_MS })
    expect(store.sessionPersistent()).toBe(true)
    expect(resolveSession(store.directory(), store.session(), clock.now).state).toBe('signed-in')
    // 还是初始密码：存储里没有它的摘要
    expect(usesInitialPassword(store.directory().accounts[0])).toBe(true)
  })

  it('不勾保持登录时，登录只在这个标签页，12 小时到期', async () => {
    const { deps, store, tab, local, clock } = setup()
    await login({ username: 'admin', password: '123456', remember: false }, deps)
    expect(store.sessionPersistent()).toBe(false)
    expect(tab.data.has(SESSION_KEY)).toBe(true)
    expect(local.data.has(SESSION_KEY)).toBe(false)
    expect(store.session()?.expiresAt).toBe(clock.now + SESSION_TAB_MS)
    expect(resolveSession(store.directory(), store.session(), clock.now + SESSION_TAB_MS)).toEqual({ state: 'signed-out', reason: 'expired' })
  })

  it('账号不存在和密码不对是同一个回答，并且都算一次摘要', async () => {
    const { deps, store } = setup()
    const verify = vi.fn(deps.verify)
    const wrongPassword = await login({ username: 'admin', password: 'nope', remember: true }, { ...deps, verify })
    const wrongName = await login({ username: 'nobody', password: '123456', remember: true }, { ...deps, verify })
    expect(wrongPassword).toEqual({ ok: false, reason: 'invalid', remaining: LOGIN_MAX_FAILURES - 1 })
    expect(wrongName).toEqual({ ok: false, reason: 'invalid', remaining: LOGIN_MAX_FAILURES - 1 })
    expect(verify).toHaveBeenCalledTimes(1)  // 不存在的账号；内置管理员的初始密码直接比较
    expect(store.session()).toBeNull()
  })

  it('连续输错 5 次后暂停 1 分钟，期间密码对也不行；到点后可以登录，记录清掉', async () => {
    const { deps, store, clock } = setup()
    for (let attempt = 1; attempt < LOGIN_MAX_FAILURES; attempt++) {
      expect(await login({ username: 'admin', password: 'wrong', remember: true }, deps))
        .toEqual({ ok: false, reason: 'invalid', remaining: LOGIN_MAX_FAILURES - attempt })
    }
    expect(await login({ username: 'admin', password: 'wrong', remember: true }, deps)).toEqual({ ok: false, reason: 'locked', retryAfterMs: LOGIN_LOCK_MS })
    clock.now += 1000
    expect(await login({ username: 'ADMIN', password: '123456', remember: true }, deps)).toEqual({ ok: false, reason: 'locked', retryAfterMs: LOGIN_LOCK_MS - 1000 })
    expect(store.session()).toBeNull()
    clock.now += LOGIN_LOCK_MS
    expect((await login({ username: 'admin', password: '123456', remember: true }, deps)).ok).toBe(true)
    expect(store.loginGuard()).toEqual({})
  })

  it('退出后没有登录', async () => {
    const { deps, store } = setup()
    await login({ username: 'admin', password: '123456', remember: true }, deps)
    logout(deps)
    expect(store.session()).toBeNull()
  })
})

describe('注册', () => {
  const input = { username: '小王', password: 'Tomato-9', confirm: 'Tomato-9', remember: true }

  it('建一个成员账号并随即登录；存储里没有密码原文', async () => {
    const { deps, store, local, clock } = setup()
    const outcome = await register(input, deps)
    expect(outcome).toMatchObject({ ok: true, account: { id: 'id-1', username: '小王', role: 'member', disabled: false, createdAt: clock.now, lastLoginAt: clock.now } })
    expect(store.directory().accounts.map(account => account.username)).toEqual(['admin', '小王'])
    expect(store.session()?.accountId).toBe('id-1')
    expect(local.data.get(ACCOUNTS_KEY)).not.toContain('Tomato')
    logout(deps)
    expect((await login({ username: '小王', password: 'Tomato-9', remember: false }, deps)).ok).toBe(true)
    expect(await login({ username: '小王', password: 'tomato-9', remember: false }, deps)).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('每个字段的问题一起说清楚，什么都不写入', async () => {
    const { deps, store } = setup()
    expect(await register({ username: 'a', password: '123', confirm: '', remember: true }, deps)).toEqual({
      ok: false,
      errors: { username: '账号长度需为 2–20 个字符。', password: '密码至少 6 位。', confirm: '请再输入一次密码。' },
    })
    expect(await register({ ...input, confirm: 'Tomato-8' }, deps)).toEqual({ ok: false, errors: { confirm: '两次输入的密码不一致。' } })
    expect(await register({ ...input, username: 'Admin' }, deps)).toEqual({ ok: false, errors: { username: '这个账号已经有人用了，换一个试试。' } })
    expect(await register({ ...input, username: 'tomato9', password: 'Tomato9', confirm: 'Tomato9' }, deps)).toEqual({ ok: false, errors: { password: '密码不能和账号相同。' } })
    expect(store.directory()).toBe(EMPTY_DIRECTORY)
    expect(store.session()).toBeNull()
  })

  it('重名不分大小写和全半角', async () => {
    const { deps } = setup()
    expect((await register({ ...input, username: 'Alice' }, deps)).ok).toBe(true)
    expect(await register({ ...input, username: 'ａｌｉｃｅ' }, deps)).toMatchObject({ ok: false, errors: { username: expect.stringContaining('已经有人用了') } })
  })

  it('管理员关掉自助注册后不能注册，管理员仍可以新建账号', async () => {
    const { deps, store } = setup()
    expect(setRegistrationOpen(BUILTIN_ADMIN_ID, false, deps)).toEqual({ ok: true })
    expect(await register(input, deps)).toEqual({ ok: false, errors: { form: '管理员已关闭自助注册，请联系管理员开通账号。' } })
    const created = await createAccount(BUILTIN_ADMIN_ID, { username: '小王', password: 'Tomato-9', role: 'member' }, deps)
    expect(created).toMatchObject({ ok: true, account: { username: '小王', role: 'member', lastLoginAt: null } })
    // 建账号的人仍是原来的登录状态（这里没有登录）
    expect(store.session()).toBeNull()
    expect(setRegistrationOpen('id-1', true, deps)).toEqual({ ok: false, message: '只有管理员可以改这个设置。' })
    expect(await createAccount('id-1', { username: '小张', password: 'Tomato-9', role: 'admin' }, deps)).toEqual({ ok: false, errors: { form: '只有管理员可以新建账号。' } })
  })

  it('算摘要期间别的标签页抢先注册了同名账号：后到的不成功', async () => {
    const first = setup()
    const second = setup(first.local)
    const slowHash: AccountServiceDeps['hash'] = async password => {
      // 那个标签页不勾保持登录：它的登录只在它自己那里
      await register({ ...input, remember: false }, second.deps)
      return hashPassword(password, 3)
    }
    const outcome = await register(input, { ...first.deps, hash: slowHash })
    expect(outcome).toMatchObject({ ok: false, errors: { username: expect.stringContaining('已经有人用了') } })
    expect(first.store.directory().accounts.filter(account => account.username === '小王')).toHaveLength(1)
    expect(first.store.session()).toBeNull()
  })

  it('账号数到上限后不能再加', async () => {
    const { deps, store } = setup()
    store.updateDirectory(current => ({
      ...current,
      accounts: [...current.accounts, ...Array.from({ length: ACCOUNT_LIMIT - 1 }, (_, index) => member({ id: `m${index}`, username: `user_${index}` }))],
    }))
    expect(store.directory().accounts).toHaveLength(ACCOUNT_LIMIT)
    expect(await register(input, deps)).toMatchObject({ ok: false, errors: { form: expect.stringContaining('200 个') } })
  })
})

describe('改密码', () => {
  it('内置管理员改掉初始密码：旧密码登不上，新密码可以，这个标签页接着登录着', async () => {
    const { deps, store, clock } = setup()
    await login({ username: 'admin', password: '123456', remember: true }, deps)
    const before = store.session()!
    clock.now += 5000
    expect(await changePassword(BUILTIN_ADMIN_ID, { current: '123456', next: 'Tomato-Basil9', confirm: 'Tomato-Basil9' }, deps)).toEqual({ ok: true })
    const admin = store.directory().accounts[0]
    expect(usesInitialPassword(admin)).toBe(false)
    expect(admin).toMatchObject({ sessionEpoch: 1, passwordChangedAt: clock.now })
    // 同一次登录，换成新的纪元：到期时间不变
    expect(store.session()).toEqual({ ...before, epoch: 1 })
    expect(store.sessionPersistent()).toBe(true)
    expect(resolveSession(store.directory(), store.session(), clock.now).state).toBe('signed-in')
    logout(deps)
    expect(await login({ username: 'admin', password: '123456', remember: true }, deps)).toMatchObject({ ok: false, reason: 'invalid' })
    expect((await login({ username: 'admin', password: 'Tomato-Basil9', remember: true }, deps)).ok).toBe(true)
  })

  it('共用这份保持登录的标签页，改密码的整个过程里一直登录着', async () => {
    const local = memoryStorage()
    const first = setup(local)
    const second = setup(local)
    await login({ username: 'admin', password: '123456', remember: true }, first.deps)
    // 第二个标签页一处一处地收到改动：每写一次存储就看一眼
    const seen: string[] = []
    const write = local.setItem
    const remove = local.removeItem
    const look = () => {
      second.store.refresh()
      const status = resolveSession(second.store.directory(), second.store.session(), second.clock.now)
      seen.push(status.state === 'signed-in' ? 'signed-in' : status.reason)
    }
    local.setItem = (key, value) => { write(key, value); look() }
    local.removeItem = key => { remove(key); look() }
    const listener = vi.fn()
    first.store.subscribe(listener)
    expect(await changePassword(BUILTIN_ADMIN_ID, { current: '123456', next: 'Tomato-Basil9', confirm: 'Tomato-Basil9' }, first.deps)).toEqual({ ok: true })
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(new Set(seen)).toEqual(new Set(['signed-in']))
    expect(second.store.session()).toEqual(first.store.session())
    // 做这件事的标签页自己也只收到一次通知
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('别的标签页用旧密码登录着的，改完就不算数了', async () => {
    const first = setup()
    const second = setup(first.local)
    await login({ username: 'admin', password: '123456', remember: false }, first.deps)
    await login({ username: 'admin', password: '123456', remember: false }, second.deps)
    await changePassword(BUILTIN_ADMIN_ID, { current: '123456', next: 'Tomato-Basil9', confirm: 'Tomato-Basil9' }, first.deps)
    second.store.refresh()
    expect(resolveSession(second.store.directory(), second.store.session(), second.clock.now)).toEqual({ state: 'signed-out', reason: 'revoked' })
    expect(resolveSession(first.store.directory(), first.store.session(), first.clock.now).state).toBe('signed-in')
  })

  it('当前密码不对、新密码不合规、和当前相同、两次不一致都说清楚，不改任何东西', async () => {
    const { deps, store } = setup()
    await register({ username: '小王', password: 'Tomato-9', confirm: 'Tomato-9', remember: true }, deps)
    const before = store.directory()
    expect(await changePassword('id-1', { current: 'wrong', next: 'Basil-2026', confirm: 'Basil-2026' }, deps)).toEqual({ ok: false, errors: { current: '当前密码不对。' } })
    expect(await changePassword('id-1', { current: '', next: '123', confirm: '' }, deps)).toEqual({
      ok: false,
      errors: { current: '请填写当前密码。', next: '密码至少 6 位。', confirm: '请再输入一次新密码。' },
    })
    expect(await changePassword('id-1', { current: 'Tomato-9', next: 'Tomato-9', confirm: 'Tomato-9' }, deps)).toEqual({ ok: false, errors: { next: '新密码不能和当前密码相同。' } })
    expect(await changePassword('id-1', { current: 'Tomato-9', next: 'Basil-2026', confirm: 'Basil-2027' }, deps)).toEqual({ ok: false, errors: { confirm: '两次输入的新密码不一致。' } })
    expect(await changePassword('id-1', { current: 'Tomato-9', next: '小王', confirm: '小王' }, deps)).toMatchObject({ ok: false, errors: { next: '密码至少 6 位。' } })
    expect(await changePassword('gone', { current: 'a', next: 'Basil-2026', confirm: 'Basil-2026' }, deps)).toMatchObject({ ok: false, errors: { form: expect.any(String) } })
    expect(store.directory()).toBe(before)
  })
})

describe('管理员的操作', () => {
  async function withMember() {
    const context = setup()
    await register({ username: '小王', password: 'Tomato-9', confirm: 'Tomato-9', remember: true }, context.deps)
    return context
  }

  it('重置密码：那个账户此前的登录不算数了，用新密码登录', async () => {
    const { deps, store, clock } = await withMember()
    expect(await resetPassword(BUILTIN_ADMIN_ID, 'id-1', 'Basil-2026', deps)).toEqual({ ok: true })
    expect(resolveSession(store.directory(), store.session(), clock.now)).toEqual({ state: 'signed-out', reason: 'revoked' })
    expect(await login({ username: '小王', password: 'Tomato-9', remember: true }, deps)).toMatchObject({ ok: false, reason: 'invalid' })
    expect((await login({ username: '小王', password: 'Basil-2026', remember: true }, deps)).ok).toBe(true)
  })

  it('重置密码要合规，而且成员不能重置别人的、没人能重置内置管理员的', async () => {
    const { deps } = await withMember()
    expect(await resetPassword(BUILTIN_ADMIN_ID, 'id-1', '123', deps)).toEqual({ ok: false, errors: { password: '密码至少 6 位。' } })
    expect(await resetPassword('id-1', BUILTIN_ADMIN_ID, 'Basil-2026', deps)).toEqual({ ok: false, errors: { form: '只有管理员可以管理账号。' } })
    expect(setRole(BUILTIN_ADMIN_ID, 'id-1', 'admin', deps)).toEqual({ ok: true })
    expect(await resetPassword('id-1', BUILTIN_ADMIN_ID, 'Basil-2026', deps)).toMatchObject({ ok: false, errors: { form: expect.stringContaining('内置管理员') } })
    expect(await resetPassword(BUILTIN_ADMIN_ID, 'gone', 'Basil-2026', deps)).toEqual({ ok: false, errors: { form: '这个账号已经不存在了。' } })
  })

  it('停用：已登录的马上不算数，密码对也登不上；重新启用后旧的登录不回来', async () => {
    const { deps, store, clock } = await withMember()
    const session = store.session()
    expect(setDisabled(BUILTIN_ADMIN_ID, 'id-1', true, deps)).toEqual({ ok: true })
    expect(resolveSession(store.directory(), session, clock.now)).toEqual({ state: 'signed-out', reason: 'disabled' })
    expect(await login({ username: '小王', password: 'Tomato-9', remember: true }, deps)).toEqual({ ok: false, reason: 'disabled' })
    expect(findAccount(store.directory(), 'id-1')?.lastLoginAt).toBe(clock.now)  // 被拒的这次不算登录
    expect(setDisabled(BUILTIN_ADMIN_ID, 'id-1', true, deps)).toEqual({ ok: false, message: '这个账号已经停用了。' })

    expect(setDisabled(BUILTIN_ADMIN_ID, 'id-1', false, deps)).toEqual({ ok: true })
    expect(resolveSession(store.directory(), session, clock.now)).toEqual({ state: 'signed-out', reason: 'revoked' })
    expect((await login({ username: '小王', password: 'Tomato-9', remember: true }, deps)).ok).toBe(true)
  })

  it('设为管理员、取消管理员、删除', async () => {
    const { deps, store, clock } = await withMember()
    expect(setRole('id-1', BUILTIN_ADMIN_ID, 'member', deps)).toEqual({ ok: false, message: '只有管理员可以管理账号。' })
    expect(setRole(BUILTIN_ADMIN_ID, 'id-1', 'admin', deps)).toEqual({ ok: true })
    expect(findAccount(store.directory(), 'id-1')?.role).toBe('admin')
    // 新管理员也动不了内置管理员和自己
    expect(setRole('id-1', BUILTIN_ADMIN_ID, 'member', deps)).toEqual({ ok: false, message: '内置管理员一直是管理员。' })
    expect(setDisabled('id-1', BUILTIN_ADMIN_ID, true, deps)).toEqual({ ok: false, message: '内置管理员不能停用。' })
    expect(removeAccount('id-1', BUILTIN_ADMIN_ID, deps)).toEqual({ ok: false, message: '内置管理员不能删除。' })
    expect(removeAccount('id-1', 'id-1', deps)).toEqual({ ok: false, message: '不能删除自己正在用的账号。' })
    expect(setRole(BUILTIN_ADMIN_ID, 'id-1', 'member', deps)).toEqual({ ok: true })

    expect(removeAccount(BUILTIN_ADMIN_ID, 'id-1', deps)).toEqual({ ok: true })
    expect(store.directory().accounts.map(account => account.id)).toEqual([BUILTIN_ADMIN_ID])
    expect(resolveSession(store.directory(), store.session(), clock.now)).toEqual({ state: 'signed-out', reason: 'removed' })
    expect(removeAccount(BUILTIN_ADMIN_ID, 'id-1', deps)).toEqual({ ok: false, message: '这个账号已经不存在了。' })
    expect(await login({ username: '小王', password: 'Tomato-9', remember: true }, deps)).toMatchObject({ ok: false, reason: 'invalid' })
  })
})
