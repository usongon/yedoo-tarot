/** 检查基础额度用完后的追问提示，以及两项额度都用完后在原局换码。 */

import { expect, test } from '@playwright/test'
import { groupedReading } from './fixtures.js'

test('基础额度用完时显示剩余追问，双零后可在原局换码', async ({ page }) => {
  const fixture = await groupedReading(page)
  let replacement = false
  let followUps = 1
  const oldCode = 'A'.repeat(43)
  const newCode = 'B'.repeat(43)
  const expired = 'C'.repeat(43)

  await page.route('**/api/v1/grants/balance', route => route.fulfill({
    json: { remaining: 0, followUpRemaining: followUps },
  }))
  await page.route('**/api/v1/grants/redeem', route => {
    const { code } = route.request().postDataJSON()
    if (code === expired) return route.fulfill({ status: 410, json: {} })
    if (code === newCode) {
      if (followUps) return route.fulfill({ status: 409, json: {} })
      replacement = true
      return route.fulfill({ json: { remaining: 1, followUpRemaining: 2 } })
    }
    return route.fulfill({ json: { remaining: 0, followUpRemaining: followUps } })
  })

  await page.goto('/')
  await page.getByRole('button', { name: '听 AI 解牌' }).click()
  await page.getByText('兑换体验码', { exact: true }).click()
  const form = page.locator('.reader-redeem')
  const redeem = async (code: string) => {
    await form.getByLabel('体验码', { exact: true }).fill(code)
    await form.getByRole('button', { name: '兑换', exact: true }).click()
  }

  await redeem(oldCode)
  await expect(form.getByRole('status')).toHaveText('已确认兑换成功。')
  await redeem(newCode)
  await expect(form.getByRole('alert')).toHaveText(/基础解读还剩 0 次，追问还剩 1 次/)
  expect(replacement).toBe(false)

  followUps = 0
  await redeem(oldCode)
  await expect(form.getByRole('status')).toHaveText('此体验码已兑换，基础解读和追问次数均已用完。')
  await redeem(expired)
  await expect(form.getByRole('alert')).toHaveText('体验码不可用，请检查后再试。')
  await expect(form.getByRole('status')).toHaveCount(0)

  await redeem(newCode)
  await expect(form.getByRole('status')).toHaveText('已确认兑换成功。')
  expect(replacement).toBe(true)
  expect(fixture.calls).toEqual([])
})
