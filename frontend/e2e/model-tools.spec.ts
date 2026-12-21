import { crc32, deflateSync } from 'node:zlib'
import { expect, test, type Page } from '@playwright/test'
import { acknowledgeNotice } from './notice'

// Fixtures only: /api/tools/* answer from here; nothing reaches a real backend.

/** An 8-bit PNG of width × height: `pixel` gives each pixel's gray byte (1 channel) or RGB (3). */
function png(width: number, height: number, channels: 1 | 3, pixel: (x: number, y: number) => readonly number[]): Buffer {
  const stride = width * channels + 1 // each row starts with filter type 0
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * stride + 1 + x * channels)
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = channels === 1 ? 0 : 2 // grayscale / RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

// A 160 × 90 image: an orange dish (x 40–119, y 20–69) on gray. Its mask: class 1 on the dish (27.8 %).
const onDish = (x: number, y: number) => x >= 40 && x < 120 && y >= 20 && y < 70
const QUERY = png(160, 90, 3, (x, y) => (onDish(x, y) ? [234, 128, 52] : [226, 230, 236]))
const MASK = png(160, 90, 1, (x, y) => [onDish(x, y) ? 1 : 0]).toString('base64')
const query = { name: 'dish.png', mimeType: 'image/png', buffer: QUERY }

const DETECTIONS = {
  ok: true, filename: 'dish.png', width: 160, height: 90, caption: 'food . plate', box_threshold: 0.3, text_threshold: 0.25, latency_ms: 812.4,
  detections: [
    { label: 'food', score: 0.88, box: [40, 20, 120, 70] },
    { label: 'plate', score: 0.52, box: [10, 5, 150, 85] },
  ],
}
const SEGMENTATION = { ok: true, filename: 'dish.png', width: 160, height: 90, latency_ms: 356.2, mask_png_base64: MASK, visual_png_base64: null }
// 业务搜图's 菜谱识别: two of the three boxes kept; the dish passes 0.95, the plate's closest dish does not
const RECIPE = {
  ok: true, filename: 'dish.png', width: 160, height: 90, caption: 'food . dish', box_threshold: 0.4, text_threshold: 0.4,
  max_regions: 3, threshold: 0.95, top_k: 5, detected: 3, latency_ms: 640.2, classify_ms: 48.6,
  regions: [
    { label: 'food', score: 0.88, box: [40, 20, 120, 70], accepted: true, candidates: [{ label: '荷塘小炒', score: 0.9712 }, { label: '清蒸鲈鱼', score: 0.9031 }] },
    { label: 'dish', score: 0.52, box: [10, 5, 150, 85], accepted: false, candidates: [{ label: '玉米面', score: 0.924 }, { label: '荷塘小炒', score: 0.91 }] },
  ],
  names: ['荷塘小炒'],
  whole_image: [{ label: '玉米面', score: 0.9 }, { label: '荷塘小炒', score: 0.88 }],
}


// 业务搜图 step by step: the whole image has nothing over 0.6, the dish's box finds one library image, the plate's
// closest one is found better by the dish's box; the recipe model recognises the dish
const libraryHit = (id: string, similarity: number, category: string) => ({
  tags: category, description: '', original_url: `https://cdn.test/${id}.jpg`, similarity,
  details: { id, category_id: 7, category, scenes: ['oven'], label_status: 'verified', images: [{ image_url: `https://cdn.test/${id}.jpg`, thumbnail_url: `https://cdn.test/${id}.webp`, width: 16, height: 9 }] },
})
const near = (id: string, similarity: number, status: string, category = '清蒸鲈鱼') =>
  ({ id, similarity, status, hit: status === 'not_found' ? null : libraryHit(id, similarity, category) })
const ran = { status: 'done', reason: null, used: true }
const TRACE = {
  ok: true, trace_id: 'e2e-auto', elapsed_ms: 812.4, timing: [{ name: '读取上传', ms: 0.2 }, { name: '整图搜索', ms: 60.1 }],
  image: { source: 'file', name: 'dish.png', bytes: 2048, width: 160, height: 90 },
  request: { scene: 'oven', top_k: 8, full_score_threshold: 0.6, region_score_threshold: null, global_fallback: false, caption: 'food . dish', box_threshold: null, text_threshold: null, max_regions: 2, recipe_threshold: 0.9 },
  search: {
    scene: 'oven', scene_name: '一体机', top_k: 8, full_score_threshold: 0.6, region_score_threshold: 0.55,
    configured_full_score_threshold: 0.8, configured_region_score_threshold: 0.55, model: 'embeddingcls:v2', collection: 'food_images_v2', dim: 1024, distance: 'cosine',
    encoder: { model_path: 'config/model/embedding/multitask_cls.onnx', input_size: [224, 224], interpolation: 'cubic', output_name: 'cls_emb' },
  },
  whole_image: { ...ran, timing: [{ name: 'embedding推理', ms: 45.1 }, { name: 'vector搜索', ms: 12 }, { name: '后处理', ms: 3 }], results: 0, candidates: [near('d', 0.5812, 'below_threshold'), near('a', 0.41, 'below_threshold')] },
  detection: {
    ...ran, timing: [{ name: '目标检测', ms: 431 }], caption: 'food . dish', box_threshold: 0.4, text_threshold: 0.4, max_regions: 2, min_side: 16,
    detector: { model_path: 'gdino.onnx', short_side: 800, max_size: 1333, nms_threshold: 0.5, nms_agnostic: false, container_min_children: 2, container_contain_ratio: 0.9, container_min_coverage: 0.5 },
    boxes: [
      { label: 'food', score: 0.88, box: [40, 20, 120, 70], status: 'used' },
      { label: 'crumb', score: 0.7, box: [0, 0, 10, 10], status: 'too_small' },
      { label: 'dish', score: 0.52, box: [10, 5, 150, 85], status: 'used' },
      { label: 'food', score: 0.41, box: [100, 40, 150, 85], status: 'over_limit' },
    ],
  },
  region_search: {
    ...ran, timing: [{ name: '区域检索', ms: 72 }], jpeg_quality: 95, results: 1, per_box_timing: [{ name: 'embedding推理', ms: 61 }],
    regions: [
      { ok: true, error: null, detail: null, elapsed_ms: 70.2, candidates: [near('a', 0.83, 'returned'), ...[0.5, 0.4, 0.3, 0.2, 0.1].map((score, index) => near(`low-${index}`, score, 'below_threshold', '番茄'))] },
      { ok: true, error: null, detail: null, elapsed_ms: 71, candidates: [near('a', 0.7, 'duplicate')] },
    ],
  },
  recipe: {
    ...ran, timing: [{ name: '菜谱推理', ms: 31 }], threshold: 0.9, model_path: 'config/model/recipe/robam_model.onnx', labels_path: 'config/model/recipe/labels.pkl', names: ['荷塘小炒'],
    regions: [
      { accepted: true, candidates: [{ label: '荷塘小炒', score: 0.9712 }, { label: '清蒸鲈鱼', score: 0.8031 }] },
      { accepted: false, candidates: [{ label: '玉米面', score: 0.874 }] },
    ],
  },
  fallback: { status: 'not_needed', error: null, detail: null, search_num: 8, timeout_s: 5, filter_enabled: false, filter_threshold: 0.7, results: 0, timing: [] },
  answer: {
    ok: true, trace_id: 'e2e-auto', scene: 'oven', fallback: { status: 'not_needed' },
    items: [
      { source: 'self', ...libraryHit('a', 0.83, '清蒸鲈鱼'), details: { ...libraryHit('a', 0.83, '清蒸鲈鱼').details, outputs_heating: false, region: { label: 'food', score: 0.88, box: [40, 20, 120, 70] } } },
      { source: 'recipe', tags: '荷塘小炒', description: '', original_url: null, similarity: null, details: {} },
    ],
  },
}
const scene = (id: number, code: string, name: string) => ({
  id, code, name, description: null, include_all: code === 'general', outputs_heating: false, is_active: true, member_count: 0, created_at: null, labels: [], rules: [],
})

