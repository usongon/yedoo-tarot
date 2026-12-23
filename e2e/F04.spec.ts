/** 检查公农历换算、未知时刻、命盘更正和旧版初读回看。 */

import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'
import type { BirthInput, ChartView, CompletedText } from '../contracts/models.js'
import { calculate, convertBirthDate } from '../server/chart/calendar.js'
import { CURRENT_RULES } from '../server/chart/rules.js'

const charts = new Map<string, ChartView>()
const date = new Date('2026-12-17T04:00:00.000Z')
const fixture = (birth: BirthInput, chartId: string, sourceId: string | null): ChartView => ({
  ...calculate(birth, date, CURRENT_RULES),
  chartId, version: 1, sourceId, initial: null, followUps: [],
})

async function setup(page: Page, initial: CompletedText | null = null) {
  charts.clear()
  const creates: BirthInput[] = []
  const conversions: unknown[] = []
  const interpretations: { chartId: string; purpose: string }[] = []
  const resumes: string[] = []
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.replace('/api/v1', '')
    const parts = path.split('/')
    const id = parts[2] ?? ''
    if (path === '/auth/session') return route.fulfill({ json: { id: 'guest-chart-test', kind: 'guest', roles: [] } })
    if (path === '/capabilities') return route.fulfill({ json: { login: { email: false, sms: false }, ai: true } })
    if (path === '/catalog') return route.fulfill({ json: createCatalog({ deckVersion: 'fixture', meaningVersion: 'fixture', imageManifestVersion: 'fixture' }) })
    if (path === '/erasure') return route.fulfill({ json: { tombstones: [], detachedJournals: [] } })
    if (path === '/charts/calendar') {
      const body = request.postDataJSON()
      conversions.push(body)
      try { return route.fulfill({ json: convertBirthDate(body, date) }) }
      catch { return route.fulfill({ status: 422, json: {} }) }
    }
    if (path === '/charts' || (parts[1] === 'charts' && parts[3] === 'corrections' && request.method() === 'POST')) {
      const birth: BirthInput = path === '/charts' ? request.postDataJSON() : request.postDataJSON().birth
      creates.push(birth)
      const chart = fixture(birth, 'chart-' + creates.length, path === '/charts' ? null : id)
      chart.initial = initial
      charts.set(chart.chartId, chart)
      return route.fulfill({ status: 201, json: chart })
    }
    if (parts[1] === 'charts' && parts[3] === 'resume') {
      resumes.push(id)
      const chart = { ...charts.get(id)!, chartId: 'branch', version: 1 }
      charts.set(chart.chartId, chart)
      return route.fulfill({ json: { chart, notice: '这次的进度和新解读不会写回原记录', retryNotice: null } })
    }
    if (parts[1] === 'charts' && parts[3] === 'corrections') return route.fulfill({ json: [...charts.values()].filter(chart => chart.sourceId === id).map(chart => chart.chartId) })
    if (parts[1] === 'charts' && parts.length === 3 && charts.has(id)) return route.fulfill({ json: charts.get(id) })
    if (parts[1] === 'history' && parts[3] === 'receipt') {
      const chart = charts.get(id)!
      return route.fulfill({ json: { kind: 'chart', version: chart.version, chart, receipt: 'a'.repeat(64) } })
    }
    if (parts[1] === 'history' && parts[3] === 'promotion') {
      const chart = charts.get(id)!
      return route.fulfill({ json: { version: chart.version, confirmation: 'e'.repeat(64), sourceId: resumes.at(-1), sourceVersion: 1, snapshot: { kind: 'chart', version: chart.version, chart } } })
    }
    if (parts[1] === 'history' && parts[3] === 'promote') {
      const branch = charts.get(id)!
      const sourceId = resumes.at(-1)!
      const chart = { ...branch, chartId: sourceId, version: 2 }
      charts.set(sourceId, chart)
      return route.fulfill({ json: { kind: 'chart', version: chart.version, chart, receipt: 'b'.repeat(64), claim: { id, version: branch.version } } })
    }
    if (parts[1] === 'charts' && parts[3] === 'receipt') return route.fulfill({ json: { saved: true } })
    if (path === '/interpretations') {
      const body = request.postDataJSON()
      interpretations.push(body)
      const chart = charts.get(body.chartId)!
      chart.initial = { text: '这份初读保留当时的日期和原文。', generatedAt: '2027-01-17', modelVersion: 'fixture-1', promptVersion: 'prompt-1', sourceJobId: 'job' }
      chart.version++
      return route.fulfill({ status: 202, json: { jobId: 'job' } })
    }
    if (path === '/jobs/job/events') return route.fulfill({ contentType: 'text/event-stream', body: 'data: ' + JSON.stringify({ attempt: 1, sequence: 1, type: 'complete', result: { text: charts.get('branch')?.initial?.text, generatedAt: '2027-01-17T00:00:00Z' } }) + '\n\n' })
    if (path === '/jobs/job') return route.fulfill({ json: { jobId: 'job', chartId: interpretations.at(-1)?.chartId, attempt: 1, status: 'complete', result: null, error: null } })
    return route.fulfill({ status: 404, json: {} })
  })
  return { creates, conversions, interpretations, resumes }
}

