/**
 * 阿里云 DirectMail / SMS 投递适配。
 *
 * 校验投递目标与验证码，构造邮件或短信并检查服务商响应。上层负责在投递失败后停用挑战。
 */

import { createRequire } from 'node:module'
import { debuglog } from 'node:util'
import { RuntimeOptions } from '@darabonba/typescript'

import { normalizeDestination, type Channel, type Delivery, type DeliveryPort } from './channels.js'

// httpx can trace both the request line and body. Native HTTP tracing can include headers.
const transportNamespaces = ['httpx:header', 'httpx:body']
const nodeNamespaces = ['http', 'https', 'http2', 'tls']
const nativeDebug = nodeNamespaces.map(namespace => debuglog(namespace))

function matchesDebugNamespace(setting: string | undefined, namespaces: readonly string[]): boolean {
  return (setting ?? '').split(/[\s,]+/).some(pattern => {
    if (!pattern || pattern.startsWith('-')) return false
    const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
    const regex = new RegExp('^' + escaped + '$')
    return namespaces.some(namespace => regex.test(namespace))
  })
}

function sensitiveDebugEnvironment(): boolean {
  return matchesDebugNamespace(process.env.DEBUG, transportNamespaces) ||
    matchesDebugNamespace(process.env.NODE_DEBUG?.toLowerCase(), nodeNamespaces)
}

const debugAtImport = sensitiveDebugEnvironment()
function guardProviderDebug(): void {
  if (debugAtImport || sensitiveDebugEnvironment() ||
      nativeDebug.some(logger => logger.enabled) ||
      transportNamespaces.some(namespace => transportDebug.some(debug => debug.enabled(namespace)))) {
    throw new Error('Provider HTTP debugging is enabled')
  }
}

const require = createRequire(import.meta.url)
const transportDebug = ['@darabonba/typescript', '@alicloud/credentials'].map(name => {
  const requireProvider = createRequire(require.resolve(name))
  const requireHttpx = createRequire(requireProvider.resolve('httpx'))
  return requireHttpx('debug') as { enabled(namespace: string): boolean }
})
const Credential = require('@alicloud/credentials') as typeof import('@alicloud/credentials')
const Mail = require('@alicloud/dm20151123') as typeof import('@alicloud/dm20151123')
const Sms = require('@alicloud/dysmsapi20170525') as typeof import('@alicloud/dysmsapi20170525')
const { $OpenApiUtil } = require('@alicloud/openapi-core') as typeof import('@alicloud/openapi-core')

interface Credentials {
  accessKeyId: string
  accessKeySecret: string
}
interface MailOptions {
  accountName: string
}
type MailCredentials = (Credentials & { roleName?: never }) |
  { roleName: string; accessKeyId?: never; accessKeySecret?: never }
interface SmsOptions {
  signName: string
  templateCode: string
}

type MailTransport = Pick<InstanceType<typeof Mail.default>, 'singleSendMailWithOptions'>
type SmsTransport = Pick<InstanceType<typeof Sms.default>, 'sendSmsWithOptions'>
const productionPorts = new WeakSet<DeliveryPort>()
const runtime = new RuntimeOptions({ autoretry: false, connectTimeout: 5_000, readTimeout: 5_000 })

export function productionPort(port: DeliveryPort): boolean {
  return productionPorts.has(port)
}

function configuration(credentials: Credentials, endpoint: string) {
  if (!credentials.accessKeyId.trim() || !credentials.accessKeySecret.trim()) throw new TypeError('Incomplete provider configuration')
  return new $OpenApiUtil.Config({
    accessKeyId: credentials.accessKeyId,
    accessKeySecret: credentials.accessKeySecret,
    regionId: 'cn-hangzhou',
    endpoint,
    protocol: 'HTTPS',
  })
}

function validate(message: Delivery, channel: Channel): void {
  if (message.channel !== channel || normalizeDestination(channel, message.destination) !== message.destination ||
      !/^\d{6}$/.test(message.code)) throw new Error('Invalid verification message')
}

