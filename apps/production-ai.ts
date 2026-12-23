/**
 * 生产模型配置与 provider 工厂。
 *
 * 生产配置需要服务商、密钥、价格版本和费率。百炼还需要工作空间。
 * API 只做可用性检查；真正的模型请求由 Worker 发起。
 */

import { createHash } from 'node:crypto'
import type { RowDataPacket } from 'mysql2/promise'
import type { Tx } from '../db/client.js'
import type { CostPolicy } from '../server/access/ledger.js'
import { createBailian } from '../server/ai/providers/bailian.js'
import { createDeepSeek } from '../server/ai/providers/deepseek.js'
import { createRoutedRunner, type ModelPolicy } from '../server/ai/routing.js'
import { createRunner, type Rates } from '../server/ai/runner.js'
import type { IdentityDeps } from '../server/identity/session.js'
import type { JobContext } from '../server/jobs/recovery.js'
import type { PublishedDelivery } from '../server/catalog/routes.js'
import type { JobProvider } from './worker.js'

const maxInputTokens = 20_000
const maxOutputTokens = 2_048
/** 单次模型请求的硬截止（45s）；API 等待短任务结算时会在其后再加 2s 缓冲。 */
export const providerDeadlineMs = 45_000
const maxBodyBytes = 16_384
const maxRate = /^[1-9][0-9]{0,8}$/
const priceVersion = /^[A-Za-z0-9_-]{1,64}$/

/**
 * 从环境变量解析生产模型配置。
 *
 * 缺少配置或校验失败时返回 undefined，生产 Worker 只执行清理。
 */
export function productionModel(env = process.env) {
  const { NF_AI_PROVIDER: provider, NF_AI_PRICE_VERSION: version, NF_AI_INPUT_RATE: inputRate,
    NF_AI_OUTPUT_RATE: outputRate, NF_BAILIAN_WORKSPACE: workspace, NF_BAILIAN_API_KEY: bailianKey,
    NF_DEEPSEEK_API_KEY: deepseekKey } = env
  if (provider !== 'bailian' && provider !== 'deepseek') return undefined
  const key = provider === 'bailian' ? bailianKey : deepseekKey
  if (!key || !/^[\x21-\x7e]{8,512}$/.test(key) || !version || !priceVersion.test(version)
      || !inputRate || !maxRate.test(inputRate) || !outputRate || !maxRate.test(outputRate) ||
      (provider === 'bailian' && !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workspace ?? ''))) return undefined
  const input = BigInt(inputRate), output = BigInt(outputRate)
  const rates: Rates = { version, scale: 1n, tiers: [{ maxInput: maxInputTokens, input, output }] }
  const quote = input * BigInt(maxInputTokens) + output * BigInt(maxOutputTokens)
  const policy: ModelPolicy = { provider, comparison: provider === 'bailian' ? 'low' : 'off' }
  const configuredWorkspace = provider === 'bailian' ? workspace! : ''
  const configuration = createHash('sha256').update(JSON.stringify([policy, configuredWorkspace, version,
    inputRate, outputRate, maxInputTokens, maxOutputTokens, maxBodyBytes])).digest('hex')
  return { policy, key, workspace: configuredWorkspace, rates, quote, configuration }
}

type Model = NonNullable<ReturnType<typeof productionModel>>

/** 检查启用状态、报价、预算配置和限流参数。剩余预算及个人额度由准入流程另行核算。 */
export async function policyPermitsModel(tx: Tx, model: Model) {
  const [[policy]] = await tx.execute<CostPolicy[]>('SELECT * FROM model_cost_policy WHERE id = 1')
  return Boolean(policy?.enabled && !policy.halted && BigInt(policy.budget) >= model.quote &&
    BigInt(policy.base_quote) >= model.quote && BigInt(policy.follow_up_quote) >= model.quote &&
    [policy.actor_limit, policy.source_limit, policy.batch_limit, policy.site_limit, policy.in_flight_limit].every(limit => limit > 0))
}

/** 检查策略是否允许调用，并要求至少有一个配置指纹匹配且心跳未过期的 Worker。 */
export async function modelAvailable(tx: Tx, model: Model) {
  if (!await policyPermitsModel(tx, model)) return false
  const [[online]] = await tx.execute<RowDataPacket[]>(
    'SELECT 1 FROM runtime_workers WHERE configuration = ? AND expires_at > UTC_TIMESTAMP(6) LIMIT 1', [model.configuration])
  return Boolean(online)
}

/** 构造生产模型服务。实际发送前再次检查任务租约、预占报价和成本策略。 */
export function productionProvider(model: Model, transaction: IdentityDeps['transaction'],
  releases: PublishedDelivery['releases'], stopping: AbortSignal): JobProvider<JobContext> {
  return {
    async lookup() { return { status: 'unknown' } },
    async send(attemptId, context, publish, signal, meter) {
      if (stopping.aborted) return { status: 'failed', actual: 0n }
      let sent = false
      const transport: typeof fetch = async (url, init) => {
        init?.signal?.throwIfAborted()
        if (typeof init?.body !== 'string' || Buffer.byteLength(init.body) > maxBodyBytes) throw new Error('Provider input limit')
        const permitted = await transaction(async tx => {
          const [[attempt]] = await tx.execute<RowDataPacket[]>(`
            SELECT a.quote FROM model_cost_attempts a
            JOIN model_credit_holds h ON h.id = a.hold_id
            JOIN interpretation_jobs j ON j.actor_id = a.actor_id AND j.resource_kind = h.resource_kind
              AND j.resource_id = h.resource_id AND j.attempt_id = a.id
            WHERE a.id = ? AND a.status = 'dispatched' AND NOT j.disposed AND j.status = 'running'
              AND j.lease_until > UTC_TIMESTAMP(6)
          `, [attemptId])
          return attempt && BigInt(attempt.quote) >= model.quote && await policyPermitsModel(tx, model)
        })
        if (!permitted) throw new Error('Provider dispatch unavailable')
        init.signal?.throwIfAborted()
        sent = true
        return fetch(url, init)
      }
      const runner = createRoutedRunner(model.policy, selected => {
        const options = { key: model.key, profile: selected.profile, maxOutputTokens, deadlineMs: providerDeadlineMs, fetch: transport }
        const provider = selected.provider === 'bailian'
          ? createBailian({ ...options, workspace: model.workspace })
          : createDeepSeek({ ...options, model: selected.tier === 'quick' ? 'deepseek-flash' : 'deepseek-v4-pro' })
        return createRunner(provider, model.rates, () => new Date(), releases.get, issue => {
          console.warn(JSON.stringify({ stage: context.purpose, issue }))
        })
      })
      const outcome = await runner.send(attemptId, context, publish, AbortSignal.any([signal, stopping]), meter)
      if (outcome.status === 'unknown' && !sent) return { status: 'failed', actual: 0n }
      return outcome
    },
  }
}