async function fillDate(page: Page, year: string, month: string, day: string) {
  await page.getByLabel('年', { exact: true }).fill(year)
  await page.getByLabel('月', { exact: true }).selectOption(month)
  await page.getByLabel('日', { exact: true }).selectOption(day)
}

test('换算保留同一天，未知时刻不补造，已保存初读跨月回看和更正', async ({ page }) => {
  const calls = await setup(page)
  await page.goto('/#bazi')
  await fillDate(page, '2023', '3', '22')
  await page.getByRole('button', { name: '农历', exact: true }).click()
  await expect(page.getByText('对应公历 2023 年 3 月 22 日')).toBeVisible()
  await expect(page.getByLabel('闰月')).toBeChecked()
  await expect(page.getByLabel('月', { exact: true })).toHaveValue('2')
  await expect(page.getByLabel('日', { exact: true })).toHaveValue('1')
  await page.getByRole('button', { name: '公历', exact: true }).click()
  await expect(page.getByLabel('日', { exact: true })).toHaveValue('22')
  expect(calls.conversions).toHaveLength(1)
  await page.getByRole('button', { name: '排出八字' }).click()
  await expect(page.getByRole('region', { name: '时柱', exact: true }).getByText('未知')).toBeVisible()
  await expect(page.getByText('明字 6 个')).toBeVisible()
  await page.getByRole('region', { name: '日柱', exact: true }).getByText('日主').click()
  await expect(page.getByRole('region', { name: '日柱', exact: true }).getByText(/^藏干 /)).toBeVisible()
  await expect(page.getByText(/已保存到此浏览器/)).toBeVisible()
  expect(calls.creates[0]?.time).toEqual({ precision: 'unknown' })
  await page.getByRole('button', { name: '听完整初读' }).click()
  await expect(page.getByText('这份初读保留当时的日期和原文。')).toBeVisible()
  await expect(page.getByText('盘面截至 2026-12-17')).toBeVisible()
  await expect(page.getByText('解读于 2027-01-17')).toBeVisible()
  await page.getByRole('button', { name: '预览要保存的更新' }).click()
  await page.getByRole('button', { name: '确认保存更新' }).click()
  await expect(page.getByText(/已保存到此浏览器/)).toBeVisible()
  await page.reload()
  await expect(page.getByText('这份初读保留当时的日期和原文。')).toBeVisible()
  expect(calls.interpretations).toHaveLength(1)
  expect(calls.creates).toHaveLength(1)
  expect(calls.resumes).toHaveLength(1)
  await page.getByText('预览分享', { exact: true }).click()
  const preview = page.getByLabel('分享预览')
  await expect(preview).toHaveText('夜渡塔罗 · 八字排盘')
  await page.getByLabel('加入四柱').check()
  await expect(preview).toContainText('时柱 未知')
  await page.getByRole('button', { name: '更正出生资料' }).click()
  await expect(page.getByLabel('年', { exact: true })).toHaveValue('')
  await fillDate(page, '2023', '3', '22')
  await page.getByRole('button', { name: '精确到分钟' }).click()
  await page.getByLabel('北京时间', { exact: true }).fill('23:50')
  await page.getByRole('button', { name: '确认，生成新盘' }).click()
  await expect(page.getByRole('heading', { name: '更正前后' })).toBeVisible()
  await page.getByRole('button', { name: '确认保存新版' }).click()
  await expect(page.getByText(/已保存到此浏览器/)).toBeVisible()
  expect(calls.creates[1]?.time).toEqual({ precision: 'minute', hour: 23, minute: 50 })
  await page.getByRole('link', { name: '查看原盘' }).click()
  await expect(page.getByText('这份初读保留当时的日期和原文。')).toBeVisible()
  await page.getByRole('button', { name: '给朋友再排一盘' }).click()
  await expect(page.getByLabel('年', { exact: true })).toHaveValue('')
  await page.getByRole('button', { name: '只知时辰' }).click()
  await page.getByLabel('时辰', { exact: true }).selectOption('0')
  await fillDate(page, '2000', '2', '4')
  await page.getByRole('button', { name: '排出八字' }).click()
  await expect(page.getByRole('heading', { name: '候选 1' })).toBeVisible()
  expect(calls.creates[2]?.time).toEqual({ precision: 'branch', branch: 0 })
  expect(charts.get('chart-3')?.sourceId).toBeNull()
  const transient = await page.evaluate(() => JSON.stringify({ localStorage, sessionStorage }))
  expect(transient).not.toContain('2023')
  expect(transient).not.toContain('23:50')
})

