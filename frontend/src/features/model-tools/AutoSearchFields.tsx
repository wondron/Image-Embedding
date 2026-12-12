import { useId } from 'react'
import { AUTO_TOP_K_DEFAULT, AUTO_TOP_K_MAX } from '../../entities/search-result'
import { DEFAULT_SCENE } from '../../entities/scene'
import { SCORE_MIN } from '../../shared/lib/score'
import { SceneSelect } from '../scene-select'
import type { AutoTraceParams } from './api'
import { BLANK_DRAFT, DetectFields, readDraft, type DetectDraft } from './DetectFields'
import { scoreThresholdFrom, thresholdFrom, topKFrom } from './model'

/** 业务搜图's parameters as typed: blank means the server's default (the request) or the configured value (the rest). */
export interface AutoDraft {
  scene: string
  topK: string
  globalFallback: boolean
  /** AUTO_SEARCH_CONFIG's two similarity thresholds, replaced for this call: the whole image's and every box's. */
  fullThreshold: string
  regionThreshold: string
  detect: DetectDraft
  recipeThreshold: string
}

/** Global is a paid service: off until asked for, as in the interface itself. */
export const BLANK_AUTO_DRAFT: AutoDraft = {
  scene: DEFAULT_SCENE, topK: '', globalFallback: false, fullThreshold: '', regionThreshold: '', detect: BLANK_DRAFT, recipeThreshold: '',
}

/** The draft read; null when a value is typed wrong. */
export function readAutoDraft(draft: AutoDraft): AutoTraceParams | null {
  const { caption, boxThreshold, textThreshold, maxRegions } = readDraft(draft.detect)
  const topK = topKFrom(draft.topK)
  const fullScoreThreshold = scoreThresholdFrom(draft.fullThreshold)
  const regionScoreThreshold = scoreThresholdFrom(draft.regionThreshold)
  const recipeThreshold = thresholdFrom(draft.recipeThreshold)
  if (topK === undefined || fullScoreThreshold === undefined || regionScoreThreshold === undefined || boxThreshold === undefined
    || textThreshold === undefined || maxRegions === undefined || recipeThreshold === undefined) return null
  return {
    scene: draft.scene, globalFallback: draft.globalFallback, topK, fullScoreThreshold, regionScoreThreshold,
    caption, boxThreshold, textThreshold, maxRegions, recipeThreshold,
  }
}

/** The configured values the draft replaces, as the section's title says it: it may be closed. */
function replaced(draft: AutoDraft): { text: string; invalid: boolean } | null {
  const invalid = [...Object.values(readDraft(draft.detect)), thresholdFrom(draft.recipeThreshold)].includes(undefined)
  const count = [...Object.values(draft.detect), draft.recipeThreshold].filter(value => value.trim()).length
  return invalid ? { text: '有的值不对', invalid } : count ? { text: `已换 ${count} 项`, invalid } : null
}

/**
 * What 业务搜图 is called with: its own request parameters, and the configured similarity thresholds,
 * detection parameters and recipe threshold, which can be replaced for this one call.
 */
