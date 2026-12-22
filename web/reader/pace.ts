import { useEffect, useMemo, useState } from 'react'

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const words = new Intl.Segmenter('zh', { granularity: 'word' })
const sentenceEnd = /[。！？!?；;…\n]/u
const phraseEnd = /[，、：,:\s]/u
const closing = /^[”’」』）》】）"。！？!?；;…]$/u

export function textSpans(text: string) {
  const units = Array.from(graphemes.segment(text))
  const spans: string[] = []
  for (let start = 0; start < units.length; start += 24) {
    spans.push(text.slice(units[start]!.index, units[start + 24]?.index))
  }
  return spans
}

function phrases(text: string) {
  const units = Array.from(graphemes.segment(text))
  const boundaries = new Set(Array.from(words.segment(text), word => word.index))
  const chunks: string[] = []
  let cursor = 0
  while (cursor < units.length) {
    const from = cursor + 6
    const limit = Math.min(cursor + 14, units.length)
    let end = limit
    let soft = 0
    let word = 0
    for (let i = from; i <= limit; i++) {
      const last = units[i - 1]!.segment
      if (sentenceEnd.test(last)) { end = i; break }
      if (phraseEnd.test(last)) soft = i
      if (units[i] && boundaries.has(units[i]!.index)) word = i
    }
    if (end === limit && limit < units.length && !sentenceEnd.test(units[limit - 1]!.segment))
      end = soft || word || limit
    while (end < units.length && closing.test(units[end]!.segment)) end++
    chunks.push(text.slice(units[cursor]!.index, units[end]?.index))
    cursor = end
  }
  return chunks
}

// Progress is scoped to one job attempt by the rendering component's key.
export function usePacedText(parts: readonly string[], paced: boolean) {
  const chunks = useMemo(() => parts.map(phrases), [parts])
  const total = chunks.reduce((count, part) => count + part.length, 0)
  const [revealed, setRevealed] = useState(1)
  const [direct, setDirect] = useState(false)
  const [reduced, setReduced] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  const [hidden, setHidden] = useState(() => document.hidden)

  useEffect(() => {
    const preference = matchMedia('(prefers-reduced-motion: reduce)')
    const updatePreference = () => setReduced(preference.matches)
    const updateVisibility = () => setHidden(document.hidden)
    preference.addEventListener('change', updatePreference)
    document.addEventListener('visibilitychange', updateVisibility)
    return () => {
      preference.removeEventListener('change', updatePreference)
      document.removeEventListener('visibilitychange', updateVisibility)
    }
  }, [])

  const immediate = !paced || reduced || hidden || direct
  const limit = immediate ? total : revealed
  useEffect(() => {
    const backlog = total - revealed
    if (backlog <= 0) return
    if (immediate) {
      setRevealed(total)
      return
    }
    const timer = setTimeout(() => {
      setRevealed(Math.min(total, revealed + Math.ceil(backlog / 7)))
    }, backlog > 8 ? 120 : 155)
    return () => clearTimeout(timer)
  }, [total, revealed, immediate])

  const texts = useMemo(() => {
    let remaining = limit
    return chunks.map(part => {
      const shown = part.slice(0, Math.max(0, remaining)).join('')
      remaining -= part.length
      return shown
    })
  }, [chunks, limit])
  return { texts, canReveal: !immediate && total > 0, reveal: () => setDirect(true) }
}
