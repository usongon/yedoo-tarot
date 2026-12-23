/** 用内存投递接口记录验证码消息，供身份验证测试读取。 */

import type { Delivery, DeliveryPort } from '../server/identity/channels.js'

export function createMailbox() {
  const messages: Delivery[] = []
  const port: DeliveryPort = {
    async send(message) {
      messages.push({ ...message })
    },
  }
  return { port, messages }
}
