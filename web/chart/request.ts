/**
 * 八字 API 请求封装与错误类型。
 *
 * 同源请求禁用缓存，可附加幂等键和取消信号。HTTP 请求失败时抛出带状态码的 ChartRequestError。
 */

const base = '/api/v1'

export class ChartRequestError extends Error {
  constructor(readonly status: number) {
    super('八字请求暂时无法完成。')
  }
}

export async function chartRequest<T>(path: string, options: {
  method?: 'POST' | 'GET'
  body?: unknown
  key?: string
  signal?: AbortSignal
} = {}): Promise<T> {
  const headers: Record<string, string> = {}
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (options.key) headers['Idempotency-Key'] = options.key
  const response = await fetch(base + path, {
    method: options.method ?? 'GET', cache: 'no-store', credentials: 'same-origin', headers,
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
    ...(options.signal && { signal: options.signal }),
  })
  if (!response.ok) throw new ChartRequestError(response.status)
  return response.json() as Promise<T>
}

export const chartPath = (id: string) => '/charts/' + encodeURIComponent(id)
export const historyPath = (id: string) => '/history/' + encodeURIComponent(id)
export const chartHash = (id: string) => '#bazi/' + encodeURIComponent(id)
