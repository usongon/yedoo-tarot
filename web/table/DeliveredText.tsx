/**
 * 解读分段/已保存文本的渲染。
 *
 * 将分段匹配到解读正文，控制逐步显示，并在关联内容进入视口后确认记忆使用事件。
 */

import React, { useEffect, useMemo, useRef } from 'react'
import type { JobView } from '../../contracts/models.js'
import type { ReaderState } from './stream.js'
import { textSpans, usePacedText } from '../reader/pace.js'

// A completed job can move from the stream into the saved history while an ACK is pending.
const retryVisibleReceipts = new WeakMap<Set<string>, () => void>()

type Part = {
  key: string
  text: string
  ids?: string[] | undefined
  target?: JobView['ackTarget']
}

function displayedParts(state: ReaderState) {
  const parts: Part[] = []
  let position = 0
  for (const section of state.sections) {
    const start = state.text.indexOf(section.text, position)
    if (start < 0) continue
    if (start > position)
      parts.push({
        key: 'gap' + position,
        text: state.text.slice(position, start),
      })
    parts.push({
      key: section.attempt + ':' + section.sequence,
      text: section.text,
      ids: section.eventIds,
      target: section.ackTarget,
    })
    position = start + section.text.length
  }
  if (position < state.text.length)
    parts.push({ key: 'tail' + position, text: state.text.slice(position) })
  return parts.filter((part) => part.text.trim())
}

/**
 * 保留分段与记忆事件的对应关系。整段内容都曾进入视口后才提交该段的展示确认。
 * 任务创建和事件流订阅由 Reading 负责。
 */
export function DeliveredText({
  state,
  visible,
  paced,
  receipts,
}: {
  state: ReaderState
  visible: boolean
  paced: boolean
  receipts: Set<string>
}) {
  const root = useRef<HTMLDivElement>(null)
  const seen = useRef(new WeakSet<Element>())
  const parts = useMemo(() => displayedParts(state), [state])
  const source = useMemo(() => parts.map(part => part.text), [parts])
  const { texts, canReveal, reveal } = usePacedText(source, paced)
  const rendered = useMemo(() => parts.map((part, i) => ({ part, text: texts[i] ?? '' }))
    .filter(({ text }) => text.trim()), [parts, texts])
  useEffect(() => {
    if (!root.current || !visible) return
    const groups = Array.from(root.current.children)
    const intersecting = new Set<Element>()
    let active = true
    let retry: ReturnType<typeof setTimeout> | undefined
    function ack(ids: string[] | undefined, target: JobView['ackTarget']) {
      if (!target) return
      for (const id of ids ?? []) {
        const key = JSON.stringify([target, id])
        if (receipts.has(key)) continue
        receipts.add(key)
        void fetch(
          '/api/v1/memories/events/' + encodeURIComponent(id) + '/ack',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(target),
          },
        )
          .then((res) => {
            if (!res.ok) throw Error()
          })
          .catch(() => {
            receipts.delete(key)
            retryVisibleReceipts.get(receipts)?.()
          })
      }
    }
    function inspect() {
      if (
        !active ||
        document.visibilityState !== 'visible' ||
        !root.current?.isConnected
      )
        return
      for (const node of intersecting) {
        const rect = node.getBoundingClientRect()
        if (
          rect.width &&
          rect.height &&
          rect.top >= 0 &&
          rect.bottom <= innerHeight &&
          rect.left >= 0 &&
          rect.right <= innerWidth
        )
          seen.current.add(node)
      }
      const all = groups.map((group, i) => {
        const item = rendered[i]
        const covered = !!item && item.text === item.part.text && Array.from(group.children)
          .every(node => seen.current.has(node))
        if (covered) ack(item.part.ids, item.part.target)
        return covered
      })
      if (all.length && all.length === parts.length && all.every(Boolean)) ack(state.eventIds, state.ackTarget)
    }
    const scheduleRetry = () => {
      clearTimeout(retry)
      retry = setTimeout(inspect, 1500)
    }
    retryVisibleReceipts.set(receipts, scheduleRetry)
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.intersectionRatio >= 0.999) intersecting.add(entry.target)
          else intersecting.delete(entry.target)
        }
        inspect()
      },
      { threshold: [0, 0.999, 1] },
    )
    for (const group of groups)
      for (const node of group.children) observer.observe(node)
    document.addEventListener('visibilitychange', inspect)
    return () => {
      if (retryVisibleReceipts.get(receipts) === scheduleRetry)
        retryVisibleReceipts.delete(receipts)
      active = false
      clearTimeout(retry)
      observer.disconnect()
      document.removeEventListener('visibilitychange', inspect)
    }
  }, [state, rendered, parts.length, visible, receipts])
  return <>
    <div ref={root} className="reader-passage">
      {rendered.map(({ part, text }) => (
        <p key={part.key} style={{ whiteSpace: 'pre-wrap' }}>
          {textSpans(text).map((chunk, i) => <span key={i + chunk}>{chunk}</span>)}
        </p>
      ))}
    </div>
    {canReveal && <button type="button" className="quiet reader-secondary reader-reveal" onClick={reveal}>直接显示</button>}
  </>
}

/** 渲染已保存的历史文本，不参与流式节奏与实时 ACK。 */
export function SavedText({ text }: { text: string }) {
  return (
    <div className="reader-passage">
      {text.split(/\r?\n/).filter((line) => line.trim()).map((line, i) => (
        <p key={i}>{line}</p>
      ))}
    </div>
  )
}
