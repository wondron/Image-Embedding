import { useId, type ChangeEvent } from 'react'
import { MAX_REGIONS_LIMIT, captionFrom, maxRegionsFrom, thresholdFrom } from './model'

/** The detection parameters as typed: blank means the configured value. */
export interface DetectDraft {
  caption: string
  box: string
  text: string
  maxRegions: string
}

export const BLANK_DRAFT: DetectDraft = { caption: '', box: '', text: '', maxRegions: '' }

/** A draft read: undefined where a value is typed wrong. */
export function readDraft(draft: DetectDraft) {
  return {
    caption: captionFrom(draft.caption),
    boxThreshold: thresholdFrom(draft.box),
    textThreshold: thresholdFrom(draft.text),
    maxRegions: maxRegionsFrom(draft.maxRegions),
  }
}

/**
 * What GroundingDINO is asked: the caption, its two thresholds and, for 菜谱识别 and 业务搜图, how many
 * boxes. Blank fields take `section`'s values (GROUNDINGDINO_CONFIG for 目标检测,
 * AUTO_SEARCH_REGION_CONFIG — what 业务搜图 detects with — for the other two).
 */
export function DetectFields({ draft, onChange, section, withMaxRegions, note }: {
  draft: DetectDraft
  onChange: (draft: DetectDraft) => void
  section: string
  withMaxRegions?: boolean
  /** More to say next to what the parameters mean. */
  note?: string
}) {
  const ids = { caption: useId(), captionHint: useId(), box: useId(), text: useId(), maxRegions: useId(), thresholdHint: useId() }
  const read = readDraft(draft)
  const set = (key: keyof DetectDraft) => (event: ChangeEvent<HTMLInputElement>) => onChange({ ...draft, [key]: event.target.value })
  return <div className="mt-block mt-params">
    <div className="mt-field">
      <label htmlFor={ids.caption}>检测什么</label>
      <input id={ids.caption} className="input" value={draft.caption} placeholder="如 food . plate . bowl" aria-describedby={ids.captionHint} onChange={set('caption')} />
      <small id={ids.captionHint}>多个类别用「.」或逗号隔开；留空时用 {section}.caption{withMaxRegions ? '（业务搜图检测用的）' : ''}。</small>
    </div>
    <div className="mt-thresholds">
      <div className="mt-field">
        <label htmlFor={ids.box}>box_threshold</label>
        <input id={ids.box} className="input" type="number" inputMode="decimal" min={0} max={1} step={0.05} placeholder="配置值"
          value={draft.box} aria-invalid={read.boxThreshold === undefined} aria-describedby={ids.thresholdHint} onChange={set('box')} />
      </div>
      <div className="mt-field">
        <label htmlFor={ids.text}>text_threshold</label>
        <input id={ids.text} className="input" type="number" inputMode="decimal" min={0} max={1} step={0.05} placeholder="配置值"
          value={draft.text} aria-invalid={read.textThreshold === undefined} aria-describedby={ids.thresholdHint} onChange={set('text')} />
      </div>
      {withMaxRegions && <div className="mt-field">
        <label htmlFor={ids.maxRegions}>max_regions</label>
        <input id={ids.maxRegions} className="input" type="number" inputMode="numeric" min={1} max={MAX_REGIONS_LIMIT} step={1} placeholder="配置值"
          value={draft.maxRegions} aria-invalid={read.maxRegions === undefined} aria-describedby={ids.thresholdHint} onChange={set('maxRegions')} />
      </div>}
    </div>
    <small id={ids.thresholdHint} className="mt-hint">
      box_threshold：框的置信度低于它就不要；text_threshold：caption 里的词和框的匹配度高过它，才算这个框的词。
      {withMaxRegions && 'max_regions：最多用几个框（按置信度从高到低，边长小于 16 像素的框不算）。'}{note}
      留空用配置值，结果里写着实际用的值。
    </small>
    {(read.boxThreshold === undefined || read.textThreshold === undefined) && <p className="mg-form-error" role="alert">阈值要在 0～1 之间。</p>}
    {withMaxRegions && read.maxRegions === undefined && <p className="mg-form-error" role="alert">max_regions 要是 1～{MAX_REGIONS_LIMIT} 的整数。</p>}
  </div>
}
