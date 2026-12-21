import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test'
import { expectToast } from './notice'

async function screenshot(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(`${name}.png`), fullPage: true, animations: 'disabled' })
}

// Fixtures only: every API and image request is answered below; nothing reaches a real backend.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const storedId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const category = (id: number, code: string, parent: number | null, name: string) => ({
  id, code, parent_id: parent, path: String(id), name, names: [{ lang: 'zh', name, kind: 'primary' }], cuisines: [],
  heating_group: null, sort_order: 0, is_active: true, image_count: 0, scene_rule_count: 0, created_at: null, updated_at: null,
})
const CATEGORIES = [category(1, 'ingredient', null, '食材'), category(2, 'ingredient.vegetable', 1, '蔬菜'), category(3, 'ingredient.vegetable.pumpkin', 2, '南瓜')]
// 一体机 takes every vegetable by rule
const SCENES = [
  { id: 1, code: 'general', name: '通用', description: null, include_all: true, outputs_heating: false, is_active: true, created_at: null, member_count: 0, labels: [], rules: [] },
  {
    id: 2, code: 'oven', name: '一体机', description: null, include_all: false, outputs_heating: false, is_active: true, created_at: null, member_count: 0, labels: [],
    rules: [{ id: 1, category: { id: 2, code: 'ingredient.vegetable', name: '蔬菜' }, cuisine: null, label: null }],
  },
]
const enumItem = (name: string, values: Array<[string, string]>) => ({ name, label: name, editable: true, values: values.map(([value, label]) => ({ value, label })) })
const ENUMS = [
  enumItem('food_state', [['raw', '生'], ['cooked', '熟']]),
  enumItem('food_processing', [['sliced', '切片']]),
  enumItem('source_type', [['user_upload', '用户上传'], ['external', '外部图搜']]),
  enumItem('license', [['unknown', '未知'], ['commercial', '可商用']]),
]

/** A 现网 result: its original and FlyB's four thumbnail sizes, all under https://img.test/{key}/. */
const urlsOf = (key: string) => ({
  original: `https://img.test/${key}/original.jpg`,
  thumbs: [896, 448, 224, 112].map(px => `https://img.test/${key}/thumb-${px}.jpeg`),
})
const flybCard = (key: string, title: string) => {
  const { original, thumbs } = urlsOf(key)
  return {
    tags: title, description: '', original_url: original, similarity: null,
    details: {
      rank: 1, page_url: `https://shop.example/${key}`, site: { Hostname: '合丰' }, document_info: null,
      images: [{ image_url: original, alt: null, width: 800, height: 800, thumbnail_url: { Tiny: thumbs[3], Small: thumbs[2], Medium: thumbs[1], Large: thumbs[0] } }],
    },
  }
}
const RESULTS = [flybCard('a', '永佳 青贝贝南瓜'), flybCard('b', '贝贝南瓜 现摘'), flybCard('c', '南瓜炖排骨')]

type IndexCall = Record<string, unknown> & { urls: string[] }

/**
 * POST /api/index/url, by the result: a — its original is stored; b — the original is refused and
 * the largest thumbnail times out, so the medium one is stored; c — nothing can be fetched.
 */
