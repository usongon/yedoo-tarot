/**
 * 牌桌领域错误类型。
 *
 * 会话错误由 API 映射为对应的 HTTP 状态。翻牌冲突还会附上已有进度。
 */

/** 牌桌命令可能因状态冲突、会话过期或输入无效被拒绝。 */
export class SessionError extends Error {
  constructor(readonly statusCode: 409 | 410 | 422) {
    super('Session command rejected')
  }
}

/** 已有牌局的翻牌命令发生幂等冲突时，返回 409 和当前进度。 */
export class RevealConflict extends SessionError {
  constructor(readonly progress: { readingId: string; version: number; shown: number }) {
    super(409)
  }
}
