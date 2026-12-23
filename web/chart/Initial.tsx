/**
 * 八字初读与追问。
 *
 * 展示命盘中已有的解读和当前任务的流式分段，提供追问、失败重试及兑换入口。
 */

import { useEffect, useMemo, useState } from 'react'
import type { ChartView, CompletedText } from '../../contracts/models.js'
import { InitialReading, TextVersion } from './Reading.js'
import { Redeem } from '../access/Redeem.js'
import type { ReaderState } from '../table/stream.js'
import { usePacedText } from '../reader/pace.js'

function Stream({ sections, followUp, paced }: { sections: ReaderState['sections']; followUp: boolean; paced: boolean }) {
  const parts = useMemo(() => sections.map(section => {
    const part = followUp ? null : section.text.match(/^\s*【(命盘|回望|当下|往后|提醒)】([\s\S]*)$/)
    return {
      key: section.attempt + ':' + section.sequence,
      label: part?.[1],
      text: (part?.[2] ?? section.text).trim(),
    }
  }), [sections, followUp])
  const source = useMemo(() => parts.map(part => part.text), [parts])
  const { texts, canReveal, reveal } = usePacedText(source, paced)
  return <section className="chart-stream chart-reading-sections" aria-label={followUp ? '正在生成的追问回复' : '正在生成的初读'}>
    {parts.map((part, index) => texts[index]?.trim() && <div className="chart-reading-section" key={part.key}>
      {part.label && <h3>{part.label}</h3>}
      <div className="chart-prose chart-stream-text">{texts[index]}</div>
    </div>)}
    {canReveal && <button type="button" className="quiet reader-secondary reader-reveal" onClick={reveal}>直接显示</button>}
  </section>
}

function Text({ result }: { result: CompletedText }) {
  return <>
    <p className="chart-muted">解读于 {result.generatedAt}</p>
    <div className="chart-prose">{result.text}</div>
    <TextVersion result={result} />
  </>
}

export function Initial({ chart, reader, purpose, paceJob, busy, needsCode, available, request, retry, balance, onRedeemed }: {
  chart: ChartView
  reader: ReaderState | undefined
  purpose: 'initial' | 'follow_up'
  paceJob: boolean
  balance: { remaining: number; followUpRemaining: number } | null
  onRedeemed: () => void
  busy: boolean
  needsCode: boolean
  available: boolean
  request: (answer?: string) => Promise<boolean>
  retry: () => void
}) {
  const [answer, setAnswer] = useState('')
  const [submittedAnswer, setSubmittedAnswer] = useState('')
  const canFollowUp = [chart.initial, ...chart.followUps].some(entry => entry?.sourceJobId)
  const status = reader?.status
  useEffect(() => {
    if (!status) setSubmittedAnswer('')
  }, [status])
  const retryable = status === 'failed'
  const terminal = retryable || status === 'timed_out' || status === 'cancelled'
  const working = busy || Boolean(status && !terminal)
  const followUp = purpose === 'follow_up'
  const name = followUp ? '追问' : '初读'
  const sections = !terminal ? reader?.sections : undefined
  const waitingForChart = status === 'complete' && !sections?.length
  const jobLabel = status === 'queued' ? name + '任务已接收，正在等待。'
    : status === 'running' ? '正在生成' + name + '。'
    : status === 'reconciling' ? '正在核对这次' + name + '的结果。'
    : status === 'failed' ? (followUp ? '这次追问未能完成，未扣追问次数。' : '这次初读未能完成。')
    : status === 'timed_out' ? '暂未确认这次' + name + '的结果，请刷新后查看进度。'
    : waitingForChart ? '正在取回已完成的' + name + '。' : ''

  return <section className="chart-paper chart-initial" aria-labelledby="chart-initial-heading">
    <div className="chart-section-line"><h2 id="chart-initial-heading">初读</h2>{!chart.initial && !sections?.length && <span>尚未解读</span>}</div>
    {chart.initial ? <InitialReading chart={chart} result={chart.initial} /> : !sections?.length && <p className="chart-muted">初读只依据这张盘的排盘结果。完整解读会使用 1 次基础解读额度。</p>}
    {chart.followUps.length > 0 && <section className="chart-followups"><h3>后续对话</h3>
      {chart.followUps.map((result, index) => <article key={result.sourceJobId ?? index}>
        {result.followUp && <blockquote>{result.followUp.question}</blockquote>}
        <Text result={result} />
      </article>)}
    </section>}
    {followUp && status && status !== 'complete' && submittedAnswer && <blockquote className="chart-stream-question">{submittedAnswer}</blockquote>}
    {sections && sections.length > 0 && <Stream key={reader?.attempt} sections={sections} followUp={followUp} paced={paceJob && status !== 'complete'} />}
    {jobLabel && <p className="chart-message" role="status">{jobLabel}</p>}
    {balance && <p className="chart-muted">基础解读还剩 {balance.remaining} 次 · 追问还剩 {balance.followUpRemaining} 次</p>}
    {!available && <p className="chart-muted">AI 解读暂未开放。已保存的解读仍可回看。</p>}
    {available && retryable && <button type="button" className="quiet" disabled={busy} onClick={retry}>重试本次{name}</button>}
    {available && !chart.initial && !terminal && <button type="button" className="primary" disabled={working} onClick={() => void request()}>听完整初读</button>}
    {available && chart.initial && canFollowUp && !terminal && <form className="chart-follow-form" onSubmit={async e => {
      e.preventDefault()
      const question = answer.trim()
      if (question && await request(question)) {
        setSubmittedAnswer(question)
        setAnswer('')
      }
    }}>
      <label>再聊一句<textarea placeholder="想追问依据，或说说哪里对不上？" value={answer} maxLength={2000} disabled={working} onChange={e => setAnswer(e.target.value)} /></label>
      <p className="chart-muted">收到完整回复后使用 1 次追问额度。回答会按日期追加在初读之后。</p>
      <button className="primary" disabled={working || !answer.trim()}>发送追问</button>
    </form>}
    {available && <Redeem key={String(needsCode)} offered={needsCode} onRedeemed={onRedeemed} />}
  </section>
}
