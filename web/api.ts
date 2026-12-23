/**
 * 前端 JSON API 客户端。
 *
 * 封装同源请求、幂等键复用和错误提示。解读事件流由 web/table/stream.ts 处理。
 */

import type { Catalog, SpreadId } from '../contracts/catalog.js'
import type {
  SessionView,
  ReadingView,
  ReadingRecoveryView,
  RevealCommand,
  TurnCommand,
} from '../contracts/models.js'
type Actor =
  | { id: string; kind: 'guest'; roles: [] }
  | { id: string; kind: 'account'; roles: ['account'] }
type Commands = {
  close: [{ turn: string }, null]
  redeem: [{ code: string }, import('../contracts/grants.js').GrantView]
  interpret: [import('../contracts/models.js').JobInput, { jobId: string }]
  retry: [{}, { jobId: string }]
  catalog: [undefined, Catalog]
  guest: [undefined, Actor]
  identity: [undefined, Actor]
  start: [
    {
      spread: { id: SpreadId; version: string }
      question?: string
      labels?: string[]
    },
    SessionView,
  ]
  session: [undefined, SessionView]
  reshuffle: [undefined, SessionView]
  reveal: [RevealCommand, ReadingView]
  reading: [undefined, ReadingRecoveryView]
  turn: [
    TurnCommand,
    {
      reading: ReadingView
      answer: string | null
      interpretation: 'not_requested' | 'pending' | 'complete' | 'failed'
    },
  ]
}
type Command<K extends keyof Commands> = { kind: K } & (K extends
  | 'close'
  | 'retry'
  | 'session'
  | 'reshuffle'
  | 'reveal'
  | 'reading'
  | 'turn'
  ? { id: string }
  : {}) &
  (Commands[K][0] extends undefined ? {} : { body: Commands[K][0] })
/** 牌桌客户端支持的命令，按 kind 区分请求参数和响应类型。 */
export type PublicCommand = {
  [K in keyof Commands]: Command<K>
}[keyof Commands]
/** 任一公开命令的成功响应联合类型。 */
export type PublicResponse = Commands[keyof Commands][1]
const retryKeys = new Map<string, string>()
/**
 * 发送一个 JSON API 命令。
 *
 * 除创建游客会话外，POST 请求都附带幂等键。调用方指定的键优先。
 * 默认键缓存在内存中。关闭、重试、翻牌、重洗、非追问解读和不带回答的回合还会尝试跨刷新复用。
 */
export async function api<C extends PublicCommand>(
  command: C,
  onHistory?: (message: string) => void,
  commandKey?: string,
): Promise<Commands[C['kind']][1]> {
  const id = 'id' in command ? encodeURIComponent(command.id) : ''
  const path = {
    close: 'readings/' + id + '/close',
    redeem: 'grants/redeem',
    interpret: 'interpretations',
    retry: 'jobs/' + id + '/retry',
    catalog: 'catalog',
    guest: 'auth/guest',
    identity: 'auth/session',
    start: 'sessions',
    session: 'sessions/' + id,
    reshuffle: 'sessions/' + id + '/reshuffle',
    reveal: 'sessions/' + id + '/reveal',
    reading: 'readings/' + id,
    turn: 'readings/' + id + '/turns',
  }[command.kind]
  const post = [
    'close',
    'interpret',
    'retry',
    'redeem',
    'guest',
    'start',
    'reshuffle',
    'reveal',
    'turn',
  ].includes(command.kind)
  const headers: Record<string, string> = {}
  const recoverable =
    ['close', 'retry', 'reveal', 'reshuffle'].includes(command.kind) ||
    (command.kind === 'interpret' && command.body.purpose !== 'follow_up') ||
    (command.kind === 'turn' && !command.body.answer)
  const commandHash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(command)),
  )
  const signature =
    'night-ferry.retry.' +
    Array.from(new Uint8Array(commandHash), (v) =>
      v.toString(16).padStart(2, '0'),
    ).join('')
  // 用序列化命令的 SHA-256 摘要索引重试键，幂等键本身通过请求头发送。
  if (post && command.kind !== 'guest') {
    let saved: string | null = null
    try {
      if (recoverable) saved = sessionStorage.getItem(signature)
    } catch {}
    if (!retryKeys.has(signature))
      retryKeys.set(signature, saved ?? crypto.randomUUID())
    try {
      if (recoverable)
        sessionStorage.setItem(signature, retryKeys.get(signature)!)
    } catch {}
    headers['Idempotency-Key'] = commandKey ?? retryKeys.get(signature)!
  }
  const init: RequestInit = {
    method: post ? 'POST' : 'GET',
    headers,
    credentials: 'same-origin',
  }
  if ('body' in command) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(command.body)
  }
  const response = await fetch('/api/v1/' + path, init)
  const data =
    response.ok && response.status !== 204 ? await response.json() : null
  // 响应状态小于 500 时清理缓存。网络异常或 5xx 时保留重试键。
  if (post && response.status < 500) {
    retryKeys.delete(signature)
    try {
      sessionStorage.removeItem(signature)
    } catch {}
  }
  if (!response.ok)
    throw Object.assign(
      new Error(
        command.kind === 'interpret' && response.status === 410
          ? '体验额度不可用，请兑换体验码。仍可查看牌面与线索。'
          : '牌桌暂时无法继续（' + response.status + '）',
      ),
      { status: response.status },
    )
  if (response.ok && onHistory) {
    const archived = response.headers.get('X-NF-History-Saved')
    onHistory(
      archived === 'true'
        ? '本次进度已存入账号历史。'
        : archived === 'false'
          ? '本次进度仅临时保留，未写入账号历史。'
          : '当前牌桌可在临时有效期内恢复。',
    )
  }
  return data
}

export type { Actor }

export type Capabilities = {
  login: { email: boolean; sms: boolean }
  ai?: boolean
}

const statusMessage: Record<number, string> = {
  401: '此会话已过期，请重新验证。',
  403: '当前身份无法执行此操作。',
  404: '记录已删除、已过期或无法访问。',
  409: '记录已变化，请刷新后重试。',
  410: '这次会话已过期。',
  422: '请检查输入或验证码后重试。',
  429: '请求过多，请稍后重试。',
  503: '服务暂时不可用，请稍后再试。',
}

/**
 * 通用 JSON 请求封装，由调用方传入相对路径、方法和可选幂等键。
 * 无内容的 204 响应返回 null。
 */
export async function request<T>(
  path: string,
  options: { method?: 'POST' | 'PATCH' | 'DELETE'; body?: unknown; key?: string; signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = {}
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (options.key) headers['Idempotency-Key'] = options.key
  const response = await fetch('/api/v1/' + path, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    method: options.method ?? 'GET',
    ...(options.signal && { signal: options.signal }),
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
  })
  if (!response.ok) throw Object.assign(
    new Error(statusMessage[response.status] ?? '暂时无法完成，请稍后重试。'),
    { status: response.status },
  )
  return (response.status === 204 ? null : await response.json()) as T
}

export const pathId = encodeURIComponent
export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : '连接失败，请重试。'

/** 身份切换/登出时清空本标签页的重试键与 night-ferry.* 临时状态；不删除持久化 IndexedDB。 */
export function clearSessionCache() {
  retryKeys.clear()
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith('night-ferry.')) sessionStorage.removeItem(key)
    }
  } catch {}
}
