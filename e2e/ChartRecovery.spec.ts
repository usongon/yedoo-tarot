/** 检查已有初读的找回、过期提示与确认写回，避免恢复时重复发起解读。 */

import { expect, test, type Page } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'
import type { ChartView } from '../contracts/models.js'
import { calculate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'

const birth = { calendar: 'gregorian', year: 2005, month: 12, day: 23, time: { precision: 'unknown' } } as const
const original: ChartView = {
  ...calculate(birth, new Date('2026-12-17T04:00:00Z'), CURRENT_RULES),
  chartId: 'saved-chart', sourceId: null, version: 1, initial: null, followUps: [],
}
const reading = '这是一份已完成但尚未写回原盘的初读。'
const temporary: ChartView = {
  ...original, chartId: 'temporary-chart', version: 2,
  initial: { text: reading, generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'fixture' },
}
const snapshot = (chart: ChartView) => ({ kind: 'chart', version: chart.version, chart })

async function history(page: Page, { ai = true, result = 'found' }: {
  ai?: boolean; result?: 'found' | 'missing' | 'expired';
} = {}) {
  const writes: string[] = []
  let saved = original
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.substring('/api/v1'.length)
    if (request.method() === 'POST') writes.push(path)
    if (path === '/auth/session') return route.fulfill({ json: { id: 'chart-recovery-account', kind: 'account', roles: ['account'] } })
    if (path === '/capabilities') return route.fulfill({ json: { login: { email: false, sms: false }, ai } })
    if (path === '/catalog') return route.fulfill({ json: createCatalog({ deckVersion: 'fixture', meaningVersion: 'fixture', imageManifestVersion: 'fixture' }) })
    if (path === '/erasure') return route.fulfill({ json: { tombstones: [], detachedJournals: [] } })
    if (path === '/history/saved-chart') return route.fulfill({ json: snapshot(saved) })
    if (path === '/charts/saved-chart/resume') {
      expect(request.postDataJSON()).toEqual({})
      if (result === 'missing') return route.fulfill({ status: 410, json: {} })
      return route.fulfill({ json: {
        chart: result === 'found' ? temporary : { ...original, chartId: temporary.chartId },
        notice: '这次的进度和新解读不会写回原记录',
        retryNotice: result === 'expired' ? '上次初读未留存，重新解读可能不同，且会使用新额度。' : null,
      } })
    }
    if (path === '/history/temporary-chart/promotion') return route.fulfill({ json: {
      version: temporary.version, confirmation: 'e'.repeat(64), sourceId: original.chartId,
      sourceVersion: original.version, snapshot: snapshot(temporary),
    } })
    if (path === '/history/temporary-chart/promote') {
      saved = { ...temporary, chartId: original.chartId }
      return route.fulfill({ json: { saved: true } })
    }
    if (path === '/interpretations') return route.fulfill({ status: 202, json: { jobId: 'fixture-job' } })
    return route.fulfill({ status: 404, json: {} })
  })
  await page.goto('/#bazi/saved-chart')
  await expect(page.getByRole('button', { name: '找回上次初读' })).toBeVisible()
  expect(writes).toEqual([])
  return writes
}

test('AI 关闭时也能找回初读，直到明确确认才写回原盘', async ({ page }) => {
  const writes = await history(page, { ai: false })
  await page.getByRole('button', { name: '找回上次初读' }).click()
  await expect(page.getByText(reading)).toBeVisible()
  expect(writes).toEqual(['/charts/saved-chart/resume'])
  await page.getByRole('button', { name: '预览要保存的更新' }).click()
  await expect(page.getByRole('button', { name: '确认保存更新' })).toBeVisible()
  expect(writes).toEqual(['/charts/saved-chart/resume'])
  await page.getByRole('button', { name: '确认保存更新' }).click()
  await expect(page.getByText('已存入账号历史。')).toBeVisible()
  expect(writes).toEqual(['/charts/saved-chart/resume', '/history/temporary-chart/promote'])
})

test('听完整初读遇到已有临时结果时只展示旧结果', async ({ page }) => {
  const writes = await history(page)
  await page.getByRole('button', { name: '听完整初读' }).click()
  await expect(page.getByText(reading)).toBeVisible()
  expect(writes).toEqual(['/charts/saved-chart/resume'])
})

test('找回已失效的初读时留在原盘', async ({ page }) => {
  const writes = await history(page, { ai: false, result: 'missing' })
  await page.getByRole('button', { name: '找回上次初读' }).click()
  await expect(page.getByText(/未找到可找回的初读/)).toBeVisible()
  await expect(page.getByRole('button', { name: '返回已保存的盘' })).toHaveCount(0)
  expect(writes).toEqual(['/charts/saved-chart/resume'])
})

test('上次初读到期后，第二次明确点击才派单', async ({ page }) => {
  const writes = await history(page, { result: 'expired' })
  const listen = page.getByRole('button', { name: '听完整初读' })
  await listen.click()
  await expect(page.getByText(/上次初读未留存/)).toBeVisible()
  expect(writes).toEqual(['/charts/saved-chart/resume'])
  await listen.click()
  await expect.poll(() => writes).toEqual(['/charts/saved-chart/resume', '/interpretations'])
})

test('访客新排盘不显示找回入口，重新打开后使用签名收据找回', async ({ page }) => {
  const writes: string[] = []
  const receipt = { ...snapshot(original), receipt: 'a'.repeat(64) }
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.substring('/api/v1'.length)
    if (request.method() === 'POST') writes.push(path)
    if (path === '/auth/session') return route.fulfill({ json: { id: 'chart-recovery-guest', kind: 'guest', roles: [] } })
    if (path === '/capabilities') return route.fulfill({ json: { login: { email: false, sms: false }, ai: true } })
    if (path === '/catalog') return route.fulfill({ json: createCatalog({ deckVersion: 'fixture', meaningVersion: 'fixture', imageManifestVersion: 'fixture' }) })
    if (path === '/erasure') return route.fulfill({ json: { tombstones: [], detachedJournals: [] } })
    if (path === '/charts') return route.fulfill({ status: 201, json: original })
    if (path === '/history/saved-chart/receipt') return route.fulfill({ json: receipt })
    if (path === '/charts/saved-chart/resume') {
      expect(request.postDataJSON()).toEqual(receipt)
      return route.fulfill({ json: { chart: temporary, notice: '', retryNotice: null } })
    }
    return route.fulfill({ status: 404, json: {} })
  })
  await page.goto('/#bazi')
  await page.getByLabel('年', { exact: true }).fill('2005')
  await page.getByLabel('月', { exact: true }).selectOption('12')
  await page.getByLabel('日', { exact: true }).selectOption('23')
  await page.getByRole('button', { name: '排出八字' }).click()
  await expect(page.getByText(/已保存到此浏览器/)).toBeVisible()
  const recover = page.getByRole('button', { name: '找回上次初读' })
  await expect(recover).toHaveCount(0)
  await page.getByRole('button', { name: '听完整初读' }).click()
  await expect(page.getByText(reading)).toBeVisible()
  await page.getByRole('button', { name: '返回已保存的盘' }).click()
  await expect(recover).toBeVisible()
  await page.reload()
  await expect(recover).toBeVisible()
  expect(writes).toEqual(['/charts', '/charts/saved-chart/resume'])
  await recover.click()
  await expect(page.getByText(reading)).toBeVisible()
  expect(writes).toEqual(['/charts', '/charts/saved-chart/resume', '/charts/saved-chart/resume'])
})
