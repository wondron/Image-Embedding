import { expect, test, type Locator, type Page } from '@playwright/test'

// Fixtures only: every API and image request is answered below; nothing reaches a real backend.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const imageId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const SCENES = [{ id: 1, code: 'general', name: '通用', description: null, include_all: true, outputs_heating: false, is_active: true, created_at: null, member_count: 0, labels: [], rules: [] }]

/** Where the backend stores a self-built image: under the id's first two hex characters (its SHA-256's). */
const originalPath = (n: number) => `/original/${imageId(n).slice(0, 2)}/${imageId(n)}.jpg`
const thumbPath = (n: number) => `/thumb/${imageId(n).slice(0, 2)}/${imageId(n)}.webp`
/** A self-built hit (§6.1.1 result card): original and 512 px thumbnail under `host`. */
const hit = (n: number, host = 'https://cdn.test') => ({
  tags: '', description: '', original_url: `${host}${originalPath(n)}`, similarity: 0.9 - n * 0.01,
  details: {
    id: imageId(n), category_id: 1, category: `食材${n}`, scenes: ['general'], scene_label: null, label_status: 'verified',
    images: [{ image_url: `${host}${originalPath(n)}`, thumbnail_url: `${host}${thumbPath(n)}`, width: 1600, height: 1200 }],
  },
})
/** A FlyB result card (the same card, FlyB details). */
const flybCard = (tags: string, original: string, thumbnail: unknown) => ({
  tags, description: '', original_url: original, similarity: null,
  details: { rank: 1, page_url: null, site: null, document_info: null, images: [{ image_url: original, thumbnail_url: thumbnail, alt: null, width: null, height: null }] },
})

/**
 * requested: paths asked of https://cdn.test (404 when the path says "missing"); unreachable: of the
 * mock storage's placeholder host; files: the API's copies. holdOriginals keeps every original
 * pending until releaseOriginals().
 */
async function mockApi(page: Page, { hits = [] as unknown[], predict = null as unknown, holdOriginals = false } = {}) {
  const requested: string[] = []
  const unreachable: string[] = []
  const files: string[] = []
  let release = () => {}
  const released = new Promise<void>(resolve => { release = resolve })
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (path === '/api/ping') return route.fulfill({ json: { ok: true, max_image_bytes: 15 * 1024 * 1024 } })
    if (path === '/api/enums') return route.fulfill({ json: { ok: true, enums: [] } })
    if (path === '/api/scenes') return route.fulfill({ json: { ok: true, scenes: SCENES, default_scene: 'general' } })
    if (path === '/api/search') {
      return route.fulfill({ json: { ok: true, trace_id: 't', source: 'self', scene: 'general', outputs_heating: false, items: hits } })
    }
    if (path.startsWith('/api/search/global/') || path.startsWith('/api/predict/')) return route.fulfill({ json: predict })
    const file = /^\/api\/images\/([^/]+)\/file$/.exec(path)
    if (file) {
      files.push(`${file[1]}:${url.searchParams.get('variant')}`)
      return route.fulfill({ contentType: 'image/png', body: png })
    }
    return route.abort('blockedbyclient')
  })
  await page.route('https://cdn.test/**', async route => {
    const path = new URL(route.request().url()).pathname
    requested.push(path)
    if (holdOriginals && path.startsWith('/original/')) await released
    if (path.includes('missing')) return route.fulfill({ status: 404, body: 'gone' })
    return route.fulfill({ contentType: 'image/png', body: png })
  })
  await page.route('https://cdn.example.local/**', route => {
    unreachable.push(new URL(route.request().url()).pathname)
    return route.abort('namenotresolved')
  })
  return { requested, unreachable, files, releaseOriginals: () => release() }
}

async function searchByUrl(page: Page, target: '自建库' | '现网 Global' = '自建库') {
  await page.goto('/?view=search')
  if (target !== '自建库') await page.getByRole('button', { name: target, exact: true }).click()
  await page.getByRole('button', { name: '图片链接', exact: true }).click()
  await page.getByLabel('图片地址').fill('https://cdn.test/query.png')
  await page.getByRole('button', { name: '开始搜索', exact: true }).click()
}

