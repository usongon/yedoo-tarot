/**
 * 记忆记录与暂停控制。
 *
 * 本地记忆在浏览器中匹配和展示。同步到账号的记忆由服务端根据触发条件筛选。
 */

import { useEffect, useState, type FormEvent } from 'react'
import { validTrigger, type Memory as MemoryBody, type MemoryView } from '../../contracts/privacy.js'
import { errorText, pathId, request, type Actor } from '../api.js'
import { createPrivateStorage } from '../storage/private.js'

const storage = createPrivateStorage()
type Entry = MemoryView & { synced: boolean }

/** 合并展示本地和已同步的记忆。新建时默认仅保存在本机。 */
export function Memory({ actor }: { actor: Actor }) {
  const [entries, setEntries] = useState<Entry[]>([])
  const [reload, setReload] = useState(0)
  const [editing, setEditing] = useState<Entry | undefined>()
  const [text, setText] = useState('')
  const [trigger, setTrigger] = useState('')
  const [days, setDays] = useState(7)
  const [mode, setMode] = useState<MemoryBody['mode']>('once')
  const [sync, setSync] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [key, setKey] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => {
    let live = true
    async function load() {
      const local = (await storage.list(actor, 'memory')).flatMap(entry => entry.body ? [{
        ...entry.body, version: entry.version, id: entry.id, consumed: !!entry.consumed, synced: false,
      }] : [])
      const remote = actor.kind === 'account' ? await request<MemoryView[]>('memories') : []
      if (live) setEntries([...remote.map(entry => ({ ...entry, synced: true })), ...local])
    }
    void load().catch(error => { if (live) setMessage(errorText(error)) })
    return () => { live = false }
  }, [actor, reload])

  function reset() {
    setEditing(undefined); setText(''); setTrigger(''); setSync(false)
    setConfirmed(false); setKey(crypto.randomUUID())
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!confirmed || !text.trim() || !validTrigger(trigger) || busy) return
    const body: MemoryBody = {
      scope: editing?.scope ?? { kind: 'personal' }, mode, text: text.trim(), trigger: trigger.trim(),
      expiresAt: new Date(Date.now() + days * 86400000).toISOString(), confirmed: true,
    }
    setBusy(true); setMessage('')
    try {
      if (editing?.synced) {
        if (sync) await request('memories/' + pathId(editing.id), { method: 'PATCH', body: { ...body, sync: true, expectedVersion: editing.version } })
        else {
          const existing = (await storage.list(actor, 'memory')).find(record => record.id === key)
          if (!existing) await storage.put(actor, 'memory', key, body, 0)
          else if (existing.body?.text !== body.text || existing.body?.trigger !== body.trigger) throw new Error('之前的本机副本已保留。')
          await request('memories/' + pathId(editing.id), { method: 'DELETE', key, body: { expectedVersion: editing.version } })
        }
      } else if (sync && actor.kind === 'account') {
        await request('memories', { method: 'POST', key, body: { ...body, sync: true } })
        if (editing) await storage.remove(actor, 'memory', editing.id, editing.version)
      } else await storage.put(actor, 'memory', editing?.id ?? key, body, editing?.version ?? 0)
      reset(); setReload(value => value + 1)
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }

  async function revoke(entry: Entry) {
    if (!window.confirm('撤回这份记忆？之后的解读将停止使用它。')) return
    setBusy(true); setMessage('')
    try {
      if (entry.synced) await request('memories/' + pathId(entry.id), {
        method: 'DELETE', key: crypto.randomUUID(), body: { expectedVersion: entry.version },
      })
      else await storage.remove(actor, 'memory', entry.id, entry.version)
      if (editing?.id === entry.id) reset()
      setReload(value => value + 1)
    } catch (error) { setMessage(errorText(error)) }
    finally { setBusy(false) }
  }

  return <section className="ferry-panel">
    <h2>托付的记忆</h2>
    <p>你可指定原话、触发话题和期限。同步并授权后，解牌人只在相关对话里使用。</p>
    {entries.map(entry => <article className="ferry-note" key={entry.id}>
      <small>{entry.mode === 'once' ? '下次问一句' : '以后记住'} · {entry.synced ? '已同步' : '仅本机'} · {entry.consumed ? '已使用' : Date.parse(entry.expiresAt) <= Date.now() ? '已到期' : '至 ' + entry.expiresAt.slice(0, 10)}</small>
      <p>{entry.text}</p>
      <p>触发话题 {entry.trigger}</p>
      <div className="ferry-actions">
        {!entry.consumed && <button className="quiet" disabled={busy} onClick={() => {
          setEditing(entry); setText(entry.text); setTrigger(entry.trigger); setMode(entry.mode); setSync(entry.synced); setConfirmed(false); setKey(crypto.randomUUID())
        }}>修改</button>}
        <button className="quiet" disabled={busy} onClick={() => void revoke(entry)}>撤回</button>
      </div>
    </article>)}
    <form className="ferry-form" onSubmit={save}>
      <div className="ferry-form-pair">
        <label>使用方式<select value={mode} onChange={e => { setMode(e.target.value as MemoryBody['mode']); setConfirmed(false) }}>
          <option value="once">下次问一句</option><option value="continuous">以后记住</option>
        </select></label>
        <label>期限<select value={days} onChange={e => { setDays(Number(e.target.value)); setConfirmed(false) }}>
          <option value={7}>7 天</option><option value={30}>30 天</option><option value={90}>90 天</option>
        </select></label>
      </div>
      <label>触发话题<input value={trigger} maxLength={200} onChange={e => { setTrigger(e.target.value); setConfirmed(false) }} placeholder="例如，搬家计划" /></label>
      <label>记忆原话<textarea value={text} rows={3} maxLength={4000} onChange={e => { setText(e.target.value); setConfirmed(false) }} /></label>
      {actor.kind === 'account' && <label className="ferry-check"><input type="checkbox" checked={sync} onChange={e => { setSync(e.target.checked); setConfirmed(false) }} />同步这条记忆并授权解牌人使用</label>}
      <label className="ferry-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />确认以上原话、话题和期限</label>
      <div className="ferry-actions">
        <button className="primary" disabled={!confirmed || !text.trim() || !validTrigger(trigger) || busy}>{editing ? '保存修改' : '保存记忆'}</button>
        {editing && <button type="button" className="quiet" onClick={reset}>取消修改</button>}
      </div>
    </form>
    {message && <p role="alert">{message}</p>}
  </section>
}