interface ToolCall {
  url: URL
  multipart: boolean
  filename: boolean
  /** The multipart text fields, or the JSON body. */
  fields: Record<string, unknown>
}
type Answer = { status: number; json: unknown }

/** The text fields of a multipart body (the file part aside), or a JSON body. */
function fieldsOf(body: string, contentType: string): Record<string, unknown> {
  if (contentType.startsWith('application/json')) return JSON.parse(body) as Record<string, unknown>
  return Object.fromEntries([...body.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)\r\n/g)].map(([, name, value]) => [name, value]))
}

/** recipe, auto: one answer for every call, or one per call in turn (the last one repeats). */
async function mockApi(
  page: Page, gdino: Answer = { status: 200, json: DETECTIONS }, recipe: Answer | Answer[] = { status: 200, json: RECIPE },
  auto: Answer | Answer[] = { status: 200, json: TRACE },
) {
  const calls: ToolCall[] = []
  const recipeAnswers = Array.isArray(recipe) ? [...recipe] : [recipe]
  const autoAnswers = Array.isArray(auto) ? [...auto] : [auto]
  const nextAuto = () => (autoAnswers.length > 1 ? autoAnswers.shift()! : autoAnswers[0])
  const answers: Record<string, () => Answer> = {
    '/api/tools/gdino': () => gdino,
    '/api/tools/segment': () => ({ status: 200, json: SEGMENTATION }),
    '/api/tools/recipe': () => (recipeAnswers.length > 1 ? recipeAnswers.shift()! : recipeAnswers[0]),
    '/api/tools/auto-search/file': nextAuto,
    '/api/tools/auto-search/url': nextAuto,
  }
  await page.route('https://cdn.test/**', route => route.fulfill({ contentType: 'image/png', body: QUERY }))
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname === '/api/ping') return route.fulfill({ json: { ok: true, max_image_bytes: 15 * 1024 * 1024 } })
    if (url.pathname === '/api/enums') return route.fulfill({ json: { ok: true, enums: [] } })
    if (url.pathname === '/api/scenes') return route.fulfill({ json: { ok: true, scenes: [scene(1, 'general', '通用'), scene(2, 'oven', '一体机')], default_scene: 'general' } })
    const answer = answers[url.pathname]?.()
    if (!answer) return route.abort('blockedbyclient')
    const contentType = request.headers()['content-type'] ?? ''
    calls.push({
      url,
      multipart: contentType.startsWith('multipart/form-data'),
      filename: (request.postDataBuffer()?.toString('latin1') ?? '').includes('name="file"; filename="dish.png"'),
      fields: fieldsOf(request.postDataBuffer()?.toString('utf8') ?? '', contentType),
    })
    return route.fulfill({ status: answer.status, json: answer.json })
  })
  return calls
}

async function openTools(page: Page) {
  await page.goto('/?view=search')
  const toggle = page.getByRole('button', { name: '展开导航', exact: true })
  if (await toggle.isVisible()) await toggle.click()
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '模型工具' }).click()
  return page.getByRole('region', { name: '模型工具' })
}

/** RGBA of one pixel of the canvas called `label`, in the image's pixels. */
function pixel(page: Page, label: string, x: number, y: number) {
  return page.evaluate(([name, px, py]) => {
    const canvas = document.querySelector<HTMLCanvasElement>(`canvas[aria-label="${name}"]`)
    return canvas ? Array.from(canvas.getContext('2d')!.getImageData(px, py, 1, 1).data) : null
  }, [label, x, y] as const)
}

