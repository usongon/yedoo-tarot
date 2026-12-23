/**
 * DeepSeek provider 适配。
 *
 * 配置官方 chat completions 端点与 quick/quality 模型名；传输和流式解析复用 `wire.ts`。
 */

import { chat, type Profile, type Transport } from './wire.js'
export function createDeepSeek(config: Transport & { model: 'deepseek-flash' | 'deepseek-v4-pro'; profile: Profile }) {
  if (Object.keys(config).some(k => !['fetch', 'key', 'deadlineMs', 'maxOutputTokens', 'profile', 'model'].includes(k))) throw Error('unsupported route setting')
  if (!['deepseek-flash', 'deepseek-v4-pro'].includes(config.model) || !['off', 'limited', 'higher'].includes(config.profile)) throw Error('invalid profile')
  const settings = config.profile === 'off' ? { thinking: { type: 'disabled' } } : { thinking: { type: 'enabled' }, reasoning_effort: config.profile === 'limited' ? 'low' : 'high' }
  return chat(config, 'https://api.deepseek.com/chat/completions', config.model, { ...settings, max_tokens: config.maxOutputTokens }, 'deepseek')
}