export function LocalMemoryNotice({
  actor, target, topic, visible,
}: {
  actor: Actor
  target: import('../../contracts/privacy.js').TurnTarget
  topic: string
  visible: boolean
}) {
  const [lines, setLines] = useState<Awaited<ReturnType<typeof storage.matchingMemories>>>([])
  useEffect(() => {
    setLines([])
    if (!visible || !topic.trim()) return
    let live = true
    let matches: typeof lines = []
    const timer = setTimeout(() => {
      void storage.matchingMemories(actor, target, topic).then(result => {
        if (live) { matches = result; setLines(result) }
        else for (const entry of result) if (entry.eventId) void storage.releaseLocalMemory(actor, target, entry.eventId).catch(() => {})
      }).catch(() => {})
    }, 300)
    return () => {
      live = false
      clearTimeout(timer)
      for (const entry of matches) if (entry.eventId) void storage.releaseLocalMemory(actor, target, entry.eventId).catch(() => {})
    }
  }, [actor, target.target.id, target.target.version, target.turn, topic, visible])
  return <>{lines.map(line => line.body && <LocalMemoryLine
    key={line.eventId ?? line.id} text={line.body.text} eventId={line.eventId}
    onVisible={async id => {
      if (await storage.markLocalMemoryVisible(actor, target, id, topic)) await storage.acknowledgeLocalMemory(actor, target, id)
    }}
  />)}</>
}

function LocalMemoryLine({ text, eventId, onVisible }: {
  text: string; eventId: string | undefined; onVisible: (id: string) => Promise<void>
}) {
  const [element, setElement] = useState<HTMLParagraphElement | null>(null)
  useEffect(() => {
    if (!element || !eventId) return
    const observer = new IntersectionObserver(entries => {
      if (document.visibilityState === 'visible' && entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        void onVisible(eventId).catch(() => {})
      }
    }, { threshold: 0.9 })
    observer.observe(element)
    return () => observer.disconnect()
  }, [element, eventId, onVisible])
  return <p className="ferry-note" ref={setElement}>本机提醒　{text}</p>
}

export function pauseLocalMemory(actor: Actor, target: import('../../contracts/privacy.js').TurnTarget) {
  return storage.pauseMemory(actor, target)
}
