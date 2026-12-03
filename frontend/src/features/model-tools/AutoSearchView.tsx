import { useState, type CSSProperties, type ReactNode } from 'react'
import { ChefHat, CircleAlert, CircleCheck, CircleSlash, Copy, ImageIcon } from 'lucide-react'
import { storedImageSources, useImageCascade } from '../../entities/image'
import { DEFAULT_SCENE } from '../../entities/scene'
import { AUTO_TOP_K_DEFAULT, SourceBadge, displayCategoryLabel, getThumbnailSources, hasImage, type SearchImage } from '../../entities/search-result'
import { safeHttpUrl } from '../../shared/lib'
import { notify } from '../../shared/ui'
import {
  conclusion, detectionSummary, fallbackSummary, formatMs, formatScore4, recipeSummary, regionSummary, stepMs, wholeSummary,
  type AutoTrace, type BoxStatus, type CandidateStatus, type StepSummary, type StepTiming, type TraceBox, type TraceCandidate,
} from './autoTrace'
import { ImageStage } from './ImageStage'
import { formatThreshold } from './model'
import { RecipeTable } from './RecipeTable'
import './auto-search.css'

const NO_LABEL = '（没有匹配的词）'
/** Box colours: used by the next steps, or not (dashed). */
const USED = '44 86 160'
const DROPPED = '100 116 139'

/** Per box, how many of the closest library images are listed before 「再看…」. */
const REGION_CANDIDATES = 5

const percent = (value: number, total: number) => `${(value / total) * 100}%`
const boxColour = (box: TraceBox) => ({ '--c': box.status === 'used' ? USED : DROPPED }) as CSSProperties

const TONE_ICON = { good: CircleCheck, none: CircleSlash, bad: CircleAlert, off: CircleSlash } as const

const CANDIDATE_TEXT: Readonly<Record<CandidateStatus, { text: string; title: string }>> = {
  returned: { text: '返回', title: '在这一步的结果里' },
  below_threshold: { text: '低于阈值', title: '相似度低于 score_threshold' },
  not_found: { text: '数据库里没有', title: '向量库里有它、相似度也过了阈值，但数据库里没有这张图，或者它不在这个场景里：到「数据核对」查一下' },
  duplicate: { text: '另一个框更高', title: '另一个框也搜到了这张图，而且相似度更高：合并时只留那一条' },
  over_top_k: { text: '排在 top_k 之后', title: '各框的结果合并后按相似度排，它在前 top_k 条之外' },
}

const BOX_TEXT = (status: BoxStatus, minSide: number, maxRegions: number | null): string =>
  status === 'used' ? '用到' : status === 'too_small' ? `边长小于 ${minSide} 像素` : `排在 max_regions（${maxRegions ?? '—'}）之后`

/** One parameter: what it is called in the request or the configuration, and the value used. */
interface Param {
  name: string
  value: ReactNode
  /** Where it comes from, or what it does. */
  title?: string
  /** Given for this call instead of the configured (or default) value. */
  changed?: boolean
}

function Params({ items }: { items: Param[] }) {
  return <dl className="as-params" aria-label="使用的参数">
    {items.map(({ name, value, title, changed }) => <div key={name} title={title}>
      <dt>{name}</dt>
      <dd>{value}{changed && <span className="as-changed" title="这一次请求给的，不是配置值或默认值">本次</span>}</dd>
    </div>)}
  </dl>
}

function Timing({ stages, note }: { stages: readonly StepTiming[]; note?: string }) {
  if (!stages.length) return null
  return <p className="as-timing">耗时：{stages.map(stage => `${stage.name} ${formatMs(stage.ms)}`).join('，')}{note ? `（${note}）` : ''}</p>
}

/**
 * A step of 业务搜图. The rail on the left is drawn through the steps it came to and dashed past the
 * point where it had already answered: those ran for this page only.
 */
