/**
 * 解读输出校验与流式分段。
 *
 * 逐段检查文本、证据编号和引用来源，再对完整响应核对阶段、证据覆盖与长度限制。
 */

import { cleanChartText } from './chart-text.js'
import type { ModelInput } from './context.js'
import type { CheckedPart } from '../../apps/worker.js'

/** 模型输出校验的错误分类，供执行器报告失败原因。 */
export type OutputIssue = 'json' | 'stage' | 'fields' | 'punctuation' | 'reference' | 'duplicate-reference' |
  'duplicate-text' | 'coverage' | 'opening' | 'limit' | 'provider'

class InvalidOutput extends Error {
  constructor(readonly issue: OutputIssue, message: string) { super(message) }
}

/** 提取校验错误类别。未分类异常（包括 JSON 解析失败）统一归为 json。 */
export function outputIssue(error: unknown): OutputIssue {
  return error instanceof InvalidOutput ? error.issue : 'json'
}

const sentenceEnd = /[。！？.!?…][”’」』）)"']*$/u

function record(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(v => typeof v === 'string')
}
/**
 * 校验模型返回的一个 JSON part。
 *
 * 检查字段、句末标点、证据和来源编号，返回原文、证据分组和关联的记忆事件 ID。
 * 该函数只做纯校验，不发布事件、不访问数据库。
 */
export function checkPart(part: unknown, input: ModelInput): CheckedPart & { groups: string[] } {
  if (!record(part, ['text', 'refs', 'sources']) || typeof part.text !== 'string' ||
      !strings(part.refs) || !strings(part.sources)) throw new InvalidOutput('fields', 'invalid part')
  if (!part.refs.length) throw new InvalidOutput('reference', 'invalid part')
  if (new Set(part.refs).size !== part.refs.length || new Set(part.sources).size !== part.sources.length) {
    throw new InvalidOutput('duplicate-reference', 'invalid part')
  }
  if (!sentenceEnd.test(part.text.trimEnd())) throw new InvalidOutput('punctuation', 'invalid part')
  if (part.text.length > 4000) throw new InvalidOutput('limit', 'invalid part')
  const cited = part.refs.map(r => {
    const item = input.evidence.get(r)
    if (!item) throw new InvalidOutput('reference', 'unknown evidence')
    return item
  })
  const visibleEventIds = part.sources.flatMap(r => {
    if (!input.sources.has(r)) throw new InvalidOutput('reference', 'unknown source')
    return input.sources.get(r) ?? []
  })
  return { text: part.text, visibleEventIds, groups: cited.map(c => c.group) }
}
function partLimit(input: ModelInput) {
  return !input.tarot ? 64 : input.stage === 'final' ? 12 : 4
}

function checkReaderPart(part: ReturnType<typeof checkPart>, input: ModelInput, seen: Set<string>) {
  const tarot = input.tarot
  if (!tarot) return
  const text = part.text.trim()
  const opening = seen.size === 0
  if (!/\p{L}/u.test(text) || text.length > (opening ? 120 : 360) || (opening && /[\r\n]/.test(text))) {
    throw new InvalidOutput(opening ? 'opening' : 'fields', 'invalid reader part')
  }
  if (opening && tarot.openingGroups.length && !part.groups.some(group => tarot.openingGroups.includes(group))) {
    throw new InvalidOutput('opening', 'missing opening evidence')
  }
  const normalized = text.replace(/\s+/gu, '')
  if (seen.has(normalized)) throw new InvalidOutput('duplicate-text', 'duplicate part')
  seen.add(normalized)
}

function checkedPart(value: unknown, input: ModelInput, seen: Set<string>) {
  const part = checkPart(value, input)
  if (input.chart) {
    const text = cleanChartText(part.text)
    if (!text || !sentenceEnd.test(text.trimEnd())) return
    part.text = text
  }
  checkReaderPart(part, input, seen)
  return part
}

