/** 检查游客历史与手记隔离、登录后的显式转入和登出后的账号隔离。 */

import { expect, test, type Page } from '@playwright/test'
import { createCatalog } from '../contracts/catalog.js'

const guest = { id: 'f03-guest', kind: 'guest', roles: [] }
const account = { id: 'f03-account', kind: 'account', roles: ['account'] }
const reading = {
  id: 'f03-daily', version: 1, spread: { id: 'single', version: '1' }, shown: 1,
  turn: 'f03-turn', question: '一个私人问题', labels: [], currentJobId: null, contentVersion: 'fixture',
  cards: [{ id: 'major.00', name: '愚者', positionId: 'core', orientation: 'upright', cues: [{ id: 'cue', text: '渡口线索' }] }],
}
const original = {
  reading, answers: [],
  interpretations: [{ id: 'f03-original', turn: reading.turn, purpose: 'final', shown: 1,
    completed: { text: '原来的解读一字未改', generatedAt: '2026-12-17', modelVersion: 'fixture', promptVersion: 'fixture' },
    contextRestricted: false }],
}
const receipt = { original, receipt: 'v1.fixture.abcdefghijklmnop.claimed.abcdefghijklmnopqrstuv' }
const noteText = '只分享这一句话。其余手记原文只在本机。'

async function prepare(page: Page, options: { email?: boolean; sms?: boolean } = {}) {
  const catalog = createCatalog({ deckVersion: 'fixture', meaningVersion: 'fixture', imageManifestVersion: 'fixture' })
  let actor: { id: string; kind: string; roles: string[] } = guest
  let dailyCleared = false
  let issued = 0
  const calls: { path: string; method: string; body: unknown }[] = []
  await page.route('**/published/**', route => route.fulfill({ status: 404 }))
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname.replace('/api/v1/', '')
    const method = request.method()
    const body = request.postData() ? request.postDataJSON() : undefined
    calls.push({ path, method, body })
    if (path === 'catalog') return route.fulfill({ json: catalog })
    if (path === 'capabilities') return route.fulfill({ json: { login: { email: options.email ?? true, sms: options.sms ?? true }, ai: true } })
    if (path === 'auth/session' || path === 'auth/guest') return route.fulfill({ json: actor })
    if (path === 'auth/logout') {
      actor = { ...guest, id: 'f03-new-guest' }
      return route.fulfill({ status: 204 })
    }
    if (path === 'auth/challenges') return route.fulfill({ status: 201, json: { id: 'challenge-' + ++issued, expiresAt: '2029-01-01T00:00:00Z' } })
    if (path === 'auth/verify' && body.code === '000000') return route.fulfill({ status: 401, json: {} })
    if (path === 'auth/verify') return route.fulfill({ json: {
      status: 'confirmation-required', accountId: account.id, shanghaiDay: '2026-12-17',
      guestDaily: true, accountDaily: true, guestGrant: null, accountGrant: null,
    } })
    if (path === 'auth/claim/preview') return route.fulfill({ json: {
      accountId: account.id, sessionId: null,
      selectedIds: body.selected.map((item: typeof receipt) => item.original.reading.id), confirmation: 'proof',
    } })
    if (path === 'auth/claim/confirm') {
      actor = account
      return route.fulfill({ json: account })
    }
    if (path === 'auth/bind') return route.fulfill({ json: account })
    if (path === 'erasure') return route.fulfill({ json: {
      tombstones: dailyCleared ? [{ kind: 'reading', id: reading.id, version: 2 }] : [], detachedJournals: [],
    } })
    if (path === 'history') return route.fulfill({ json: [{ kind: 'tarot', original: {
      ...original, reading: { ...reading, id: 'account-surviving', question: '账号独有的历史' },
    } }] })
    if (path === 'history/' + reading.id + '/receipt') return route.fulfill({ json: receipt })
    if (path.endsWith('/resume')) return route.fulfill({ json: { ...reading, id: 'temporary', turn: 'temporary-next' } })
    if (path === 'readings/' + reading.id + '/turns') return route.fulfill({ json: {
      reading: { ...reading, turn: 'f03-follow-up', version: 2 },
    } })
    if (path === 'readings/' + reading.id || path === 'readings/temporary') return route.fulfill({ json: original })
    if (path === 'daily') return route.fulfill({ json: { shanghaiDay: body.expectedDay, ...(dailyCleared ? { claimed: true } : { reading }) } })
    if (path.startsWith('daily/') && method === 'DELETE') {
      dailyCleared = true
      return route.fulfill({ status: 204 })
    }
    if (path === 'journals/share') return route.fulfill({ json: { grantRevision: 1 } })
    if (path === 'interpretations') return route.fulfill({ status: 202, json: { jobId: 'fixture-job' } })
    if (path === 'journals' || path === 'memories') return route.fulfill({ json: [] })
    return route.fulfill({ status: 404, json: {} })
  })
  return calls
}
const mainNav = (page: Page) => page.getByRole('navigation', { name: '主导航' })

