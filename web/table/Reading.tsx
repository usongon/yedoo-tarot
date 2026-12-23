/**
 * 牌桌 reading 阅读与追问面板。
 *
 * 订阅解读事件并恢复当前回合的进度，处理回答、引用、保存、重试和额度提示。
 */

import React, { useEffect, useId, useRef, useState } from 'react'
import type {
  JobInput,
  ReadingView,
  ReadingRecoveryView,
} from '../../contracts/models.js'
import type { Spread } from '../../contracts/catalog.js'
import { api, request, type Actor } from '../api.js'
import type { Quote } from '../../contracts/privacy.js'
import { QuotePicker, sendExcerpt } from '../history/Journal.js'
import { LocalMemoryNotice, pauseLocalMemory } from '../history/Memory.js'
import { DeliveredText, SavedText } from './DeliveredText.js'
import { Redeem } from '../access/Redeem.js'
import { watchJob, initialState } from './stream.js'

/** 从追问输入中选出牌局分支，排除使用 chartId 的命盘追问。 */
type FollowInput = Extract<JobInput, { purpose: 'follow_up'; readingId: string }>
type Purpose = FollowInput['purpose'] | 'group' | 'final'
type ActiveJob = { id: string; purpose?: Purpose }
/** 一次待发送的追问：保留 body/key/错误和可选引用，客户端失败时重试可用，不能让回答丢失。 */
export type PendingReply = { body: FollowInput; key: string; error: string; offerCode?: boolean; quote?: Quote }

/**
 * 记录用户是否同意将当前阅读内容发送给 AI 解读。
 * 勾选结果按 reading id 存在 sessionStorage，页面刷新后仍保留；不写入服务端。
 */
export function useReadingConsent(id?: string) {
  const [choice, setChoice] = useState<{ id: string; granted: boolean }>()
  const key = 'night-ferry.reader.consent.' + id
  let granted = false
  if (id && choice?.id === id) granted = choice.granted
  else if (id) {
    try {
      granted = sessionStorage.getItem(key) === 'yes'
    } catch {}
  }
  function choose(value: boolean) {
    if (!id) return
    setChoice({ id, granted: value })
    try {
      if (value) sessionStorage.setItem(key, 'yes')
      else sessionStorage.removeItem(key)
    } catch {}
  }
  return { granted, choose }
}

/** 按回合恢复本标签页的任务。已知服务端当前任务时，优先采用与其一致的记录。 */
function rememberedJob(reading: ReadingView): ActiveJob | null {
  try {
    const stored = sessionStorage.getItem('night-ferry.job.' + reading.turn)
    if (stored) {
      const job: ActiveJob = stored.startsWith('{') ? JSON.parse(stored) : { id: stored }
      if (job.id && (!reading.currentJobId || reading.currentJobId === job.id)) return job
    }
  } catch {}
  return reading.currentJobId ? { id: reading.currentJobId } : null
}

function rememberJob(turn: string, job: ActiveJob) {
  try {
    sessionStorage.setItem('night-ferry.job.' + turn, JSON.stringify(job))
  } catch {}
}

/**
 * 当前 reading 的阅读/追问状态机。
 *
 * 组合已保存的回答与解读、当前事件流和待重试的追问。
 * 用 inFlight 防止用户动作重复提交。
 */