/** 校验整包的阶段、分段和证据覆盖，返回可用分段。命盘追问可只覆盖部分证据。 */
export function checkPackage(raw: string, input: ModelInput) {
  const value: unknown = JSON.parse(raw)
  if (!record(value, ['stage', 'parts']) || !Array.isArray(value.parts) ||
      !value.parts.length) throw new InvalidOutput('fields', 'invalid package')
  if (value.stage !== input.stage) throw new InvalidOutput('stage', 'invalid package')
  if (value.parts.length > partLimit(input)) throw new InvalidOutput('limit', 'invalid package')
  const seen = new Set<string>()
  const parts = value.parts.flatMap(value => {
    const part = checkedPart(value, input, seen)
    return part ? [part] : []
  })
  if (!parts.length) throw new InvalidOutput('fields', 'no usable interpretation')
  if (!input.chart || input.stage !== 'follow_up') {
    const groups = new Set(parts.flatMap(p => p.groups))
    if ([...input.evidence.values()].some(e => !groups.has(e.group))) throw new InvalidOutput('coverage', 'missing evidence')
  }
  if (parts.map(p => p.text).join('\n\n').length > 65535) throw new InvalidOutput('limit', 'output too long')
  return parts
}

// A stage-first envelope can publish each checked part immediately. Other framing waits for the complete package.
/**
 * 流式输出装配器。
 *
 * 缓存跨块的 JSON 片段，解析出完整对象并校验后逐段产出。
 * 执行器在流结束后用 checkPackage 复核整个响应。
 */
export class PartStream {
  private state: 'prefix' | 'first' | 'item' | 'object' | 'delimiter' | 'close' | 'end' | 'buffered' = 'prefix'
  private buffer = ''
  private depth = 0
  private quoted = false
  private escaped = false
  private count = 0
  private length = 0
  private readonly seen = new Set<string>()
  constructor(private readonly input: ModelInput) { }
  *feed(chunk: string) {
    for (const ch of chunk) {
      if (this.state === 'buffered') return
      if (this.state === 'prefix') {
        this.buffer += ch
        if (ch === '[') {
          const prefix = /^[ \t\r\n]*\{[ \t\r\n]*"stage"[ \t\r\n]*:[ \t\r\n]*"([a-z_]+)"[ \t\r\n]*,[ \t\r\n]*"parts"[ \t\r\n]*:[ \t\r\n]*\[$/.exec(this.buffer)
          if (!prefix) {
            this.state = 'buffered'
            return
          }
          if (prefix[1] !== this.input.stage) throw new InvalidOutput('stage', 'invalid stage')
          this.buffer = ''
          this.state = 'first'
        } else if (this.buffer.length > 128) {
          this.state = 'buffered'
          return
        }
      } else if (this.state === 'object') {
        this.buffer += ch
        if (this.quoted) {
          if (this.escaped) this.escaped = false
          else if (ch === '\\') this.escaped = true
          else if (ch === '"') this.quoted = false
        } else if (ch === '"') this.quoted = true
        else if (ch === '{') this.depth++
        else if (ch === '}' && --this.depth === 0) {
          const part = checkedPart(JSON.parse(this.buffer), this.input, this.seen)
          this.buffer = ''
          this.state = 'delimiter'
          if (part) {
            this.length += part.text.length + (this.length ? 2 : 0)
            if (this.length > 65535) throw new InvalidOutput('limit', 'output too long')
            yield part
          }
        }
      } else if (!/^[ \t\r\n]$/.test(ch)) {
        if ((this.state === 'first' || this.state === 'item') && ch === '{') {
          if (++this.count > partLimit(this.input)) throw new InvalidOutput('limit', 'too many parts')
          this.state = 'object'; this.depth = 1; this.buffer = '{'
        } else if (this.state === 'delimiter' && ch === ',') this.state = 'item'
        else if (this.state === 'delimiter' && ch === ']') this.state = 'close'
        else if (this.state === 'close' && ch === '}') this.state = 'end'
        else if ((this.state === 'close' && ch === ',') || (this.state === 'first' && ch === ']')) {
          throw new InvalidOutput('fields', 'invalid envelope')
        } else throw new InvalidOutput('json', 'invalid envelope')
      }
    }
  }
  streamed() { return this.state !== 'prefix' && this.state !== 'buffered' }
}
