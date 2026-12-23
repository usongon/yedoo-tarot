/** 模拟分段事件，检查初读和追问的逐段显示以及失败后重试原任务。 */

import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { expect, test } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'
import type { ChartView, JobEvent } from '../contracts/models.js'
import { calculate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'

const birth = { calendar: 'gregorian', year: 2005, month: 12, day: 23, time: { precision: 'unknown' } } as const
const original: ChartView = {
  ...calculate(birth, new Date('2026-12-17T04:00:00Z'), CURRENT_RULES),
  chartId: 'original', sourceId: null, version: 1, initial: null, followUps: [],
}
const lead = '月令先定主线。'
const secondPhrase = '再看👩🏽‍💻日柱与月柱的关系。'
const first = lead + secondPhrase + '最后回到眼下可做的调整。'
const next = '回看此前的大运变化。'
const question = '这和我的日主有什么关系？'
const prior = '此前完成的追问仍在这里。'
const partial = '本次追问先看两柱之间的关系。'
const answer = '重试后新的推断已经完成。接下来还可以对照此前的节奏。'
const result = (text: string, sourceJobId: string) => ({
  text, sourceJobId, generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'chart-2',
})

for (const kind of ['initial', 'follow_up'] as const) {
  test(kind === 'initial' ? '初读在完整结果前先呈现真实分段' : '追问逐段呈现，失败刷新后重试原任务', async ({ page }) => {
    const streams: ServerResponse[] = []
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Access-Control-Allow-Origin': '*' })
      response.flushHeaders()
      streams.push(response)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test server address')
    await page.addInitScript(origin => {
      const fetchOriginal = window.fetch.bind(window)
      window.fetch = (input, init) => fetchOriginal(
        typeof input === 'string' && input.endsWith('/events') ? origin + input : input, init,
      )
    }, 'http://127.0.0.1:' + address.port)

    let temporary: ChartView = {
      ...original, chartId: 'temporary',
      ...(kind === 'follow_up' && {
        version: 3,
        initial: result('此前完成的初读在这里。', 'initial-job'),
        followUps: [{ ...result(prior, 'prior-job'), followUp: { question: '前一个问题', parentJobId: 'initial-job', contextRestricted: false } }],
      }),
    }
    const writes: string[] = []
    let followUpRemaining = 2
    await page.route('http://127.0.0.1:4173/api/v1/**', async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname.substring('/api/v1'.length)
      if (request.method() === 'POST') writes.push(path)
      if (path === '/auth/session') return route.fulfill({ json: { id: 'stream-account', kind: 'account', roles: ['account'] } })
      if (path === '/capabilities') return route.fulfill({ json: { login: { email: false, sms: false }, ai: true } })
      if (path === '/catalog') return route.fulfill({ json: createCatalog({ deckVersion: 'fixture', meaningVersion: 'fixture', imageManifestVersion: 'fixture' }) })
      if (path === '/erasure') return route.fulfill({ json: { tombstones: [], detachedJournals: [] } })
      if (path === '/grants/balance') return route.fulfill({ json: { remaining: kind === 'initial' ? 1 : 0, followUpRemaining } })
      if (path === '/history/original') return route.fulfill({ json: { kind: 'chart', chart: original, version: original.version } })
      if (path === '/charts/original/resume') return route.fulfill({ json: { chart: temporary, notice: '', retryNotice: null } })
      if (path === '/charts/temporary') return route.fulfill({ json: temporary })
      if (path === '/interpretations') {
        expect(request.postDataJSON()).toMatchObject({ purpose: kind, chartId: 'temporary' })
        if (kind === 'follow_up') expect(request.postDataJSON()).toMatchObject({ answer: question, parentJobId: 'prior-job' })
        return route.fulfill({ status: 202, json: { jobId: 'job' } })
      }
      if (path === '/jobs/job/retry') return route.fulfill({ status: 202, json: { jobId: 'job' } })
      if (path === '/jobs/job') return route.fulfill({ json: { jobId: 'job', chartId: 'temporary', status: 'complete' } })
      return route.fulfill({ status: 404, json: {} })
    })

    function send(index: number, event: JobEvent) {
      const stream = streams[index]!
      stream.write('data: ' + JSON.stringify(event) + '\n\n')
      if (event.type === 'complete' || event.type === 'error') stream.end()
    }

    try {
      await page.clock.install()
      await page.goto('/#bazi/original')
      if (kind === 'initial') await page.getByRole('button', { name: '听完整初读' }).click()
      else {
        await expect(page.getByText('基础解读还剩 0 次 · 追问还剩 2 次')).toBeVisible()
        await page.getByRole('button', { name: '找回上次初读' }).click()
        await page.getByLabel('再聊一句').fill(question)
        await page.getByRole('button', { name: '发送追问' }).click()
      }
      await expect.poll(() => streams.length).toBe(1)
      const live = page.locator('.chart-stream-text')
      const reveal = page.getByRole('button', { name: '直接显示', exact: true })
      if (kind === 'initial') await page.clock.pauseAt(new Date(Date.now() + 300))
      send(0, { attempt: 1, sequence: 1, type: 'status', status: 'running' })
      send(0, { attempt: 1, sequence: 2, type: 'section', text: kind === 'initial' ? '【命盘】' + first : partial })
      if (kind === 'initial') {
        await expect(live).toHaveText(lead)
        await page.clock.runFor(200)
        await expect(live).toHaveText(lead + secondPhrase)
        await reveal.click({ force: true })
        await expect(live).toHaveText(first)
        await page.clock.resume()
      } else await expect(live).toHaveText(partial)
      await expect(page.getByText(next)).toHaveCount(0)
      const save = page.getByRole('button', { name: '预览要保存的更新' })
      if (kind === 'initial') await expect(save).toHaveCount(0)
      else await expect(save).toBeDisabled()
      if (kind === 'initial') {
        await expect(page.getByText('尚未解读')).toHaveCount(0)
        send(0, { attempt: 1, sequence: 3, type: 'section', text: '【回望】' + next })
        send(0, { attempt: 1, sequence: 3, type: 'section', text: '【回望】' + next })
        await expect(live).toHaveText([first, next])
        const text = '【命盘】' + first + '\n\n【回望】' + next
        temporary = { ...temporary, version: 2, initial: result(text, 'job') }
        send(0, { attempt: 1, sequence: 4, type: 'complete', result: result(text, 'job') })
        await expect(page.getByText(first, { exact: true })).toHaveCount(1)
        await expect(page.getByText(next, { exact: true })).toBeVisible()
        await expect(live).toHaveCount(0)
        expect(writes).toEqual(['/charts/original/resume', '/interpretations'])
      } else {
        await expect(page.getByText(prior)).toBeVisible()
        const failed: JobEvent = { attempt: 1, sequence: 3, type: 'status', status: 'failed' }
        send(0, failed)
        await expect(page.getByText('这次追问未能完成，未扣追问次数。')).toBeVisible()
        await expect(live).toHaveCount(0)
        await expect(page.getByText(question, { exact: true })).toBeVisible()
        await page.evaluate(question => {
          const key = 'night-ferry.chart:account:stream-account:job:original'
          const pending = JSON.parse(sessionStorage.getItem(key)!)
          if (JSON.stringify(pending).includes(question)) throw new Error('Question was saved in the pending job')
          delete pending.purpose
          sessionStorage.setItem(key, JSON.stringify(pending))
        }, question)
        await page.reload()
        await expect.poll(() => streams.length).toBe(2)
        send(1, failed)
        await expect(page.getByText(prior)).toBeVisible()
        await expect(page.getByText(question, { exact: true })).toHaveCount(0)
        await page.emulateMedia({ reducedMotion: 'reduce' })
        await page.getByRole('button', { name: '重试本次追问' }).click()
        await expect.poll(() => streams.length).toBe(3)
        send(2, { attempt: 2, sequence: 1, type: 'section', text: answer })
        await expect(live).toHaveText(answer)
        await expect(reveal).toHaveCount(0)
        temporary = { ...temporary, version: 4, followUps: [...temporary.followUps,
          { ...result(answer, 'job'), followUp: { question, parentJobId: 'prior-job', contextRestricted: false } }] }
        followUpRemaining = 1
        send(2, { attempt: 2, sequence: 2, type: 'complete', result: result(answer, 'job') })
        await expect(live).toHaveCount(0)
        await expect(page.getByText(answer, { exact: true })).toHaveCount(1)
        await expect(page.getByText(prior)).toBeVisible()
        await expect(page.getByText('基础解读还剩 0 次 · 追问还剩 1 次')).toBeVisible()
        expect(writes).toEqual(['/charts/original/resume', '/interpretations', '/jobs/job/retry'])
      }
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
}
