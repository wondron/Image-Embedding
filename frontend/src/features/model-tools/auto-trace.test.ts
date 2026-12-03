import { describe, expect, it } from 'vitest'
import {
  conclusion, detectionSummary, fallbackSummary, formatMs, recipeSummary, regionSummary, stepMs, toAutoTrace, wholeSummary,
  type AutoTrace,
} from './autoTrace'

type Body = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const hit = (id: string, similarity: number, category: string) => ({
  tags: category, description: '', original_url: `https://cdn.test/${id}.jpg`, similarity,
  details: { id, category_id: 7, category, scenes: ['general'], label_status: 'verified', images: [{ image_url: `https://cdn.test/${id}.jpg`, thumbnail_url: `https://cdn.test/${id}.webp`, width: 10, height: 8 }] },
})
const candidate = (id: string, similarity: number, status: string, category = '牛排') =>
  ({ id, similarity, status, hit: status === 'not_found' ? null : hit(id, similarity, category) })
const step = (patch: Body = {}) => ({ status: 'done', reason: null, used: true, timing: [], ...patch })

/** A 200 × 100 query: the whole image has nothing over 0.55, the two used boxes do, one dish is recognised. */
function body(change: (body: Body) => void = () => {}): Body {
  const trace: Body = {
    ok: true, trace_id: 't-1', elapsed_ms: 812.4, timing: [{ name: '整图搜索', ms: 60 }, { name: '等待区域搜索', ms: 700 }],
    image: { source: 'file', name: 'dish.png', bytes: 2048, width: 200, height: 100 },
    request: { scene: 'general', top_k: 10, score_threshold: null, global_fallback: false, caption: null, box_threshold: null, text_threshold: null, max_regions: null, recipe_threshold: 0.9 },
    search: {
      scene: 'general', scene_name: '通用', top_k: 10, score_threshold: 0.55, model: 'cls:v2', collection: 'images_v2', dim: 1024, distance: 'cosine',
      encoder: { model_path: 'emb/cls.onnx', input_size: [224, 224], interpolation: 'cubic', output_name: 'cls_emb' },
    },
    whole_image: step({ timing: [{ name: 'embedding推理', ms: 45.1 }, { name: 'vector搜索', ms: 12 }], results: 0, candidates: [candidate('d', 0.5312, 'below_threshold'), candidate('a', 0.41, 'below_threshold')] }),
    detection: step({
      caption: 'food . dish', box_threshold: 0.4, text_threshold: 0.3, max_regions: 2, min_side: 16,
      detector: { model_path: 'gdino.onnx', short_side: 800, max_size: 1333, nms_threshold: 0.5, nms_agnostic: false, container_min_children: 2, container_contain_ratio: 0.9, container_min_coverage: 0.5 },
      boxes: [
        { label: 'crumb', score: 0.875, box: [93, 46, 107, 54], status: 'too_small' },
        { label: 'food', score: 0.75, box: [0, 0, 100, 100], status: 'used' },
        { label: 'dish', score: 0.5, box: [150, 25, 200, 75], status: 'used' },
        { label: 'food', score: 0.44, box: [112, 25, 138, 75], status: 'over_limit' },
      ],
    }),
    region_search: step({
      jpeg_quality: 95, results: 2, per_box_timing: [],
      regions: [
        { ok: true, error: null, detail: null, elapsed_ms: 70.2, candidates: [candidate('a', 0.8, 'returned'), candidate('b', 0.6, 'duplicate')] },
        { ok: true, error: null, detail: null, elapsed_ms: 71, candidates: [candidate('b', 0.7, 'returned'), candidate('d', 0.5, 'below_threshold')] },
      ],
    }),
    recipe: step({
      threshold: 0.95, model_path: 'robam.onnx', labels_path: 'robam.pkl', names: ['清蒸鲈鱼'],
      regions: [
        { accepted: true, candidates: [{ label: '清蒸鲈鱼', score: 0.97 }, { label: '红烧肉', score: 0.6 }] },
        { accepted: false, candidates: [{ label: '玉米面', score: 0.924 }] },
      ],
    }),
    fallback: { status: 'not_needed', error: null, detail: null, search_num: 10, timeout_s: 5, filter_enabled: false, filter_threshold: 0.7, results: 0, timing: [] },
    answer: {
      ok: true, trace_id: 't-1', scene: 'general', fallback: { status: 'not_needed' },
      items: [
        { source: 'self', ...hit('a', 0.8, '牛排') },
        { source: 'self', ...hit('b', 0.7, '牛排') },
        { source: 'recipe', tags: '清蒸鲈鱼', description: '', original_url: null, similarity: null, details: {} },
      ],
    },
  }
  change(trace)
  return trace
}

const read = (change?: (body: Body) => void): AutoTrace => {
  const trace = toAutoTrace(body(change))
  if (!trace) throw new Error('the fixture should be readable')
  return trace
}

