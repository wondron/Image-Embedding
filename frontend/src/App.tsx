import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Layers3, ArrowDownToLine, ArrowLeft, ArrowRight, Check, CheckCircle2, ChefHat,
  CircleHelp, CloudUpload, Cpu, Database, FolderOpen, ImageIcon, Images, LayoutGrid, List, Link2, PanelLeftClose, PanelLeftOpen,
  ListFilter, ListTree, LoaderCircle, Menu, ScanLine, Search, Settings2, ShieldCheck, SlidersHorizontal,
  Tags, Upload, UploadCloud, UserRound, UsersRound, Workflow, Wrench, X,
} from 'lucide-react'
import { ManagementViews, type ManagementView } from './components/ManagementViews'
import { EnumConfigPage } from './pages/enums'
import { ToolsPage } from './pages/tools'
import type { AutoToolStart } from './features/model-tools'
import { CategoryConfigPage } from './pages/categories'
import { ModelVersionsPage } from './pages/models'
import { ConsistencyPage } from './pages/consistency'
import { AccountsPage } from './pages/accounts'
import { UserMenu, useAuth } from './features/auth'
import { isAdmin } from './entities/account'
import { Dialog } from './components/Dialog'
import { BatchSearchPanel, type BatchSearchRequest, type BatchSearchResult } from './components/BatchSearchPanel'
import { DownloadDialog } from './components/DownloadDialog'
import { ImageFilePicker } from './components/ImageFilePicker'
import { downloadImage } from './lib/downloads'
import { EnumCatalogProvider } from './entities/enum'
import { storedImageSources, useImageCascade, type ImageDeleteResult, type ImageDetail } from './entities/image'
import { DEFAULT_SCENE, unknownScene, sceneError } from './entities/scene'
import { SceneApiContext, useSceneSelection } from './features/scene-catalog'
import { SceneConfigPage } from './pages/scenes/SceneConfigPage'
import { useCategoryTree } from './features/category-picker'
import {
  NO_RESULT_EDITS, ResultDetailDialog, applyResultEdits, isEditableResult, savedAnnotation, savedSceneLabel, withDeleted, withSaved,
  type ResultDetailMode, type ResultEdits,
} from './features/search-detail'
import {
  NO_RESULT_IMPORTS, ResultImportDialog, importableResults, isImportableResult, withStoredImage,
  type ResultImport, type ResultImports,
} from './features/result-import'
import {
  AUTO_TOP_K_DEFAULT, AUTO_TOP_K_MAX, AUTO_TOP_K_MIN,
  SourceBadge, getThumbnailSources, hasImage, searchAutoImages, searchGlobalImages, searchLocalImages,
  type SearchImage, type SearchResponse,
} from './entities/search-result'
import { pingApi, useApiBase } from './shared/api'
import { safeHttpUrl } from './shared/lib'
import { StatusOverlay, notify } from './shared/ui'
import { SceneSelect } from './features/scene-select'
import {
  ScoreThresholdControl,
  SCORE_DEFAULT,
  clampScoreThreshold,
} from './features/score-threshold'
import {
  HeatingFields, ImageUnavailable, RecipeMark, ResultEditedMark, ResultMetadata, ResultSceneLabel, ResultStoredMark, ResultTags,
  SearchNeverEmpty, SearchNoMatch, SearchFilteredEmpty, isLibraryHit,
} from './features/search'
import { SearchNumControl, SEARCH_NUM_DEFAULT, type CountRange } from './features/search-num'

/** 'tools': 模型工具, the backend's diagnostic model tools (POST /api/tools/gdino, /segment, /recipe, /auto-search/*). */
type View = 'search' | 'tools' | ManagementView | 'accounts'
/**
 * 自建库 (POST /api/search), 现网 Global (POST /api/search/global/*), 业务搜图 (POST /api/search/auto/*:
 * 自建库 with the whole image, then with its GroundingDINO regions + 菜谱识别 of them, Global 兜底).
 */
type SearchTarget = 'local' | 'global' | 'auto'
const SEARCH_TARGETS: ReadonlyArray<{ key: SearchTarget; label: string; title: string }> = [
  { key: 'local', label: '自建库', title: '只查自建库' },
  { key: 'global', label: '现网 Global', title: '只查现网 Global' },
  { key: 'auto', label: '业务搜图', title: '业务方用的接口：先用整图查自建库；整图没有结果时，用在图里检测到的区域查自建库、识别菜名（服务端开启时）；都没有结果时可用现网 Global 兜底' },
]
const AUTO_TOP_K_RANGE: CountRange = { min: AUTO_TOP_K_MIN, max: AUTO_TOP_K_MAX, fallback: AUTO_TOP_K_DEFAULT }
/** 批量搜索: what a run does with each image of the queue, by target. */
const BATCH_TARGET_NOTES: Readonly<Record<SearchTarget, string>> = {
  local: '批量 · 自建库：走多图搜索接口（POST /api/search/batch/files），每次请求 5 张，整批共用下面的场景和阈值。',
  global: '批量 · 现网 Global：逐张请求，每张按下面的返回数量取结果。',
  auto: '批量 · 业务搜图：逐张请求，先用整图查自建库；整图没有结果时用检测到的区域查、识别菜名（服务端开启时），都没有结果时按下面的开关用现网 Global 兜底。整图和区域的相似度阈值由服务端配置。',
}
/** What 模型工具 opens with when a search sends its query there. */
interface ToolsQuery {
  file: File | null
  link: string | null
  /** 业务搜图's scene and top_k (「调阈值看效果」). */
  auto: AutoToolStart | null
}
const NO_TOOLS_QUERY: ToolsQuery = { file: null, link: null, auto: null }

const navigation = [
  { key: 'search' as const, name: '图搜图', icon: ScanLine, description: '全网发现，相似检索' },
  // GroundingDINO detection, segmentation, 业务搜图's 菜谱识别 and 业务搜图 itself step by step on one image (?view=tools&tool=gdino|segment|recipe|auto)
  { key: 'tools' as const, name: '模型工具', icon: Wrench, description: '目标检测、图像分割、菜谱识别，业务搜图排查与调阈值' },
  { key: 'library' as const, name: '图片数据', icon: Images, description: '管理你的食材图库' },
  { key: 'import' as const, name: '上传与导入', icon: UploadCloud, description: '整理图片，准备入库' },
  { key: 'tasks' as const, name: '入库任务', icon: Workflow, description: '任务进度与失败记录' },
  // The category tree: every food item is a category under one of the six domains (?view=categories)
  { key: 'categories' as const, name: '食材管理', icon: Tags, description: '类别树：名称、别名与属性' },
  { key: 'scenes' as const, name: '场景管理', icon: Layers3, description: '搜图范围：收录规则、场景标签与全量同步' },
  { key: 'enums' as const, name: '枚举配置', icon: ListTree, description: '查看取值并追加' },
  // Embedding model versions: register the configured model, build its vectors, switch, roll back (?view=models)
  { key: 'models' as const, name: '模型版本', icon: Cpu, description: '换模型：生成向量、切换与回滚' },
  // Whether PostgreSQL, Qdrant, the object storage and the model versions agree (?view=consistency)
  { key: 'consistency' as const, name: '数据核对', icon: ShieldCheck, description: 'PostgreSQL、Qdrant、对象存储与模型版本是否一致' },
  // 这个浏览器里的登录账号（?view=accounts）；只有管理员看得到、进得去
  { key: 'accounts' as const, name: '账号管理', icon: UsersRound, description: '登录账号：新建、停用与重置密码' },
]
/** 登录后先进的页面；地址里不带 ?view= 时就是它。 */
const DEFAULT_VIEW: View = 'library'
/**
 * 页面 → 地址里选中它里面某一项的参数（?enum=、?category=）；切到别的页面时把这些参数去掉。
 * 数据核对没有这样的参数，它的那一项只是占位。每个页面本身都能用 ?view=<key> 打开。
 */
