/** 验证邮箱和短信登录、绑定、投递失败处理及生产投递通道限制。 */

import { createRequire } from 'node:module'
import { expect, test, vi } from 'vitest'
import { buildApi } from '../apps/api.js'
import { productionChallenges } from '../apps/production-config.js'
import { createCatalog } from '../contracts/catalog.js'
import { transactionOn } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { createAliyunMailWithTransport, createAliyunSmsWithTransport } from '../server/identity/aliyun.js'
import { createChallengeService, type VerifiedIdentity } from '../server/identity/challenges.js'
import { createMailbox } from './mailbox.js'
import { mysqlConfigured, withTestDatabase } from './mysql.js'

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('C05 registers and binds either channel', async () =>
  withTestDatabase(async config => {
    await migrate(config)
    const origin = 'https://night-ferry.example'
    const { messages: inbox, port } = createMailbox()
    let now = 1_800_000_000_000
    const accounts: { id: string; cookie: string }[] = []
    const api = buildApi({
      catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
      identity: {
        origin,
        transaction: work => transactionOn(config, work),
        challenges: {
          key: Buffer.alloc(32, 1), now: () => now, environment: 'test',
          email: port, sms: port,
        },
      },
    })
    const sources = new Map<string, string>()
    const post = (path: string, payload: object, cookie?: string, sourceOverride?: string) => {
      let remoteAddress = sourceOverride
      if (!remoteAddress && path === 'challenges' && 'destination' in payload && typeof payload.destination === 'string') {
        const destination = payload.destination.toLowerCase()
        remoteAddress = sources.get(destination) ?? '192.0.2.' + (sources.size + 1)
        sources.set(destination, remoteAddress)
      }
      return api.inject({
        method: 'POST', url: '/api/v1/auth/' + path, payload, headers: { origin, ...(cookie && { cookie }) },
        ...(remoteAddress && { remoteAddress }),
      })
    }
    const challenge = async (channel: string, destination: string, purpose = 'login', cookie?: string) => {
      const response = await post('challenges', { channel, destination, purpose }, cookie)
      expect(response.statusCode).toBe(201)
      expect(Object.keys(response.json()).sort()).toEqual(['expiresAt', 'id'])
      expect(response.json().expiresAt).toBe(new Date(now + 5 * 60_000).toISOString())
      const code = inbox.at(-1)!.code
      expect(code).toMatch(/^\d{6}$/)
      return { id: response.json().id as string, code }
    }
    const cookieFor = (response: { headers: Record<string, unknown> }) => String(response.headers['set-cookie']).split(';')[0]!
    try {
      const guest = await post('guest', {})
      const stale = cookieFor(guest)
      expect((await post('logout', {}, stale)).statusCode).toBe(204)
      const request = { channel: 'email', destination: 'recovered@example.invalid', purpose: 'login' }
      const duplicate = await post('challenges', request, stale + '; ' + stale)
      expect(duplicate.statusCode).toBe(401)
      expect(duplicate.headers['set-cookie']).toBeUndefined()
      const rejected = await post('challenges', request, stale)
      expect(rejected.statusCode).toBe(401)
      expect(rejected.headers['set-cookie']).toMatch(/Max-Age=0/)
      expect(inbox).toHaveLength(0)
      expect((await post('verify', await challenge('email', request.destination))).statusCode).toBe(200)
      for (const [current, added] of [
        [['email', 'first@example.invalid'], ['sms', '+8610000000001']],
        [['sms', '+8610000000002'], ['email', 'second@example.invalid']],
      ] as const) {
        const credential = await challenge(current[0], current[1])
        const attempts = await Promise.all(Array.from({ length: 6 }, () => post('verify', credential)))
        expect(attempts.map(result => result.statusCode).sort()).toEqual([200, 401, 401, 401, 401, 401])
        const account = attempts.find(result => result.statusCode === 200)!
        const cookie = cookieFor(account)
        accounts.push({ id: account.json().id, cookie })
        now += 61_000
        const proof = await challenge(current[0], current[1], 'bind-current', cookie)
        const additional = await challenge(added[0], added[1], 'bind-new', cookie)
        expect((await post('verify', additional, cookie)).statusCode).toBe(401)
        expect((await post('bind', { current: proof, added: additional })).statusCode).toBe(401)
        const bound = await Promise.all(Array.from({ length: 2 }, () =>
          post('bind', { current: proof, added: additional }, cookie)))
        expect(bound.map(result => result.statusCode).sort()).toEqual([200, 401])
        expect(bound.find(result => result.statusCode === 200)!.json()).toEqual(account.json())
        now += 61_000
        const next = await post('verify', await challenge(added[0], added[1]))
        expect(next.json()).toEqual(account.json())
        now += 61_000
      }
      const [first, second] = accounts as [{ id: string; cookie: string }, { id: string; cookie: string }]
      expect(first.id).not.toEqual(second.id)
      const current = await challenge('email', 'first@example.invalid', 'bind-current', first.cookie)
      const foreign = await challenge('sms', '+8610000000002', 'bind-new', first.cookie)
      expect((await post('bind', { current, added: foreign }, second.cookie)).statusCode).toBe(401)
      expect((await post('bind', { current, added: foreign }, first.cookie)).statusCode).toBe(409)
      now += 61_000
      const stillSecond = await post('verify', await challenge('sms', '+8610000000002'))
      expect(stillSecond.json().id).toBe(second.id)
      const emailOnly = await post('verify', await challenge('email', 'single@example.invalid'))
      const smsOnly = await post('verify', await challenge('sms', '+8610000000003'))
      now += 61_000
      for (const [owner, currentChannel, currentAddress, otherChannel, otherAddress] of [
        [emailOnly, 'email', 'single@example.invalid', 'sms', '+8610000000003'],
        [smsOnly, 'sms', '+8610000000003', 'email', 'single@example.invalid'],
      ] as const) {
        const cookie = cookieFor(owner)
        const current = await challenge(currentChannel, currentAddress, 'bind-current', cookie)
        const added = await challenge(otherChannel, otherAddress, 'bind-new', cookie)
        expect((await post('bind', { current, added }, cookie)).statusCode).toBe(409)
        now += 61_000
        expect((await post('verify', await challenge(currentChannel, currentAddress))).json()).toEqual(owner.json())
        now += 61_000
      }
      const initial = await challenge('email', 'resend@example.invalid')
      const throttled = await post('challenges', {
        channel: 'email', destination: 'RESEND@example.invalid', purpose: 'login',
      }, first.cookie, '192.0.2.250')
      expect(throttled.statusCode).toBe(429)
      expect(throttled.headers['cache-control']).toBe('no-store')
      now += 61_000
      const replacement = await challenge('email', 'resend@example.invalid')
      expect((await post('verify', initial)).statusCode).toBe(401)
      now += 300_001
      expect((await post('verify', replacement)).statusCode).toBe(401)
      const exhausted = await challenge('email', 'retry@example.invalid')
      const wrong = exhausted.code === '123456' ? '234567' : '123456'
      for (const status of [401, 401, 401, 401, 429]) {
        expect((await post('verify', { id: exhausted.id, code: wrong })).statusCode).toBe(status)
      }
      expect((await post('verify', exhausted)).statusCode).toBe(429)
    } finally {
      await api.close()
    }
  }))