test('目标检测：模型工具在图搜图下面；按 caption 和阈值调用 GroundingDINO，框画在原图上', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?view=search')
  const items = page.getByRole('navigation', { name: '主导航' }).locator('.nav-item')
  await expect(items.nth(0)).toHaveAccessibleName('图搜图')
  await expect(items.nth(1)).toHaveAccessibleName('模型工具')
  const tools = await openTools(page)
  await expect(page).toHaveURL(/[?&]view=tools(&|$)/)
  await expect(page).toHaveURL(/[?&]tool=gdino(&|$)/)

  const controls = tools.getByRole('region', { name: '调用参数' })
  await expect(controls.getByRole('button', { name: '开始检测' })).toBeDisabled()
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await controls.getByLabel('检测什么').fill('food, plate')
  await controls.getByLabel('box_threshold').fill('0.3')
  await controls.getByRole('button', { name: '开始检测' }).click()

  const result = tools.getByRole('region', { name: '检测结果' })
  await expect(result.getByRole('table', { name: '检测框' }).getByRole('row')).toHaveCount(3)
  // one caption in GroundingDINO's form, the threshold typed, text_threshold left to GROUNDINGDINO_CONFIG
  expect(calls).toHaveLength(1)
  expect(calls[0]).toMatchObject({ multipart: true, filename: true })
  expect(calls[0].url.searchParams.getAll('text_range')).toEqual(['food . plate'])
  expect(calls[0].url.searchParams.get('box_threshold')).toBe('0.3')
  expect(calls[0].url.searchParams.has('text_threshold')).toBe(false)
  // what was used, as the response says
  const summary = result.locator('.mt-summary')
  await expect(summary).toContainText('food . plate')
  await expect(summary).toContainText('0.25')
  await expect(summary).toContainText('160 × 90')

  // boxes in the image's pixels; a label at the top edge goes inside its box
  const rects = result.locator('svg.mt-boxes rect')
  await expect(rects).toHaveCount(2)
  await expect(rects.first()).toHaveAttribute('x', '40')
  await expect(rects.first()).toHaveAttribute('width', '80')
  await expect(rects.first()).toHaveAttribute('height', '50')
  const labels = result.locator('.mt-box-label')
  await expect(labels).toHaveText(['food 0.88', 'plate 0.52'])
  await expect(labels.nth(0)).not.toHaveClass(/is-inside/)
  await expect(labels.nth(1)).toHaveClass(/is-inside/)
  // a row highlights its box
  await result.getByRole('row', { name: /plate/ }).hover()
  await expect(rects.nth(1)).toHaveClass(/is-active/)
  await expect(rects.nth(0)).toHaveClass(/is-dim/)

  // another image: the results of this one go
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles({ ...query, name: 'other.png' })
  await expect(result).toContainText('还没有目标检测结果')
  // 离开这个页面，它自己的参数从地址里去掉（?view= 换成新页面的）
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '图搜图' }).click()
  await expect(page).toHaveURL(/[?&]view=search(&|$)/)
  await expect(page).not.toHaveURL(/[?&]tool=/)
})

test('图像分割：只要 mask（output_vis=false），在浏览器里叠加、描轮廓、抠图和并排', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?view=tools&tool=segment')
  const tools = page.getByRole('region', { name: '模型工具' })
  const controls = tools.getByRole('region', { name: '调用参数' })
  await expect(controls.getByRole('button', { name: '图像分割' })).toHaveAttribute('aria-pressed', 'true')
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await controls.getByRole('button', { name: '开始分割' }).click()

  const result = tools.getByRole('region', { name: '分割结果' })
  await expect(result.locator('.mt-summary')).toContainText('27.8%')
  await expect(result.getByRole('list', { name: 'mask 里的类别' })).toContainText('类别 1')
  expect(calls).toHaveLength(1)
  expect(calls[0].url.pathname).toBe('/api/tools/segment')
  expect(calls[0].url.searchParams.get('output_vis')).toBe('false')
  expect(calls[0]).toMatchObject({ multipart: true, filename: true })

  // 叠加: the dish in the overlay colour, the rest transparent, the layer at the chosen opacity
  await expect.poll(() => pixel(page, '叠加的 mask', 80, 45)).toEqual([34, 197, 94, 255])
  expect(await pixel(page, '叠加的 mask', 5, 5)).toEqual([0, 0, 0, 0])
  const overlay = result.getByRole('img', { name: '叠加的 mask' })
  await expect(overlay).toHaveCSS('opacity', '0.5')
  await result.getByLabel('不透明度').fill('0.8')
  await expect(overlay).toHaveCSS('opacity', '0.8')
  await result.getByLabel('颜色').fill('#ff0000')
  await expect.poll(() => pixel(page, '叠加的 mask', 80, 45)).toEqual([255, 0, 0, 255])

  // 轮廓: the dish's edge, not its inside
  await result.getByRole('button', { name: '轮廓' }).click()
  await expect.poll(() => pixel(page, 'mask 的轮廓', 40, 45)).toEqual([255, 0, 0, 255])
  expect(await pixel(page, 'mask 的轮廓', 80, 45)).toEqual([0, 0, 0, 0])

  // 抠图: the dish's own pixels, nothing around it
  await result.getByRole('button', { name: '抠图' }).click()
  await expect.poll(() => pixel(page, '抠出的前景', 80, 45)).toEqual([234, 128, 52, 255])
  expect(await pixel(page, '抠出的前景', 5, 5)).toEqual([0, 0, 0, 0])

  // 并排: the original next to the mask on its own
  await result.getByRole('button', { name: '并排' }).click()
  await expect(result.getByRole('img', { name: '原图' })).toBeVisible()
  await expect.poll(() => pixel(page, 'mask', 5, 5)).toEqual([15, 23, 42, 255])
  expect(await pixel(page, 'mask', 80, 45)).toEqual([255, 0, 0, 255])

  // the views are drawn here: the server was called once
  expect(calls).toHaveLength(1)
})

