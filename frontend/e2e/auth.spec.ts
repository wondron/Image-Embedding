import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { ACCOUNTS_KEY, SIGNED_OUT, signedInState } from './auth'
import { expectToast } from './notice'

// 登录、注册、账号管理。接口全部在下面模拟，不会请求真实后端。
const SCENES = [{ id: 1, code: 'general', name: '通用', description: null, include_all: true, outputs_heating: false, is_active: true, created_at: null, member_count: 0, labels: [], rules: [] }]

/** 空图库的接口；返回页面请求过的接口路径。 */
async function mockApi(target: Page | BrowserContext) {
  const calls: string[] = []
  await target.route(url => url.pathname.startsWith('/api/'), route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    calls.push(path)
    if (path === '/api/ping') return route.fulfill({ json: { ok: true, max_image_bytes: 15 * 1024 * 1024 } })
    if (path === '/api/enums') return route.fulfill({ json: { ok: true, enums: [] } })
    if (path === '/api/categories') return route.fulfill({ json: { ok: true, categories: [], heating_groups: [], root_codes: [] } })
    if (path === '/api/scenes') return route.fulfill({ json: { ok: true, scenes: SCENES, default_scene: 'general' } })
    if (path === '/api/images') return route.fulfill({ json: { ok: true, trace_id: 't', scene: 'general', page: 1, page_size: Number(url.searchParams.get('page_size')) || 24, total: 0, items: [] } })
    return route.abort('blockedbyclient')
  })
  return calls
}

const loginHeading = (page: Page) => page.getByRole('heading', { level: 1, name: '登录', exact: true })
const pageHeading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name, exact: true })
const mainNav = (page: Page) => page.getByRole('navigation', { name: '主导航' })
const userMenu = (page: Page, username: string) => page.getByRole('button', { name: `账号菜单：${username}`, exact: true })

async function signIn(page: Page, username = 'admin', password = '123456', { remember = true } = {}) {
  await page.getByLabel('账号', { exact: true }).fill(username)
  await page.getByLabel('密码', { exact: true }).fill(password)
  if (!remember) await page.getByRole('checkbox', { name: /保持登录/ }).uncheck()
  await page.getByRole('button', { name: '登录', exact: true }).click()
}

async function signOut(page: Page, username: string) {
  await userMenu(page, username).click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  await page.getByRole('dialog', { name: '退出登录' }).getByRole('button', { name: '退出登录' }).click()
  await expect(loginHeading(page)).toBeVisible()
}

async function openAccounts(page: Page, username = 'admin') {
  await userMenu(page, username).click()
  await page.getByRole('menuitem', { name: '账号管理' }).click()
  await expect(pageHeading(page, '账号管理')).toBeVisible()
}

