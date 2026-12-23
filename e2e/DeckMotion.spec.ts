/** 检查牌堆自动往返、标签页切换、鼠标与触屏接管及减少动态效果偏好。 */

import { expect, test, type Locator, type Page } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'

const catalog = createCatalog({
  deckVersion: 'fixture',
  meaningVersion: 'published',
  imageManifestVersion: 'fixture',
})
const session = {
  sessionId: 'motion-deck',
  selectionIds: Array.from({ length: 78 }, (_, i) => `card-${i}`),
  expiresAt: '2099-01-01T00:00:00Z',
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const offset = (deck: Locator) => deck.evaluate((element) => element.scrollLeft)

async function openDeck(page: Page, input: 'keyboard' | 'mouse' | 'touch' = 'keyboard') {
  const start = button(page, '开始抽牌')
  if (input === 'keyboard') await start.press('Enter')
  else {
    const box = (await start.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    if (input === 'touch') await page.touchscreen.tap(x, y)
    else await page.mouse.click(x, y)
  }
  const deck = page.getByRole('group', { name: '牌堆', exact: true })
  await expect(deck.getByRole('button')).toHaveCount(78)
  return deck
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.clock.install({ time: new Date('2026-12-17T12:00:00Z') })
  await page.clock.pauseAt(new Date('2026-12-17T12:01:00Z'))
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/catalog')) return route.fulfill({ json: catalog })
    if (path.endsWith('/auth/session')) return route.fulfill({ json: { id: 'guest', kind: 'guest', roles: [] } })
    if (path.endsWith('/sessions')) return route.fulfill({ status: 201, json: session })
    return route.fulfill({ status: 404 })
  })
  await page.goto('/')
  await expect(button(page, '开始抽牌')).toBeEnabled()
})

test('牌堆在悬停前持续缓慢滚动', async ({ page }) => {
  const deck = await openDeck(page, 'mouse')
  const start = await offset(deck)
  await page.clock.runFor(3000)
  const first = await offset(deck)
  expect(first - start).toBeGreaterThan(80)
  expect(first - start).toBeLessThan(112)
  await page.clock.runFor(3500)
  const later = await offset(deck)
  expect(later - first).toBeGreaterThan(97)
  expect(later - first).toBeLessThan(127)
  await expect(deck.locator('[aria-pressed="true"]')).toHaveCount(0)
})

test('牌堆在两端减速后沿原顺序折返', async ({ page }) => {
  const deck = await openDeck(page)
  await page.clock.runFor(100)
  const max = await deck.evaluate(element => {
    const max = element.scrollWidth - element.clientWidth
    element.scrollLeft = max - 12
    return max
  })
  await page.clock.runFor(400)
  const nearEnd = await offset(deck)
  expect(nearEnd).toBeGreaterThan(max - 5)
  expect(nearEnd).toBeLessThanOrEqual(max)
  await page.clock.runFor(1000)
  expect(await offset(deck)).toBeLessThan(nearEnd - 9)

  await deck.evaluate(element => { element.scrollLeft = 12 })
  await page.clock.runFor(400)
  const nearStart = await offset(deck)
  expect(nearStart).toBeLessThan(5)
  expect(nearStart).toBeGreaterThanOrEqual(0)
  await page.clock.runFor(1000)
  expect(await offset(deck)).toBeGreaterThan(nearStart + 9)
  await expect(deck.getByRole('button').first()).toHaveAccessibleName('选择第 1 张')
  await expect(deck.getByRole('button').last()).toHaveAccessibleName('选择第 78 张')
})

test('标签页隐藏时暂停，返回后从原位置继续', async ({ page }) => {
  const deck = await openDeck(page)
  await page.clock.runFor(500)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const paused = await offset(deck)
  await page.clock.runFor(5000)
  expect(await offset(deck)).toBe(paused)
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(500)
  expect(await offset(deck) - paused).toBeGreaterThan(10)
  expect(await offset(deck) - paused).toBeLessThan(20)
})

test('鼠标进入牌堆即停止，移开后也不继续', async ({ page }) => {
  const deck = await openDeck(page)
  const start = await offset(deck)
  await page.clock.runFor(1000)
  const moving = await offset(deck)
  expect(moving).toBeGreaterThan(start + 10)
  const box = (await deck.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.clock.runFor(500)
  expect(await offset(deck)).toBe(moving)
  await page.mouse.move(1, 1)
  await page.clock.runFor(3500)
  expect(await offset(deck)).toBe(moving)
  const slider = page.getByRole('slider', { name: '牌堆位置' })
  await slider.press('End')
  await expect(button(page, '选择第 78 张')).toBeInViewport()
  await slider.press('Home')
  await expect(button(page, '选择第 1 张')).toBeInViewport()
})

test('悬停在牌堆概览上也能停止滚动', async ({ page }) => {
  const deck = await openDeck(page)
  await page.clock.runFor(500)
  const moving = await offset(deck)
  const overview = (await page.getByRole('slider', { name: '牌堆位置' }).boundingBox())!
  await page.mouse.move(overview.x + overview.width / 2, overview.y + overview.height / 2)
  await page.mouse.move(1, 1)
  await page.clock.runFor(3500)
  expect(await offset(deck)).toBe(moving)
})

test('键盘焦点接管移动中的牌堆', async ({ page }) => {
  const deck = await openDeck(page)
  await page.clock.runFor(500)
  await page.keyboard.press('Tab')
  await expect(button(page, '收牌')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(deck.locator('[tabindex="0"]')).toBeFocused()
  await page.keyboard.press('End')
  await expect(button(page, '选择第 78 张')).toBeFocused()
  const end = await offset(deck)
  await page.clock.runFor(3000)
  expect(await offset(deck)).toBe(end)
})

test('鼠标已在牌堆位置时保持静止，提示仍可见', async ({ page }) => {
  const first = await openDeck(page)
  const box = (await first.boundingBox())!
  await button(page, '收牌').press('Enter')
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const deck = await openDeck(page)
  const start = await offset(deck)
  await page.clock.runFor(4000)
  expect(await offset(deck)).toBe(start)
  await expect(page.getByText('左右拖动挑牌，点击选中')).toBeVisible()
})

test('开启减少动态效果后始终保持静止', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const deck = await openDeck(page)
  const start = await offset(deck)
  await page.clock.runFor(4000)
  expect(await offset(deck)).toBe(start)
  await expect(page.getByText('左右拖动挑牌，点击选中')).toBeVisible()
})

test.describe('触屏', () => {
  test.use({ hasTouch: true, isMobile: true })

  test('轻点正在滑动的牌堆会停止滑动并选中当前牌', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const deck = await openDeck(page, 'touch')
    await expect(page.getByText('左右滑动挑牌，轻点选中')).toBeVisible()
    const start = await offset(deck)
    await page.clock.runFor(3000)
    const first = await offset(deck)
    expect(first).toBeGreaterThan(start + 70)
    const heading = (await page.getByRole('heading', { name: '从牌堆里，选几张。' }).boundingBox())!
    await page.touchscreen.tap(heading.x + heading.width / 2, heading.y + heading.height / 2)
    await page.clock.runFor(3000)
    const moving = await offset(deck)
    expect(moving).toBeGreaterThan(first + 70)

    const box = (await deck.boundingBox())!
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const target = await page.evaluate(({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label'), point)
    expect(target).toMatch(/^选择第 \d+ 张$/)
    await page.touchscreen.tap(point.x, point.y)
    await page.clock.runFor(3000)
    expect(await offset(deck)).toBe(moving)
    await expect(button(page, target!)).toHaveAttribute('aria-pressed', 'true')
  })
})