test('菜谱识别：按业务搜图的做法识别每个检测框，标出业务搜图会返回的菜名；阈值在浏览器里试', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?view=tools&tool=recipe')
  const tools = page.getByRole('region', { name: '模型工具' })
  const controls = tools.getByRole('region', { name: '调用参数' })
  await expect(controls.getByRole('button', { name: '菜谱识别' })).toHaveAttribute('aria-pressed', 'true')
  await expect(controls).toContainText('AUTO_SEARCH_REGION_CONFIG.caption')
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await controls.getByLabel('检测什么').fill('food, dish')
  await controls.getByLabel('max_regions').fill('25')
  await expect(controls.getByRole('alert')).toHaveText('max_regions 要是 1～20 的整数。')
  await expect(controls.getByRole('button', { name: '开始识别' })).toBeDisabled()
  await controls.getByLabel('max_regions').fill('3')
  await controls.getByRole('button', { name: '开始识别' }).click()

  const result = tools.getByRole('region', { name: '识别结果' })
  await expect(result.getByRole('table', { name: '每个检测框的识别结果' }).getByRole('row')).toHaveCount(3)
  // the parameters typed, the rest left to AUTO_SEARCH_REGION_CONFIG; the threshold is not sent
  expect(calls).toHaveLength(1)
  expect(calls[0].url.pathname).toBe('/api/tools/recipe')
  expect(calls[0]).toMatchObject({ multipart: true, filename: true })
  expect(calls[0].url.searchParams.getAll('text_range')).toEqual(['food . dish'])
  expect(calls[0].url.searchParams.get('max_regions')).toBe('3')
  expect(calls[0].url.searchParams.get('top_k')).toBe('5')
  for (const name of ['box_threshold', 'text_threshold', 'threshold']) expect(calls[0].url.searchParams.has(name)).toBe(false)

  // at the configured threshold: the dish is returned, the plate is not
  const summary = result.locator('.mt-summary')
  await expect(summary).toContainText('荷塘小炒')
  await expect(summary).toContainText('2（检测到 3 个）')
  const outcome = result.locator('.rt-outcome')
  await expect(outcome).toHaveClass(/is-accepted/)
  await expect(outcome.locator('.rt-name')).toHaveText(['荷塘小炒'])
  const rects = result.locator('svg.rt-boxes rect')
  await expect(rects).toHaveCount(2)
  await expect(rects.nth(0)).not.toHaveClass(/is-rejected/)
  await expect(rects.nth(1)).toHaveClass(/is-rejected/)
  await expect(result.locator('.mt-box-label')).toHaveText(['#1 荷塘小炒 0.971', '#2 玉米面 0.924'])
  const rows = result.getByRole('table', { name: '每个检测框的识别结果' }).locator('tbody tr')
  await expect(rows.nth(0)).toContainText('会返回')
  await expect(rows.nth(0)).toContainText('清蒸鲈鱼 0.903')
  await expect(rows.nth(1)).toContainText('低于阈值')
  await expect(rows.nth(1)).toContainText('−0.0260')
  // what the model was given: the box's crop, letterboxed
  await expect(result.getByRole('img', { name: '#1 检测框的裁剪图（模型的输入）' }).locator('svg')).toHaveAttribute('viewBox', '40 20 80 50')
  // a row highlights its box
  await rows.nth(1).hover()
  await expect(rects.nth(1)).toHaveClass(/is-active/)
  await expect(rects.nth(0)).toHaveClass(/is-dim/)
  // the whole image, for comparison
  const whole = result.getByRole('region', { name: '整张图的识别结果' })
  await expect(whole).toContainText('玉米面')
  await expect(whole).toContainText('0.9000')

  // a lower threshold takes the plate's dish too; a higher one takes nothing — without calling again
  const threshold = result.getByLabel('菜谱阈值的数值')
  await expect(threshold).toHaveValue('0.95')
  await threshold.fill('0.92')
  await expect(outcome.locator('.rt-name')).toHaveText(['荷塘小炒', '玉米面'])
  await expect(rects.nth(1)).not.toHaveClass(/is-rejected/)
  await expect(summary).toContainText('荷塘小炒、玉米面')
  await threshold.fill('0.98')
  await expect(outcome).not.toHaveClass(/is-accepted/)
  await expect(outcome).toContainText('没有框过阈值 0.98，业务搜图不会给出菜谱卡。')
  await expect(outcome).toContainText('最接近的是 #1 的「荷塘小炒」0.9712，还差 0.0088。')
  await expect(rects.nth(0)).toHaveClass(/is-rejected/)
  // the slider moves the same threshold
  const slider = result.getByLabel('菜谱阈值', { exact: true })
  await slider.focus()
  await page.keyboard.press('ArrowLeft')
  await expect(threshold).toHaveValue('0.979')
  await result.getByRole('button', { name: '恢复配置值 0.95' }).click()
  await expect(threshold).toHaveValue('0.95')
  await expect(outcome.locator('.rt-name')).toHaveText(['荷塘小炒'])
  await expect(result.getByRole('button', { name: /恢复配置值/ })).toHaveCount(0)
  expect(calls).toHaveLength(1)
})

test('菜谱识别没有开启时说明原因；没有可识别的框时说业务搜图不会给出菜谱卡', async ({ page }) => {
  await mockApi(page, undefined, [
    { status: 503, json: { ok: false, error: 'NOT_READY', detail: 'recipe model is disabled or not initialized', trace_id: 'e2e-recipe' } },
    { status: 200, json: { ...RECIPE, detected: 2, regions: [], names: [] } },
  ])
  await page.goto('/?view=tools&tool=recipe')
  const tools = page.getByRole('region', { name: '模型工具' })
  const controls = tools.getByRole('region', { name: '调用参数' })
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await controls.getByRole('button', { name: '开始识别' }).click()
  await acknowledgeNotice(page, 'recipe model is disabled or not initialized', 'error')
  await expect(tools.getByRole('region', { name: '识别结果' })).toContainText('还没有菜谱识别结果')

  // GroundingDINO found boxes, all too small to use: no recipe card, whatever the whole image looks like
  await controls.getByRole('button', { name: '开始识别' }).click()
  const result = tools.getByRole('region', { name: '识别结果' })
  await expect(result.locator('.rt-outcome')).toContainText('没有可识别的检测框，业务搜图不会给出菜谱卡')
  await expect(result.locator('.rt-outcome')).toContainText('GroundingDINO 给了 2 个框，都因边长小于 16 像素被丢掉。')
  await expect(result.getByRole('table')).toHaveCount(0)
  await expect(result.getByRole('region', { name: '整张图的识别结果' })).toContainText('玉米面')
})

