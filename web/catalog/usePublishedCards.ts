/**
 * 已发布牌面元数据加载 hook。
 *
 * 牌册请求整套牌面，牌局只请求已翻开的牌。按版本和牌 ID 复用请求，失败后可重试。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReadingView } from '../../contracts/models.js'
import { published, type PublishedCard } from './Book.js'

export function usePublishedCards(
  reading: ReadingView | undefined,
  book: boolean,
  bookVersion?: string,
) {
  const requests = useRef(new Map<string, Promise<PublishedCard[]>>())
  const [cards, setCards] = useState<Record<string, PublishedCard[]>>({})
  const [failures, setFailures] = useState<Record<string, boolean>>({})
  const [attempt, setAttempt] = useState(0)
  const version = book ? bookVersion : reading?.contentVersion
  const targets = useMemo(() => {
    const ids = book
      ? [undefined]
      : (reading?.cards.map((card) => card.id) ?? [])
    return ids.map((id) => ({ id, key: JSON.stringify([version, id]) }))
  }, [book, reading, version])
  useEffect(() => {
    if (!version) return
    let active = true
    for (const { key, id } of targets) {
      let request = requests.current.get(key)
      if (!request) {
        setFailures((prev) => prev[key] ? { ...prev, [key]: false } : prev)
        request = published(version, id ?? undefined)
        requests.current.set(key, request)
      }
      request
        .then((entries) => {
          if (active)
            setCards((prev) =>
              prev[key] === entries ? prev : { ...prev, [key]: entries },
            )
        })
        .catch(() => {
          if (requests.current.get(key) === request) requests.current.delete(key)
          if (active) setFailures((prev) => ({ ...prev, [key]: true }))
        })
    }
    return () => {
      active = false
    }
  }, [targets, version, attempt])
  return {
    cards: targets.flatMap(({ key }) => cards[key] ?? []),
    failed: targets.some(({ key }) => failures[key]),
    loading: (book && !version) || targets.some(({ key }) => !cards[key] && !failures[key]),
    retry: () => setAttempt(n => n + 1),
  }
}
