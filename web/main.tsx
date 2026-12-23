/**
 * 前端工作台入口。
 *
 * 挂载 React 应用，按 URL 的 hash 切换牌桌、牌册、每日一牌、八字和个人页面。
 *
 * 服务端会话决定当前身份。本地游客标记用于离线回看。
 */
import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Catalog, SpreadId } from '../contracts/catalog.js'
import type { ReadingView, SessionView } from '../contracts/models.js'
import { api, clearSessionCache, errorText, pathId, request, type Actor, type Capabilities } from './api.js'
import { SignIn } from './account/SignIn.js'
import { GrantBalance } from './account/GrantBalance.js'
import { Archive } from './history/Archive.js'
import { Journal } from './history/Journal.js'
import { Memory } from './history/Memory.js'
import { SaveProgress } from './history/SaveProgress.js'
import { type TarotSnapshot } from './history/data.js'
import { getAutoSave, setAutoSave } from './storage/preferences.js'
import { clearAccountSnapshots } from './storage/local.js'
import { createPrivateStorage } from './storage/private.js'
import { Book } from './catalog/Book.js'
import { usePublishedCards } from './catalog/usePublishedCards.js'
import { Picker } from './table/Picker.js'
import { Table } from './table/Table.js'
import { Reading, useReadingConsent, type PendingReply } from './table/Reading.js'
import { Daily } from './table/Daily.js'
import './styles.css'

declare const __NF_BRAND_ASSETS__: boolean

const names = {
  single: '单张',
  three: '三张 · 现状',
  timeline: '三张 · 时间线',
  choice: '二选一',
  cross: '凯尔特十字',
}
const spreadGuide: Record<SpreadId, string> = {
  single: '取一张放在中间，翻开「核心」。',
  three: '并排摆三张，从左到右翻开现状、阻力、下一步。',
  timeline: '并排摆三张，从左到右翻开过去、现在、可能走向。',
  choice: '先翻中间的关注点，再依次翻开左右两条分支。每条分支先看收获，再看代价。',
  cross: '先翻中心与横置的交叉牌，再翻围绕中心的四张，最后从下往上读右侧四张。横置是牌位的摆法，牌面仍按正位或逆位标注。',
}
const preview = import.meta.env.VITE_NF_DRAW_ONLY === '1'
const refKey = 'night-ferry.table'
const guestKey = 'night-ferry:offline-guest'
const switchKey = 'night-ferry:switch-account'
const routes = [
  ['table', '牌桌'], ['book', '牌册'], ['daily', '每日一牌'], ['bazi', '八字'], ['mine', '我的'],
] as const
const externalViews = import.meta.glob<{ default: React.ComponentType<{ owner?: Actor; aiAvailable?: boolean }> }>([
  './chart/index.tsx',
])
const chartModule = externalViews['./chart/index.tsx']
const ChartApp = chartModule && React.lazy(chartModule)

/** 读取当前 hash 的首段作为视图名；空 hash 默认回到牌桌。 */
function currentRoute() {
  const page = window.location.hash.slice(1).split('/')[0]
  return routes.find(([route]) => route === page)?.[0] ?? 'table'
}

/**
 * 加载站点能力并维护当前身份。
 *
 * 管理会话恢复、登出与切换。页面导航和牌局状态由 Workspace 负责。
 */