test('C05 reports absent channels and rejects test transport in production', async () => {
  const origin = 'https://night-ferry.example'
  const mailbox = createMailbox()
  const transaction = vi.fn(async () => { throw new Error('Database should not be reached') })
  vi.stubEnv('NODE_ENV', 'production')
  const api = buildApi({
    catalog: createCatalog({ deckVersion: 'deck', meaningVersion: 'meaning', imageManifestVersion: 'images' }),
    identity: {
      origin, transaction,
      challenges: { environment: 'test', key: Buffer.alloc(32, 1), email: mailbox.port },
    },
  })
  try {
    for (const [channel, destination] of [['email', 'missing@example.invalid'], ['sms', '+8610000000000']]) {
      const result = await api.inject({
        method: 'POST', url: '/api/v1/auth/challenges', headers: { origin },
        payload: { channel, destination, purpose: 'login' },
      })
      expect(result.statusCode).toBe(503)
      expect(result.json()).toEqual({ code: 'unavailable', message: '验证通道暂时不可用' })
      expect(result.headers['cache-control']).toBe('no-store')
    }
    expect(mailbox.messages).toEqual([])
    expect(transaction).not.toHaveBeenCalled()
  } finally {
    await api.close()
    vi.unstubAllEnvs()
  }
})

test('C05 DirectMail uses one recipient, requires acceptance and sanitizes provider failures', async () => {
  type Response = Awaited<ReturnType<Parameters<typeof createAliyunMailWithTransport>[1]['singleSendMailWithOptions']>>
  const send = vi.fn<Parameters<typeof createAliyunMailWithTransport>[1]['singleSendMailWithOptions']>()
  const port = createAliyunMailWithTransport({ accountName: 'sender@example.invalid' }, { singleSendMailWithOptions: send })
  const message = { channel: 'email', destination: 'recipient@example.invalid', code: '012345' } as const
  send.mockResolvedValueOnce({ statusCode: 200, body: { requestId: 'synthetic' } } as Response)
  await port.send(message)
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    accountName: 'sender@example.invalid', toAddress: message.destination, addressType: 1, replyToAddress: false,
    fromAlias: '夜渡塔罗', subject: '【夜渡塔罗】登录验证码', clickTrace: '0', unSubscribeLinkType: 'disabled',
    textBody: expect.stringContaining(message.code),
    htmlBody: expect.stringContaining('>' + message.code + '</div>'),
  }), expect.objectContaining({ autoretry: false }))
  const [request] = send.mock.calls[0]!
  expect(request.subject).not.toContain(message.code)
  expect(request.attachments).toBeUndefined()
  for (const body of [request.htmlBody, request.textBody]) {
    expect(body).toContain('5 分钟内有效')
    expect(body).toContain('请勿向他人分享验证码')
    expect(body).toContain('若非本人操作，请忽略此邮件')
    expect(body).not.toContain(message.destination)
    expect(body).not.toMatch(/<\s*(?:a|img|script|link)\b|https?:|url\s*\(/i)
  }
  await expect(port.send({ ...message, destination: 'first@example.invalid,second@example.invalid' }))
    .rejects.toThrow('Invalid verification message')
  expect(send).toHaveBeenCalledTimes(1)
  send.mockResolvedValueOnce({ statusCode: 403 } as Response)
  await expect(port.send(message)).rejects.toThrow('DirectMail delivery failed')
  send.mockResolvedValueOnce({ statusCode: 200, body: { requestId: ' ' } } as Response)
  await expect(port.send(message)).rejects.toThrow(/^DirectMail delivery failed$/)
  send.mockRejectedValueOnce(new Error('provider-only detail'))
  await expect(port.send(message)).rejects.toThrow(/^DirectMail delivery failed$/)
})

