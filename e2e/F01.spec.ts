/** 覆盖桌面和手机的开局、选牌、洗牌与牌册恢复。可配置本地 Fastify 服务做抽牌验证。 */

import { test, expect, type Locator } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'
const catalog = createCatalog({
  deckVersion: 'fixture',
  meaningVersion: 'published',
  imageManifestVersion: 'fixture',
})
const positions = catalog.spreads.find((s) => s.id === 'cross')!.positions
const manifest = positions.map((p, i) => ({
  id: p.id,
  name: '测试牌 ' + (i + 1),
  image:
    i === 1 ? '/published/archive/missing.png' : '/published/archive/paper.svg',
  alt: '纸面上的一道折痕',
  upright: '向前',
  reversed: '回看',
  cues: ['折痕朝上'],
}))
async function expectCenteredCloseAction(button: Locator) {
  await expect(button).toBeVisible()
  const { width, height, leftInset, rightInset } = await button.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const label = document.createRange()
    label.selectNodeContents(element)
    const text = label.getBoundingClientRect()
    return {
      width: box.width,
      height: box.height,
      leftInset: text.left - box.left,
      rightInset: box.right - text.right,
    }
  })
  expect(width).toBeGreaterThanOrEqual(44)
  expect(height).toBeGreaterThanOrEqual(44)
  expect(Math.min(leftInset, rightInset)).toBeGreaterThanOrEqual(12)
  expect(Math.abs(leftInset - rightInset)).toBeLessThanOrEqual(1)
}