export function AutoSearchFields({ draft, onChange }: { draft: AutoDraft; onChange: (draft: AutoDraft) => void }) {
  const ids = {
    topK: useId(), requestHint: useId(), full: useId(), region: useId(), thresholdHint: useId(), recipe: useId(), recipeHint: useId(),
  }
  const set = (patch: Partial<AutoDraft>) => onChange({ ...draft, ...patch })
  const topKValid = topKFrom(draft.topK) !== undefined
  const fullValid = scoreThresholdFrom(draft.fullThreshold) !== undefined
  const regionValid = scoreThresholdFrom(draft.regionThreshold) !== undefined
  const recipeValid = thresholdFrom(draft.recipeThreshold) !== undefined
  const overrides = replaced(draft)
  const range = `0 或 ${SCORE_MIN.toFixed(2)}～1`
  return <>
    <div className="mt-block mt-params">
      <h2>请求参数</h2>
      <SceneSelect id="tools-auto-scene" className="search-scene-select" value={draft.scene} onChange={scene => set({ scene })} />
      <div className="mt-thresholds">
        <div className="mt-field">
          <label htmlFor={ids.topK}>top_k</label>
          <input id={ids.topK} className="input" type="number" inputMode="numeric" min={1} max={AUTO_TOP_K_MAX} step={1} placeholder={`默认 ${AUTO_TOP_K_DEFAULT}`}
            value={draft.topK} aria-invalid={!topKValid} aria-describedby={ids.requestHint} onChange={event => set({ topK: event.target.value })} />
        </div>
      </div>
      <label className="global-fallback-toggle as-fallback" title="接口参数 global_fallback。Global 是外部付费服务，只有整图、区域搜索和菜谱识别都没有结果时才会调用">
        <input type="checkbox" checked={draft.globalFallback} onChange={event => set({ globalFallback: event.target.checked })} />
        没有结果时用 Global 兜底（付费）
      </label>
      <small id={ids.requestHint} className="mt-hint">和业务搜图接口的参数一样。</small>
      {!topKValid && <p className="mg-form-error" role="alert">top_k 要是 1～{AUTO_TOP_K_MAX} 的整数。</p>}
    </div>

    <div className="mt-block mt-params">
      <h2>相似度阈值</h2>
      <div className="mt-thresholds">
        <div className="mt-field">
          <label htmlFor={ids.full}>整图阈值</label>
          <input id={ids.full} className="input" type="number" inputMode="decimal" min={0} max={1} step={0.01} placeholder="配置值"
            value={draft.fullThreshold} aria-invalid={!fullValid} aria-describedby={ids.thresholdHint} onChange={event => set({ fullThreshold: event.target.value })} />
        </div>
        <div className="mt-field">
          <label htmlFor={ids.region}>区域阈值</label>
          <input id={ids.region} className="input" type="number" inputMode="decimal" min={0} max={1} step={0.01} placeholder="配置值"
            value={draft.regionThreshold} aria-invalid={!regionValid} aria-describedby={ids.thresholdHint} onChange={event => set({ regionThreshold: event.target.value })} />
        </div>
      </div>
      <small id={ids.thresholdHint} className="mt-hint">业务搜图的阈值由配置决定（接口里的 score_threshold 不起作用），整图搜索和区域搜索（每个检测框）各用 AUTO_SEARCH_CONFIG 里的一个。这里填了只对这一次调用生效，留空用配置值；0 表示不设阈值，整图不设时后面几步都不做。跑完后可以在结果上方拖动这两个阈值，直接看结果怎么变。</small>
      {!fullValid && <p className="mg-form-error" role="alert">整图阈值要是 {range}。</p>}
      {!regionValid && <p className="mg-form-error" role="alert">区域阈值要是 {range}。</p>}
    </div>

    <details className="as-overrides">
      <summary>换检测参数和菜谱阈值{overrides && <span className={`as-count ${overrides.invalid ? 'is-invalid' : ''}`}>{overrides.text}</span>}</summary>
      <div className="as-overrides-body">
        <p className="mt-hint">业务搜图接口没有这几个参数，用的是配置值。这里换了只对这一次调用生效，不改配置；试好了再改 Nacos，不用重启。</p>
        <DetectFields draft={draft.detect} onChange={detect => set({ detect })} section="AUTO_SEARCH_REGION_CONFIG" withMaxRegions />
        <div className="mt-field">
          <label htmlFor={ids.recipe}>菜谱阈值</label>
          <input id={ids.recipe} className="input" type="number" inputMode="decimal" min={0} max={1} step={0.01} placeholder="配置值"
            value={draft.recipeThreshold} aria-invalid={!recipeValid} aria-describedby={ids.recipeHint} onChange={event => set({ recipeThreshold: event.target.value })} />
          <small id={ids.recipeHint}>裁剪图和底库菜品的相似度高于它才算识别出来；留空用 RECIPE_DETECT_CONFIG.threshold。</small>
        </div>
        {!recipeValid && <p className="mg-form-error" role="alert">菜谱阈值要在 0～1 之间。</p>}
      </div>
    </details>
  </>
}
