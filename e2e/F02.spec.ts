/** 检查跨日领取、原局兑换、接话与追问，以及事件续传、展示确认和重试。 */

import { expect, test, type Page } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'
import { groupedReading } from './fixtures.js'
import { initialState, reduceEvent } from '../web/table/stream.js'

async function openReader(page: Page) {
  await page.getByRole('button', { name: '听 AI 解牌', exact: true }).click()
}

test('跨午夜须确认新的上海日期', async ({ page }) => {
  const days: string[] = []
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/daily')) {
      days.push(route.request().postDataJSON().expectedDay)
      return route.fulfill(
        days.length === 1
          ? { status: 409, json: { shanghaiDay: '2030-01-02' } }
          : { json: { shanghaiDay: '2030-01-02', claimed: true } },
      )
    }
    return route.fulfill({
      json: path.endsWith('/catalog')
        ? createCatalog({
            deckVersion: 'fixture',
            meaningVersion: 'fixture',
            imageManifestVersion: 'fixture',
          })
        : { kind: 'guest', id: 'guest', roles: [] },
    })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '每日一牌' }).click({ timeout: 3000 })
  await page.getByRole('button', { name: '领取今日一牌' }).click()
  await page.getByRole('button', { name: '领取 2030-01-02 的牌' }).click()
  await expect(page.getByText('当日已领取。')).toBeVisible()
  expect(days).toHaveLength(2)
  expect(days[1]).toBe('2030-01-02')
})

test('原局兑换、跳过等待、接话和刷新合读', async ({ page }) => {
  const fixture = await groupedReading(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: '渡口 正位' })).toBeVisible()
  expect(fixture.calls).toEqual([])
  await openReader(page)
  await page.getByText('兑换体验码', { exact: true }).click()
  await page.getByLabel('体验码', { exact: true }).fill('A'.repeat(43))
  await page.getByRole('button', { name: '兑换', exact: true }).click()
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await expect(page.getByText('正在解读：渡口')).toBeVisible()
  await page.getByLabel('接话', { exact: true }).fill('只是搬家。')
  await page.getByRole('button', { name: '接话并翻下一张' }).click()
  await expect(page.getByRole('button', { name: '灯塔 正位' })).toBeVisible()
  await page.getByRole('button', { name: '直接合读' }).click()
  await expect(
    page.getByText('三张牌的测试合读', { exact: true }),
  ).toBeVisible()
  await page.reload()
  await expect(page.getByText('你说：只是搬家。')).toBeVisible()
  await expect(
    page.getByText('三张牌的测试合读', { exact: true }),
  ).toBeVisible()
  for (const name of fixture.deck)
    await expect(
      page.getByRole('button', { name: name + ' 正位' }),
    ).toBeVisible()
  expect(fixture.calls.filter((c) => c === 'final')).toHaveLength(1)
  expect(fixture.counts()).toEqual({ grants: 1, baseUsed: 1 })
  expect(
    await page.evaluate(() => JSON.stringify(sessionStorage)),
  ).not.toContain('只是搬家')
})

test('同一任务拒绝重复事件和旧尝试', () => {
  const first = {
    type: 'section' as const,
    attempt: 1,
    sequence: 2,
    text: '第一轮',
  }
  const state = reduceEvent(initialState, first)
  expect(reduceEvent(state, first)).toBe(state)
  const newer = reduceEvent(state, {
    type: 'status',
    attempt: 2,
    sequence: 1,
    status: 'running',
  })
  expect(newer.text).toBe('')
  expect(reduceEvent(newer, { ...first, sequence: 3 })).toBe(newer)
})