const linkedViews: Readonly<Record<string, string>> = { tools: 'tool', enums: 'enum', categories: 'category', scenes: 'scene', models: 'model', consistency: 'check' }
const pageSize = 12
const maxBytes = 15 * 1024 * 1024

function loadBaseUrl() {
  try { return localStorage.getItem('food-atlas-api') ?? import.meta.env.VITE_API_BASE_URL ?? '' }
  catch { return import.meta.env.VITE_API_BASE_URL ?? '' }
}

/**
 * A result in the grid or the table: its thumbnail only (a self-built hit's 512 px WebP, read back
 * through the API when its URL cannot be loaded). The original is loaded when the detail opens.
 */
function ResultThumbnail({ item, className = '' }: { item: SearchImage; className?: string }) {
  const apiBase = useApiBase()
  const image = useImageCascade(item.source === 'self'
    ? storedImageSources([item.thumbnailUrl], item.id, 'thumb', apiBase)
    : getThumbnailSources(item))
  if (!hasImage(item)) return <RecipeMark className={className} />
  return image.src
    ? <img key={image.src} className={className} src={image.src} alt={item.title} loading="lazy" decoding="async" referrerPolicy="no-referrer" onLoad={image.onLoad} onError={image.onError} />
    : <ImageUnavailable className={className} />
}

/**
 * A 现网 result's 「入库并标注」: its detail opens on the import form; once it is stored, on the
 * editor of the stored image. A failed import is offered again.
 */
function ImportAction({ item, record, onOpen }: {
  item: SearchImage
  record: ResultImport | undefined
  onOpen: (item: SearchImage, mode: ResultDetailMode) => void
}) {
  if (record?.status === 'stored') {
    return <button type="button" className="icon-button import-button is-stored" title="已入库：编辑它在图库里的标注" aria-label={`已入库，编辑标注：${item.title}`} onClick={() => onOpen(item, 'edit')}><CheckCircle2 size={16} /></button>
  }
  const running = record?.status === 'running'
  return <button
    type="button"
    className="icon-button import-button"
    title={record?.status === 'failed' ? '入库失败：点击查看原因并重新入库' : '入库并标注：先取原图，取不到时按缩略图从大到小尝试，存成 JPEG'}
    aria-label={`入库并标注：${item.title}`}
    disabled={running}
    onClick={() => onOpen(item, 'import')}
  >{running ? <LoaderCircle size={16} className="spin" /> : <CloudUpload size={16} />}</button>
}

function QueryPreview({ src }: { src: string }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  return <div className="query-preview-frame" aria-busy={status === 'loading'}>
    {status === 'error'
      ? <div className="query-preview query-preview-unavailable" role="status"><ImageIcon size={28} strokeWidth={1.4} /><span>图片预览暂不可用</span><small>可更换图片，或继续尝试搜索</small></div>
      : <img className="query-preview" src={src} alt="当前查询图片" referrerPolicy="no-referrer" decoding="async" onLoad={() => setStatus('ready')} onError={() => setStatus('error')} />}
    {status === 'loading' && <span className="query-preview-loading" role="status"><LoaderCircle size={16} className="spin" />正在加载预览…</span>}
  </div>
}

function Score({ value }: { value: number | null }) {
  return <span className={`score ${value === null ? 'score-unknown' : ''}`}>
    {value === null ? '未返回分数' : <><ScanLine size={12} />{(value * 100).toFixed(1)}% 相似</>}
  </span>
}

function ResultTable({ items, onDetail, onDownload, downloading, selected, onToggle, outputsHeating, edited, imports }: {
  items: SearchImage[]; onDetail: (item: SearchImage, mode?: ResultDetailMode) => void;
  onDownload: (item: SearchImage) => void; downloading: string | null;
  selected: Set<string>; onToggle: (id: string) => void; outputsHeating?: boolean
  /** Results whose annotation was changed after the search. */
  edited: ReadonlySet<string>
  /** 现网 results stored in the library (or tried) since the search. */
  imports: ResultImports
}) {
  return <div className="result-table-scroll"><table className="result-table">
    <thead><tr><th>选择</th><th>图片</th><th>类别 / 标题</th><th>场景标签</th><th>标签</th><th>相似度</th><th>来源</th><th>通道</th><th>操作</th></tr></thead>
    <tbody>{items.map(item => {
      // A library hit has a category, a scene label and tags; a global result a title and a site;
      // 菜谱识别's card the dish names as its title, and no image to select, score or download
      const library = isLibraryHit(item)
      const image = hasImage(item)
      const heading = library ? item.category ?? '未分类' : item.title
      return <tr key={item.id} className={selected.has(item.id) ? 'result-row-selected' : ''}>
        <td>{image ? <input type="checkbox" className="result-checkbox" aria-label={`选择图片：${item.title}`} checked={selected.has(item.id)} onChange={() => onToggle(item.id)} /> : <span className="result-field-empty" title="菜谱识别结果没有图片，不能选来下载">—</span>}</td>
        <td><button className="table-image" onClick={() => onDetail(item)} aria-label={`查看图片详情：${item.title}`}><ResultThumbnail item={item} /></button></td>
        <th scope="row"><button className="table-title" title={heading} onClick={() => onDetail(item)}>{heading}</button>{edited.has(item.id) && <ResultEditedMark />}{imports.get(item.id)?.status === 'stored' && <ResultStoredMark />}</th>
        <td>{library ? <ResultSceneLabel value={item.sceneLabel} /> : <span className="result-field-empty">—</span>}{image && (item.outputsHeating || outputsHeating) && <div className="result-table-heating"><HeatingFields show compact heatingGroup={item.heatingGroup} foodState={item.foodState} /></div>}</td>
        <td className="result-table-tags">{library ? <ResultTags value={item.tags} /> : <span className="result-field-empty">—</span>}</td>
        <td>{image ? <Score value={item.similarity} /> : <span className="result-field-empty">—</span>}</td><td>{item.siteName ?? '—'}</td><td><SourceBadge source={item.source} region={item.region} /></td>
        <td><div className="table-actions"><button className="btn btn-secondary" onClick={() => onDetail(item)}>详情</button>{image && <button className="btn btn-secondary" disabled={Boolean(downloading)} aria-label={`下载图片：${item.title}`} onClick={() => onDownload(item)}>{downloading === item.id ? <LoaderCircle size={13} className="spin" /> : <ArrowDownToLine size={13} />}下载</button>}{isImportableResult(item) && (imports.get(item.id)?.status === 'stored'
          ? <button className="btn btn-secondary" aria-label={`已入库，编辑标注：${item.title}`} onClick={() => onDetail(item, 'edit')}><CheckCircle2 size={13} />已入库</button>
          : <button className="btn btn-secondary" aria-label={`入库并标注：${item.title}`} disabled={imports.get(item.id)?.status === 'running'} onClick={() => onDetail(item, 'import')}><CloudUpload size={13} />入库</button>)}</div></td>
      </tr>
    })}</tbody>
  </table></div>
}

/** 地址里 ?view= 指的页面；没有或不认识（「账号管理」对不是管理员的人也算）时是默认页。 */
function initialView(admin: boolean): View {
  try {
    const requested = new URLSearchParams(window.location.search).get('view')
    const found = navigation.find(item => item.key === requested)
    if (found && (found.key !== 'accounts' || admin)) return found.key
  } catch { /* keep the default view */ }
  return DEFAULT_VIEW
}