for (const width of [320, 390, 768, 1440])
  test('桌面与手机 ' + width, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    let shuffle = 0,
      shown = 0
    const requests: string[] = []
    let thumbnailAttempts = 0
    const view = () => ({
      id: 'r1',
      spread: { id: 'cross', version: '1' },
      version: 1,
      shown,
      turn: 'turn' + shown,
      question: null,
      labels: [],
      currentJobId: null,
      contentVersion: 'archive',
      cards: manifest.slice(0, shown).map((c, i) => ({
        id: c.id,
        positionId: c.id,
        name: c.name,
        orientation: i % 2 ? 'reversed' : 'upright',
        cues: [{ id: 'fold', text: '折痕朝上' }],
      })),
    })
    await page.route('**/published/**', (route) => {
      requests.push(new URL(route.request().url()).pathname)
      if (route.request().url().endsWith('/paper.svg') ||
        (route.request().url().endsWith('/missing.png') && ++thumbnailAttempts > 2))
        return route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 70 120"><rect width="70" height="120" fill="tan"/><path d="M5 90L58 35" stroke="black"/></svg>',
        })
      const card = manifest.find((c) =>
        route
          .request()
          .url()
          .endsWith('/cards/' + c.id + '.json'),
      )
      if (card) return route.fulfill({ json: card })
      return route.request().url().endsWith('cards.json')
        ? route.fulfill({ json: manifest })
        : route.fulfill({ status: 404 })
    })
    await page.route('**/api/v1/**', (route) => {
      const path = new URL(route.request().url()).pathname
      const ids = () => Array.from({ length: 78 }, (_, i) => shuffle + '-' + i)
      if (path.endsWith('/sessions'))
        expect(route.request().postDataJSON()).toMatchObject({ question: '' })
      if (path.endsWith('/reshuffle')) shuffle++
      if (path.endsWith('/reveal')) {
        expect(route.request().postDataJSON()).toMatchObject({
          selectionIds: ['1-12'],
          fill: true,
          mode: 'stepwise',
        })
        shown = 1
        return route.fulfill({ json: view() })
      }
      if (path.endsWith('/turns')) {
        const body = route.request().postDataJSON()
        expect(body.turn).toBe('turn' + shown)
        shown = body.action === 'finish' ? 10 : shown + 1
        return route.fulfill({ json: { reading: view() } })
      }
      if (path.endsWith('/readings/r1'))
        return route.fulfill({ json: { reading: view() } })
      return route.fulfill({
        json: path.endsWith('/catalog')
          ? catalog
          : shown
            ? { sessionId: 's1', readingId: 'r1' }
            : {
                sessionId: 's' + shuffle,
                selectionIds: ids(),
                expiresAt: '2099-01-01T00:00:00Z',
              },
      })
    })
    await page.goto('/')
    const button = (name: string) =>
      page.getByRole('button', { name, exact: true })
    await expect(button('凯尔特十字')).toBeVisible()
    await expect(
      page.getByRole('button').evaluateAll((nodes) =>
        nodes.every((node) => {
          const r = node.getBoundingClientRect()
          return r.width >= 44 && r.height >= 44
        }),
      ),
    ).resolves.toBe(true)
    const question = page.getByRole('textbox', { name: '你的问题（可留空）' })
    await expect(page.locator('label[for="question"]')).toBeVisible()
    await expect(question).toHaveAttribute('rows', '2')
    await expect(question).not.toBeFocused()
    await page.screenshot({ path: info.outputPath('home.png') })
    await page.locator('label[for="question"]').click()
    await expect(question).toBeFocused()
    await question.fill('此刻想问的事')
    await expect(question).toHaveValue('此刻想问的事')
    await question.clear()
    await button('凯尔特十字').click()
    await button('开始抽牌').click()
    await expectCenteredCloseAction(button('收牌'))
    await button('选择第 1 张').press('Enter')
    await button('撤回').click()
    await button('重新洗牌').click()
    await expect(button('重新洗牌')).toBeEnabled()
    await page.getByRole('slider', { name: '牌堆位置' }).press('Home')
    await button('选择第 13 张').click()
    await button('自动补齐').click()
    expect(requests.filter((url) => !url.endsWith('/images/back-224.webp'))).toEqual([])
    await button('翻开第一张').click()
    await expect(button('测试牌 1 正位')).toBeVisible()
    await expectCenteredCloseAction(button('收牌'))
    await expect(page.getByText('待翻开')).toHaveCount(9)
    await button('翻开下一张').click()
    await page.getByRole('button', { name: '测试牌 2 逆位' }).click()
    await expect(page.getByRole('dialog')).toContainText('交叉影响 · 逆位')
    await expect(page.getByRole('dialog')).toContainText('纸面上的一道折痕')
    await page.keyboard.press('Escape')
    const missingThumbnail = page.locator('.token').nth(1)
    await missingThumbnail.getByRole('button', { name: '重试图片' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(missingThumbnail.locator('img')).toBeVisible()
    await button('直接合读').click()
    await expect(page.locator('ol li')).toHaveCount(10)
    await expect(page.getByText('待翻开')).toHaveCount(0)
    await expect(page.locator('.token').nth(3).locator('img')).toHaveClass(
      'reverse',
    )
    await expect(page.locator('.token').first().locator('img')).not.toHaveClass(
      'reverse',
    )
    expect(requests).toContain('/published/archive/cards/present.json')
    await page.reload()
    await expect(
      page.getByRole('button', { name: '测试牌 10 逆位' }),
    ).toBeVisible()
    expect(await page.locator('.token').nth(1).getAttribute('style')).toContain(
      'rotate(90deg)',
    )
    await page.screenshot({
      path: info.outputPath('cross.png'),
      fullPage: true,
    })
    await button('牌册').click()
    await button('测试牌 1').click()
    await button('正位 · 切换方向').click()
    await expect(page.getByRole('dialog')).toContainText('回看')
    await page.getByText('画面线索 1').click()
    expect(requests).toContain('/published/published/cards.json')
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true)
  })

test('本机 Fastify 真实牌桌', async ({ page }) => {
  const origin = process.env.NF_BROWSER_SMOKE_ORIGIN
  test.skip(
    !origin,
    'Set NF_BROWSER_SMOKE_ORIGIN to an isolated loopback frontend with Fastify.',
  )
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin!).hostname))
    throw Error('Loopback only')
  await page.goto(origin!)
  await page.getByRole('button', { name: '凯尔特十字' }).click()
  await page.getByRole('button', { name: '开始抽牌' }).click()
  await page.getByRole('button', { name: '自动补齐' }).click()
  await page.getByRole('button', { name: '翻开第一张' }).click()
  await expect(page.getByText('待翻开')).toHaveCount(9)
  await page.reload()
  await page.getByRole('button', { name: '直接合读' }).click()
  await expect(page.locator('ol li button')).toHaveCount(10)
})

