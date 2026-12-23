/**
 * 身份通道抽象与目标规范化。
 *
 * 定义投递接口，规范化邮箱地址，并校验带 +86 前缀的手机号码。
 */

export type Channel = 'email' | 'sms'

export interface Delivery {
  readonly channel: Channel
  readonly destination: string
  readonly code: string
}

export interface DeliveryPort {
  send(message: Delivery): Promise<void>
}

export interface ChallengeOptions {
  readonly key: Buffer
  readonly now?: () => number
  readonly environment: 'test' | 'development' | 'production'
  readonly email?: DeliveryPort
  readonly sms?: DeliveryPort
}

export function normalizeDestination(channel: Channel, value: string): string | undefined {
  if (channel === 'sms') return /^\+861\d{10}$/.test(value) ? value : undefined
  if (!/^[\x21-\x7E]+$/.test(value)) return undefined
  const parts = value.toLowerCase().split('@')
  if (parts.length !== 2) return undefined
  const [name, domain] = parts as [string, string]
  return value.length <= 254 && name.length <= 64 &&
    /^[a-z0-9_%+-]+(?:\.[a-z0-9_%+-]+)*$/.test(name) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)
    ? name + '@' + domain : undefined
}
