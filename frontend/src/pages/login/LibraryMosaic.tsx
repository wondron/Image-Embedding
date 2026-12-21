import type { CSSProperties } from 'react'

/** 示意图里的「菜」：一格是一张俯拍的盘子，中间那块颜色是盘里的东西。 */
const FOODS = {
  tomato: '#d98a7b',
  carrot: '#e2a970',
  egg: '#e7d08e',
  leaf: '#9ebd8e',
  pea: '#80a98d',
  eggplant: '#a99ac1',
  berry: '#90a8cb',
  mushroom: '#bda993',
  rice: '#ddd7c8',
  beet: '#d6a1af',
} as const

type Food = keyof typeof FOODS

const COLUMNS = 7
/** 图库：7 × 5 张。和查询图同一种的三张带相似度。 */
const LIBRARY: ReadonlyArray<Food | readonly [Food, string]> = [
  'leaf', 'egg', 'mushroom', 'berry', ['tomato', '0.96'], 'rice', 'carrot',
  'carrot', 'eggplant', 'leaf', 'rice', 'egg', 'pea', 'mushroom',
  'berry', 'pea', ['tomato', '0.91'], 'carrot', 'eggplant', 'leaf', 'egg',
  'rice', 'mushroom', 'egg', 'leaf', 'beet', 'carrot', 'berry',
  'eggplant', ['tomato', '0.87'], 'berry', 'mushroom', 'pea', 'egg', 'leaf',
]

function tileStyle(food: Food, column = 0): CSSProperties {
  return { '--food': FOODS[food], '--col': column } as CSSProperties
}

/**
 * 登录页的示意图：一张查询图，在图库里扫一遍，找到最像的几张。
 * 纯装饰（aria-hidden）；扫描只在页面打开时放一次，关掉动效时直接是结果的样子。
 */
export function LibraryMosaic() {
  return <div className="mosaic" aria-hidden="true">
    <div className="mosaic-query">
      <i className="mosaic-tile" style={tileStyle('tomato')} />
      <span>查询图</span>
    </div>
    <div className="mosaic-library">
      <div className="mosaic-grid">
        {LIBRARY.map((entry, index) => {
          const [food, score] = typeof entry === 'string' ? [entry, null] : entry
          return <i key={index} className={score ? 'mosaic-tile is-match' : 'mosaic-tile'} style={tileStyle(food, index % COLUMNS)}>
            {score && <b>{score}</b>}
          </i>
        })}
        <span className="mosaic-scan" />
      </div>
      <span>图库里最像的 3 张</span>
    </div>
  </div>
}
