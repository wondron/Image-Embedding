/**
 * Storing one 现网 result: POST /api/index/url with the annotation, then the scene choices that go
 * against the rules (manual include / exclude), as 上传与导入 does after each upload.
 */
import type { CategoryTree } from '../../entities/category'
import { indexImageUrl } from '../../entities/image'
import type { Scene } from '../../entities/scene'
import type { SearchImage } from '../../entities/search-result'
import { applySceneSteps, membershipSteps, toIndexFields, type ImportAnnotation } from '../index-upload'
import { failedImport, importUrls, storedImport, type ResultImport } from './model'

/** One result may take this long: the server downloads for at most 60 s, then indexes. */
export const IMPORT_TIMEOUT_MS = 120_000

/** The request was given up on purpose (「取消入库」, the dialog closed): the caller stops its run. */
export class ImportCancelled extends Error {
  constructor() {
    super('已取消入库')
    this.name = 'ImportCancelled'
  }
}

export interface ImportContext {
  baseUrl: string
  /** Call after validateAnnotation passed. */
  annotation: ImportAnnotation
  tree: CategoryTree | null
  /** Active scenes with their rules, for the scene choices. */
  scenes: readonly Scene[]
  /** Aborting it gives up the request in flight and rejects with ImportCancelled. */
  signal: AbortSignal
}

/**
 * Store one result. Resolves with what it came to (a failure is a `failed` record, not a
 * rejection); rejects only with ImportCancelled. Giving up a request does not undo it on the
 * server: an image stored meanwhile is found again (created=false) when it is stored once more.
 */
export async function importResult(item: SearchImage, context: ImportContext): Promise<ResultImport> {
  const { baseUrl, annotation, tree, scenes, signal } = context
  if (signal.aborted) throw new ImportCancelled()
  const sent = importUrls(item)
  const request = new AbortController()
  const timer = setTimeout(() => request.abort('timeout'), IMPORT_TIMEOUT_MS)
  const cancel = () => request.abort('cancelled')
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await indexImageUrl({
      urls: sent,
      filename: item.title,
      ...toIndexFields(annotation, tree),
      baseUrl,
      signal: request.signal,
    })
    const record = storedImport(item, sent, result)
    // The same image was stored before: its own scenes stay, like its annotation
    const steps = result.image.created === false ? [] : membershipSteps(annotation.sceneOverrides, result.image.scenes, scenes)
    if (!steps.length) return record
    const written = await applySceneSteps(baseUrl, result.image.id, steps, () => !signal.aborted)
    return {
      ...record,
      image: written.scenes ? { ...result.image, scenes: written.scenes } : result.image,
      notes: [...record.notes, ...written.notes],
    }
  } catch (cause) {
    if (request.signal.aborted && request.signal.reason === 'cancelled') throw new ImportCancelled()
    return failedImport(item, sent, cause, request.signal.aborted && request.signal.reason === 'timeout')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}