const naturalWidth = (page: Page, selector: string) => page.locator(selector).evaluate(img => (img as HTMLImageElement).naturalWidth)

test('自建库结果：列表只加载 512px 缩略图；点开详情先显示缩略图，原图加载完再换上', async ({ page }) => {
  const mock = await mockApi(page, { hits: Array.from({ length: 14 }, (_, i) => hit(i + 1)), holdOriginals: true })
  await searchByUrl(page)
  const cards = page.locator('.result-card')
  await expect(cards).toHaveCount(12)
  const first = cards.first().getByRole('img', { name: '食材1', exact: true })
  await expect(first).toHaveAttribute('src', `https://cdn.test${thumbPath(1)}`)
  await expect.poll(() => first.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1)
  const images = () => mock.requested.filter(path => path !== '/query.png')
  expect(images().length).toBeGreaterThan(0)
  expect(images().filter(path => !path.startsWith('/thumb/'))).toEqual([])  // no original yet

  await cards.first().getByRole('button', { name: '查看图片详情：食材1' }).click()
  const dialog = page.getByRole('dialog', { name: '图片详情' })
  await expect(dialog.locator('.progressive-image-preview')).toHaveAttribute('src', `https://cdn.test${thumbPath(1)}`)
  await expect(dialog.getByText('正在加载原图')).toBeVisible()
  await expect.poll(images).toContain(originalPath(1))

  mock.releaseOriginals()
  await expect(dialog.locator('.progressive-image-full.is-loaded')).toHaveAttribute('src', `https://cdn.test${originalPath(1)}`)
  await expect(dialog.getByText('正在加载原图')).toHaveCount(0)
  await expect(dialog.locator('.progressive-image-preview')).toHaveCount(0)
  expect(images().filter(path => path.startsWith('/original/'))).toEqual([originalPath(1)])  // only the one opened
})

test('现网结果：列表用缩略图（大图失败退到中图），原图只在详情里加载；原图打不开时保留缩略图并说明', async ({ page }) => {
  const mock = await mockApi(page, {
    predict: {
      trace_id: 't',
      result: [flybCard('外部图片', 'https://cdn.test/original/missing.jpg', {
        large: 'https://cdn.test/thumb/missing-large.png', medium: 'https://cdn.test/thumb/medium.png', small: 'https://cdn.test/thumb/small.png',
      })],
    },
  })
  await searchByUrl(page, '现网 Global')
  const image = page.locator('.result-card').getByRole('img', { name: '外部图片', exact: true })
  await expect(image).toHaveAttribute('src', 'https://cdn.test/thumb/medium.png')
  await expect.poll(() => image.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1)  // its request is recorded by now
  expect(mock.requested.filter(path => path !== '/query.png')).toEqual(['/thumb/missing-large.png', '/thumb/medium.png'])

  await page.locator('.result-card').getByRole('button', { name: '查看图片详情：外部图片' }).click()
  const dialog = page.getByRole('dialog', { name: '图片详情' })
  await expect(dialog.getByText('原图加载失败，显示的是缩略图')).toBeVisible()
  await expect(dialog.locator('.progressive-image-preview')).toHaveAttribute('src', 'https://cdn.test/thumb/medium.png')
  expect(mock.requested).toContain('/original/missing.jpg')
})

test('自建库图片的存储地址打不开：列表用后端读出的缩略图，详情直接从后端读原图', async ({ page }) => {
  const mock = await mockApi(page, { hits: [hit(1, 'https://cdn.example.local/image-embedding')] })
  await searchByUrl(page)
  const thumb = page.locator('.result-card').getByRole('img', { name: '食材1', exact: true })
  await expect(thumb).toHaveAttribute('src', `/api/images/${imageId(1)}/file?variant=thumb`)
  await expect.poll(() => naturalWidth(page, '.result-card img')).toBe(1)

  await page.locator('.result-card').getByRole('button', { name: '查看图片详情：食材1' }).click()
  const dialog = page.getByRole('dialog', { name: '图片详情' })
  await expect(dialog.locator('.progressive-image-full.is-loaded')).toHaveAttribute('src', `/api/images/${imageId(1)}/file?variant=original`)
  // The placeholder host failed once for the thumbnail; the original went to the API straight away
  expect(mock.unreachable).toEqual([`/image-embedding${thumbPath(1)}`])
  expect(mock.files.filter(file => file.endsWith(':original'))).toEqual([`${imageId(1)}:original`])
})

