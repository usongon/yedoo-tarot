import type { Intent } from './turns.js'
import type { Profile } from './providers/wire.js'
export interface ModelPolicy {
  provider: 'bailian' | 'deepseek'
  comparison: 'off' | 'low' | 'higher'
  complexFollowup?: boolean
}
export type Route = { tier: 'quick' | 'quality'; provider: ModelPolicy['provider']; profile: Profile; effective: string } | null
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

/** Callers supply the configured model runners, including transport and pricing. */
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
