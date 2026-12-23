/**
 * 八字工作台。
 *
 * 管理排盘、解读、保存、更正和恢复，与牌桌共用 watchJob 订阅任务事件。
 */

import { useEffect, useRef, useState } from 'react'
import type { BirthInput, ChartView, JobInput, JobView } from '../../contracts/models.js'
import type { ChartReceipt, SaveResult, Snapshot } from '../../contracts/history.js'
import type { Static } from '@sinclair/typebox'
import type { PromotionPreviewSchema } from '../../contracts/history.js'
import { api } from '../api.js'
import { confirmGuestChartReceipt, putLocal, readLocal, readStagedGuestChartReceipt, stageGuestChartReceipt } from '../storage/local.js'
import { getAutoSave } from '../storage/preferences.js'
import type { Owner } from '../storage/private.js'
import { initialState, watchJob, type ReaderState } from '../table/stream.js'
import { Chart, pillarLine } from './Chart.js'
import { ChartInput } from './Input.js'
import { Initial } from './Initial.js'
import { ChartShare } from './Share.js'
import { ChartRequestError, chartHash, chartPath, chartRequest, historyPath } from './request.js'
import './chart.css'

type ChartSnapshot = Extract<Snapshot, { kind: 'chart' }>
type WorkingChart = { chart: ChartView; saved: boolean; original?: ChartSnapshot; originalSaved?: boolean }
type Purpose = 'initial' | 'follow_up'
type PendingJob = { id: string; target: string; purpose?: Purpose }
type GrantBalance = { remaining: number; followUpRemaining: number }
type Promotion = Static<typeof PromotionPreviewSchema>
type ResumedChart = { chart: ChartView; notice: string; retryNotice: string | null }
type Mode = 'create' | 'friend' | 'correction'

const scope = (owner: Owner) => `night-ferry.chart:${owner.kind}:${owner.id}`
const jobKey = (owner: Owner, id: string) => scope(owner) + ':job:' + id
const branchKey = (owner: Owner, id: string) => scope(owner) + ':branch:' + id
const savePreferenceKey = (owner: Owner) => scope(owner) + ':auto-save'
const isMissing = (error: unknown) => error instanceof ChartRequestError && [404, 410].includes(error.status)
const snapshot = (chart: ChartView): ChartSnapshot => ({ kind: 'chart', version: chart.version, chart })
const signed = (item: ChartSnapshot): item is ChartReceipt => Boolean(item.receipt)
function sessionItem<T>(key: string): T | undefined {
  try { return JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? undefined }
  catch { return undefined }
}
function remember(key: string, value: unknown) {
  try {
    if (value === undefined) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(value))
  } catch { /* This tab can still display and save the active chart. */ }
}

/** 向服务端确认暂存的游客命盘回执。记录缺失、过期或版本冲突时放弃该候选回执。 */
async function settleGuestReceipt(owner: Owner, id: string) {
  return confirmGuestChartReceipt(owner, id, async receipt => {
    try {
      const result = await chartRequest<SaveResult>(chartPath(id) + '/receipt', { method: 'POST', body: receipt })
      return result.saved ? 'accepted' : 'retry'
    } catch (error) {
      return isMissing(error) || (error instanceof ChartRequestError && error.status === 409) ? 'rejected' : 'retry'
    }
  })
}

/**
 * 打开一个命盘：优先账号历史/本地已保存快照，否则回退到实时 chart 记录。
 * 游客若有待确认的分支回执，会先尝试提交，再读取本地快照。
 */
async function openChart(owner: Owner, id: string, signal?: AbortSignal): Promise<WorkingChart> {
  const options = signal ? { signal } : {}
  if (owner.kind === 'guest') {
    if (await readStagedGuestChartReceipt(owner, id).catch(() => undefined)) await settleGuestReceipt(owner, id)
    const local = await readLocal('chart', id, undefined, owner).catch(() => undefined)
    if (local?.kind === 'chart') return { chart: local.chart, saved: true, original: local, originalSaved: true }
  } else {
    try {
      const item = await chartRequest<Snapshot>(historyPath(id), options)
      if (item.kind === 'chart') return { chart: item.chart, saved: true, original: item, originalSaved: true }
    } catch (error) {
      if (!isMissing(error)) throw error
    }
  }
  const chart = await chartRequest<ChartView>(chartPath(id), options)
  return { chart, saved: false }
}