function Step({ number, name, summary, used, ms, children }: {
  number: number
  name: string
  summary: StepSummary
  used: boolean
  ms?: number
  children?: ReactNode
}) {
  const Icon = TONE_ICON[summary.tone]
  return <li className={`as-step is-${summary.tone} ${used ? '' : 'is-unused'}`}>
    <span className="as-node" aria-hidden>{number}</span>
    <section aria-label={`第 ${number} 步 ${name}`}>
      <header className="as-step-head">
        <h3>{name}</h3>
        {!used && summary.tone !== 'off' && <span className="as-unused" title="整图有结果时，业务搜图直接返回并取消这一步；这里为了排查照样跑完">业务搜图不走这一步</span>}
        {ms !== undefined && ms > 0 && <span className="as-ms">{formatMs(ms)}</span>}
      </header>
      <p className="as-summary"><Icon size={15} aria-hidden /><span>{summary.text}</span></p>
      {children}
    </section>
  </li>
}

/** What a library image is called in a list: its scene label or category, else its tags. */
const nameOf = (image: SearchImage) => displayCategoryLabel(image) ?? (image.tags || '未标注')

/** A result's thumbnail, linking to its original; a library image is also read back through the API, a Global one is not in the library. */
function Thumbnail({ image, apiBase }: { image: SearchImage; apiBase: string }) {
  const original = safeHttpUrl(image.imageUrl ?? '')
  const thumbnail = useImageCascade(image.source === 'self'
    ? storedImageSources([image.thumbnailUrl ?? image.imageUrl], image.id, 'thumb', apiBase)
    : getThumbnailSources(image))
  const picture = thumbnail.src
    ? <img key={thumbnail.src} src={thumbnail.src} alt={image.source === 'self' ? nameOf(image) : image.title} loading="lazy" decoding="async" referrerPolicy="no-referrer" onLoad={thumbnail.onLoad} onError={thumbnail.onError} />
    : <span className="as-no-image"><ImageIcon size={20} strokeWidth={1.4} aria-hidden />图片暂不可用</span>
  return original
    ? <a className="as-thumb" href={original} target="_blank" rel="noreferrer noopener" title="在新标签页打开原图">{picture}</a>
    : <span className="as-thumb">{picture}</span>
}

/**
 * The library images closest to a query, those that did not make it included, each with why. `limit`:
 * how many to show at first (those over the threshold always are); the rest on request.
 */
function Candidates({ items, threshold, apiBase, label, limit = Infinity }: {
  items: readonly TraceCandidate[]
  threshold: number
  apiBase: string
  label: string
  limit?: number
}) {
  const [all, setAll] = useState(false)
  if (!items.length) return <p className="mt-empty-note">没有相近的图：这个场景的向量库里没有图片。</p>
  const over = items.filter(item => item.status !== 'below_threshold').length // closest first, so they lead the list
  const shown = all ? items : items.slice(0, Math.max(limit, over))
  return <div className="as-candidate-list"><ol className="as-candidates" aria-label={label}>
    {shown.map((item, index) => {
      const { text, title } = CANDIDATE_TEXT[item.status]
      const taken = item.status === 'returned'
      const difference = item.similarity - threshold
      return <li key={item.id} className={taken ? 'is-returned' : ''}>
        {item.image ? <Thumbnail image={item.image} apiBase={apiBase} /> : <span className="as-thumb"><span className="as-no-image">数据库里没有</span></span>}
        <span className="as-candidate-score">
          <span className="as-rank">{index + 1}</span>
          <b>{formatScore4(item.similarity)}</b>
          {threshold > 0 && <small className={difference < 0 ? 'is-below' : ''} title={`和阈值 ${formatThreshold(threshold)} 相差`}>{difference < 0 ? '−' : '+'}{formatScore4(Math.abs(difference))}</small>}
        </span>
        <span className="as-candidate-name" title={item.image ? [nameOf(item.image), item.image.tags, `id ${item.id}`].filter(Boolean).join('\n') : `id ${item.id}`}>
          {item.image ? nameOf(item.image) : item.id}
        </span>
        <span className="as-candidate-status" title={title}>{taken ? <CircleCheck size={12} aria-hidden /> : <CircleSlash size={12} aria-hidden />}{text}</span>
      </li>
    })}
  </ol>
    {shown.length < items.length && <button type="button" className="text-button as-more" onClick={() => setAll(true)}>再看 {items.length - shown.length} 张相似度更低的</button>}
  </div>
}

