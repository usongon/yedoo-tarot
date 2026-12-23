/** 检查游客在临时分支中初读、追问和刷新后，仍可主动保存进度。 */

import { expect, test, type Page } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'
import type { ChartReceipt } from '../contracts/history.js'
import type { ChartView } from '../contracts/models.js'
import { calculate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'

const guest = 'temporary-guest'
const chart: ChartView = {
  ...calculate({ calendar: 'gregorian', year: 2005, month: 12, day: 23, time: { precision: 'unknown' } },
    new Date('2026-12-17T04:00:00Z'), CURRENT_RULES),
  chartId: 'unsaved', version: 1, sourceId: null, initial: null, followUps: [],
}
const base: ChartReceipt = { kind: 'chart', version: 1, chart, receipt: 'a'.repeat(64) }
const initial = {
  text: '这是访客在临时盘上的初读。', sourceJobId: 'initial-job',
  generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'chart-2',
}
const followUp = {
  ...initial, text: '这是访客在临时盘上的追问回复。', sourceJobId: 'follow-job',
  followUp: { question: '想了解前一段的依据。', parentJobId: 'initial-job', contextRestricted: false },
}

async function localChart(page: Page) {
  return page.evaluate(async guest => {
    if (!(await indexedDB.databases()).some(db => db.name === 'night-ferry-history')) return undefined
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('night-ferry-history')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        if (!db.objectStoreNames.contains('snapshots')) {
          db.close()
          return resolve(undefined)
        }
        const tx = db.transaction('snapshots', 'readonly')
        const query = tx.objectStore('snapshots').get(['guest', guest, 'chart', 'unsaved'])
        query.onerror = () => reject(query.error)
        query.onsuccess = () => resolve(query.result)
        tx.oncomplete = () => db.close()
      }
    })
  }, guest)
}