test('同轮断线续传、完整结果入屏后确认、失败用原任务重试', async ({ page }) => {
  await groupedReading(page)
  let streams = 0,
    retries = 0,
    acks = 0
  const cursors: (string | undefined)[] = []
  await page.route('**/api/v1/jobs/job1/events', async (route) => {
    cursors.push(route.request().headers()['last-event-id'])
    streams++
    const event =
      streams === 1
        ? { attempt: 1, sequence: 1, type: 'status', status: 'running' }
        : !retries
          ? { attempt: 1, sequence: 2, type: 'status', status: 'failed' }
          : {
              attempt: 2,
              sequence: 1,
              type: 'complete',
              result: { text: '可见的本轮结果', generatedAt: '2026-12-17' },
              eventIds: ['memory-one'],
              ackTarget: {
                target: { kind: 'reading', id: 'reading-one', version: 1 },
                turn: 't1',
              },
            }
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(event) + '\n\n',
    })
  })
  await page.route('**/api/v1/jobs/job1/retry', (route) => {
    retries++
    return route.fulfill({ json: { jobId: 'job1' } })
  })
  await page.route(
    '**/api/v1/memories/events/memory-one/ack',
    async (route) => {
      expect(
        await page.getByText('可见的本轮结果', { exact: true }).isVisible(),
      ).toBe(true)
      expect(route.request().postDataJSON().turn).toBe('t1')
      acks++
      return route.fulfill({ status: 204 })
    },
  )
  await page.goto('/')
  await openReader(page)
  await page.getByText('兑换体验码', { exact: true }).click()
  await page.getByLabel('体验码', { exact: true }).fill('B'.repeat(43))
  await page.getByRole('button', { name: '兑换', exact: true }).click()
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await page.getByRole('button', { name: '原局重试' }).click()
  expect(cursors.slice(0, 2)).toEqual([undefined, '1:1'])
  const result = page.getByText('可见的本轮结果', { exact: true })
  await result.scrollIntoViewIfNeeded()
  await expect.poll(() => acks).toBe(1)
  expect(retries).toBe(1)
})

test('停留只记接话，明确授权后另发一次追加解读', async ({ page }) => {
  const fixture = await groupedReading(page)
  await page.goto('/')
  await openReader(page)
  await page.getByLabel('接话', { exact: true }).fill('先记下来')
  await page.getByRole('button', { name: '停留接话' }).click()
  await expect(page.getByText('你说：先记下来')).toBeVisible()
  expect(fixture.calls).toEqual([])
  await openReader(page)
  await page.getByText('兑换体验码', { exact: true }).click()
  await page.getByLabel('体验码', { exact: true }).fill('C'.repeat(43))
  await page.getByRole('button', { name: '兑换', exact: true }).click()
  await page.getByLabel('接话', { exact: true }).fill('再说一句')
  const follow = page.getByRole('button', { name: '请解牌人接一句' })
  await expect(follow).toBeDisabled()
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await follow.click()
  await expect.poll(() => fixture.calls).toEqual(['follow_up'])
  await expect(page.getByText('你说：再说一句')).toBeVisible()
  await expect(page.getByRole('button', { name: '灯塔 正位' })).toHaveCount(0)
})

test('每日未确认保存选择在刷新后仍锁定', async ({ page }) => {
  await groupedReading(page)
  await page.route('**/api/v1/daily', (route) => route.abort())
  await page.goto('/')
  await page.getByRole('button', { name: '每日一牌' }).click()
  const save = page.getByLabel('保存解读', { exact: true })
  await save.uncheck()
  await page.getByRole('button', { name: '领取今日一牌' }).click()
  await expect(save).toBeDisabled({ timeout: 1200 })
  await page.reload()
  await page.getByRole('button', { name: '每日一牌' }).click()
  await expect(save).not.toBeChecked()
  await expect(save).toBeDisabled()
})