test('C05 SMS uses a string in the template and checks business status', async () => {
  type Response = Awaited<ReturnType<Parameters<typeof createAliyunSmsWithTransport>[1]['sendSmsWithOptions']>>
  const send = vi.fn<Parameters<typeof createAliyunSmsWithTransport>[1]['sendSmsWithOptions']>()
  const port = createAliyunSmsWithTransport({ signName: '示例', templateCode: 'SMS_TEST' }, { sendSmsWithOptions: send })
  const message = { channel: 'sms', destination: '+8610000000000', code: '012345' } as const
  send.mockResolvedValueOnce({ statusCode: 200, body: { code: 'OK' } } as Response)
  await port.send(message)
  expect(send).toHaveBeenCalledWith(expect.objectContaining({
    phoneNumbers: '10000000000', signName: '示例', templateCode: 'SMS_TEST',
    templateParam: '{"code":"012345"}',
  }), expect.objectContaining({ autoretry: false }))
  send.mockResolvedValueOnce({ statusCode: 200, body: { code: 'BUSINESS_REJECTED' } } as Response)
  await expect(port.send(message)).rejects.toThrow(/^SMS delivery failed$/)
  send.mockResolvedValueOnce({ statusCode: 503, body: { code: 'OK' } } as Response)
  await expect(port.send(message)).rejects.toThrow(/^SMS delivery failed$/)
})

