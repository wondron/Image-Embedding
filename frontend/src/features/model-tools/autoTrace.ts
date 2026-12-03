import {
  toAutoSearchResponse, toSearchImage, type SearchFallbackStatus, type SearchImage, type SearchResponse,
} from '../../entities/search-result'
import type {
  AutoSearchTraceResponseWire, SearchHitWire, TraceBoxWire, TraceCandidateWire, TraceStepWire, TraceTimingWire,
} from '../../shared/api'
import { asBoolean, asFiniteNumber, asId, asInteger, asText, asTextList, untrusted, untrustedList, type Untrusted } from '../../shared/lib/parse'
import { cosine, formatThreshold, isRecognised, size, toCandidates, toDetection, unit, type Detection, type RecipeRegion } from './model'

/**
 * 业务搜图 step by step (POST /api/tools/auto-search/*): what each step was given and what it found. The
 * server runs 业务搜图's own code, so `answer` is what POST /api/search/auto/* returns. Once the whole
 * image has hits, 业务搜图 stops there; here the later steps still run, with `used` false.
 */

export interface StepTiming {
  name: string
  ms: number
}

export interface TraceStep {
  status: 'done' | 'failed' | 'skipped'
  /** Why it failed or did not run. */
  reason: string | null
  /** Whether 业务搜图 comes to this step. */
  used: boolean
  timing: StepTiming[]
}

/** What became of a library image close to the query. */
export type CandidateStatus = 'returned' | 'below_threshold' | 'not_found' | 'duplicate' | 'over_top_k'

export interface TraceCandidate {
  id: string
  similarity: number
  status: CandidateStatus
  /** null when the database does not have it (not_found). */
  image: SearchImage | null
}

export type BoxStatus = 'used' | 'too_small' | 'over_limit'

export interface TraceBox extends Detection {
  status: BoxStatus
}

/** One used box's crop searched in the library. */
export interface TraceRegion {
  box: TraceBox
  /** null when the search of this box worked. */
  error: string | null
  elapsedMs: number
  candidates: TraceCandidate[]
}

export interface AutoTrace {
  traceId: string
  elapsedMs: number
  timing: StepTiming[]
  image: { source: 'file' | 'url'; name: string; bytes: number; width: number; height: number }
  /** What the request left out (null) was filled in by the server. */
  request: {
    scene: string | null
    scoreThreshold: number | null
    globalFallback: boolean
    caption: string | null
    boxThreshold: number | null
    textThreshold: number | null
    maxRegions: number | null
    recipeThreshold: number | null
  }
  /** What the library is searched with, the whole image and every box alike. */
  search: {
    scene: string
    sceneName: string | null
    topK: number
    /** 0: none. */
    scoreThreshold: number
    model: string
    collection: string
    dim: number
    distance: string
    encoder: { modelPath: string; inputSize: number[]; interpolation: string; outputName: string }
  }
  whole: TraceStep & { results: number; candidates: TraceCandidate[] }
  detection: TraceStep & {
    caption: string | null
    boxThreshold: number | null
    textThreshold: number | null
    maxRegions: number | null
    minSide: number
    detector: {
      modelPath: string
      shortSide: number
      maxSize: number
      nmsThreshold: number | null
      nmsAgnostic: boolean
      containerMinChildren: number
      containerContainRatio: number
      containerMinCoverage: number
    } | null
    /** Highest confidence first. */
    boxes: TraceBox[]
  }
  regionSearch: TraceStep & { jpegQuality: number; results: number; regions: TraceRegion[]; perBoxTiming: StepTiming[] }
  recipe: TraceStep & {
    threshold: number | null
    modelPath: string | null
    labelsPath: string | null
    /** One per used box. */
    regions: RecipeRegion[]
    names: string[]
  }
  fallback: {
    status: SearchFallbackStatus
    error: string | null
    detail: string | null
    searchNum: number
    timeoutS: number | null
    filterEnabled: boolean | null
    filterThreshold: number | null
    results: number
    timing: StepTiming[]
  }
  answer: SearchResponse
  /** The response as it came, to copy. */
  body: unknown
}