/** A box's piece of the query image, in its own proportions. */
function Crop({ imageUrl, width, height, box, label }: {
  imageUrl: string
  width: number
  height: number
  box: readonly [number, number, number, number]
  label: string
}) {
  const [x1, y1, x2, y2] = box
  return <svg className="as-crop" viewBox={`${x1} ${y1} ${x2 - x1} ${y2 - y1}`} role="img" aria-label={label}>
    <image href={imageUrl} width={width} height={height} preserveAspectRatio="none" />
  </svg>
}

/** GroundingDINO's boxes over the query: the used ones solid and numbered, the others dashed. */
function Boxes({ trace, imageUrl }: { trace: AutoTrace; imageUrl: string }) {
  const [active, setActive] = useState<number | null>(null)
  const { width, height } = trace.image
  const { boxes, minSide, maxRegions } = trace.detection
  const numbers = boxes.map((box, index) => (box.status === 'used' ? boxes.slice(0, index + 1).filter(entry => entry.status === 'used').length : null))
  const stateOf = (index: number) => (active === null ? '' : active === index ? 'is-active' : 'is-dim')
  if (!boxes.length) return null
  return <>
    <ImageStage width={width} height={height} imageUrl={imageUrl || undefined} alt="查询图和检测框">
      <svg className="mt-layer mt-boxes rt-boxes" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden>
        {boxes.map((box, index) => {
          const [x1, y1, x2, y2] = box.box
          return <rect key={index} className={`${stateOf(index)} ${box.status === 'used' ? '' : 'is-rejected'}`} style={boxColour(box)}
            x={x1} y={y1} width={x2 - x1} height={y2 - y1} vectorEffect="non-scaling-stroke" />
        })}
      </svg>
      {boxes.map((box, index) => {
        const [x1, y1] = box.box
        return <span key={index} className={`mt-box-label ${y1 / height < 0.08 ? 'is-inside' : ''} ${stateOf(index)}`}
          style={{ ...boxColour(box), left: percent(x1, width), top: percent(y1, height) }}>
          {numbers[index] !== null && `#${numbers[index]} `}{box.label || NO_LABEL} {box.score.toFixed(2)}
        </span>
      })}
    </ImageStage>
    <div className="rt-table-scroll">
      <table className="mt-table as-boxes" aria-label="检测框">
        <thead><tr><th>#</th><th>词</th><th>置信度</th><th>位置 x1, y1, x2, y2</th><th>大小</th><th>去向</th></tr></thead>
        <tbody>{boxes.map((box, index) => {
          const [x1, y1, x2, y2] = box.box
          return <tr key={index} className={active === index ? 'is-active' : ''} onMouseEnter={() => setActive(index)} onMouseLeave={() => setActive(null)}>
            <td>{numbers[index] ?? '—'}</td>
            <td><span className="mt-swatch" style={boxColour(box)} />{box.label || NO_LABEL}</td>
            <td>{box.score.toFixed(4)}</td>
            <td className="monospace">{x1}, {y1}, {x2}, {y2}</td>
            <td>{x2 - x1} × {y2 - y1}</td>
            <td><span className={`rt-result ${box.status === 'used' ? 'is-accepted' : ''}`}>
              {box.status === 'used' ? <CircleCheck size={13} aria-hidden /> : <CircleSlash size={13} aria-hidden />}{BOX_TEXT(box.status, minSide, maxRegions)}
            </span></td>
          </tr>
        })}</tbody>
      </table>
    </div>
  </>
}

