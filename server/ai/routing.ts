/**
 * 模型路由策略。
 *
 * 根据任务意图和策略选择 quick 或 quality，并映射为服务商支持的推理参数。
 */

import type { Intent } from './turns.js'
import type { Profile } from './providers/wire.js'
/** 指定服务商、推理配置以及追问是否按复杂任务处理。 */
export interface ModelPolicy {
  provider: 'bailian' | 'deepseek'
  comparison: 'off' | 'low' | 'higher'
  complexFollowup?: boolean
}
/** 由 intent 推导出的具体路由；null 表示该 intent 不需要调用模型。 */
export type Route = { tier: 'quick' | 'quality'; provider: ModelPolicy['provider']; profile: Profile; effective: string } | null
/** 分组短读和普通追问走 quick，合读、初读和复杂追问走 quality。none 跳过调用。 */
export function route(intent: Intent, policy: ModelPolicy): Route {
  if (intent === 'none') return null
  if (!['bailian', 'deepseek'].includes(policy.provider) || !['off', 'low', 'higher'].includes(policy.comparison)) {
    throw Error('unsupported model policy')
  }
  const quick = intent === 'short' || intent === 'followup' && !policy.complexFollowup
  const profile = quick || policy.comparison === 'off' ? 'off' : policy.comparison === 'higher' ? 'higher' : 'limited'
  const effective = policy.provider === 'deepseek' ? { off: 'disabled', limited: 'low', higher: 'high' } :
    { off: 'none', limited: 'thinking_budget=128', higher: 'thinking_budget=4097' }
  return { tier: quick ? 'quick' : 'quality', provider: policy.provider, profile, effective: effective[profile] }
}

import type { JobProvider } from '../../apps/worker.js'
import type { JobContext } from '../jobs/recovery.js'

/**
 * 调用方通过 select 提供已配置传输和计费参数的模型执行器。
 *
 * send 根据任务目的选择执行器。当前 lookup 直接返回 unknown。
 */
export function createRoutedRunner(policy: ModelPolicy, select: (route: NonNullable<Route>) => JobProvider<JobContext>): JobProvider<JobContext> {
  return {
    lookup: async () => ({ status: 'unknown' }),
    async send(attempt, job, publish, signal, meter) {
      const intents = { group: 'short', final: 'synthesis', initial: 'initial', follow_up: 'followup' } as const
      const chosen = route(intents[job.purpose], policy)!
      return select(chosen).send(attempt, job, publish, signal, meter)
    }
  }
}