async function mockApi(page: Page) {
  const indexCalls: IndexCall[] = []
  const membershipCalls: Array<{ path: string; body: unknown }> = []
  const stored = new Map<string, Record<string, unknown>>()
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    if (path === '/api/ping') return route.fulfill({ json: { ok: true, max_image_bytes: 15 * 1024 * 1024 } })
    if (path === '/api/enums') return route.fulfill({ json: { ok: true, enums: ENUMS } })
    if (path === '/api/scenes') return route.fulfill({ json: { ok: true, scenes: SCENES, default_scene: 'general' } })
    if (path === '/api/categories') return route.fulfill({ json: { ok: true, categories: CATEGORIES, heating_groups: [], root_codes: ['ingredient'] } })
    if (path === '/api/search/global/url') return route.fulfill({ json: { ok: true, trace_id: 't-global', result: RESULTS } })
    if (path === '/api/index/url' && method === 'POST') {
      const call = request.postDataJSON() as IndexCall
      indexCalls.push(call)
      const key = new URL(call.urls[0]).pathname.split('/')[1]
      const { original, thumbs } = urlsOf(key)
      if (key === 'c') {
        return route.fulfill({ status: 502, json: {
          ok: false, error: 'INDEX_SOURCE_UNAVAILABLE', detail: 'none of the 5 image URLs gave a usable image', trace_id: 't-c',
          errors: [
            { url: original, error: 'DOWNLOAD_FAILED', detail: 'Image download failed (upstream HTTP 404).' },
            ...thumbs.map(url => ({ url, error: 'UNSUPPORTED_MEDIA_TYPE', detail: 'The remote file is not a valid supported image.' })),
          ],
        } })
      }
      const id = storedId(key === 'a' ? 1 : 2)
      const scenes = call.category === 'ingredient.vegetable.pumpkin' ? ['general', 'oven'] : ['general']
      const image = {
        id, sha256: 'ab'.repeat(32), original_url: `https://cdn.test/o/${id}.jpg`, thumb_url: `https://cdn.test/t/${id}.webp`,
        width: key === 'a' ? 800 : 448, height: key === 'a' ? 800 : 448, category_id: call.category ? 3 : null, category: call.category ? '南瓜' : null,
        category_code: call.category ?? null, label_status: call.label_status ?? 'unlabeled', scenes, description: call.description ?? '', tags: call.tags ?? [],
        source_type: call.source_type ?? 'external', license: call.license ?? 'unknown', food_state: null, food_processing: null, food_count: null,
        total_mass_g: null, water_mass_g: null, main_ingredient_mass_g: null, heating_group: null, payload_version: 1, created_at: '2026-11-27T08:00:00+00:00', updated_at: null, embeddings: [],
      }
      stored.set(id, image)
      return route.fulfill({ json: {
        ok: true, trace_id: `t-${key}`, failed: [],
        indexed: [{ ...image, filename: call.filename, created: true }],
        source: key === 'a'
          ? { url: original, index: 0, media_type: 'image/jpeg', converted: false }
          : { url: thumbs[1], index: 2, media_type: 'image/webp', converted: true },
        attempts: key === 'a' ? [] : [
          { url: original, error: 'DOWNLOAD_FAILED', detail: 'Image download failed (upstream HTTP 403).' },
          { url: thumbs[0], error: 'DOWNLOAD_TIMEOUT', detail: 'The image download timed out.' },
        ],
      } })
    }
    const membership = /^\/api\/images\/([^/]+)\/scene-memberships(?:\/(\d+))?$/.exec(path)
    if (membership && method === 'PUT') {
      membershipCalls.push({ path: `${membership[1]}/${membership[2]}`, body: request.postDataJSON() })
      const image = stored.get(membership[1])!
      image.scenes = ['general']
      return route.fulfill({ json: { ok: true, image_id: membership[1], payload_version: 2, scenes: ['general'], memberships: [], vector_sync: 'pushed', sync_required: false } })
    }
    if (membership && method === 'GET') {
      const image = stored.get(membership[1])!
      return route.fulfill({ json: { ok: true, image_id: image.id, payload_version: image.payload_version, scenes: image.scenes, memberships: [
        { scene_id: 1, scene_code: 'general', is_active: true, include_all: true, is_member: true, origin: 'implicit', manual_override: null },
        { scene_id: 2, scene_code: 'oven', is_active: true, include_all: false, is_member: false, origin: 'manual', manual_override: false },
      ] } })
    }
    const one = /^\/api\/images\/([^/]+)$/.exec(path)
    if (one && method === 'GET' && stored.has(one[1])) {
      const image = stored.get(one[1])!
      return route.fulfill({ json: { ok: true, image, vector: {
        status: 'synced', collection: 'c1', embedding_space_id: 'dino:v1', exists: true, payload: {}, expected_payload: {},
        payload_matches: true, payload_version: 1, synced_version: 1, embedded_at: null,
      } } })
    }
    return route.abort('blockedbyclient')
  })
  await page.route('https://img.test/**', route => route.fulfill({ contentType: 'image/png', body: png }))
  await page.route('https://cdn.test/**', route => route.fulfill({ contentType: 'image/png', body: png }))
  return { indexCalls, membershipCalls }
}

async function searchGlobal(page: Page) {
  await page.goto('/?view=search')
  await page.getByRole('button', { name: '现网 Global', exact: true }).click()
  await page.getByRole('button', { name: '图片链接', exact: true }).click()
  await page.getByLabel('图片地址').fill('https://img.test/query.png')
  await page.getByRole('button', { name: '开始搜索', exact: true }).click()
  await expect(page.locator('.result-card')).toHaveCount(3)
}

async function pickCategory(scope: Locator, query: string, option: string) {
  await scope.getByRole('combobox', { name: '类别' }).fill(query)
  await scope.getByRole('treeitem', { name: new RegExp(`^${option}`) }).click()
}