test('现网 Global 可设置返回数量：单张链接放在 JSON 里，批量文件放在 query 里；自建库不显示', async ({ page }) => {
  await mockApi(page, { predict: { trace_id: 't', result: [] } })
  await page.goto('/?view=search')
  const control = page.getByRole('group', { name: '返回数量' })
  await expect(control).toHaveCount(0)  // 自建库: top_k / score_threshold only

  await page.getByRole('button', { name: '现网 Global', exact: true }).click()
  await expect(control.getByLabel('返回数量数值')).toHaveValue('20')  // the server's DOC_COUNT
  await control.getByLabel('返回数量数值').fill('5')
  await page.getByRole('button', { name: '图片链接', exact: true }).click()
  await page.getByLabel('图片地址').fill('https://cdn.test/query.png')
  const single = page.waitForRequest('**/api/search/global/url')
  await page.getByRole('button', { name: '开始搜索', exact: true }).click()
  expect((await single).postDataJSON()).toEqual({ img_url: 'https://cdn.test/query.png', search_num: 5 })

  await page.getByRole('button', { name: '批量搜索', exact: true }).click()
  await expect(control.getByLabel('返回数量数值')).toHaveValue('5')  // one setting for both
  await control.getByLabel('返回数量数值').fill('99')
  await expect(control.getByLabel('返回数量数值')).toHaveValue('20')
  await page.getByLabel('选择批量查询图片').setInputFiles({ name: 'q1.png', mimeType: 'image/png', buffer: png })
  const batch = page.waitForRequest(request => new URL(request.url()).pathname === '/api/search/global/file')
  await page.getByRole('button', { name: '开始批量搜索', exact: true }).click()
  expect(new URL((await batch).url()).searchParams.get('search_num')).toBe('20')
})

test('两个通道的结果卡一样：详情里都显示标签和描述，结果内筛选也能按标签找', async ({ page }) => {
  const self = { ...hit(1), tags: '红薯叶、带皮', description: '清炒前的红薯叶' }
  await mockApi(page, {
    hits: [self, hit(2)],
    predict: { trace_id: 't', result: [{ ...flybCard('清蒸鲈鱼的做法', 'https://cdn.test/original/fish.jpg', 'https://cdn.test/thumb/fish.png'), description: '鲈鱼一条 清蒸十分钟' }] },
  })
  const detailOf = async (name: string) => {
    await page.locator('.result-card').getByRole('button', { name: `查看图片详情：${name}` }).click()
    return page.getByRole('dialog', { name: '图片详情' })
  }
  const field = (dialog: Locator, name: string) => dialog.locator('.rd-fields > div').filter({ has: page.locator('dt').getByText(name, { exact: true }) }).locator('dd')

  await searchByUrl(page)
  await page.getByLabel('搜索结果标题或来源').fill('带皮')
  await expect(page.locator('.result-card')).toHaveCount(1)
  let dialog = await detailOf('食材1')
  await expect(field(dialog, '标签')).toHaveText('红薯叶、带皮')
  await expect(field(dialog, '描述')).toHaveText(/清炒前的红薯叶/)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()

  await page.getByRole('button', { name: '现网 Global', exact: true }).click()
  await page.getByRole('button', { name: '图片链接', exact: true }).click()
  await page.getByLabel('图片地址').fill('https://cdn.test/query.png')
  await page.getByRole('button', { name: '开始搜索', exact: true }).click()
  dialog = await detailOf('清蒸鲈鱼的做法')
  // A FlyB result's tags are its title: the detail is headed by them
  await expect(dialog.getByRole('heading', { level: 3 })).toHaveText('清蒸鲈鱼的做法')
  await expect(field(dialog, '描述')).toHaveText(/鲈鱼一条 清蒸十分钟/)
})
