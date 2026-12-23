/**
 * 历史档案列表与删除流程。
 *
 * 展示游客/账号快照；删除前获取预览与 proof，确认后应用 EraseReceipt 并同步两个 IndexedDB。
 */

import { useEffect, useState } from 'react'
import type { Snapshot } from '../../contracts/history.js'
import type { DeletionScope, EraseReceipt } from '../../contracts/erasure.js'
import type { JournalView } from '../../contracts/privacy.js'
import { errorText, pathId, request, type Actor } from '../api.js'
import { usePublishedCards } from '../catalog/usePublishedCards.js'
import { applyLocalErasure } from '../storage/local.js'
import { createPrivateStorage } from '../storage/private.js'
import { SavedText } from '../table/DeliveredText.js'
import { loadArchive, snapshotId, snapshotName, spreadNames, type TarotSnapshot } from './data.js'
import { Journal } from './Journal.js'
import { Share } from './Share.js'

const storage = createPrivateStorage()

export function SnapshotText({ item }: { item: TarotSnapshot }) {
  const { reading, answers, interpretations } = item.original
  const { cards } = usePublishedCards(reading, false)
  const chapters = [
    ...answers.map(answer => ({ revision: answer.revision ?? 0, title: '接话', text: answer.answer, date: '' })),
    ...(interpretations ?? []).map(interpretation => ({
      revision: interpretation.revision ?? 0,
      title: interpretation.purpose === 'final' ? '合读' : interpretation.purpose === 'follow_up' ? '追问' : '短解',
      text: interpretation.completed.text,
      date: interpretation.completed.generatedAt,
    })),
  ].sort((first, second) => first.revision - second.revision)
  return <>
    <ul className="ferry-archive-cards" aria-label="已翻开的牌">
      {reading.cards.map(card => {
        const art = cards.find(item => item.id === card.id)
        return <li key={card.positionId}>
          {art && <img src={art.image} alt="" className={card.orientation === 'reversed' ? 'reversed' : undefined} />}
          <div><b>{card.name} · {card.orientation === 'upright' ? '正位' : '逆位'}</b>
          {card.cues.map(cue => <p key={cue.id}>{cue.text}</p>)}</div>
        </li>
      })}
    </ul>
    {chapters.map((chapter, index) => <section className="ferry-chapter" key={index}>
      <h3>{chapter.title}{chapter.date && <small>　{chapter.date}</small>}</h3>
      <SavedText text={chapter.text} />
    </section>)}
  </>
}

/**
 * 单条 reading 的删除面板。
 *
 * 先 GET preview 取范围/version/proof，再以同一 proof DELETE；成功后把 EraseReceipt 同时应用到
 * 历史和私密记录两个本地存储。选择保留的手记会解除与牌局的关联。
 */