// -- reading the response ------------------------------------------------------------------

/** The body is not a trace; toAutoTrace turns it into null. */
class Unreadable extends Error {}

function need<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Unreadable('not a trace')
  return value
}

function oneOf<T extends string>(value: unknown, known: readonly T[]): T {
  return need(known.find(entry => entry === value))
}

/** Every entry of an array, read; a body with an entry that is not an object is not a trace. */
function entriesOf<W, T>(value: unknown, read: (raw: Untrusted<W>, index: number) => T): T[] {
  if (!Array.isArray(value)) throw new Unreadable('not a list')
  const entries = untrustedList<W>(value)
  if (entries.length !== value.length) throw new Unreadable('not a list of objects')
  return entries.map((raw, index) => read(raw, index))
}

const readTiming = (value: unknown): StepTiming[] =>
  entriesOf<TraceTimingWire, StepTiming>(value, raw => ({ name: need(asText(raw.name)), ms: need(asFiniteNumber(raw.ms)) }))

function readStep(raw: Untrusted<TraceStepWire>): TraceStep {
  return {
    status: oneOf(raw.status, ['done', 'failed', 'skipped'] as const),
    reason: asText(raw.reason),
    used: need(asBoolean(raw.used)),
    timing: readTiming(raw.timing),
  }
}

const readCandidates = (value: unknown): TraceCandidate[] =>
  entriesOf<TraceCandidateWire, TraceCandidate>(value, (raw, index) => {
    const hit = untrusted<SearchHitWire>(raw.hit)
    return {
      id: need(asId(raw.id)),
      similarity: need(cosine(raw.similarity)),
      status: oneOf(raw.status, ['returned', 'below_threshold', 'not_found', 'duplicate', 'over_top_k'] as const),
      image: hit && toSearchImage(hit, index, { source: 'self' }),
    }
  })