test('阈值超出 0～1 时不能调用；模型没有加载时说明原因', async ({ page }) => {
  await mockApi(page, { status: 503, json: { ok: false, error: 'NOT_READY', detail: 'GroundingDINO is disabled or not initialized', trace_id: 'e2e-gdino' } })
  const tools = await openTools(page)
  const controls = tools.getByRole('region', { name: '调用参数' })
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)

  await controls.getByLabel('text_threshold').fill('1.5')
  await expect(controls.getByRole('alert')).toHaveText('阈值要在 0～1 之间。')
  await expect(controls.getByRole('button', { name: '开始检测' })).toBeDisabled()
  await controls.getByLabel('text_threshold').fill('')
  await expect(controls.getByRole('alert')).toHaveCount(0)

  await controls.getByRole('button', { name: '开始检测' }).click()
  await acknowledgeNotice(page, 'GroundingDINO is disabled or not initialized', 'error')
  await expect(tools.getByRole('region', { name: '检测结果' })).toContainText('还没有目标检测结果')
  await expect(controls.getByRole('button', { name: '开始检测' })).toBeEnabled()
})

test('业务搜图：按接口跑一遍，列出每一步的参数和结果，没有结果的差在哪里', async ({ page }) => {
  const calls = await mockApi(page)
  await page.goto('/?view=tools&tool=auto')
  const tools = page.getByRole('region', { name: '模型工具' })
  const controls = tools.getByRole('region', { name: '调用参数' })
  await expect(controls.getByRole('button', { name: '业务搜图' })).toHaveAttribute('aria-pressed', 'true')
  const run = controls.getByRole('button', { name: '开始排查' })
  await expect(run).toBeDisabled()
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await expect(run).toBeEnabled()

  // the interface's own parameters, checked the way it checks them
  await controls.getByLabel('top_k').fill('21')
  await expect(controls.getByRole('alert')).toHaveText('top_k 要是 1～20 的整数。')
  await expect(run).toBeDisabled()
  await controls.getByLabel('top_k').fill('8')
  // the two similarity thresholds are configured values (业务搜图 takes none), replaced here for one call
  await expect(controls.getByLabel('整图阈值')).toHaveAttribute('placeholder', '配置值')
  await controls.getByLabel('整图阈值').fill('0.2')
  await expect(controls.getByRole('alert')).toHaveText('整图阈值要是 0 或 0.30～1。')
  await expect(run).toBeDisabled()
  await controls.getByLabel('整图阈值').fill('0.6')
  await controls.getByLabel('场景', { exact: true }).selectOption('oven')
  // Global is paid: off unless asked for
  await expect(controls.getByRole('checkbox', { name: /Global 兜底/ })).not.toBeChecked()
  // configured values replaced for this call only
  await controls.getByText('换检测参数和菜谱阈值').click()
  await controls.getByLabel('检测什么').fill('food, dish')
  await controls.getByLabel('max_regions').fill('2')
  await controls.getByLabel('菜谱阈值').fill('1.5')
  await controls.getByText('换检测参数和菜谱阈值').click() // closed: its title still says why the call is off
  await expect(controls.locator('.as-overrides > summary')).toContainText('有的值不对')
  await expect(run).toBeDisabled()
  await controls.getByText('换检测参数和菜谱阈值').click()
  await controls.getByLabel('菜谱阈值').fill('0.9')
  await expect(controls.locator('.as-overrides > summary')).toContainText('已换 3 项')
  await run.click()

  const result = tools.getByRole('region', { name: '每一步的参数和结果' })
  await expect(result.locator('.as-conclusion')).toHaveText('整图没有达到阈值的结果，返回区域搜索的 1 条结果和菜谱识别的一条结果。')
  expect(calls).toHaveLength(1)
  expect(calls[0].url.pathname).toBe('/api/tools/auto-search/file')
  expect(calls[0]).toMatchObject({ multipart: true, filename: true })
  // what is left blank is left to the server and its configuration
  expect(calls[0].fields).toEqual({
    scene: 'oven', global_fallback: 'false', top_k: '8', full_score_threshold: '0.6', caption: 'food . dish', max_regions: '2', recipe_threshold: '0.9',
  })

  // 1: the closest images with what they lack
  const whole = result.getByRole('region', { name: '第 1 步 整图搜索' })
  await expect(whole).toContainText('没有达到整图阈值 0.6 的图：最相近的一张相似度 0.5812，还差 0.0188。')
  await expect(whole.locator('.as-params > div', { hasText: '整图阈值' })).toContainText('0.6本次')
  await expect(whole.locator('.as-params')).toContainText('一体机（oven）')
  await expect(whole.locator('.as-params')).toContainText('food_images_v2')
  await expect(whole).toContainText('embedding推理 45 ms，vector搜索 12 ms，后处理 3 ms')
  const closest = whole.getByRole('list', { name: '整图最相近的图' }).getByRole('listitem')
  await expect(closest).toHaveCount(2)
  await expect(closest.first()).toContainText('清蒸鲈鱼')
  await expect(closest.first()).toContainText('−0.0188')
  await expect(closest.first()).toContainText('低于阈值')
  await expect(closest.first().getByRole('link')).toHaveAttribute('href', 'https://cdn.test/d.jpg')

  // 2: every box, the used ones numbered, the others with why not; given values are marked
  const detection = result.getByRole('region', { name: '第 2 步 目标检测' })
  await expect(detection).toContainText('GroundingDINO 给出 4 个框，用到 2 个；没用上的：1 个边长小于 16 像素，1 个排在 max_regions（2）之后。')
  await expect(detection.locator('.as-params > div', { hasText: 'caption' })).toContainText('本次')
  await expect(detection.locator('.as-params > div', { hasText: 'box_threshold' })).not.toContainText('本次')
  await expect(detection.locator('.mt-box-label')).toHaveText(['#1 food 0.88', 'crumb 0.70', '#2 dish 0.52', 'food 0.41'])
  const rects = detection.locator('svg.mt-boxes rect')
  await expect(rects.nth(0)).not.toHaveClass(/is-rejected/)
  await expect(rects.nth(1)).toHaveClass(/is-rejected/)
  const rows = detection.getByRole('table', { name: '检测框' }).locator('tbody tr')
  await expect(rows.nth(1)).toContainText('边长小于 16 像素')
  await rows.nth(2).hover()
  await expect(rects.nth(2)).toHaveClass(/is-active/)

  // 3: per box, its crop and the images closest to it; the far ones on request
  const regions = result.getByRole('region', { name: '第 3 步 区域搜索' })
  await expect(regions.getByRole('img', { name: '#2 检测框的裁剪图' })).toHaveAttribute('viewBox', '10 5 140 80')
  const first = regions.getByRole('list', { name: '#1 框最相近的图' }).getByRole('listitem')
  await expect(first).toHaveCount(5)
  await expect(first.first()).toHaveClass(/is-returned/)
  await regions.getByRole('button', { name: '再看 1 张相似度更低的' }).click()
  await expect(first).toHaveCount(6)
  await expect(regions.getByRole('list', { name: '#2 框最相近的图' })).toContainText('另一个框更高')

  // 4: the recipe model's verdict per box at the threshold given
  const recipe = result.getByRole('region', { name: '第 4 步 菜谱识别' })
  await expect(recipe).toContainText('识别出「荷塘小炒」。')
  const dishes = recipe.getByRole('table', { name: '每个检测框的识别结果' }).locator('tbody tr')
  await expect(dishes.nth(0)).toContainText('会返回')
  await expect(dishes.nth(1)).toContainText('−0.0260')

  await expect(result.getByRole('region', { name: '第 5 步 Global 兜底' })).toContainText('前面已经有结果，不用兜底。')
  await expect(result.locator('.as-unused')).toHaveCount(0)

  // what 业务搜图 answers, in its order, and its JSON
  const answer = result.getByRole('region', { name: '业务搜图返回的结果' })
  await expect(answer.locator('.as-answer-items > li')).toHaveCount(2)
  await expect(answer.locator('.source-badge')).toHaveText(['自建 · 区域', '菜谱识别'])
  await answer.getByText('业务搜图的响应（JSON）').click()
  await expect(answer.locator('pre')).toContainText('"trace_id": "e2e-auto"')
  await expect(answer.locator('pre')).not.toContainText('below_threshold')

  // the other tools keep the image; another image drops the trace
  await controls.getByRole('button', { name: '菜谱识别' }).click()
  await expect(controls).toContainText('dish.png')
  await controls.getByRole('button', { name: '业务搜图' }).click()
  await expect(result.locator('.as-steps')).toBeVisible()
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles({ ...query, name: 'other.png' })
  await expect(result).toContainText('还没有业务搜图结果')
})

