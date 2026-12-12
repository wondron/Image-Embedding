import { ModelToolsPanel, type AutoToolStart } from '../../features/model-tools'

/**
 * Route entry for 模型工具 (?view=tools&tool=…). The shell title stays in the top bar. A 业务搜图 query
 * sent here from its results starts the tools: `initialFile` (its image) or `initialLink` (its link),
 * and `initialAuto` (the scene and top_k it was searched with).
 */
export function ToolsPage({ apiBase = '', initialFile = null, initialLink = null, initialAuto = null }: {
  apiBase?: string
  initialFile?: File | null
  initialLink?: string | null
  initialAuto?: AutoToolStart | null
}) {
  return <ModelToolsPanel apiBase={apiBase} initialFile={initialFile} initialLink={initialLink} initialAuto={initialAuto} />
}