test('开局等待期间锁定已提交的十字牌阵', async ({ page }) => {
  let release!: () => void
  const pending = new Promise<void>((done) => (release = done))
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/sessions')) await pending
    await route.fulfill({
      json: path.endsWith('/catalog')
        ? catalog
        : {
            sessionId: 's',
            selectionIds: Array.from({ length: 78 }, (_, i) => String(i)),
          },
    })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '凯尔特十字' }).click()
  await page.getByRole('button', { name: '开始抽牌' }).click()
  try {
    await expect(
      page.getByRole('button', { name: '单张', exact: true }),
    ).toBeDisabled({ timeout: 700 })
  } finally {
    release()
  }
  await expect(page.locator('legend')).toContainText('10')
})
test('二选一手选、牌册往返、别名与部分图文故障', async ({ page }) => {
  const choice = catalog.spreads.find((s) => s.id === 'choice')!
  let selected: string[] = []
  let shown = 0
  let firstRequests = 0
  const reading = () => ({
    id: 'r',
    spread: { id: 'choice', version: '1' },
    version: 1,
    shown,
    turn: String(shown),
    question: null,
    labels: ['搭夜车', '搭早班船'],
    currentJobId: null,
    contentVersion: 'archive',
    cards: choice.positions
      .slice(0, shown)
      .map((p) => ({
        id: p.id,
        name: p.id,
        positionId: p.id,
        orientation: 'upright',
        cues: [{ id: 'c', text: '折痕' }],
      })),
  })
  await page.route('**/published/**', (r) => {
    if (r.request().url().includes('/focus.json')) {
      firstRequests++
      return r.fulfill({
        json: {
          ...manifest[0],
          id: 'focus',
          image: '/published/archive/card.svg',
        },
      })
    }
    if (r.request().url().endsWith('/card.svg'))
      return r.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      })
    if (r.request().url().endsWith('a-benefit.json'))
      return r.fulfill({ contentType: 'application/json', body: '{' })
    return r.fulfill({ json: [] })
  })
  await page.route('**/api/v1/**', (r) => {
    const path = new URL(r.request().url()).pathname
    if (path.endsWith('reveal')) {
      selected = r.request().postDataJSON().selectionIds
      shown = 1
      return r.fulfill({ json: reading() })
    }
    if (path.endsWith('turns')) {
      shown = 5
      return r.fulfill({ json: { reading: reading() } })
    }
    if (path.endsWith('/readings/r'))
      return r.fulfill({ json: { reading: reading() } })
    return r.fulfill({
      json: path.endsWith('/catalog')
        ? catalog
        : shown
          ? { sessionId: 's', readingId: 'r' }
          : {
              sessionId: 's',
              selectionIds: Array.from({ length: 78 }, (_, i) => String(i)),
            },
    })
  })
  const btn = (name: string) => page.getByRole('button', { name, exact: true })
  await page.setViewportSize({ width: 320, height: 780 })
  await page.goto('/')
  await btn('二选一').click()
  await page.getByLabel('选项 1').fill('搭夜车')
  await page.getByLabel('选项 2').fill('搭早班船')
  await btn('开始抽牌').click()
  await btn('选择第 2 张').click()
  await btn('选择第 13 张').click()
  await btn('自动补齐').click()
  await btn('牌册').click()
  await btn('牌桌').click()
  await expect(btn('翻开第一张')).toBeEnabled({ timeout: 700 })
  await expect(btn('选择第 13 张')).toHaveAttribute('aria-pressed', 'true')
  await btn('翻开第一张').click()
  await expect(page.locator('.token img')).toHaveCount(1)
  expect(selected).toEqual(['1', '12'])
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/a-benefit.json')),
    btn('直接合读').click(),
  ])
  await expect(page.locator('li button')).toHaveCount(5)
  await expect(page.locator('.token img')).toHaveCount(1)
  expect(firstRequests).toBe(1)
  await btn('focus 正位').click()
  await expect(page.getByRole('dialog')).toContainText('向前')
  await page.keyboard.press('Escape')
  for (const phase of ['immediate', 'reload']) {
    if (phase === 'reload') await page.reload()
    await expect(page.locator('li').nth(1)).toContainText('搭夜车')
    await expect(page.locator('li').nth(4)).toContainText('搭早班船')
    await btn('a-benefit 正位').click()
    await expect(page.getByRole('dialog')).toContainText('搭夜车')
    await page.keyboard.press('Escape')
  }
})

test('会话存储被拒绝时仍能选牌', async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new DOMException('blocked', 'SecurityError')
      },
    }),
  )
  await page.route('**/api/v1/**', (r) =>
    r.fulfill({
      json: r.request().url().endsWith('/catalog')
        ? catalog
        : {
            sessionId: 's',
            selectionIds: Array.from({ length: 78 }, (_, i) => String(i)),
          },
    }),
  )
  await page.goto('/')
  await expect(page.getByRole('status')).toContainText('刷新后可能无法找回')
  await page.getByRole('button', { name: '开始抽牌' }).click()
  await expect(page.getByRole('button', { name: '自动补齐' })).toBeEnabled()
})

