/**
 * 体验码兑换表单。
 *
 * 兑换成功后通知父组件刷新。发生换码冲突时查询剩余额度，说明当前能否换码。
 */

import React, { useRef, useState } from 'react'
import { api } from '../api.js'
import type { GrantView } from '../../contracts/grants.js'

type Balance = Pick<GrantView, 'remaining' | 'followUpRemaining'>

async function replacementConflict() {
  const message = '旧体验码仍有可用额度时不能换码。基础解读和追问次数须分别用完。'
  try {
    const response = await fetch('/api/v1/grants/balance', {
      cache: 'no-store', signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) return message
    const balance: Balance | null = await response.json()
    if (balance && (balance.remaining > 0 || balance.followUpRemaining > 0)) {
      return `旧体验码仍有可用额度，暂时不能换码。基础解读还剩 ${balance.remaining} 次，追问还剩 ${balance.followUpRemaining} 次。`
    }
  } catch { /* The conflict explanation still applies when the balance cannot be fetched. */ }
  return message
}

export function Redeem({ offered = false, onRedeemed }: { offered?: boolean; onRedeemed?: () => void }) {
  const [expanded, setExpanded] = useState(offered)
  const [code, setCode] = useState('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)

  return (
    <details className="reader-redeem" open={expanded} onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>兑换体验码</summary>
      <form onSubmit={async (e) => {
        e.preventDefault()
        if (inFlight.current || !code.trim()) return
        inFlight.current = true
        setBusy(true)
        setError('')
        setNotice('')
        try {
          const grant = await api({ kind: 'redeem', body: { code: code.trim() } })
          setCode('')
          setNotice(grant.remaining === 0 && grant.followUpRemaining === 0
            ? '此体验码已兑换，基础解读和追问次数均已用完。'
            : '已确认兑换成功。')
          onRedeemed?.()
        } catch (error) {
          const status = (error as { status?: number }).status
          setError(status === 409
            ? await replacementConflict()
            : [404, 410, 422].includes(status ?? 0)
              ? '体验码不可用，请检查后再试。'
              : '尚未确认兑换，请重试。')
        } finally {
          inFlight.current = false
          setBusy(false)
        }
      }}>
        <label>
          <span className="screen-reader">体验码</span>
          <input autoComplete="off" autoCapitalize="none" spellCheck={false}
            placeholder="输入体验码" value={code} disabled={busy} onChange={(e) => {
              setCode(e.target.value)
              setNotice('')
              setError('')
            }} />
        </label>
        <button disabled={busy || !code.trim()}>{busy ? '兑换中' : '兑换'}</button>
      </form>
      {notice && <p className="reader-fine" role="status">{notice}</p>}
      {error && <p className="reader-fine" role="alert">{error}</p>}
    </details>
  )
}