export default function App() {
  const { user } = useAuth()
  const admin = isAdmin(user)
  const [view, setView] = useState<View>(() => initialView(admin))
  const [mobileNav, setMobileNav] = useState(false)
  const [navCollapsed, setNavCollapsed] = useState(false)
  const [mode, setMode] = useState<'file' | 'url'>('file')
  const [queryKind, setQueryKind] = useState<'single' | 'batch'>('single')
  const [searchTarget, setSearchTarget] = useState<SearchTarget>('local')
  /** 业务搜图: top_k (1–20, also what the Global fallback asks for) and whether to fall back at all. */
  const [autoTopK, setAutoTopK] = useState(AUTO_TOP_K_DEFAULT)
  const [globalFallback, setGlobalFallback] = useState(true)
  const [scoreThreshold, setScoreThreshold] = useState(SCORE_DEFAULT)
  const [rejectOff, setRejectOff] = useState(false)
  const [scoreBeforeOff, setScoreBeforeOff] = useState(SCORE_DEFAULT)
  /** 现网 Global (single and batch): how many results to ask for. */
  const [searchNum, setSearchNum] = useState(SEARCH_NUM_DEFAULT)
  const [scene, setScene] = useState<string>(DEFAULT_SCENE)
  const [batchRunning, setBatchRunning] = useState(false)
  const [activeQueryName, setActiveQueryName] = useState('')
  /** The query of the results shown: the file searched with, or the link (业务搜图's region boxes are drawn on it). */
  const [activeQueryImage, setActiveQueryImage] = useState<File | string | null>(null)
  /** What 模型工具 opens with, when a search sent its query there. */
  const [toolsQuery, setToolsQuery] = useState<ToolsQuery>(NO_TOOLS_QUERY)
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [url, setUrl] = useState('')
  const [dragging, setDragging] = useState(false)
  const [busy, setBusy] = useState(false)
  const [searched, setSearched] = useState(false)
  const [response, setResponse] = useState<SearchResponse | null>(null)
  const [elapsed, setElapsed] = useState<number | null>(null)
  const [keyword, setKeyword] = useState('')
  const [category, setCategory] = useState('all')
  const [sort, setSort] = useState('default')
  const [resultLayout, setResultLayout] = useState<'grid' | 'list'>('grid')
  const [page, setPage] = useState(1)
  const [detail, setDetail] = useState<SearchImage | null>(null)
  /** What the detail opens on: the result, its stored image's editor, or the form that stores a 现网 result. */
  const [detailMode, setDetailMode] = useState<ResultDetailMode>('view')
  /** Annotation saved (or images deleted) from the detail since these results came in; see features/search-detail. */
  const [edits, setEdits] = useState<ResultEdits>(NO_RESULT_EDITS)
  /**
   * 现网 results stored in the library since they came in (features/result-import), by the answer they
   * belong to: their ids (「image-N」) only name a result within one answer. A batch keeps one per query
   * image, so its marks survive switching between them; a new search or run starts over.
   */
  const [importLog, setImportLog] = useState<ReadonlyMap<SearchResponse, ResultImports>>(() => new Map())
  /** 入库所选: the 现网 results being stored together, with the answer they belong to. */
  const [importBatch, setImportBatch] = useState<{ response: SearchResponse; items: SearchImage[] } | null>(null)
  /** The category tree is read once a stored image's detail opens (its path; the editor's picker). */
  const [treeWanted, setTreeWanted] = useState(false)
  const [downloading, setDownloading] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [downloadItems, setDownloadItems] = useState<SearchImage[] | null>(null)
  const [apiBase, setApiBase] = useState(loadBaseUrl)
  const [apiDraft, setApiDraft] = useState(apiBase)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [connection, setConnection] = useState<'checking' | 'online' | 'offline'>('checking')
  const sceneCatalog = useSceneSelection(scene, setScene, apiBase)
  const searchCategories = useCategoryTree(apiBase, treeWanted)
  const activeRequest = useRef<AbortController | null>(null)

  const checkConnection = useCallback(async () => {
    setConnection('checking')
    const result = await pingApi(apiBase)
    setConnection(result.online ? 'online' : 'offline')
  }, [apiBase])
  useEffect(() => { void checkConnection() }, [checkConnection])
  useEffect(() => {
    if (!file) { setPreview(''); return }
    const objectUrl = URL.createObjectURL(file)
    setPreview(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [file])
  useEffect(() => () => activeRequest.current?.abort(), [])
  useEffect(() => { setPage(1) }, [keyword, category, sort])
  useEffect(() => { if (detail && (isEditableResult(detail) || isImportableResult(detail))) setTreeWanted(true) }, [detail])

  const resetResults = useCallback(() => {
    activeRequest.current?.abort()
    activeRequest.current = null
    setBusy(false); setResponse(null); setSearched(false)
    setPage(1); setCategory('all'); setKeyword(''); setElapsed(null)
    setSelected(new Set()); setActiveQueryName(''); setActiveQueryImage(null); setDetail(null); setEdits(NO_RESULT_EDITS)
    setImportLog(new Map()); setImportBatch(null)
  }, [])
  /** What storing a 现网 result of the answer `target` came to (null: back to not stored). */
  const recordImport = useCallback((target: SearchResponse, card: SearchImage, record: ResultImport | null) => {
    setImportLog(current => {
      const records = new Map(current.get(target) ?? NO_RESULT_IMPORTS)
      if (record) records.set(card.id, record)
      else records.delete(card.id)
      return new Map(current).set(target, records)
    })
  }, [])
  // Another scene makes a single search's results stale. A batch keeps what each image already
  // got (its queue says where from) until the images are searched again (「全部重新搜索」).
  const queryKindRef = useRef(queryKind)
  queryKindRef.current = queryKind
  useEffect(() => { if (queryKindRef.current === 'single') resetResults() }, [scene, resetResults])
  const handleBatchRunningChange = useCallback((running: boolean) => {
    setBatchRunning(running)
    if (running) resetResults()
  }, [resetResults])
  const handleBatchResult = useCallback(({ response: result, file: queryFile, elapsed: seconds }: BatchSearchResult) => {
    setResponse(result); setSearched(true); setElapsed(seconds); setActiveQueryName(queryFile.name); setActiveQueryImage(queryFile)
    setSelected(new Set()); setPage(1); setCategory('all'); setKeyword(''); setSort('default')
    setDetail(null)
    if (result.message) notify.info(result.message, { title: '搜索提示' })
  }, [])
  function toggleSelected(id: string) {
    setSelected(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function selectFile(next: File | undefined) {
    if (!next) return
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/bmp'].includes(next.type)) {
      notify.warn('请选择 JPG、PNG、WebP 或 BMP 格式的图片。', { title: '不能用这张图片' }); return
    }
    if (next.size > maxBytes || next.size === 0) { notify.warn('图片大小需大于 0 且不超过 15 MB。', { title: '不能用这张图片' }); return }
    resetResults(); setFile(next); setMode('file')
  }
  async function runSearch() {
    if (busy || batchRunning) return
    if (searchTarget !== 'global' && !sceneCatalog.selectionValid) { notify.warn('场景目录不可用，请刷新后重试。', { title: '暂时不能搜索' }); return }
    if (mode === 'file' && !file) { notify.warn('请先上传一张查询图片。', { title: '暂时不能搜索' }); return }
    if (mode === 'url' && !safeHttpUrl(url.trim())) { notify.warn('请输入有效的 HTTP 或 HTTPS 图片链接。', { title: '暂时不能搜索' }); return }
    const controller = new AbortController()
    activeRequest.current?.abort(); activeRequest.current = controller
    setBusy(true); setResponse(null); setSearched(false); setEdits(NO_RESULT_EDITS); setImportLog(new Map())
    setCategory('all'); setKeyword(''); setPage(1); setElapsed(null)
    setSelected(new Set()); setActiveQueryName(mode === 'file' ? file!.name : url.trim())
    setActiveQueryImage(mode === 'file' ? file! : url.trim())
    const started = performance.now()
    const timer = window.setTimeout(() => controller.abort('timeout'), 120000)
    try {
      const common = { file: mode === 'file' ? file! : undefined, url: mode === 'url' ? url.trim() : undefined, baseUrl: apiBase, signal: controller.signal }
      const result = searchTarget === 'local'
        ? await searchLocalImages({ ...common, scoreThreshold: rejectOff ? 0 : clampScoreThreshold(scoreThreshold), scene })
        : searchTarget === 'auto'
          // 业务搜图 takes no threshold: the whole image and the regions each use the server's (AUTO_SEARCH_CONFIG)
          ? await searchAutoImages({ ...common, scene, topK: autoTopK, globalFallback })
          : await searchGlobalImages({ ...common, searchNum })
      if (activeRequest.current !== controller) return
      setResponse(result); setSearched(true); setElapsed((performance.now() - started) / 1000)
      // 业务搜图: the request went through, but its Global fallback did not — worth more than a hint
      if (result.fallback?.status === 'failed') notify.warn(result.message ?? '现网 Global 兜底没有成功。', { title: 'Global 兜底失败' })
      else if (result.message) notify.info(result.message, { title: '搜索提示' })
    } catch (cause) {
      if (activeRequest.current !== controller) return
      if (unknownScene(cause)) void sceneCatalog.refresh()
      notify.error(controller.signal.aborted ? '搜索等待超时，请稍后重试。' : sceneError(cause), { title: '搜索失败' })
    } finally {
      window.clearTimeout(timer)
      if (activeRequest.current === controller) { activeRequest.current = null; setBusy(false) }
    }
  }
  async function saveImage(item: SearchImage) {
    if (downloading) return
    setDownloading(item.id)
    try { await downloadImage(item, apiBase); notify.success('已发起图片下载，请在浏览器下载列表中查看。') }
    catch (cause) {
      // The source can still be opened by hand and saved from there
      const original = safeHttpUrl(item.imageUrl ?? item.thumbnailUrl ?? '')
      notify.error(cause instanceof Error ? cause.message : '下载失败，请打开原图另存为。', {
        title: '图片下载失败',
        action: original ? { label: '打开原图', href: original } : undefined,
      })
    }
    finally { setDownloading(null) }
  }
  function navigate(next: View) {
    setView(next)
    setMobileNav(false)
    setToolsQuery(NO_TOOLS_QUERY)
    try {
      const url = new URL(window.location.href)
      // 每个页面都能用地址打开，刷新后还在原来那一页；默认页不带参数
      if (next !== DEFAULT_VIEW) url.searchParams.set('view', next)
      else url.searchParams.delete('view')
      if (next !== 'scenes') url.searchParams.delete('sceneTab')
      // Each linked view owns one parameter (?enum=, ?category=); drop the ones of the other views.
      for (const [key, param] of Object.entries(linkedViews)) if (key !== next) url.searchParams.delete(param)
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    } catch { /* the in-app view still changes when the URL cannot be updated */ }
  }
  /** 数据核对 → the page where an issue gets fixed, with that page's own parameters (?sceneTab=sync). */
  function openFromCheck(next: View, params?: Readonly<Record<string, string>>) {
    navigate(next)
    if (!params) return
    try {
      const url = new URL(window.location.href)
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    } catch { /* the page opens without them */ }
  }
  /**
   * 模型工具 · 菜谱识别 with the query of these results (业务搜图): GroundingDINO's boxes, each box's
   * closest dishes and the threshold. A link query cannot be handed over: the tool opens empty.
   */
  function openRecipeTool() {
    openTool('recipe', { ...NO_TOOLS_QUERY, file: activeQueryImage instanceof File ? activeQueryImage : null })
  }
  /**
   * 「调阈值看效果」: 模型工具 · 业务搜图 with the query (the one being typed, or a batch's image whose
   * results are shown), its scene and top_k. Run once, it tries other whole-image and region thresholds
   * on what it found.
   */
  function openAutoTool() {
    const query = queryKind === 'single' ? (mode === 'file' ? file : safeHttpUrl(url.trim())) : activeQueryImage
    openTool('auto', {
      file: query instanceof File ? query : null,
      link: typeof query === 'string' ? query : null,
      auto: { scene, topK: autoTopK },
    })
  }
  function openTool(tool: 'recipe' | 'auto', query: ToolsQuery) {
    setDetail(null)
    navigate('tools')
    setToolsQuery(query)
    try {
      const next = new URL(window.location.href)
      next.searchParams.set('tool', tool)
      window.history.replaceState(null, '', `${next.pathname}${next.search}${next.hash}`)
    } catch { /* the tools open on their default tool */ }
  }
  /** A result's detail, opened on the result itself, its stored image's editor or the import form. */
  function openDetail(item: SearchImage, mode: ResultDetailMode = 'view') {
    setDetailMode(mode)
    setDetail(item)
  }
  /** 入库所选: store these 现网 results together (one annotation). */
  function openImportBatch(targets: SearchImage[]) {
    if (!response || !targets.length) return
    setTreeWanted(true)
    searchCategories.refresh()  // categories may have been edited since the tree was read
    setImportBatch({ response, items: targets })
  }
  /** The editor wrote the image stored from a 现网 result: its record shows what is stored now. */
  function importStored(card: SearchImage, image: ImageDetail) {
    const record = imports.get(card.id)
    if (!response || !record) return
    recordImport(response, card, withStoredImage(record, {
      id: image.id,
      imageUrl: image.imageUrl ?? record.image?.imageUrl ?? null,
      originalUrl: image.originalUrl ?? record.image?.originalUrl ?? null,
      categoryId: image.categoryId,
      labelStatus: image.labelStatus,
      scenes: image.scenes,
      description: image.description,
      tags: image.tags,
      foodState: image.foodState,
    }))
  }
  /** The image stored from a 现网 result was deleted in the editor (null: it was gone already): the result can be stored again. */
  function importDeleted(card: SearchImage, result: ImageDeleteResult | null) {
    setDetail(null)
    if (response) recordImport(response, card, null)
    if (result === null) notify.info('入库的这张图片已经被删除了。')
    else notify.success(result.cleanup === 'done' ? '已删除入库的图片，向量和原图、缩略图已清理。' : '已删除入库的图片；向量和图片文件稍后由清理任务删除。')
  }
  /** ← / → in the detail: another result of the list, with the results page following it. */
  function showResult(item: SearchImage) {
    setDetail(item)
    const index = sorted.findIndex(entry => entry.id === item.id)
    if (index >= 0) setPage(Math.floor(index / pageSize) + 1)
  }
  /**
   * The detail's editor wrote a stored image: its card shows what is stored now. The scene label
   * is worked out for a new category (the server sends it only with search results).
   */
  function resultStored(card: SearchImage, image: ImageDetail) {
    const searched = sceneCatalog.data?.scenes.find(entry => entry.code === response?.scene)
    const sceneLabel = savedSceneLabel(card, image, searched, searchCategories.tree)
    setEdits(current => withSaved(current, card.id, savedAnnotation(image, sceneLabel)))
  }
  /** The detail's editor deleted the image (null: it was gone already): it leaves the results. */
  function resultDeleted(card: SearchImage, result: ImageDeleteResult | null) {
    setDetail(null)
    setEdits(current => withDeleted(current, card.id))
    setSelected(current => {
      if (!current.has(card.id)) return current
      const next = new Set(current)
      next.delete(card.id)
      return next
    })
    if (result === null) notify.info('这张图片已经被删除了。')
    else notify.success(result.cleanup === 'done' ? '已删除图片，向量和原图、缩略图已清理。' : '已删除图片；向量和图片文件稍后由清理任务删除。')
  }
  function saveSettings() {
    const next = apiDraft.trim().replace(/\/+$/, '')
    if (next && !safeHttpUrl(next)) { return }
    resetResults(); setApiBase(next)
    try { localStorage.setItem('food-atlas-api', next) } catch { /* settings remain usable for this session */ }
    setSettingsOpen(false)
  }

  // The search's results as they are now: annotation saved from the detail since, deleted images left out
  const { items, edited } = useMemo(() => applyResultEdits(response?.items ?? [], edits), [response, edits])
  // 现网 results stored in the library since (or tried): features/result-import
  const imports = (response && importLog.get(response)) || NO_RESULT_IMPORTS
  const categories = [...new Set(items.flatMap(item => item.category ? [item.category] : []))]
  const filtered = items.filter(item => (category === 'all' || item.category === category) && (!keyword || `${item.title} ${item.tags} ${item.category ?? ''} ${item.sceneLabel ?? ''} ${item.siteName ?? ''}`.toLocaleLowerCase().includes(keyword.toLocaleLowerCase())))
  const sorted = sort === 'similarity' ? [...filtered].sort((a, b) => (b.similarity ?? -Infinity) - (a.similarity ?? -Infinity)) : filtered
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize))
  const currentPage = Math.min(page, pages)
  const visible = sorted.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  /** The result in the detail as it is now (an edit since may have changed its card). */
  const shownDetail = detail ? items.find(item => item.id === detail.id) ?? null : null
  const searchedScene = response?.scene
    ? { code: response.scene, name: sceneCatalog.data?.scenes.find(entry => entry.code === response.scene)?.name ?? response.scene }
    : null
  const pageInfo = navigation.find(item => item.key === view)!
  // 正在「账号管理」里时被取消了管理员：回到默认页
  useEffect(() => {
    if (view === 'accounts' && !admin) navigate(DEFAULT_VIEW)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- navigate 每次渲染都是新的，只看这两个值
  }, [view, admin])
  const inputReady = mode === 'file' ? Boolean(file) : Boolean(safeHttpUrl(url.trim()))
  const queryImageUrl = mode === 'url' ? safeHttpUrl(url.trim()) : null
  const waitingForResults = busy || (queryKind === 'batch' && batchRunning && !searched)
  const selectedItems = items.filter(item => selected.has(item.id))
  // 现网 results (现网 Global, 业务搜图's Global fallback) can be stored in the library from here
  const importShown = items.some(isImportableResult)
  const selectedImportable = importableResults(selectedItems, imports)
  // 业务搜图: 菜谱识别's card is dish names, not an image — it is listed, but never selected or counted as one
  const imageCount = items.filter(hasImage).length
  const recipeCount = items.length - imageCount
  // 业务搜图: hits of its region search (the whole image had nothing over the threshold)
  const regionCount = items.filter(item => item.region).length
  /** 业务搜图's query, to look at in 模型工具 · 菜谱识别 (its boxes and their dishes). */
  const recipeToolButton = <button type="button" className="btn btn-secondary" onClick={openRecipeTool}>
    <ChefHat size={14} />{activeQueryImage instanceof File ? '在模型工具里看这张图的检测框和菜谱识别' : '打开模型工具 · 菜谱识别'}
  </button>
  /** 业务搜图 found nothing: its query in 模型工具 · 业务搜图, to see what each step lacked and try other thresholds. */
  const autoToolButton = <button type="button" className="btn btn-secondary" onClick={openAutoTool}>
    <SlidersHorizontal size={14} />在模型工具里逐步排查、调阈值
  </button>
  const selectable = visible.filter(hasImage)
  const allPageSelected = selectable.length > 0 && selectable.every(item => selected.has(item.id))
  const somePageSelected = selectable.some(item => selected.has(item.id))
  function togglePageSelection() {
    setSelected(current => {
      const next = new Set(current)
      const remove = selectable.every(item => next.has(item.id))
      selectable.forEach(item => { if (remove) next.delete(item.id); else next.add(item.id) })
      return next
    })
  }

  /** A search is running (single or batch): its target and parameters stay as they are. */
  const controlsLocked = busy || batchRunning
  /** What a batch run searches with; the panel reads it when a run starts. */
  const batchRequest: BatchSearchRequest = searchTarget === 'local'
    ? { target: 'local', scene, scoreThreshold: rejectOff ? 0 : clampScoreThreshold(scoreThreshold) }
    : searchTarget === 'auto'
      ? { target: 'auto', scene, topK: autoTopK, globalFallback }
      : { target: 'global', searchNum }
  /** The target's parameters, shown once: under the query image (single) or above the queue (batch). */
  const searchControls = <div className="query-scene-score">
    {searchTarget !== 'global' && (
      <SceneSelect
        id="search-scene"
        className="search-scene-select"
        value={scene}
        disabled={controlsLocked}
        onChange={setScene}
      />
    )}
    {searchTarget === 'global' && <SearchNumControl value={searchNum} disabled={controlsLocked} onChange={setSearchNum} />}
    {searchTarget === 'auto' && <>
      <SearchNumControl
        value={autoTopK}
        disabled={controlsLocked}
        onChange={setAutoTopK}
        range={AUTO_TOP_K_RANGE}
        hint={`自建库取达到阈值的前 N 条；兜底时向 Global 要 N 条 · 默认 ${AUTO_TOP_K_DEFAULT} · 范围 ${AUTO_TOP_K_MIN}–${AUTO_TOP_K_MAX}`}
        title="接口参数 top_k：两个通道共用一个数量"
      />
      <label className="global-fallback-toggle" title="接口参数 global_fallback。整图和区域搜索都没有达到阈值的结果、菜谱识别（服务端开启时）也没有识别到菜名，才会兜底。Global 是外部付费服务，没命中时会多花几秒">
        <input type="checkbox" checked={globalFallback} disabled={controlsLocked} onChange={event => setGlobalFallback(event.target.checked)} />
        自建库没有结果时，用现网 Global 兜底
      </label>
      {/* 业务搜图 takes no threshold: AUTO_SEARCH_CONFIG has one for the whole image and one for the regions */}
      <div className="auto-threshold-note" aria-label="相似度阈值">
        <div className="score-threshold-header">
          <SlidersHorizontal size={14} aria-hidden />
          <span className="score-threshold-title">相似度阈值</span>
          <span className="score-threshold-hint">服务端配置（AUTO_SEARCH_CONFIG）：整图和区域各一个，请求里不传</span>
        </div>
        <button type="button" className="text-button" title="打开「模型工具 · 业务搜图」：带上查询图、场景和返回数量，跑一遍后拖动整图、区域两个阈值看结果怎么变" onClick={openAutoTool}>
          调阈值看效果
        </button>
      </div>
    </>}
    {searchTarget !== 'auto' && <ScoreThresholdControl
      scoreThreshold={scoreThreshold}
      rejectOff={rejectOff}
      disabled={controlsLocked || searchTarget === 'global'}
      scoreBeforeOff={scoreBeforeOff}
      onScoreChange={setScoreThreshold}
      onRejectOffChange={(off, restore) => {
        if (off) {
          setScoreBeforeOff(scoreThreshold)
          setRejectOff(true)
          setScoreThreshold(0)
        } else {
          setRejectOff(false)
          setScoreThreshold(clampScoreThreshold(restore ?? scoreBeforeOff))
        }
      }}
    />}
  </div>

  // Enum labels (GET /api/enums) for every page; loaded once the backend answers ping.
  return <SceneApiContext.Provider value={apiBase}><EnumCatalogProvider apiBase={apiBase} enabled={connection === 'online'}><div className={`app-shell ${navCollapsed ? 'nav-collapsed' : ''}`}>
    {mobileNav && <button className="sidebar-scrim" aria-label="关闭导航" onClick={() => setMobileNav(false)} />}
    <aside className={`sidebar ${mobileNav ? 'sidebar-open' : ''}`}>
      <div className="sidebar-heading"><span>导航</span><button className="icon-button collapse-navigation" aria-label={navCollapsed ? '展开侧栏' : '收起侧栏'} title={navCollapsed ? '展开侧栏' : '收起侧栏'} aria-expanded={!navCollapsed} onClick={() => setNavCollapsed(value => !value)}>{navCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}</button></div>
      <nav aria-label="主导航"><span className="nav-group-label">图像检索</span>
        {navigation.filter(item => item.key !== 'accounts' || admin).map(({ key, icon: Icon, name }) => <div key={key}>
          {key === 'library' && <span className="nav-group-label nav-group-second">数据管理</span>}
          {key === 'accounts' && <span className="nav-group-label nav-group-second">系统</span>}
          <button className={`nav-item ${view === key ? 'active' : ''}`} onClick={() => navigate(key)} aria-label={name} title={name} aria-current={view === key ? 'page' : undefined}>
            <span className="nav-icon"><Icon size={16} strokeWidth={1.6} /></span><span className="nav-label">{name}</span>
          </button>
        </div>)}
      </nav>
      <div className="sidebar-bottom">
        <button className="sidebar-connection" disabled={batchRunning} onClick={() => { setApiDraft(apiBase); setSettingsOpen(true) }}><span className={`status-dot ${connection}`} /><span>{connection === 'online' ? '搜索服务可连接' : connection === 'checking' ? '检查服务连接…' : '搜索服务未连接'}</span><Settings2 size={15} /></button>
        <div className="sidebar-footer"><span className="avatar"><Database size={17} /></span><div>图像管理工作台<small>前端预览 · v0.1</small></div></div>
      </div>
    </aside>

    <div className="main-shell"><header className="topbar"><div className="topbar-left"><button className="icon-button mobile-menu" aria-label="展开导航" onClick={() => setMobileNav(true)}><Menu size={20} /></button><div className="topbar-title"><h1>{pageInfo.name}</h1><span>食材图像管理 / {pageInfo.description}</span></div></div><div className="topbar-actions"><button className="icon-button" title="使用说明" aria-label="使用说明" onClick={() => setHelpOpen(true)}><CircleHelp size={17} /></button><button className="icon-button" title="连接设置" aria-label="连接设置" disabled={batchRunning} onClick={() => { setApiDraft(apiBase); setSettingsOpen(true) }}><Settings2 size={17} /></button><UserMenu onOpenAccounts={admin ? () => navigate('accounts') : undefined} /></div></header>
    <main className={view === 'search' ? 'search-page' : view === 'library' ? 'management-page library-page' : view === 'import' ? 'management-page import-page' : 'management-page'}>
      {view !== 'search' && view !== 'tools' && view !== 'enums' && view !== 'categories' && view !== 'scenes' && view !== 'models' && view !== 'consistency' && view !== 'accounts' && <ManagementViews view={view} onNavigate={navigate} apiBase={apiBase} />}
      {view === 'accounts' && admin && <AccountsPage />}
      {view === 'tools' && <ToolsPage apiBase={apiBase} initialFile={toolsQuery.file} initialLink={toolsQuery.link} initialAuto={toolsQuery.auto} />}
      {view === 'enums' && <EnumConfigPage apiBase={apiBase} />}
      {view === 'models' && <ModelVersionsPage apiBase={apiBase} />}
      {view === 'consistency' && <ConsistencyPage apiBase={apiBase} onOpen={openFromCheck} />}
      {view === 'categories' && <CategoryConfigPage apiBase={apiBase} />}
      {view === 'scenes' && <SceneConfigPage apiBase={apiBase} />}
      <div className="search-view" hidden={view !== 'search'}>
        <div className="search-workspace">
          <section className="query-panel panel" aria-label="图像搜索"><div className="query-toolbar">
            <div className="query-kind-tabs" aria-label="搜索模式">
              <button aria-pressed={queryKind === 'single'} className={queryKind === 'single' ? 'active' : ''} disabled={batchRunning} onClick={() => { if (queryKind !== 'single') { resetResults(); setQueryKind('single') } }}>单张搜索</button>
              <button aria-pressed={queryKind === 'batch'} className={queryKind === 'batch' ? 'active' : ''} disabled={busy} onClick={() => { if (queryKind !== 'batch') { resetResults(); setQueryKind('batch') } }}>批量搜索</button>
            </div>
            <span className="subtle-label">{queryKind === 'batch' ? '≤30 张 · 15 MB/张' : '≤15 MB'}</span>
            </div>
            <div className="segmented search-target-tabs" aria-label="搜索目标">
              {SEARCH_TARGETS.map(target => <button
                type="button"
                key={target.key}
                className={searchTarget === target.key ? 'selected' : ''}
                aria-pressed={searchTarget === target.key}
                title={target.title}
                disabled={controlsLocked}
                onClick={() => {
                  if (searchTarget === target.key) return
                  // A batch keeps the results its images already have; a single search starts over
                  if (queryKind === 'single') resetResults()
                  setSearchTarget(target.key)
                }}
              >{target.label}</button>)}
            </div>
            {queryKind === 'batch' && <p className="search-target-batch-note">{BATCH_TARGET_NOTES[searchTarget]}</p>}
            {queryKind === 'batch' && <div className="query-batch-controls">{searchControls}</div>}
            <div hidden={queryKind !== 'single'}>
            <div className="query-body"><div className="query-source"><div className="segmented" aria-label="查询方式"><button className={mode === 'file' ? 'selected' : ''} aria-pressed={mode === 'file'} onClick={() => { if (mode !== 'file') { resetResults(); setMode('file') } }}><Upload size={14} />本地上传</button><button className={mode === 'url' ? 'selected' : ''} aria-pressed={mode === 'url'} onClick={() => { if (mode !== 'url') { resetResults(); setMode('url') } }}><Link2 size={14} />图片链接</button></div>
              {mode === 'file' ? <div className={`upload-area ${dragging ? 'is-dragging' : ''} ${file ? 'has-image' : ''}`} onDragOver={event => { event.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); selectFile(event.dataTransfer.files[0]) }}>
                {file && preview ? <><QueryPreview key={preview} src={preview} /><div className="selected-file-info"><b>{file.name}</b><span>{(file.size / 1024).toFixed(0)} KB · 已选择查询图片</span><ImageFilePicker className="replace-image" label="选择查询图片" onFiles={files => selectFile(files[0])}><Upload size={13} />更换图片</ImageFilePicker></div><button className="remove-image" aria-label="移除查询图片" onClick={() => { resetResults(); setFile(null) }}><X size={15} /></button></> : <ImageFilePicker className="upload-trigger" label="选择查询图片" onFiles={files => selectFile(files[0])}><span className="upload-icon"><UploadCloud size={25} strokeWidth={1.3} /></span><span className="upload-copy"><b>点击上传，或拖拽图片至此</b><small>支持 JPG、PNG、WebP、BMP 格式</small></span></ImageFilePicker>}
              </div> : <div className="url-input-area"><label className="sr-only" htmlFor="image-url">图片地址</label><input id="image-url" className="input" type="url" placeholder="https://example.com/image.jpg" value={url} onChange={event => { resetResults(); setUrl(event.target.value) }} /><p>请填写可公开访问的图片直链。</p>{queryImageUrl && <QueryPreview key={queryImageUrl} src={queryImageUrl} />}</div>}
            </div>
            {queryKind === 'single' && searchControls}
            <div className="query-actions">
              <button className="btn btn-primary search-button" onClick={() => void runSearch()} disabled={!inputReady || busy || (searchTarget !== 'global' && !sceneCatalog.selectionValid)}>{busy ? <LoaderCircle size={15} className="spin" /> : <Search size={15} />}{busy ? '正在搜索相似图片…' : '开始搜索'}</button>
              {busy && <button className="text-button cancel-search" onClick={() => { activeRequest.current?.abort(); activeRequest.current = null; setBusy(false); notify.info('已取消本次搜索。') }}>取消搜索</button>}
              <button className="btn btn-secondary" disabled={!file && !url && !searched} onClick={() => { resetResults(); setFile(null); setUrl('') }}>重置</button>
            </div>
            </div>
            </div>
            <div hidden={queryKind !== 'batch'}><BatchSearchPanel active={queryKind === 'batch'} baseUrl={apiBase} request={batchRequest} blocked={searchTarget !== 'global' && !sceneCatalog.selectionValid ? '场景目录不可用，请刷新场景后重试。' : null} onResult={handleBatchResult} onClearResult={resetResults} onRunningChange={handleBatchRunningChange} /></div>
          </section>

          <section className="results-panel panel" aria-labelledby="results-heading">
            <div className="result-toolbar">
              <div className="results-heading" title={activeQueryName && searched ? `当前查询：${activeQueryName}` : undefined}>
                <h2 id="results-heading">搜索结果</h2>
                {searched && <span className="count-badge">{items.length}</span>}
                {elapsed !== null && <span className="result-timing" aria-label={`检索耗时 ${elapsed.toFixed(2)} 秒`}>{elapsed.toFixed(2)} s</span>}
              </div>
              <div className="result-filters">
                <div className="filter-input"><Search size={15} /><input aria-label="搜索结果标题或来源" placeholder="搜索结果标题或来源" value={keyword} disabled={!items.length} onChange={event => setKeyword(event.target.value)} /></div>
                <div className="toolbar-select"><ListFilter size={15} /><select aria-label="筛选类别" value={category} disabled={!categories.length} onChange={event => setCategory(event.target.value)}><option value="all">全部类别</option>{categories.map(name => <option key={name} value={name}>{name}</option>)}</select></div>
                <div className="toolbar-select"><SlidersHorizontal size={15} /><select aria-label="结果排序" value={sort} disabled={!items.length} onChange={event => setSort(event.target.value)}><option value="default">默认排序</option><option value="similarity">相似度优先</option></select></div>
                <div className="view-toggle" aria-label="搜索结果展示方式"><button className={resultLayout === 'grid' ? 'selected' : ''} aria-label="网格展示结果" aria-pressed={resultLayout === 'grid'} onClick={() => setResultLayout('grid')}><LayoutGrid size={16} /></button><button className={resultLayout === 'list' ? 'selected' : ''} aria-label="列表展示结果" aria-pressed={resultLayout === 'list'} onClick={() => setResultLayout('list')}><List size={17} /></button></div>
              </div>
            </div>
            {items.length > 0 && <div className="selection-bar">
              <div className="selection-actions">
                <label className="select-page"><input className="result-checkbox" type="checkbox" aria-label="选择本页" checked={allPageSelected} ref={element => { if (element) element.indeterminate = somePageSelected && !allPageSelected }} onChange={togglePageSelection} />选择本页</label>
                <button className="text-button" onClick={() => setSelected(new Set(items.filter(hasImage).map(item => item.id)))}>选择全部结果</button>
                <span className="selection-count" role="status">已选择 {selectedItems.length} 张</span>
                {selectedItems.length > 0 && <button className="text-button" onClick={() => setSelected(new Set())}>清空选择</button>}
              </div>
              {activeQueryName && searched && <div className="active-query-name" title={activeQueryName}><ImageIcon size={13} /><span>当前查询：{activeQueryName}</span></div>}
              {importShown && <button className="btn btn-primary bulk-import-button" disabled={!selectedImportable.length} title={selectedImportable.length ? '用同一份标注把所选的现网结果存进自建库' : '勾选还没入库的现网结果后可以一起入库'} onClick={() => openImportBatch(selectedImportable)}><CloudUpload size={15} />入库所选{selectedImportable.length > 0 ? `（${selectedImportable.length}）` : ''}</button>}
              <button className="btn btn-primary bulk-download-button" disabled={!selectedItems.length} onClick={() => setDownloadItems(selectedItems)}><ArrowDownToLine size={15} />批量下载{selectedItems.length > 0 ? `（${selectedItems.length}）` : ''}</button>
            </div>}
            <div className={`results-content ${resultLayout === 'list' ? 'content-list' : ''}`}>
            {waitingForResults ? <div className="loading-state" role="status"><div className="loading-orbit"><ScanLine size={37} strokeWidth={1.3} /></div><h3>正在寻找图片之间的联系</h3><p>{queryKind === 'batch' ? '批量搜索正在进行，查询图片完成后会显示对应结果。' : searchTarget === 'local' ? '正在自建库中检索…' : searchTarget === 'auto' ? (globalFallback ? '先用整图查自建库，没有结果再用图里检测到的区域查、识别菜名，都没有结果再用现网 Global 兜底，请稍候…' : '先用整图查自建库，没有结果再用图里检测到的区域查、识别菜名，请稍候…') : '搜索、获取图片并计算相似度，请稍候…'}</p><div className="skeleton-row">{[1, 2, 3].map(n => <div className="skeleton-card" key={n} />)}</div></div>
              : !searched ? <SearchNeverEmpty />
              : !visible.length ? (items.length
                ? <SearchFilteredEmpty onClear={() => { setKeyword(''); setCategory('all') }} />
                : <SearchNoMatch
                    message={response?.message}
                    libraryLikelyEmpty={response?.source === 'empty'}
                    onGoImport={() => navigate('import')}
                    // only 业务搜图 answers carry `fallback`: it detected regions and dishes that came to nothing
                    action={response?.fallback ? <>{autoToolButton}{recipeToolButton}</> : undefined}
                  />)
              : resultLayout === 'list' ? <ResultTable items={visible} outputsHeating={response?.outputsHeating} edited={edited} imports={imports} onDetail={openDetail} onDownload={item => void saveImage(item)} downloading={downloading} selected={selected} onToggle={toggleSelected} />
              : <div className="result-grid">{visible.map(item => <article className={`result-card ${selected.has(item.id) ? 'result-selected' : ''}`} key={item.id}>
                  {/* 菜谱识别's card has no image: nothing to select, score or download */}
                  {hasImage(item) && <label className="image-select"><input className="result-checkbox" type="checkbox" aria-label={`选择图片：${item.title}`} checked={selected.has(item.id)} onChange={() => toggleSelected(item.id)} /></label>}
                  <button className="result-image-button" onClick={() => openDetail(item)} aria-label={`查看图片详情：${item.title}`}>
                    <ResultThumbnail item={item} />{hasImage(item) && <Score value={item.similarity} />}<SourceBadge source={item.source} region={item.region} /><span className="image-hover-hint"><Search size={15} />查看详情</span>
                  </button>
                  <div className="result-card-body">
                    <ResultMetadata
                      item={item}
                      edited={edited.has(item.id)}
                      stored={imports.get(item.id)?.status === 'stored'}
                      onDetail={() => openDetail(item)}
                      action={hasImage(item) ? <>
                        {isImportableResult(item) && <ImportAction item={item} record={imports.get(item.id)} onOpen={openDetail} />}
                        <button className="icon-button download-button" title="下载图片" aria-label={`下载图片：${item.title}`} disabled={Boolean(downloading)} onClick={() => void saveImage(item)}>{downloading === item.id ? <LoaderCircle size={16} className="spin" /> : <ArrowDownToLine size={16} />}</button>
                      </> : undefined}
                      footer={hasImage(item) && (item.outputsHeating || response?.outputsHeating) ? <HeatingFields show compact heatingGroup={item.heatingGroup} foodState={item.foodState} /> : undefined}
                    />
                  </div>
                </article>)}</div>}
            </div>
            <div className="results-footer"><span>{searched ? `共 ${imageCount} 张图片${recipeCount ? ` · 另有 ${recipeCount} 条菜谱识别结果` : ''}${filtered.length !== items.length ? ` · 筛选后 ${filtered.length} ${recipeCount ? '条' : '张'}` : ''}` : '搜索结果将在这里展示'}{items.length > 0 && !categories.length && <small> · 暂无类别数据</small>}</span><div className="pagination"><button className="icon-button" aria-label="上一页" disabled={currentPage <= 1 || !items.length} onClick={() => setPage(currentPage - 1)}><ArrowLeft size={15} /></button><span>{currentPage} <small>/ {pages}</small></span><button className="icon-button" aria-label="下一页" disabled={currentPage >= pages || !items.length} onClick={() => setPage(currentPage + 1)}><ArrowRight size={15} /></button></div></div>
          </section>
        </div>
        <div className="search-bottom-note">{response?.traceId && <span className="trace-id" title={response.traceId}>请求 ID：{response.traceId}</span>}{response?.source === 'self' && <span className="source-mode-note">{regionCount > 0 ? `检索通道：整图没有达到阈值的结果，区域搜索${recipeCount > 0 ? ' + 菜谱识别' : ''}` : `检索通道：自建${recipeCount > 0 ? ' + 菜谱识别' : ''}`}</span>}{response?.source === 'recipe' && <span className="source-mode-note">检索通道：自建库没有结果，菜谱识别出了菜名</span>}{/* M6: FlyB not a product-success path for self-built acceptance */}{response?.source === 'global' && <span className="source-mode-note">检索通道：自建库没有结果，现网 Global 兜底</span>}{response?.source === 'empty' && <span className="source-mode-note">检索通道：无结果{response.fallback?.status === 'failed' ? '（Global 兜底失败）' : response.fallback?.status === 'empty' ? '（Global 也没有结果）' : ''}</span>}<span className="local-filter-note">类别筛选与分页仅作用于本次搜索结果</span></div>
      </div>
    </main></div>

    {shownDetail && <ResultDetailDialog
      item={shownDetail}
      list={sorted}
      onShow={showResult}
      edited={edited.has(shownDetail.id)}
      outputsHeating={Boolean(response?.outputsHeating)}
      scene={searchedScene}
      queryImage={activeQueryImage}
      apiBase={apiBase}
      categories={searchCategories}
      downloading={downloading}
      onDownload={item => void saveImage(item)}
      onSaveOptions={item => setDownloadItems([item])}
      recipeTool={recipeToolButton}
      onEditStart={searchCategories.refresh}
      onStored={resultStored}
      onDeleted={resultDeleted}
      onManageScenes={() => { setDetail(null); openFromCheck('scenes', { sceneTab: 'sync' }) }}
      onUpload={() => { setDetail(null); navigate('import') }}
      onClose={() => setDetail(null)}
      initialMode={detailMode}
      importRecord={imports.get(shownDetail.id)}
      onImportRecord={(card, record) => { if (response) recordImport(response, card, record) }}
      onImportStored={importStored}
      onImportDeleted={importDeleted}
    />}
    {importBatch && <ResultImportDialog
      items={importBatch.items}
      imports={importLog.get(importBatch.response) ?? NO_RESULT_IMPORTS}
      apiBase={apiBase}
      categories={searchCategories}
      onRecord={(card, record) => recordImport(importBatch.response, card, record)}
      // As the library's batch actions: a finished run clears the selection, a cancelled one keeps it
      onFinished={() => setSelected(new Set())}
      onEdit={card => { setImportBatch(null); openDetail(card, 'edit') }}
      onClose={() => setImportBatch(null)}
    />}
    {downloadItems && <DownloadDialog items={downloadItems} apiBase={apiBase} onClose={() => setDownloadItems(null)} />}
    {settingsOpen && <Dialog title="搜索服务连接" onClose={() => setSettingsOpen(false)}><div className="settings-content"><p>连接现有的图像搜索服务。留空时使用当前站点的接口。</p><label htmlFor="api-base">服务地址</label><input className="input" id="api-base" type="url" placeholder="默认使用站点 /api" value={apiDraft} onChange={event => setApiDraft(event.target.value)} /><small>例如 http://127.0.0.1:8320，不包含 /api 路径。跨域连接需服务端允许访问。</small>{apiDraft.trim() && !safeHttpUrl(apiDraft.trim()) && <p className="inline-error">请输入 HTTP 或 HTTPS 地址。</p>}<div className="connection-info"><span className={`status-dot ${connection}`} />{connection === 'online' ? '接口可连接' : connection === 'checking' ? '正在检查连接…' : '当前未连接，请检查服务地址与后端运行状态'}<button className="text-button" onClick={() => void checkConnection()}>重新检查</button></div><div className="dialog-actions"><button className="btn btn-secondary" onClick={() => setSettingsOpen(false)}>取消</button><button className="btn btn-primary" disabled={Boolean(apiDraft.trim() && !safeHttpUrl(apiDraft.trim()))} onClick={saveSettings}><Check size={16} />保存连接</button></div></div></Dialog>}
    {helpOpen && <Dialog title="开始使用食图" onClose={() => setHelpOpen(false)}><div className="help-content"><div><Search size={21} /><section><h3>以图搜图</h3><p>上传图片或输入可公开访问的图片直链，在自建库中检索。默认场景为「通用」（general）；可切换场景与拒识阈值后点「开始搜索」。切到「现网 Global」时可设置返回数量（1–20 条）。现网 Global 的结果（含业务搜图的 Global 兜底）可以直接存进自建库：卡片上的上传按钮或详情里的「入库并标注」先填类别、标签等标注再入库，勾选多张后「入库所选」用同一份标注一起入库；服务端先取原图，原图取不到时按缩略图从大到小依次尝试，统一存成 JPEG，来源默认记为「外部图搜」；入库后卡片标「已入库」，可在详情里继续编辑标注。「批量搜索」对队列里的每张图使用所选的搜索目标：自建库走多图搜索接口（一次请求多张，共用场景和阈值），改了目标、场景或阈值后可「全部重新搜索」。「业务搜图」走给业务方的接口：先用整图查自建库；整图没有达到阈值的结果时，用 GroundingDINO 在查询图里检测到的区域分别查自建库（结果卡标「自建 · 区域」，详情里能看到是哪个区域），服务端开启菜谱识别时同时识别这些区域里的菜名（作为一条标「菜谱识别」的结果卡排在后面，没有图片）；都没有结果时可用现网 Global 兜底（结果卡标「Global」），返回数量对自建库和 Global 都生效。业务搜图的相似度阈值不随请求传：整图和区域各用服务端配置（AUTO_SEARCH_CONFIG）里的一个。想看一张图的每个检测框识别成了什么、菜谱阈值该设多少，用「模型工具 · 菜谱识别」；想看业务搜图的每一步用了什么参数、为什么有或没有结果、换个整图或区域阈值结果怎么变，点「调阈值看效果」打开「模型工具 · 业务搜图」，跑一遍后拖动两个阈值就能看到，不用重新调用。空库时请先去「上传与导入」入库（PG + S3），不以 FlyB 外搜兜底为完成标准。</p></section></div><div><ArrowDownToLine size={21} /><section><h3>查看与下载</h3><p>点击结果打开详情，勾选图片后可「批量下载」。一体机场景下结果会展示加热组与食物状态（缺字段显示「—」）。</p></section></div><div><FolderOpen size={21} /><section><h3>图库与入库</h3><p>图库按场景筛选（默认 general），缩略图使用 S3 https 地址。入库时可设置类别（取自「食材管理」的类别树）、标签、描述、食物标注、来源与许可；场景按所选类别的规则预览，和规则不同的勾选入库后写成人工纳入 / 排除。单张图片可单独标注。</p></section></div><div><UserRound size={21} /><section><h3>账号与登录</h3><p>进入页面需要先登录，登录后先打开「图片数据」。右上角的账号菜单里可以修改密码、退出登录；管理员还能进「账号管理」新建账号、重置密码、停用或删除账号，以及开关登录页的注册。账号保存在当前浏览器里，换浏览器或清除网站数据后只剩内置管理员和初始密码；它管的是谁能打开页面，后端接口本身没有登录校验。</p></section></div><div className="help-note">相似度仅在服务返回分数时展示；结果分别显示原始类别、场景标签和图片标签。场景标签未配置时显示「未映射」。</div></div></Dialog>}
    {/* The one popup every page signals through notify() */}
    <StatusOverlay />
  </div></EnumCatalogProvider></SceneApiContext.Provider>
}
