import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ChefHat, Crosshair, ImageIcon, Link2, LoaderCircle, Play, Scissors, SearchCheck, Upload, UploadCloud, X, type LucideIcon } from 'lucide-react'
import { ImageFilePicker } from '../../components/ImageFilePicker'
import { useImageCascade } from '../../entities/image'
import { AUTO_TOP_K_DEFAULT } from '../../entities/search-result'
import { apiRoot } from '../../shared/api'
import { isImeComposing, safeHttpUrl } from '../../shared/lib'
import { EmptyState, notify } from '../../shared/ui'
import { useSceneSelection } from '../scene-catalog'
import { detectObjects, recognizeRecipes, segmentImage, traceAutoSearch, type AutoTraceParams } from './api'
import { AutoSearchFields, BLANK_AUTO_DRAFT, readAutoDraft, type AutoDraft } from './AutoSearchFields'
import { AutoSearchView } from './AutoSearchView'
import { configuredThresholds, type AutoTrace, type Thresholds } from './autoTrace'
import { BLANK_DRAFT, DetectFields, readDraft, type DetectDraft } from './DetectFields'
import { DetectionView } from './DetectionView'
import { RecipeView } from './RecipeView'
import { SegmentationView } from './SegmentationView'
import { formatThreshold, isToolKey, type DetectionResult, type RecipeResult, type SegmentResult, type ToolKey } from './model'
import './model-tools.css'

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/bmp']
const MAX_BYTES = 15 * 1024 * 1024
/** Same as 图搜图: a loaded GPU can take far longer than the usual second or two. */
const TIMEOUT_MS = 120_000

interface Tool {
  key: ToolKey
  label: string
  icon: LucideIcon
  title: string
  endpoint: string
  run: string
  running: string
  failed: string
  /** The result panel's name. */
  result: string
}

const TOOLS: readonly Tool[] = [
  { key: 'gdino', label: '目标检测', icon: Crosshair, title: 'GroundingDINO：按文字在图里找目标（POST /api/tools/gdino）', endpoint: 'POST /api/tools/gdino', run: '开始检测', running: '正在检测…', failed: '目标检测失败', result: '检测结果' },
  { key: 'segment', label: '图像分割', icon: Scissors, title: '分割模型：每个像素属于哪一类（POST /api/tools/segment）', endpoint: 'POST /api/tools/segment', run: '开始分割', running: '正在分割…', failed: '图像分割失败', result: '分割结果' },
  { key: 'recipe', label: '菜谱识别', icon: ChefHat, title: '业务搜图的菜谱识别：GroundingDINO 找框，每个框交给菜谱识别模型（POST /api/tools/recipe）', endpoint: 'POST /api/tools/recipe', run: '开始识别', running: '正在识别…', failed: '菜谱识别失败', result: '识别结果' },
  { key: 'auto', label: '业务搜图', icon: SearchCheck, title: '按业务搜图接口跑一遍，列出每一步用的参数和结果，可以拖动整图、区域两个相似度阈值看效果（POST /api/tools/auto-search/file、/url）', endpoint: 'POST /api/tools/auto-search', run: '开始排查', running: '正在逐步运行…', failed: '业务搜图失败', result: '每一步的参数和结果' },
]

/** ?view=tools&tool=gdino|segment|recipe|auto */
function initialTool(): ToolKey {
  try {
    const requested = new URLSearchParams(window.location.search).get('tool')
    if (isToolKey(requested)) return requested
  } catch { /* the default tool */ }
  return 'gdino'
}

/** 业务搜图's request parameters to start with: what 图搜图 searched with. */
export interface AutoToolStart {
  scene: string
  topK: number
}

/**
 * 模型工具: calls the backend's diagnostic model tools on one image — GroundingDINO (the detector of
 * 业务搜图's region search and 菜谱识别), the segmentation model, 业务搜图's 菜谱识别 box by box, and
 * 业务搜图 itself step by step, with its two similarity thresholds to try. Segmentation asks for the
 * mask only (output_vis=false); the page draws it over the image in several ways. The tools share the
 * image; 业务搜图 also takes an image link, as its interface does. A 业务搜图 query opened here from
 * 图搜图 starts it: `initialFile` (its image) or `initialLink` (its link), and `initialAuto`.
 */