test('现网结果直接入库并标注：先取原图，存成 JPEG，场景按规则可人工排除；入库后卡片标「已入库」，可继续编辑标注', async ({ page }, info) => {
  const api = await mockApi(page)
  await searchGlobal(page)
  await screenshot(page, info, 'global-results')
  const first = page.locator('.result-card').first()
  await first.getByRole('button', { name: '入库并标注：永佳 青贝贝南瓜' }).click()

  // The detail opens on the import form, beside the photo
  const form = page.getByRole('dialog', { name: '入库并标注' })
  await expect(form).toContainText('先取原图，原图取不到时按缩略图从大到小依次尝试，存成 JPEG')
  await pickCategory(form, '南瓜', '南瓜')
  await expect(form.getByRole('radio', { name: '已核验' })).toBeChecked()  // one result, looked at
  const oven = form.locator('.ia-scene', { hasText: '一体机' })
  await expect(oven.getByRole('checkbox')).toBeChecked()  // 蔬菜's rule
  await oven.getByRole('checkbox').uncheck()
  await form.getByText('来源与许可', { exact: true }).click()
  await expect(form.getByLabel('来源', { exact: true })).toHaveValue('external')
  await screenshot(page, info, 'detail-import-form')
  await form.getByRole('button', { name: '入库', exact: true }).click()

  await expectToast(page, '已入库：用的是原图，存成 JPEG。', 'success')
  const { original, thumbs } = urlsOf('a')
  expect(api.indexCalls).toEqual([{
    urls: [original, ...thumbs],  // the original, then the thumbnails from large to small
    filename: '永佳 青贝贝南瓜', category: 'ingredient.vegetable.pumpkin', label_status: 'verified', source_type: 'external', license: 'unknown',
  }])
  expect(api.membershipCalls).toEqual([{ path: `${storedId(1)}/2`, body: { is_member: false } }])

  // Back on the result: what was stored, and where it is in the library
  const detail = page.getByRole('dialog', { name: '图片详情' })
  const section = detail.getByRole('region', { name: '入库' })
  await expect(section).toContainText('已入库 · 原图 · JPEG')
  await expect(section).toContainText(storedId(1))
  await expect(detail.getByRole('button', { name: '入库并标注' })).toHaveCount(0)
  await screenshot(page, info, 'detail-stored')
  await detail.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(first.locator('.result-stored')).toHaveText('已入库')
  await screenshot(page, info, 'card-stored')

  // The card's button now opens the stored image in the gallery editor
  await first.getByRole('button', { name: '已入库，编辑标注：永佳 青贝贝南瓜' }).click()
  const editor = page.getByRole('dialog', { name: '编辑标注' })
  await expect(editor).toContainText('改的是这条现网结果存进图库后的图片')
  await expect(editor.locator('.ie-id code')).toHaveText(storedId(1))
  await expect(editor.locator('.cp-selected')).toContainText('南瓜')
})

test('入库所选：同一份标注逐张入库，原图取不到用缩略图，全都取不到时逐个列出原因，可只重试失败的', async ({ page }, info) => {
  const api = await mockApi(page)
  await searchGlobal(page)
  await page.getByRole('button', { name: '选择全部结果' }).click()
  await page.getByRole('button', { name: '入库所选（3）' }).click()

  const dialog = page.getByRole('dialog', { name: '入库到自建库' })
  await expect(dialog.locator('.ri-item')).toHaveCount(3)
  await pickCategory(dialog, '南瓜', '南瓜')
  await expect(dialog.getByRole('radio', { name: '自动标注' })).toBeChecked()  // a batch is not checked one by one
  await dialog.getByRole('button', { name: '开始入库（3）' }).click()

  const item = (title: string) => dialog.locator('.ri-item', { hasText: title })
  await expect(item('南瓜炖排骨')).toContainText('入库失败')
  await expect(item('永佳 青贝贝南瓜')).toContainText('已入库 · 原图 · JPEG')
  await expect(item('贝贝南瓜 现摘')).toContainText('已入库 · 缩略图 · 已转成 JPEG')
  await expect(item('贝贝南瓜 现摘')).toContainText('原图没有取到（源站返回 HTTP 403），用缩略图入库（448 × 448）。')
  const reasons = item('南瓜炖排骨').getByRole('list', { name: '每个地址的原因' })
  await expect(reasons.getByRole('listitem')).toHaveText(['原图：源站返回 HTTP 404', '缩略图 1：不是图片', '缩略图 2：不是图片', '缩略图 3：不是图片', '缩略图 4：不是图片'])
  await expect(dialog).toContainText('共 3 张 · 已入库 2 · 失败 1')
  await screenshot(page, info, 'batch-dialog-done')
  expect(api.indexCalls.map(call => [call.urls[0], call.label_status])).toEqual([
    [urlsOf('a').original, 'auto'], [urlsOf('b').original, 'auto'], [urlsOf('c').original, 'auto'],
  ])
  // A finished run clears the selection; the stored results are left out of the next one
  await expect(page.locator('.selection-count')).toHaveText('已选择 0 张')
  await expect(dialog.getByRole('button', { name: '仅重试失败（1）' })).toBeEnabled()
  await expect(dialog.getByRole('button', { name: /开始入库|继续入库/ })).toBeDisabled()
  await dialog.getByRole('button', { name: '仅重试失败（1）' }).click()
  await expect.poll(() => api.indexCalls.length).toBe(4)
  expect(api.indexCalls[3].urls[0]).toBe(urlsOf('c').original)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()

  const cards = page.locator('.result-card')
  await expect(cards.filter({ has: page.locator('.result-stored') })).toHaveCount(2)
  await page.getByRole('button', { name: '选择全部结果' }).click()
  await expect(page.getByRole('button', { name: '入库所选（1）' })).toBeEnabled()  // only the one not stored
})
