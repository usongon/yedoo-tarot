/**
 * 生产环境配置解析。
 *
 * 校验站点来源、各用途密钥、发布牌组和图片投递方式，并解析可选的邮件、短信与 OSS 配置。
 */

import { isAbsolute } from 'node:path'
import { createCatalog } from '../contracts/catalog.js'
import { loadApprovedReleases } from '../server/catalog/load.js'
import { createOssImageSigner } from '../server/catalog/oss.js'
import { createReleases } from '../server/catalog/releases.js'
import type { PublishedDelivery } from '../server/catalog/routes.js'
import { createAliyunMail, createAliyunSms } from '../server/identity/aliyun.js'
import type { ChallengeOptions } from '../server/identity/channels.js'

export function secret(name: string, env = process.env): Buffer {
  const value = env[name]
  if (!value || !/^[0-9a-f]{64}$/.test(value)) throw new Error('Expected a 32-byte hex secret in ' + name)
  return Buffer.from(value, 'hex')
}

export function runtimeSecrets(env = process.env) {
  const signingKey = secret('NF_SESSION_KEY', env)
  const commandKey = secret('NF_COMMAND_KEY', env)
  const grantCodeKey = secret('NF_GRANT_CODE_KEY', env)
  const challengeKey = secret('NF_CHALLENGE_KEY', env)
  const keys = [signingKey, commandKey, grantCodeKey, challengeKey]
  if (new Set(keys.map(key => key.toString('hex'))).size !== keys.length) throw new Error('Expected distinct runtime secrets')
  const keyVersion = env.NF_SESSION_KEY_VERSION ?? 'v1'
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(keyVersion)) throw new Error('Invalid session key version')
  return { sessions: { keyVersion, commandKey, keys: { [keyVersion]: signingKey } }, grantCodeKey, challengeKey }
}

function canonicalHttpsDomain(origin: string, name: string) {
  const error = 'Expected a canonical HTTPS domain in ' + name
  const url = URL.parse(origin)
  if (!url || url.protocol !== 'https:' || url.origin !== origin || url.port ||
      !url.hostname.includes('.') || url.hostname.includes('*')) throw new Error(error)
  return origin
}

export function productionOrigin(env = process.env) {
  const origin = env.NF_PUBLIC_ORIGIN
  if (!origin) throw new Error('NF_PUBLIC_ORIGIN is required')
  return canonicalHttpsDomain(origin, 'NF_PUBLIC_ORIGIN')
}

export function productionLegacyOrigin(env = process.env) {
  const origin = env.NF_LEGACY_ORIGIN
  return origin === undefined ? undefined : canonicalHttpsDomain(origin, 'NF_LEGACY_ORIGIN')
}

export function productionPort(env = process.env) {
  const value = env.NF_API_PORT ?? '8080'
  if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535) throw new Error('Invalid NF_API_PORT')
  return Number(value)
}

export function productionRelease(env = process.env) {
  const root = env.NF_RELEASE_ROOT
  const version = env.NF_RELEASE_VERSION
  if (!root || !isAbsolute(root) || !version) throw new Error('Expected absolute NF_RELEASE_ROOT and NF_RELEASE_VERSION')
  const releases = createReleases(loadApprovedReleases(root, env.NF_RELEASE_MANIFEST_HASHES))
  if (!releases.get(version)) throw new Error('Expected an approved deck version in NF_RELEASE_VERSION')
  return {
    releases,
    catalog: createCatalog({ deckVersion: version, meaningVersion: version, imageManifestVersion: version }),
  }
}

export function productionDelivery(releases: PublishedDelivery['releases'], env = process.env): PublishedDelivery {
  const mode = env.NF_IMAGE_DELIVERY ?? 'filesystem'
  if (mode === 'filesystem') return { releases }
  if (mode !== 'oss') throw new Error('Invalid NF_IMAGE_DELIVERY')
  const { NF_OSS_BUCKET: bucket, NF_OSS_CNAME: cname, NF_OSS_REGION: region,
    NF_OSS_ACCESS_KEY_ID: accessKeyId, NF_OSS_ACCESS_KEY_SECRET: accessKeySecret,
    NF_OSS_STS_TOKEN: stsToken, NF_OSS_STS_EXPIRES_AT: expiry } = env
  const expiresAt = Date.parse(expiry ?? '')
  if (!bucket || !cname || !accessKeyId || !accessKeySecret || !stsToken || !(expiresAt > Date.now())) {
    throw new Error('Expected unexpired temporary OSS signing credentials')
  }
  return { releases, signImage: createOssImageSigner({ bucket, cname, ...(region && { region }) },
    async () => ({ accessKeyId, accessKeySecret, stsToken, expiresAt })) }
}

export function productionChallenges(key: Buffer, env = process.env): ChallengeOptions {
  const { NF_MAIL_ACCESS_KEY_ID: mailId, NF_MAIL_ACCESS_KEY_SECRET: mailKey, NF_MAIL_ACCOUNT_NAME: accountName,
    NF_MAIL_ECS_ROLE_NAME: roleName, NF_SMS_ACCESS_KEY_ID: smsId, NF_SMS_ACCESS_KEY_SECRET: smsKey, NF_SMS_SIGN_NAME: signName, NF_SMS_TEMPLATE_CODE: templateCode } = env
  const complete = (...values: (string | undefined)[]) => values.every(value => Boolean(value?.trim()))
  let email: ChallengeOptions['email']
  if (roleName !== undefined) {
    if (!roleName.trim() || !accountName?.trim() || mailId !== undefined || mailKey !== undefined) {
      throw new Error('Expected a DirectMail sender and ECS role without access keys')
    }
    email = createAliyunMail({ roleName, accountName })
  } else if ([mailId, mailKey, accountName].some(value => value !== undefined)) {
    if (!mailId?.trim() || !mailKey?.trim() || !accountName?.trim()) {
      throw new Error('Incomplete DirectMail access key configuration')
    }
    email = createAliyunMail({ accessKeyId: mailId, accessKeySecret: mailKey, accountName })
  }
  return {
    key, environment: 'production',
    ...(email && { email }),
    ...(smsId && smsKey && signName && templateCode && complete(smsId, smsKey, signName, templateCode) &&
      { sms: createAliyunSms({ accessKeyId: smsId, accessKeySecret: smsKey, signName, templateCode }) }),
  }
}
