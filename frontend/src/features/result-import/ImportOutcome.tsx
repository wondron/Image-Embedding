import { CheckCircle2, Circle, LoaderCircle, XCircle } from 'lucide-react'
import type { ResultImport } from './model'

const STATUS_TEXT = { pending: '待入库', running: '正在入库', stored: '已入库', failed: '入库失败' } as const

/** Where a result stands: 待入库 / 正在入库 / 已入库 / 入库失败. */
export function ImportStatusChip({ record }: { record: ResultImport | undefined }) {
  const status = record?.status ?? 'pending'
  return <span className={`ri-chip is-${status}`}>
    {status === 'running' ? <LoaderCircle size={12} className="spin" aria-hidden />
      : status === 'stored' ? <CheckCircle2 size={12} aria-hidden />
      : status === 'failed' ? <XCircle size={12} aria-hidden />
      : <Circle size={11} aria-hidden />}
    {status === 'stored' && record?.created === false ? '图库里已有' : STATUS_TEXT[status]}
  </span>
}

/** 「原图 · 已转成 JPEG」: where the stored image came from and what it was stored as. */
export function storedFromText(record: ResultImport): string {
  const from = record.from === 'original' ? '原图' : '缩略图'
  return `${from} · ${record.converted ? '已转成 JPEG' : 'JPEG'}`
}

/**
 * What storing a result came to: the stored image's source and notes, or why it failed (each
 * address's reason when none gave an image). Nothing for a result not stored yet.
 */
export function ImportOutcome({ record }: { record: ResultImport | undefined }) {
  if (!record) return null
  if (record.status === 'running') {
    return <p className="ri-outcome is-running" role="status"><LoaderCircle size={13} className="spin" aria-hidden />正在入库：先取原图，取不到时按缩略图从大到小依次尝试…</p>
  }
  if (record.status === 'failed') {
    return <div className="ri-outcome is-failed" role="alert">
      <p>{record.error ?? '入库失败。'}</p>
      {record.reasons.length > 0 && <ul aria-label="每个地址的原因">{record.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>}
    </div>
  }
  return <div className="ri-outcome is-stored" role="status">
    <p>{record.created === false ? '图库里已有这张图' : '已入库'} · {storedFromText(record)}</p>
    {record.notes.length > 0 && <ul>{record.notes.map(note => <li key={note}>{note}</li>)}</ul>}
  </div>
}