/** Each used box: its crop next to the library images closest to it. */
function Regions({ trace, imageUrl, apiBase }: { trace: AutoTrace; imageUrl: string; apiBase: string }) {
  const { width, height } = trace.image
  return <ul className="as-regions" aria-label="每个检测框的搜索结果">
    {trace.regionSearch.regions.map((region, index) => {
      const [x1, y1, x2, y2] = region.box.box
      return <li key={index}>
        <div className="as-region-query">
          <Crop imageUrl={imageUrl} width={width} height={height} box={region.box.box} label={`#${index + 1} 检测框的裁剪图`} />
          <b>#{index + 1} {region.box.label || NO_LABEL}</b>
          <small>{x2 - x1} × {y2 - y1} 像素</small>
          <small>{formatMs(region.elapsedMs)}</small>
        </div>
        {region.error !== null
          ? <p className="mt-empty-note as-region-error">这个框搜索失败：{region.error}</p>
          : <Candidates items={region.candidates} threshold={trace.search.scoreThreshold} apiBase={apiBase} label={`#${index + 1} 框最相近的图`} limit={REGION_CANDIDATES} />}
      </li>
    })}
  </ul>
}

/** The cards 业务搜图 returns, in their order, and its response as JSON. */
function Answer({ trace, apiBase }: { trace: AutoTrace; apiBase: string }) {
  const { items } = trace.answer
  const body = trace.body as { answer?: unknown }
  return <section className="as-answer" aria-label="业务搜图返回的结果">
    <header className="as-step-head">
      <h3>返回的结果<span className="count-badge">{items.length}</span></h3>
      <button type="button" className="text-button as-copy" onClick={() => void copyTrace(trace)}><Copy size={13} aria-hidden />复制这次排查的 JSON</button>
    </header>
    {items.length > 0 && <ol className="as-answer-items">
      {items.map((item, index) => <li key={`${item.id}-${index}`}>
        <span className="as-rank">{index + 1}</span>
        {hasImage(item) ? <Thumbnail image={item} apiBase={apiBase} /> : <span className="as-thumb"><ChefHat size={20} strokeWidth={1.4} aria-hidden /></span>}
        <SourceBadge source={item.source} region={item.region} />
        <span className="as-answer-name" title={item.title}>{item.source === 'self' ? nameOf(item) : item.title}</span>
        <span className="as-answer-score">{item.similarity === null ? '—' : formatScore4(item.similarity)}</span>
      </li>)}
    </ol>}
    <details className="as-json">
      <summary>业务搜图的响应（JSON）</summary>
      <pre>{JSON.stringify(body.answer, null, 2)}</pre>
    </details>
  </section>
}

async function copyTrace(trace: AutoTrace) {
  try {
    await navigator.clipboard.writeText(JSON.stringify(trace.body, null, 2))
    notify.success('已复制这次排查的全部参数和结果。')
  } catch {
    notify.warn('浏览器不让复制。可以展开下面的 JSON，手动选中复制。')
  }
}

/**
 * 业务搜图 step by step: what each step was given, what it found, and why the rest is not in the
 * answer. `imageUrl`: the query as the browser can show it; '' when it cannot (a link its host guards).
 */
