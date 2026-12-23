/** 使用本地牌图和模拟解读事件，检查等待、接话与合读时的阅读界面。 */

import { expect, test, type Route } from '@playwright/test'
import { groupedReading } from './fixtures.js'

test.skip(process.env.NF_READER_SCREENSHOTS !== '1', 'Requires local release artwork')

const first = '信还封着。他的一只脚却已经越过断桥。半年过去，你还叫它小玩具。我想问，你最舍不得的是哪一部分？'
const second = '三只杯子都举起来了。落在阻力上，我猜你可能已经在想象庆功的那一晚。'
const reply = '上次停下来只是因为搬家。'
const correction = '你说是搬家。我收回对庆功的猜测。搬家解释了那次暂停，现在重新想起它，或许值得给自己一点时间试试。'
const finalOpen = '从断桥前的那一步，到三只高举的杯子，最后，两只手只捧住一枚星币。'
const finalReply = '从你说自己反复想起哪一小块开始。先留出一点不必交付的时间。'
const finalClose = '我倾向于重启。先挑一件你愿意反复照料的小事，等新鲜劲过去，再看自己还愿不愿意回来做它。'

function send(route: Route, ...events: object[]) {
  return route.fulfill({
    contentType: 'text/event-stream',
    body: events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
  })
}
function hold() {
  let release!: () => void
  const until = new Promise<void>((resolve) => { release = resolve })
  return { until, release }
}
function section(text: string, sequence: number) {
  return { type: 'section', attempt: 1, sequence, text }
}
function complete(text: string, sequence: number) {
  return { type: 'complete', attempt: 1, sequence, result: { text, generatedAt: '2026-12-20' } }
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
  test('等待、接话和合读 ' + viewport.width, async ({ page }, info) => {
    await page.setViewportSize(viewport)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const fixture = await groupedReading(page, { art: true, entitled: true })
    const firstPart = hold()
    const firstFinish = hold()
    await page.route('**/api/v1/jobs/job1/events', async (route) => {
      if (!route.request().headers()['last-event-id']) {
        await firstPart.until
        return send(route, section(first, 1))
      }
      await firstFinish.until
      fixture.complete('job1', first)
      return send(route, complete(first, 2))
    })
    for (const [id, paragraphs] of [
      ['job2', [second]],
      ['job3', [correction]],
      ['job4', [finalOpen, finalClose]],
      ['job5', [finalReply]],
    ] as const) {
      await page.route('**/api/v1/jobs/' + id + '/events', async (route) => {
        const text = paragraphs.join('\n')
        fixture.complete(id, text)
        return send(route,
          ...paragraphs.map((paragraph, i) => section(paragraph, i + 1)),
          complete(text, paragraphs.length + 1))
      })
    }

    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const speaker = page.getByRole('log', { name: '听解牌' })
    async function screenshot(stage: string, fullPage = false) {
      await expect.poll(() => page.locator('.reading-stage img').evaluateAll(
        (images) => images.length > 0 && images.every((img) => (img as HTMLImageElement).naturalWidth > 0),
      )).toBe(true)
      await page.evaluate(() => { window.scrollTo(0, 0) })
      await page.screenshot({ path: info.outputPath(stage + '.png'), fullPage })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
    }

    await page.goto('/')
    await expect(button('放大愚者')).toBeVisible()
    await expect(button('放大圣杯三')).toHaveCount(0)
    await button('听 AI 解牌').click()
    await page.getByRole('checkbox', { name: /发送给 AI/ }).check()
    await button('开始本组解读').click()
    await expect(page.getByText('正在解读：愚者')).toBeVisible()
    await expect(button('翻开下一张')).toBeEnabled()
    await screenshot('waiting')
    firstPart.release()
    await expect(speaker.getByText(first, { exact: true })).toBeVisible()
    await expect(page.getByText('解牌人还在读这桌牌…')).toBeVisible()
    firstFinish.release()
    await expect(page.getByText('解牌人还在读这桌牌…')).toHaveCount(0)

    await button('翻开下一张').click()
    await expect(speaker.getByText(second, { exact: true })).toBeVisible()
    await expect(button('放大星币王后')).toHaveCount(0)
    const correct = button('更正这段解读').last()
    await correct.click()
    await expect(page.getByLabel('接话', { exact: true })).toBeFocused()
    await button('取消更正').click()
    await expect(button('取消更正')).toHaveCount(0)
    await correct.click()
    await page.getByLabel('接话', { exact: true }).fill(reply)
    await button('请解牌人接一句').click()
    await expect(speaker.getByText('你说：' + reply, { exact: true })).toBeVisible()
    await expect(speaker.getByText(correction, { exact: true })).toBeVisible()
    await expect(speaker.locator('p').filter({ hasText: /你说：上次停下来|我收回对庆功的猜测/ }))
      .toHaveText(['你说：' + reply, correction])
    expect(fixture.commands[2]).toMatchObject({
      purpose: 'follow_up', answer: reply, corrects: 'job2', parentJobId: 'job2',
    })
    await screenshot('answered', true)

    await button('直接合读').click()
    await expect(button('放大星币王后')).toBeVisible()
    await expect(speaker.getByText(finalOpen, { exact: true })).toBeVisible()
    await expect(speaker.getByText(finalClose, { exact: true })).toBeVisible()
    await expect(page.getByPlaceholder('还有什么想问？')).toBeVisible()
    await screenshot('finished', true)
    await button('跳到合读').click()
    await expect(speaker.getByRole('article', { name: '解牌人 · 合读' })).toBeFocused()
    await page.reload()
    await expect(speaker.getByText(finalClose, { exact: true })).toBeVisible()
    await expect(speaker.getByText('你说：' + reply, { exact: true })).toBeVisible()
    await expect(speaker.locator('p').filter({ hasText: /你说：上次停下来|我收回对庆功的猜测/ }))
      .toHaveText(['你说：' + reply, correction])
    expect(fixture.calls).toEqual(['group', 'group', 'follow_up', 'final'])
    const later = '我还可以从哪里开始？'
    await page.getByLabel('接话', { exact: true }).fill(later)
    await button('提交追问').click()
    await expect(speaker.getByText('你说：' + later, { exact: true })).toBeVisible()
    await expect(speaker.getByText(finalReply, { exact: true })).toBeVisible()
    expect(fixture.commands[4]).toMatchObject({ purpose: 'follow_up', answer: later, parentJobId: 'job4' })
  })
}
