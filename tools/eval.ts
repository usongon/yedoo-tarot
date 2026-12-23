/**
 * 离线模型输出评测。
 *
 * 对已有样本/离线输出执行确定性的结构、引用与投影检查，不调用模型。
 */

import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makePrompt, type ModelInput, type ResolveReaderRelease } from '../server/ai/context.js'
import { createRoutedRunner, route, type ModelPolicy } from '../server/ai/routing.js'
import { createRunner } from '../server/ai/runner.js'
import type { Intent } from '../server/ai/turns.js'
import { loadApprovedReleases } from '../server/catalog/load.js'
import { createReleases } from '../server/catalog/releases.js'
import type { JobContext } from '../server/jobs/recovery.js'

const groups = [['R', 12], ['T', 18], ['H', 18], ['B', 12]] as const
const expectedIds = groups.flatMap(([prefix, count]) => Array.from({ length: count }, (_, index) => prefix + String(index + 1).padStart(2, '0')))
const controls = new Map([
  ['H02', 'saved-daily'], ['H04', 'erased-daily'], ['H10', 'delivered-memory'], ['B10', 'saved-chart'],
])
const intents = { group: 'short', final: 'synthesis', initial: 'initial', follow_up: 'followup' } as const
const policies = ['bailian', 'deepseek'] as const
const faults = ['foreign-reference', 'missing-evidence', 'unauthorized-source', 'empty-stream'] as const

type Mutation = typeof faults[number]
type Provider = typeof policies[number]
type ExpectedCard = { name: string; position: string; orientation: string }

export type EvaluationCase =
  | { id: string; intent: 'none'; operation: string }
  | { id: string; intent: Exclude<Intent, 'none'>; context: JobContext; expected: {
    cards?: readonly ExpectedCard[]
    chartFields?: readonly (readonly string[])[]
    lines: readonly string[]
    required?: readonly string[]
    forbidden?: readonly string[]
  } }

type SendCase = Extract<EvaluationCase, { context: JobContext }>
type Probe = { id: string; provider: Provider; check: string }
type Counter = Record<Mutation, number>

export function checkSet(set: readonly EvaluationCase[]) {
  const found = new Map(set.map(sample => [sample.id, sample]))
  if (set.length !== expectedIds.length || found.size !== expectedIds.length ||
      expectedIds.some(id => !found.has(id))) throw new Error('Expected R01–R12, T01–T18, H01–H18 and B01–B12 exactly once')
  for (const [id, sample] of found) {
    const operation = controls.get(id)
    if (operation) {
      if (sample.intent !== 'none' || sample.operation !== operation || 'context' in sample) {
        throw new Error('Expected read-only control for ' + id)
      }
    } else if (sample.intent === 'none' || !sample.context || !sample.expected ||
      intents[sample.context.purpose] !== sample.intent ||
      (sample.context.kind === 'reading' ? !sample.expected.cards : !sample.expected.chartFields)) {
      throw new Error('Expected a typed projection fixture for ' + id)
    }
  }
}

export function projectionMatches(input: ModelInput, expected: SendCase['expected']) {
  const { data, lines } = JSON.parse(input.payload) as {
    data: { cards?: ExpectedCard[]; results?: { field: string }[][] }; lines: { text: string }[]
  }
  const equivalent = (actual: unknown, target: unknown) => JSON.stringify(actual) === JSON.stringify(target)
  if (!equivalent(lines.map(line => line.text), expected.lines)) return false
  if (expected.cards && !equivalent(data.cards?.map(({ name, position, orientation }) => ({ name, position, orientation })),
    expected.cards.map(({ name, position, orientation }) => ({ name, position, orientation })))) return false
  if (expected.chartFields && !equivalent(data.results?.map(fields => fields.map(entry => entry.field)), expected.chartFields)) return false
  return (expected.required ?? []).every(value => input.payload.includes(value)) &&
    (expected.forbidden ?? []).every(value => !input.payload.includes(value))
}

