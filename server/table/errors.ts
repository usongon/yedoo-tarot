export class SessionError extends Error {
  constructor(readonly statusCode: 409 | 410 | 422) {
    super('Session command rejected')
  }
}

export class RevealConflict extends SessionError {
  constructor(readonly progress: { readingId: string; version: number; shown: number }) {
    super(409)
  }
}