export function AutoSearchView({ trace, imageUrl, apiBase }: { trace: AutoTrace; imageUrl: string; apiBase: string }) {
  const { search, request, detection, regionSearch, recipe, fallback, whole, image } = trace
  const said = conclusion(trace)
  const SaidIcon = TONE_ICON[said.tone]
  const scene = search.sceneName ? `${search.sceneName}（${search.scene}）` : search.scene
  const score = search.scoreThreshold > 0 ? formatThreshold(search.scoreThreshold) : '0（不设）'
  const section = 'AUTO_SEARCH_REGION_CONFIG'
  const value = (given: number | string | null) => given ?? '—'
  const { detector } = detection
  return <div className="mt-view as-view">
    <dl className="mt-summary">
      <div><dt>返回</dt><dd>{trace.answer.items.length} 条</dd></div>
      <div><dt>场景</dt><dd>{scene}</dd></div>
      <div><dt>查询图</dt><dd>{image.width} × {image.height}，{(image.bytes / 1024).toFixed(0)} KB</dd></div>
      <div><dt>总耗时</dt><dd title={`${trace.timing.map(stage => `${stage.name} ${formatMs(stage.ms)}`).join('，')}\n含排查多做的部分，比业务搜图长`}>{formatMs(trace.elapsedMs)}</dd></div>
      <div><dt>请求 ID</dt><dd><code>{trace.traceId}</code></dd></div>
    </dl>

    <p className={`rt-outcome as-conclusion is-${said.tone}`} role="status"><SaidIcon size={16} aria-hidden /><span><b>{said.text}</b></span></p>
    {!imageUrl && <p className="mt-warning" role="status">查询图在浏览器里加载不出来（多半是源站限制），下面的框和裁剪图只有位置，没有画面；参数和结果不受影响。</p>}

    <ol className="as-steps">
      <Step number={1} name="整图搜索" summary={wholeSummary(trace)} used={whole.used} ms={stepMs(whole.timing)}>
        <Params items={[
          { name: '场景', value: scene, title: '只搜属于这个场景的图（Qdrant 按 scenes 过滤）', changed: search.scene !== DEFAULT_SCENE },
          { name: 'top_k', value: search.topK, title: '取最相近的几张', changed: search.topK !== AUTO_TOP_K_DEFAULT },
          { name: 'score_threshold', value: score, title: '相似度低于它的不返回', changed: request.scoreThreshold !== null },
          { name: '模型版本', value: search.model, title: `编码器 ${search.encoder.modelPath}，输出 ${search.encoder.outputName}` },
          { name: 'collection', value: <code>{search.collection}</code>, title: `${search.dim} 维，${search.distance} 距离` },
          { name: '编码器输入', value: `${search.encoder.inputSize.join(' × ')}，${search.encoder.interpolation}`, title: '整张图直接缩放到这个尺寸（高 × 宽），不保持比例' },
        ]} />
        <Timing stages={whole.timing} />
        {whole.candidates.length > 0 && <>
          <h4>场景里最相近的 {whole.candidates.length} 张图<small>没过阈值的也列出来；业务搜图只返回标「返回」的</small></h4>
          <Candidates items={whole.candidates} threshold={search.scoreThreshold} apiBase={apiBase} label="整图最相近的图" />
        </>}
      </Step>

      <Step number={2} name="目标检测" summary={detectionSummary(trace)} used={detection.used} ms={stepMs(detection.timing)}>
        <Params items={[
          { name: 'caption', value: detection.caption ? <code>{detection.caption}</code> : '—', title: `${section}.caption`, changed: request.caption !== null },
          { name: 'box_threshold', value: value(detection.boxThreshold), title: `${section}.box_threshold：置信度低于它的框不要`, changed: request.boxThreshold !== null },
          { name: 'text_threshold', value: value(detection.textThreshold), title: `${section}.text_threshold：词和框的匹配度高过它才算这个框的词`, changed: request.textThreshold !== null },
          { name: 'max_regions', value: value(detection.maxRegions), title: `${section}.max_regions：按置信度最多用几个框`, changed: request.maxRegions !== null },
          { name: '最小边长', value: `${detection.minSide} 像素`, title: '有一边比它小的框丢掉（代码里固定）' },
          ...(detector ? [
            { name: 'nms_threshold', value: detector.nmsThreshold ?? '不去重', title: `GROUNDINGDINO_CONFIG.nms_threshold：重叠超过它的框只留置信度高的${detector.nmsAgnostic ? '' : '（只在同一个词的框之间）'}` },
            { name: '去容器框', value: detector.containerMinChildren > 0 ? `≥ ${detector.containerMinChildren} 个小框，盖住 ≥ ${detector.containerMinCoverage}` : '关闭', title: `GROUNDINGDINO_CONFIG.container_*：装着这么多小框、又被它们盖住这么多的大框去掉；小框有 ≥ ${detector.containerContainRatio} 的面积在里面才算` },
            { name: '检测输入', value: `短边 ${detector.shortSide}，长边 ≤ ${detector.maxSize}`, title: `GROUNDINGDINO_CONFIG，模型 ${detector.modelPath}` },
          ] : []),
        ]} />
        <Timing stages={detection.timing} />
        <Boxes trace={trace} imageUrl={imageUrl} />
      </Step>

      <Step number={3} name="区域搜索" summary={regionSummary(trace)} used={regionSearch.used} ms={stepMs(regionSearch.timing)}>
        {regionSearch.status !== 'skipped' && <Params items={[
          { name: '查询图', value: '每个检测框的裁剪图', title: `编码成 JPEG，质量 ${regionSearch.jpegQuality}` },
          { name: '场景、top_k、score_threshold', value: `${search.scene}，${search.topK}，${score}`, title: '和整图搜索一样，每个框各搜一次' },
          { name: '合并', value: `同一张图只留最高分，取前 ${search.topK} 条` },
        ]} />}
        <Timing stages={regionSearch.timing} note={regionSearch.perBoxTiming.length ? `各框累计：${regionSearch.perBoxTiming.map(stage => `${stage.name} ${formatMs(stage.ms)}`).join('，')}` : undefined} />
        {regionSearch.regions.length > 0 && <Regions trace={trace} imageUrl={imageUrl} apiBase={apiBase} />}
      </Step>

      <Step number={4} name="菜谱识别" summary={recipeSummary(trace)} used={recipe.used} ms={stepMs(recipe.timing)}>
        {recipe.status !== 'skipped' && <Params items={[
          { name: '菜谱阈值', value: recipe.threshold === null ? '—' : formatThreshold(recipe.threshold), title: 'RECIPE_DETECT_CONFIG.threshold：裁剪图和底库菜品的余弦相似度高于它（不含等于）才算识别出来', changed: request.recipeThreshold !== null },
          { name: '模型', value: <code>{recipe.modelPath ?? '—'}</code>, title: 'RECIPE_DETECT_CONFIG.model_path' },
          { name: '底库', value: <code>{recipe.labelsPath ?? '—'}</code>, title: 'RECIPE_DETECT_CONFIG.labels_path' },
        ]} />}
        <Timing stages={recipe.timing} />
        {recipe.regions.length > 0 && <RecipeRows trace={trace} imageUrl={imageUrl} />}
      </Step>

      <Step number={5} name="Global 兜底" summary={fallbackSummary(trace)} used={!['not_needed', 'disabled'].includes(fallback.status)} ms={stepMs(fallback.timing)}>
        {fallback.timing.length > 0 && <>
          <Params items={[
            { name: 'search_num', value: fallback.searchNum, title: '向 Global 要几条，就是 top_k' },
            { name: '上游超时', value: fallback.timeoutS === null ? '—' : `${fallback.timeoutS} 秒`, title: 'FLAB_CONFIG.Timeout' },
            { name: '相似度过滤', value: fallback.filterEnabled ? `开，阈值 ${fallback.filterThreshold ?? '—'}` : '关', title: 'GLOBAL_FILTER' },
          ]} />
          <Timing stages={fallback.timing} />
        </>}
      </Step>
    </ol>

    <Answer trace={trace} apiBase={apiBase} />
  </div>
}

function RecipeRows({ trace, imageUrl }: { trace: AutoTrace; imageUrl: string }) {
  const [active, setActive] = useState<number | null>(null)
  return <RecipeTable regions={trace.recipe.regions} threshold={trace.recipe.threshold ?? 0} imageUrl={imageUrl}
    width={trace.image.width} height={trace.image.height} active={active} onActive={setActive} />
}
