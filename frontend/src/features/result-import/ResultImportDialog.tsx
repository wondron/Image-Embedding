import { useState } from 'react'
import { CloudUpload, PencilLine, RotateCcw, Square } from 'lucide-react'
import { Dialog } from '../../components/Dialog'
import { useImageCascade } from '../../entities/image'
import { getThumbnailSources, type SearchImage } from '../../entities/search-result'
import type { CategoryTreeState } from '../category-picker'
import { AnnotationForm, type ImportAnnotation } from '../index-upload'
import { ImageUnavailable } from '../search'
import { ImportOutcome, ImportStatusChip } from './ImportOutcome'
import { importAnnotation, importCounts, type ResultImport, type ResultImports } from './model'
import { useImportRun } from './useImportRun'
import './result-import.css'

function ResultThumb({ item }: { item: SearchImage }) {
  const image = useImageCascade(getThumbnailSources(item))
  return image.src
    ? <img key={image.src} className="ri-thumb" src={image.src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onLoad={image.onLoad} onError={image.onError} />
    : <ImageUnavailable className="ri-thumb" />
}

export interface ResultImportDialogProps {
  /** The 现网 results to store, as selected. */
  items: readonly SearchImage[]
  /** What storing each came to so far, by result id. */
  imports: ResultImports
  apiBase: string
  categories: CategoryTreeState
  /** What storing one result came to; null: back to not stored (its request was given up). */
  onRecord: (item: SearchImage, record: ResultImport | null) => void
  /** A run went through every result it was given (it was not cancelled). */
  onFinished: () => void
  /** A stored result's annotation, in its detail. */
  onEdit: (item: SearchImage) => void
  onClose: () => void
}

/**
 * Storing several 现网 results in the library with one annotation (批量入库): each is downloaded on
 * the server — the original first, then the thumbnails from large to small — stored as JPEG and
 * indexed, one after another. Results stored already are skipped; failed ones can be retried.
 */
export function ResultImportDialog({ items, imports, apiBase, categories, onRecord, onFinished, onEdit, onClose }: ResultImportDialogProps) {
  // Picked from the list, not looked at one by one: 自动标注 even for one result (as the form's hint says)
  const [annotation, setAnnotation] = useState<ImportAnnotation>(() => importAnnotation(false))
  const importer = useImportRun({ apiBase, categories, onRecord })
  const { running } = importer
  const counts = importCounts(items.map(item => item.id), imports)
  const waiting = items.filter(item => !imports.has(item.id))
  const failed = items.filter(item => imports.get(item.id)?.status === 'failed')
  const blocker = importer.blocker(annotation)
  const started = counts.stored + counts.failed > 0

  async function start(targets: readonly SearchImage[]) {
    if (await importer.run(targets, annotation) === 'done') onFinished()
  }

  const footer = <div className="ri-actions">
    <p className="ri-tally" aria-live="polite">
      共 {items.length} 张 · 已入库 {counts.stored}{counts.failed ? ` · 失败 ${counts.failed}` : ''}{waiting.length && started ? ` · 待入库 ${waiting.length}` : ''}
    </p>
    {!running && blocker && (waiting.length > 0 || failed.length > 0) && <p className="ri-blocker" role="alert">{blocker}</p>}
    {running
      ? <button type="button" className="btn btn-secondary" onClick={importer.cancel}><Square size={14} />取消入库</button>
      : <>
        <button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>
        {failed.length > 0 && <button type="button" className="btn btn-secondary" disabled={Boolean(blocker)} onClick={() => void start(failed)}><RotateCcw size={14} />仅重试失败（{failed.length}）</button>}
        <button type="button" className="btn btn-primary" disabled={!waiting.length || Boolean(blocker)} onClick={() => void start(waiting)}>
          <CloudUpload size={15} />{started && waiting.length ? '继续入库' : '开始入库'}{waiting.length ? `（${waiting.length}）` : ''}
        </button>
      </>}
  </div>

  return <Dialog title="入库到自建库" size="lg" className="ri-dialog" onClose={onClose} dismissDisabled={running} footer={footer}>
    <div className="ri-batch">
      <section className="ri-list-panel" aria-label="要入库的结果">
        <p className="ri-intro">每张先取原图，原图取不到时按缩略图从大到小依次尝试，存成 JPEG（已是 JPEG 的原样存）。下面的标注对这一批都生效；字节完全相同的图片只入库一次，沿用原有标注。</p>
        <ul className="ri-list">
          {items.map(item => {
            const record = imports.get(item.id)
            return <li key={item.id} className={`ri-item is-${record?.status ?? 'pending'}`}>
              <ResultThumb item={item} />
              <div className="ri-item-body">
                <div className="ri-item-head"><strong title={item.title}>{item.title}</strong><ImportStatusChip record={record} /></div>
                <small>{item.siteName ?? '来源未提供'}{item.width && item.height ? ` · ${item.width} × ${item.height}` : ''}</small>
                <ImportOutcome record={record} />
                {record?.status === 'stored' && <button type="button" className="text-button ri-edit" disabled={running} onClick={() => onEdit(item)}><PencilLine size={13} />编辑标注</button>}
              </div>
            </li>
          })}
        </ul>
      </section>
      <section className="ri-form-panel" aria-label="入库标注">
        <AnnotationForm value={annotation} onChange={setAnnotation} errors={importer.errors(annotation)} categories={categories} scenes={importer.scenes} disabled={running} />
      </section>
    </div>
  </Dialog>
}
