/**
 * 模型 HTTP/SSE 传输层。
 *
 * 发送流式 chat completions、解析 SSE 增量与 usage、处理中止/超时；业务侧通过 Provider 接口拿到分块，不感知具体 provider。
 */

import { chartInstructions, instructions } from '../prompts.js'

import type { ModelInput } from '../context.js'
/** 推理档位由服务商适配器转换为对应的思考预算或推理强度参数。 */
export type Profile = 'off' | 'limited' | 'higher'
/** HTTP 传输参数；key 只在内存中用于 Authorization，不进入日志/模型输入。 */
export interface Transport { fetch: typeof fetch; key: string; deadlineMs: number; maxOutputTokens: number }
/** 从流中读取的用量。缺少用量时，执行器无法结算实际费用。 */
export interface Usage { input: number; output: number; cached?: number }
/** 流式 provider 的单个结果：可读文本、最终 usage 或失败标记。 */
export type ProviderChunk = { content: string } | { usage: Usage } | { failed: true }
/** 模型访问的统一流式接口；具体 provider 只负责协议适配与端点。 */
export interface Provider { protocol?: 'bailian'|'deepseek'; model: string; stream(input: ModelInput, signal: AbortSignal): AsyncIterable<ProviderChunk> }
/**
 * 构造兼容 OpenAI chat completions 的 SSE provider。
 *
 * 请求体包含 model/system+user messages、stream 与 usage 选项；响应必须是 SSE。
 * 部分结束原因或输出超限会产生 failed 标记。网络错误、协议错误和超时会向调用方抛出异常。
 */
export function chat(transport: Transport, url: string, model: string, settings: object, protocol: "bailian" | "deepseek"): Provider {
  if (!Number.isSafeInteger(transport.maxOutputTokens) || transport.maxOutputTokens < 1 || transport.maxOutputTokens > 65536 || !transport.key || !Number.isSafeInteger(transport.deadlineMs) || transport.deadlineMs <= 0 || transport.deadlineMs > 2147483647) throw Error('invalid transport')
  const rejected = new Set(protocol === 'deepseek' ? ['length', 'content_filter', 'insufficient_system_resource', 'aborted'] : ['length'])
  const outputCap = transport.maxOutputTokens
  return {
    protocol, model, async *stream(input, signal) {
      const abort = AbortSignal.any([signal, AbortSignal.timeout(transport.deadlineMs)])
      abort.throwIfAborted()
      const res = await transport.fetch(url, {
        method: 'POST', redirect: 'error', signal: abort, headers: {
          Authorization: 'Bearer ' + transport.key, 'Content-Type': 'application/json'
        }, body: JSON.stringify({
          model, ...settings, stream: true, stream_options: { include_usage: true },
          messages: [{ role: 'system', content: input.chart ? chartInstructions : instructions }, { role: 'user', content: input.payload }]
        })
      })
      if (res.status !== 200 || !res.body || !res.headers.get('content-type')?.startsWith('text/event-stream')) throw Error('invalid response')
      const reader = res.body.getReader()
      const cancel = () => { void reader.cancel().catch(() => { }) }
      abort.addEventListener('abort', cancel)
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let buffer = '', size = 0, stopped = false, used = false, done = false
      let generated = false
      try {
        while (true) {
          abort.throwIfAborted()
          const next = await reader.read()
          if (next.done) break
          size += next.value.length
          if (size > 524288) throw Error('response too large')
          buffer += decoder.decode(next.value, { stream: true })
          for (let match; (match = /\r?\n\r?\n/.exec(buffer));) {
            const event = buffer.slice(0, match.index)
            buffer = buffer.slice(match.index + match[0].length)
            const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')
            if (!data) continue
            if (done) throw Error('trailing data')
            if (data === '[DONE]') { done = true; continue }
            const chunk = JSON.parse(data)
            if (chunk.error || !Array.isArray(chunk.choices) || chunk.choices.length > 1) throw Error('invalid chunk')
            for (const choice of chunk.choices) {
              if (stopped || choice.index !== 0 || !choice.delta || typeof choice.delta !== 'object' || Array.isArray(choice.delta) ||
                (choice.delta.role != null && choice.delta.role !== 'assistant') || choice.delta.tool_calls != null || choice.delta.function_call != null ||
                (choice.finish_reason != null && choice.finish_reason !== 'stop' && !rejected.has(choice.finish_reason))) throw Error('invalid choice')
              if (choice.delta.reasoning_content != null) {
                if (typeof choice.delta.reasoning_content !== 'string') throw Error('invalid reasoning delta')
                generated ||= choice.delta.reasoning_content.length > 0
              }
              stopped = choice.finish_reason != null
              if (rejected.has(choice.finish_reason)) yield { failed: true }
              if (choice.delta.content != null) {
                if (typeof choice.delta.content !== 'string') throw Error('invalid content')
                generated ||= choice.delta.content.length > 0
                if (!rejected.has(choice.finish_reason)) yield { content: choice.delta.content }
              }
            }
            if (chunk.usage != null) {
              const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = chunk.usage
              if (used || !stopped || ![input, output, total].every(n => Number.isSafeInteger(n) && n >= 0) || input === 0 || (generated && output === 0) || input + output !== total) throw Error('invalid usage')
              used = true
              const cached = protocol === 'bailian' ? chunk.usage.prompt_tokens_details?.cached_tokens : chunk.usage.prompt_cache_hit_tokens
              if (cached !== undefined && (!Number.isSafeInteger(cached) || cached < 0 || cached > input)) throw Error('invalid cached usage')
              if (protocol === 'deepseek' && (cached !== undefined || chunk.usage.prompt_cache_miss_tokens !== undefined) &&
                (!Number.isSafeInteger(chunk.usage.prompt_cache_miss_tokens) || chunk.usage.prompt_cache_miss_tokens !== input - cached)) throw Error('invalid cache breakdown')
              if (output > outputCap) yield { failed: true }
              yield { usage: { input, output, ...(cached === undefined ? {} : { cached }) } }
            }
          }
        }
        abort.throwIfAborted()
        if (!done || !stopped || (buffer + decoder.decode()).trim()) throw Error('incomplete stream')
      } finally { abort.removeEventListener('abort', cancel); await reader.cancel().catch(() => { }); reader.releaseLock() }
    }
  }
}