function readTrace(body: unknown): AutoTrace {
  const raw = need(untrusted<AutoSearchTraceResponseWire>(body))
  if (raw.ok !== true) throw new Unreadable('not ok')
  const image = need(untrusted<AutoSearchTraceResponseWire['image']>(raw.image))
  const width = need(size(image.width))
  const height = need(size(image.height))
  const request = need(untrusted<AutoSearchTraceResponseWire['request']>(raw.request))
  const search = need(untrusted<AutoSearchTraceResponseWire['search']>(raw.search))
  const encoder = need(untrusted<AutoSearchTraceResponseWire['search']['encoder']>(search.encoder))
  const whole = need(untrusted<AutoSearchTraceResponseWire['whole_image']>(raw.whole_image))
  const detection = need(untrusted<AutoSearchTraceResponseWire['detection']>(raw.detection))
  const detector = untrusted<NonNullable<AutoSearchTraceResponseWire['detection']['detector']>>(detection.detector)
  const regionSearch = need(untrusted<AutoSearchTraceResponseWire['region_search']>(raw.region_search))
  const recipe = need(untrusted<AutoSearchTraceResponseWire['recipe']>(raw.recipe))
  const fallback = need(untrusted<AutoSearchTraceResponseWire['fallback']>(raw.fallback))

  const boxes = entriesOf<TraceBoxWire, TraceBox>(detection.boxes, box => ({
    ...need(toDetection({ label: box.label, score: box.score, box: box.box }, width, height)),
    status: oneOf(box.status, ['used', 'too_small', 'over_limit'] as const),
  }))
  // The next two steps list one entry per used box, in this order
  const used = boxes.filter(box => box.status === 'used')
  const ofBox = <W, T>(value: unknown, read: (entry: Untrusted<W>, box: TraceBox) => T): T[] =>
    entriesOf<W, T>(value, (entry, index) => read(entry, need(used[index])))

  return {
    traceId: need(asText(raw.trace_id)),
    elapsedMs: need(asFiniteNumber(raw.elapsed_ms)),
    timing: readTiming(raw.timing),
    image: { source: oneOf(image.source, ['file', 'url'] as const), name: asText(image.name) ?? '', bytes: need(asInteger(image.bytes)), width, height },
    request: {
      scene: asText(request.scene),
      scoreThreshold: asFiniteNumber(request.score_threshold),
      globalFallback: need(asBoolean(request.global_fallback)),
      caption: asText(request.caption),
      boxThreshold: unit(request.box_threshold),
      textThreshold: unit(request.text_threshold),
      maxRegions: size(request.max_regions),
      recipeThreshold: unit(request.recipe_threshold),
    },
    search: {
      scene: need(asText(search.scene)),
      sceneName: asText(search.scene_name),
      topK: need(size(search.top_k)),
      scoreThreshold: need(unit(search.score_threshold)),
      model: need(asText(search.model)),
      collection: need(asText(search.collection)),
      dim: need(size(search.dim)),
      distance: need(asText(search.distance)),
      encoder: {
        modelPath: need(asText(encoder.model_path)),
        inputSize: Array.isArray(encoder.input_size) ? encoder.input_size.map(side => need(size(side))) : [],
        interpolation: asText(encoder.interpolation) ?? '',
        outputName: asText(encoder.output_name) ?? '',
      },
    },
    whole: { ...readStep(whole), results: need(asInteger(whole.results)), candidates: readCandidates(whole.candidates) },
    detection: {
      ...readStep(detection),
      caption: asText(detection.caption),
      boxThreshold: unit(detection.box_threshold),
      textThreshold: unit(detection.text_threshold),
      maxRegions: size(detection.max_regions),
      minSide: need(size(detection.min_side)),
      detector: detector && {
        modelPath: need(asText(detector.model_path)),
        shortSide: need(size(detector.short_side)),
        maxSize: need(size(detector.max_size)),
        nmsThreshold: asFiniteNumber(detector.nms_threshold),
        nmsAgnostic: need(asBoolean(detector.nms_agnostic)),
        containerMinChildren: need(asInteger(detector.container_min_children)),
        containerContainRatio: need(asFiniteNumber(detector.container_contain_ratio)),
        containerMinCoverage: need(asFiniteNumber(detector.container_min_coverage)),
      },
      boxes,
    },
    regionSearch: {
      ...readStep(regionSearch),
      jpegQuality: need(size(regionSearch.jpeg_quality)),
      results: need(asInteger(regionSearch.results)),
      regions: ofBox<AutoSearchTraceResponseWire['region_search']['regions'][number], TraceRegion>(regionSearch.regions, (entry, box) => ({
        box,
        error: need(asBoolean(entry.ok)) ? null : [asText(entry.error), asText(entry.detail)].filter(Boolean).join('：') || '搜索失败',
        elapsedMs: need(asFiniteNumber(entry.elapsed_ms)),
        candidates: readCandidates(entry.candidates),
      })),
      perBoxTiming: readTiming(regionSearch.per_box_timing),
    },
    recipe: {
      ...readStep(recipe),
      threshold: unit(recipe.threshold),
      modelPath: asText(recipe.model_path),
      labelsPath: asText(recipe.labels_path),
      regions: ofBox<AutoSearchTraceResponseWire['recipe']['regions'][number], RecipeRegion>(recipe.regions, (entry, box) => ({
        label: box.label, score: box.score, box: box.box, candidates: need(toCandidates(entry.candidates)),
      })),
      names: asTextList(recipe.names),
    },
    fallback: {
      status: oneOf(fallback.status, ['not_needed', 'disabled', 'hit', 'empty', 'failed'] as const),
      error: asText(fallback.error),
      detail: asText(fallback.detail),
      searchNum: need(size(fallback.search_num)),
      timeoutS: asFiniteNumber(fallback.timeout_s),
      filterEnabled: asBoolean(fallback.filter_enabled) ?? null,
      filterThreshold: asFiniteNumber(fallback.filter_threshold),
      results: need(asInteger(fallback.results)),
      timing: readTiming(fallback.timing),
    },
    answer: toAutoSearchResponse(raw.answer),
    body,
  }
}