test('未自动保存的游客经临时分支初读、追问，刷新后可明确保存', async ({ page }) => {
  let temporary: ChartView = { ...chart, chartId: 'branch' }
  let promoted: ChartReceipt | undefined
  const writes: string[] = []
  const receiptReads: string[] = []
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.substring('/api/v1'.length)
    if (request.method() === 'POST') writes.push(path)
    if (path === '/auth/session') return route.fulfill({ json: { id: guest, kind: 'guest', roles: [] } })
    if (path === '/capabilities') return route.fulfill({ json: { login: { email: false, sms: false }, ai: true } })
    if (path === '/catalog') return route.fulfill({ json: createCatalog({ deckVersion: 'fixture', meaningVersion: 'fixture', imageManifestVersion: 'fixture' }) })
    if (path === '/erasure') return route.fulfill({ json: { tombstones: [], detachedJournals: [] } })
    if (path === '/charts' || path === '/charts/unsaved') return route.fulfill({ json: chart })
    if (path === '/history/unsaved/receipt') {
      receiptReads.push(path)
      return route.fulfill({ json: base })
    }
    if (path === '/charts/unsaved/resume') {
      expect(request.postDataJSON()).toEqual(base)
      return route.fulfill({ json: { chart: temporary, notice: '临时分支', retryNotice: null } })
    }
    if (path === '/charts/branch') return route.fulfill({ json: temporary })
    if (path === '/interpretations') {
      const body = request.postDataJSON()
      if (body.chartId !== 'branch') return route.fulfill({ status: 409, json: {} })
      if (body.purpose === 'initial') {
        expect(body.expectedVersion).toBe(1)
        temporary = { ...temporary, version: 2, initial }
        return route.fulfill({ status: 202, json: { jobId: initial.sourceJobId } })
      }
      expect(body).toMatchObject({ purpose: 'follow_up', expectedVersion: 2, parentJobId: initial.sourceJobId, answer: followUp.followUp.question })
      temporary = { ...temporary, version: 3, followUps: [followUp] }
      return route.fulfill({ status: 202, json: { jobId: followUp.sourceJobId } })
    }
    if (path.startsWith('/jobs/') && path.endsWith('/events')) return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify({
        type: 'complete', attempt: 1, sequence: 1,
        result: { text: (path.includes('initial-job') ? initial : followUp).text, generatedAt: '2026-12-17' },
      }) + '\n\n',
    })
    if (path.startsWith('/jobs/')) return route.fulfill({ json: { chartId: 'branch', status: 'complete' } })
    if (path === '/history/branch/promotion') return route.fulfill({ json: {
      version: 3, confirmation: 'f'.repeat(64), sourceId: 'unsaved', sourceVersion: 1,
      snapshot: { kind: 'chart', version: 3, chart: temporary },
    } })
    if (path === '/history/branch/promote') {
      expect(request.postDataJSON()).toEqual({ version: 3, confirmation: 'f'.repeat(64) })
      promoted = { kind: 'chart', version: 2, chart: { ...temporary, chartId: 'unsaved', version: 2 }, receipt: 'b'.repeat(64), claim: { id: 'branch', version: 3 } }
      return route.fulfill({ json: promoted })
    }
    if (path === '/charts/unsaved/receipt') {
      expect(request.postDataJSON()).toEqual(promoted)
      return route.fulfill({ json: { saved: true } })
    }
    return route.fulfill({ status: 404, json: {} })
  })

  await page.addInitScript(guest => localStorage.setItem('night-ferry:auto-save:guest:' + guest, 'false'), guest)
  await page.goto('/#bazi')
  const autoSave = page.getByLabel('本页自动保存新盘')
  await page.getByLabel('年', { exact: true }).fill('2005')
  await page.getByLabel('月', { exact: true }).selectOption('12')
  await page.getByLabel('日', { exact: true }).selectOption('23')
  await page.getByRole('button', { name: '排出八字' }).click()
  await expect(autoSave).not.toBeChecked()
  expect(receiptReads).toEqual([])
  expect(await localChart(page)).toBeUndefined()

  await page.getByRole('button', { name: '听完整初读' }).click()
  await expect(page.getByText(initial.text)).toBeVisible()
  await expect(page.getByRole('button', { name: '返回原盘', exact: true })).toBeVisible()
  expect(await localChart(page)).toBeUndefined()

  await page.reload()
  await expect(page.getByText(initial.text)).toBeVisible()
  await page.getByLabel('再聊一句').fill(followUp.followUp.question)
  await page.getByRole('button', { name: '发送追问' }).click()
  await expect(page.getByText(followUp.text)).toBeVisible()
  await page.reload()
  await expect(page.getByText(initial.text)).toBeVisible()
  await expect(page.getByText(followUp.text)).toBeVisible()
  expect(writes).toEqual(['/charts', '/charts/unsaved/resume', '/interpretations', '/interpretations'])
  expect(receiptReads).toHaveLength(1)
  expect(await localChart(page)).toBeUndefined()
  const transient = await page.evaluate(() => Object.entries(sessionStorage)
    .filter(([key]) => key.startsWith('night-ferry.chart:')).map(([, value]) => value))
  expect(transient.every(value => ['"unsaved"', '"branch"'].includes(value))).toBe(true)

  await page.getByRole('button', { name: '预览要保存的更新' }).click()
  await expect(page.getByText('确认将盘面和本次完成的解读保存到此浏览器。')).toBeVisible()
  expect(await localChart(page)).toBeUndefined()
  await page.getByRole('button', { name: '确认保存更新' }).click()
  await expect(page.getByText(/已保存到此浏览器/)).toBeVisible()
  expect(await localChart(page)).toEqual(promoted)
  expect(receiptReads).toHaveLength(2)
  await page.reload()
  await expect(page.getByText(followUp.text)).toBeVisible()
  await expect(page.getByRole('button', { name: '返回原盘', exact: true })).toHaveCount(0)
})