test('入局历史和当前同文任务按版本显示，读回失败可只读重试', async ({
  page,
}) => {
  const fixture = await groupedReading(page)
  let finished = false,
    failed = false
  const reading = {
    id: 'reading-one',
    spread: { id: 'three', version: '1' },
    shown: 1,
    turn: 't1',
    version: 4,
    question: null,
    labels: [],
    contentVersion: 'fixture',
    currentJobId: 'job-current',
    cards: [
      {
        id: 'card0',
        positionId: 'present',
        name: '渡口',
        orientation: 'upright',
        cues: [],
      },
    ],
  }
  const prior = {
    id: 'prior-job',
    revision: 2,
    turn: 'old',
    purpose: 'group',
    shown: 1,
    completed: { text: '同一句解读', generatedAt: '2026-12-17' },
  }
  await page.route('**/api/v1/readings/reading-one', (route) => {
    if (finished && !failed) {
      failed = true
      return route.fulfill({ status: 503, json: {} })
    }
    return route.fulfill({
      json: {
        reading,
        answers: [{ turn: 'old', revision: 3, answer: '这次换个角度' }],
        interpretations: finished
          ? [prior, { ...prior, id: 'job-current', revision: 4, turn: 't1' }]
          : [prior],
      },
    })
  })
  let deliver!: () => void
  const ready = new Promise<void>((r) => {
    deliver = r
  })
  await page.route('**/api/v1/jobs/job-current/events', async (route) => {
    await ready
    finished = true
    return route.fulfill({
      contentType: 'text/event-stream',
      body:
        'data: ' +
        JSON.stringify({
          attempt: 1,
          sequence: 1,
          type: 'complete',
          result: { text: '同一句解读', generatedAt: '2026-12-17' },
        }) +
        '\n\n',
    })
  })
  await page.goto('/')
  await expect(page.getByText('你说：这次换个角度')).toBeVisible()
  deliver()
  await expect(
    page.getByRole('button', { name: '重新读取本局记录' }),
  ).toBeVisible()
  await expect(page.getByText('同一句解读', { exact: true })).toHaveCount(2)
  await page.getByRole('button', { name: '重新读取本局记录' }).click()
  await expect(
    page.getByRole('button', { name: '重新读取本局记录' }),
  ).toHaveCount(0)
  await expect(
    page.locator('.reading-panel p').filter({ hasText: /同一句解读|你说：/ }),
  ).toHaveText(['同一句解读', '你说：这次换个角度', '同一句解读'])
  expect(fixture.calls).toEqual([])
})

test('追加额度暂不可用，重试复用已保存的接话与命令', async ({ page }) => {
  const fixture = await groupedReading(page)
  const keys: string[] = []
  await page.route('**/api/v1/interpretations', (route) => {
    expect(route.request().postDataJSON()).toMatchObject({
      purpose: 'follow_up',
      answer: '保留我的更正',
      turn: 't2',
      expectedVersion: 2,
    })
    keys.push(route.request().headers()['idempotency-key']!)
    return route.fulfill(
      keys.length === 1
        ? { status: 429, json: {} }
        : { status: 202, json: { jobId: 'job9' } },
    )
  })
  await page.goto('/')
  await openReader(page)
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByLabel('接话', { exact: true }).fill('保留我的更正')
  await page.getByRole('button', { name: '请解牌人接一句' }).click()
  await expect(page.getByRole('alert')).toContainText('接话已保存')
  await expect(page.getByText('你说：保留我的更正')).toBeVisible()
  await page.getByRole('button', { name: '重试追问' }).click()
  await expect(page.getByRole('button', { name: '重试追问' })).toHaveCount(0)
  expect(keys).toHaveLength(2)
  expect(keys[1]).toEqual(keys[0])
  expect(fixture.answers).toHaveLength(1)
})

test('静止视口在合读完成后重试仍在途的分段确认', async ({ page }) => {
  await groupedReading(page)
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let acknowledge!: () => void
  const firstAck = new Promise<void>((resolve) => {
    acknowledge = resolve
  })
  let connects = 0,
    acks = 0
  const source = {
    eventIds: ['once'],
    ackTarget: {
      target: { kind: 'reading', id: 'reading-one', version: 1 },
      turn: 't1',
    },
  }
  await page.route('**/api/v1/jobs/job1/events', async (route) => {
    connects++
    if (connects > 1) await firstAck
    const event =
      connects === 1
        ? { type: 'section', attempt: 1, sequence: 1, text: '原句', ...source }
        : {
            type: 'complete',
            attempt: 1,
            sequence: 2,
            result: { text: '原句与最后一句', generatedAt: '2026-12-17' },
            ...source,
          }
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(event) + '\n\n',
    })
  })
  await page.route('**/memories/events/once/ack', async (route) => {
    acks++
    if (acks === 1) {
      acknowledge()
      await held
      return route.fulfill({ status: 503 })
    }
    return route.fulfill({ status: 204 })
  })
  await page.goto('/')
  await openReader(page)
  await page.getByText('兑换体验码', { exact: true }).click()
  await page.getByLabel('体验码', { exact: true }).fill('A'.repeat(43))
  await page.getByRole('button', { name: '兑换', exact: true }).click()
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await page.getByText('原句', { exact: true }).scrollIntoViewIfNeeded()
  await expect(page.getByText('与最后一句', { exact: true })).toBeVisible()
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  release()
  await expect.poll(() => acks, { timeout: 3500 }).toBe(2)
})

