/**
 * 手记列表与引用选择。
 *
 * 本地优先展示/编辑手记，账号可选择同步；选中的摘录经确认后通过 `/journals/share` 进入下一轮解读。
 */

import { useEffect, useState, type FormEvent } from 'react'
import type { Journal as JournalBody, JournalView, Quote } from '../../contracts/privacy.js'
import type { ReadingView } from '../../contracts/models.js'
import { errorText, pathId, request, type Actor } from '../api.js'
import { createPrivateStorage } from '../storage/private.js'

type Entry = JournalView & { synced: boolean }
const storage = createPrivateStorage()
const quoteMarker = (actor: Actor, id: string) => 'night-ferry.quote:' + actor.id + ':' + id

/**
 * 将用户选择的摘录授权给当前牌局的指定版本和回合。
 *
 * 只提交所选文字和来源信息。本地手记另记引用标记，便于编辑或删除时撤回。
 */
export async function sendExcerpt(actor: Actor, reading: ReadingView, quote: Quote) {
  if (quote.local) localStorage.setItem(quoteMarker(actor, quote.id), 'true')
  return request<{ grantRevision: number }>('journals/share', {
    method: 'POST', body: {
      target: { kind: 'reading', id: reading.id, version: reading.version },
      turn: reading.turn, quotes: [quote], confirmed: true, expectedGrantRevision: 0,
    },
  })
}

async function withdraw(actor: Actor, note: Entry) {
  if (note.synced || !localStorage.getItem(quoteMarker(actor, note.id))) return
  await request('journals/withdraw-local', {
    method: 'POST', body: { id: note.id, version: note.version },
  })
  localStorage.removeItem(quoteMarker(actor, note.id))
}

async function journalEntries(actor: Actor) {
  const local = (await storage.list(actor, 'journal')).flatMap(record => record.body
    ? [{ ...record.body, id: record.id, version: record.version, synced: false }] : [])
  if (actor.kind === 'guest') return local
  const remote = await request<JournalView[]>('journals')
  return [...remote.map(note => ({ ...note, synced: true })), ...local]
}

