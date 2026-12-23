/**
 * 每日一牌页面。
 *
 * 领取/查看当日结果，处理跨上海日、已领取/未领取状态与撤回；撤回后同步擦除墓碑。
 */

import React, { useState, useRef, useEffect } from 'react'
import type { Spread } from '../../contracts/catalog.js'
import { usePublishedCards } from '../catalog/usePublishedCards.js'
import { Reading, useReadingConsent, type PendingReply } from './Reading.js'
import { Table } from './Table.js'
import type { DailyView } from '../../contracts/models.js'
import type { EraseReceipt } from '../../contracts/erasure.js'
import { api, errorText, pathId, request, type Actor } from '../api.js'
import { Journal } from '../history/Journal.js'
import { SaveProgress } from '../history/SaveProgress.js'
import { synchronizeErasure } from '../storage/sync.js'

const preview = import.meta.env.VITE_NF_DRAW_ONLY === '1'
const storageKey = 'night-ferry.daily-command'
function shanghaiDay(now = Date.now()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now))
}
/**
 * 每日一牌面板。
 *
 * 按上海日期发起领取。服务端可能返回完整牌局、仅保留的牌面或已领取标记。
 * 撤回后通过 `/erasure` 同步本地墓碑。
 */
export function Daily({
  visible,
  actor,
  defaultSave,
  deletedReading,
  aiAvailable,
  spread,
}: {
  visible: boolean
  actor: Actor | undefined
  defaultSave: boolean
  deletedReading: string
  aiAvailable: boolean | undefined
  spread: Spread | undefined
}) {
  const [pendingReply, setPendingReply] = useState<PendingReply | null>(null)
  const [expected, setExpected] = useState('')
  const [view, setView] = useState<DailyView>()
  const reading = view && 'reading' in view ? view.reading : undefined
  const { cards, failed: cardsFailed, retry: retryCards } = usePublishedCards(reading, false, undefined)
  const { granted: consent, choose: chooseConsent } = useReadingConsent(reading?.id)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [save, setSave] = useState(defaultSave)
  const [readerBusy, setReaderBusy] = useState(false)
  useEffect(() => {
    if (!deletedReading || reading?.id !== deletedReading) return
    setView(undefined)
    setPendingReply(null)
    try { sessionStorage.removeItem('night-ferry.daily-result') } catch {}
  }, [deletedReading, reading?.id])
  useEffect(() => {
    if (!view && !pending.current) setSave(defaultSave)
  }, [defaultSave])
  const expires = useRef(0)
  const pending = useRef<{ day: string; key: string; save: boolean } | null>(
    null,
  )
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null')
      if (saved && typeof saved.save === 'boolean' && saved.day && saved.key) {
        pending.current = saved
        setSave(saved.save)
      }
    } catch {}
  }, [])
  useEffect(() => {
    if (!visible) return
    let live = true
    if (view && expires.current && Date.now() >= expires.current) {
      setView(undefined)
      setExpected('')
    }
    try {
      const saved = JSON.parse(
        sessionStorage.getItem('night-ferry.daily-result') || 'null',
      )
      if (!view && saved?.expires > Date.now() && saved.id) {
        expires.current = saved.expires
        setSave(saved.save !== false)
        setBusy(true)
        fetch('/api/v1/readings/' + encodeURIComponent(saved.id))
          .then(async (res) => {
            if (res.ok) {
              const recovered = await res.json()
              if (live)
                setView({ shanghaiDay: saved.day, reading: recovered.reading })
            }
          })
          .catch(() => {})
          .finally(() => {
            setBusy(false)
          })
      }
    } catch {}
    return () => {
      live = false
    }
  }, [visible])
  async function claim() {
    setBusy(true)
    try {
      try {
        pending.current ??= JSON.parse(
          sessionStorage.getItem(storageKey) || 'null',
        )
      } catch {}
      const cmd = (pending.current ??= {
        day: expected || shanghaiDay(),
        key: crypto.randomUUID(),
        save,
      })
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(cmd))
      } catch {}
      const response = await fetch('/api/v1/daily', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': cmd.key,
        },
        body: JSON.stringify({ expectedDay: cmd.day, save: cmd.save }),
      })
      const body = await response.json()
      if (response.status === 409 && body.shanghaiDay) {
        pending.current = null
        try {
          sessionStorage.removeItem(storageKey)
        } catch {}
        setExpected(body.shanghaiDay)
        setMessage('上海日期已更新，请确认领取日期。')
        return
      }
      if (!response.ok) throw new Error()
      const serverDate = Date.parse(response.headers.get('Date') ?? '')
      const serverNow = Number.isFinite(serverDate) ? serverDate : Date.now()
      const dayEnd =
        Date.parse(shanghaiDay(serverNow) + 'T00:00:00+08:00') + 86400000
      expires.current = Date.now() + dayEnd - serverNow
      if (body.reading)
        try {
          sessionStorage.setItem(
            'night-ferry.daily-result',
            JSON.stringify({
              day: body.shanghaiDay,
              id: body.reading.id,
              expires: expires.current,
              save: cmd.save,
            }),
          )
        } catch {}
      setSave(cmd.save)
      setView(body)
      pending.current = null
      try {
        sessionStorage.removeItem(storageKey)
      } catch {}
      setMessage('')
    } catch {
      setMessage('领取未确认，请重试。')
    } finally {
      setBusy(false)
    }
  }
  async function clear(keepFace: boolean) {
    if (!actor || !view) return
    if (!window.confirm(keepFace
      ? '删除今天的解读与关联手记？今天仍可查看原牌。'
      : '删除今天的牌面、解读与关联手记？上海午夜前只能看到已领取状态。')) return
    setBusy(true)
    try {
      await request('daily/' + pathId(view.shanghaiDay), {
        method: 'DELETE', key: crypto.randomUUID(), body: { keepFace },
      })
      setPendingReply(null)
      const card = reading?.cards[0] ?? ('face' in view ? view.face : undefined)
      setView(keepFace && card ? { shanghaiDay: view.shanghaiDay, face: card } : { shanghaiDay: view.shanghaiDay, claimed: true })
      try { sessionStorage.removeItem('night-ferry.daily-result') } catch {}
      await synchronizeErasure(actor, () => request<EraseReceipt>('erasure'), async () => {}, { isCurrent: () => true })
      setMessage('')
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }

  return (
    <section className="daily">
      <h2>每日一牌</h2>
      {view ? (
        <>
          <p>{view.shanghaiDay}</p>
          {cardsFailed && <p role="status">牌图资料暂时无法加载。 <button onClick={retryCards}>重试加载</button></p>}
          {reading && spread ? (
            <Table
              spread={spread}
              reading={reading}
              cards={cards}
              actions={null}
              reader={
                <Reading
                  pendingReply={pendingReply}
                  setPendingReply={setPendingReply}
                  key={reading.id + reading.turn}
                  reading={reading}
                  actor={actor}
                  aiAvailable={aiAvailable}
                  onBusy={setReaderBusy}
                  navigationBusy={busy}
                  spread={spread}
                  consent={consent}
                  onConsent={chooseConsent}
                  visible={visible}
                  save={save}
                  auto={false}
                  onAdvance={(next) =>
                    setView({ shanghaiDay: view.shanghaiDay, reading: next })
                  }
                />
              }
            />
          ) : 'face' in view ? (
            <p>
              {view.face.name} ·{' '}
              {view.face.orientation === 'upright' ? '正位' : '逆位'}
            </p>
          ) : (
            <p>当日已领取。</p>
          )}
          {actor && reading && !preview && <div className="ferry-daily-notes">
            <SaveProgress key={reading.id + ':' + reading.version} actor={actor} reading={reading} save={save}
              disabled={busy || readerBusy}
              onPromoted={async source => {
                const next = (await api({ kind: 'reading', id: source })).reading
                setSave(true)
                setView({ shanghaiDay: view.shanghaiDay, reading: next })
                try {
                  sessionStorage.setItem('night-ferry.daily-result', JSON.stringify({
                    day: view.shanghaiDay, id: next.id, expires: expires.current, save: true,
                  }))
                } catch {}
              }} />
            {save && <Journal actor={actor} scope={{ kind: 'reading', id: reading.id }} daily compact />}
          </div>}
          {actor && !preview && (reading || 'face' in view) && <details className="ferry-details">
            <summary>删除今日记录</summary>
            <p>上海午夜前保留今天已领取的状态。</p>
            {reading && <button className="quiet" disabled={busy || readerBusy} onClick={() => void clear(true)}>删除解读，保留牌面</button>}
            <button className="quiet" disabled={busy || readerBusy} onClick={() => void clear(false)}>连牌面一起删除</button>
          </details>}
        </>
      ) : (
        <>
          {preview ? (
            <p className="save-option">本机体验 · 关闭服务后不保留牌局</p>
          ) : (
            <label>
              <input
                type="checkbox"
                disabled={busy || !!pending.current}
                checked={pending.current?.save ?? save}
                onChange={(e) => setSave(e.target.checked)}
              />
              保存解读
            </label>
          )}
          {pending.current && (
            <p>
              {pending.current.day} 的领取尚未确认，本次选择
              {pending.current.save ? '保存' : '不保存'}。重试将沿用该选择。
            </p>
          )}
          {!preview && <p>不保存时，当天仍会保留领取标识至上海午夜。</p>}
          <button disabled={busy || !actor} onClick={claim}>
            {expected ? '领取 ' + expected + ' 的牌' : '领取今日一牌'}
          </button>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  )
}