test('F03 daily and guest history preserve original text and isolate notes and local export', async ({ page }) => {
  const calls = await prepare(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await mainNav(page).getByRole('button', { name: '每日一牌' }).click()
  await page.getByRole('button', { name: '领取今日一牌' }).click()
  await expect(page.getByText('已保存到本机历史。')).toBeVisible()
  await page.getByRole('button', { name: '写下后来' }).click()
  await page.getByRole('textbox', { name: '写下后来' }).fill(noteText)
  await page.getByRole('button', { name: '保存手记' }).click()
  await expect(page.getByText(noteText)).toBeVisible()
  expect(calls.every(call => !JSON.stringify(call.body ?? null).includes(noteText))).toBe(true)

  await mainNav(page).getByRole('button', { name: '我的' }).click()
  await page.getByRole('button', { name: /一个私人问题/ }).click()
  await expect(page.locator('.ferry-archive').getByText('原来的解读一字未改')).toBeVisible()
  await page.getByText('分享预览', { exact: true }).click()
  const preview = page.getByLabel('导出预览')
  await expect(preview).toContainText('愚者 · 正位')
  await expect(preview).not.toContainText('一个私人问题')
  await expect(preview).not.toContainText(noteText)
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载文本' }).click()
  const download = await downloadPromise
  const chunks: Buffer[] = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk)
  const exported = Buffer.concat(chunks).toString()
  expect(exported).toContain('愚者')
  expect(exported).not.toContain('私人')
  expect(exported).not.toContain(noteText)
  const pngPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载图片' }).click()
  const png = await pngPromise
  expect(png.suggestedFilename()).toBe('夜渡塔罗.png')
  expect(await png.failure()).toBeNull()

  await page.getByRole('button', { name: '记忆', exact: true }).click()
  await expect(page.getByRole('heading', { name: '托付的记忆' })).toBeVisible()
  await expect(page.getByRole('button', { name: '保存记忆' })).toBeDisabled()
  await page.getByRole('button', { name: '账号与隐私' }).click()
  await page.getByRole('checkbox', { name: '自动保存新牌局' }).uncheck()
  await page.getByRole('button', { name: '历史', exact: true }).click()
  await page.getByRole('button', { name: /一个私人问题/ }).click()
  await page.getByText('续聊这局', { exact: true }).click()
  await expect(page.getByText(/新解读不会写回原记录/)).toBeVisible()
  await page.getByRole('button', { name: '继续原局' }).click()
  await expect(page.getByRole('heading', { name: '翻开的牌' })).toBeVisible()
  expect(calls.find(call => call.path.endsWith('/resume'))?.body).toMatchObject({ save: false })

  await mainNav(page).getByRole('button', { name: '每日一牌' }).click()
  await page.getByText('删除今日记录', { exact: true }).click()
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: '连牌面一起删除' }).click()
  await expect(page.getByText('当日已领取。')).toBeVisible()
  await mainNav(page).getByRole('button', { name: '我的' }).click()
  await expect(page.getByText('这里还没有记录。保存一局后，就能回来看。')).toBeVisible()
})