function DeleteReading({ actor, id, onDeleted }: { actor: Actor; id: string; onDeleted: (id: string) => void }) {
  const [preview, setPreview] = useState<DeletionScope>()
  const [relatedLocalIds, setRelatedLocalIds] = useState<string[]>([])
  const [keep, setKeep] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [key, setKey] = useState('')
  const path = 'erasure/reading/' + pathId(id)
  async function act() {
    setMessage('')
    setBusy(true)
    try {
      if (!preview) {
        const [scope, local] = await Promise.all([
          request<DeletionScope>(path), storage.list(actor, 'journal'),
        ])
        setPreview(scope)
        setRelatedLocalIds(local.filter(note => note.body?.scope.kind === 'reading' && note.body.scope.id === id).map(note => note.id))
        setKey(crypto.randomUUID())
      } else {
        const receipt = await request<EraseReceipt>(path, {
          method: 'DELETE', key, body: {
            version: preview.resource.version, proof: preview.proof, retainJournalIds: keep ? preview.retainableJournalIds : [],
          },
        })
        await Promise.all([
          applyLocalErasure(actor, receipt),
          storage.applyErasure(actor, receipt, keep ? relatedLocalIds : []),
        ])
        onDeleted(id)
      }
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }
  return <details className="ferry-details">
    <summary>删除记录</summary>
    {preview && <>
      <p>将删除这局的牌面、问题、原对话、解读及 {preview.related.length} 项关联记录或临时进度。</p>
      {(!!relatedLocalIds.length || !!preview.retainableJournalIds.length) && <label className="ferry-check">
        <input type="checkbox" checked={keep} onChange={e => { setKeep(e.target.checked); setKey(crypto.randomUUID()) }} />保留手记并解除关联
      </label>}
      <button className="quiet" disabled={busy} onClick={() => setPreview(undefined)}>取消删除</button>
    </>}
    <button className="quiet" disabled={busy} onClick={() => void act()}>{preview ? '确认删除' : '查看删除范围'}</button>
    {message && <p role="alert">{message}</p>}
  </details>
}

/** 游客读取本地历史，账号请求服务端历史。加载列表时先尝试同步删除标记。 */
export function Archive({
  actor, save, onContinue, onDeleted,
}: {
  actor: Actor
  save: boolean
  onContinue: (item: TarotSnapshot) => Promise<void>
  onDeleted: (id: string) => void
}) {
  const [items, setItems] = useState<Snapshot[]>([])
  const [selected, setSelected] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [message, setMessage] = useState('')
  const [retry, setRetry] = useState(0)
  const [continuing, setContinuing] = useState(false)
  const [notes, setNotes] = useState<JournalView[]>([])
  const item = items.find(entry => snapshotId(entry) === selected)
  useEffect(() => {
    let active = true
    setLoading(true)
    setMessage('')
    void loadArchive(actor, () => active).then(next => {
      if (active) setItems(next)
    }).catch(error => {
      if (active) setMessage(errorText(error))
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [actor, retry])

  return <div className="ferry-archive">
    <section className="ferry-panel">
      <h2>历史</h2>
      <p>{actor.kind === 'guest' ? '历史保存在此浏览器。清除网站数据后，本机历史无法恢复。' : '查看已保存的牌局与命盘。'}</p>
      {loading && <p role="status">正在整理历史…</p>}
      {!loading && !items.length && !message && <p>这里还没有记录。保存一局后，就能回来看。</p>}
      <ul className="ferry-records">{items.map(entry => {
        const id = snapshotId(entry)
        return <li key={id}>
          {entry.kind === 'chart' ? <a className="ferry-record" href={'#bazi/' + pathId(id)}>{snapshotName(entry)}</a> :
            <button aria-pressed={selected === id} className="ferry-record" onClick={() => { setNotes([]); setSelected(id); setMessage('') }}>
              <span>{snapshotName(entry)}</span>
              <small>{spreadNames[entry.original.reading.spread.id] ?? '牌局'} · 已翻 {entry.original.reading.shown} 张</small>
            </button>}
        </li>
      })}</ul>
      {message && <p role="alert">{message} <button className="quiet" onClick={() => setRetry(value => value + 1)}>刷新历史</button></p>}
    </section>
    {item?.kind === 'tarot' && <section className="ferry-panel" key={selected}>
      <h2>{snapshotName(item)}</h2>
      <SnapshotText item={item} />
      <details className="ferry-details">
        <summary>续聊这局</summary>
        {actor.kind === 'guest' && <p>续聊时会提交此局回执和已保存原文，用于复原原牌桌。</p>}
        {!save && <p>这次的进度和新解读不会写回原记录，临时副本最多保留 24 小时。</p>}
        {actor.kind === 'guest' && !item.receipt ? <p>这份回执无法验证，原文仍可在本机查看。</p> :
          <button className="primary" disabled={continuing} onClick={() => {
            setContinuing(true); setMessage('')
            void onContinue(item).catch(error => setMessage(errorText(error))).finally(() => setContinuing(false))
          }}>继续原局</button>}
      </details>
      <Journal actor={actor} scope={{ kind: 'reading', id: snapshotId(item) }} onEntries={setNotes} compact />
      <Share snapshot={item} notes={notes} />
      <DeleteReading actor={actor} id={snapshotId(item)} onDeleted={id => {
        setItems(old => old.filter(entry => snapshotId(entry) !== id)); setSelected(undefined); onDeleted(id)
      }} />
    </section>}
  </div>
}
