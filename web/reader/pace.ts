/**
 * 解读文本的渐进显示节奏。
 *
 * 按句读/时间将完整文本拆成 span，并受减少动画偏好影响；只负责阅读体验，不改变服务端文本。
 */

import { useEffect, useMemo, useState } from 'react'

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const words = new Intl.Segmenter('zh', { granularity: 'word' })
const sentenceEnd = /[。！？!?；;…\n]/u
const phraseEnd = /[，、：,:\s]/u
const closing = /^[”’」』）》】）"。！？!?；;…]$/u

/** 按字素簇把完整文本切成最多 24 字的显示 span，避免在 emoji/组合字符中间截断。 */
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
/**
 * 渐进展示解读片段：paced 为 true 时按标点/节奏逐段显露，用户可跳过或减少动态效果。
 * 只控制展示，不会改变传给 API 的原始文本。
 */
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
