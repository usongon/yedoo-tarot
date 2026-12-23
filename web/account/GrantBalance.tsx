/**
 * “我的”页面中的基础解读与追问余额。
 *
 * 页面重新获得焦点时复核会话，身份变化时由父组件切换身份。
 */

import { useEffect, useEffectEvent, useState } from 'react'
import type { GrantView } from '../../contracts/grants.js'
import { request, type Actor } from '../api.js'

type Balance = Pick<GrantView, 'remaining' | 'followUpRemaining'>
const emptyBalance = { remaining: 0, followUpRemaining: 0 }
const format = new Intl.NumberFormat('zh-CN')

export function GrantBalance({ actor, onIdentity }: {
  actor: Actor
  onIdentity: (actor: Actor) => void
}) {
  const [balance, setBalance] = useState<Balance>()
  const [failed, setFailed] = useState(false)
  const adoptIdentity = useEffectEvent(onIdentity)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let loading = false
    async function refresh(checkIdentity = false) {
      if (loading || signal.aborted) return
      loading = true
      try {
        if (checkIdentity) {
          const current = await request<Actor>('auth/session', { signal })
          if (signal.aborted) return
          if (current.kind !== actor.kind || current.id !== actor.id) {
            adoptIdentity(current)
            return
          }
        }
        const result = await request<Balance | null>('grants/balance', { signal })
        if (signal.aborted) return
        setBalance(result ?? emptyBalance)
        setFailed(false)
      } catch {
        if (!signal.aborted) setFailed(true)
      } finally {
        loading = false
      }
    }

    function foreground() {
      if (document.visibilityState === 'visible') void refresh(true)
    }
    void refresh()
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      controller.abort()
      window.removeEventListener('focus', foreground)
      document.removeEventListener('visibilitychange', foreground)
    }
  }, [actor.kind, actor.id])

  if (actor.kind === 'guest' && !balance?.remaining && !balance?.followUpRemaining) return null
  return (
    <div className="ferry-grant" role="status" aria-label="剩余额度">
      {failed ? <p className="ferry-grant-note">暂时无法读取剩余额度</p>
        : balance ? <>
          <p>解读剩余 <span><strong>{format.format(balance.remaining)}</strong> 次</span></p>
          <p>追问剩余 <span><strong>{format.format(balance.followUpRemaining)}</strong> 次</span></p>
        </> : <p className="ferry-grant-note">正在读取剩余额度…</p>}
    </div>
  )
}
