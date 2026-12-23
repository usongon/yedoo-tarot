/** 使用运行中的本机前端和 API 验证发布牌组在牌桌、每日一牌和牌册中的展示。 */

import { expect, test, type Locator } from '@playwright/test'

const origin = 'http://127.0.0.1:5173'
test.skip(process.env.NF_LIVE_DECK !== '1', 'Requires the running loopback frontend and local API')

async function imageWidth(image: Locator, width: number) {
  await expect(image).toBeVisible()
  await expect(image).toHaveJSProperty('naturalWidth', width)
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test('真实发行牌桌、每日一牌和牌册 ' + viewport.width, async ({ page }, info) => {
    await page.setViewportSize(viewport)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const faceRequests: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (/^\/published\/[^/]+\/(?:images|readings)\/.+\.webp$/.test(path) &&
          !path.endsWith('/images/back-224.webp')) faceRequests.push(path)
    })
    const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' })
    const pending = page.getByText('待翻开', { exact: true })
    const dialog = page.getByRole('dialog')
    await page.goto(origin)
    await button('凯尔特十字').click()
    await button('开始抽牌').click()
    await button('选择第 1 张').click()
    await button('自动补齐').click()
    await expect(button('翻开第一张')).toBeVisible()
    expect(faceRequests).toEqual([])

    const firstReveal = page.waitForResponse(response =>
      response.request().method() === 'POST' && response.url().endsWith('/reveal'))
    await button('翻开第一张').click()
    const first = await (await firstReveal).json()
    expect(first.shown).toBe(1)
    await expect(pending).toHaveCount(9)
    await button('翻开下一张').click()
    await expect(pending).toHaveCount(8)
    await page.locator('ol li button:visible').first().click()
    await imageWidth(dialog.locator('img'), 756)
    expect(await dialog.locator('img').getAttribute('src')).toContain('/readings/' + first.id + '/')
    await page.screenshot({ path: info.outputPath('reading-zoom.png') })
    await button('关闭大图').click()

    await page.reload()
    await expect(pending).toHaveCount(8)
    await expect(button('放大' + first.cards[0].name)).toBeVisible()
    await button('翻开下一张').click()
    await expect(pending).toHaveCount(7)
    await button('直接合读').click()
    await expect(page.locator('ol li button:visible')).toHaveCount(10)
    await expect(pending).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('cross.png'), fullPage: true })

    await button('每日一牌').click()
    const claim = page.waitForResponse(response =>
      response.request().method() === 'POST' && response.url().endsWith('/api/v1/daily'))
    await button(/领取.*的牌|领取今日一牌/).click()
    const daily = (await (await claim).json()).reading
    const dailyFace = daily.cards[0]
    await expect(button('放大' + dailyFace.name)).toBeVisible()
    await page.reload()
    await button('每日一牌').click()
    await expect(button('放大' + dailyFace.name)).toBeVisible()
    await button('放大' + dailyFace.name).click()
    await imageWidth(dialog.locator('img'), 756)
    expect(await dialog.locator('img').getAttribute('src')).toContain('/readings/' + daily.id + '/')
    await button('关闭大图').click()

    await button('牌册').click()
    await page.locator('.book-card').filter({ hasText: '愚者' }).click()
    await imageWidth(dialog.locator('img'), 480)
    await page.screenshot({ path: info.outputPath('book-detail.png') })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
  })
}

test('其余四个牌阵可手选、直接合读并收牌', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(origin)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  for (const [spread, count] of [
    ['单张', 1], ['三张 · 现状', 3], ['三张 · 时间线', 3], ['二选一', 5],
  ] as const) {
    await test.step(spread, async () => {
      await button(spread).click()
      if (spread === '二选一') {
        await page.getByLabel('选项 1').fill('搭夜车')
        await page.getByLabel('选项 2').fill('等早班船')
      }
      await button('开始抽牌').click()
      for (let i = 1; i <= count; i++) await button('选择第 ' + i + ' 张').click()

      const response = page.waitForResponse(res =>
        res.request().method() === 'POST' && res.url().endsWith('/reveal'))
      await button('直接合读').click()
      const reveal = await response
      expect(reveal.ok()).toBe(true)
      const reading = await reveal.json()
      expect(new Set(reading.cards.map((card: { id: string }) => card.id)).size).toBe(count)
      const positions = page.locator('ol li:visible')
      await expect(positions).toHaveCount(count)
      if (spread === '二选一') {
        await expect(positions.nth(1)).toContainText('搭夜车 收获')
        await expect(positions.nth(2)).toContainText('搭夜车 代价')
        await expect(positions.nth(3)).toContainText('等早班船 收获')
        await expect(positions.nth(4)).toContainText('等早班船 代价')
      }
      const faces = page.locator('.token-button img:visible')
      await expect(faces).toHaveCount(count)
      for (const face of await faces.all()) {
        await face.scrollIntoViewIfNeeded()
        await expect.poll(() => face.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      }
      await button('收牌').click()
      await expect(button('开始抽牌')).toBeVisible()
      await expect(positions).toHaveCount(0)
    })
  }
})
