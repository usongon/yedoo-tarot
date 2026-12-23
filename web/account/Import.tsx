/**
 * 游客内容导入账号的确认界面。
 *
 * 列出可转入的本地记录，并允许用户选择是否携带当前牌局。
 */

import { useEffect, useState } from 'react'
import type { Static } from '@sinclair/typebox'
import type { Snapshot } from '../../contracts/history.js'
import type { ClaimChoiceSchema, routes } from '../../contracts/routes.js'
import { errorText, request, type Actor } from '../api.js'
import { claimable, loadArchive, snapshotId, snapshotName } from '../history/data.js'

export type Claim = Extract<Static<typeof routes.verify.schema.response[200]>, { status: 'confirmation-required' }>
type Choice = Static<typeof ClaimChoiceSchema>
type Review = Static<typeof routes.previewClaim.schema.response[200]>

/**
 * 先提交所选内容获取预览，再由用户确认。
 *
 * 确认请求复用预览时保存的选择、确认凭据和幂等键。若响应丢失，再查询当前会话核实是否切换成功。
 * 双方都有额度时将冲突状态交给父组件，供用户切回游客身份。
 */
export function Import({
  guest, claim, destination, activeSid, onConfirmed, onCancel,
}: {
  guest: Actor
  claim: Claim
  destination: string
  activeSid: string | undefined
  onConfirmed: (actor: Actor, activeSid?: string, conflict?: boolean) => void
  onCancel: () => void
}) {
  const [entries, setEntries] = useState<Snapshot[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [carry, setCarry] = useState(!!activeSid)
  const [review, setReview] = useState<{ choice: Choice; view: Review; key: string }>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const conflict = !!claim.guestGrant && !!claim.accountGrant

  useEffect(() => {
    let current = true
    void loadArchive(guest, () => current).then(items => {
      if (current) setEntries(items.filter(item => claimable(item)))
    }).catch(() => { if (current) setMessage('暂时无法读取本机历史。') })
    return () => { current = false }
  }, [guest])

  async function submit() {
    setBusy(true)
    setMessage('')
    try {
      if (review) {
        let next: Actor
        try {
          next = await request<Actor>('auth/claim/confirm', {
            method: 'POST', key: review.key, body: { ...review.choice, confirmation: review.view.confirmation },
          })
        } catch (error) {
          const live = await request<Actor>('auth/session').catch(() => undefined)
          if (live?.kind !== 'account' || live.id !== claim.accountId) throw error
          next = live
        }
        onConfirmed(next, review.view.sessionId ?? undefined, conflict)
      } else {
        const choice: Choice = {
          ...(carry && activeSid && { sessionId: activeSid }),
          selected: entries.flatMap(item => {
            const receipt = claimable(item)
            return receipt && selected.includes(snapshotId(item)) ? [receipt] : []
          }),
        }
        const view = await request<Review>('auth/claim/preview', { method: 'POST', body: choice })
        if (view.accountId !== claim.accountId) throw new Error('账号已变化，请重新验证。')
        setReview({ choice, view, key: crypto.randomUUID() })
      }
    } catch (error) {
      setMessage(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="ferry-panel">
      <h2>确认转入账号</h2>
      <p>目标账号 {destination}</p>
      {claim.guestGrant && <p>{conflict
        ? '两边都有体验额度，各自保留。登录后可切回当前游客身份。'
        : '确认登录后，剩余 ' + claim.guestGrant.remaining + ' 次解读和 ' + claim.guestGrant.followUpRemaining + ' 次追问归入这个账号。'}</p>}
      {claim.guestDaily && <p>{claim.accountDaily
        ? '账号已有今日牌，登录后沿用账号的那一张。可勾选本机日牌另存历史。'
        : '登录后会保留今天的每日一牌领取状态。'}</p>}
      {review ? (
        <p>将转入{review.view.sessionId ? '当前牌桌和' : ''} {review.view.selectedIds.length} 条历史。</p>
      ) : (
        <>
          {activeSid && <label className="ferry-check"><input type="checkbox" checked={carry} onChange={e => setCarry(e.target.checked)} />继续当前牌桌</label>}
          {!!entries.length && <fieldset className="ferry-choice-list">
            <legend>选要转入的本机历史</legend>
            {entries.map(item => {
              const id = snapshotId(item)
              return <label key={id}><input type="checkbox" checked={selected.includes(id)}
                disabled={selected.length >= 50 && !selected.includes(id)}
                onChange={event => setSelected(old => event.target.checked ? [...old, id] : old.filter(value => value !== id))}
              />{snapshotName(item)}</label>
            })}
          </fieldset>}
          <p>预览时会提交选中历史的回执与已保存原文。私人手记和记忆留在本机。</p>
        </>
      )}
      {message && <p role="alert">{message}</p>}
      <div className="ferry-actions">
        <button className="primary" disabled={busy} onClick={() => void submit()}>{review ? '确认登录' : '预览转入'}</button>
        <button className="quiet" disabled={busy} onClick={review ? () => setReview(undefined) : onCancel}>{review ? '修改选择' : '取消'}</button>
      </div>
    </section>
  )
}
