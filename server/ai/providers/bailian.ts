import { chat, type Profile, type Transport } from './wire.js'

const stringArray = { type: 'array', items: { type: 'string' } }
const responseFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'night_ferry_reading',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        stage: { type: 'string' },
        parts: {
          type: 'array',
          items: {
            type: 'object',
            properties: { text: { type: 'string' }, refs: stringArray, sources: stringArray },
            required: ['text', 'refs', 'sources'],
            additionalProperties: false,
          },
        },
      },
      required: ['stage', 'parts'],
      additionalProperties: false,
    },
  },
}

export function createBailian(config: Transport & { workspace: string; profile: Profile }) {
  if (Object.keys(config).some(k => !['fetch', 'key', 'deadlineMs', 'maxOutputTokens', 'profile', 'workspace'].includes(k))) throw Error('unsupported route setting')
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(config.workspace)) throw Error('invalid workspace')
  const settings = { off: { reasoning_effort: 'none' }, limited: { thinking_budget: 128 }, higher: { thinking_budget: 4097 } }
  if (!Object.hasOwn(settings, config.profile)) throw Error('invalid profile')
  return chat(config, 'https://' + config.workspace + '.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions', 'qwen4-max', {
    ...settings[config.profile], max_completion_tokens: config.maxOutputTokens, response_format: responseFormat,
  }, 'bailian')
}