async function guestChartReceipt(chart: ChartView) {
  // 回执必须绑定同一 chartId/version，避免旧收据被用于新版本。
  const receipt = await chartRequest<ChartReceipt>(historyPath(chart.chartId) + '/receipt')
  if (receipt.chart.chartId !== chart.chartId || receipt.version !== chart.version) throw new ChartRequestError(409)
  return receipt
}

/** 账号按版本保存到服务端，游客向服务端获取命盘回执并写入本地 IndexedDB。 */
async function saveSnapshot(owner: Owner, chart: ChartView) {
  if (owner.kind === 'account') {
    const result = await chartRequest<SaveResult>(historyPath(chart.chartId) + '/save', { method: 'POST', body: { version: chart.version } })
    return result.saved ? snapshot(chart) : undefined
  }
  const receipt = await guestChartReceipt(chart)
  return (await putLocal(receipt, undefined, owner)).saved ? receipt : undefined
}

/**
 * 八字工作台状态机。
 *
 * run 串行处理用户操作。命盘加载、余额刷新和任务订阅各自管理取消信号。
 * 任务订阅复用 watchJob，在完成后重新读取命盘。
 */
function ChartDesk({ owner, recordId, aiAvailable }: { owner: Owner; recordId: string | undefined; aiAvailable: boolean }) {
  const [working, setWorking] = useState<WorkingChart>()
  const [mode, setMode] = useState<Mode>()
  const [loading, setLoading] = useState(true)
  const [reopened, setReopened] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [needsCode, setNeedsCode] = useState(false)
  const [job, setJob] = useState<PendingJob>()
  const freshJob = useRef<PendingJob>(undefined)
  const [reader, setReader] = useState<ReaderState>()
  const [balance, setBalance] = useState<GrantBalance | null>(null)
  const [balanceRevision, setBalanceRevision] = useState(0)
  const [rejectedPurpose, setRejectedPurpose] = useState<Purpose>()
  const status = reader?.status
  const refreshBalance = () => setBalanceRevision(revision => revision + 1)
  const [corrections, setCorrections] = useState<string[]>()
  const [older, setOlder] = useState<ChartView>()
  const [promotion, setPromotion] = useState<Promotion>()
  const [autoSave, setAutoSave] = useState(() => sessionItem<boolean>(savePreferenceKey(owner)) ?? getAutoSave(undefined, owner))
  const gate = useRef(false)
  const command = useRef<{ signature: string; key: string } | undefined>(undefined)
  const heading = useRef<HTMLHeadingElement>(null)
  const activeId = working?.original?.chart.chartId ?? working?.chart.chartId

  // 首次进入/记录变化时加载命盘与上一次未完成任务；AbortSignal 用于切换记录后丢弃旧响应。
  useEffect(() => {
    const controller = new AbortController()
    const id = recordId ?? sessionItem<string>(scope(owner))
    if (!id) {
      setLoading(false)
      return
    }
    openChart(owner, id, controller.signal).then(async value => {
      if (controller.signal.aborted) return
      const pending = sessionItem<PendingJob>(jobKey(owner, id))
      const branch = pending?.target ?? sessionItem<string>(branchKey(owner, id))
      let display = value
      if (branch && branch !== id) {
        try {
          const original = value.original ?? (owner.kind === 'guest' ? snapshot(value.chart) : undefined)
          if (original) {
            display = { ...value, original, originalSaved: value.saved }
            const chart = await chartRequest<ChartView>(chartPath(branch), { signal: controller.signal })
            display = { ...display, chart, saved: false }
          }
        } catch (error) {
          if (controller.signal.aborted) return
          // Keep pending jobs recoverable even if the temporary chart has expired.
          if (isMissing(error)) remember(branchKey(owner, id), undefined)
          else setNotice('暂时无法取回临时解读，请刷新重试。')
        }
      }
      if (controller.signal.aborted) return
      setWorking(display)
      setReopened(value.saved || !!display.original)
      if (pending?.id && pending.target) {
        setReader(initialState)
        setJob(pending)
      }
    }).catch(error => {
      if (controller.signal.aborted) return
      if (isMissing(error)) {
        remember(scope(owner), undefined)
        if (recordId) setError('这份盘面已失效，或当前身份无法查看。')
      } else setError('暂时无法读取盘面，请刷新重试。')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [owner, recordId])

  useEffect(() => {
    if (!activeId || !aiAvailable) return
    const controller = new AbortController()
    void chartRequest<GrantBalance | null>('/grants/balance', { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setBalance(value) })
      .catch(() => { if (!controller.signal.aborted) setBalance(null) })
    return () => controller.abort()
  }, [activeId, aiAvailable, balanceRevision])

  function keyFor(signature: string) {
    if (command.current?.signature !== signature) command.current = { signature, key: crypto.randomUUID() }
    return command.current.key
  }

  async function run<T>(action: () => Promise<T>) {
    if (gate.current) return
    gate.current = true
    setBusy(true)
    setError('')
    setRejectedPurpose(undefined)
    try {
      const result = await action()
      command.current = undefined
      return result
    } catch (failure) {
      const code = failure instanceof ChartRequestError ? failure.status : 0
      if (code && code < 500) command.current = undefined
      setError(code === 409 ? '盘面已有更新，请重新打开查看。'
        : code === 410 ? '这次操作的临时资料或体验额度已失效。'
        : code === 429 ? '当前暂时无法开始解读，请稍后再试。'
        : '操作尚未确认，请重试。')
    } finally {
      setBusy(false)
      gate.current = false
    }
  }

  async function save(chart: ChartView) {
    try {
      const item = await saveSnapshot(owner, chart)
      if (item) {
        setNotice(owner.kind === 'guest' ? '已保存到此浏览器。清除浏览器资料后可能无法找回。' : '已存入账号历史。')
        return item
      }
    } catch { /* The current chart remains available for another attempt. */ }
    setNotice('尚未保存，可以从当前盘面重试。')
    return undefined
  }

  useEffect(() => {
    if (!job || !activeId) return
    const controller = new AbortController()
    let finishing = false
    void watchJob(job.id, controller.signal, value => {
      setReader(value)
      if (value.status === 'failed' || value.status === 'timed_out' || value.status === 'cancelled') refreshBalance()
      if (value.status === 'cancelled') {
        remember(jobKey(owner, activeId), undefined)
        setJob(undefined)
        setReader(undefined)
      }
      if (value.status !== 'complete' || finishing) return
      finishing = true
      refreshBalance()
      void (async () => {
        try {
          const detail = await chartRequest<JobView>('/jobs/' + encodeURIComponent(job.id), { signal: controller.signal })
          const id = detail.chartId ?? job.target
          const completed = await chartRequest<ChartView>(chartPath(id), { signal: controller.signal })
          if (controller.signal.aborted) return
          setWorking(previous => {
            if (previous?.original) return { ...previous, chart: completed, saved: id === activeId && previous.saved }
            return { chart: completed, saved: previous?.saved ?? false }
          })
          setReader({ ...value, sections: [], text: '' })
          if (autoSave && id === activeId) {
            const item = await save(completed)
            if (!controller.signal.aborted && item) setWorking({ chart: completed, saved: true, original: item, originalSaved: true })
          }
          if (controller.signal.aborted) return
          remember(jobKey(owner, activeId), undefined)
          setJob(undefined)
          setReader(undefined)
        } catch {
          if (!controller.signal.aborted) setError('解读已完成，结果暂未取回。刷新可继续读取这次结果。')
        }
      })()
    })
    return () => controller.abort()
  }, [job, activeId, owner, autoSave])

  function markCurrent(id: string) {
    remember(scope(owner), id)
    const hash = chartHash(id)
    if (location.hash !== hash) history.replaceState(null, '', hash)
  }

  async function create(birth: BirthInput) {
    const previous = working?.original?.chart ?? working?.chart
    const corrected = mode === 'correction' && previous
    setBusy(true)
    setError('')
    setRejectedPurpose(undefined)
    try {
      const body = corrected ? { version: corrected.version, birth } : birth
      const path = corrected ? chartPath(corrected.chartId) + '/corrections' : '/charts'
      const result = await chartRequest<ChartView>(path, {
        method: 'POST', body, key: keyFor(path + JSON.stringify(body)),
      })
      command.current = undefined
      setOlder(corrected || undefined)
      setCorrections(undefined)
      setNotice('')
      setPromotion(undefined)
      setNeedsCode(false)
      setJob(undefined)
      setReader(undefined)
      setWorking({ chart: result, saved: false })
      setReopened(false)
      setMode(undefined)
      markCurrent(result.chartId)
      if (autoSave && !corrected) {
        const item = await save(result)
        if (item) setWorking({ chart: result, saved: true, original: item, originalSaved: true })
      }
      heading.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  async function resume(original: ChartSnapshot) {
    const body = owner.kind === 'guest'
      ? signed(original) ? original : await guestChartReceipt(original.chart)
      : {}
    return chartRequest<ResumedChart>(chartPath(original.chart.chartId) + '/resume', { method: 'POST', body })
  }

  function showResumed(response: ResumedChart, original: ChartSnapshot, originalSaved: boolean) {
    setWorking({ chart: response.chart, saved: false, original, originalSaved })
    if (!originalSaved) remember(branchKey(owner, original.chart.chartId), response.chart.chartId)
    setNeedsCode(false)
    setNotice(response.chart.initial && !original.chart.initial
      ? '已找回上次初读。可以先回看，再预览并确认保存更新。'
      : [originalSaved ? response.notice : '本次解读临时保留，可预览后保存到此浏览器', response.retryNotice].filter(Boolean).join('。'))
  }

  async function recoverInitial(original: ChartSnapshot) {
    await run(async () => {
      try {
        const response = await resume(original)
        if (response.chart.initial) {
          showResumed(response, original, working?.originalSaved === true)
          return
        }
        setNotice(response.retryNotice
          ? '未找到上次初读，临时结果已失效。再次解读会使用新额度。'
          : '未找到可找回的初读。')
      } catch (error) {
        if (!isMissing(error)) throw error
        setNotice('未找到可找回的初读，临时结果可能已失效。')
      }
    })
  }

  /**
   * 发起初读或追问前，按需从原盘恢复工作副本。
   * 若已找回初读或需要再次确认，则跳过本次初读请求。
   * 追问需要最近一条带 sourceJobId 的解读作为父任务。
   */
  async function request(answer?: string) {
    if (!working || !aiAvailable || job) return false
    const didStart = await run(async () => {
      let { chart } = working
      let { original } = working
      if (!answer && chart.initial) return false
      if (owner.kind === 'guest' && !original) original = await guestChartReceipt(chart)
      if (original && chart.chartId === original.chart.chartId) {
        const response = await resume(original)
        chart = response.chart
        showResumed(response, original, working.originalSaved === true)
        if (!answer && (chart.initial || response.retryNotice)) return false
      }
      let body: JobInput = { chartId: chart.chartId, expectedVersion: chart.version, purpose: 'initial' }
      if (answer) {
        const parentId = chart.followUps.slice().reverse().find(entry => entry.sourceJobId)?.sourceJobId ?? chart.initial?.sourceJobId
        if (!parentId) return false
        body = { chartId: chart.chartId, expectedVersion: chart.version, purpose: 'follow_up', parentJobId: parentId, answer }
      }
      try {
        const output = await chartRequest<{ jobId: string }>('/interpretations', {
          method: 'POST', body, key: keyFor(JSON.stringify(body)),
        })
        setNeedsCode(false)
        const pending = { id: output.jobId, target: chart.chartId, purpose: body.purpose }
        freshJob.current = pending
        remember(jobKey(owner, activeId!), pending)
        setReader(initialState)
        setJob(pending)
        return true
      } catch (error) {
        handleAdmission(error, body.purpose)
        return false
      }
    })
    return didStart === true
  }

  /** 410 提示兑换，429 标记被拒绝的任务类型，两者都会刷新余额。其他错误交给 run 处理。 */
  function handleAdmission(error: unknown, purpose: Purpose) {
    if (!(error instanceof ChartRequestError)) throw error
    if (error.status === 410) {
      setNeedsCode(true)
      refreshBalance()
      setError('体验额度不可用，兑换后可继续当前盘。')
    } else if (error.status === 429) {
      setRejectedPurpose(purpose)
      setBalance(null)
      refreshBalance()
    } else throw error
  }

  function retry() {
    if (!job || !activeId) return
    void run(async () => {
      try {
        const result = await chartRequest<{ jobId: string }>('/jobs/' + encodeURIComponent(job.id) + '/retry', {
          method: 'POST', body: {}, key: keyFor('retry:' + job.id),
        })
        const pending = { ...job, id: result.jobId }
        freshJob.current = pending
        remember(jobKey(owner, activeId), pending)
        setNeedsCode(false)
        setReader(initialState)
        setJob(pending)
      } catch (error) {
        if (error instanceof ChartRequestError && error.status && error.status < 500) command.current = undefined
        handleAdmission(error, purpose)
      }
    })
  }

  /** 保存前判断是否需要提升：有临时 fork 时先取 promotion preview，原盘则直接写快照。 */
  async function prepareSave() {
    if (!working || job) return
    await run(async () => {
      if (working.original && working.original.chart.chartId !== working.chart.chartId) {
        setPromotion(await chartRequest<Promotion>(historyPath(working.chart.chartId) + '/promotion'))
      } else {
        const item = await save(working.chart)
        if (item) setWorking({ ...working, saved: true, original: item, originalSaved: true })
      }
    })
  }

  /** 确认将临时分支写回原盘。游客先暂存候选回执，待服务端接受后再更新本地记录。 */
  function promote() {
    if (!working || !promotion) return
    void run(async () => {
      const body = { version: promotion.version, confirmation: promotion.confirmation }
      const result = await chartRequest<SaveResult | ChartReceipt>(historyPath(working.chart.chartId) + '/promote', {
        method: 'POST', body, key: keyFor(JSON.stringify(body)),
      })
      if ('receipt' in result) {
        const original = working.original
        if (!working.originalSaved && original && original.chart.chartId === promotion.sourceId
            && original.version === promotion.sourceVersion) {
          const receipt = signed(original) ? original : await guestChartReceipt(original.chart)
          if (!(await putLocal(receipt, undefined, owner)).saved) {
            setNotice('本次更新尚未保存，可再次确认。')
            return
          }
        }
        if (!(await stageGuestChartReceipt(owner, result)).saved ||
            !(await settleGuestReceipt(owner, promotion.sourceId)).saved) {
          setNotice('本次更新尚未保存，可再次确认。')
          return
        }
      } else if (!result.saved) {
        setNotice('本次更新尚未保存，可再次确认。')
        return
      }
      setWorking(await openChart(owner, promotion.sourceId))
      remember(branchKey(owner, promotion.sourceId), undefined)
      setPromotion(undefined)
      setNotice(owner.kind === 'guest' ? '已保存到此浏览器。清除浏览器资料后可能无法找回。' : '已存入账号历史。')
    })
  }

  const editing = mode ?? (!working ? 'create' : undefined)
  const isCopy = Boolean(working?.original && working.original.chart.chartId !== working.chart.chartId)
  const changedCopy = Boolean(isCopy && working && working.chart.version > (working.original?.version ?? 0))
  const blocked = busy || Boolean(job && !['failed', 'timed_out', 'cancelled'].includes(status ?? 'queued'))
  const current = working?.chart
  const original = working?.original
  const purpose = job?.purpose ?? (current?.initial ? 'follow_up' : 'initial')
  const displayedJob = job && [current?.initial, ...(current?.followUps ?? [])]
    .some(item => item?.sourceJobId === job.id)
  const displayedReader = reader && displayedJob ? { ...reader, sections: [] } : reader
  const rejection = rejectedPurpose === 'follow_up'
    ? balance?.followUpRemaining === 0 ? '追问次数已用完。' : '暂时无法开始追问，请稍后再试。'
    : balance?.remaining === 0 ? '基础解读次数已用完。' : '暂时无法开始初读，请稍后再试。'
  const canRecover = reopened && original && !isCopy && !original.chart.initial && !job
    && (owner.kind === 'account' || signed(original) || working?.originalSaved === false)

  return <section className="chart-desk">
    <header className="chart-hero">
      <div>
        <h1 ref={heading} tabIndex={-1}>{editing === 'friend' ? '为朋友排一盘' : editing === 'correction' ? '更正八字' : '八字排盘'}</h1>
        <p>{current && !editing ? '看四柱，读盘面，再聊你在意的地方。' : '从出生的年月日时，排出四柱。'}</p>
      </div>
      {current && !editing && <button type="button" className="quiet chart-new" disabled={blocked} onClick={() => setMode('friend')}>给朋友再排一盘</button>}
    </header>
    {loading && <p className="chart-message" role="status">正在读取盘面…</p>}
    {(error || rejectedPurpose) && <p className="chart-message" role="alert">{error || rejection}</p>}
    {!loading && editing && <div className="chart-entry">
      <ChartInput key={editing} mode={editing} busy={busy} onSubmit={create} {...(current && { onCancel: () => setMode(undefined) })} />
      {!current && <aside className="chart-entry-aside">
        <div className="chart-orbit" aria-hidden="true"><i /><i /><i /><b>四柱</b></div>
        <p>看盘无需体验码。需要完整初读时，可在原盘兑换。</p>
        <p>公历日期范围为 1901 年至今天。节气交界保留候选，资料不足时留出未知项。</p>
      </aside>}
    </div>}
    {!loading && current && !editing && <>
      <Chart chart={current} />
      {older && <section className="chart-paper chart-comparison">
        <h2>更正前后</h2>
        <p>原盘　{older.results.map(pillarLine).join(' / ')}</p>
        <p>新盘　{current.results.map(pillarLine).join(' / ')}</p>
        <p className="chart-muted">更正只生成新版，原盘和初读原文仍保留。</p>
      </section>}
      <div className="chart-record-actions">
        {!isCopy && <button className="quiet" type="button" disabled={blocked} onClick={() => setMode('correction')}>更正出生资料</button>}
        {current.sourceId && <a href={chartHash(current.sourceId)}>查看原盘</a>}
        {!isCopy && <button className="quiet" type="button" disabled={blocked} onClick={() => void run(async () =>
          setCorrections(await chartRequest<string[]>(chartPath(current.chartId) + '/corrections')))}>查看更正记录</button>}
        {corrections?.map((id, i) => <a href={chartHash(id)} key={id}>更正版 {i + 1}</a>)}
        {corrections?.length === 0 && <span className="chart-muted">暂无更正记录</span>}
        {isCopy && <button type="button" className="quiet" disabled={blocked} onClick={() => {
          if (working.original) setWorking({ ...working, chart: working.original.chart, saved: working.originalSaved === true })
          setReopened(true)
          if (activeId) {
            remember(branchKey(owner, activeId), undefined)
            remember(jobKey(owner, activeId), undefined)
          }
          setJob(undefined); setReader(undefined); setPromotion(undefined); setNotice('')
          setError(''); setRejectedPurpose(undefined); setNeedsCode(false)
        }}>{working.originalSaved ? '返回已保存的盘' : '返回原盘'}</button>}
      </div>
      <Initial key={'initial-' + activeId} chart={current} reader={displayedReader} purpose={purpose} paceJob={!!job && job === freshJob.current} busy={busy} available={aiAvailable} needsCode={needsCode} request={request} retry={retry} balance={balance} onRedeemed={refreshBalance} />
      {canRecover && <section className="chart-paper chart-save" aria-labelledby="chart-recovery-heading">
        <div><h2 id="chart-recovery-heading">上次解读</h2>
          <p className="chart-muted">未保存的初读临时保留 24 小时。找回只读取已有结果，无需重新调用 AI，也不会扣次。</p>
        </div>
        <button className="quiet" type="button" disabled={blocked} onClick={() => void recoverInitial(original)}>找回上次初读</button>
      </section>}
      <section className="chart-paper chart-save">
        <div><h2>保存盘面</h2>
          <p className="chart-muted" role="status">{notice || (working.saved ? '当前显示已保存的盘面。' :
            owner.kind === 'guest' ? '保存后可在此浏览器的历史中回看。' : '保存后可在同账号的历史中回看。')}</p>
        </div>
        {!isCopy && !older && <label><input type="checkbox" checked={autoSave} onChange={e => {
          setAutoSave(e.target.checked)
          remember(savePreferenceKey(owner), e.target.checked)
        }} /> 本页自动保存新盘</label>}
        {(!working.saved && !isCopy || changedCopy) &&
          <button className="quiet" type="button" disabled={blocked || !!job || !!promotion} onClick={() => void prepareSave()}>{isCopy ? '预览要保存的更新' : older ? '确认保存新版' : '保存到历史'}</button>}
        {promotion && <div className="chart-promotion">
          <p>{working.originalSaved ? '确认将这次完成的解读追加到原记录。' : '确认将盘面和本次完成的解读保存到此浏览器。'}</p>
          <button type="button" className="primary" disabled={busy} onClick={promote}>确认保存更新</button>
          <button type="button" className="quiet" disabled={busy} onClick={() => setPromotion(undefined)}>取消</button>
        </div>}
      </section>
      <ChartShare key={'share-' + current.chartId} chart={current} />
    </>}
  </section>
}

function hashRecord() {
  const id = location.hash.match(/^#bazi\/([^/]+)$/)?.[1]
  try { return id ? decodeURIComponent(id) : undefined } catch { return undefined }
}

export default function ChartApp({ owner, recordId, aiAvailable = true }: {
  owner?: Owner
  recordId?: string
  aiAvailable?: boolean
}) {
  const [identity, setIdentity] = useState<Owner>()
  const [unavailable, setUnavailable] = useState(false)
  const [route, setRoute] = useState(() => ({ id: hashRecord(), revision: 0 }))
  useEffect(() => {
    const sync = () => setRoute(previous => ({ id: hashRecord(), revision: previous.revision + 1 }))
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])
  useEffect(() => {
    if (owner) return
    let active = true
    api({ kind: 'identity' }).then(value => { if (active) setIdentity(value) })
      .catch(error => {
        if (!active) return
        if ((error as { status?: number }).status !== 401) { setUnavailable(true); return }
        api({ kind: 'guest' }).then(value => { if (active) setIdentity(value) })
          .catch(() => { if (active) setUnavailable(true) })
      })
    return () => { active = false }
  }, [owner])
  const currentOwner = owner ?? identity
  const id = recordId ?? route.id
  if (!currentOwner) return <section className="chart-desk"><h1>八字排盘</h1><p role="status">{unavailable ? '暂时无法打开，请刷新重试。' : '正在打开排盘…'}</p></section>
  return <ChartDesk key={scope(currentOwner) + ':' + (id ?? '') + ':' + route.revision} owner={currentOwner} recordId={id} aiAvailable={aiAvailable} />
}
