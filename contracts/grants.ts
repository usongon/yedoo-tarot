/**
 * 体验码格式与授权余额视图的共享契约。
 */

import { Type, type Static } from '@sinclair/typebox'

export const grantCodePattern = '^[A-Za-z0-9_-]{43}$'
export const RedeemInputSchema = Type.Object({
  code: Type.String({ pattern: grantCodePattern }),
}, { additionalProperties: false })

export const GrantViewSchema = Type.Object({
  id: Type.String(),
  expiresAt: Type.String(),
  remaining: Type.Integer({ minimum: 0 }),
  followUpRemaining: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false })

export type GrantView = Static<typeof GrantViewSchema>
