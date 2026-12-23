/**
 * 牌堆/选牌交互组件。
 *
 * 负责牌堆滚动、交互选牌与洗牌动画。牌序和牌面由服务端确定。
 */

import React, { useId, useLayoutEffect, useRef, useState } from 'react'

type ShufflePhase = 'gather' | 'interleave' | 'redeal' | 'restore'
type PacketCard = { x: number; y: number }
const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))
const cardLabel = (i: number) => `选择第 ${i + 1} 张`

function openingCard(sessionId: string, length: number) {
  let hash = 2166136261
  for (const char of sessionId) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  const margin = Math.floor(length / 6)
  return margin + ((hash >>> 0) % Math.max(1, length - 2 * margin))
}

/**
 * 洗牌/选牌交互层。
 *
 * 组件维护用户选择的顺序。重洗时通过 onShuffle 请求新牌堆，
 * 翻牌时通过 onReveal 传出选择标识、是否自动补齐以及是否直接合读。
 */
export function Picker({
  sessionId,
  ids,
  count,
  onReveal,
  onShuffle,
  onShuffleBusy,
  busy,
  expired,
}: {
  sessionId: string
  ids: string[]
  count: number
  onReveal: (ids: string[], fill: boolean, direct: boolean) => void
  onShuffle: () => Promise<void | 'expired'>
  onShuffleBusy: (busy: boolean) => void
  busy: boolean
  expired: boolean
}) {
  const [chosen, setChosen] = useState<string[]>([])
  const [fill, setFill] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [shufflePhase, setShufflePhase] = useState<ShufflePhase>()
  const [shuffleFailed, setShuffleFailed] = useState(false)
  const [shuffled, setShuffled] = useState(false)
  const [packet, setPacket] = useState<PacketCard[]>([])
  const [visible, setVisible] = useState({ start: 0, end: 0, position: 1 })
  const lastVisible = useRef(visible)
  const [active, setActive] = useState(() => openingCard(sessionId, ids.length))
  const [dragging, setDragging] = useState(false)
  const [touchFirst] = useState(() => window.matchMedia('(pointer: coarse)').matches)
  const hintId = useId()
  const picker = useRef<HTMLFieldSetElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const glideFinished = useRef(false)
  const cards = useRef<(HTMLButtonElement | null)[]>([])
  const shuffleButton = useRef<HTMLButtonElement>(null)
  const confirmButton = useRef<HTMLButtonElement>(null)
  const retryButton = useRef<HTMLButtonElement>(null)
  const shuffling = useRef(false)
  const restoreShuffleFocus = useRef(false)
  const drag = useRef<{ id: number; x: number; left: number; moved: boolean } | null>(null)
  const ignoreClick = useRef(false)

  function updatePosition() {
    const area = viewport.current
    if (!area?.clientWidth) return
    const { scrollLeft: left, scrollWidth, clientWidth } = area
    const max = scrollWidth - clientWidth
    const position = max ? 1 + Math.round((ids.length - 1) * left / max) : 1
    const start = cards.current.findIndex((card) => card && card.offsetLeft + card.offsetWidth > left + 1)
    const after = cards.current.findIndex((card) => card && card.offsetLeft >= left + clientWidth - 1)
    const end = after === -1 ? ids.length : after
    const previous = lastVisible.current
    if (previous.start === start && previous.end === end && previous.position === position) return
    const next = { start, end, position }
    lastVisible.current = next
    setVisible(next)
    if (!area.contains(document.activeElement)) setActive(Math.floor((start + end - 1) / 2))
  }

  useLayoutEffect(() => {
    const area = viewport.current
    if (!area) return
    const start = openingCard(sessionId, ids.length)
    setActive(start)
    setChosen([])
    setFill(false)
    let positioned = false
    const resize = () => {
      const card = cards.current[start]
      if (!positioned && card && area.clientWidth) {
        area.scrollLeft = card.offsetLeft - (area.clientWidth - card.offsetWidth) / 2
        positioned = true
      }
      updatePosition()
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(area)
    return () => observer.disconnect()
  }, [sessionId, ids])

  useLayoutEffect(() => {
    const area = viewport.current
    const surface = stage.current
    const controls = picker.current
    if (!area || !surface || !controls || glideFinished.current || busy || expired || shufflePhase) return

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const canHover = window.matchMedia('(any-hover: hover)')
    const hasMouseOver = () => canHover.matches && surface.matches(':hover')
    if (reducedMotion.matches || hasMouseOver() || controls.contains(document.activeElement)) {
      glideFinished.current = true
      return
    }

    const events = new AbortController()
    const { signal } = events
    let frame: number | undefined
    let lastTime: number | undefined
    let direction = 1
    // The browser can round scrollLeft. Keep the fraction between frames.
    let displayed = area.scrollLeft
    let offset = displayed

    const pause = () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      lastTime = undefined
    }
    const stop = () => {
      glideFinished.current = true
      pause()
      events.abort()
      size.disconnect()
    }
    const glide = (now: number) => {
      frame = undefined
      if (document.hidden || !area.clientWidth) return pause()
      if (lastTime === undefined && hasMouseOver()) return stop()

      const max = area.scrollWidth - area.clientWidth
      if (max <= 0) return pause()
      if (area.scrollLeft !== displayed) offset = area.scrollLeft
      const edgeDistance = Math.min(offset, max - offset)
      const edgeSpeed = Math.sqrt(Math.max(1, Math.min(12, edgeDistance)) / 12)
      const elapsed = Math.min(now - (lastTime ?? now), 50)
      offset = Math.max(0, Math.min(max, offset + direction * 32 * edgeSpeed * elapsed / 1000))
      if (offset === 0 || offset === max) direction = offset === 0 ? 1 : -1
      area.scrollLeft = offset
      displayed = area.scrollLeft
      lastTime = now
      frame = requestAnimationFrame(glide)
    }
    const sync = () => {
      if (document.hidden || !area.clientWidth) pause()
      else if (frame === undefined && !glideFinished.current) frame = requestAnimationFrame(glide)
    }
    const size = new ResizeObserver(sync)
    size.observe(area)
    const stopOnMouse = (event: PointerEvent) => {
      if (event.pointerType === 'mouse') stop()
    }
    surface.addEventListener('pointerenter', stopOnMouse, { signal })
    controls.addEventListener('wheel', stop, { passive: true, signal })
    controls.addEventListener('focusin', stop, { signal })
    controls.addEventListener('input', stop, { capture: true, signal })
    controls.addEventListener('pointerdown', stop, { capture: true, signal })
    controls.addEventListener('click', stop, { capture: true, signal })
    document.addEventListener('visibilitychange', sync, { signal })
    window.addEventListener('pagehide', pause, { signal })
    window.addEventListener('pageshow', sync, { signal })
    reducedMotion.addEventListener('change', stop, { signal })
    sync()
    return stop
  }, [busy, expired, shufflePhase])

  useLayoutEffect(() => {
    if (confirming) confirmButton.current?.focus({ preventScroll: true })
    if (!busy && !confirming && !expired && restoreShuffleFocus.current) {
      restoreShuffleFocus.current = false
      const target = shuffleFailed ? retryButton : shuffleButton
      target.current?.focus({ preventScroll: true })
    }
  }, [busy, confirming, expired, shuffleFailed])

  useLayoutEffect(() => {
    if (expired) {
      setChosen([])
      setFill(false)
      restoreShuffleFocus.current = false
    }
  }, [expired])

  function select(id: string) {
    if (confirming) return
    if (chosen.includes(id)) {
      setChosen(chosen.filter((card) => card !== id))
      setFill(false)
    } else if (!fill && chosen.length < count) setChosen([...chosen, id])
  }

  function navigate(event: React.KeyboardEvent, index: number) {
    let next = index
    switch (event.key) {
      case 'Home': next = 0; break
      case 'End': next = ids.length - 1; break
      case 'ArrowLeft': next = Math.max(0, index - 1); break
      case 'ArrowRight': next = Math.min(ids.length - 1, index + 1); break
      default: return
    }
    event.preventDefault()
    const area = viewport.current
    const card = cards.current[next]
    if (!area || !card) return
    card.focus({ preventScroll: true })
    if (next === 0) area.scrollLeft = 0
    else if (next === ids.length - 1) area.scrollLeft = area.scrollWidth
    else if (card.offsetLeft < area.scrollLeft || card.offsetLeft + card.offsetWidth > area.scrollLeft + area.clientWidth)
      area.scrollLeft = card.offsetLeft - (area.clientWidth - card.offsetWidth) / 2
  }

  function moveDeck(event: React.PointerEvent<HTMLDivElement>) {
    const gesture = drag.current
    if (!gesture || gesture.id !== event.pointerId) return
    const dx = event.clientX - gesture.x
    if (!gesture.moved) {
      if (Math.abs(dx) < 7) return
      gesture.moved = true
      event.currentTarget.setPointerCapture(event.pointerId)
      setDragging(true)
    }
    event.preventDefault()
    event.currentTarget.scrollLeft = gesture.left - dx
  }

  function endDrag(event: React.PointerEvent<HTMLDivElement>) {
    const gesture = drag.current
    if (!gesture || gesture.id !== event.pointerId) return
    ignoreClick.current = gesture.moved
    drag.current = null
    setDragging(false)
  }

  function makePacket() {
    const area = viewport.current
    if (!area) return []
    const bounds = area.getBoundingClientRect()
    return Array.from(area.querySelectorAll<HTMLElement>('.deck-art')).flatMap((art) => {
      const card = art.getBoundingClientRect()
      if (card.right <= bounds.left || card.left >= bounds.right) return []
      return [{
        x: card.left + card.width / 2 - (bounds.left + bounds.width / 2),
        y: card.top - bounds.top,
      }]
    })
  }

  async function shuffle() {
    if (busy || expired || shuffling.current) return
    shuffling.current = true
    restoreShuffleFocus.current = true
    setConfirming(false)
    setShuffleFailed(false)
    setShuffled(false)
    onShuffleBusy(true)
    const motion = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    setPacket(makePacket())
    setShufflePhase('gather')
    const request = onShuffle().then((result) => result ?? 'complete', () => 'failed')
    if (motion) await wait(280)
    const result = await request
    const success = result === 'complete'
    if (motion) {
      if (success) {
        setShufflePhase('interleave')
        await wait(470)
        setPacket(makePacket())
      }
      setShufflePhase(success ? 'redeal' : 'restore')
      await wait(success ? 360 : 230)
    }
    setShuffleFailed(result === 'failed')
    setShuffled(success)
    setShufflePhase(undefined)
    shuffling.current = false
    onShuffleBusy(false)
  }

  return (
    <fieldset ref={picker} className="picker" disabled={busy || !!shufflePhase || expired} aria-busy={busy || !!shufflePhase}>
      <legend>
        已选 <output aria-live="polite">{chosen.length} / {count}</output>
      </legend>
      <div className="pick-summary">
        {chosen.length > 0 && (
          <div className="picked-cards" aria-label="已选牌顺序" role="group">
            {chosen.map((id, i) => (
              <button
                key={id}
                className="quiet picked-card"
                aria-label={`撤回第 ${i + 1} 张所选牌`}
                title={`撤回牌堆第 ${ids.indexOf(id) + 1} 张`}
                disabled={confirming}
                onClick={() => select(id)}
              >
                {i + 1}
              </button>
            ))}
          </div>
        )}
        {expired ? (
          <p className="pick-hint" role="alert">这副牌已失效。点击「收牌」返回，问题和牌阵会保留。</p>
        ) : shuffleFailed && !confirming ? (
          <p className="pick-hint" role="alert">洗牌未完成，仍保留你的选择。</p>
        ) : (
          <p className="pick-hint" id={hintId} aria-live="polite">
            {confirming
              ? '重新洗牌会收回已选的牌。'
              : fill ? `其余 ${count - chosen.length} 张由牌桌补齐。` : (
                <>
                  {touchFirst ? '左右滑动挑牌，轻点选中' : '左右拖动挑牌，点击选中'}
                  <span className="screen-reader">。也可以用左右方向键浏览，按回车键选牌。</span>
                </>
              )}
          </p>
        )}
      </div>
      <div ref={stage} className="deck-stage" data-shuffle={shufflePhase} data-expired={expired || undefined}>
        <div
          className="deck-window"
          role="group"
          aria-label="牌堆"
          aria-describedby={expired || shuffleFailed && !confirming ? undefined : hintId}
          ref={viewport}
          data-dragging={dragging || undefined}
          onScroll={updatePosition}
          onPointerDown={(event) => {
            ignoreClick.current = false
            if (event.pointerType === 'mouse' && event.button === 0 && !busy && !expired)
              drag.current = { id: event.pointerId, x: event.clientX, left: event.currentTarget.scrollLeft, moved: false }
          }}
          onPointerMove={moveDeck}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onPointerLeave={() => {
            if (!drag.current?.moved) drag.current = null
          }}
          onClickCapture={(event) => {
            if (ignoreClick.current && event.detail > 0) {
              event.preventDefault()
              event.stopPropagation()
            }
            ignoreClick.current = false
          }}
        >
          <div className="deck-strip">
            {ids.map((id, i) => {
              const order = chosen.indexOf(id) + 1
              const unavailable = !order && (fill || chosen.length >= count)
              return (
                <button
                  className="deck-card"
                  key={id}
                  ref={(element) => { cards.current[i] = element }}
                  aria-label={cardLabel(i)}
                  aria-pressed={!!order}
                  aria-disabled={confirming || unavailable || undefined}
                  tabIndex={i === active ? 0 : -1}
                  onFocus={() => setActive(i)}
                  onKeyDown={(event) => navigate(event, i)}
                  onClick={() => select(id)}
                >
                  <span className="back deck-art" aria-hidden="true" />
                  {!!order && <span className="pick-order" aria-hidden="true">{order}</span>}
                </button>
              )
            })}
          </div>
        </div>
        {shufflePhase && (
          <div className="deck-packets" aria-hidden="true">
            {packet.map(({ x, y }, i) => (
              <span
                key={i}
                className="back packet-card"
                style={{
                  '--card-x': `${x}px`,
                  '--card-y': `${y}px`,
                  '--packet-index': i,
                } as React.CSSProperties}
              />
            ))}
          </div>
        )}
        <div className="deck-overview">
          <div className="deck-strokes" aria-hidden="true">
            {ids.map((id, i) => (
              <span
                key={id}
                data-in-view={i >= visible.start && i < visible.end || undefined}
                data-selected={chosen.includes(id) || undefined}
              />
            ))}
          </div>
          <input
            type="range"
            aria-label="牌堆位置"
            aria-valuetext={`第 ${visible.start + 1} 至 ${visible.end} 张，共 ${ids.length} 张`}
            min={1}
            max={ids.length}
            value={visible.position}
            onChange={(event) => {
              const area = viewport.current
              if (!area) return
              area.scrollLeft = (area.scrollWidth - area.clientWidth) * (event.currentTarget.valueAsNumber - 1) / (ids.length - 1)
              updatePosition()
            }}
          />
        </div>
      </div>
      {expired ? null : confirming ? (
        <div className="pick-tools" onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          restoreShuffleFocus.current = true
          setConfirming(false)
        }}>
          <button className="quiet shuffle-action" ref={confirmButton} onClick={() => void shuffle()}>确认洗牌</button>
          <button className="quiet" onClick={() => {
            restoreShuffleFocus.current = true
            setConfirming(false)
          }}>取消</button>
        </div>
      ) : (
        <div className="pick-tools">
          <button
            className="quiet"
            disabled={!chosen.length && !fill}
            onClick={() => (fill ? setFill(false) : setChosen(chosen.slice(0, -1)))}
          >
            撤回
          </button>
          <button
            className="quiet shuffle-action"
            ref={shuffleFailed ? retryButton : shuffleButton}
            onClick={() => chosen.length || fill ? setConfirming(true) : void shuffle()}
          >{shuffleFailed ? '重试洗牌' : '重新洗牌'}</button>
          <button
            className="quiet"
            disabled={fill || chosen.length === count}
            onClick={() => setFill(true)}
          >
            自动补齐
          </button>
        </div>
      )}
      <div className="table-actions">
        <button
          disabled={confirming || (!fill && chosen.length !== count)}
          className="primary"
          onClick={() => onReveal(chosen, fill, false)}
        >
          翻开第一张
        </button>
        <button
          disabled={confirming || (!fill && chosen.length !== count)}
          className="quiet"
          onClick={() => onReveal(chosen, fill, true)}
        >
          直接合读
        </button>
      </div>
      <p role="status" className="screen-reader">
        {shufflePhase ? '正在洗牌。' : shuffled ? '已重新洗牌。' : ''}
      </p>
    </fieldset>
  )
}
