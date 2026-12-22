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
