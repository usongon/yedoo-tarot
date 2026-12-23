/**
 * 历史阅读分享。
 *
 * 将选中的牌面与解读在浏览器内生成文本/PNG 并下载；不使用服务端存储。
 */

import { useState } from 'react'
import type { JournalView } from '../../contracts/privacy.js'
import { usePublishedCards } from '../catalog/usePublishedCards.js'
import type { TarotSnapshot } from './data.js'

export function Share({ snapshot, notes = [] }: { snapshot: TarotSnapshot; notes?: JournalView[] }) {
  const [faces, setFaces] = useState(true)
  const [question, setQuestion] = useState(false)
  const [interpretation, setInterpretation] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const { reading, interpretations } = snapshot.original
  const { cards } = usePublishedCards(reading, false)
  const text = [
    '夜渡塔罗',
    ...(faces ? reading.cards.map(card => card.name + ' · ' + (card.orientation === 'upright' ? '正位' : '逆位')) : []),
    ...(question && reading.question ? [reading.question] : []),
    ...(interpretation ? (interpretations ?? []).map(item => item.completed.text) : []),
    ...notes.filter(note => selected.includes(note.id)).map(note => note.text),
  ]
  const [message, setMessage] = useState('')
  function download() {
    const link = document.createElement('a')
    const url = URL.createObjectURL(new Blob([text.join('\n\n') + '\n'], { type: 'text/plain;charset=utf-8' }))
    link.href = url
    link.download = '夜渡塔罗.txt'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  async function saveImage() {
    setMessage('')
    try {
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error()
      const art = await Promise.all(reading.cards.map(async card => {
        const metadata = cards.find(item => item.id === card.id)
        if (!faces || !metadata || new URL(metadata.image, location.href).origin !== location.origin) return null
        const image = new Image()
        image.src = metadata.image
        await image.decode().catch(() => {})
        return image.naturalWidth ? { image, reversed: card.orientation === 'reversed' } : null
      }))
      canvas.width = 840
      ctx.font = '27px sans-serif'
      const lines = text.flatMap((section) => section.split(/\r?\n/).flatMap(line => {
        const wrapped: string[] = []
        let current = ''
        for (const character of line) {
          if (ctx.measureText(current + character).width > 720 && current) {
            wrapped.push(current)
            current = ''
          }
          current += character
        }
        return [...wrapped, current]
      }).concat(''))
      const images = art.filter(item => item !== null)
      const artHeight = Math.ceil(images.length / 5) * 210
      canvas.height = 125 + artHeight + lines.length * 42
      if (canvas.height > 16000) throw new Error()
      ctx.fillStyle = '#061a26'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.strokeStyle = '#ebc889'
      ctx.strokeRect(28, 28, canvas.width - 56, canvas.height - 56)
      for (const [index, item] of images.entries()) {
        ctx.save()
        ctx.translate(120 + (index % 5) * 150, 155 + Math.floor(index / 5) * 210)
        if (item.reversed) ctx.rotate(Math.PI)
        ctx.drawImage(item.image, -55, -86, 110, 172)
        ctx.restore()
      }
      ctx.fillStyle = '#fbefd7'
      ctx.font = '27px sans-serif'
      for (const [index, line] of lines.entries()) ctx.fillText(line, 60, 95 + artHeight + index * 42)
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = '夜渡塔罗.png'
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch { setMessage('图片暂时无法导出，可下载文本。') }
  }

  return (
    <details className="ferry-details">
      <summary>分享预览</summary>
      <fieldset className="ferry-choice-list">
        <legend>选择导出的内容</legend>
        <label><input type="checkbox" checked={faces} onChange={e => setFaces(e.target.checked)} />牌面与正逆位</label>
        {reading.question && <label><input type="checkbox" checked={question} onChange={e => setQuestion(e.target.checked)} />原问题</label>}
        {!!interpretations?.length && <label><input type="checkbox" checked={interpretation} onChange={e => setInterpretation(e.target.checked)} />解读原文</label>}
        {notes.map((note, index) => <label key={note.id}><input type="checkbox" checked={selected.includes(note.id)}
          onChange={e => setSelected(ids => e.target.checked ? [...ids, note.id] : ids.filter(id => id !== note.id))}
        />{note.kind === 'afterword' ? '后来怎样' : '手记'} {index + 1}</label>)}
      </fieldset>
      <div className="ferry-share-preview" aria-label="导出预览">
        {faces && <div className="ferry-mini-cards">{reading.cards.map(card => {
          const art = cards.find(item => item.id === card.id)
          return art && <img key={card.positionId} src={art.image} alt={card.name} className={card.orientation === 'reversed' ? 'reversed' : undefined} />
        })}</div>}
        {text.map((line, i) => <p key={i}>{line}</p>)}
      </div>
      <div className="ferry-actions">
        <button className="quiet" onClick={download}>下载文本</button>
        <button className="quiet" onClick={() => void saveImage()}>下载图片</button>
      </div>
      {message && <p role="status">{message}</p>}
    </details>
  )
}