test('业务搜图的阈值调节：拖动整图、区域阈值直接看结果怎么变，再按这组阈值重新运行', async ({ page }) => {
  // what the server answers to the rerun: whole 0.8 (configured, not sent), region 0.9 (sent)
  const rerun = {
    ...TRACE, trace_id: 'e2e-auto-2',
    request: { ...TRACE.request, full_score_threshold: null, region_score_threshold: 0.9 },
    search: { ...TRACE.search, full_score_threshold: 0.8, region_score_threshold: 0.9 },
    region_search: { ...TRACE.region_search, results: 0, regions: TRACE.region_search.regions.map(region => ({ ...region, candidates: region.candidates.map(item => ({ ...item, status: 'below_threshold' })) })) },
    answer: { ...TRACE.answer, trace_id: 'e2e-auto-2', items: [TRACE.answer.items[1]] },
  }
  const calls = await mockApi(page, undefined, undefined, [{ status: 200, json: TRACE }, { status: 200, json: rerun }])
  await page.goto('/?view=tools&tool=auto')
  const controls = page.getByRole('region', { name: '调用参数' })
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await controls.getByLabel('整图阈值').fill('0.6')
  await controls.getByRole('button', { name: '开始排查' }).click()

  const result = page.getByRole('region', { name: '每一步的参数和结果' })
  const tuner = result.getByRole('region', { name: '阈值调节' })
  const conclusion = result.locator('.as-conclusion')
  const answer = result.getByRole('region', { name: '业务搜图返回的结果' })
  await expect(tuner).toContainText('配置值（AUTO_SEARCH_CONFIG）：整图 0.8，区域 0.55')
  await expect(tuner.getByLabel('整图阈值的数值')).toHaveValue('0.6')
  await expect(tuner.getByLabel('区域阈值的数值')).toHaveValue('0.55')
  await expect(tuner).toContainText('整图 0 条')
  await expect(tuner).toContainText('区域合并后 1 条')

  // a lower whole-image threshold (the slider): the closest image (0.5812) comes back and 业务搜图 stops there
  await tuner.getByLabel('整图阈值', { exact: true }).fill('0.5')
  await expect(conclusion).toContainText('返回整图搜索的 1 条结果。业务搜图到这里就结束了，后面几步的结果不用。')
  await expect(conclusion).toContainText('按调节后的阈值（整图 0.5，区域 0.55）推算，没有重新调用。')
  await expect(tuner.getByLabel('整图阈值的数值')).toHaveValue('0.5')
  await expect(tuner).toContainText('整图 1 条')
  await expect(tuner).toContainText('区域合并后 1 条（业务搜图用不到）')
  const whole = result.getByRole('region', { name: '第 1 步 整图搜索' })
  await expect(whole.locator('.as-params > div', { hasText: '整图阈值' })).toContainText('0.5调节中')
  await expect(whole.getByRole('list', { name: '整图最相近的图' }).getByRole('listitem').first()).toContainText('返回')
  for (const name of ['第 2 步 目标检测', '第 3 步 区域搜索', '第 4 步 菜谱识别']) await expect(result.getByRole('region', { name })).toContainText('业务搜图不走这一步')
  await expect(answer.locator('.source-badge')).toHaveText(['自建'])
  await expect(answer).toContainText('按调节后的阈值')
  // no whole-image threshold: everything close comes back
  await tuner.getByRole('checkbox', { name: '不设阈值' }).first().check()
  await expect(conclusion).toContainText('返回整图搜索的 2 条结果。')
  await expect(tuner.getByLabel('整图阈值', { exact: true })).toBeDisabled()
  await tuner.getByRole('checkbox', { name: '不设阈值' }).first().uncheck()
  await expect(tuner.getByLabel('整图阈值的数值')).toHaveValue('0.5')

  // back to the call's, then a stricter region threshold: only the recipe card is left
  await tuner.getByRole('button', { name: /^回到这次调用的阈值/ }).click()
  await expect(conclusion).toHaveText('整图没有达到阈值的结果，返回区域搜索的 1 条结果和菜谱识别的一条结果。')
  await tuner.getByLabel('区域阈值的数值').fill('0.9')
  await expect(conclusion).toContainText('整图没有达到阈值的结果，返回菜谱识别的一条结果。')
  await expect(result.getByRole('region', { name: '第 3 步 区域搜索' })).toContainText('没有达到区域阈值 0.9 的图：最相近的一张（#1 框搜到的）相似度 0.8300，还差 0.0700。')
  await expect(answer.locator('.source-badge')).toHaveText(['菜谱识别'])
  // a value out of range is not taken
  await tuner.getByLabel('区域阈值的数值').fill('0.2')
  await expect(tuner.getByLabel('区域阈值的数值')).toHaveAttribute('aria-invalid', 'true')
  await expect(conclusion).toContainText('返回菜谱识别的一条结果。')
  await tuner.getByLabel('区域阈值的数值').fill('0.9')
  expect(calls).toHaveLength(1) // all of it in the browser

  // the configured whole-image threshold with the region threshold tried: run again with them
  await tuner.getByLabel('整图阈值的数值').fill('0.8')
  await tuner.getByRole('button', { name: '按这组阈值重新运行' }).click()
  await expect(result.getByRole('region', { name: '阈值调节' }).getByLabel('区域阈值的数值')).toHaveValue('0.9')
  expect(calls).toHaveLength(2)
  // the configured value is left blank, as on the left
  expect(calls[1].fields).toEqual({ scene: 'general', global_fallback: 'false', region_score_threshold: '0.9' })
  await expect(controls.getByLabel('整图阈值')).toHaveValue('')
  await expect(controls.getByLabel('区域阈值')).toHaveValue('0.9')
  await expect(conclusion).toHaveText('整图没有达到阈值的结果，返回菜谱识别的一条结果。')
  await expect(result.locator('.as-tuned')).toHaveCount(0)
  await expect(result.getByRole('region', { name: '第 3 步 区域搜索' }).locator('.as-params > div', { hasText: '区域阈值' })).toContainText('0.9本次')
})

