/**
 * 可选 OSS 图片投递。
 *
 * 为已批准的发布图片生成短期 V4 GET URL；只处理静态牌图，不接收或存储用户数据。
 */

import OSS from 'ali-oss'
import { releaseName } from './releases.js'
import type { PublishedDelivery } from './routes.js'

export interface OssDeliveryConfig {
  bucket: string
  cname: string
  region?: string
}

export interface OssTemporaryCredentials {
  accessKeyId: string
  accessKeySecret: string
  stsToken: string
  expiresAt: number
}

export type OssCredentialProvider = () => Promise<OssTemporaryCredentials>

export function ossImageKey(version: string, sha256: string): string {
  if (version.length > 64 || !releaseName.test(version) || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new TypeError('Invalid OSS image key')
  }
  return `night-ferry/published/${version}/${sha256}.webp`
}

export function ossImageCacheControl(width: number): string {
  return width === 756 ? 'private, no-store' : 'private, max-age=120'
}

const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export function createOssImageSigner(
  { bucket, cname, region = 'oss-cn-hangzhou' }: OssDeliveryConfig,
  getCredentials: OssCredentialProvider,
): NonNullable<PublishedDelivery['signImage']> {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
      cname.length > 253 || !hostname.test(cname) || !/^oss-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(region) ||
      typeof getCredentials !== 'function') {
    throw new TypeError('Invalid OSS delivery configuration')
  }
  const origin = `https://${cname}`
  return async ({ version, sha256, id, width, expiresInSeconds, cacheControl }) => {
    const key = ossImageKey(version, sha256)
    if ((id === 'back' ? width !== 224 : ![160, 480, 756].includes(width)) ||
        !Number.isSafeInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > 180 ||
        cacheControl !== ossImageCacheControl(width)) {
      throw new TypeError('Invalid OSS image policy')
    }

    try {
      const { accessKeyId, accessKeySecret, stsToken, expiresAt } = await getCredentials()
      const ttl = Math.min(expiresInSeconds, Math.floor((expiresAt - Date.now()) / 1000))
      if (![accessKeyId, accessKeySecret, stsToken].every(value => typeof value === 'string' && value.trim()) ||
          !Number.isSafeInteger(expiresAt) || ttl < 1) {
        throw new Error('Invalid temporary credentials')
      }
      const client = new OSS({
        accessKeyId, accessKeySecret, stsToken, bucket, region,
        endpoint: origin, cname: true, secure: true, authorizationV4: true,
        refreshSTSToken: getCredentials,
      })
      const url = new URL(await client.signatureUrlV4('GET', ttl, {
        queries: { 'response-cache-control': cacheControl },
      }, key))
      if (url.origin !== origin || url.pathname !== '/' + key || url.username || url.password || url.hash) {
        throw new Error('Invalid signed image URL')
      }
      return url
    } catch {
      throw new Error('OSS image signing failed')
    }
  }
}
