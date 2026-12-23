/** 检查窄屏下两类余额的展示、重新获得焦点时的刷新和身份切换时的清理。 */

import { expect, test, type Page } from '@playwright/test'

const account = { id: 'balance-account', kind: 'account', roles: ['account'] }
const guest = { id: 'balance-guest', kind: 'guest', roles: [] }

async function prepare(page: Page, initial = account) {
  let actor = initial
  let balance = { remaining: 10000, followUpRemaining: 12500 }
  let response = 200
  let requested = 0
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname.replace('/api/v1/', '')
    if (path === 'auth/session' || path === 'auth/guest') return route.fulfill({ json: actor })
    if (path === 'auth/logout') {
      actor = guest
      balance = { remaining: 0, followUpRemaining: 0 }
      return route.fulfill({ status: 204 })
    }
    if (path === 'capabilities') return route.fulfill({ json: { login: { email: false, sms: false }, ai: true } })
    if (path === 'grants/balance') {
      requested++
      expect(route.request().method()).toBe('GET')
      return route.fulfill({ status: response, json: response === 200 ? balance : {} })
    }
    if (path === 'erasure') return route.fulfill({ json: { tombstones: [], detachedJournals: [] } })
    if (path === 'history') return route.fulfill({ json: [] })
    return route.fulfill({ status: 404, json: {} })
  })
  return {
    quota: page.getByRole('status', { name: '剩余额度' }),
    setBalance: (remaining: number, followUpRemaining: number) => { balance = { remaining, followUpRemaining }; response = 200 },
    replaceAccount: () => { actor = { ...account, id: 'next-balance-account' } },
    fail: () => { response = 503 },
    requests: () => requested,
  }
}

test('我的 displays both balances at narrow width and reloads when reopened or focused', async ({ page }) => {
  const fixture = await prepare(page)
  const { quota } = fixture
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto('/#mine')
  await expect(quota).toHaveText(/解读剩余 10,000 次\s*追问剩余 12,500 次/)
  const bounds = await quota.boundingBox()
  expect(bounds?.height).toBeLessThan(55)
  expect(bounds!.x + bounds!.width).toBeLessThan(320)

  fixture.fail()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(quota).toHaveText('暂时无法读取剩余额度')
  fixture.setBalance(0, 0)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(quota).toHaveText(/解读剩余 0 次\s*追问剩余 0 次/)

  const nav = page.getByRole('navigation', { name: '主导航' })
  await nav.getByRole('button', { name: '牌桌' }).click()
  await expect(quota).toHaveCount(0)
  fixture.setBalance(4, 9)
  await nav.getByRole('button', { name: '我的' }).click()
  await expect(quota).toHaveText(/解读剩余 4 次\s*追问剩余 9 次/)
  fixture.setBalance(3, 8)
  await page.reload()
  await expect(quota).toHaveText(/解读剩余 3 次\s*追问剩余 8 次/)
})

test('我的 clears old account balances on identity change and logout, and shows available guest quotas', async ({ page }) => {
  const { quota, replaceAccount, setBalance, requests } = await prepare(page)
  await page.goto('/#mine')
  await expect(quota).toContainText('10,000')
  replaceAccount()
  setBalance(7, 6)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(quota).toHaveText(/解读剩余 7 次\s*追问剩余 6 次/)

  await page.getByRole('button', { name: '账号与隐私' }).click()
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByRole('button', { name: '退出登录' })).toHaveCount(0)
  await expect(quota).toHaveCount(0)
  const before = requests()
  setBalance(0, 5)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(requests).toBeGreaterThan(before)
  await expect(quota).toHaveText(/解读剩余 0 次\s*追问剩余 5 次/)
  await page.getByRole('button', { name: '账号与隐私' }).click()
  await expect(page.getByText(/登录通道暂未开放/)).toBeVisible()
})