test('牌桌上一处开启解牌，阅读说明及兑码期间均不启动解读', async ({ page }) => {
  const fixture = await groupedReading(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: '渡口 正位' })).toBeVisible()
  await expect(page.getByLabel('接话', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: /发送给 AI/ })).toHaveCount(0)
  await expect(page.getByText('兑换体验码', { exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '听 AI 解牌' }).click()
  await expect(page.getByText(/已翻开的牌面/)).toBeVisible()
  await page.getByText('兑换体验码', { exact: true }).click()
  await page.getByLabel('体验码', { exact: true }).fill('A'.repeat(43))
  await page.getByRole('button', { name: '兑换', exact: true }).click()
  await expect(page.getByText(/兑换成功/)).toBeVisible()
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  expect(fixture.calls).toEqual([])
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await expect(page.getByText('正在解读：渡口')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /发送给 AI/ })).toHaveCount(0)
  expect(fixture.calls).toEqual(['group'])
})

test('已有授权的每日一牌在原局读解，刷新恢复且不重复申请', async ({ page }) => {
  const fixture = await groupedReading(page, { daily: true, entitled: true })
  await page.goto('/')
  await page.getByRole('button', { name: '每日一牌', exact: true }).click()
  await page.getByRole('button', { name: '领取今日一牌' }).click()
  await expect(page.getByRole('button', { name: '渡口 正位' })).toBeVisible()
  expect(fixture.calls).toEqual([])
  await openReader(page)
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByRole('button', { name: '开始解读', exact: true }).click()
  await expect(page.getByText('每日一牌的测试解读', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '牌桌', exact: true }).click()
  await page.getByRole('button', { name: '每日一牌', exact: true }).click()
  await expect(page.getByText('每日一牌的测试解读', { exact: true })).toBeVisible()
  await page.reload()
  await page.getByRole('button', { name: '每日一牌', exact: true }).click()
  await expect(page.getByRole('button', { name: '渡口 正位' })).toBeVisible()
  await expect(page.getByText('每日一牌的测试解读', { exact: true })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /发送给 AI/ })).toHaveCount(0)
  expect(fixture.calls).toEqual(['final'])
  expect(fixture.counts()).toEqual({ grants: 0, baseUsed: 1 })
})

test('无额度时仍可翻牌，也可在原局兑换后重试', async ({ page }) => {
  const fixture = await groupedReading(page)
  await page.goto('/')
  await openReader(page)
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await expect(page.getByRole('alert')).toContainText('体验额度不可用')
  await expect(page.getByRole('button', { name: '翻开下一张' })).toBeEnabled()
  await page.getByLabel('体验码', { exact: true }).fill('A'.repeat(43))
  await page.getByRole('button', { name: '兑换', exact: true }).click()
  await expect(page.getByText(/兑换成功/)).toBeVisible()
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await expect(page.getByText('正在解读：渡口')).toBeVisible()
  expect(fixture.calls).toEqual(['group'])
  expect(fixture.counts().grants).toBe(1)
})

test('解牌中暂停后续 AI，当前解读可完成，静默翻牌和刷新不再申请', async ({ page }) => {
  const fixture = await groupedReading(page, { entitled: true })
  let deliver!: () => void
  const ready = new Promise<void>((resolve) => { deliver = resolve })
  await page.route('**/api/v1/jobs/job1/events', async (route) => {
    await ready
    fixture.complete('job1', '第一轮已发出的原话')
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify({ type: 'complete', attempt: 1, sequence: 1,
        result: { text: '第一轮已发出的原话', generatedAt: '2026-12-20' } }) + '\n\n',
    })
  })
  await page.goto('/')
  await openReader(page)
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await expect(page.getByText('正在解读：渡口')).toBeVisible()
  await page.getByRole('button', { name: '暂停 AI 解读' }).click()
  deliver()
  await expect(page.getByText('第一轮已发出的原话', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '翻开下一张' }).click()
  await expect(page.getByRole('button', { name: '灯塔 正位' })).toBeVisible()
  await page.reload()
  await expect(page.getByText('第一轮已发出的原话', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '继续 AI 解读' })).toBeVisible()
  await page.getByRole('button', { name: '继续 AI 解读' }).click()
  await expect(page.getByRole('checkbox', { name: /发送给 AI/ })).not.toBeChecked()
  expect(fixture.calls).toEqual(['group'])
})