export function Reading({
  reading,
  actor,
  aiAvailable = true,
  spread,
  onAdvance,
  visible,
  save,
  consent,
  onConsent,
  auto,
  onStarted,
  onBusy,
  navigationBusy,
  pendingReply,
  setPendingReply,
}: {
  pendingReply: PendingReply | null
  setPendingReply: (next: PendingReply | null) => void
  reading: ReadingView
  actor?: Actor | undefined
  aiAvailable?: boolean | undefined
  spread: Spread
  onAdvance: (value: ReadingView) => void
  visible: boolean
  save: boolean
  consent: boolean
  onConsent: (v: boolean) => void
  auto: boolean
  onStarted?: () => void
  onBusy?: (busy: boolean) => void
  navigationBusy?: boolean
}) {
  const [answer, setAnswer] = useState('')
  const [quote, setQuote] = useState<Quote>()
  const [memoryPaused, setMemoryPaused] = useState(false)
  const memoryTarget = { target: { kind: 'reading' as const, id: reading.id, version: reading.version }, turn: reading.turn }
  const [corrects, setCorrects] = useState('')
  const [opened, setOpened] = useState(false)
  const [offerCode, setOfferCode] = useState(false)
  const [recovery, setRecovery] = useState<ReadingRecoveryView>()
  const [job, setJob] = useState(() => rememberedJob(reading))
  const [subscription, setSubscription] = useState(0)
  const [state, setState] = useState(initialState)
  const freshJob = useRef<ActiveJob>(undefined)
  const cursor = useRef<{ job: ActiveJob; state: typeof initialState }>(undefined)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const [recoveryError, setRecoveryError] = useState(false)
  const inFlight = useRef(false)
  const receipts = useRef(new Set<string>())
  const started = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const gate = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const latest = useRef<HTMLElement>(null)
  const heading = useId()
  const context = useId()
  const final = reading.shown === spread.positions.length
  const eligible = spread.groupEnds.includes(reading.shown)
  const purpose = job?.purpose ?? (final ? 'final' : 'group')
  const complete = state.status === 'complete'
  const waiting = !!job && ['queued', 'running', 'reconciling'].includes(state.status)

  // 进入页面/reading 变化/完成后重新读取 reading 恢复视图，刷新当前 turn 的未完成任务与进度。
  useEffect(() => {
    let live = true
    api({ kind: 'reading', id: reading.id })
      .then((v) => {
        if (live && v.reading.turn === reading.turn) {
          setRecoveryError(false)
          setRecovery(v)
          if (v.reading.version > reading.version) onAdvance(v.reading)
          const current = v.reading.currentJobId
          if (current) setJob((previous) => (
            previous?.id === current ? previous : { id: current }
          ))
        }
      })
      .catch(() => {
        if (live) setRecoveryError(true)
      })
    return () => { live = false }
  }, [reading.id, reading.turn, complete, reload])

  // 只在当前页面可见时订阅任务事件；隐藏时中止连接，恢复时用 cursor 里的 attempt/sequence 续传。
  useEffect(() => {
    if (!job || !visible) return
    const controller = new AbortController()
    const current = cursor.current?.job === job ? cursor.current.state : initialState
    void watchJob(job.id, controller.signal, next => {
      cursor.current = { job, state: next }
      setState(next)
    }, current)
    return () => controller.abort()
  }, [job, visible, subscription])

  /**
   * 串行处理经 act 触发的操作，导航或已有操作进行时忽略重复触发。
   * 收到 410 时提示兑换体验码，并将错误信息显示在当前页面。
   */
  async function act(fn: () => Promise<void>) {
    if (inFlight.current || navigationBusy) return
    inFlight.current = true
    setBusy(true)
    onBusy?.(true)
    setMessage('')
    try {
      await fn()
    } catch (e) {
      if ((e as { status?: number }).status === 410) setOfferCode(true)
      setMessage(e instanceof Error ? e.message : '连接失败，请重试。')
    } finally {
      inFlight.current = false
      setBusy(false)
      onBusy?.(false)
    }
  }

  const retry =
    pendingReply?.body.readingId === reading.id &&
    pendingReply.body.turn === reading.turn
      ? pendingReply
      : null

  function acceptedJob(id: string, nextPurpose: Purpose, turn = reading.turn) {
    const next = { id, purpose: nextPurpose }
    freshJob.current = next
    rememberJob(turn, next)
    setJob(next)
    setOpened(false)
    setOfferCode(false)
    onStarted?.()
  }

  /**
   * 追问的后半段：先发送已确认的引用摘录，再调用 `/interpretations`。
   * 若入队失败（如 410/429），将命令放回 pendingReply 保留回答与 key，用户兑换后可重试而不丢内容。
   */
  async function admit(saved: ReadingView, command: PendingReply) {
    try {
      if (actor && command.quote) await sendExcerpt(actor, saved, command.quote)
      const accepted = await api(
        { kind: 'interpret', body: command.body },
        undefined,
        command.key,
      )
      setPendingReply(null)
      setQuote(undefined)
      setAnswer('')
      setState(initialState)
      acceptedJob(accepted.jobId, 'follow_up', saved.turn)
      onAdvance({ ...saved, currentJobId: accepted.jobId })
    } catch (e) {
      setPendingReply({
        ...command,
        offerCode: (e as { status?: number }).status === 410,
        error:
          '接话已保存，追问尚未确认。' +
          (e instanceof Error ? e.message : '连接失败。'),
      })
      if ((e as { status?: number }).status === 410) setOfferCode(true)
      onAdvance(saved)
    }
  }

  const interpretations = recovery?.interpretations ?? []
  const savedFinal = interpretations.some((item) => item.purpose === 'final')
  const follow = final && (savedFinal || (complete && purpose === 'final'))
  const completed = interpretations.some(
    (item) => item.shown === reading.shown && item.purpose !== 'follow_up',
  )
  const history = [
    ...interpretations.map((item) => ({
      revision: item.revision ?? 0,
      item,
    })),
    ...(recovery?.answers ?? []).map((reply) => ({
      revision: reply.revision ?? 0,
      reply,
    })),
  ].sort((a, b) => a.revision - b.revision || Number('item' in a) - Number('item' in b))

  /** 获得授权并恢复牌局后，按当前进度发起分组短读或合读。 */
  async function start() {
    if (!aiAvailable || !consent || !recovery || completed || job || !eligible) return
    const nextPurpose = final ? 'final' : 'group'
    if (actor && quote) await sendExcerpt(actor, reading, quote)
    const accepted = await api({
      kind: 'interpret',
      body: {
        expectedVersion: reading.version,
        readingId: reading.id,
        turn: reading.turn,
        purpose: nextPurpose,
      },
    })
    setQuote(undefined)
    acceptedJob(accepted.jobId, nextPurpose)
  }

  // 在满足可见性、授权和牌局进度等条件后，每次挂载最多自动发起一次解读。
  useEffect(() => {
    if (
      aiAvailable && auto && visible && recovery && !completed && consent && !job &&
      !started.current && !navigationBusy && eligible
    ) {
      started.current = true
      void act(start)
    }
  }, [aiAvailable, auto, visible, consent, job, recovery, completed, eligible, navigationBusy])

  /** 把当前回答/更正先保存为 turn（stay 或 next）；返回服务端确认后的最新 reading 版本。 */
  async function saveReply(action: 'stay' | 'next') {
    return (await api({
      kind: 'turn',
      id: reading.id,
      body: {
        turn: reading.turn,
        action,
        answer,
        replyTo: reading.turn,
        save,
        ...(corrects && { corrects }),
      },
    })).reading
  }

  /**
   * 发送追问：若当前回答已由上一轮保存过就复用，否则先 saveReply('stay')。
   * 顺序很重要——先落回答，再入队解读，额度不足时回答仍能保留。
   */
  async function ask() {
    const prior = recovery?.answers.at(-1)
    const saved = prior?.revision === recovery?.reading.version &&
      prior?.answer === answer && (prior.corrects ?? '') === corrects
      ? recovery!.reading
      : await saveReply('stay')
    const parent = complete ? job?.id : interpretations.at(-1)?.id
    await admit(saved, {
      key: crypto.randomUUID(),
      error: '',
      ...(quote && { quote }),
      body: {
        readingId: saved.id,
        expectedVersion: saved.version,
        turn: saved.turn,
        purpose: 'follow_up',
        answer,
        ...(parent && { parentJobId: parent }),
        ...(corrects && { corrects }),
      },
    })
  }

  /** 取本组（上次分组边界之后）或整副已翻开的牌名，作为解读标题上下文。 */
  function cardContext(shown: number, mode: Purpose) {
    const previous = spread.groupEnds.filter((n) => n < shown).at(-1) ?? 0
    return reading.cards.slice(mode === 'group' ? previous : 0, shown)
      .map((card) => card.name).join('、')
  }

  const jobVisible = !!job && !!state.text && (waiting || complete)
  const jumpToWaiting = waiting && !jobVisible
  const latestInterpretation = interpretations.at(-1)
  const latestJob = jumpToWaiting ? undefined : jobVisible ? job.id : latestInterpretation?.id
  const latestIsSynthesis = spread.positions.length > 1 &&
    (jobVisible ? purpose : latestInterpretation?.purpose) === 'final'
  const chapter = (id: string, label: string, cards: string, body: React.ReactNode, date?: string) => (
    <article className="reader-chapter" aria-label={label} tabIndex={-1}
      ref={id === latestJob ? latest : undefined}>
      <div className="reader-byline">
        <strong>{label}</strong>
        <span>{cards}</span>
        {date && <time dateTime={date}>{date}</time>}
      </div>
      {body}
    </article>
  )
  const delivered = jobVisible && (
    <DeliveredText
      key={job.id + ':' + state.attempt}
      state={state}
      visible={visible}
      paced={waiting && visible && job === freshJob.current && !interpretations.some(item => item.id === job.id)}
      receipts={receipts.current}
    />
  )
  const labelFor = (mode: Purpose) => mode === 'final' && spread.positions.length > 1
    ? '解牌人 · 合读' : '解牌人'

  const canRedeem = offerCode || !!retry?.offerCode
  const disclosure = canRedeem || (opened && !job && !interpretations.length)
  const ready = (opened || consent || !!job || !!history.length || !!retry)
  const allowCompose = aiAvailable && ready && !retry && (!final || follow)
  const locked = busy || navigationBusy
  const draft = !!answer.trim()
  const needConsent = opened
  const showGate = !ready
  const startLabel = final ? (spread.positions.length === 1 ? '开始解读' : '开始合读') : '开始本组解读'

  function pause() {
    setOpened(false)
    setOfferCode(false)
    onConsent(false)
    requestAnimationFrame(() => trigger.current?.focus())
  }

  useEffect(() => {
    if (opened && !consent) gate.current?.focus()
  }, [opened, consent])

  useEffect(() => {
    if (corrects) input.current?.focus()
  }, [corrects])

  return (
    <section className={'reading-panel ' + (showGate ? 'reader-closed' : 'reader-open')} aria-label="AI 解读">
      {!aiAvailable && <p className="reader-fine">AI 解读暂未开放，可继续查看牌面和线索。</p>}
      {showGate ? aiAvailable && (
        <button className="quiet reader-entry" ref={trigger} onClick={() => setOpened(true)} aria-expanded={false}>
          听 AI 解牌
        </button>
      ) : (
        <div className="reader-heading">
          <h2 id={heading}>听解牌</h2>
          {aiAvailable && (opened || consent ? (
            <button className="quiet reader-secondary" disabled={locked} onClick={pause}>
              {opened ? '暂不解读' : '暂停 AI 解读'}
            </button>
          ) : (
            <button className="quiet reader-secondary" ref={trigger} onClick={() => setOpened(true)}>
              {job || interpretations.length ? '继续 AI 解读' : '听 AI 解牌'}
            </button>
          ))}
        </div>
      )}
      {recoveryError && (
        <div className="reader-feedback" role="alert">
          <p>暂时无法读取本局记录。</p>
          <button className="quiet" onClick={() => setReload((n) => n + 1)}>重新读取本局记录</button>
        </div>
      )}
      {aiAvailable && (disclosure || needConsent) && (
        <div className="reader-disclosure" ref={gate} tabIndex={-1}>
          {needConsent && (
            <>
              <p id={context}>解牌会将本局问题、已翻开的牌面与已发送的接话交给 AI。{!final && '首次解牌开始后，继续翻到一组末张时也会解读。'}</p>
              <label className="reader-consent">
                <input type="checkbox" checked={consent} disabled={locked}
                  onChange={(e) => onConsent(e.target.checked)} aria-describedby={context} />
                同意发送给 AI
              </label>
            </>
          )}
          {eligible && !completed && !job && (
            <button className="reader-button" disabled={!consent || locked || !recovery} onClick={() => act(start)}>
              {startLabel}
            </button>
          )}
          {disclosure && <Redeem key={String(canRedeem)} offered={canRedeem} />}
        </div>
      )}
      {aiAvailable && !disclosure && !needConsent && consent && eligible && !completed && !job && (
        <button className="reader-button" disabled={locked || !recovery}
          onClick={() => act(start)}>{startLabel}</button>
      )}

      {(latestJob || jumpToWaiting) && (history.length > 1 || (history.length > 0 && waiting)) && (
        <button className="quiet reader-jump" onClick={() => {
          latest.current?.focus({ preventScroll: true })
          latest.current?.scrollIntoView({ block: 'start' })
        }}>
          {jumpToWaiting ? '查看本轮进度' : latestIsSynthesis ? '跳到合读' : '跳到最新解读'}
        </button>
      )}
      {ready && (history.length || jobVisible) ? (
        <div className="reader-transcript" role="log" aria-labelledby={heading}>
          {history.map((entry) => {
            if ('reply' in entry) return (
              <p className="reader-quote" key={'answer-' + entry.revision + '-' + entry.reply.turn}>
                <strong>你说：</strong>{entry.reply.answer}
              </p>
            )
            const item = entry.item
            return (
              <React.Fragment key={item.id}>
                {chapter(item.id, labelFor(item.purpose), cardContext(item.shown, item.purpose),
                  item.id === job?.id && delivered ? delivered : <SavedText text={item.completed.text} />,
                  item.completed.generatedAt)}
                {!showGate && (!final || follow) && (
                  <button className="quiet reader-correct" aria-pressed={corrects === item.id}
                    onClick={() => setCorrects((current) => current === item.id ? '' : item.id)}>
                    {corrects === item.id ? '取消更正' : '更正这段解读'}
                  </button>
                )}
              </React.Fragment>
            )
          })}
          {jobVisible && !interpretations.some((i) => i.id === job.id) && (
            chapter(job.id, labelFor(purpose), cardContext(reading.shown, purpose), delivered)
          )}
        </div>
      ) : null}

      {waiting && (
        <div className="reader-waiting" role="status" tabIndex={-1}
          ref={(node) => { if (jumpToWaiting) latest.current = node }}>
          <span className="reader-lantern" aria-hidden="true" />
          <p>{state.status === 'reconciling' ? '正在核对本次解读状态。'
            : jobVisible ? '解牌人还在读这桌牌…'
            : purpose === 'follow_up' ? '正在回应你的接话…'
            : '正在解读：' + cardContext(reading.shown, purpose)}</p>
        </div>
      )}
      {job && state.status === 'cancelled' && <p className="reader-feedback" role="status">本轮解读已结束。</p>}
      {aiAvailable && job && ['failed', 'timed_out'].includes(state.status) && (
        <div className="reader-feedback">
          <p role="status">{state.status === 'timed_out' ? '这次等待超时了。' : '本轮解读暂时中断。'}</p>
          <button className="reader-button" disabled={!consent || locked} onClick={() => {
            if (!consent) return
            void act(async () => {
              const v = await api({ kind: 'retry', id: job.id, body: {} })
              acceptedJob(v.jobId, purpose)
              setState(initialState)
              setSubscription((n) => n + 1)
            })
          }}>原局重试</button>
        </div>
      )}

      {aiAvailable && retry && (
        <div className="reader-feedback">
          <p role="alert">{retry.error}</p>
          <button className="reader-button" disabled={!consent || locked}
            onClick={() => act(() => admit(reading, retry))}>重试追问</button>
        </div>
      )}
      {allowCompose && (
        <div className="reader-compose">
          <label>
            <span className="screen-reader">接话</span>
            <textarea ref={input} value={answer} maxLength={2000} rows={2}
              placeholder={corrects ? '想更正哪一点？' : final ? '还有什么想问？' : '想接一句？也可以安静翻牌。'}
              onChange={(e) => setAnswer(e.target.value)} />
          </label>
          {corrects && <p className="reader-fine">这句话会作为对所选解读的更正。</p>}
          {draft && (
            <>
              <p className="reader-fine">请解牌人回应会使用一次追问额度。</p>
              <div className="reader-controls">
                <button className="reader-button" disabled={!consent || locked || !recovery} onClick={() => act(ask)}>
                  {final ? '提交追问' : '请解牌人接一句'}
                </button>
                {!final && (
                  <button className="quiet" disabled={locked} onClick={() => act(async () => onAdvance(await saveReply('next')))}>
                    接话并翻下一张
                  </button>
                )}
                {!final && !consent && (
                  <button className="quiet" disabled={locked} onClick={() => act(async () => onAdvance(await saveReply('stay')))}>
                    停留接话
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {aiAvailable && actor && save && consent && !locked && !retry && <div className="ferry-reader-privacy">
        <QuotePicker key={job?.id ?? reading.turn} actor={actor} reading={reading} onQuote={setQuote} />
        <LocalMemoryNotice actor={actor} target={memoryTarget} topic={answer || reading.question || ''} visible={visible && !memoryPaused} />
        <button className="quiet" disabled={memoryPaused} onClick={() => act(async () => {
          await pauseLocalMemory(actor, memoryTarget)
          if (actor.kind === 'account') await request('memories/pause', { method: 'POST', body: memoryTarget })
          setMemoryPaused(true)
        })}>{memoryPaused ? '本局已暂停记忆' : '本局暂停记忆'}</button>
      </div>}
      {message && <p className="reader-feedback" role="alert">{message}</p>}
    </section>
  )
}