/** POST /api/tools/auto-search/* body, or null when it is not one (a box outside the image included). */
export function toAutoTrace(body: unknown): AutoTrace | null {
  try {
    return readTrace(body)
  } catch {
    return null // Unreadable, or an `answer` that is not a search response
  }
}

// -- what to say about it ------------------------------------------------------------------

/** Similarities and what they miss the threshold by: four decimals, as the server's log writes them. */
export const formatScore4 = (value: number): string => value.toFixed(4)

/** Milliseconds as people read them: 「45 ms」, 「1.20 s」. */
export function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms < 10 ? Number(ms.toFixed(1)) : Math.round(ms)} ms`
}

/** The step's own time: its stages added up. */
export function stepMs(timing: readonly StepTiming[]): number {
  return timing.reduce((sum, stage) => sum + stage.ms, 0)
}

export interface StepSummary {
  /** good: it found something; none: it ran and found nothing; bad: it failed; off: it did not run. */
  tone: 'good' | 'none' | 'bad' | 'off'
  text: string
}

/** The step failed or did not run: why. null when it ran. */
function notDone(step: TraceStep): StepSummary | null {
  if (step.status === 'failed') return { tone: 'bad', text: `失败：${step.reason ?? '没有给出原因'}` }
  if (step.status === 'skipped') return { tone: 'off', text: `没有做：${step.reason ?? '没有给出原因'}` }
  return null
}

/** Images over the threshold that the database does not have: the vector store is behind it. */
function goneNote(candidates: readonly TraceCandidate[]): string {
  const gone = new Set(candidates.filter(candidate => candidate.status === 'not_found').map(candidate => candidate.id)).size
  return gone ? `另有 ${gone} 张在向量库里排得上，但数据库里查不到（已删除，或不在这个场景里），到「数据核对」查一下。` : ''
}

/** Why none of these candidates is a result: the closest one and what it lacks. */
function closestMiss(candidates: ReadonlyArray<TraceCandidate & { where?: string }>, threshold: number): string {
  const closest = [...candidates].sort((a, b) => b.similarity - a.similarity)[0]
  if (!closest) return '这个场景的向量库里没有图片。'
  const where = closest.where ?? ''
  if (closest.status === 'not_found') {
    return `最相近的一张${where}相似度 ${formatScore4(closest.similarity)}，但数据库里查不到它（已删除，或不在这个场景里），到「数据核对」查一下。`
  }
  return `没有达到阈值的图：最相近的一张${where}相似度 ${formatScore4(closest.similarity)}，离 ${formatThreshold(threshold)} 还差 ${formatScore4(threshold - closest.similarity)}。`
}

export function wholeSummary({ whole, search }: AutoTrace): StepSummary {
  if (whole.results > 0) {
    const found = search.scoreThreshold > 0 ? `${whole.results} 条达到阈值 ${formatThreshold(search.scoreThreshold)}。` : `不设阈值，返回最相近的 ${whole.results} 条。`
    return { tone: 'good', text: found + goneNote(whole.candidates) }
  }
  return { tone: 'none', text: closestMiss(whole.candidates, search.scoreThreshold) }
}

export function detectionSummary({ detection }: AutoTrace): StepSummary {
  const stopped = notDone(detection)
  if (stopped) return stopped
  const count = (status: BoxStatus) => detection.boxes.filter(box => box.status === status).length
  if (!detection.boxes.length) return { tone: 'none', text: `没有检测到「${detection.caption ?? ''}」：所有框的置信度都低于 box_threshold（${detection.boxThreshold ?? '—'}）。` }
  const dropped = [
    count('too_small') ? `${count('too_small')} 个边长小于 ${detection.minSide} 像素` : '',
    count('over_limit') ? `${count('over_limit')} 个排在 max_regions（${detection.maxRegions ?? '—'}）之后` : '',
  ].filter(Boolean)
  const used = count('used')
  return {
    tone: used ? 'good' : 'none',
    text: `GroundingDINO 给出 ${detection.boxes.length} 个框，用到 ${used} 个${dropped.length ? `；没用上的：${dropped.join('，')}` : ''}。`,
  }
}

export function regionSummary({ regionSearch, search }: AutoTrace): StepSummary {
  const stopped = notDone(regionSearch)
  if (stopped) return stopped
  const { regions, results } = regionSearch
  if (!regions.length) return { tone: 'none', text: '没有检测框可搜。' }
  const failed = regions.filter(region => region.error !== null).length
  const note = failed ? `（${failed} 个框搜索失败）` : ''
  if (results > 0) {
    return { tone: 'good', text: `${regions.length} 个框分别搜自建库${note}，合并后 ${results} 条。${goneNote(regions.flatMap(region => region.candidates))}` }
  }
  const found = regions.flatMap((region, index) => region.candidates.map(candidate => ({ ...candidate, where: `（#${index + 1} 框搜到的）` })))
  return { tone: failed === regions.length ? 'bad' : 'none', text: failed === regions.length ? '每个框的搜索都失败了。' : `${closestMiss(found, search.scoreThreshold)}${note}` }
}

