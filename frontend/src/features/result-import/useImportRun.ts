import { useCallback, useEffect, useRef, useState } from 'react'
import type { SearchImage } from '../../entities/search-result'
import type { CategoryTreeState } from '../category-picker'
import { hasErrors, validateAnnotation, type AnnotationErrors, type ImportAnnotation, type SceneCatalogView } from '../index-upload'
import { useSceneCatalog } from '../scene-catalog'
import type { ResultImport } from './model'
import { ImportCancelled, importResult } from './run'

/**
 * 「取消入库」 takes the place of 「开始入库」, so the second click of a double-click lands on it: a
 * cancel this soon after the start is ignored (as on 上传与导入).
 */
const CANCEL_GUARD_MS = 600

export interface ImportRunOptions {
  apiBase: string
  categories: CategoryTreeState
  /** What storing one result came to; null: back to not stored (its request was given up). */
  onRecord: (item: SearchImage, record: ResultImport | null) => void
}

export interface ImportRun {
  running: boolean
  /** The scene catalog as the annotation form takes it. */
  scenes: SceneCatalogView
  /** The annotation's field problems. */
  errors: (annotation: ImportAnnotation) => AnnotationErrors
  /** Why the annotation cannot be sent now; null when it can. */
  blocker: (annotation: ImportAnnotation) => string | null
  /** Store `targets` one after another with `annotation`: 'done', or 'cancelled' when given up. */
  run: (targets: readonly SearchImage[], annotation: ImportAnnotation) => Promise<'done' | 'cancelled'>
  /** Give up the run: the request in flight is abandoned, the results after it stay as they were. */
  cancel: () => void
}

/**
 * Storing 现网 results one by one (features/result-import/run). Unmounting gives up the request in
 * flight, so a closed dialog never keeps writing.
 */
export function useImportRun({ apiBase, categories, onRecord }: ImportRunOptions): ImportRun {
  const catalog = useSceneCatalog(apiBase)
  const [running, setRunning] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const startedAt = useRef(0)
  const onRecordRef = useRef(onRecord)
  onRecordRef.current = onRecord
  useEffect(() => () => controller.current?.abort(), [])

  const errors = useCallback((annotation: ImportAnnotation) => validateAnnotation(annotation, categories.tree), [categories.tree])
  const blocker = useCallback((annotation: ImportAnnotation) => {
    if (hasErrors(validateAnnotation(annotation, categories.tree))) return '标注里有需要修改的内容，见标红的字段。'
    if (Object.keys(annotation.sceneOverrides).length > 0 && !catalog.valid) return '场景目录还没读到，暂时不能写入场景调整。'
    return null
  }, [categories.tree, catalog.valid])

  async function run(targets: readonly SearchImage[], annotation: ImportAnnotation): Promise<'done' | 'cancelled'> {
    if (controller.current || !targets.length || blocker(annotation)) return 'cancelled'
    const current = new AbortController()
    controller.current = current
    startedAt.current = performance.now()
    setRunning(true)
    // The run sends the annotation and the catalogs as they are now
    const context = { baseUrl: apiBase, annotation, tree: categories.tree, scenes: catalog.active, signal: current.signal }
    try {
      for (const item of targets) {
        if (current.signal.aborted) return 'cancelled'
        onRecordRef.current(item, { status: 'running', notes: [], reasons: [] })
        try {
          onRecordRef.current(item, await importResult(item, context))
        } catch (cause) {
          if (!(cause instanceof ImportCancelled)) throw cause
          onRecordRef.current(item, null)
          return 'cancelled'
        }
      }
      return 'done'
    } finally {
      if (controller.current === current) controller.current = null
      setRunning(false)
    }
  }

  function cancel() {
    if (performance.now() - startedAt.current < CANCEL_GUARD_MS) return
    controller.current?.abort()
  }

  const scenes: SceneCatalogView = { active: catalog.active, loading: catalog.loading, error: catalog.error, refresh: catalog.refresh }
  return { running, scenes, errors, blocker, run, cancel }
}