test('暂停并刷新后，原局重试须重新授权才发送请求', async ({ page }) => {
  const fixture = await groupedReading(page, { entitled: true })
  let retries = 0
  await page.route('**/api/v1/jobs/job1/events', (route) => {
    const event = retries
      ? { type: 'complete', attempt: 2, sequence: 1,
          result: { text: '重新授权后的原局解读', generatedAt: '2026-12-20' } }
      : { type: 'status', attempt: 1, sequence: 1, status: 'failed' }
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'data: ' + JSON.stringify(event) + '\n\n',
    })
  })
  await page.route('**/api/v1/jobs/job1/retry', (route) => {
    expect(route.request().method()).toBe('POST')
    retries++
    return route.fulfill({ json: { jobId: 'job1' } })
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const consent = page.getByRole('checkbox', { name: /发送给 AI/ })
  const retry = button('原局重试')
  await page.goto('/')
  await openReader(page)
  await consent.check()
  await button('开始本组解读').click()
  await expect(retry).toBeEnabled()

  await button('暂停 AI 解读').click()
  await expect(retry).toBeDisabled()
  await retry.click({ force: true })
  expect(retries).toBe(0)

  await page.reload()
  await expect(retry).toBeDisabled()
  await retry.click({ force: true })
  await button('继续 AI 解读').click()
  await expect(consent).not.toBeChecked()
  await expect(retry).toBeDisabled()
  expect(retries).toBe(0)

  await consent.check()
  await expect(retry).toBeEnabled()
  expect(retries).toBe(0)
  await retry.click()
  await expect(page.getByText('重新授权后的原局解读', { exact: true })).toBeVisible()
  expect(retries).toBe(1)
  expect(fixture.calls).toEqual(['group'])
})

test('塔罗分段完整入屏后才确认，完成时直接展示全文', async ({ page }) => {
  await groupedReading(page)
  await page.clock.install()
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window)
    window.fetch = (input, options) => {
      if (input !== '/api/v1/jobs/job1/events') return fetchOriginal(input, options)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          document.addEventListener('fixture-job-event', event => {
            controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify((event as CustomEvent).detail) + '\n\n'))
          })
          document.documentElement.dataset.fixtureStream = 'ready'
        },
      })
      return Promise.resolve(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
    }
  })
  const lead = '先看手边的线索。'
  const text = lead + '再把问题放回当下。最后选一件做得到的事。'
  const rest = '完整结果还会留下这一段。可以等看完再作决定。'
  const target = { target: { kind: 'reading', id: 'reading-one', version: 1 }, turn: 't1' }
  let acks = 0
  await page.route('**/api/v1/memories/events/paced-memory/ack', async route => {
    expect(route.request().postDataJSON()).toEqual(target)
    acks++
    return route.fulfill({ status: 204 })
  })
  await page.goto('/')
  await openReader(page)
  await page.getByText('兑换体验码', { exact: true }).click()
  await page.getByLabel('体验码', { exact: true }).fill('P'.repeat(43))
  await page.getByRole('button', { name: '兑换', exact: true }).click()
  await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
  await page.getByRole('button', { name: '开始本组解读' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-fixture-stream', 'ready')
  await page.clock.pauseAt(new Date(Date.now() + 300))
  const send = (event: object) => page.evaluate(event => document.dispatchEvent(
    new CustomEvent('fixture-job-event', { detail: { attempt: 1, ...event } })), event)
  await send({ type: 'status', status: 'running', sequence: 1 })
  await send({ type: 'section', sequence: 2, text, eventIds: ['paced-memory'], ackTarget: target })
  const passage = page.locator('.reader-passage')
  await expect(passage).toHaveText(lead)
  await passage.evaluate(node => node.scrollIntoView({ block: 'center' }))
  await page.clock.runFor(200)
  await expect(passage).toHaveText(lead + '再把问题放回当下。')
  expect(acks).toBe(0)
  await send({ type: 'section', sequence: 3, text: rest })
  await send({ type: 'complete', sequence: 4, result: { text: text + '\n\n' + rest, generatedAt: '2026-12-17' } })
  await expect(passage).toContainText(rest)
  await expect(page.getByRole('button', { name: '直接显示' })).toHaveCount(0)
  await expect.poll(() => acks).toBe(1)
})
