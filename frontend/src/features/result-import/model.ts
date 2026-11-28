/**
 * Storing 现网 search results in the self-built library (POST /api/index/url): which results can be
 * stored, the addresses each one is stored from, and what storing it came to. The server tries the
 * addresses in order — the original first, then the thumbnails from large to small — and stores
 * the first one that gives an image as JPEG.
 */
import {
  indexUrlCandidates,
  indexUrlFailures,
  type IndexedImage,
  type IndexUrlAttempt,
  type IndexUrlResult,
  type LibraryImageItem,
} from '../../entities/image'
import { getImageSources, hasImage, type SearchImage } from '../../entities/search-result'
import { ApiError } from '../../shared/api'
import { safeHttpUrl } from '../../shared/lib/safeHttpUrl'
import { EXTERNAL_SOURCE_TYPE, emptyAnnotation, type ImportAnnotation } from '../index-upload'
import { isLibraryHit } from '../search'

/**
 * Where an import's annotation starts: nothing filled in, source 外部图搜. One result is looked at
 * while its category is picked, so that category counts as checked (已核验); a batch's is 自动标注
 * until each image is checked, as on 上传与导入.
 */
export function importAnnotation(single: boolean): ImportAnnotation {
  return { ...emptyAnnotation(), labelStatus: single ? 'verified' : 'auto', sourceType: EXTERNAL_SOURCE_TYPE }
}

/** How far storing one result got. */
export type ResultImportStatus = 'running' | 'stored' | 'failed'

/** What storing one result came to; kept by result id for the results shown. */
export interface ResultImport {
  status: ResultImportStatus
  /** stored: the image as the library has it now (an edit since replaces it). */
  image?: IndexedImage
  /** stored: whether it came from the original or, that failing, a thumbnail. */
  from?: 'original' | 'thumbnail'
  /** stored: re-encoded as JPEG (false: the download was a JPEG already, stored as it came). */
  converted?: boolean
  /** stored: false when the same image was in the library already (its annotation was kept). */
  created?: boolean | null
  /** What is worth telling: the original could not be fetched, the image was there already, scene choices not written. */
  notes: string[]
  /** failed: why, in words. */
  error?: string
  /** failed, nothing could be fetched: each address and why it gave no image. */
  reasons: string[]
}

/** By result id; only results something was done to. */
export type ResultImports = ReadonlyMap<string, ResultImport>
export const NO_RESULT_IMPORTS: ResultImports = new Map()

type ResultUrls = Pick<SearchImage, 'imageUrl' | 'thumbnailUrl' | 'alternateUrls'>

/**
 * The addresses one result is stored from, in the order the server tries them: the original, then
 * the thumbnails ranked by size, largest first (entities/search-result getImageSources). Safe links
 * only, at most what one request takes.
 */
export function importUrls(item: ResultUrls): string[] {
  return indexUrlCandidates(getImageSources(item))
}

/**
 * Whether a result can be stored from its addresses: an image from outside the library (现网 Global,
 * and 业务搜图's Global fallback) with at least one safe address. Library hits are stored already;
 * 菜谱识别's card has no image.
 */
export function isImportableResult(item: SearchImage): boolean {
  return hasImage(item) && !isLibraryHit(item) && importUrls(item).length > 0
}

/** Results of `items` that can be stored and are not stored yet. */
export function importableResults(items: readonly SearchImage[], imports: ResultImports): SearchImage[] {
  return items.filter(item => isImportableResult(item) && imports.get(item.id)?.status !== 'stored')
}

/**
 * What each address of a result is called: 「原图」 for the original, 「缩略图 n」 for the others in
 * order (largest first).
 */
export function addressLabels(item: Pick<SearchImage, 'imageUrl'>, urls: readonly string[]): Map<string, string> {
  const original = safeHttpUrl(item.imageUrl)
  let thumbnail = 0
  return new Map(urls.map(url => [url, url === original ? '原图' : `缩略图 ${++thumbnail}`]))
}

const REASONS: Readonly<Record<string, string>> = {
  DOWNLOAD_TIMEOUT: '下载超时',
  FILE_TOO_LARGE: '超过 15 MB',
  UNSUPPORTED_MEDIA_TYPE: '不是图片',
  INDEX_BAD_IMAGE: '图片解码失败',
  FORBIDDEN_HOST: '不是公网地址，不允许下载',
  INVALID_URL: '地址无效',
}

