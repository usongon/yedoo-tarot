/**
 * 解读事件流客户端。
 *
 * 把 `attempt:sequence` 事件归并为 ReaderState；优先用 fetch SSE，连续失败后回退轮询 `/jobs/:id`。
 */

import type { JobEvent, JobView } from '../../contracts/models.js'
/** 阅读器对一段任务事件流的归并状态；attempt/sequence 用于丢弃重复或旧尝试事件。 */
export type ReaderState = {
  sections: Extract<JobEvent, { type: 'section' }>[]
  attempt: number
  sequence: number
  status: JobView['status']
  text: string
  eventIds?: string[] | undefined
  ackTarget?: JobView['ackTarget']
}
/** 新订阅/新 attempt 的初始状态；status 先乐观置为 queued，等待服务端事件确认。 */
export const initialState: ReaderState = {
  sections: [],
  attempt: 0,
  sequence: 0,
  status: 'queued',
  text: '',
}
/**
 * 纯函数归并单个 JobEvent。
 *
 * 新 attempt 会重置旧 attempt 的 sections/text；同 attempt 只接受更大的 sequence。
 * complete 事件同时写入终态文本、可见事件 ID 与 ackTarget，供后续保存/确认使用。
 */
export function reduceEvent(state: ReaderState, event: JobEvent): ReaderState {
  if (
    event.attempt < state.attempt ||
    (event.attempt === state.attempt && event.sequence <= state.sequence)
  )
    return state
  const base = {
    ...(event.attempt === state.attempt ? state : initialState),
    attempt: event.attempt,
    sequence: event.sequence,
  }
  switch (event.type) {
    case 'status':
      return { ...base, status: event.status }
    case 'error':
      return { ...base, status: 'failed' }
    case 'complete':
      return {
        ...base,
        status: 'complete',
        text: event.result.text,
        eventIds: event.eventIds,
        ackTarget: event.ackTarget,
      }
    case 'section':
      return {
        ...base,
        text: [base.text, event.text].filter(Boolean).join('\n'),
        sections: [...base.sections, event],
      }
  }
}
/**
 * 最多尝试两次 SSE 连接，有游标时带 Last-Event-ID。仍未结束则改查任务状态。
 *
 * 轮询时遇到 401、404 或 410 会通知页面任务已取消，其他非成功响应通常在 900ms 后重试。
 * 收到终态或取消信号后停止订阅。
 */
export async function watchJob(
  id: string,
  signal: AbortSignal,
  update: (state: ReaderState) => void,
  current = initialState,
) {
  const path = '/api/v1/jobs/' + encodeURIComponent(id)
  let state = current
  const terminal = () =>
    ['complete', 'failed', 'timed_out', 'cancelled'].includes(state.status)
  async function stream() {
    const headers: Record<string, string> = {}
    if (state.sequence)
      headers['Last-Event-ID'] = state.attempt + ':' + state.sequence
    const res = await fetch(path + '/events', { headers, signal })
    if (!res.ok || !res.body) throw new Error()
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    try {
      while (!signal.aborted && !terminal()) {
        const part = await reader.read()
        if (part.done) break
        buffer += part.value
        let end
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const line = buffer
            .slice(0, end)
            .split('\n')
            .find((line) => line.startsWith('data:'))
          buffer = buffer.slice(end + 2)
          if (line) {
            state = reduceEvent(state, JSON.parse(line.slice(5)))
            if (!signal.aborted) update(state)
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  }
  for (let n = 0; n < 2 && !signal.aborted && !terminal(); n++) {
    try {
      await stream()
    } catch {}
  }
  while (!signal.aborted && !terminal()) {
    try {
      const res = await fetch(path, { signal })
      if ([401, 404, 410].includes(res.status)) {
        if (!signal.aborted) update({ ...initialState, status: 'cancelled' })
        return
      }
      if (res.ok) {
        const job: JobView = await res.json()
        if (job.attempt < state.attempt) continue
        if (job.attempt > state.attempt) state = initialState
        state = {
          ...state,
          attempt: job.attempt,
          status: job.status,
          text: job.result?.text ?? state.text,
          eventIds: job.eventIds,
          ackTarget: job.ackTarget,
        }
        if (!signal.aborted) update(state)
      }
    } catch {}
    if (!terminal() && !signal.aborted)
      await new Promise((r) => setTimeout(r, 900))
  }
}