test('F03 email and mobile verify, explicit transfer, then logout isolates account history', async ({ page }) => {
  const calls = await prepare(page)
  await page.goto('/#daily')
  await page.getByRole('button', { name: '领取今日一牌' }).click()
  await expect(page.getByText('已保存到本机历史。')).toBeVisible()
  await mainNav(page).getByRole('button', { name: '我的' }).click()
  await page.getByRole('button', { name: '账号与隐私' }).click()
  await page.getByRole('textbox', { name: '邮箱地址' }).fill('reader@example.test')
  await page.getByRole('button', { name: '发送验证码' }).click()
  await page.getByRole('textbox', { name: '登录验证码' }).fill('123456')
  await page.getByRole('button', { name: '验证并登录' }).click()
  await expect(page.getByRole('heading', { name: '确认转入账号' })).toBeVisible()
  await expect(page.getByText(/账号已有今日牌/)).toBeVisible()
  await expect(page.getByRole('checkbox', { name: '一个私人问题' })).not.toBeChecked()
  await page.getByRole('checkbox', { name: '一个私人问题' }).check()
  await page.getByRole('button', { name: '预览转入' }).click()
  await expect(page.getByText(/将转入.*1 条历史/)).toBeVisible()
  await page.getByRole('button', { name: '确认登录' }).click()
  expect(calls.find(call => call.path === 'auth/claim/confirm')?.body).toMatchObject({ selected: [receipt] })
  await expect(page.getByRole('button', { name: /账号独有的历史/ })).toBeVisible()
  await page.getByRole('button', { name: '账号与隐私' }).click()
  await page.getByRole('button', { name: '用邮箱验证并绑定手机' }).click()
  await page.getByRole('textbox', { name: '邮箱地址' }).fill('reader@example.test')
  await page.getByRole('textbox', { name: '手机号码（+86）' }).fill('13812345678')
  await page.getByRole('group', { name: '已绑定邮箱' }).getByRole('button', { name: '发送验证码' }).click()
  await page.getByRole('group', { name: '新增手机' }).getByRole('button', { name: '发送验证码' }).click()
  await page.getByRole('textbox', { name: '已绑定邮箱验证码' }).fill('345678')
  await page.getByRole('textbox', { name: '新增手机验证码' }).fill('456789')
  await page.getByRole('button', { name: '确认绑定' }).click()
  await expect(page.getByText('已绑定。下次可使用新的方式登录。')).toBeVisible()
  expect(calls.find(call => call.path === 'auth/bind')?.body).toMatchObject({ current: { code: '345678' }, added: { code: '456789' } })
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByText('这里还没有记录。保存一局后，就能回来看。')).toBeVisible()
  await page.goBack()
  await expect(page.getByText('账号独有的历史')).toHaveCount(0)
})

test('仅开放邮箱时可获取、重发和粘贴验证码，确认后才转入游客历史', async ({ page }) => {
  const calls = await prepare(page, { email: true, sms: false })
  await page.clock.install({ time: new Date('2026-12-17T03:00:00Z') })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/#daily')
  await page.getByRole('button', { name: '领取今日一牌' }).click()
  await expect(page.getByText('已保存到本机历史。')).toBeVisible()
  await mainNav(page).getByRole('button', { name: '我的' }).click()
  await page.getByRole('button', { name: '邮箱登录 / 注册' }).click()
  await expect(page.getByText('首次验证有效邮箱即创建账号。')).toBeVisible()
  await expect(page.getByText(/手机号|短信/)).toHaveCount(0)
  await page.getByRole('button', { name: '注册', exact: true }).click()
  const email = page.getByRole('textbox', { name: '邮箱地址' })
  await email.fill('reader@example.test')
  await page.getByRole('button', { name: '发送验证码', exact: true }).click()
  await expect(page.getByRole('status').getByText('验证码已发送。')).toBeVisible()
  await expect(page.getByRole('button', { name: /秒后可重发/ })).toBeDisabled()
  expect(calls.filter(call => call.path === 'auth/challenges')).toHaveLength(1)

  const code = page.getByRole('textbox', { name: '登录验证码' })
  await code.fill('000000')
  await page.getByRole('button', { name: '验证并注册' }).click()
  await expect(page.getByRole('alert').getByText(/验证码不正确或已失效/)).toBeVisible()
  await page.clock.fastForward(60_100)
  const resend = page.getByRole('button', { name: '重新发送验证码' })
  await expect(resend).toBeEnabled()
  await resend.click()
  await expect(code).toHaveValue('')
  await expect(page.getByRole('button', { name: '验证并注册' })).toBeDisabled()
  await code.focus()
  await page.keyboard.insertText('123 456')
  await expect(code).toHaveValue('123456')
  await page.getByRole('button', { name: '验证并注册' }).click()
  await expect(page.getByRole('heading', { name: '确认转入账号' })).toBeVisible()
  expect(calls.filter(call => call.path === 'auth/challenges').map(call => call.body)).toEqual(
    Array(2).fill({ channel: 'email', destination: 'reader@example.test', purpose: 'login' }),
  )
  expect(calls.filter(call => call.path === 'auth/verify').at(-1)?.body).toEqual({ id: 'challenge-2', code: '123456' })
  const history = page.getByRole('checkbox', { name: '一个私人问题' })
  await expect(history).not.toBeChecked()
  await history.check()
  await page.getByRole('button', { name: '预览转入' }).click()
  expect(calls.some(call => call.path === 'auth/claim/confirm')).toBe(false)
  await page.getByRole('button', { name: '确认登录' }).click()
  expect(calls.find(call => call.path === 'auth/claim/confirm')?.body).toMatchObject({ selected: [receipt] })
  await expect(page.getByRole('button', { name: /账号独有的历史/ })).toBeVisible()
  await page.getByRole('button', { name: '账号与隐私' }).click()
  await expect(page.getByRole('button', { name: /绑定手机/ })).toHaveCount(0)
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByRole('button', { name: '邮箱登录 / 注册' })).toBeVisible()
  await expect(page.getByText('账号独有的历史')).toHaveCount(0)
})