test('业务搜图：整图有结果时标出业务搜图不走的几步；没做的步骤说明原因', async ({ page }) => {
  await mockApi(page, undefined, undefined, { status: 200, json: {
    ...TRACE,
    whole_image: { ...TRACE.whole_image, results: 1, candidates: [near('d', 0.91, 'returned'), near('gone', 0.8, 'not_found')] },
    detection: { ...TRACE.detection, used: false },
    region_search: { ...TRACE.region_search, used: false },
    recipe: { ...TRACE.recipe, used: false, status: 'skipped', reason: '菜谱识别模型未就绪：FileNotFoundError: robam_model.onnx', regions: [], names: [], timing: [] },
    answer: { ...TRACE.answer, items: [{ source: 'self', ...libraryHit('d', 0.91, '清蒸鲈鱼') }] },
  } })
  await page.goto('/?view=tools&tool=auto')
  const controls = page.getByRole('region', { name: '调用参数' })
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await controls.getByRole('button', { name: '开始排查' }).click()
  const result = page.getByRole('region', { name: '每一步的参数和结果' })
  await expect(result.locator('.as-conclusion')).toHaveText('返回整图搜索的 1 条结果。业务搜图到这里就结束了，后面几步的结果不用。')
  await expect(result.getByRole('region', { name: '第 1 步 整图搜索' })).toContainText('另有 1 张在向量库里排得上，但数据库里查不到')
  // the steps that ran for this page only say so; one that did not run says why instead
  for (const name of ['第 2 步 目标检测', '第 3 步 区域搜索']) await expect(result.getByRole('region', { name })).toContainText('业务搜图不走这一步')
  const recipe = result.getByRole('region', { name: '第 4 步 菜谱识别' })
  await expect(recipe).toContainText('没有做：菜谱识别模型未就绪：FileNotFoundError: robam_model.onnx')
  await expect(recipe).not.toContainText('业务搜图不走这一步')
  await expect(result.locator('.as-step.is-unused')).toHaveCount(4)
})

