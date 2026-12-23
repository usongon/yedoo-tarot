/**
 * 牌阵展示组件。
 *
 * 按 spread 摆放牌位、渲染已翻开的牌、正逆位与缩放详情；不包含洗牌/选牌逻辑。
 */

import React, { useState } from 'react'
import type { Spread } from '../../contracts/catalog.js'
import type { ReadingView } from '../../contracts/models.js'
import { Art, Zoom, type PublishedCard } from '../catalog/Book.js'

const preview = import.meta.env.VITE_NF_DRAW_ONLY === '1'
const orientationName = { upright: '正位', reversed: '逆位' }

/** 按 spread 布局展示牌阵；只渲染 reading 中已返回的牌，未翻开部分显示牌背/占位。 */
export function Table({
  spread,
  reading,
  cards,
  actions,
  reader,
}: {
  spread: Spread
  reading: ReadingView
  reader?: React.ReactNode
  actions: React.ReactNode
  cards: PublishedCard[]
}) {
  const [index, select] = useState<number>()
  const entries = spread.positions.map((position, i) => {
    const face = reading.cards[i]
    const art = cards.find((card) => card.id === face?.id)
    const choiceSide = /^[ab]-/.exec(position.id)?.[0][0]
    const label = spread.id === 'choice' && choiceSide
      ? position.label.replace(/^[AB]/, (letter) => reading.labels[choiceSide === 'a' ? 0 : 1]?.trim() || letter)
      : position.label
    return { position, face, art, label, orientation: face && orientationName[face.orientation] }
  })
  const selected = index === undefined ? undefined : entries[index]
  return (
    <section className="reading-table" aria-label="本局牌阵">
      <div className="reading-stage">
        <div className={'map star-orbit ' + spread.id}>
          {entries.map(({ position, face, art, label, orientation }, i) => (
            <div
              key={position.id}
              className="slot"
              style={spread.id === 'cross' ? {
                left: (position.x * 100) + '%',
                top: (position.y * 100) + '%',
                zIndex: i === 0 && reading.shown === 1 ? 1 : undefined,
              } : undefined}
            >
              <div
                className={'token ' + (face ? 'shown' : position.angle === 90 ? 'crossing-outline' : 'back')}
                style={position.angle ? { transform: 'rotate(' + position.angle + 'deg)' } : undefined}
              >
                {art && face ? (
                  <Art
                    card={art}
                    reversed={face.orientation === 'reversed'}
                    image={spread.id === 'cross' || !art.detail?.startsWith('/published/') ? undefined : art.detail}
                    priority
                    onZoom={() => select(i)}
                  />
                ) : face && (
                  <span className="card-mark" aria-hidden="true">✧</span>
                )}
              </div>
              {spread.id === 'cross' ? (
                <span className="slot-number" aria-hidden="true">{i + 1}</span>
              ) : (
                <div className="slot-caption" aria-hidden="true">
                  <span>{label}{orientation && <i className="orientation">{orientation}</i>}</span>
                  {face ? <strong>{face.name}</strong> : <span>—</span>}
                </div>
              )}
            </div>
          ))}
        </div>
        {actions && <div className="table-actions">{actions}</div>}
      </div>
      <div className="reading-notes">
        {!preview && reader}
        <section className="card-clues">
          <h2>牌位与线索</h2>
          <ol className="card-notes">
            {entries.map(({ position, face, art, label, orientation }, i) => (
              <li key={position.id}>
                <div className="card-note-heading">
                  <span className="note-position">
                    {spread.id === 'cross' && <span className="note-index" aria-hidden="true">{i + 1}</span>}
                    {label}
                  </span>
                  {face ? (
                    <button className="note-title" onClick={() => select(i)}>
                      {face.name} <small className="orientation">{orientation}</small>
                    </button>
                  ) : <small>待翻开</small>}
                </div>
                {face && <div className="card-note-text">
                  {face.cues[0] && <p className="card-cue">{face.cues[0].text}</p>}
                  {art && <p>{art[face.orientation]}</p>}
                </div>}
              </li>
            ))}
          </ol>
          {preview && <p className="preview-note">本地预览，提供牌面与牌义。</p>}
        </section>
      </div>
      {selected?.face && (
        <Zoom title={selected.face.name} close={() => select(undefined)}>
          <div className="detail-content">
            {selected.art ? (
              <Art
                card={selected.art}
                reversed={selected.face.orientation === 'reversed'}
                priority
                image={'/published/' + encodeURIComponent(reading.contentVersion) +
                  '/readings/' + encodeURIComponent(reading.id) +
                  '/' + encodeURIComponent(selected.face.id) + '.webp'}
              />
            ) : <p>牌图暂缺</p>}
            <div className="detail-notes">
              <p className="detail-position">{selected.label} · {selected.orientation}</p>
              {selected.face.cues.map((cue) => <p className="card-cue" key={cue.id}>{cue.text}</p>)}
              {selected.art && <p>{selected.art[selected.face.orientation]}</p>}
            </div>
          </div>
        </Zoom>
      )}
    </section>
  )
}
