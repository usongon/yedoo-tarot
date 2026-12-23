/**
 * 单次模型生成执行器。
 *
 * 将 provider 分块交给 `PartStream` 校验、发布已检查片段，计算用量与成本，并区分 succeeded / failed / unknown。
 */

import type { CheckedPart, JobProvider } from '../../apps/worker.js'
import type { JobContext } from '../jobs/recovery.js'
import { makePrompt, type ResolveReaderRelease } from './context.js'
import { shanghaiDay } from '../table/daily.js'
import { checkPackage, outputIssue, PartStream, type OutputIssue } from './validate.js'
import type { Provider, Usage } from './providers/wire.js'
/** 按输入 token 数选择费率档位。各项费用合计后除以 scale，版本号写入计量记录。 */
export interface Rates { version: string; scale: bigint; tiers: readonly { maxInput: number; input: bigint; output: bigint; cachedInput?: bigint }[] }
function validateRates(rates: Rates) {
  if (!rates.version || rates.scale <= 0n || !rates.tiers.length || rates.tiers.some((t, i) =>
    !Number.isSafeInteger(t.maxInput) || t.maxInput <= (rates.tiers[i - 1]?.maxInput ?? -1) || t.input < 0n || t.output < 0n || (t.cachedInput ?? 0n) < 0n)) throw Error('invalid billing configuration')
}
function validateUsage(usage: Usage) {
  if (![usage.input, usage.output].every(n => Number.isSafeInteger(n) && n >= 0)) throw Error('invalid usage')
  const cached = usage.cached
  if (cached !== undefined && (!Number.isSafeInteger(cached) || cached < 0 || cached > usage.input)) throw Error('invalid cached usage')
}
/** 校验用量和费率，分别计入缓存命中、普通输入和输出，最终费用向上取整到微元。 */
export function price(usage: Usage, rates: Rates) {
  validateRates(rates)
  validateUsage(usage)
  const tier = rates.tiers.find(t => usage.input <= t.maxInput)
  if (!tier) throw Error('unknown billing tier')
  const cached = usage.cached
  if (cached === undefined && (tier.cachedInput ?? tier.input) !== tier.input) throw Error('missing cache usage')
  const hit = BigInt(cached ?? 0)
  const miss = BigInt(usage.input) - hit
  const charge = miss * tier.input + hit * (tier.cachedInput ?? tier.input) + BigInt(usage.output) * tier.output
  // Rates quote microyuan per scale tokens. Round the combined per-call charge up once.
  return (charge + rates.scale - 1n) / rates.scale
}
/**
 * 创建单个模型的生成执行器。
 *
 * 流式分段通过校验后即可发布，最终成功还要求整包校验和计费通过。
 * 流结束后缺少可靠用量或无法计价时返回 unknown，已知费用但输出无效时返回 failed。
 */
export function createRunner(
  provider: Provider, config: Rates, now: () => Date, resolveRelease?: ResolveReaderRelease,
  onInvalidOutput?: (issue: OutputIssue) => void,
): JobProvider<JobContext> {
  const rates = structuredClone(config)
  validateRates(rates)
  return {
    async lookup() { return { status: 'unknown' } },
    async send(_attempt, context, publish, signal, meter) {
      if (provider.protocol && meter) {
        try {
          await meter.selected({ provider: provider.protocol, model: provider.model, priceVersion: rates.version })
        } catch {
          // No transport has been opened. The queue still fences settlement by lease.
          return { status: 'failed', actual: 0n }
        }
      }
      let input
      try { input = makePrompt(context, context.allowed, resolveRelease) } catch { return { status: 'failed', actual: 0n } }
      let raw = '', usage
      const stream = new PartStream(input)
      let invalid: OutputIssue | undefined
      let publicationFailed = false
      const publishPart = async (part: CheckedPart) => {
        try { await publish(part) } catch { publicationFailed = true }
      }
      try {
        for await (const chunk of provider.stream(input, signal)) {
          if ('failed' in chunk) { invalid ??= 'provider'; continue }
          if ('usage' in chunk) { usage = chunk.usage; continue }
          if (raw.length + chunk.content.length > 131072) invalid ??= 'limit'
          if (!invalid && !publicationFailed) {
            raw += chunk.content
            const iterator = stream.feed(chunk.content)
            while (!publicationFailed) {
              let step
              try { step = iterator.next() } catch (error) { invalid = outputIssue(error); break }
              if (step.done) break
              signal.throwIfAborted()
              const part = step.value
              await publishPart({ text: part.text, visibleEventIds: part.visibleEventIds ?? [] })
            }
          }
        }
      } catch { return { status: 'unknown' } }
      if (!usage) return { status: 'unknown' }
      let actual
      try {
        validateUsage(usage)
        meter?.measured(usage)
        actual = price(usage, rates)
      } catch { return { status: 'unknown' } }
      if (signal.aborted || publicationFailed) return { status: 'failed', actual }
      if (invalid) {
        onInvalidOutput?.(invalid)
        return { status: 'failed', actual }
      }
      let parts
      try { parts = checkPackage(raw, input) } catch (error) {
        onInvalidOutput?.(outputIssue(error))
        return { status: 'failed', actual }
      }
      const visibleEventIds = [...new Set(parts.flatMap(part => part.visibleEventIds ?? []))]
      const text = parts.map(part => part.text).join('\n\n')
      // Larger buffered readings arrive once in the durable completion event.
      if (!stream.streamed() && text.length <= 4096) {
        await publishPart({ text, visibleEventIds })
      }
      if (signal.aborted || publicationFailed) return { status: 'failed', actual }
      return {
        status: 'succeeded', actual, visibleEventIds,
        result: { text, modelVersion: provider.model, promptVersion: context.kind === 'reading' ? 'e05-4' : 'chart-2', generatedAt: shanghaiDay(now()) }
      }
    }
  }
}
