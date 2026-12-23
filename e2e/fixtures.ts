/** 模拟分组牌局及相关接口，记录解读调用、回答和兑换次数供浏览器测试断言。 */

import { expect, type Page } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'
import type { JobInput } from '../contracts/models.js'
import { readFile } from 'node:fs/promises'

type FixtureOptions = { daily?: boolean; entitled?: boolean; art?: boolean }
type ArtCard = { id: string; name: string; cues: string[] }

export async function groupedReading(page: Page, options: FixtureOptions = {}) {
  const release = new URL('../deck/releases/night-01/', import.meta.url)
  const artIds = ['major.00', 'cups.03', 'pentacles.queen']
  const cardIds = options.art ? artIds : ['card0', 'card1', 'card2']
  const art: ArtCard[] = options.art
    ? (JSON.parse(await readFile(new URL('manifest.json', release), 'utf8')).cards as ArtCard[])
      .filter((card) => cardIds.includes(card.id))
    : []
  const deck = cardIds.map((id, i) => art.find((card) => card.id === id)?.name ?? ['渡口', '灯塔', '沙岸'][i]!)
  await page.route('**/published/**', (route) => {
    const path = new URL(route.request().url()).pathname
    const id = /\/cards\/(.+)\.json$/.exec(path)?.[1]
    const card = art.find((card) => card.id === id)
    if (card) return route.fulfill({
      json: { ...card, image: '/published/fixture/images/' + card.id + '-160.webp',
        detail: '/published/fixture/images/' + card.id + '-480.webp' },
    })
    const file = path.split('/').at(-1)
    if (options.art && file && (
      file === 'back-224.webp' || artIds.some((id) => file === id + '-160.webp' || file === id + '-480.webp')
    )) return route.fulfill({ path: new URL(file, release).pathname })
    return route.fulfill({ status: 404 })
  })
  const catalog = createCatalog({
    deckVersion: 'fixture',
    meaningVersion: 'fixture',
    imageManifestVersion: 'fixture',
  })
  let shown = 1,
    version = 1,
    entitled = options.entitled ?? false,
    grants = 0,
    jobNo = 0,
    baseUsed = 0
  const answers: { answer: string; turn: string; shown: number; revision: number }[] = []
  const calls: string[] = []
  const commands: JobInput[] = []
  const results: {
    id: string
    turn: string
    shown: number
    revision: number
    purpose: string
    completed: { text: string; generatedAt: string }
  }[] = []
  const synthesis = options.daily ? '每日一牌的测试解读' : '三张牌的测试合读'
  const view = () => ({
    id: 'reading-one',
    spread: { id: options.daily ? 'single' : 'three', version: '1' },
    version,
    shown,
    turn: 't' + version,
    question: options.art ? '搁了半年的小玩具，值得重启吗？' : null,
    labels: [],
    currentJobId: null,
    contentVersion: 'fixture',
    cards: deck.slice(0, shown).map((name, i) => ({
      id: cardIds[i],
      positionId: options.daily ? 'core' : ['present', 'obstacle', 'next'][i],
      name,
      orientation: 'upright',
      cues: [{ id: 'cue', text: art.find((card) => card.id === cardIds[i])?.cues[0] ?? '海面线索' }],
    })),
  })
  if (!options.daily) await page.addInitScript(() =>
    sessionStorage.setItem(
      'night-ferry.table',
      JSON.stringify({ sid: 'session-one', spread: 'three' }),
    ),
  )
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1', '')
    if (path === '/catalog') return route.fulfill({ json: catalog })
    if (path === '/daily' && options.daily)
      return route.fulfill({ json: { shanghaiDay: route.request().postDataJSON().expectedDay, reading: view() } })
    if (path === '/auth/session')
      return route.fulfill({ json: { id: 'guest', kind: 'guest', roles: [] } })
    if (path === '/sessions/session-one')
      return route.fulfill({
        json: { sessionId: 'session-one', readingId: 'reading-one' },
      })
    if (path === '/readings/reading-one')
      return route.fulfill({
        json: { reading: view(), answers, interpretations: results },
      })
    if (path === '/grants/redeem') {
      entitled = true
      grants++
      return route.fulfill({ json: { remaining: 1 } })
    }
    if (path === '/interpretations') {
      if (!entitled) return route.fulfill({ status: 410, json: {} })
      const command: JobInput = route.request().postDataJSON()
      calls.push(command.purpose)
      commands.push(command)
      jobNo++
      return route.fulfill({ status: 202, json: { jobId: 'job' + jobNo } })
    }
    if (path.endsWith('/events')) return route.abort()
    if (path.startsWith('/jobs/')) {
      const index = Number(path.slice('/jobs/job'.length))
      const done = calls[index - 1] === 'final'
      if (done && !results.length) {
        baseUsed++
        results.push({
          id: 'job' + index,
          turn: view().turn,
          shown,
          revision: version,
          purpose: 'final',
          completed: { text: synthesis, generatedAt: '2026-12-17' },
        })
      }
      return route.fulfill({
        json: {
          jobId: 'job' + index,
          attempt: 1,
          status: done ? 'complete' : 'running',
          result: done ? { text: synthesis } : null,
        },
      })
    }
    if (path.endsWith('/turns')) {
      const body = route.request().postDataJSON()
      expect(body.turn).toBe(view().turn)
      if (body.answer)
        answers.push({ answer: body.answer, turn: body.turn, shown, revision: version + 1 })
      shown =
        body.action === 'finish'
          ? 3
          : body.action === 'next'
            ? shown + 1
            : shown
      version++
      return route.fulfill({ json: { reading: view() } })
    }
    return route.fulfill({ status: 404, json: {} })
  })
  function complete(id: string, text: string) {
    if (results.some((item) => item.id === id)) return
    const call = commands[Number(id.slice(3)) - 1]
    if (!call || !('turn' in call)) throw new Error('No matching fixture job')
    results.push({ id, turn: call.turn, revision: call.expectedVersion, shown,
      purpose: call.purpose, completed: { text, generatedAt: '2026-12-20' } })
  }
  return { calls, commands, complete, deck, answers, counts: () => ({ grants, baseUsed }) }
}