test('业务搜图的图片链接：由服务端下载；浏览器打不开源站的图时用后端代理', async ({ page }) => {
  const calls = await mockApi(page, undefined, undefined, { status: 200, json: { ...TRACE, image: { ...TRACE.image, source: 'url', name: 'https://img.test/dish.png' } } })
  await page.route('https://img.test/**', route => route.abort('blockedbyclient'))
  const proxied: string[] = []
  await page.route(url => url.pathname === '/api/images/download', route => {
    proxied.push(new URL(route.request().url()).searchParams.get('url') ?? '')
    return route.fulfill({ contentType: 'image/png', body: QUERY })
  })
  await page.goto('/?view=tools&tool=auto')
  const controls = page.getByRole('region', { name: '调用参数' })
  await controls.getByRole('button', { name: '图片链接' }).click()
  const run = controls.getByRole('button', { name: '开始排查' })
  const link = controls.getByRole('textbox', { name: '图片地址' })
  await link.fill('ftp://img.test/dish.png')
  await expect(run).toBeDisabled()
  await link.fill('https://img.test/dish.png')
  await expect(controls).toContainText('浏览器加载不出这个链接的预览，不影响服务端下载。')
  expect(proxied).toEqual([]) // typing never makes the server download
  await link.press('Enter')

  const result = page.getByRole('region', { name: '每一步的参数和结果' })
  await expect(result.locator('.as-steps')).toBeVisible()
  expect(calls).toHaveLength(1)
  expect(calls[0].url.pathname).toBe('/api/tools/auto-search/url')
  expect(calls[0].fields).toEqual({ image_url: 'https://img.test/dish.png', scene: 'general', global_fallback: false })
  // the boxes are drawn over the API's copy of the image
  const shown = result.getByRole('img', { name: '查询图和检测框' })
  await expect(shown).toHaveAttribute('src', /\/api\/images\/download\?url=https%3A%2F%2Fimg\.test%2Fdish\.png$/)
  await expect.poll(() => shown.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(160)
  await expect(result.locator('.mt-warning')).toHaveCount(0)

  // another link: the previous trace goes; a tool that takes no link goes back to the image
  await link.fill('https://img.test/other.png')
  await expect(result).toContainText('还没有业务搜图结果')
  await controls.getByRole('button', { name: '目标检测' }).click()
  await expect(controls).toContainText('点击上传，或拖拽图片至此')
  await expect(controls.getByRole('button', { name: '开始检测' })).toBeDisabled()
})

test('业务搜图失败时给出接口的错误，和业务搜图接口一样', async ({ page }) => {
  await mockApi(page, undefined, undefined, { status: 403, json: { ok: false, error: 'FORBIDDEN_HOST', detail: 'Only public addresses can be downloaded.', trace_id: 'e2e-auto' } })
  await page.route('https://img.test/**', route => route.fulfill({ contentType: 'image/png', body: QUERY }))
  await page.goto('/?view=tools&tool=auto')
  const controls = page.getByRole('region', { name: '调用参数' })
  await controls.getByRole('button', { name: '图片链接' }).click()
  await controls.getByRole('textbox', { name: '图片地址' }).fill('https://img.test/dish.png')
  await controls.getByRole('button', { name: '开始排查' }).click()
  await acknowledgeNotice(page, '业务搜图失败（HTTP 403 · FORBIDDEN_HOST）：Only public addresses can be downloaded.', 'error')
  await expect(page.getByRole('region', { name: '每一步的参数和结果' })).toContainText('还没有业务搜图结果')
  await expect(controls.getByRole('button', { name: '开始排查' })).toBeEnabled()
})

test('业务搜图：都没有结果时看到 Global 兜底的参数和结果', async ({ page }) => {
  const global = { source: 'global', tags: '番茄炒蛋', description: '', original_url: 'https://cdn.test/global.jpg', similarity: null,
    details: { rank: 1, page_url: null, site: null, images: [{ image_url: 'https://cdn.test/global.jpg', thumbnail_url: 'https://down.test/global.webp', alt: null, width: 16, height: 9 }], document_info: null } }
  await mockApi(page, undefined, undefined, { status: 200, json: {
    ...TRACE,
    region_search: { ...TRACE.region_search, results: 0, regions: TRACE.region_search.regions.map(region => ({ ...region, candidates: [near('a', 0.5, 'below_threshold')] })) },
    recipe: { ...TRACE.recipe, threshold: 0.98, names: [] },
    fallback: { ...TRACE.fallback, status: 'hit', results: 1, timing: [{ name: 'global搜索', ms: 1204 }, { name: '后处理', ms: 3 }] },
    answer: { ...TRACE.answer, fallback: { status: 'hit' }, items: [global] },
  } })
  // a Global result is not a library image: a thumbnail that fails falls back to its original, never to /api/images/{id}
  await page.route('https://down.test/**', route => route.abort('blockedbyclient'))
  const readBack: string[] = []
  await page.route(url => url.pathname.startsWith('/api/images/'), route => { readBack.push(route.request().url()); return route.abort('blockedbyclient') })
  await page.goto('/?view=tools&tool=auto')
  const controls = page.getByRole('region', { name: '调用参数' })
  await controls.getByLabel('选择图片', { exact: true }).setInputFiles(query)
  await controls.getByRole('checkbox', { name: /Global 兜底/ }).check()
  await controls.getByRole('button', { name: '开始排查' }).click()
  const result = page.getByRole('region', { name: '每一步的参数和结果' })
  await expect(result.locator('.as-conclusion')).toHaveText('自建库和菜谱识别都没有结果，返回现网 Global 的 1 条结果。')
  await expect(result.getByRole('region', { name: '第 4 步 菜谱识别' })).toContainText('没有框过菜谱阈值 0.98。最接近的是 #1 的「荷塘小炒」0.9712，还差 0.0088。')
  const fallback = result.getByRole('region', { name: '第 5 步 Global 兜底' })
  await expect(fallback).toContainText('Global 返回 1 条。')
  await expect(fallback.locator('.as-params')).toContainText('上游超时')
  await expect(fallback).toContainText('global搜索 1.20 s')
  const answer = result.getByRole('region', { name: '业务搜图返回的结果' })
  await expect(answer.locator('.source-badge')).toHaveText(['Global'])
  await answer.scrollIntoViewIfNeeded()
  await expect(answer.getByRole('img', { name: '番茄炒蛋' })).toHaveAttribute('src', 'https://cdn.test/global.jpg')
  expect(readBack).toEqual([])
})