describe('reading a 业务搜图 trace', () => {
  it('keeps what each step was given and found, with the later steps paired to the used boxes', () => {
    const raw = body()
    const trace = toAutoTrace(raw)!
    expect(trace.search).toMatchObject({ scene: 'general', sceneName: '通用', topK: 10, scoreThreshold: 0.55, model: 'cls:v2', encoder: { inputSize: [224, 224] } })
    // what the request left out is null; what it gave stays apart from the configured values
    expect(trace.request).toMatchObject({ scoreThreshold: null, caption: null, recipeThreshold: 0.9 })
    expect(trace.whole.candidates.map(item => [item.id, item.similarity, item.status, item.image?.category])).toEqual([
      ['d', 0.5312, 'below_threshold', '牛排'], ['a', 0.41, 'below_threshold', '牛排'],
    ])
    expect(trace.detection.boxes.map(box => box.status)).toEqual(['too_small', 'used', 'used', 'over_limit'])
    // regions[0] belongs to the first used box, not to the first box
    expect(trace.regionSearch.regions.map(region => [region.box.label, region.error, region.elapsedMs])).toEqual([['food', null, 70.2], ['dish', null, 71]])
    expect(trace.recipe.regions.map(region => [region.label, region.box, region.candidates[0].label])).toEqual([
      ['food', [0, 0, 100, 100], '清蒸鲈鱼'], ['dish', [150, 25, 200, 75], '玉米面'],
    ])
    expect(trace.answer.items.map(item => item.source)).toEqual(['self', 'self', 'recipe'])
    expect(trace.body).toBe(raw)
  })

  it('reads an image the database does not have, a box that failed and steps that did not run', () => {
    const trace = read(raw => {
      raw.whole_image.candidates = [candidate('gone', 0.9, 'not_found')]
      raw.region_search.regions[1] = { ok: false, error: 'SEARCH_BAD_IMAGE', detail: 'embed failed', elapsed_ms: 3, candidates: [] }
      raw.recipe = step({ status: 'skipped', reason: '没有开启（RECIPE_DETECT_CONFIG.enabled 为 false）', threshold: null, model_path: null, labels_path: null, regions: [], names: [] })
      raw.detection.detector = null
    })
    expect(trace.whole.candidates[0]).toMatchObject({ id: 'gone', status: 'not_found', image: null })
    expect(trace.regionSearch.regions[1].error).toBe('SEARCH_BAD_IMAGE：embed failed')
    expect([trace.recipe.status, trace.recipe.threshold, trace.detection.detector]).toEqual(['skipped', null, null])
  })

  it('refuses a body that is not a trace', () => {
    const broken: Array<(raw: Body) => void> = [
      raw => { raw.ok = false },
      raw => { delete raw.whole_image },
      raw => { raw.image.width = 0 },
      raw => { raw.search.score_threshold = 2 },
      raw => { raw.whole_image.status = 'maybe' },
      raw => { raw.whole_image.candidates = null },
      raw => { raw.whole_image.candidates[0].similarity = 1.4 },
      raw => { raw.whole_image.candidates[0].status = 'unknown' },
      raw => { raw.detection.boxes[1].box = [0, 0, 100, 400] }, // outside the image
      raw => { raw.detection.boxes[1].status = 'too_small' }, // more regions than used boxes
      raw => { raw.recipe.regions[0].candidates = 'none' },
      raw => { raw.answer = { ok: true } },
    ]
    for (const change of broken) expect(toAutoTrace(body(change))).toBeNull()
    expect(toAutoTrace(null)).toBeNull()
  })
})