test('牌册资料和图片失败后可恢复', async ({ page }) => {
  let catalogs = 0, images = 0
  let release!: () => void
  const firstLoad = new Promise<void>((resolve) => { release = resolve })
  const card = { id: 'major.00', name: '愚者', image: '/published/published/card.webp', detail: '/published/published/detail.webp', alt: '愚者画像', upright: '启程', reversed: '回望', cues: ['白鹭'] }
  await page.route('**/api/v1/**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/catalog') ? catalog : {} }))
  await page.route('**/published/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('cards.json')) {
      if (++catalogs === 1) {
        await firstLoad
        return route.fulfill({ status: 503 })
      }
      return route.fulfill({ json: [card] })
    }
    if (path.endsWith('detail.webp')) return ++images <= 2 ? route.fulfill({ status: 503 }) : route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="70" height="120"/>' })
    return route.fulfill({ status: 404 })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '牌册' }).click()
  try {
    await expect(page.getByRole('status')).toContainText('正在加载牌册')
    await expect(page.getByText('这版牌册的图文尚未发布。')).toHaveCount(0)
  } finally {
    release()
  }
  await page.getByRole('button', { name: '重试加载' }).click()
  await page.getByRole('button', { name: '大阿卡纳' }).click()
  await page.getByRole('button', { name: '愚者', exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('启程')
  await page.getByRole('button', { name: '重试图片' }).click()
  await expect(page.getByRole('dialog').locator('img')).toBeVisible()
})

for (const action of ['reshuffle', 'reveal'] as const) {
  test((action === 'reshuffle' ? '洗牌' : '翻牌') + '遇到失效牌局可收牌并保留问题', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    let starts = 0
    let shuffles = 0
    let reveals = 0
    let expire!: () => void
    const expiry = new Promise<void>((resolve) => { expire = resolve })
    await page.route('**/api/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/catalog')) return route.fulfill({ json: catalog })
      if (path.endsWith('/sessions')) {
        starts++
        return route.fulfill({
          json: {
            sessionId: 'expired-deck',
            selectionIds: Array.from({ length: 78 }, (_, i) => String(i)),
          },
        })
      }
      if (path.endsWith('/reshuffle')) shuffles++
      if (path.endsWith('/reveal')) reveals++
      if (path.endsWith('/' + action)) {
        await expiry
        return route.fulfill({ status: 410 })
      }
      return route.fulfill({ json: {} })
    })

    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const question = page.getByLabel('你的问题（可留空）')
    await page.goto('/')
    await question.fill('接下来怎么走？')
    await button('凯尔特十字').click()
    await button('开始抽牌').click()
    await button('选择第 20 张').click()
    await button('自动补齐').click()
    try {
      if (action === 'reshuffle') {
        await button('重新洗牌').click()
        await button('确认洗牌').click()
        await expect.poll(() => shuffles).toBe(1)
        const deck = page.getByRole('group', { name: '牌堆', exact: true })
        await expect(deck).toHaveCSS('overflow-x', 'hidden')
        const scrolled = await deck.evaluate((element) => element.scrollLeft)
        await deck.hover()
        await page.mouse.wheel(280, 0)
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        expect(await deck.evaluate((element) => element.scrollLeft)).toBe(scrolled)
      } else {
        await button('翻开第一张').click()
        await expect.poll(() => reveals).toBe(1)
      }
    } finally {
      expire()
    }
    await expect(page.getByRole('alert')).toContainText('这副牌已失效')
    await expect(button('重新洗牌')).toHaveCount(0)
    await expect(button('重试洗牌')).toHaveCount(0)
    await expect(button('选择第 20 张')).toBeDisabled()
    await expect(button('选择第 20 张')).toHaveAttribute('aria-pressed', 'false')
    await expect(button('直接合读')).toBeDisabled()
    await expect(button('收牌')).toBeFocused()
    await button('收牌').click()
    await expect(question).toHaveValue('接下来怎么走？')
    await expect(button('凯尔特十字')).toHaveAttribute('aria-pressed', 'true')
    expect({ starts, shuffles, reveals }).toEqual({
      starts: 1,
      shuffles: Number(action === 'reshuffle'),
      reveals: Number(action === 'reveal'),
    })
  })
}
