import { useCallback, useEffect, useRef, type RefObject } from 'react'

/**
 * 提交有了结果以后，把光标放到要改的那个输入框。
 * 提交期间字段是禁用的，那时候放不上去（光标会掉到页面上）；所以先记下来，等字段恢复可用再放。
 */
export function useFocusWhenReady(pending: boolean): (target: RefObject<HTMLElement | null>) => void {
  const wanted = useRef<RefObject<HTMLElement | null> | null>(null)
  useEffect(() => {
    if (pending || !wanted.current) return
    wanted.current.current?.focus()
    wanted.current = null
  })
  return useCallback(target => { wanted.current = target }, [])
}