export function ModelToolsPanel({ apiBase, initialFile = null, initialLink = null, initialAuto = null }: {
  apiBase: string
  initialFile?: File | null
  initialLink?: string | null
  initialAuto?: AutoToolStart | null
}) {
  const [tool, setTool] = useState<ToolKey>(initialTool)
  const [file, setFile] = useState<File | null>(initialFile)
  const [preview, setPreview] = useState('')
  const [dragging, setDragging] = useState(false)
  const [gdinoDraft, setGdinoDraft] = useState<DetectDraft>(BLANK_DRAFT)
  const [recipeDraft, setRecipeDraft] = useState<DetectDraft>(BLANK_DRAFT)
  const [detection, setDetection] = useState<DetectionResult | null>(null)
  const [segmentation, setSegmentation] = useState<SegmentResult | null>(null)
  const [recipe, setRecipe] = useState<RecipeResult | null>(null)
  /** The recipe threshold tried on the results; null: the configured one. Kept across images. */
  const [recipeThreshold, setRecipeThreshold] = useState<number | null>(null)
  /** 业务搜图 only: the shared image, or a link the server downloads. */
  const [source, setSource] = useState<'file' | 'link'>(initialLink ? 'link' : 'file')
  const [link, setLink] = useState(initialLink ?? '')
  const [autoDraft, setAutoDraft] = useState<AutoDraft>(() => (initialAuto
    ? { ...BLANK_AUTO_DRAFT, scene: initialAuto.scene, topK: initialAuto.topK === AUTO_TOP_K_DEFAULT ? '' : String(initialAuto.topK) }
    : BLANK_AUTO_DRAFT))
  const [trace, setTrace] = useState<AutoTrace | null>(null)
  const linkId = useId()
  const [busy, setBusy] = useState<ToolKey | null>(null)
  const request = useRef<AbortController | null>(null)

  useEffect(() => {
    try {
      const url = new URL(window.location.href)
      url.searchParams.set('tool', tool)
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    } catch { /* the tool still changes when the URL cannot be updated */ }
  }, [tool])
  useEffect(() => {
    if (!file) { setPreview(''); return }
    const objectUrl = URL.createObjectURL(file)
    setPreview(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [file])
  useEffect(() => () => request.current?.abort(), [])

  const setScene = useCallback((scene: string) => setAutoDraft(draft => ({ ...draft, scene })), [])
  const scenes = useSceneSelection(autoDraft.scene, setScene, apiBase)
  const gdinoParams = readDraft(gdinoDraft)
  const recipeParams = readDraft(recipeDraft)
  const autoParams = readAutoDraft(autoDraft)
  const paramsValid = tool === 'gdino'
    ? gdinoParams.boxThreshold !== undefined && gdinoParams.textThreshold !== undefined
    : tool === 'recipe'
      ? recipeParams.boxThreshold !== undefined && recipeParams.textThreshold !== undefined && recipeParams.maxRegions !== undefined
      : tool === 'auto' ? autoParams !== null && scenes.selectionValid : true
  const current = TOOLS.find(item => item.key === tool)!
  const byLink = tool === 'auto' && source === 'link'
  const linkUrl = safeHttpUrl(link)
  /** What the tool is called with: the shared image, or 业务搜图's link. */
  const query: File | string | null = byLink ? linkUrl : file
  // The browser shows the link itself; once the server has fetched it, the API's copy stands in when the host refuses
  const linkImage = useImageCascade(!linkUrl ? [] : trace?.image.source === 'url'
    ? [linkUrl, `${apiRoot(apiBase)}/api/images/download?url=${encodeURIComponent(linkUrl)}`]
    : [linkUrl])

  function cancel() {
    request.current?.abort()
    request.current = null
    setBusy(null)
  }

  function forgetResults() {
    setDetection(null)
    setSegmentation(null)
    setRecipe(null)
    setTrace(current => (current?.image.source === 'url' ? current : null)) // a link's trace is not about the image
  }

  /** Another link, or the link instead of the image: what 业务搜图 said about the previous query goes. */
  function changeQuery(change: () => void) {
    if (busy === 'auto') cancel()
    setTrace(null)
    change()
  }

  /** A new image: the results of the previous one go. */
  function choose(next: File | undefined) {
    if (!next) return
    if (!IMAGE_TYPES.includes(next.type)) { notify.warn('请选择 JPG、PNG、WebP 或 BMP 格式的图片。', { title: '不能用这张图片' }); return }
    if (next.size === 0 || next.size > MAX_BYTES) { notify.warn('图片大小需大于 0 且不超过 15 MB。', { title: '不能用这张图片' }); return }
    cancel()
    setFile(next)
    forgetResults()
  }

  function clear() {
    cancel()
    setFile(null)
    forgetResults()
  }

  /** `nextAuto`: 业务搜图's parameters when they are not the fields' yet (a rerun from 阈值调节). */
  async function run(nextAuto?: AutoTraceParams) {
    if (!query || busy || !(nextAuto ? scenes.selectionValid : paramsValid)) return
    const which = tool
    const controller = new AbortController()
    request.current = controller
    setBusy(which)
    const timer = window.setTimeout(() => controller.abort(), TIMEOUT_MS)
    const options = { baseUrl: apiBase, signal: controller.signal }
    try {
      if (which === 'auto') {
        const result = await traceAutoSearch(query, nextAuto ?? autoParams!, options)
        if (request.current === controller) setTrace(result)
      } else if (typeof query === 'string') {
        return // only 业务搜图 takes a link
      } else if (which === 'gdino') {
        const { caption, boxThreshold, textThreshold } = gdinoParams
        const result = await detectObjects(query, { caption, boxThreshold, textThreshold }, options)
        if (request.current === controller) setDetection(result)
      } else if (which === 'recipe') {
        const result = await recognizeRecipes(query, recipeParams, options)
        if (request.current === controller) setRecipe(result)
      } else {
        const result = await segmentImage(query, options)
        if (request.current === controller) setSegmentation(result)
      }
    } catch (cause) {
      if (request.current !== controller) return // cancelled, or the image changed
      notify.error(controller.signal.aborted ? '等待超时，请稍后重试。' : cause instanceof Error ? cause.message : '请求失败，请重试。', { title: TOOLS.find(item => item.key === which)!.failed })
    } finally {
      window.clearTimeout(timer)
      if (request.current === controller) { request.current = null; setBusy(null) }
    }
  }

  /**
   * 阈值调节's 「按这组阈值重新运行」: the thresholds go into the fields on the left (blank where they are
   * the configured ones), and 业务搜图 runs again with them and the rest of the fields.
   */
  function rerun(thresholds: Thresholds) {
    const configured = trace && configuredThresholds(trace)
    const typed = (value: number, configuredValue: number | undefined) => (value === configuredValue ? '' : formatThreshold(value))
    const next = { ...autoDraft, fullThreshold: typed(thresholds.full, configured?.full), regionThreshold: typed(thresholds.region, configured?.region) }
    const params = readAutoDraft(next)
    if (!params || !scenes.selectionValid) {
      notify.warn('左边有的参数不对，改好再运行。', { title: '暂时不能重新运行' })
      return
    }
    setAutoDraft(next)
    void run(params)
  }

  const view = tool === 'auto' ? (trace && <AutoSearchView key={trace.traceId} trace={trace} imageUrl={byLink ? linkImage.src ?? '' : preview} apiBase={apiBase}
    onRerun={rerun} rerunning={busy !== null} />)
    : !preview ? null
    : tool === 'gdino' ? (detection && <DetectionView result={detection} imageUrl={preview} />)
    : tool === 'recipe' ? (recipe && <RecipeView result={recipe} imageUrl={preview} threshold={recipeThreshold} onThresholdChange={setRecipeThreshold} />)
    : (segmentation && <SegmentationView result={segmentation} imageUrl={preview} />)
  return <section className="model-tools" aria-label="模型工具">
    <section className="mt-controls mg-panel" aria-label="调用参数">
      <div className="mt-block">
        <h2>图片</h2>
        {tool === 'auto' && <div className="segmented" aria-label="查询方式">
          <button type="button" className={byLink ? '' : 'selected'} aria-pressed={!byLink} onClick={() => { if (byLink) changeQuery(() => setSource('file')) }}><Upload size={14} />本地上传</button>
          <button type="button" className={byLink ? 'selected' : ''} aria-pressed={byLink} onClick={() => { if (!byLink) changeQuery(() => setSource('link')) }}><Link2 size={14} />图片链接</button>
        </div>}
        {byLink ? <div className="url-input-area">
          <label className="sr-only" htmlFor={linkId}>图片地址</label>
          <input id={linkId} className="input" type="url" placeholder="https://example.com/image.jpg" value={link}
            onChange={event => { const next = event.target.value; changeQuery(() => setLink(next)) }}
            onKeyDown={event => { if (event.key === 'Enter' && !isImeComposing(event)) void run() }} />
          <p>由服务端下载，只允许公网地址，不超过 15 MB。</p>
          {linkUrl && (linkImage.src
            ? <img key={linkImage.src} className="mt-link-preview" src={linkImage.src} alt="图片链接的预览" referrerPolicy="no-referrer" decoding="async" onLoad={linkImage.onLoad} onError={linkImage.onError} />
            : <p className="mt-hint" role="status">浏览器加载不出这个链接的预览，不影响服务端下载。</p>)}
        </div> : <div className={`upload-area ${dragging ? 'is-dragging' : ''} ${file ? 'has-image' : ''}`}
          onDragOver={event => { event.preventDefault(); setDragging(true) }}
          onDragLeave={() => setDragging(false)}
          onDrop={event => { event.preventDefault(); setDragging(false); choose(event.dataTransfer.files[0]) }}>
          {file && preview ? <>
            <img className="query-preview" src={preview} alt="选中的图片" decoding="async" />
            <div className="selected-file-info">
              <b>{file.name}</b><span>{(file.size / 1024).toFixed(0)} KB · 各工具共用这张图</span>
              <ImageFilePicker className="replace-image" label="选择图片" onFiles={files => choose(files[0])}><Upload size={13} />更换图片</ImageFilePicker>
            </div>
            <button type="button" className="remove-image" aria-label="移除图片" onClick={clear}><X size={15} /></button>
          </> : <ImageFilePicker className="upload-trigger" label="选择图片" onFiles={files => choose(files[0])}>
            <span className="upload-icon"><UploadCloud size={25} strokeWidth={1.3} /></span>
            <span className="upload-copy"><b>点击上传，或拖拽图片至此</b><small>JPG、PNG、WebP、BMP，不超过 15 MB</small></span>
          </ImageFilePicker>}
        </div>}
      </div>

      <div className="mt-block">
        <h2>工具</h2>
        <div className="segmented mt-tools" aria-label="选择工具">
          {TOOLS.map(({ key, label, icon: Icon, title }) => <button type="button" key={key} title={title}
            className={tool === key ? 'selected' : ''} aria-pressed={tool === key} onClick={() => setTool(key)}>
            <Icon size={14} />{label}
          </button>)}
        </div>
      </div>

      {tool === 'gdino' && <DetectFields draft={gdinoDraft} onChange={setGdinoDraft} section="GROUNDINGDINO_CONFIG" />}
      {tool === 'recipe' && <>
        <div className="mt-block">
          <p className="mt-hint">和业务搜图的菜谱识别一样：GroundingDINO 在图里找框（参数取 AUTO_SEARCH_REGION_CONFIG），每个框裁出来交给菜谱识别模型，和底库最相近的菜相似度高于阈值才算识别出这道菜。另附整张图的识别结果作对比。</p>
        </div>
        <DetectFields draft={recipeDraft} onChange={setRecipeDraft} section="AUTO_SEARCH_REGION_CONFIG" withMaxRegions note="菜谱阈值在结果里调。" />
      </>}
      {tool === 'auto' && <AutoSearchFields draft={autoDraft} onChange={setAutoDraft} />}
      {tool === 'segment' && <div className="mt-block">
        <p className="mt-hint">只向服务端要 mask（output_vis=false），叠加、轮廓、抠图和并排对比都在浏览器里用原图画，切换展示方式不用重新调用。</p>
      </div>}

      <div className="mt-actions">
        <button type="button" className="btn btn-primary" disabled={!query || busy !== null || !paramsValid} onClick={() => void run()}>
          {busy === tool ? <LoaderCircle size={15} className="spin" /> : <Play size={15} />}{busy === tool ? current.running : current.run}
        </button>
        {busy && <button type="button" className="text-button" onClick={() => { cancel(); notify.info('已取消这次调用。') }}>取消</button>}
      </div>
    </section>

    <section className="mt-result mg-panel" aria-label={current.result} aria-busy={busy === tool}>
      {busy === tool && view && <p className="mt-loading mt-rerun" role="status"><LoaderCircle size={14} className="spin" aria-hidden />{current.running}</p>}
      {view
        ? view
        : busy === tool ? <p className="mt-loading" role="status"><LoaderCircle size={15} className="spin" aria-hidden />{current.running}</p>
        : <EmptyState icon={query ? current.icon : ImageIcon}
            title={query ? `还没有${current.label}结果` : byLink ? '先填一个图片链接' : '先选一张图片'}
            description={query
              ? `点「${current.run}」调用 ${current.endpoint}${tool === 'auto' ? (byLink ? '/url' : '/file') : ''}。`
              : tool === 'auto'
                ? '按业务搜图接口跑一遍这张图，列出整图搜索、目标检测、区域搜索、菜谱识别和 Global 兜底各用了什么参数、得到什么，没有结果时差在哪里；跑完可以拖动整图、区域两个相似度阈值，直接看结果怎么变。'
                : '目标检测用 GroundingDINO 按文字在图里找框（和业务搜图的区域搜索是同一个模型），图像分割给出每个像素的类别，菜谱识别按业务搜图的做法给每个检测框识别菜名，业务搜图列出接口每一步的参数和结果。'} />}
    </section>
  </section>
}