function App() {
  const [actor, setActor] = useState<Actor>()
  const [capabilities, setCapabilities] = useState<Capabilities>()
  const [epoch, setEpoch] = useState(0)
  const [identityIssue, setIdentityIssue] = useState('')
  const [switchActor, setSwitchActor] = useState(() => {
    try { return localStorage.getItem(switchKey) } catch { return null }
  })
  const generation = useRef(0)

  function refreshCapabilities() {
    const version = generation.current
    void request<Capabilities>('capabilities').then(value => {
      if (version === generation.current && typeof value?.login?.email === 'boolean' && typeof value.login.sms === 'boolean') setCapabilities(value)
    }).catch(() => {})
  }

  function showIdentity(next: Actor) {
    setActor(next)
    try {
      if (next.kind === 'guest') localStorage.setItem(guestKey, next.id)
      else localStorage.removeItem(guestKey)
    } catch {}
    refreshCapabilities()
  }

  async function acquire() {
    const version = ++generation.current
    setIdentityIssue('')
    try {
      let next: Actor
      try { next = await api({ kind: 'identity' }) }
      catch (error) {
        if ((error as { status?: number }).status !== 401) throw error
        next = await api({ kind: 'guest' })
      }
      if (version === generation.current) showIdentity(next)
    } catch (error) {
      if (version !== generation.current) return
      try {
        const id = localStorage.getItem(guestKey)
        if (id && !(error as { status?: number }).status) {
          setActor({ id, kind: 'guest', roles: [] })
          setIdentityIssue('当前离线，可以查看本机历史。')
          return
        }
      } catch {}
      setIdentityIssue(errorText(error))
    }
  }

  useEffect(() => {
    void acquire()
    function hide() { document.documentElement.classList.add('ferry-suspended') }
    function restore(event: PageTransitionEvent) {
      if (!event.persisted) return
      setActor(undefined)
      setEpoch(value => value + 1)
      void acquire().finally(() => document.documentElement.classList.remove('ferry-suspended'))
    }
    function recheck() {
      void acquire()
    }
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', restore)
    window.addEventListener('online', recheck)
    return () => {
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', restore)
      window.removeEventListener('online', recheck)
    }
  }, [])

  function acceptIdentity(next: Actor, activeSid?: string, conflict = false) {
    ++generation.current
    let previous: string | null = null
    try { previous = sessionStorage.getItem(refKey) } catch {}
    clearSessionCache()
    try {
      if (activeSid && previous && JSON.parse(previous).sid === activeSid) sessionStorage.setItem(refKey, previous)
      if (conflict) localStorage.setItem(switchKey, next.id)
      else localStorage.removeItem(switchKey)
    } catch {}
    setSwitchActor(conflict ? next.id : null)
    setEpoch(value => value + 1)
    showIdentity(next)
  }

  async function leave(switchBack: boolean) {
    const previous = actor
    setActor(undefined)
    ++generation.current
    clearSessionCache()
    try {
      if (switchBack) acceptIdentity(await request<Actor>('auth/claim/switch-back', { method: 'POST', body: {} }))
      else {
        await request('auth/logout', { method: 'POST' })
        acceptIdentity(await api({ kind: 'guest' }))
      }
    } catch (error) {
      setIdentityIssue(errorText(error))
      if (switchBack) await acquire()
    } finally {
      if (previous?.kind === 'account') await Promise.allSettled([
        clearAccountSnapshots(previous), createPrivateStorage().clearTransient(previous),
      ])
    }
  }

  return <div className="ferry-app">
    {identityIssue && <div className="ferry-identity-status" role="status">{identityIssue}
      {!actor && <button className="quiet" onClick={() => void acquire()}>重试连接</button>}
    </div>}
    <Workspace key={epoch + ':' + (actor ? actor.id ?? 'authorized' : '')} actor={actor} capabilities={capabilities}
      switching={!!actor && actor.id === switchActor} onIdentity={acceptIdentity}
      onLogout={() => leave(false)} onSwitch={() => leave(true)} />
  </div>
}