/** Why one address gave no image, in words (the HTTP status when the site answered with one). */
export function reasonText(attempt: Pick<IndexUrlAttempt, 'error' | 'detail'>): string {
  if (attempt.error === 'DOWNLOAD_FAILED') {
    const status = /HTTP (\d{3})/.exec(attempt.detail ?? '')?.[1]
    return status ? `源站返回 HTTP ${status}` : '源站没有返回图片'
  }
  if (attempt.detail?.startsWith('not tried')) return '没有尝试（下载时间已用完）'
  return (attempt.error && REASONS[attempt.error]) ?? attempt.detail ?? attempt.error ?? '原因未知'
}

/** 「原图：源站返回 HTTP 403」 for each attempt. */
function attemptLines(item: Pick<SearchImage, 'imageUrl'>, sent: readonly string[], attempts: readonly IndexUrlAttempt[]): string[] {
  const labels = addressLabels(item, sent)
  return attempts.map(attempt => `${labels.get(attempt.url) ?? '地址'}：${reasonText(attempt)}`)
}

/** What a successful POST /api/index/url came to; `sent` is the addresses of the request. */
export function storedImport(item: Pick<SearchImage, 'imageUrl'>, sent: readonly string[], result: IndexUrlResult): ResultImport {
  const original = safeHttpUrl(item.imageUrl)
  const used = result.source ? sent[result.source.index] ?? result.source.url : null
  const from = original && used === original ? 'original' : 'thumbnail'
  const notes: string[] = []
  const size = result.image.width && result.image.height ? `${result.image.width} × ${result.image.height}` : null
  if (from === 'thumbnail' && original) {
    const missed = result.attempts.find(attempt => attempt.url === original)
    notes.push(`原图没有取到${missed ? `（${reasonText(missed)}）` : ''}，用缩略图入库${size ? `（${size}）` : ''}。`)
  } else if (from === 'thumbnail') {
    notes.push(`这条结果没有原图地址，用缩略图入库${size ? `（${size}）` : ''}。`)
  }
  if (result.image.created === false) {
    notes.push('相同图片已在图库中，沿用原有标注，本次填写的内容没有写入；需要修改请点「编辑标注」。')
  }
  return {
    status: 'stored',
    image: result.image,
    from,
    converted: result.source?.converted ?? false,
    created: result.image.created,
    notes,
    reasons: [],
  }
}

/** What a failed POST /api/index/url came to. */
export function failedImport(item: Pick<SearchImage, 'imageUrl'>, sent: readonly string[], cause: unknown, timedOut = false): ResultImport {
  const failures = indexUrlFailures(cause)
  if (failures.length) {
    return { status: 'failed', error: '原图和各尺寸缩略图都没有取到，源站可能限制下载或图片已失效。', reasons: attemptLines(item, sent, failures), notes: [] }
  }
  const error = timedOut
    ? '入库超过 120 秒，请稍后重试；服务端可能仍会完成，重试前可先到图库确认。'
    : cause instanceof ApiError
      ? `${cause.message}${cause.traceId ? ` · trace_id=${cause.traceId}` : ''}`
      : cause instanceof Error ? cause.message : '入库失败，请稍后重试。'
  return { status: 'failed', error, reasons: [], notes: [] }
}

/** The import with the stored image as it is now (saved from the editor since). */
export function withStoredImage(record: ResultImport, image: Partial<IndexedImage> & Pick<IndexedImage, 'id'>): ResultImport {
  return record.image ? { ...record, image: { ...record.image, ...image } } : record
}

/**
 * The stored image of an import as the gallery editor takes it (it reads the image itself; these
 * fill in while it loads). null unless the result was stored.
 */
export function storedLibraryItem(record: ResultImport | undefined): LibraryImageItem | null {
  const image = record?.status === 'stored' ? record.image : undefined
  if (!image) return null
  return {
    id: image.id,
    imageUrl: image.imageUrl,
    originalUrl: image.originalUrl,
    categoryId: image.categoryId,
    category: null,
    scenes: image.scenes,
    sceneMemberships: image.scenes.map(code => ({ code })),
    labelStatus: image.labelStatus,
    description: image.description,
    tags: image.tags,
    foodState: image.foodState,
    heatingGroup: null,
    width: image.width,
    height: image.height,
    createdAt: image.createdAt,
    updatedAt: null,
    vectorStatus: null,
  }
}

/** How many of `ids` each status has, for a summary. */
export function importCounts(ids: readonly string[], imports: ResultImports): Record<ResultImportStatus | 'pending', number> {
  const counts = { pending: 0, running: 0, stored: 0, failed: 0 }
  for (const id of ids) counts[imports.get(id)?.status ?? 'pending']++
  return counts
}
