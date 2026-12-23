/**
 * 牌局进度保存与临时分支确认。
 *
 * 根据自动保存设置保存当前进度，或先展示临时分支预览，等用户确认后再保存。
 */

import { useEffect, useState } from 'react'
import type { ReadingView } from '../../contracts/models.js'
import { errorText, pathId, request, type Actor } from '../api.js'
import { promoteReading, saveActiveReading, type Promotion } from './data.js'
import { SnapshotText } from './Archive.js'

export function SaveProgress({
  actor, reading, save, disabled, onPromoted,
}: {
  actor: Actor
  reading: ReadingView
  save: boolean
  disabled: boolean
  onPromoted: (source: string) => Promise<void>
}) {
  const [status, setStatus] = useState('')
  const [retry, setRetry] = useState(0)
  const [message, setMessage] = useState('')
  const [preview, setPreview] = useState<Promotion>()
  const [busy, setBusy] = useState(false)
  const [key, setKey] = useState('')
  useEffect(() => {
    let live = true
    if (!save) {
      setStatus('本次进度仅临时保留，最多 24 小时。')
      return
    }
    setStatus('正在保存进度…')
    void saveActiveReading(actor, reading).then(result => {
      if (live) setStatus(result.saved ? (actor.kind === 'guest' ? '已保存到本机历史。' : '已保存到账号历史。') : '尚未保存')
    }).catch(() => { if (live) setStatus('尚未保存') })
    return () => { live = false }
  }, [actor, reading.id, reading.version, save, retry])

  async function promote() {
    setBusy(true); setMessage('')
    try {
      if (!preview) {
        setPreview(await request<Promotion>('history/' + pathId(reading.id) + '/promotion'))
        setKey(crypto.randomUUID())
      } else {
        const result = await promoteReading(actor, reading.id, preview, key)
        if (!result.saved) throw new Error('尚未保存，请重试。')
        await onPromoted(actor.kind === 'guest' ? reading.id : preview.sourceId)
        setPreview(undefined)
      }
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }

  return <div className="ferry-save">
    <p role="status">{status}</p>
    {save && status === '尚未保存' && <button className="quiet" disabled={disabled} onClick={() => setRetry(value => value + 1)}>重试保存</button>}
    {!save && <>
      {preview?.snapshot.kind === 'tarot' && <section className="ferry-panel">
        <h2>将保存的进度</h2>
        {preview.snapshot.original.reading.question && <p>{preview.snapshot.original.reading.question}</p>}
        <SnapshotText item={preview.snapshot} />
      </section>}
      <button className="quiet" disabled={busy || disabled} onClick={() => void promote()}>{preview ? '确认保存这次进度' : '保存这次进度'}</button>
      {preview && <button className="quiet" disabled={busy} onClick={() => setPreview(undefined)}>取消</button>}
    </>}
    {message && <p role="alert">{message}</p>}
  </div>
}
