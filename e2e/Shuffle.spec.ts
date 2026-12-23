/** 使用本地抽牌服务验证拖动、点选、键盘操作以及重洗取消、失败与成功后的状态。 */

import { expect, test, type Locator, type Page } from '@playwright/test'
import type { ReadingView, SessionView } from '../contracts/models.js'

const origin = 'http://127.0.0.1:5173'
test.skip(process.env.NF_LIVE_DECK !== '1', 'Requires the local draw-only API and release deck')
test.use({ viewport: { width: 390, height: 844 } })

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const card = (page: Page, position: number) => button(page, '选择第 ' + position + ' 张')
const deck = (page: Page) => page.getByRole('group', { name: '牌堆', exact: true })
const question = '今夜坐哪班船？'
const postResponse = (page: Page, suffix: string) => page.waitForResponse(response =>
  response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith(suffix))

async function openDeck(page: Page) {
  await page.goto(origin)
  await page.getByLabel('你的问题（可留空）').fill(question)
  const response = postResponse(page, '/api/v1/sessions')
  await button(page, '开始抽牌').click()
  const started = await response
  expect(started.status()).toBe(201)
  return await started.json() as Extract<SessionView, { selectionIds: string[] }>
}

async function dragStart(target: Locator) {
  await target.scrollIntoViewIfNeeded()
  const box = await target.boundingBox()
  if (!box) throw new Error('The deck must be visible before swiping')
  return { x: Math.round(box.x + box.width * 0.77), y: Math.round(box.y + box.height / 2) }
}

const scrolled = (target: Locator) => target.evaluate(el => el.scrollLeft)

test('鼠标拖动不选牌，键盘和滑杆可在 78 张间往返并按点击顺序翻开', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const session = await openDeck(page)
  const strip = deck(page)
  await expect(strip.getByRole('button')).toHaveCount(78)
  await expect(page.getByRole('button', { name: /^(上一页|下一页)$/ })).toHaveCount(0)
  const range = page.getByRole('slider', { name: '牌堆位置' })
  await range.press('Home')
  const start = await dragStart(strip)
  const initialScroll = await scrolled(strip)
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x - 150, start.y, { steps: 10 })
  await page.mouse.up()
  await expect.poll(() => scrolled(strip)).toBeGreaterThan(initialScroll)
  await expect(strip.locator('[aria-pressed="true"]')).toHaveCount(0)

  await range.press('End')
  await expect(card(page, 78)).toBeInViewport()
  await card(page, 78).click()
  await expect(card(page, 78)).toHaveAttribute('aria-pressed', 'true')
  await card(page, 78).press('Home')
  await expect(card(page, 1)).toBeFocused()
  await page.keyboard.press('Space')
  await expect(card(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await card(page, 40).click()
  await expect(card(page, 40)).toHaveAttribute('aria-pressed', 'true')

  const next = postResponse(page, '/sessions/' + session.sessionId + '/reveal')
  await button(page, '直接合读').click()
  const response = await next
  expect(response.status()).toBe(200)
  expect(response.request().postDataJSON().selectionIds)
    .toEqual([77, 0, 39].map(position => session.selectionIds[position]))
  const reading = await response.json() as ReadingView
  expect(reading.question).toBe(question)
  const identities = reading.cards.map(face => face.id)
  expect(identities).toHaveLength(3)
  expect(new Set(identities).size).toBe(3)
  await expect(page.locator('.token-button:visible')).toHaveCount(3)
  for (const [index, face] of reading.cards.entries())
    await expect(page.locator('.token-button:visible').nth(index)).toHaveAccessibleName('放大' + face.name)
})

test('取消和失败保留选牌，洗牌期间阻止再次提交，成功后启用新牌堆', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const original = await openDeck(page)
  const path = '/api/v1/sessions/' + original.sessionId + '/reshuffle'
  const shuffle = button(page, '重新洗牌')
  const confirm = button(page, '确认洗牌')
  const chosen = card(page, 1)
  let calls = 0
  let releaseRequest!: () => void
  const waiting = new Promise<void>(resolve => { releaseRequest = resolve })
  await page.route('**/sessions/*/reshuffle', async route => {
    calls++
    if (calls === 1) return route.fulfill({ status: 503 })
    await waiting
    await route.continue()
  })
  await chosen.click()
  await button(page, '自动补齐').click()
  await shuffle.click()
  await button(page, '取消').click()
  await expect(chosen).toHaveAttribute('aria-pressed', 'true')
  expect(calls).toBe(0)

  await shuffle.click()
  const fail = postResponse(page, path)
  await confirm.click()
  expect((await fail).status()).toBe(503)
  await expect(page.getByRole('alert')).toContainText('仍保留你的选择')
  await expect(chosen).toHaveAttribute('aria-pressed', 'true')
  await expect(chosen).toBeEnabled()
  await expect(button(page, '直接合读')).toBeEnabled()

  const replacementResponse = postResponse(page, path)
  await button(page, '重试洗牌').click()
  await confirm.click()
  try {
    await expect.poll(() => calls).toBe(2)
    await expect(page.locator('.picker')).toHaveAttribute('aria-busy', 'true')
    await expect(page.locator('.deck-packets')).toBeVisible()
    await expect(chosen).toBeDisabled()
    await expect(shuffle).toBeDisabled()
    await expect(button(page, '直接合读')).toBeDisabled()
    // Try pressing shuffle again while the real server response is delayed.
    const box = await shuffle.boundingBox()
    if (!box) throw new Error('The shuffle button must stay visible')
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
    expect(calls).toBe(2)
  } finally {
    releaseRequest()
  }
  const response = await replacementResponse
  expect(response.status()).toBe(201)
  const replacement = await response.json() as Extract<SessionView, { selectionIds: string[] }>
  expect(replacement.sessionId).not.toBe(original.sessionId)
  expect(replacement.selectionIds).toHaveLength(78)
  expect(replacement.selectionIds).not.toEqual(original.selectionIds)
  await expect(chosen).toBeEnabled()
  await expect(chosen).toHaveAttribute('aria-pressed', 'false')
  await expect(button(page, '直接合读')).toBeDisabled()
  expect(calls).toBe(2)
})

test.describe('触屏', () => {
  test.use({ hasTouch: true, isMobile: true })

  test('触摸拖动横移牌堆，轻点才选牌', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium touch input')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const session = await openDeck(page)
    const strip = deck(page)
    const range = page.getByRole('slider', { name: '牌堆位置' })
    await range.press('Home')
    const start = await dragStart(strip)
    const initialScroll = await scrolled(strip)
    const cdp = await page.context().newCDPSession(page)
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] })
      for (const distance of [25, 60, 100, 150])
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove', touchPoints: [{ x: start.x - distance, y: start.y }],
        })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await cdp.detach()
    }
    await expect.poll(() => scrolled(strip)).toBeGreaterThan(initialScroll)
    await expect(strip.locator('[aria-pressed="true"]')).toHaveCount(0)
    await range.press('End')
    await expect(card(page, 78)).toBeInViewport()
    await card(page, 78).tap()
    await expect(card(page, 78)).toHaveAttribute('aria-pressed', 'true')
    await card(page, 78).tap()
    await expect(card(page, 78)).toHaveAttribute('aria-pressed', 'false')

    const next = postResponse(page, '/sessions/' + session.sessionId + '/reshuffle')
    await button(page, '重新洗牌').tap()
    expect((await next).status()).toBe(201)
    await expect(button(page, '确认洗牌')).toHaveCount(0)
    await expect(page.getByText('已重新洗牌。')).toBeAttached()
  })
})