async function createAccount(page: Page, username: string, password: string, role: '成员' | '管理员' = '成员') {
  await page.getByRole('button', { name: '新建账号' }).click()
  const dialog = page.getByRole('dialog', { name: '新建账号' })
  await dialog.getByLabel('账号', { exact: true }).fill(username)
  await dialog.getByLabel('密码', { exact: true }).fill(password)
  if (role === '管理员') await dialog.getByRole('radio', { name: /管理员/ }).check()
  await dialog.getByRole('button', { name: '创建账号' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('row', { name: new RegExp(username) })).toBeVisible()
}

test.describe('没登录', () => {
  test.use({ storageState: SIGNED_OUT })

  test('没登录进不去页面；admin / 123456 登录后进入「图片数据」，刷新后还登录着', async ({ page }) => {
    const calls = await mockApi(page)
    await page.goto('/')
    await expect(loginHeading(page)).toBeVisible()
    await expect(page).toHaveTitle(/^登录/)
    // 页面本身没有挂载：没有导航，也没有发任何接口请求
    await expect(mainNav(page)).toHaveCount(0)
    expect(calls).toEqual([])

    // 空着提交：说清楚缺什么，光标放到第一个缺的
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByText('请填写账号。')).toBeVisible()
    await expect(page.getByText('请填写密码。')).toBeVisible()
    await expect(page.getByLabel('账号', { exact: true })).toBeFocused()

    await signIn(page, 'Admin')
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    await expect(mainNav(page).getByRole('button', { name: '图片数据' })).toHaveAttribute('aria-current', 'page')
    await expect(page).not.toHaveURL(/[?&]view=/)
    await expect(page).toHaveTitle('食材图像管理')
    await expect(userMenu(page, 'admin')).toBeVisible()
    await expect.poll(() => calls).toContain('/api/images')
    // 还在用初始密码：提醒去改
    await expectToast(page, /初始密码/, 'info')

    await page.reload()
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    await expect(loginHeading(page)).toHaveCount(0)
  })

  test('不勾「保持登录」：只在这个标签页里登录着', async ({ page, context }) => {
    await mockApi(context)
    await page.goto('/')
    await signIn(page, 'admin', '123456', { remember: false })
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    // 刷新还在
    await page.reload()
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    // 新开的标签页要重新登录
    const other = await context.newPage()
    await other.goto('/')
    await expect(loginHeading(other)).toBeVisible()
  })

  test('输错密码有提示；连续输错 5 次，这个账号暂停登录 1 分钟', async ({ page }) => {
    await mockApi(page)
    await page.clock.install()
    await page.goto('/')
    const password = page.getByLabel('密码', { exact: true })
    const submit = page.getByRole('button', { name: '登录', exact: true })
    const alert = page.locator('.auth-banner.is-error')
    await page.getByLabel('账号', { exact: true }).fill('admin')

    for (const expected of [/^账号或密码不正确。$/, /^账号或密码不正确。$/, /再输错 2 次/, /再输错 1 次/]) {
      await password.fill('wrong-password')
      await submit.click()
      await expect(alert).toHaveText(expected)
      // 密码清空，光标回到密码框
      await expect(password).toHaveValue('')
      await expect(password).toBeFocused()
      await expect(loginHeading(page)).toBeVisible()
    }
    await password.fill('wrong-password')
    await submit.click()
    await expect(alert).toHaveText(/输错次数太多，请 \d+ 秒后再试。/)
    await expect(submit).toBeDisabled()

    // 暂停的是这一个账号：换一个账号可以提交
    await page.getByLabel('账号', { exact: true }).fill('someone')
    await expect(submit).toBeEnabled()
    await page.getByLabel('账号', { exact: true }).fill('admin')
    await expect(submit).toBeDisabled()

    // 刷新页面也绕不过去：这时密码对也不行
    await page.reload()
    await signIn(page)
    await expect(alert).toHaveText(/输错次数太多/)
    await expect(loginHeading(page)).toBeVisible()

    // 过了 1 分钟可以再登录
    await page.clock.fastForward(61_000)
    await expect(submit).toBeEnabled()
    await signIn(page)
    await expect(pageHeading(page, '图片数据')).toBeVisible()
  })

  test('注册一个账号并登录；成员看不到「账号管理」；密码只存摘要', async ({ page }) => {
    await mockApi(page)
    await page.goto('/')
    await page.getByRole('button', { name: '注册一个' }).click()
    await expect(page.getByRole('heading', { level: 1, name: '注册账号' })).toBeVisible()

    // 边填边提示：账号太短、和内置管理员重名、两次密码不一致
    const username = page.getByLabel('账号', { exact: true })
    const password = page.getByLabel('密码', { exact: true })
    const confirm = page.getByLabel('确认密码', { exact: true })
    await username.fill('a')
    await password.focus()
    await expect(page.getByText('账号长度需为 2–20 个字符。')).toBeVisible()
    await username.fill('ADMIN')
    await expect(page.getByText('这个账号已经有人用了，换一个试试。')).toBeVisible()
    await username.fill('小王')
    await password.fill('Tomato-9')
    await expect(page.getByText(/密码强度：中/)).toBeVisible()
    await confirm.fill('Tomato-8')
    await page.getByRole('button', { name: '注册并登录' }).click()
    await expect(page.getByText('两次输入的密码不一致。')).toBeVisible()
    await expect(confirm).toBeFocused()
    await confirm.fill('Tomato-9')
    await page.getByRole('button', { name: '注册并登录' }).click()

    await expect(pageHeading(page, '图片数据')).toBeVisible()
    await expectToast(page, '账号「小王」已注册，并已登录。', 'success')
    // 成员：导航和菜单里都没有「账号管理」，用地址也进不去
    await expect(mainNav(page).getByRole('button', { name: '账号管理' })).toHaveCount(0)
    await userMenu(page, '小王').click()
    await expect(page.getByRole('menuitem', { name: '修改密码' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '账号管理' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.goto('/?view=accounts')
    await expect(pageHeading(page, '图片数据')).toBeVisible()

    // 存储里没有明文密码
    const stored = await page.evaluate(key => localStorage.getItem(key) ?? '', ACCOUNTS_KEY)
    expect(stored).toContain('pbkdf2-sha256')
    expect(stored).not.toContain('Tomato-9')

    // 退出后用注册的账号和密码能再登录（账号不分大小写和首尾空格）
    await signOut(page, '小王')
    await signIn(page, '小王', 'Tomato-8')
    await expect(page.locator('.auth-banner.is-error')).toHaveText('账号或密码不正确。')
    await signIn(page, ' 小王 ', 'Tomato-9')
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    await expect(userMenu(page, '小王')).toBeVisible()
  })

  test('浏览器不提供 crypto.subtle 时（用 HTTP 的局域网地址打开页面），注册、登录、改密码照常', async ({ page }) => {
    await mockApi(page)
    await page.addInitScript(() => Object.defineProperty(crypto, 'subtle', { value: undefined }))
    await page.goto('/')
    expect(await page.evaluate(() => typeof crypto.subtle)).toBe('undefined')
    await page.getByRole('button', { name: '注册一个' }).click()
    await page.getByLabel('账号', { exact: true }).fill('小王')
    await page.getByLabel('密码', { exact: true }).fill('Tomato-9')
    await page.getByLabel('确认密码', { exact: true }).fill('Tomato-9')
    await page.getByRole('button', { name: '注册并登录' }).click()
    await expect(userMenu(page, '小王')).toBeVisible()

    await userMenu(page, '小王').click()
    await page.getByRole('menuitem', { name: '修改密码' }).click()
    const dialog = page.getByRole('dialog', { name: '修改密码' })
    await dialog.getByLabel('当前密码', { exact: true }).fill('Tomato-9')
    await dialog.getByLabel('新密码', { exact: true }).fill('Carrot-2026')
    await dialog.getByLabel('确认新密码', { exact: true }).fill('Carrot-2026')
    await dialog.getByRole('button', { name: '保存新密码' }).click()
    await expectToast(page, '密码已修改。下次登录请用新密码。', 'success')

    await signOut(page, '小王')
    await signIn(page, '小王', 'Tomato-9')
    await expect(page.locator('.auth-banner.is-error')).toHaveText('账号或密码不正确。')
    await signIn(page, '小王', 'Carrot-2026')
    await expect(userMenu(page, '小王')).toBeVisible()
  })

  test('带着地址来的：登录后进那个页面；退出后再登录进默认页', async ({ page }) => {
    await mockApi(page)
    await page.goto('/?view=search')
    await expect(loginHeading(page)).toBeVisible()
    await expect(page).toHaveURL(/[?&]view=search$/)
    await signIn(page)
    await expect(pageHeading(page, '图搜图')).toBeVisible()

    // 每个页面都在地址里：刷新后还在这一页；默认页不带参数
    await page.reload()
    await expect(pageHeading(page, '图搜图')).toBeVisible()
    await mainNav(page).getByRole('button', { name: '图片数据' }).click()
    await expect(page).not.toHaveURL(/[?&]view=/)
    await mainNav(page).getByRole('button', { name: '图搜图' }).click()
    await expect(page).toHaveURL(/[?&]view=search$/)

    await signOut(page, 'admin')
    await expect(page).not.toHaveURL(/[?&]view=/)
    await signIn(page)
    await expect(pageHeading(page, '图片数据')).toBeVisible()
  })

  test('修改密码：从初始密码的提醒打开；改完旧密码登不上，新密码可以', async ({ page }) => {
    await mockApi(page)
    await page.goto('/')
    await signIn(page)
    await page.locator('.so-toast').filter({ hasText: '初始密码' }).getByRole('button', { name: '去修改' }).click()
    const dialog = page.getByRole('dialog', { name: '修改密码' })
    await expect(dialog.getByLabel('当前密码', { exact: true })).toBeFocused()

    // 当前密码不对、两次不一致：留在对话框里说明
    await dialog.getByLabel('当前密码', { exact: true }).fill('654321')
    await dialog.getByLabel('新密码', { exact: true }).fill('Basil-2026-x')
    await dialog.getByLabel('确认新密码', { exact: true }).fill('Basil-2026-y')
    await dialog.getByRole('button', { name: '保存新密码' }).click()
    await expect(dialog.getByText('两次输入的新密码不一致。')).toBeVisible()
    await expect(dialog.getByLabel('确认新密码', { exact: true })).toBeFocused()
    await dialog.getByLabel('确认新密码', { exact: true }).fill('Basil-2026-x')
    await dialog.getByRole('button', { name: '保存新密码' }).click()
    await expect(dialog.getByText('当前密码不对。')).toBeVisible()
    await expect(dialog.getByLabel('当前密码', { exact: true })).toBeFocused()
    await dialog.getByLabel('当前密码', { exact: true }).fill('123456')
    await dialog.getByRole('button', { name: '保存新密码' }).click()

    await expectToast(page, '密码已修改。下次登录请用新密码。', 'success')
    await expect(dialog).toHaveCount(0)
    // 改密码的这个标签页接着登录着，菜单里不再标「还是初始密码」
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    await userMenu(page, 'admin').click()
    await expect(page.getByRole('menuitem', { name: '修改密码' })).toHaveText('修改密码')
    await page.keyboard.press('Escape')
    await page.reload()
    await expect(pageHeading(page, '图片数据')).toBeVisible()

    await signOut(page, 'admin')
    await signIn(page)
    await expect(page.locator('.auth-banner.is-error')).toHaveText('账号或密码不正确。')
    await signIn(page, 'admin', 'Basil-2026-x')
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    // 不再提醒初始密码
    await expect(page.locator('.so-toast').filter({ hasText: '初始密码' })).toHaveCount(0)
  })

  test('账号管理：新建、停用、启用、重置密码、设为管理员、删除', async ({ page }) => {
    await mockApi(page)
    await page.goto('/')
    await signIn(page)
    await openAccounts(page)
    await expect(page).toHaveURL(/[?&]view=accounts$/)
    const adminRow = page.getByRole('row', { name: /admin/ })
    await expect(adminRow).toContainText('当前登录')
    await expect(adminRow).toContainText('初始密码未改')
    // 内置管理员自己这一行只能改密码：没有停用、删除、取消管理员
    await expect(adminRow.getByRole('button')).toHaveText(['修改密码'])

    // 重名的建不了
    await page.getByRole('button', { name: '新建账号' }).click()
    const create = page.getByRole('dialog', { name: '新建账号' })
    await create.getByLabel('账号', { exact: true }).fill('Admin')
    await create.getByLabel('密码', { exact: true }).fill('Tomato-9')
    await create.getByRole('button', { name: '创建账号' }).click()
    await expect(create.getByText('这个账号已经有人用了，换一个试试。')).toBeVisible()
    await expect(create.getByLabel('账号', { exact: true })).toBeFocused()
    await create.getByRole('button', { name: '取消' }).click()

    await createAccount(page, '小王', 'Tomato-9')
    const row = page.getByRole('row', { name: /小王/ })
    await expect(row).toContainText('成员')
    await expect(row).toContainText('正常')
    await expect(page.getByText('共 2 个账号，其中管理员 1 个。')).toBeVisible()

    // 停用后登不上
    await row.getByRole('button', { name: '停用' }).click()
    await expect(row).toContainText('已停用')
    await signOut(page, 'admin')
    await signIn(page, '小王', 'Tomato-9')
    await expect(page.locator('.auth-banner.is-error')).toHaveText('这个账号已被停用，请联系管理员。')

    // 启用、重置密码：旧密码不行，新密码可以
    await signIn(page)
    await openAccounts(page)
    await row.getByRole('button', { name: '启用' }).click()
    await expect(row).toContainText('正常')
    await row.getByRole('button', { name: '重置密码' }).click()
    const reset = page.getByRole('dialog', { name: '重置密码' })
    await reset.getByLabel('新密码', { exact: true }).fill('小王')
    await reset.getByRole('button', { name: '重置密码' }).click()
    await expect(reset.getByText('密码至少 6 位。')).toBeVisible()
    await expect(reset.getByLabel('新密码', { exact: true })).toBeFocused()
    await reset.getByLabel('新密码', { exact: true }).fill('Carrot-2026')
    await reset.getByRole('button', { name: '重置密码' }).click()
    await expectToast(page, /「小王」的密码已重置/, 'success')
    // 设为管理员
    await row.getByRole('button', { name: '设为管理员' }).click()
    await expect(row.getByRole('button', { name: '取消管理员' })).toBeVisible()
    await signOut(page, 'admin')
    await signIn(page, '小王', 'Tomato-9')
    await expect(page.locator('.auth-banner.is-error')).toHaveText('账号或密码不正确。')
    await signIn(page, '小王', 'Carrot-2026')
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    // 现在是管理员：进得了账号管理，但动不了内置管理员，也不能停用、删除自己
    await mainNav(page).getByRole('button', { name: '账号管理' }).click()
    await expect(adminRow.getByRole('button')).toHaveCount(0)
    await expect(row.getByRole('button')).toHaveText(['修改密码'])
    await signOut(page, '小王')

    // 删除
    await signIn(page)
    await openAccounts(page)
    await row.getByRole('button', { name: '删除' }).click()
    const remove = page.getByRole('dialog', { name: '删除账号' })
    await expect(remove).toContainText('删除账号「小王」？')
    await remove.getByRole('button', { name: '删除账号' }).click()
    await expect(row).toHaveCount(0)
    await expect(page.getByText('还没有其他账号。')).toBeVisible()
    await signOut(page, 'admin')
    await signIn(page, '小王', 'Carrot-2026')
    await expect(page.locator('.auth-banner.is-error')).toHaveText('账号或密码不正确。')
  })

  test('关掉自助注册后，登录页不再提供注册', async ({ page }) => {
    await mockApi(page)
    await page.goto('/')
    await signIn(page)
    await openAccounts(page)
    await page.getByRole('checkbox', { name: /允许在登录页注册账号/ }).uncheck()
    await expectToast(page, '登录页不再提供注册。', 'success')
    await signOut(page, 'admin')
    await expect(page.getByText('自助注册已关闭，需要账号请联系管理员。')).toBeVisible()
    await expect(page.getByRole('button', { name: '注册一个' })).toHaveCount(0)

    await signIn(page)
    await openAccounts(page)
    await page.getByRole('checkbox', { name: /允许在登录页注册账号/ }).check()
    await signOut(page, 'admin')
    await expect(page.getByRole('button', { name: '注册一个' })).toBeVisible()
  })

  test('两个标签页：一个退出，另一个跟着回到登录页；一个改密码，另一个不掉线', async ({ page, context }) => {
    await mockApi(context)
    await page.goto('/')
    await signIn(page)
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    // 保持登录：新开的标签页直接进来
    const other = await context.newPage()
    await other.goto('/?view=search')
    await expect(pageHeading(other, '图搜图')).toBeVisible()

    // 这个标签页改密码：共用这次登录的那个标签页接着登录着，也知道密码改过了
    await userMenu(page, 'admin').click()
    await page.getByRole('menuitem', { name: /修改密码/ }).click()
    const dialog = page.getByRole('dialog', { name: '修改密码' })
    await dialog.getByLabel('当前密码', { exact: true }).fill('123456')
    await dialog.getByLabel('新密码', { exact: true }).fill('Basil-2026-x')
    await dialog.getByLabel('确认新密码', { exact: true }).fill('Basil-2026-x')
    await dialog.getByRole('button', { name: '保存新密码' }).click()
    await expectToast(page, '密码已修改。下次登录请用新密码。', 'success')
    await userMenu(other, 'admin').click()
    await expect(other.getByRole('menuitem', { name: '修改密码' })).toHaveText('修改密码')
    await other.keyboard.press('Escape')
    await expect(pageHeading(other, '图搜图')).toBeVisible()
    await expect(loginHeading(other)).toHaveCount(0)

    // 那个标签页退出：这个标签页跟着退出，并说明原因；点退出的那个标签页不用说明
    await signOut(other, 'admin')
    await expect(loginHeading(page)).toBeVisible()
    await expect(page.getByText('已在其他标签页退出登录。')).toBeVisible()
    await expect(other.getByText('已在其他标签页退出登录。')).toHaveCount(0)
  })

  test('两个标签页：管理员停用一个账号，它登录着的页面马上回到登录页并说明原因', async ({ page, context }) => {
    await mockApi(context)
    // 管理员只在自己的标签页里登录
    await page.goto('/')
    await signIn(page, 'admin', '123456', { remember: false })
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    // 另一个标签页注册并登录着「小王」
    const other = await context.newPage()
    await other.goto('/')
    await other.getByRole('button', { name: '注册一个' }).click()
    await other.getByLabel('账号', { exact: true }).fill('小王')
    await other.getByLabel('密码', { exact: true }).fill('Tomato-9')
    await other.getByLabel('确认密码', { exact: true }).fill('Tomato-9')
    await other.getByRole('button', { name: '注册并登录' }).click()
    await expect(userMenu(other, '小王')).toBeVisible()
    // 管理员的标签页还是管理员
    await expect(userMenu(page, 'admin')).toBeVisible()

    await openAccounts(page)
    const row = page.getByRole('row', { name: /小王/ })
    await row.getByRole('button', { name: '停用' }).click()
    await expect(loginHeading(other)).toBeVisible()
    await expect(other.getByText('这个账号已被停用，请联系管理员。')).toBeVisible()
    await expect(userMenu(page, 'admin')).toBeVisible()
  })
})

test.describe('已登录', () => {
  test.use({ storageState: signedInState() })

  test('登录过期后回到登录页并说明原因，重新登录回到原来的页面', async ({ page }) => {
    await mockApi(page)
    await page.clock.install()
    await page.goto('/?view=search')
    await expect(pageHeading(page, '图搜图')).toBeVisible()
    // 预置的登录有效一天
    await page.clock.fastForward('23:00:00')
    await expect(pageHeading(page, '图搜图')).toBeVisible()
    await page.clock.fastForward('01:00:05')
    await expect(loginHeading(page)).toBeVisible()
    await expect(page.getByText('登录已过期，请重新登录。')).toBeVisible()
    await signIn(page)
    await expect(pageHeading(page, '图搜图')).toBeVisible()
  })

  test('账号菜单能用键盘操作', async ({ page }) => {
    await mockApi(page)
    await page.goto('/')
    const trigger = userMenu(page, 'admin')
    await trigger.focus()
    await page.keyboard.press('ArrowDown')
    const menu = page.getByRole('menu', { name: '账号菜单' })
    await expect(menu.getByRole('menuitem', { name: /修改密码/ })).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(menu.getByRole('menuitem', { name: '退出登录' })).toBeFocused()
    await page.keyboard.press('Home')
    await expect(menu.getByRole('menuitem', { name: /修改密码/ })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(trigger).toBeFocused()
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')

    // 点外面关闭
    await trigger.click()
    await expect(menu).toBeVisible()
    await pageHeading(page, '图片数据').click()
    await expect(menu).toHaveCount(0)

    // 取消退出：还在页面里，焦点回到菜单按钮
    await trigger.click()
    await menu.getByRole('menuitem', { name: '退出登录' }).click()
    await page.getByRole('dialog', { name: '退出登录' }).getByRole('button', { name: '取消' }).click()
    await expect(pageHeading(page, '图片数据')).toBeVisible()
    await expect(trigger).toBeFocused()
  })
})
