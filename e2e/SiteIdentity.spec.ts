/** 检查页面切换时标题保持一致，并按品牌资源是否齐全核对站点图标。 */

import { existsSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const branded = existsSync(new URL('../web/art/yedoo-logo-v2.svg', import.meta.url))

test('网页标题在切换页面时保持不变，正式版提供独立图标', async ({ page, request }) => {
  const privateRequests: string[] = []
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (/^\/web\/art\/yedoo-(logo|tab|touch)/u.test(path)) privateRequests.push(path)
  })
  await page.route('**/api/v1/**', route => route.fulfill({ status: 404, json: {} }))
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await expect(page.locator('meta[name="application-name"]')).toHaveAttribute('content', '夜渡塔罗')
  await expect(page).toHaveTitle('夜渡塔罗')
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '牌册' }).click()
  await expect(page).toHaveURL(/#book$/)
  await expect(page).toHaveTitle('夜渡塔罗')
  await page.evaluate(() => { location.hash = '#bazi' })
  await expect(page).toHaveURL(/#bazi$/)
  await expect(page).toHaveTitle('夜渡塔罗')
  await page.reload()
  await expect(page).toHaveTitle('夜渡塔罗')

  const brand = page.locator('.site-header .brand')
  await expect(brand).toHaveText('夜渡塔罗')
  await expect(brand.getByRole('img')).toHaveCount(0)
  const mark = brand.locator('.brand-mark')
  const icons = page.locator('link[rel="icon"], link[rel="apple-touch-icon"]')
  if (!branded) {
    await expect(brand.locator('svg, img')).toHaveCount(0)
    await expect(icons).toHaveCount(0)
    expect(privateRequests).toEqual([])
    return
  }
  await expect(mark).toHaveAttribute('viewBox', '0 0 48 48')
  await expect(mark).toHaveAttribute('aria-hidden', 'true')
  const symbol = mark.locator('use')
  await expect(symbol).toHaveAttribute('href', '/web/art/yedoo-logo-v2.svg#mark')
  await expect.poll(() => symbol.evaluate(node => (node as SVGGraphicsElement).getBBox().width))
    .toBeGreaterThan(0)
  await expect(icons).toHaveCount(3)
  for (const [image, rel, mediaType, sizes] of [
    ['yedoo-tab-v2.png', 'icon', 'image/png', '32x32'],
    ['yedoo-tab-v2.svg', 'icon', 'image/svg+xml', 'any'],
    ['yedoo-touch-v2.png', 'apple-touch-icon', 'image/png', '180x180'],
  ] as const) {
    const path = '/web/art/' + image
    const icon = page.locator(`link[rel="${rel}"][href="${path}"]`)
    await expect(icon).toHaveAttribute('type', mediaType)
    await expect(icon).toHaveAttribute('sizes', sizes)
    const asset = await request.get(path)
    expect(asset.ok()).toBe(true)
    expect(asset.headers()['content-type']).toContain(mediaType)
  }
})