describe('what the page says about a trace', () => {
  it('the whole image: how many passed, or what the closest one lacks', () => {
    expect(wholeSummary(read())).toEqual({ tone: 'none', text: '没有达到阈值的图：最相近的一张相似度 0.5312，离 0.55 还差 0.0188。' })
    const found = (raw: Body) => { raw.whole_image.results = 1; raw.whole_image.candidates = [candidate('d', 0.9, 'returned'), candidate('gone', 0.8, 'not_found')] }
    expect(wholeSummary(read(found))).toEqual({
      tone: 'good', text: '1 条达到阈值 0.55。另有 1 张在向量库里排得上，但数据库里查不到（已删除，或不在这个场景里），到「数据核对」查一下。',
    })
    expect(wholeSummary(read(raw => { raw.search.score_threshold = 0; raw.whole_image.results = 2 })).text).toBe('不设阈值，返回最相近的 2 条。')
    expect(wholeSummary(read(raw => { raw.whole_image.candidates = [] })).text).toBe('这个场景的向量库里没有图片。')
    expect(wholeSummary(read(raw => { raw.whole_image.candidates = [candidate('gone', 0.9, 'not_found')] })).text).toContain('最相近的一张相似度 0.9000，但数据库里查不到它')
  })

  it('detection: how many boxes were used and why the others were not', () => {
    expect(detectionSummary(read())).toEqual({ tone: 'good', text: 'GroundingDINO 给出 4 个框，用到 2 个；没用上的：1 个边长小于 16 像素，1 个排在 max_regions（2）之后。' })
    const none = (raw: Body) => { raw.detection.boxes = []; raw.region_search.regions = []; raw.recipe.regions = [] }
    expect(detectionSummary(read(none))).toEqual({ tone: 'none', text: '没有检测到「food . dish」：所有框的置信度都低于 box_threshold（0.4）。' })
    expect(regionSummary(read(none)).text).toBe('没有检测框可搜。')
    expect(recipeSummary(read(none)).text).toBe('没有检测框可识别（业务搜图不会拿整张图去识别）。')
  })

  it('region search: the merged count, or the closest miss and the box it came from', () => {
    expect(regionSummary(read())).toEqual({ tone: 'good', text: '2 个框分别搜自建库，合并后 2 条。' })
    const missed = (raw: Body) => {
      raw.region_search.results = 0
      raw.region_search.regions[0].candidates = [candidate('a', 0.5, 'below_threshold')]
      raw.region_search.regions[1].candidates = [candidate('b', 0.54, 'below_threshold')]
    }
    expect(regionSummary(read(missed))).toEqual({ tone: 'none', text: '没有达到阈值的图：最相近的一张（#2 框搜到的）相似度 0.5400，离 0.55 还差 0.0100。' })
    const failed = { ok: false, error: 'SEARCH_BAD_IMAGE', detail: null, elapsed_ms: 1, candidates: [] }
    expect(regionSummary(read(raw => { missed(raw); raw.region_search.regions[1] = failed })).text).toContain('（#1 框搜到的）相似度 0.5000')
    expect(regionSummary(read(raw => { raw.region_search.results = 0; raw.region_search.regions = [failed, failed] }))).toEqual({ tone: 'bad', text: '每个框的搜索都失败了。' })
  })

  it('菜谱识别: the names, or the closest dish and what it lacks', () => {
    expect(recipeSummary(read())).toEqual({ tone: 'good', text: '识别出「清蒸鲈鱼」。' })
    expect(recipeSummary(read(raw => { raw.recipe.names = []; raw.recipe.threshold = 0.98 }))).toEqual({
      tone: 'none', text: '没有框过菜谱阈值 0.98。最接近的是 #1 的「清蒸鲈鱼」0.9700，还差 0.0100。',
    })
  })

  it('a step that failed or did not run says why', () => {
    const off = (status: string, reason: string) => (raw: Body) => { Object.assign(raw.region_search, { status, reason, results: 0, regions: [] }) }
    expect(regionSummary(read(off('skipped', 'score_threshold=0，只要库里有图，整图就一定有结果')))).toEqual({ tone: 'off', text: '没有做：score_threshold=0，只要库里有图，整图就一定有结果' })
    expect(regionSummary(read(off('failed', 'RuntimeError: CUDA out of memory')))).toEqual({ tone: 'bad', text: '失败：RuntimeError: CUDA out of memory' })
  })

  it('the fallback and the answer as a whole, after the step they come from', () => {
    expect(conclusion(read()).text).toBe('整图没有达到阈值的结果，返回区域搜索的 2 条结果和菜谱识别的一条结果。')
    expect(conclusion(read(raw => { raw.whole_image.results = 3 }))).toEqual({ tone: 'good', text: '返回整图搜索的 3 条结果。业务搜图到这里就结束了，后面几步的结果不用。' })
    const empty = (status: string, extra: Body = {}) => (raw: Body) => {
      Object.assign(raw.fallback, { status, ...extra })
      raw.answer = { ...raw.answer, items: [], fallback: { status, ...extra }, message: '自建库没有达到阈值的结果' }
    }
    const disabled = read(empty('disabled'))
    expect([fallbackSummary(disabled).tone, conclusion(disabled)]).toEqual(['off', { tone: 'none', text: '返回空结果：自建库没有达到阈值的结果' }])
    const failed = read(empty('failed', { error: 'UPSTREAM_TIMEOUT', detail: '上游超时' }))
    expect(fallbackSummary(failed)).toEqual({ tone: 'bad', text: '失败：UPSTREAM_TIMEOUT：上游超时' })
    expect(conclusion(failed).tone).toBe('bad')
    const hitGlobal = read(raw => {
      empty('hit', { results: 1 })(raw)
      raw.answer.items = [{ source: 'global', tags: '番茄', description: '', original_url: 'https://img.test/a.jpg', similarity: null, details: { images: [] } }]
    })
    expect([fallbackSummary(hitGlobal).text, conclusion(hitGlobal).text]).toEqual(['Global 返回 1 条。', '自建库和菜谱识别都没有结果，返回现网 Global 的 1 条结果。'])
  })

  it('adds up a step\'s stages and writes times people read', () => {
    expect(stepMs(read().whole.timing)).toBeCloseTo(57.1)
    expect([0, 0.94, 9.96, 45.4, 999.4, 1204].map(formatMs)).toEqual(['0 ms', '0.9 ms', '10 ms', '45 ms', '999 ms', '1.20 s'])
  })
})