export function recipeSummary({ recipe }: AutoTrace): StepSummary {
  const stopped = notDone(recipe)
  if (stopped) return stopped
  if (!recipe.regions.length) return { tone: 'none', text: '没有检测框可识别（业务搜图不会拿整张图去识别）。' }
  if (recipe.names.length) return { tone: 'good', text: `识别出${recipe.names.map(name => `「${name}」`).join('')}。` }
  const threshold = recipe.threshold ?? 0
  const closest = recipe.regions
    .map((region, index) => ({ index, candidate: region.candidates[0] }))
    .filter(entry => entry.candidate && !isRecognised(entry.candidate, threshold))
    .sort((a, b) => b.candidate.score - a.candidate.score)[0]
  return {
    tone: 'none',
    text: `没有框过菜谱阈值 ${formatThreshold(threshold)}。${closest ? `最接近的是 #${closest.index + 1} 的「${closest.candidate.label}」${formatScore4(closest.candidate.score)}，还差 ${formatScore4(threshold - closest.candidate.score)}。` : ''}`,
  }
}

export function fallbackSummary({ fallback }: AutoTrace): StepSummary {
  switch (fallback.status) {
    case 'not_needed': return { tone: 'off', text: '前面已经有结果，不用兜底。' }
    case 'disabled': return { tone: 'off', text: '前面都没有结果，但请求没有开兜底（global_fallback=false）。' }
    case 'hit': return { tone: 'good', text: `Global 返回 ${fallback.results} 条。` }
    case 'empty': return { tone: 'none', text: 'Global 也没有结果。' }
    case 'failed': return { tone: 'bad', text: `失败：${[fallback.error, fallback.detail].filter(Boolean).join('：') || '没有给出原因'}` }
  }
}

/** What 业务搜图 answers, and on account of which step. */
export function conclusion({ whole, answer, fallback }: AutoTrace): StepSummary {
  const count = (test: (item: SearchImage) => boolean) => answer.items.filter(test).length
  if (whole.results > 0) return { tone: 'good', text: `返回整图搜索的 ${whole.results} 条结果。业务搜图到这里就结束了，后面几步的结果不用。` }
  const regions = count(item => item.source === 'self')
  const recipes = count(item => item.source === 'recipe')
  if (regions || recipes) {
    const parts = [regions ? `区域搜索的 ${regions} 条结果` : '', recipes ? '菜谱识别的一条结果' : ''].filter(Boolean)
    return { tone: 'good', text: `整图没有达到阈值的结果，返回${parts.join('和')}。` }
  }
  if (fallback.status === 'hit') return { tone: 'good', text: `自建库和菜谱识别都没有结果，返回现网 Global 的 ${answer.items.length} 条结果。` }
  return { tone: fallback.status === 'failed' ? 'bad' : 'none', text: `返回空结果：${answer.message ?? '没有找到'}` }
}