test('无效闰月在换算时得到反馈，窄屏保留可用表单', async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/#bazi')
  await page.getByRole('button', { name: '农历', exact: true }).click()
  await fillDate(page, '2023', '3', '1')
  await page.getByLabel('闰月').check()
  await page.getByRole('button', { name: '公历', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('闰月必须真实存在')
  expect(await page.locator('.chart-desk').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
})

const legacyText = '要说明的是，这里只有四柱、五行计数和大运列表，没有性别、出生地，也没有你想问的具体事，所以我只能按结构讲倾向，不能落到某一件吉凶上。\n\n先从手上的事情看起。'
const structuredText = '【命盘】\n把眼前的事分清轻重。\n\n【当下】先守住每周固定的休息时间。\n\n这一段仍要保留。\n\n【提醒】\n大额支出前把每月现金流列清楚。'
const savedText = (text: string, promptVersion: string): CompletedText => ({
  text, promptVersion, generatedAt: '2026-12-17', modelVersion: 'fixture-1',
})

async function submitWithSex(page: Page, exact = true) {
  await page.goto('/#bazi')
  await fillDate(page, '2005', '12', '23')
  await page.getByLabel('起运性别').selectOption('female')
  if (exact) {
    await page.getByRole('button', { name: '精确到分钟' }).click()
    await page.getByLabel('北京时间', { exact: true }).fill('08:37')
  }
  await page.getByLabel('北京时间 UTC+08').locator('summary').click()
  await expect(page.getByText(/无须填写出生城市/)).toBeVisible()
  await page.getByRole('button', { name: '排出八字' }).click()
}

test('旧初读回看保留原文，勘误和大运辅助阅读不发起 AI', async ({ page }) => {
  const calls = await setup(page, savedText(legacyText, 'chart-1'))
  await submitWithSex(page)
  await expect(page.getByText('起运已使用所选性别。原始选项不会发给 AI。', { exact: true })).toBeVisible()
  expect(calls.creates[0]?.sex).toBe('female')
  await expect(page.getByText(/已保存到此浏览器/)).toBeVisible()
  await page.reload()
  await expect(page.getByText('初读勘误')).toBeVisible()
  await expect(page.getByText(/原盘起运已使用所选性别。.*无须填写出生地。/)).toBeVisible()
  expect(await page.locator('.chart-initial .chart-prose').first().textContent()).toBe(legacyText)
  for (const label of ['回望', '当下', '往后']) {
    await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible()
  }
  await expect(page.getByText(/2020-06-18 起.*2030-06-18 交运/)).toBeVisible()
  await captureReading(page, 'legacy-desktop.png')
  expect(calls.interpretations).toHaveLength(0)
})

test('新版初读显示分段，保留段落并补充未覆盖的大运', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  const calls = await setup(page, savedText(structuredText, 'chart-2'))
  await submitWithSex(page)
  for (const label of ['命盘', '当下', '提醒', '回望', '往后']) {
    await expect(page.getByRole('heading', { name: label, exact: true })).toHaveCount(1)
  }
  await expect(page.getByText('这一段仍要保留。')).toBeVisible()
  await expect(page.getByText('先守住每周固定的休息时间。')).toHaveCount(1)
  expect(await page.locator('.chart-initial').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await captureReading(page, 'structured-mobile.png')
  expect(calls.interpretations).toHaveLength(0)
})

test('选了性别但时刻不精确时不虚构大运', async ({ page }) => {
  const calls = await setup(page, savedText('【命盘】\n时柱未知，先看已知三柱。', 'chart-2'))
  await submitWithSex(page, false)
  expect(calls.creates[0]?.sex).toBe('female')
  await expect(page.getByText(/起运未定/)).toBeVisible()
  await expect(page.getByRole('heading', { name: '大运辅助阅读' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '当下' })).toHaveCount(0)
})

test('旧初读提到性别限制时不显示勘误', async ({ page }) => {
  await setup(page, savedText('这种传统说法没有性别限制。', 'chart-1'))
  await submitWithSex(page)
  await expect(page.getByText('这种传统说法没有性别限制。')).toBeVisible()
  await expect(page.getByText('初读勘误')).toHaveCount(0)
})

async function captureReading(page: Page, file: string) {
  const directory = process.env.NF_CHART_SCREENSHOTS
  if (directory) {
    await page.getByRole('region', { name: '初读', exact: true }).screenshot({
      path: join(directory, file), animations: 'disabled',
    })
  }
}