/** 游客只读取本地手记，账号同时列出已同步和本地的手记。保存时可选择是否同步。 */
export function Journal({
  actor, scope = { kind: 'personal' }, daily = false, compact = false, onEntries,
}: {
  actor: Actor
  scope?: JournalBody['scope']
  daily?: boolean
  compact?: boolean
  onEntries?: (notes: JournalView[]) => void
}) {
  const [notes, setNotes] = useState<Entry[]>([])
  const [text, setText] = useState('')
  const [editing, setEditing] = useState<Entry>()
  const [sync, setSync] = useState(false)
  const [creating, setCreating] = useState(!compact)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [reload, setReload] = useState(0)
  const [ready, setReady] = useState(false)
  const [addKey, setAddKey] = useState(() => crypto.randomUUID())
  const scopeId = 'id' in scope ? scope.id : ''
  useEffect(() => {
    let live = true
    void journalEntries(actor).then(all => {
      if (!live) return
      const next = scopeId
        ? all.filter(note => note.scope.kind === scope.kind && 'id' in note.scope && note.scope.id === scopeId)
        : all
      setNotes(next)
      setReady(true)
      onEntries?.(next)
    }).catch(error => { if (live) setMessage(errorText(error)) })
    return () => { live = false }
  }, [actor, scope.kind, scopeId, reload, onEntries])

  function clear() {
    setText('')
    setEditing(undefined)
    setSync(false)
    setAddKey(crypto.randomUUID())
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!text.trim() || busy) return
    setMessage('')
    setBusy(true)
    const body: JournalBody = {
      scope: editing?.scope ?? scope, kind: editing?.kind ?? (daily ? 'afterword' : 'journal'), text: text.trim(),
    }
    try {
      if (editing?.synced) {
        if (sync) await request('journals/' + pathId(editing.id), {
          method: 'PATCH', body: { ...body, sync: true, expectedVersion: editing.version },
        })
        else {
          const localId = addKey
          const existing = (await storage.list(actor, 'journal')).find(record => record.id === localId)
          if (!existing) await storage.put(actor, 'journal', localId, body, 0)
          else if (existing.body?.text !== body.text) throw new Error('之前的本机副本已保留。请删除旧副本后再修改。')
          await request('journals/' + pathId(editing.id), {
            method: 'DELETE', key: addKey, body: { expectedVersion: editing.version },
          })
        }
      } else if (sync && actor.kind === 'account') {
        await request('journals', { method: 'POST', key: addKey, body: { ...body, sync: true } })
        if (editing) {
          await withdraw(actor, editing)
          await storage.remove(actor, 'journal', editing.id, editing.version)
        }
      } else {
        if (editing) await withdraw(actor, editing)
        await storage.put(actor, 'journal', editing?.id ?? addKey, body, editing?.version ?? 0)
      }
      clear()
      setReload(value => value + 1)
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }

  async function erase(note: Entry) {
    if (!window.confirm('删除这条手记？已选给解牌人的引用也会撤回。')) return
    setMessage('')
    setBusy(true)
    try {
      if (note.synced) await request('journals/' + pathId(note.id), {
        method: 'DELETE', key: crypto.randomUUID(), body: { expectedVersion: note.version },
      })
      else {
        await withdraw(actor, note)
        await storage.remove(actor, 'journal', note.id, note.version)
      }
      if (note.id === editing?.id) clear()
      setReload(value => value + 1)
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }

  return <section className={compact ? 'ferry-journal ferry-chapter' : 'ferry-panel ferry-journal'}>
    <h2>{daily ? '后来怎样？' : '手记'}</h2>
    {!compact && <p>默认只保存在当前浏览器。你可在牌桌上预览并单独引用一句。</p>}
    {ready && !notes.length && !creating && <button className="quiet" onClick={() => setCreating(true)}>{daily ? '写下后来' : '写一条手记'}</button>}
    {notes.map(note => <article className="ferry-note" key={note.id}>
      <small>{note.kind === 'afterword' ? '后来怎样' : '私人手记'} · {note.synced ? '已同步' : '仅本机'}</small>
      <p>{note.text}</p>
      <div className="ferry-actions">
        <button className="quiet" disabled={busy} onClick={() => {
          setCreating(true); setEditing(note); setText(note.text); setSync(note.synced); setAddKey(crypto.randomUUID())
        }}>编辑</button>
        <button className="quiet" disabled={busy} onClick={() => void erase(note)}>删除</button>
      </div>
    </article>)}
    {ready && !creating && !!notes.length && <button className="quiet" onClick={() => setCreating(true)}>追加一条</button>}
    {creating && <form className="ferry-form" onSubmit={submit}>
      <label>{editing ? '编辑手记' : daily ? '写下后来' : '写一条手记'}
        <textarea required rows={3} maxLength={4000} value={text} onChange={e => setText(e.target.value)} />
      </label>
      {actor.kind === 'account' && <label className="ferry-check"><input type="checkbox" checked={sync} onChange={e => setSync(e.target.checked)} />同步这条手记到账号</label>}
      <div className="ferry-actions">
        <button className="primary" disabled={!text.trim() || busy}>保存手记</button>
        {editing && <button type="button" className="quiet" onClick={clear}>取消编辑</button>}
      </div>
    </form>}
    {message && <p role="alert">{message}</p>}
  </section>
}

export function QuotePicker({ actor, reading, onQuote }: {
  actor: Actor; reading: ReadingView; onQuote: (quote?: Quote) => void
}) {
  const [open, setOpen] = useState(false)
  const [notes, setNotes] = useState<Entry[]>([])
  const [source, setSource] = useState<Entry>()
  const [text, setText] = useState('')
  const [queued, setQueued] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    if (!open) return
    let active = true
    void journalEntries(actor).then(all => {
      if (active) setNotes(all.filter(note => note.scope.kind === 'reading' && note.scope.id === reading.id))
    }).catch(error => { if (active) setMessage(errorText(error)) })
    return () => { active = false }
  }, [actor, reading.id, open])
  return <details className="ferry-details reader-quotes" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>引用一句手记</summary>
    {open && <>
      {notes.length ? <label>这局的手记
        <select value={source?.id ?? ''} onChange={e => {
          const entry = notes.find(note => note.id === e.target.value)
          setSource(entry); setText(''); setQueued(false); onQuote()
        }}>
          <option value="">请选择</option>
          {notes.map((note, index) => <option value={note.id} key={note.id}>{note.kind === 'afterword' ? '后来怎样' : '手记'} {index + 1}</option>)}
        </select>
      </label> : <p>这局还没有手记。</p>}
      {source && <>
        <p className="ferry-note">{source.text}</p>
        <label>从手记复制要引用的原句
          <textarea rows={2} maxLength={4000} value={text} onChange={e => { setText(e.target.value); setQueued(false); onQuote() }} />
        </label>
        {text.trim() && source.text.includes(text.trim()) && <p className="ferry-share-preview">将引用「{text.trim()}」</p>}
        <button className="quiet" disabled={queued || !text.trim() || !source.text.includes(text.trim())} onClick={() => {
          onQuote({ id: source.id, version: source.version, text: text.trim(), ...(!source.synced && { local: true }) })
          setQueued(true)
        }}>确认引用到下次解读</button>
        {queued && <button className="quiet" onClick={() => { setQueued(false); onQuote() }}>取消引用</button>}
      </>}
      {message && <p role="alert">{message}</p>}
    </>}
  </details>
}
