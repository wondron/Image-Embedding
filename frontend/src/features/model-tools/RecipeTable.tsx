import type { CSSProperties } from 'react'
import { CircleCheck, CircleSlash } from 'lucide-react'
import { formatThreshold, isRecognised, type RecipeCandidate, type RecipeRegion } from './model'

/** Box colours: the closest dish passes the threshold (业务搜图 returns it) or not. */
const ACCEPTED = '22 163 74'
const REJECTED = '100 116 139'
const NO_LABEL = '（没有匹配的词）'

export const verdictColour = (accepted: boolean) => ({ '--c': accepted ? ACCEPTED : REJECTED }) as CSSProperties
const signed = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(4)}`

/**
 * What the recipe model is given for one box: its crop scaled to fit a square, black around it —
 * the model's own letterbox (224 × 224). The whole image when there is no box.
 */
export function ModelInput({ imageUrl, width, height, box, label }: {
  imageUrl: string
  width: number
  height: number
  box?: readonly [number, number, number, number]
  label: string
}) {
  const [x1, y1, x2, y2] = box ?? [0, 0, width, height]
  const cropWidth = x2 - x1
  const cropHeight = y2 - y1
  // the crop's place in a 100 × 100 square, long side filling it
  const scale = 100 / Math.max(cropWidth, cropHeight)
  const inner = { width: cropWidth * scale, height: cropHeight * scale }
  return <svg className="rt-input" viewBox="0 0 100 100" role="img" aria-label={label}>
    <rect width="100" height="100" fill="#000" />
    <svg x={(100 - inner.width) / 2} y={(100 - inner.height) / 2} width={inner.width} height={inner.height}
      viewBox={`${x1} ${y1} ${cropWidth} ${cropHeight}`} preserveAspectRatio="none">
      <image href={imageUrl} width={width} height={height} preserveAspectRatio="none" />
    </svg>
  </svg>
}

/** A score on a 0–1 bar with the threshold marked, and how far above or below it is. */
export function ScoreAgainst({ score, threshold }: { score: number; threshold: number }) {
  const above = score > threshold
  return <span className="rt-score">
    <span className="rt-meter" aria-hidden>
      <span className={`rt-meter-fill ${above ? 'is-above' : ''}`} style={{ width: `${Math.max(0, Math.min(1, score)) * 100}%` }} />
      <span className="rt-meter-mark" style={{ left: `${threshold * 100}%` }} />
    </span>
    <span className="rt-score-value">{score.toFixed(4)}</span>
    <small className={`rt-delta ${above ? 'is-above' : 'is-below'}`} title={`和阈值 ${formatThreshold(threshold)} 相差`}>{signed(score - threshold)}</small>
  </span>
}

/** The row of each name 业务搜图 keeps: a name is returned once, at its best box (the first on a tie). */
function keptRows(regions: readonly RecipeRegion[], threshold: number): Set<number> {
  const closest: ReadonlyArray<RecipeCandidate | undefined> = regions.map(region => region.candidates[0])
  const best = new Map<string, number>()
  closest.forEach((candidate, index) => {
    if (!candidate || !isRecognised(candidate, threshold)) return
    const kept = best.get(candidate.label)
    if (kept === undefined || candidate.score > closest[kept]!.score) best.set(candidate.label, index)
  })
  return new Set(best.values())
}

/** Per box: what the recipe model was given, its closest dishes and the verdict at `threshold`. */
export function RecipeTable({ regions, threshold, imageUrl, width, height, active, onActive }: {
  regions: readonly RecipeRegion[]
  threshold: number
  imageUrl: string
  width: number
  height: number
  /** The row under the pointer; its box is highlighted on the image. */
  active: number | null
  onActive: (index: number | null) => void
}) {
  const kept = keptRows(regions, threshold)
  return <div className="rt-table-scroll">
    <table className="mt-table rt-table" aria-label="每个检测框的识别结果">
      <thead><tr><th>#</th><th>模型的输入</th><th>检测</th><th>最相近的菜</th><th>相似度</th><th>结果</th><th>其他候选</th></tr></thead>
      <tbody>{regions.map((region, index) => {
        const [x1, y1, x2, y2] = region.box
        const [dish, ...others] = region.candidates
        const accepted = isRecognised(dish, threshold)
        return <tr key={index} className={active === index ? 'is-active' : ''} onMouseEnter={() => onActive(index)} onMouseLeave={() => onActive(null)}>
          <td>{index + 1}</td>
          <td><ModelInput imageUrl={imageUrl} width={width} height={height} box={region.box} label={`#${index + 1} 检测框的裁剪图（模型的输入）`} /></td>
          <td>
            <span className="rt-detection"><span className="mt-swatch" style={verdictColour(accepted)} />{region.label || NO_LABEL} <small>{region.score.toFixed(2)}</small></span>
            <span className="rt-box" title={`位置 ${x1}, ${y1}, ${x2}, ${y2}`}>{x2 - x1} × {y2 - y1} 像素</span>
          </td>
          <td className="rt-dish">{dish?.label || '—'}</td>
          <td>{dish ? <ScoreAgainst score={dish.score} threshold={threshold} /> : '—'}</td>
          <td>{accepted
            ? <span className="rt-result is-accepted"><CircleCheck size={13} aria-hidden />{kept.has(index) ? '会返回' : '同名，只算一次'}</span>
            : <span className="rt-result"><CircleSlash size={13} aria-hidden />{dish?.label ? '低于阈值' : '没有菜名'}</span>}</td>
          <td><span className="rt-others">{others.length ? others.map(other => <span key={other.label}>{other.label} {other.score.toFixed(3)}</span>) : '—'}</span></td>
        </tr>
      })}</tbody>
    </table>
  </div>
}