function mailContent(code: string) {
  const instruction = '请在夜渡塔罗输入下方验证码，完成本次身份验证。'
  const expiry = '验证码自生成起 5 分钟内有效。'
  const safety = '请勿向他人分享验证码。若非本人操作，请忽略此邮件。'
  return {
    textBody: ['夜渡塔罗 · 登录验证码', instruction, code, expiry, safety].join('\n\n'),
    htmlBody: `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>夜渡塔罗 · 登录验证码</title></head>
<body style="margin:0;padding:0;background-color:#0c2629;color:#152e30;font-family:PingFang SC,Microsoft YaHei,Helvetica,Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#0c2629">
    <tr><td align="center" style="padding:32px 12px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#faf3e5" style="max-width:500px;border:1px solid #a78049;border-radius:16px">
        <tr><td style="padding:30px 26px 16px">
          <p style="margin:0 0 12px;color:#74501f;font-size:15px;font-weight:700;letter-spacing:2px">夜渡塔罗</p>
          <h1 style="margin:0 0 12px;font-size:28px;font-weight:700;line-height:1.35">登录验证码</h1>
          <p style="margin:0;font-size:15px;line-height:1.75">${instruction}</p>
        </td></tr>
        <tr><td style="padding:4px 26px 0">
          <div style="border:1px solid #d2af68;border-radius:9px;background-color:#133537;color:#ffdf9f;text-align:center;padding:16px 8px;font-family:Menlo,Consolas,monospace;font-size:36px;font-weight:700;line-height:1.35;letter-spacing:5px">${code}</div>
          <p style="margin:12px 0 0;color:#664c2b;font-size:14px;line-height:1.7">${expiry}</p>
        </td></tr>
        <tr><td style="padding:20px 26px 26px">
          <p style="margin:0;padding-top:15px;border-top:1px solid #dccaad;color:#4c5350;font-size:14px;line-height:1.7">${safety}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`,
  }
}

function mailPort(options: MailOptions, transport: MailTransport): DeliveryPort {
  const accountName = normalizeDestination('email', options.accountName)
  if (!accountName) throw new TypeError('Invalid DirectMail sender')
  return Object.freeze({
    async send(message: Delivery) {
      guardProviderDebug()
      validate(message, 'email')
      try {
        const { statusCode, body } = await transport.singleSendMailWithOptions(new Mail.SingleSendMailRequest({
          accountName,
          addressType: 1,
          replyToAddress: false,
          toAddress: message.destination,
          fromAlias: '夜渡塔罗',
          subject: '【夜渡塔罗】登录验证码',
          clickTrace: '0',
          unSubscribeLinkType: 'disabled',
          ...mailContent(message.code),
        }), runtime)
        if (statusCode === undefined || !Number.isInteger(statusCode) || statusCode < 200 || statusCode >= 300 ||
            typeof body?.requestId !== 'string' || !body.requestId.trim()) throw new Error()
      } catch {
        throw new Error('DirectMail delivery failed')
      }
    },
  })
}

function smsPort(options: SmsOptions, transport: SmsTransport): DeliveryPort {
  const { signName, templateCode } = options
  if (!signName.trim() || !templateCode.trim()) throw new TypeError('Incomplete SMS template configuration')
  return Object.freeze({
    async send(message: Delivery) {
      guardProviderDebug()
      validate(message, 'sms')
      try {
        const { statusCode, body } = await transport.sendSmsWithOptions(new Sms.SendSmsRequest({
          phoneNumbers: message.destination.slice(3),
          signName,
          templateCode,
          templateParam: JSON.stringify({ code: message.code }),
        }), runtime)
        if (statusCode === undefined || statusCode < 200 || statusCode >= 300 || body?.code !== 'OK') throw new Error()
      } catch {
        throw new Error('SMS delivery failed')
      }
    },
  })
}

export function createAliyunMail(options: MailOptions & MailCredentials): DeliveryPort {
  const endpoint = 'dm.aliyuncs.com'
  let config
  if (options.roleName !== undefined) {
    if (!/^[a-zA-Z0-9@_.-]{1,64}$/.test(options.roleName) || options.roleName === '.' || options.roleName === '..' ||
        options.accessKeyId !== undefined || options.accessKeySecret !== undefined) {
      throw new TypeError('Invalid DirectMail ECS role configuration')
    }
    const credential = new Credential.default(new Credential.Config({
      type: 'ecs_ram_role',
      roleName: options.roleName,
      disableIMDSv1: true,
      asyncCredentialUpdateEnabled: false,
      timeout: 1_000,
      connectTimeout: 1_000,
    }))
    config = new $OpenApiUtil.Config({ credential, regionId: 'cn-hangzhou', endpoint, protocol: 'HTTPS' })
  } else {
    config = configuration(options, endpoint)
  }
  const port = mailPort(options, new Mail.default(config))
  productionPorts.add(port)
  return port
}

export function createAliyunSms(options: SmsOptions & Credentials): DeliveryPort {
  const port = smsPort(options, new Sms.default(configuration(options, 'dysmsapi.aliyuncs.com')))
  productionPorts.add(port)
  return port
}

export { mailPort as createAliyunMailWithTransport, smsPort as createAliyunSmsWithTransport }
