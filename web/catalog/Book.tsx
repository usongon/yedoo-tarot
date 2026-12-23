/**
 * 牌册与已发布牌面渲染。
 *
 * 解析 published 卡片/图片路径、牌面正逆位与缩放查看；图片大小与阅读鉴权由发布文件和服务端决定。
 */

import React, { useEffect, useRef, useState } from 'react'
/** 前端渲染所需的已发布牌面视图：id/name/正逆位文案/牌义线索与可选图片路径。 */
export interface PublishedCard {
  id: string
  name: string
  image: string
  detail?: string
  alt: string
  upright: string
  reversed: string
  cues: string[]
}
export type ResolveContent = (
  version: string,
  cardId?: string,
) => Promise<PublishedCard[]>
export const published: ResolveContent = async (version, cardId) => {
  const response = await fetch(
    '/published/' +
      encodeURIComponent(version) +
      (cardId
        ? '/cards/' + encodeURIComponent(cardId) + '.json'
        : '/cards.json'),
  )
  if (!response.ok || !response.headers.get('content-type')?.includes('json'))
    throw new Error('牌册暂时无法加载')
  const payload = await response.json()
  const rows: unknown[] = cardId
    ? [payload]
    : Array.isArray(payload)
      ? payload
      : []
  return rows.filter((entry): entry is PublishedCard => {
    if (typeof entry !== 'object' || !entry) return false
    const card = entry as Record<string, unknown>
    return (
      ['id', 'name', 'image', 'alt', 'upright', 'reversed'].every(
        (field) => typeof card[field] === 'string',
      ) &&
      (!cardId || card.id === cardId) &&
      typeof card.image === 'string' &&
      card.image.startsWith('/published/') &&
      new URL(card.image, location.origin).origin === location.origin &&
      Array.isArray(card.cues) &&
      card.cues.every((c) => typeof c === 'string')
    )
  })
}
export function Zoom({
  title,
  children,
  close,
}: {
  title: string
  children: React.ReactNode
  close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog className="card-detail" ref={ref} aria-label={title} onClose={close}>
      <div className="detail-heading">
        <h2>{title}</h2>
        <button className="quiet" onClick={() => ref.current?.close()}>关闭大图</button>
      </div>
      {children}
    </dialog>
  )
}

type ArtProps = {
  card: PublishedCard
  reversed?: boolean
  image?: string | undefined
  onZoom?: () => void
  priority?: boolean
  thumbnail?: boolean
}

export function Art(props: ArtProps) {
  const source = props.image || props.card.image
  return <CardImage key={source} {...props} source={source} />
}

function CardImage({
  card,
  reversed,
  source,
  onZoom,
  priority,
  thumbnail,
}: ArtProps & { source: string }) {
  const [failures, setFailures] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const unavailable = failures >= 2
  const face = (
    <img
      className={reversed ? 'reverse' : undefined}
      key={attempt + ':' + failures}
      src={source}
      alt={thumbnail ? '' : card.alt}
      loading={priority ? 'eager' : 'lazy'}
      style={{ visibility: loaded ? undefined : 'hidden' }}
      onLoad={() => setLoaded(true)}
      onError={() => {
        setLoaded(false)
        setFailures((count) => count + 1)
      }}
    />
  )

  return (
    <div className={loaded && onZoom ? 'card-image revealed-image' : 'card-image'}>
      {unavailable ? (
        <div className="image-unavailable">
          {thumbnail ? (
            <span aria-hidden="true">✧</span>
          ) : (
            <>
              {!onZoom && <span>{card.alt}（牌图暂缺）</span>}
              <button
                className="quiet image-retry"
                aria-label="重试图片"
                onClick={() => {
                  setAttempt((count) => count + 1)
                  setFailures(0)
                }}
              >
                {onZoom ? <span aria-hidden="true">↻</span> : '重试图片'}
              </button>
            </>
          )}
        </div>
      ) : onZoom ? (
        <button className="token-button" aria-label={'放大' + card.name} onClick={onZoom}>
          {face}
        </button>
      ) : face}
    </div>
  )
}

const groups = [
  ['all', '全部'],
  ['major', '大阿卡纳'],
  ['wands', '权杖'],
  ['cups', '圣杯'],
  ['swords', '宝剑'],
  ['pentacles', '星币'],
] as const

/** 按发布数据的顺序列出牌面，支持分组筛选。图片加载失败时保留文字并允许重试。 */
export function Book({ cards, failed, loading, retry }: {
  cards: PublishedCard[]
  failed: boolean
  loading: boolean
  retry: () => void
}) {
  const [card, select] = useState<PublishedCard>()
  const [rev, reverse] = useState(false)
  const [group, setGroup] = useState<(typeof groups)[number][0]>('all')
  const visible = group === 'all' ? cards : cards.filter((c) => c.id.startsWith(group + '.'))
  return (
    <section className="book">
      <h1>牌册</h1>
      <div className="book-groups" role="group" aria-label="牌册分组">
        {groups.map(([id, label]) => (
          <button key={id} aria-pressed={group === id} onClick={() => setGroup(id)}>
            {label}
          </button>
        ))}
      </div>
      {failed ? (
        <p role="status">牌册暂时无法加载。 <button className="quiet" onClick={retry}>重试加载</button></p>
      ) : loading ? (
        <p role="status">正在加载牌册…</p>
      ) : !cards.length && (
        <p role="status">这版牌册的图文尚未发布。</p>
      )}
      <div className="book-grid">
        {visible.map((c) => (
          <button
            key={c.id}
            className="book-card"
            aria-label={c.name}
            onClick={() => {
              select(c)
              reverse(false)
            }}
          >
            <Art card={c} thumbnail />
            <span>{c.name}</span>
          </button>
        ))}
      </div>
      {card && (
        <Zoom title={card.name} close={() => select(undefined)}>
          <div className="detail-content">
            <Art card={card} reversed={rev} priority image={card.detail?.startsWith('/published/') ? card.detail : undefined} />
            <div className="detail-notes">
              <button className="quiet" onClick={() => reverse(!rev)}>
                {rev ? '逆位' : '正位'} · 切换方向
              </button>
              <p>{rev ? card.reversed : card.upright}</p>
              {card.cues.map((cue, i) => (
                <details key={i}>
                  <summary>画面线索 {i + 1}</summary>
                  {cue}
                </details>
              ))}
            </div>
          </div>
        </Zoom>
      )}
    </section>
  )
}