test('C05 blocks debug logging configured before loading Aliyun', async () => {
  vi.stubEnv('DEBUG', 'httpx:header')
  vi.resetModules()
  try {
    const { createAliyunSmsWithTransport } = await import('../server/identity/aliyun.js')
    vi.stubEnv('DEBUG', '')
    const send = vi.fn()
    const port = createAliyunSmsWithTransport({ signName: '示例', templateCode: 'SMS_TEST' }, { sendSmsWithOptions: send })
    await expect(port.send({ channel: 'sms', destination: '+8610000000000', code: '012345' }))
      .rejects.toThrow('Provider HTTP debugging is enabled')
    expect(send).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
  }
})

test('C05 blocks debug logging enabled after loading Aliyun', async () => {
  const mail = vi.fn()
  const sms = vi.fn()
  const emailPort = createAliyunMailWithTransport({ accountName: 'sender@example.invalid' }, { singleSendMailWithOptions: mail })
  const smsPort = createAliyunSmsWithTransport({ signName: '示例', templateCode: 'SMS_TEST' }, { sendSmsWithOptions: sms })
  vi.stubEnv('DEBUG', '*')
  try {
    await expect(emailPort.send({ channel: 'email', destination: 'recipient@example.invalid', code: '012345' }))
      .rejects.toThrow('Provider HTTP debugging is enabled')
    await expect(smsPort.send({ channel: 'sms', destination: '+8610000000000', code: '012345' }))
      .rejects.toThrow('Provider HTTP debugging is enabled')
    vi.stubEnv('DEBUG', '')
    vi.stubEnv('NODE_DEBUG', 'H*')
    await expect(smsPort.send({ channel: 'sms', destination: '+8610000000000', code: '012345' }))
      .rejects.toThrow('Provider HTTP debugging is enabled')
    expect(mail).not.toHaveBeenCalled()
    expect(sms).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})

test.skipIf(!mysqlConfigured && process.env.NF_REQUIRE_TEST_DB !== '1')('C05 proof cannot be forged, cross transactions or be reused', async () =>
  withTestDatabase(async config => {
    await migrate(config)
    const mailbox = createMailbox()
    const service = createChallengeService(work => transactionOn(config, work), {
      key: Buffer.alloc(32, 1), environment: 'test', email: mailbox.port,
    })
    const challenge = await service.sendChallenge({ channel: 'email', destination: 'proof@example.invalid', purpose: 'login' })
    const input = { id: challenge.id, code: mailbox.messages[0]!.code, purpose: 'login', actorId: null } as const
    const proof = await service.withVerification([challenge.id], async (_tx, scope) => {
      await expect(scope.authenticate({} as VerifiedIdentity)).rejects.toMatchObject({ statusCode: 401 })
      return scope.verify(input)
    })
    await service.withVerification([challenge.id], async (_tx, scope) => {
      await expect(scope.authenticate(proof)).rejects.toMatchObject({ statusCode: 401 })
      const valid = await scope.verify(input)
      const results = await Promise.allSettled([scope.authenticate(valid), scope.authenticate(valid)])
      expect(results[0]).toMatchObject({ status: 'fulfilled', value: { kind: 'account' } })
      expect(results[1]).toMatchObject({ status: 'rejected', reason: { statusCode: 401 } })
    })
    await expect(service.withVerification([challenge.id], (_tx, scope) => scope.verify(input)))
      .rejects.toMatchObject({ statusCode: 401 })
  }))


test('C05 only configures DirectMail with one complete authentication mode', () => {
  const key = Buffer.alloc(32, 1)
  const account = { NF_MAIL_ACCOUNT_NAME: 'sender@example.invalid' }
  const role = { NF_MAIL_ECS_ROLE_NAME: 'mail-test-role' }
  const accessKeys = { NF_MAIL_ACCESS_KEY_ID: 'synthetic-id', NF_MAIL_ACCESS_KEY_SECRET: 'mock' }
  expect(productionChallenges(key, {}).email).toBeUndefined()
  expect(productionChallenges(key, { ...account, ...role }).email).toBeDefined()
  expect(productionChallenges(key, { ...account, ...accessKeys }).email).toBeDefined()
  for (const env of [account, role, accessKeys, { ...account, ...role, ...accessKeys },
    { ...account, ...role, NF_MAIL_ACCESS_KEY_ID: '' }, { ...account, NF_MAIL_ECS_ROLE_NAME: ' ' },
    { ...account, NF_MAIL_ECS_ROLE_NAME: '../other' }]) {
    expect(() => productionChallenges(key, env)).toThrow(/DirectMail/)
  }
})

test('C05 lazily caches and renews DirectMail ECS role credentials using IMDSv2 only', async () => {
  const require = createRequire(import.meta.url)
  const { default: Mail } = require('@alicloud/dm20151123') as typeof import('@alicloud/dm20151123')
  const requireCredential = createRequire(require.resolve('@alicloud/credentials'))
  type MetadataRequest = { method: string; path: string; headers: Record<string, string> }
  const metadata = requireCredential('./providers/http') as {
    doRequest(request: MetadataRequest): Promise<{ statusCode: number; body: Buffer }>
  }
  const rpc = vi.spyOn(Mail.prototype, 'singleSendMailWithOptions')
  const mockMetadata = vi.spyOn(metadata, 'doRequest')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
  const accepted: Array<string | undefined> = []
  const clients: InstanceType<typeof Mail>[] = []
  let issued = 0
  const role = 'mail-test-role'
  const message = { channel: 'email', destination: 'recipient@example.invalid', code: '000000' } as const
  const env = { NF_MAIL_ACCOUNT_NAME: 'sender@example.invalid', NF_MAIL_ECS_ROLE_NAME: role }
  try {
    rpc.mockImplementation(async function (this: InstanceType<typeof Mail>) {
      expect(this._credential.getType()).toBe('ecs_ram_role')
      clients.push(this)
      const credential = await this._credential.getCredential()
      accepted.push(credential.securityToken)
      return { statusCode: 200, body: { requestId: 'synthetic' } } as Awaited<ReturnType<typeof rpc>>
    })
    mockMetadata.mockImplementation(async request => {
      if (request.method === 'PUT') {
        expect(request.path).toBe('/latest/api/token')
        expect(request.headers['x-aliyun-ecs-metadata-token-ttl-seconds']).toBeTruthy()
        return { statusCode: 200, body: Buffer.from('mock-imdsv2') }
      }
      expect(request.method).toBe('GET')
      expect(request.path).toBe('/latest/meta-data/ram/security-credentials/' + role)
      expect(request.headers['x-aliyun-ecs-metadata-token']).toBe('mock-imdsv2')
      return { statusCode: 200, body: Buffer.from(JSON.stringify({
        AccessKeyId: 'mock-id', AccessKeySecret: 'fake', SecurityToken: 'mock-' + ++issued,
        Code: 'Success', Expiration: new Date(Date.now() + 2 * 60 * 60_000).toISOString().replace('.000Z', 'Z'),
      })) }
    })
    const { email } = productionChallenges(Buffer.alloc(32, 1), env)
    expect(mockMetadata).not.toHaveBeenCalled()
    await email!.send(message)
    await email!.send(message)
    expect(mockMetadata).toHaveBeenCalledTimes(2)
    clock.mockReturnValue(Date.now() + 61 * 60_000)
    await email!.send(message)
    expect(mockMetadata).toHaveBeenCalledTimes(4)
    expect(accepted).toEqual(['mock-1', 'mock-1', 'mock-2'])
    expect(new Set(clients).size).toBe(1)

    mockMetadata.mockClear().mockResolvedValueOnce({ statusCode: 503, body: Buffer.from('mock private detail') })
    const fresh = productionChallenges(Buffer.alloc(32, 1), env)
    await expect(fresh.email!.send(message)).rejects.toThrow(/^DirectMail delivery failed$/)
    expect(mockMetadata.mock.calls.map(([request]) => request.method)).toEqual(['PUT'])

    mockMetadata.mockClear()
      .mockResolvedValueOnce({ statusCode: 200, body: Buffer.from('mock-imdsv2') })
      .mockResolvedValueOnce({ statusCode: 403, body: Buffer.from('mock private detail') })
    const forbidden = productionChallenges(Buffer.alloc(32, 1), env)
    await expect(forbidden.email!.send(message)).rejects.toThrow(/^DirectMail delivery failed$/)
    expect(mockMetadata.mock.calls.map(([request]) => request.method)).toEqual(['PUT', 'GET'])
  } finally {
    rpc.mockRestore()
    mockMetadata.mockRestore()
    clock.mockRestore()
  }
})