test('F03 unconfigured login hides the challenge form', async ({ page }) => {
  await prepare(page, { email: false, sms: false })
  await page.goto('/#mine')
  await page.getByRole('button', { name: '账号与隐私' }).click()
  await expect(page.getByText(/登录通道暂未开放/)).toBeVisible()
  await expect(page.getByRole('button', { name: '发送验证码' })).toHaveCount(0)
})

test('F03 reader receives exactly the explicitly previewed sentence on the next turn', async ({ page }) => {
  const calls = await prepare(page)
  await page.goto('/#daily')
  await page.getByRole('button', { name: '领取今日一牌' }).click()
  await page.getByRole('button', { name: '写下后来' }).click()
  await page.getByRole('textbox', { name: '写下后来' }).fill(noteText)
  await page.getByRole('button', { name: '保存手记' }).click()
  await page.getByRole('button', { name: '继续 AI 解读' }).click()
  await page.getByRole('checkbox', { name: '同意发送给 AI' }).check()
  await page.getByText('引用一句手记', { exact: true }).click()
  await page.getByRole('combobox', { name: '这局的手记' }).selectOption({ label: '后来怎样 1' })
  const sentence = '只分享这一句话。'
  await page.getByRole('textbox', { name: '从手记复制要引用的原句' }).fill(sentence)
  await expect(page.getByText('将引用「' + sentence + '」')).toBeVisible()
  await page.getByRole('button', { name: '确认引用到下次解读' }).click()
  expect(calls.some(call => call.path === 'journals/share')).toBe(false)
  await page.getByRole('textbox', { name: '接话' }).fill('这个后记说明了什么？')
  await page.getByRole('button', { name: '提交追问' }).click()
  await expect.poll(() => calls.find(call => call.path === 'journals/share')?.body).toMatchObject({
    target: { id: reading.id, version: 2 }, turn: 'f03-follow-up',
    quotes: [{ text: sentence, local: true }],
  })
  expect(calls.every(call => !JSON.stringify(call.body ?? null).includes('其余手记原文只在本机'))).toBe(true)
})

test('F03 restores identity before accepting a new question and keeps it through the reveal', async ({ page }) => {
  const calls = await prepare(page)
  let releaseIdentity!: () => void
  const pendingIdentity = new Promise<void>(resolve => { releaseIdentity = resolve })
  await page.route('**/api/v1/auth/session', async route => {
    await pendingIdentity
    await route.fulfill({ json: guest })
  })
  const question = '今夜坐哪班船？'
  let submittedQuestion: unknown
  await page.route('**/api/v1/sessions', async route => {
    const body = route.request().postDataJSON()
    submittedQuestion = body.question
    await route.fulfill({ status: 201, json: {
      sessionId: 'question-session', selectionIds: Array.from({ length: 78 }, (_, i) => String(i)),
    } })
  })
  await page.route('**/api/v1/sessions/question-session/reveal', route => route.fulfill({
    json: { ...reading, question: submittedQuestion },
  }))
  await page.goto('/')
  const editor = page.getByRole('textbox', { name: '你的问题（可留空）' })
  try {
    await expect(page.getByRole('button', { name: '三张 · 现状' })).toBeVisible()
    expect(await editor.isEnabled()).toBe(false)
  } finally {
    releaseIdentity()
  }
  await editor.fill(question)
  await page.getByRole('button', { name: '开始抽牌' }).click()
  await page.getByRole('button', { name: '自动补齐' }).click()
  await page.getByRole('button', { name: '直接合读' }).click()
  await expect(page.locator('.round-question')).toHaveText(question)
  expect(submittedQuestion).toBe(question)
  expect(calls.some(call => call.path === 'interpretations')).toBe(false)
})
