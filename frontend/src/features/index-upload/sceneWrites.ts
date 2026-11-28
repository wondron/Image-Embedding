/**
 * The scene choices of a stored image, written after it was indexed: one manual include / exclude
 * per scene where the person went against the rules (scenePlan.membershipSteps), one at a time.
 * Used by 上传与导入 and by storing 现网 search results.
 */
import { sceneError, writeMembership, type VectorSync } from '../../entities/scene'
import { markScenePending } from '../scene-catalog'
import { beginSceneWrite, endSceneWrite } from '../scene-sync'
import type { MembershipStep } from './scenePlan'

/** After a manual membership write: what its vector_sync means for this upload (pushed: nothing to say). */
const VECTOR_SYNC_NOTE: Record<Exclude<VectorSync, 'pushed'>, string> = {
  missing: '场景已保存，但这张图在当前向量库里没有向量。',
  not_ready: '场景已保存；检索服务未就绪，检索要等同步后才能看到。',
  failed: '场景已保存；更新检索索引失败，可到场景管理执行同步。',
}

export interface SceneStepsOutcome {
  /** The image's scenes after the last successful write; null: none succeeded. */
  scenes: string[] | null
  /** What is worth telling about the writes (each note once). */
  notes: string[]
}

/**
 * Write the scene choices of one stored image (manual include / exclude), one at a time. Stops
 * when `stillRunning` turns false, and while a full scene sync runs (it would overwrite them).
 */
export async function applySceneSteps(
  base: string,
  imageId: string,
  steps: readonly MembershipStep[],
  stillRunning: () => boolean,
): Promise<SceneStepsOutcome> {
  let scenes: string[] | null = null
  const notes: string[] = []
  for (const [index, step] of steps.entries()) {
    if (!stillRunning()) {
      notes.push(`入库已停止，以下场景调整没有写入：${steps.slice(index).map(item => item.name).join('、')}。`)
      break
    }
    if (!beginSceneWrite()) {
      notes.push('全量场景同步进行中，场景调整没有写入，可稍后在图库里调整。')
      break
    }
    try {
      const written = await writeMembership(base, imageId, step.sceneId, step.isMember)
      scenes = written.scenes
      if (written.syncRequired) markScenePending(base)
      if (written.vectorSync && written.vectorSync !== 'pushed') notes.push(VECTOR_SYNC_NOTE[written.vectorSync])
    } catch (cause) {
      notes.push(`${step.isMember ? '纳入' : '排除'}「${step.name}」没有写入：${sceneError(cause)}`)
    } finally {
      endSceneWrite()
    }
  }
  return { scenes, notes: [...new Set(notes)] }
}