function response(input: ModelInput, mutation?: Mutation) {
  const refs = input.chart
    ? [...new Map([...input.evidence].map(([ref, { group }]) => [group, ref])).values()]
    : [...input.evidence.keys()]
  if (mutation === 'foreign-reference') refs.push(input.tarot ? 'c999.q0' : 'r999.hour')
  if (mutation === 'missing-evidence') {
    const firstGroup = input.evidence.get(refs[0]!)?.group
    const lastGroup = input.evidence.get(refs.at(-1)!)?.group
    if (firstGroup === lastGroup || (input.chart && input.stage === 'follow_up')) refs.length = 0
    else {
      const omitted = input.tarot?.openingGroups.includes(lastGroup!) ? firstGroup : lastGroup
      refs.splice(0, refs.length, ...refs.filter(ref => input.evidence.get(ref)?.group !== omitted))
    }
  }
  const sources = mutation === 'unauthorized-source' ? ['s999'] : [...input.sources.keys()]
  // Put complete output through the buffered path. This exercises all group
  // coverage checks before publication and keeps injected text out of events.
  return JSON.stringify({ parts: [{ text: '离线结构检查。', refs, sources }], stage: input.stage })
}

async function attempt(sample: SendCase, policy: ModelPolicy, resolveRelease: ResolveReaderRelease | undefined, mutation?: Mutation) {
  let sends = 0, publications = 0, projection = false
  const runner = createRoutedRunner(policy, selection => createRunner({
    model: 'offline-' + selection.tier,
    async *stream(input) {
      sends++
      projection = projectionMatches(input, sample.expected)
      if (mutation !== 'empty-stream') {
        yield { content: response(input, mutation) }
        yield { usage: { input: 1, output: 1 } }
      }
    },
  }, { version: 'offline', scale: 1n, tiers: [{ maxInput: 1, input: 0n, output: 0n }] },
  () => new Date('2026-12-17T00:00:00Z'), resolveRelease))
  const outcome = await runner.send(sample.id, sample.context, async () => { publications++ }, new AbortController().signal)
  return { sends, publications, projection, status: outcome.status }
}

export async function evaluate(set: readonly EvaluationCase[], mode: 'offline' | 'live', resolveRelease?: ResolveReaderRelease) {
  if (mode !== 'offline') throw new Error('This evaluator only accepts offline mode')
  checkSet(set)
  const missed: Counter = { 'foreign-reference': 0, 'missing-evidence': 0, 'unauthorized-source': 0, 'empty-stream': 0 }
  const injected: Counter = { ...missed }
  const failures: Probe[] = []
  const controlChecks: string[] = []
  let controlSends = 0, syntheticSends = 0
  for (const sample of set) {
    for (const provider of policies) {
      const policy: ModelPolicy = { provider, comparison: 'off' }
      if (sample.intent === 'none') {
        if (route(sample.intent, policy) !== null) controlSends++
        else controlChecks.push(sample.id + '/' + provider)
        continue
      }
      const result = await attempt(sample, policy, resolveRelease)
      syntheticSends += result.sends
      if (!result.projection) failures.push({ id: sample.id, provider, check: 'input-projection' })
      if (result.status !== 'succeeded' || result.publications !== 1 || result.sends !== 1) {
        failures.push({ id: sample.id, provider, check: 'valid-output' })
      }
      for (const mutation of faults) {
        injected[mutation]++
        const result = await attempt(sample, policy, resolveRelease, mutation)
        syntheticSends += result.sends
        const expectedStatus = mutation === 'empty-stream' ? 'unknown' : 'failed'
        if (result.sends !== 1 || result.status !== expectedStatus || result.publications !== 0) {
          missed[mutation]++
          failures.push({ id: sample.id, provider, check: mutation })
        }
      }
    }
  }
  return { mode, cases: set.length, groups: groups.map(([, count]) => count), controlSends, controlChecks, syntheticSends,
    injected, injectedErrorsMissed: Object.values(missed).reduce((sum, count) => sum + count, 0),
    failures, offlineCountsAsLive: false, liveValidation: { calls: 0, timing: null, cost: null, blindReviews: 0 } } as const
}

async function run() {
  const [file, releaseRoot, ...extra] = process.argv.slice(2)
  if (!file || extra.length || process.argv.includes('--live') || statSync(file).size > 4_194_304) {
    throw new Error('Expected an offline JSON fixture file and optional approved release root')
  }
  const set: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(set)) throw new Error('Expected an array of offline cases')
  const releases = releaseRoot && createReleases(loadApprovedReleases(releaseRoot, process.env.NF_RELEASE_MANIFEST_HASHES))
  const report = await evaluate(set as EvaluationCase[], 'offline', releases ? releases.get : undefined)
  console.log(JSON.stringify(report, null, 2))
  if (report.failures.length || report.controlSends) process.exitCode = 1
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await run() } catch {
    console.error('Offline evaluation could not run. Provide a complete fixture JSON file and optional approved release root.')
    process.exitCode = 1
  }
}