/** 游客和账号共用的工作区，按 hash 切换视图并管理当前牌局。 */
function Workspace({ actor, capabilities, switching, onIdentity, onLogout, onSwitch }: {
  actor: Actor | undefined
  capabilities: Capabilities | undefined
  switching: boolean
  onIdentity: (actor: Actor, activeSid?: string, conflict?: boolean) => void
  onLogout: () => Promise<void>
  onSwitch: () => Promise<void>
}) {
  const [page, setPage] = useState(currentRoute)
  const [myTab, setMyTab] = useState('archive')
  const [deletedReading, setDeletedReading] = useState('')
  const [defaultSave, changeDefaultSave] = useState(() => getAutoSave(undefined, actor))
  const book = page === 'book'
  const daily = page === 'daily'
  const onTable = page === 'table'
  useEffect(() => {
    function update() { setPage(currentRoute()) }
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])
  function navigate(next: ReturnType<typeof currentRoute>) {
    if (next === 'table') {
      if (location.hash) history.pushState(null, '', location.pathname + location.search)
      setPage('table')
    } else {
      location.hash = next
      setPage(next)
    }
  }

  const [pendingReply, setPendingReply] = useState<PendingReply | null>(null)
  const [catalog, setCatalog] = useState<Catalog>(),
    [id, setSpreadId] = useState<SpreadId>('three'),
    [save, setSave] = useState(defaultSave),
    [autoTurn, setAutoTurn] = useState(''),
    [readerBusy, setReaderBusy] = useState(false),
    [q, setQuestion] = useState(''),
    [labels, setLabels] = useState(['A', 'B']),
    [session, setSession] = useState<SessionView>(),
    [reading, setReading] = useState<ReadingView>(),
    [storageWarning, setStorageWarning] = useState(false),
    [sessionSpread, setSessionSpread] = useState<SpreadId>(),
    [expiredDeckId, setExpiredDeckId] = useState<string>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const editorLocked = busy || !actor
  const { granted: consent, choose: chooseConsent } = useReadingConsent(reading?.id)
  const startedReading = useRef('')
  const phase = reading ? 'reading' : session ? 'picking' : 'welcome'
  const deckExpired = !!session && session.sessionId === expiredDeckId
  const phaseHeading = useRef<HTMLHeadingElement>(null)
  const closeRound = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (deckExpired && !busy && onTable) closeRound.current?.focus()
  }, [deckExpired, busy, onTable])
  const previousPhase = useRef(phase)
  useEffect(() => {
    if (phase !== previousPhase.current && onTable)
      phaseHeading.current?.focus()
    previousPhase.current = phase
  }, [phase, onTable])
  const layout = catalog?.spreads.find(
    (s) => s.id === (reading?.spread.id ?? sessionSpread ?? id),
  )
  async function run(fn: () => Promise<void>) {
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      const status = (e as { status?: number }).status
      if (status === 410 && session && 'selectionIds' in session && !reading) {
        setExpiredDeckId(session.sessionId)
        return
      }
      if (status === 409 && session) {
        try {
          await resume(await api({ kind: 'session', id: session.sessionId }))
          setError('已恢复到这局最新翻开的位置。')
          return
        } catch {}
      }
      setError(e instanceof Error ? e.message : '连接失败，请重试。')
    } finally {
      setBusy(false)
    }
  }
  async function resume(s: SessionView) {
    if ('readingId' in s) {
      const latest = (await api({ kind: 'reading', id: s.readingId })).reading
      setReading((old) =>
        old?.id === latest.id && old.version > latest.version ? old : latest,
      )
    }
    setSession(s)
  }
  useEffect(() => {
    void run(async () => {
      setCatalog(await api({ kind: 'catalog' }))
      if (!actor) return
      const saved = storage(() => sessionStorage.getItem(refKey))
      if (saved) {
        const { sid, readingId, spread, save } = JSON.parse(saved)
        setSave(save !== false)
        setSpreadId(spread)
        try {
          if (readingId) setReading((await api({ kind: 'reading', id: readingId })).reading)
          else await resume(await api({ kind: 'session', id: sid }))
          setSessionSpread(spread)
        } catch (e) {
          if ([404, 410].includes((e as { status: number }).status))
            storage(() => sessionStorage.removeItem(refKey))
          else throw e
        }
      }
    })
  }, [])
  const { cards, failed: cardsFailed, retry: retryCards } = usePublishedCards(reading, false)
  const bookContent = usePublishedCards(undefined, book, catalog?.meaningVersion)
  function storage<T>(action: () => T) {
    try {
      return action()
    } catch {
      setStorageWarning(true)
    }
  }
  function remember(s: SessionView, submitted: SpreadId) {
    setSessionSpread(submitted)
    storage(() =>
      sessionStorage.setItem(
        refKey,
        JSON.stringify({ sid: s.sessionId, spread: submitted, save }),
      ),
    )
    return resume(s)
  }
  function advance(next: ReadingView) {
    setReading(old => {
      if (!old || old.id !== reading?.id) return old
      return old.id !== next.id || next.version >= old.version ? next : old
    })
    if (reading && reading.id !== next.id) rememberReading(next, save)
    if (consent && startedReading.current === next.id && reading && next.shown > reading.shown)
      setAutoTurn(next.turn)
  }
  function rememberReading(next: ReadingView, shouldSave: boolean) {
    storage(() => sessionStorage.setItem(refKey, JSON.stringify({
      readingId: next.id, spread: next.spread.id, save: shouldSave,
    })))
  }

  async function continueReading(item: TarotSnapshot) {
    const id = item.original.reading.id
    if (!actor || busy || readerBusy) throw new Error('当前牌桌仍在处理，请稍后再试。')
    const next = await request<ReadingView>('history/' + pathId(id) + '/resume', {
      method: 'POST', key: crypto.randomUUID(),
      body: actor.kind === 'guest' ? { receipt: item.receipt, original: item.original, save: defaultSave } : { save: defaultSave },
    })
    setSession(undefined)
    setSave(defaultSave)
    setReading(next)
    rememberReading(next, defaultSave)
    setPendingReply(null)
    setAutoTurn('')
    navigate('table')
  }

  function forgetReading(id: string) {
    setDeletedReading(id)
    if (reading?.id !== id) return
    setReading(undefined)
    setSession(undefined)
    setPendingReply(null)
    chooseConsent(false)
    storage(() => sessionStorage.removeItem(refKey))
  }

  const actions =
    reading &&
    layout &&
    reading.shown < layout.positions.length &&
    (['next', 'finish'] as const).map((action) => (
      <button
        key={action}
        className={action === 'next' ? 'primary' : 'quiet'}
        disabled={busy || readerBusy}
        onClick={() =>
          run(async () =>
            advance(
              (
                await api(
                  {
                    kind: 'turn',
                    id: reading.id,
                    body: { turn: reading.turn, action, save },
                  },
                )
              ).reading,
            ),
          )
        }
      >
        {action === 'next' ? '翻开下一张' : '直接合读'}
      </button>
    ))
  return (
    <>
      {__NF_BRAND_ASSETS__ ? <picture className="sea">
        <source media="(max-width:760px)" srcSet="/web/art/sea-mobile.jpg" />
        <img src="/web/art/sea-desktop.jpg" alt="" />
      </picture> : <div className="sea sea-fallback" aria-hidden="true" />}
      <header className="site-header">
        <b className="brand">
          {__NF_BRAND_ASSETS__ && <svg className="brand-mark" viewBox="0 0 48 48" aria-hidden="true">
            <use href="/web/art/yedoo-logo-v2.svg#mark" />
          </svg>}
          夜渡塔罗
        </b>
        <nav aria-label="主导航">
          {routes.map(([route, label]) => <button key={route} aria-pressed={page === route}
            disabled={route === 'daily' && busy} onClick={() => navigate(route)}>{label}</button>)}
        </nav>
      </header>
      <main style={{
        '--card-back': catalog
          ? `url("/published/${encodeURIComponent(catalog.imageManifestVersion)}/images/back-224.webp")`
          : undefined,
      } as React.CSSProperties}>
        {onTable && error && <p role="alert">{error}</p>}
        {storageWarning && (
          <p role="status">浏览器无法保存这局的位置，刷新后可能无法找回。</p>
        )}
        {book && <Book {...bookContent} />}
        <div className="daily-table" hidden={!daily}>
          <Daily
            visible={daily} actor={actor} defaultSave={defaultSave} deletedReading={deletedReading}
            aiAvailable={capabilities?.ai}
            spread={catalog?.spreads.find((s) => s.id === 'single')}
          />
        </div>
        {page === 'bazi' && !actor && <p role="status">正在打开八字…</p>}
        {page === 'bazi' && actor && ChartApp && <React.Suspense fallback={<p role="status">正在打开八字…</p>}>
          <ChartApp {...(actor && { owner: actor })} {...(capabilities?.ai !== undefined && { aiAvailable: capabilities.ai })} />
        </React.Suspense>}
        {page === 'mine' && actor && <section className="ferry-personal">
          <header className="ferry-personal-heading"><h1>我的夜渡</h1>
          <GrantBalance key={actor.kind + ':' + actor.id} actor={actor} onIdentity={onIdentity} />
          <nav aria-label="我的夜渡">
            {[['archive', '历史'], ['journal', '手记'], ['memory', '记忆'], ['account', actor.kind === 'guest' && capabilities?.login.email && !capabilities.login.sms ? '邮箱登录 / 注册' : '账号与隐私']].map(([value, label]) =>
              <button key={value} className="quiet" aria-pressed={myTab === value} onClick={() => setMyTab(value!)}>{label}</button>)}
          </nav></header>
          {myTab === 'archive' && <Archive actor={actor} save={defaultSave} onContinue={continueReading} onDeleted={forgetReading} />}
          {myTab === 'journal' && <Journal actor={actor} />}
          {myTab === 'memory' && <Memory actor={actor} />}
          {myTab === 'account' && <>
            <SignIn actor={actor} capabilities={capabilities} activeSid={save && !readerBusy && !busy && !deckExpired ? session?.sessionId : undefined}
              switching={switching} onIdentity={onIdentity} onLogout={onLogout} onSwitch={onSwitch} />
            <section className="ferry-panel">
              <h2>保存偏好</h2>
              <label className="ferry-check"><input type="checkbox" checked={defaultSave}
                onChange={event => {
                  changeDefaultSave(event.target.checked)
                  setAutoSave(event.target.checked, undefined, actor)
                  if (!session && !reading) setSave(event.target.checked)
                }} />自动保存新牌局</label>
              <p>关闭后，新局与旧局续聊最多临时保留 24 小时。已有的历史可以继续回看。</p>
            </section>
          </>}
        </section>}
        <div className="table-view" hidden={!onTable}>
          {phase === 'welcome' ? (
            <div className="welcome">
              <section className="editor">
                <h1 ref={phaseHeading} tabIndex={-1}>此刻，想问什么？</h1>
                <div className="question-field">
                  <label htmlFor="question">
                    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
                      <path d="m3 10.7 7.9-7.9a1.3 1.3 0 0 1 1.8 0l.5.5a1.3 1.3 0 0 1 0 1.8l-7.9 7.9-3.1.8zM9.7 4l2.3 2.3" />
                    </svg>
                    你的问题（可留空）
                  </label>
                  <textarea
                    disabled={editorLocked}
                    id="question"
                    rows={2}
                    value={q}
                    maxLength={2000}
                    onChange={(e) => setQuestion(e.target.value)}
                    placeholder="在这里输入想问的事，也可以默念。"
                  />
                </div>
                <div className="tabs" role="group" aria-label="牌阵">
                  {catalog?.spreads.map((s) => (
                    <button
                      disabled={editorLocked}
                      aria-pressed={id === s.id}
                      key={s.id}
                      onClick={() => setSpreadId(s.id)}
                    >
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 48 30"
                        width="44"
                        height="30"
                      >
                        {s.positions.map((p) => (
                          <rect
                            key={p.id}
                            x={4 + p.x * 40 - 3}
                            y={3 + p.y * 24 - 5}
                            width="6"
                            height="10"
                            rx=".8"
                            fill="none"
                            stroke="currentColor"
                            transform={
                              'rotate(' +
                              p.angle +
                              ' ' +
                              (4 + p.x * 40) +
                              ' ' +
                              (3 + p.y * 24) +
                              ')'
                            }
                          />
                        ))}
                      </svg>
                      {names[s.id]}
                    </button>
                  ))}
                </div>
                {layout && <details className="spread-guide" key={layout.id}>
                  <summary>
                    {id === 'cross' ? '中心十字 · 右侧四张' : layout.positions.map((p) => p.label).join(' · ')}
                    <span>牌阵摆法</span>
                  </summary>
                  <p>{spreadGuide[id]}</p>
                </details>}
                {id === 'choice' && <div className="option-fields">
                  {labels.map((v, i) => (
                    <label key={i}>
                      选项 {i + 1}
                      <input
                        disabled={editorLocked}
                        maxLength={80}
                        value={v}
                        onChange={(e) =>
                          setLabels(
                            labels.map((old, j) =>
                              i === j ? e.target.value : old,
                            ),
                          )
                        }
                      />
                    </label>
                  ))}
                </div>}
                {preview ? (
                  <p className="save-option">本机体验 · 关闭服务后不保留牌局</p>
                ) : (
                  <>
                    <label className="save-option">
                      <input
                        type="checkbox"
                        disabled={editorLocked}
                        checked={save}
                        onChange={(e) => setSave(e.target.checked)}
                      />
                      保存本局
                    </label>
                    {!save && <p>不保存时，本局临时内容最多保留 24 小时。</p>}
                  </>
                )}
                <button
                  className="primary"
                  disabled={editorLocked || !layout}
                  onClick={() =>
                    layout &&
                    run(async () => {
                      await remember(
                        await api({
                          kind: 'start',
                          body: {
                            spread: { id, version: layout.version },
                            question: q,
                            ...(id === 'choice' ? { labels } : {}),
                          },
                        }),
                        id,
                      )
                    })
                  }
                >
                  开始抽牌
                </button>
              </section>
              <div className="fan star-orbit" role="img" aria-label="双鹭纹牌背">
                <span className="orbit-star" aria-hidden="true">✦</span>
                <div className="back fan-left" />
                <div className="back fan-right" />
                <div className="back fan-center" />
              </div>
            </div>
          ) : (
            <div className={'round round-' + phase}>
              <section className="round-heading">
                <div className="round-title">
                  <div>
                    {layout && (
                      <p className="round-spread">
                        {names[layout.id]}<span aria-hidden="true"> · </span>{layout.positions.length} 张
                      </p>
                    )}
                    <h1 ref={phaseHeading} tabIndex={-1}>
                      {reading ? '翻开的牌' : '从牌堆里，选几张。'}
                    </h1>
                  </div>
                  <button
                    className="quiet close-round"
                    ref={closeRound}
                    disabled={busy || readerBusy}
                    onClick={() =>
                      run(async () => {
                        if (reading) {
                          await api({
                            kind: 'close',
                            id: reading.id,
                            body: { turn: reading.turn },
                          })
                        }
                        setPendingReply(null)
                        chooseConsent(false)
                        startedReading.current = ''
                        setAutoTurn('')
                        setSession(undefined)
                        setSessionSpread(undefined)
                        setReading(undefined)
                        if (!deckExpired) setQuestion('')
                        storage(() => sessionStorage.removeItem(refKey))
                      })
                    }
                  >
                    收牌
                  </button>
                </div>
                {(reading?.question || q) && (
                  <p className="round-question">{reading?.question || q}</p>
                )}
                {actor && reading && !preview && <SaveProgress
                  key={reading.id + ':' + reading.version} actor={actor} reading={reading} save={save}
                  disabled={busy || readerBusy} onPromoted={async source => {
                    const promoted = (await api({ kind: 'reading', id: source })).reading
                    setSave(true)
                    setReading(promoted)
                    rememberReading(promoted, true)
                  }}
                />}
                {cardsFailed && onTable && (
                  <p role="status">牌图资料暂时无法加载。 <button className="quiet" onClick={retryCards}>重试加载</button></p>
                )}
              </section>
              {reading && layout ? (
                <Table
                  actions={actions}
                  reader={
                    <Reading
                      pendingReply={pendingReply}
                      setPendingReply={setPendingReply}
                      key={reading.id + reading.turn}
                      reading={reading}
                      spread={layout}
                      save={save}
                      consent={consent}
                      onConsent={chooseConsent}
                      onStarted={() => { startedReading.current = reading.id }}
                      onBusy={setReaderBusy}
                      navigationBusy={busy}
                      auto={autoTurn === reading.turn}
                      onAdvance={advance}
                      actor={actor}
                      aiAvailable={capabilities?.ai}
                      visible={onTable}
                    />
                  }
                  spread={layout}
                  reading={reading}
                  cards={cards}
                />
              ) : session && 'selectionIds' in session && layout ? (
                <Picker
                  sessionId={session.sessionId}
                  ids={session.selectionIds}
                  count={layout.positions.length}
                  busy={busy}
                  expired={deckExpired}
                  onShuffleBusy={setBusy}
                  onShuffle={async () => {
                    setError('')
                    try {
                      await remember(
                        await api({ kind: 'reshuffle', id: session.sessionId }),
                        layout.id,
                      )
                    } catch (error) {
                      const status = (error as { status?: number }).status
                      if (status === 410) {
                        setExpiredDeckId(session.sessionId)
                        return 'expired'
                      }
                      if (status === 409) {
                        const current = await api({ kind: 'session', id: session.sessionId })
                        if ('readingId' in current) {
                          await resume(current)
                          return
                        }
                      }
                      throw error
                    }
                  }}
                  onReveal={(selectionIds, fill, direct) =>
                    run(async () =>
                      setReading(
                        await api(
                          {
                            kind: 'reveal',
                            id: session.sessionId,
                            body: {
                              save,
                              selectionIds,
                              fill,
                              mode: direct ? 'direct' : 'stepwise',
                            },
                          },
                        ),
                      ),
                    )
                  }
                />
              ) : null}
            </div>
          )}
        </div>
      </main>
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
